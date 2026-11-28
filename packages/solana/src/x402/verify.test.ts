import {
  type Address,
  getBase58Decoder,
  type Instruction,
  type KeyPairSigner,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SolanaError,
  signBytes,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import type { FacilitatorSvmSigner } from '@x402/svm';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeWire, fillSignature } from '../decode.ts';
import {
  compileWire,
  createIdempotentInstruction,
  type FakeChainState,
  type FixtureKeys,
  fakeReader,
  fixtureKeys,
  LOCAL_VALIDATOR_LAMPORTS_PER_BYTE,
  legsTo,
  MAINNET_LAMPORTS_PER_BYTE,
  memoInstruction,
  randomMemoHex,
  rentExemptAt,
  tokenAccountOf,
  transferCheckedInstruction,
  X402_COMPUTE_UNIT_LIMIT,
  X402_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  type X402Payment,
  type X402PaymentOptions,
  x402Payment,
} from '../fixtures.ts';
import type { SimulationResult } from '../gate/types.ts';
import { ExtendedExactSvmScheme } from '../x402-facilitator.ts';
import { createSponsoredRentLedger, SPONSORED_RENT_WINDOW_MS } from './settle.ts';
import {
  type ExactSvmVerdict,
  type ExactSvmVerifyConfig,
  extendedPathFor,
  EXACT_SVM_REASONS as R,
  verifyExactSvmPayment,
} from './verify.ts';

let keys: FixtureKeys;

beforeAll(async () => {
  keys = await fixtureKeys();
});

function signerOf(address: Address): KeyPairSigner {
  const signer = keys.signers.get(address);
  if (!signer) throw new Error(`no fixture signer for ${address}`);
  return signer;
}

/** The wire with `address`'s slot signed over its message bytes. */
async function signedBy(wire: string, address: Address): Promise<string> {
  const decoded = decodeWire(wire, 'base64');
  const signature = await signBytes(signerOf(address).keyPair.privateKey, decoded.messageBytes);
  return fillSignature(decoded, address, signature, 'base64');
}

function requirementsOf(
  payment: Pick<X402Payment, 'requirement'>,
  extra: Record<string, unknown> = {},
  overrides: Partial<PaymentRequirements> = {},
): PaymentRequirements {
  const r = payment.requirement;
  return {
    scheme: 'exact',
    network: r.network as Network,
    asset: r.asset,
    amount: r.amount,
    payTo: r.payTo,
    maxTimeoutSeconds: r.maxTimeoutSeconds ?? 60,
    extra: { ...r.extra, ...extra },
    ...overrides,
  };
}

function payloadOf(requirements: PaymentRequirements, transaction: string): PaymentPayload {
  return { x402Version: 2, accepted: requirements, payload: { transaction } };
}

/**
 * A clean simulation: the fee payer pays its two signatures, plus a token account's rent at
 * `lamportsPerByte` (mainnet's by default) per funded create.
 */
function cleanSimulation(
  created = 0,
  lamportsPerByte = MAINNET_LAMPORTS_PER_BYTE,
): SimulationResult {
  const start = 5_000_000_000n;
  return {
    ok: true,
    unitsConsumed: 31_000n,
    preLamports: [start],
    postLamports: [start - 10_000n - BigInt(created) * rentExemptAt(165, lamportsPerByte)],
    preTokenBalances: [],
    postTokenBalances: [],
    postAccounts: [],
    logs: [],
  };
}

function configOf(overrides: Partial<ExactSvmVerifyConfig> = {}): ExactSvmVerifyConfig {
  return {
    feePayers: [keys.sponsor],
    maxSplits: 8,
    ataCreationSponsored: true,
    transactionVersions: [0, 1],
    maxComputeUnits: 400_000,
    maxPriceMicroLamports: 5_000_000,
    ...overrides,
  };
}

interface Case {
  payment: X402Payment;
  requirements: PaymentRequirements;
  payload: PaymentPayload;
}

/** A fixture payment signed by the wallet, with its requirements (`extra` merged over them). */
async function signedCase(
  options: X402PaymentOptions,
  extra: Record<string, unknown> = {},
  overrides: Partial<PaymentRequirements> = {},
): Promise<Case> {
  const payment = await x402Payment(keys, options);
  const requirements = requirementsOf(payment, extra, overrides);
  return {
    payment,
    requirements,
    payload: payloadOf(requirements, await signedBy(payment.wire, keys.wallet)),
  };
}

async function verdictOf(
  c: Case,
  state: FakeChainState = {},
  config: ExactSvmVerifyConfig = configOf(),
): Promise<ExactSvmVerdict> {
  const reader = fakeReader({
    simulation: cleanSimulation(c.payment.creates.length),
    lookupTables: c.payment.lookupTables,
    ...state,
  });
  return verifyExactSvmPayment(c.payload, c.requirements, reader, config);
}

function refusedWith(verdict: ExactSvmVerdict): string {
  if (verdict.ok) throw new Error('the payment verified');
  return verdict.reason;
}

const twoSplits = () => [
  { payTo: keys.splitPayees[0], amount: 250_000n },
  { payTo: keys.splitPayees[1], amount: 100_000n },
];

/** The fixture's budget, as `@x402/svm`'s client sets it. */
function budget(): Instruction[] {
  return [
    getSetComputeUnitLimitInstruction({ units: X402_COMPUTE_UNIT_LIMIT }),
    getSetComputeUnitPriceInstruction({ microLamports: X402_COMPUTE_UNIT_PRICE_MICROLAMPORTS }),
  ];
}

/** A hand-built version 0 payment of 1.5 USDC to the payee, the sponsor paying the fee. */
async function handBuilt(middle: readonly Instruction[], extraSigners: Address[] = []) {
  const plain = await x402Payment(keys);
  const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1_500_000n }]);
  const wire = compileWire({
    version: 0,
    feePayer: keys.sponsor,
    instructions: [
      ...budget(),
      ...middle,
      ...legs.map(transferCheckedInstruction),
      memoInstruction(randomMemoHex(), extraSigners),
    ],
  }).wire;
  const requirements = requirementsOf(plain, { ataCreationRequired: true });
  return {
    payment: plain,
    requirements,
    payload: payloadOf(requirements, await signedBy(wire, keys.wallet)),
  };
}

describe('verifyExactSvmPayment: what verifies', () => {
  it('verifies a sponsored create of the marked payee account, funding its rent', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const verdict = await verdictOf(c);
    if (!verdict.ok) throw new Error(`${verdict.reason}: ${verdict.why}`);
    expect(verdict.payer).toBe(keys.wallet);
    expect(verdict.feePayer).toBe(keys.sponsor);
    expect(verdict.legs.map((l) => [l.role, l.payTo, l.amount])).toEqual([
      ['primary', keys.payee, 1_500_000n],
    ]);
    expect(verdict.fundedCreates).toEqual([
      { owner: keys.payee, mint: keys.mint, ata: await tokenAccountOf(keys.payee, keys.mint) },
    ]);
  });

  it('refuses a create whose account already exists: its owner could close it before landing', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const ata = await tokenAccountOf(keys.payee, keys.mint);
    const reader = fakeReader({
      simulation: cleanSimulation(0),
      lookupTables: c.payment.lookupTables,
      accounts: { [ata]: { programOwner: keys.mint, lamports: rentExemptAt(165) } },
    });
    const verdict = await verifyExactSvmPayment(c.payload, c.requirements, reader, configOf());
    // Closed between this check and the landing, the create would be funded by the fee payer
    // with no rent counted: a create is accepted only for an account that is missing.
    expect(refusedWith(verdict)).toBe(R.ataCreationNotAuthorized);
    if (!verdict.ok) expect(verdict.why).toContain(`${ata}, which exists already`);
    expect(reader.callsTo('simulate')).toHaveLength(0);
  });

  it('verifies a split payment: the remainder to payTo, each split exactly, in order', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const verdict = await verdictOf(c, {}, configOf({ maxSplits: 2 }));
    if (!verdict.ok) throw new Error(`${verdict.reason}: ${verdict.why}`);
    expect(verdict.legs.map((l) => [l.role, l.payTo, l.amount])).toEqual([
      ['primary', keys.payee, 1_150_000n],
      ['split', keys.splitPayees[0], 250_000n],
      ['split', keys.splitPayees[1], 100_000n],
    ]);
    expect(verdict.fundedCreates).toEqual([]);
  });

  it('verifies a version 1 split payment and a version 0 one loading from a lookup table', async () => {
    const v1 = await signedCase({ version: 1, splits: twoSplits(), memo: 'inv-7' });
    const v1Verdict = await verdictOf(v1);
    if (!v1Verdict.ok) throw new Error(`${v1Verdict.reason}: ${v1Verdict.why}`);
    const table = await signedCase({ lookupTable: true, splits: twoSplits() });
    const tableVerdict = await verdictOf(table);
    if (!tableVerdict.ok) throw new Error(`${tableVerdict.reason}: ${tableVerdict.why}`);
  });
});

describe('verifyExactSvmPayment: what is refused, with the spec reason', () => {
  it('refuses a create funded for a recipient the requirements do not mark', async () => {
    const c = await signedCase({ create: 'sponsor' });
    expect(refusedWith(await verdictOf(c))).toBe(R.ataCreationNotAuthorized);
  });

  it('refuses a create when this facilitator does not sponsor account creation', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const verdict = await verdictOf(c, {}, configOf({ ataCreationSponsored: false }));
    expect(refusedWith(verdict)).toBe(R.ataCreationNotAuthorized);
  });

  it('refuses a create with the fee payer elsewhere than account 0', async () => {
    const sponsorAta = await tokenAccountOf(keys.sponsor, keys.mint);
    const c = await handBuilt([
      createIdempotentInstruction({
        payer: keys.wallet,
        ata: sponsorAta,
        owner: keys.sponsor,
        mint: keys.mint,
      }),
    ]);
    expect(refusedWith(await verdictOf(c))).toBe(R.feePayerTransferringFunds);
  });

  it('refuses a create the wallet funds: only fee-payer-funded creation is the extension', async () => {
    const c = await signedCase({ create: 'wallet' }, { ataCreationRequired: true });
    expect(refusedWith(await verdictOf(c))).toBe(R.ataCreationNotAuthorized);
  });

  it('refuses the fee payer in any other instruction (here as a memo signer)', async () => {
    // The sponsor already signs as fee payer, so the signer count stays at two.
    const c = await signedCase({ splits: twoSplits(), memoSigners: [keys.sponsor] });
    expect(c.payment.slots).toHaveLength(2);
    expect(refusedWith(await verdictOf(c))).toBe(R.feePayerTransferringFunds);
  });

  it('refuses a split amount off by one', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const requirements = requirementsOf(
      c.payment,
      {
        splits: [
          { payTo: keys.splitPayees[0], amount: '250001' },
          { payTo: keys.splitPayees[1], amount: '100000' },
        ],
      },
      { amount: '1500001' },
    );
    const verdict = await verdictOf({
      ...c,
      requirements,
      payload: payloadOf(requirements, payloadOfTransaction(c.payload)),
    });
    expect(refusedWith(verdict)).toBe(R.splitLegUnmatched);
  });

  it('refuses a second memo when extra.memo is set', async () => {
    const c = await signedCase({
      splits: twoSplits(),
      memo: 'inv-42',
      after: [memoInstruction('inv-42')],
    });
    expect(refusedWith(await verdictOf(c))).toBe(R.memoCount);
  });

  it('refuses a third signer', async () => {
    const c = await signedCase({ splits: twoSplits(), memoSigners: [keys.stranger] });
    expect(refusedWith(await verdictOf(c))).toBe(R.excessiveSigners);
  });

  it('refuses more splits than advertised, and splits that leave payTo nothing', async () => {
    const c = await signedCase({ splits: twoSplits() });
    expect(refusedWith(await verdictOf(c, {}, configOf({ maxSplits: 1 })))).toBe(
      R.splitCountExceeded,
    );
    const all = requirementsOf(c.payment, {}, { amount: '350000' });
    const verdict = await verdictOf({
      ...c,
      requirements: all,
      payload: payloadOf(all, payloadOfTransaction(c.payload)),
    });
    expect(refusedWith(verdict)).toBe(R.splitRemainderNotPositive);
  });

  it("refuses a payment without the payer's signature", async () => {
    const payment = await x402Payment(keys, { splits: twoSplits() });
    const requirements = requirementsOf(payment);
    const verdict = await verdictOf({
      payment,
      requirements,
      payload: payloadOf(requirements, payment.wire),
    });
    expect(refusedWith(verdict)).toBe(R.signatureInvalid);
  });

  it('refuses a simulation that fails, or one where the fee payer loses more than its fees', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const failed = await verdictOf(c, {
      simulation: { ok: false, error: '{"InstructionError":[2,"InsufficientFunds"]}', logs: [] },
    });
    expect(refusedWith(failed)).toBe(R.simulationFailed);
    const drained = await verdictOf(c, { simulation: cleanSimulation(1) });
    expect(refusedWith(drained)).toBe(R.simulationFailed);
  });

  it('refuses to fund the same owner and mint again inside the rent window', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const verdict = await verdictOf(c, {}, configOf({ rentRemembered: () => true }));
    expect(refusedWith(verdict)).toBe(R.ataCreationNotAuthorized);
  });
});

describe("verifyExactSvmPayment: the fee payer's rent is the chain's", () => {
  it('allows the rent the reader reports: a local validator figure verifies on its chain, not on mainnet', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const validatorLoss = cleanSimulation(1, LOCAL_VALIDATOR_LAMPORTS_PER_BYTE);
    const onValidator = await verdictOf(c, {
      simulation: validatorLoss,
      lamportsPerByte: LOCAL_VALIDATOR_LAMPORTS_PER_BYTE,
    });
    if (!onValidator.ok) throw new Error(`${onValidator.reason}: ${onValidator.why}`);
    expect(onValidator.fundedCreates).toHaveLength(1);
    const onMainnet = await verdictOf(c, { simulation: validatorLoss });
    expect(refusedWith(onMainnet)).toBe(R.simulationFailed);
    // Its allowance: two signatures, the fixture's priority fee (rounded up), mainnet's one rent.
    const priority =
      (BigInt(X402_COMPUTE_UNIT_LIMIT) * BigInt(X402_COMPUTE_UNIT_PRICE_MICROLAMPORTS) + 999_999n) /
      1_000_000n;
    if (!onMainnet.ok) {
      expect(onMainnet.why).toContain(
        `more than its ${10_000n + priority + rentExemptAt(165)} of fees and rent`,
      );
    }
  });

  it('reads the rent once for the token account size, and not at all when it funds nothing', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const reader = fakeReader({
      simulation: cleanSimulation(1),
      lookupTables: c.payment.lookupTables,
    });
    const verdict = await verifyExactSvmPayment(c.payload, c.requirements, reader, configOf());
    expect(verdict.ok).toBe(true);
    expect(reader.callsTo('rentExemptLamports').map((call) => call.args)).toEqual([[165]]);

    const plain = await signedCase({ splits: twoSplits() });
    const quiet = fakeReader({
      simulation: cleanSimulation(0),
      lookupTables: plain.payment.lookupTables,
    });
    expect(
      (await verifyExactSvmPayment(plain.payload, plain.requirements, quiet, configOf())).ok,
    ).toBe(true);
    expect(quiet.callsTo('rentExemptLamports')).toHaveLength(0);
  });

  it('refuses closed when the rent cannot be read', async () => {
    const c = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const verdict = await verdictOf(c, {
      fail: { rentExemptLamports: new Error('getMinimumBalanceForRentExemption: no answer') },
    });
    expect(refusedWith(verdict)).toBe(R.simulationFailed);
    if (!verdict.ok) expect(verdict.why).toContain('the rent of a token account could not be read');
  });
});

function payloadOfTransaction(payload: PaymentPayload): string {
  const transaction = payload.payload.transaction;
  if (typeof transaction !== 'string') throw new Error('no transaction');
  return transaction;
}

// ---------------------------------------------------------------------------------------------
// The scheme: routing, getSupported, settle

interface FakeSigner extends FacilitatorSvmSigner {
  readonly sent: string[];
  readonly simulated: string[];
}

/** A `FacilitatorSvmSigner` over the sponsor's fixture key, landing every leg it sends. */
function fakeSigner(): FakeSigner {
  const sent: string[] = [];
  const simulated: string[] = [];
  return {
    sent,
    simulated,
    getAddresses: () => [keys.sponsor],
    signTransaction: (transaction) => signedBy(transaction, keys.sponsor),
    simulateTransaction: async (transaction) => {
      simulated.push(transaction);
    },
    sendTransaction: async (transaction) => {
      sent.push(transaction);
      const signature = decodeWire(transaction, 'base64').signers[0]?.signature;
      if (!signature) throw new Error('sent without the fee payer signature');
      return getBase58Decoder().decode(signature);
    },
    confirmTransaction: async () => ({ slot: 1n }),
    getConfirmedTransaction: async (signature) => {
      const wire = sent.find(
        (w) =>
          getBase58Decoder().decode(
            decodeWire(w, 'base64').signers[0]?.signature ?? new Uint8Array(),
          ) === signature,
      );
      if (!wire) return null;
      const decoded = decodeWire(wire, 'base64');
      const accountKeys = decoded.accounts.map((a) => a.address as string);
      const post = decoded.instructions.flatMap((ix) =>
        ix.kind === 'token-transfer-checked'
          ? [
              {
                accountIndex: accountKeys.indexOf(ix.destination),
                mint: ix.mint as string,
                uiTokenAmount: { amount: ix.amount.toString() },
              },
            ]
          : [],
      );
      return {
        slot: 1n,
        meta: { err: null, preTokenBalances: [], postTokenBalances: post },
        transaction: { message: { accountKeys } },
      };
    },
  };
}

function schemeOf(
  signer: FacilitatorSvmSigner,
  state: FakeChainState,
  options: { maxSplits?: number; ataCreationSponsored?: boolean; now?: () => number } = {},
) {
  const reader = fakeReader(state);
  const scheme = new ExtendedExactSvmScheme(signer, {
    reader,
    maxSplits: options.maxSplits ?? 2,
    ataCreationSponsored: options.ataCreationSponsored ?? true,
    rentLedger: createSponsoredRentLedger(options.now ? { now: options.now } : {}),
    landing: { attempts: 1, delayMs: 0 },
  });
  return { scheme, reader };
}

describe('ExtendedExactSvmScheme', () => {
  it('advertises maxSplits and ataCreationSponsored beside feePayer', () => {
    const { scheme } = schemeOf(fakeSigner(), {}, { maxSplits: 3, ataCreationSponsored: true });
    expect(scheme.getExtra(keys.chain as Network)).toMatchObject({
      feePayer: keys.sponsor,
      maxSplits: 3,
      ataCreationSponsored: true,
    });
    const quiet = schemeOf(fakeSigner(), {}, { maxSplits: 0, ataCreationSponsored: false });
    expect(quiet.scheme.getExtra(keys.chain as Network)).toMatchObject({
      maxSplits: 0,
      ataCreationSponsored: false,
    });
    expect(
      () => new ExtendedExactSvmScheme(fakeSigner(), { reader: fakeReader(), maxSplits: 9 }),
    ).toThrow(RangeError);
  });

  it('sends a payment with no create and no split to the stock scheme unchanged', async () => {
    const c = await signedCase({});
    expect(extendedPathFor(c.payload, c.requirements)).toBe(false);
    const signer = fakeSigner();
    const { scheme, reader } = schemeOf(signer, { simulation: cleanSimulation() });
    const answer = await scheme.verify(c.payload, c.requirements);
    expect(answer).toMatchObject({ isValid: true, payer: keys.wallet });
    expect(signer.simulated).toEqual([payloadOfTransaction(c.payload)]);
    expect(reader.calls).toEqual([]);
  });

  it('answers a wire past the size limit the size reason itself, the stock scheme untouched', async () => {
    // A plain payment the stock scheme would take, padded with a trailing memo past 4096 bytes.
    const payment = await x402Payment(keys, {
      version: 1,
      after: [memoInstruction('p'.repeat(4096))],
    });
    expect(Buffer.from(payment.wire, 'base64').length).toBeGreaterThan(4096);
    const requirements = requirementsOf(payment);
    const payload = payloadOf(requirements, payment.wire);
    expect(extendedPathFor(payload, requirements)).toBe(true);
    const signer = fakeSigner();
    const { scheme, reader } = schemeOf(signer, {});
    expect(await scheme.verify(payload, requirements)).toMatchObject({
      isValid: false,
      invalidReason: 'invalid_exact_svm_payload_transaction_size_exceeded',
    });
    expect(await scheme.settle(payload, requirements)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_svm_payload_transaction_size_exceeded',
    });
    expect(signer.simulated).toEqual([]);
    expect(signer.sent).toEqual([]);
    expect(reader.calls).toEqual([]);
  });

  it('verifies a create or a split payment itself, the stock scheme untouched', async () => {
    const create = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    const split = await signedCase({ splits: twoSplits() });
    expect(extendedPathFor(create.payload, create.requirements)).toBe(true);
    expect(extendedPathFor(split.payload, split.requirements)).toBe(true);
    const signer = fakeSigner();
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation(1) });
    expect(await scheme.verify(create.payload, create.requirements)).toEqual({
      isValid: true,
      payer: keys.wallet,
    });
    const unmarked = requirementsOf(create.payment);
    expect(
      await scheme.verify(payloadOf(unmarked, payloadOfTransaction(create.payload)), unmarked),
    ).toMatchObject({ isValid: false, invalidReason: R.ataCreationNotAuthorized });
    expect(signer.simulated).toEqual([]);
  });

  it('settles a split payment once, confirming each leg; a second settle is a duplicate', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const signer = fakeSigner();
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation() });
    const first = await scheme.settle(c.payload, c.requirements);
    expect(first).toMatchObject({ success: true, payer: keys.wallet, network: keys.chain });
    expect(signer.sent).toHaveLength(1);
    const sent = decodeWire(signer.sent[0] ?? '', 'base64');
    expect(sent.signers.every((slot) => slot.signature !== null)).toBe(true);
    expect(first.transaction).toBe(
      getBase58Decoder().decode(sent.signers[0]?.signature ?? new Uint8Array()),
    );
    const second = await scheme.settle(c.payload, c.requirements);
    expect(second).toMatchObject({ success: false, errorReason: 'duplicate_settlement' });
    expect(signer.sent).toHaveLength(1);
  });

  it('answers post_settlement_transfer_not_confirmed when a leg did not land', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const signer = fakeSigner();
    signer.getConfirmedTransaction = async () => ({
      slot: 1n,
      meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
      transaction: { message: { accountKeys: [] } },
    });
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation() });
    expect(await scheme.settle(c.payload, c.requirements)).toMatchObject({
      success: false,
      errorReason: 'post_settlement_transfer_not_confirmed',
    });
  });

  it('confirms a send whose call threw after the node took it, under the fee payer signature', async () => {
    const c = await signedCase({ splits: twoSplits() });
    const signer = fakeSigner();
    const send = signer.sendTransaction.bind(signer);
    signer.sendTransaction = async (transaction, network) => {
      await send(transaction, network);
      throw new Error('fetch failed: the connection closed before the answer');
    };
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation() });
    const settled = await scheme.settle(c.payload, c.requirements);
    expect(signer.sent).toHaveLength(1);
    expect(settled).toMatchObject({
      success: true,
      transaction: getBase58Decoder().decode(
        decodeWire(signer.sent[0] ?? '', 'base64').signers[0]?.signature ?? new Uint8Array(),
      ),
    });
  });

  it("keeps a create's rent reserved and answers settlement_pending when that landing is not seen", async () => {
    const signer = fakeSigner();
    const send = signer.sendTransaction.bind(signer);
    signer.sendTransaction = async (transaction, network) => {
      await send(transaction, network);
      throw new Error('fetch failed');
    };
    signer.confirmTransaction = async () => {
      throw new Error('Transaction confirmation timeout');
    };
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation(1) });
    const first = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.settle(first.payload, first.requirements)).toMatchObject({
      success: false,
      errorReason: 'settlement_pending',
      transaction: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/),
    });
    // It may still land: the account's rent is not funded again meanwhile.
    const again = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.verify(again.payload, again.requirements)).toMatchObject({
      isValid: false,
      invalidReason: R.ataCreationNotAuthorized,
    });
  });

  it('releases at once when the node refused the send before taking it', async () => {
    const signer = fakeSigner();
    signer.sendTransaction = async () => {
      throw new SolanaError(
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
      );
    };
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation(1) });
    const first = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.settle(first.payload, first.requirements)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_svm_transaction_failed',
    });
    const again = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.verify(again.payload, again.requirements)).toMatchObject({ isValid: true });
  });

  it('remembers a sponsored creation for 24 h and will not fund it again inside the window', async () => {
    let clock = 1_000_000;
    const signer = fakeSigner();
    const { scheme } = schemeOf(signer, { simulation: cleanSimulation(1) }, { now: () => clock });
    const first = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.settle(first.payload, first.requirements)).toMatchObject({ success: true });
    // The owner closed the account: the next charge would have the fee payer fund it again.
    const again = await signedCase({ create: 'sponsor' }, { ataCreationRequired: true });
    expect(await scheme.verify(again.payload, again.requirements)).toMatchObject({
      isValid: false,
      invalidReason: R.ataCreationNotAuthorized,
    });
    clock += SPONSORED_RENT_WINDOW_MS;
    expect(await scheme.verify(again.payload, again.requirements)).toMatchObject({ isValid: true });
  });
});
