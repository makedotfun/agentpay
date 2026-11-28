import {
  type Address,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  type SignaturesMap,
  signBytes,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import { LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import type { FacilitatorSvmSigner } from '@x402/svm';
import { beforeAll, describe, expect, it } from 'vitest';
import { type DecodedTransaction, decodeWire, fillSignature } from '../decode.ts';
import { fakeReader, freshAddress, freshBlockhash, rentExemptAt } from '../fixtures.ts';
import {
  ENTRY_FEE_MEMO_PROGRAM,
  type EntryFeeX402Fixture,
  entryFeeHousePaid,
  entryFeeX402Door,
  type MakefunWorld,
  makefunReader,
  makefunWorld,
  tokenAccountInfo,
} from '../fixtures-makefun.ts';
import { associatedTokenAccount } from '../gate/rules.ts';
import type { GateAllowance, SimulationResult, X402ExactRequirement } from '../gate/types.ts';
import { ExtendedExactSvmScheme } from '../x402-facilitator.ts';
import {
  allowanceProblem,
  buildExactPayment,
  EXACT_COMPUTE_UNIT_LIMIT,
  EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  EXACT_MEMO_PROGRAM,
  type ExactPayment,
  ExactPaymentError,
  type ExactPaymentReader,
  type ExactRequirementsInput,
  exactComputeUnitLimit,
  readExactTerms,
  TOKEN_2022_PROGRAM,
} from './builder.ts';
import { readX402Layout } from './layout.ts';
import { type ExactSvmVerifyConfig, verifyExactSvmPayment } from './verify.ts';

let world: MakefunWorld;
let wallet: Address;
let house: Address;

beforeAll(async () => {
  world = await makefunWorld();
  wallet = world.keys.wallet.address;
  house = world.keys.houseFeePayer.address;
});

function wireOf(payment: ExactPayment): string {
  return getBase64EncodedWireTransaction(payment.transaction);
}

function decodedOf(payment: ExactPayment): DecodedTransaction {
  return decodeWire(wireOf(payment), 'base64');
}

/** The door's chain with the creator's token account missing (the fixture's house-paid door has it). */
function withoutCreatorAccount(fx: EntryFeeX402Fixture): ExactPaymentReader {
  const accounts = new Map(fx.chain.accounts);
  accounts.delete(world.tokenAccounts.creator);
  return makefunReader({ ...fx.chain, accounts });
}

async function buildDoor(
  fx: EntryFeeX402Fixture,
  requirements: ExactRequirementsInput = fx.requirement,
  reader: ExactPaymentReader = makefunReader(fx),
): Promise<ExactPayment> {
  return buildExactPayment({ requirements, payer: wallet, reader });
}

/**
 * The static check Make.fun's x402 door is held to, line by line, with both compute-budget
 * instructions always present: the failures, empty when the payment passes.
 */
async function doorCheckFailures(
  decoded: DecodedTransaction,
  requirement: X402ExactRequirement,
  client: Address,
): Promise<string[]> {
  const failures: string[] = [];
  const feePayer = requirement.extra.feePayer;
  // A version-0 message, no lookup table.
  if (decoded.version !== 0) failures.push(`version ${decoded.version}, not 0`);
  if (decoded.addressTableLookups.length > 0) failures.push('it loads a lookup table');
  // The fee payer is `extra.feePayer` and is named in no instruction.
  if (decoded.feePayer !== feePayer) failures.push(`the fee payer is ${decoded.feePayer}`);
  for (const ix of decoded.instructions) {
    if (ix.programAddress === feePayer || ix.accounts.some((a) => a === feePayer)) {
      failures.push(`instruction ${ix.index} names the fee payer`);
    }
  }
  // The signers are the client and the house alone.
  const signers = decoded.signers.map((slot) => slot.address).sort();
  if (JSON.stringify(signers) !== JSON.stringify([client, feePayer].sort())) {
    failures.push(`the signers are ${signers.join(', ')}`);
  }
  // A compute unit limit and price: both, first.
  const [limit, price, ...rest] = decoded.instructions;
  if (limit?.kind !== 'compute-unit-limit') failures.push('no compute unit limit first');
  if (price?.kind !== 'compute-unit-price') failures.push('no compute unit price second');
  // One transferChecked per leg, from the client's own token account, the client as authority, to
  // the token account derived from that leg's payTo, for exactly the leg's amount; in leg order.
  const splits = requirement.extra.splits ?? [];
  const legs = [
    {
      payTo: requirement.payTo,
      amount: BigInt(requirement.amount) - splits.reduce((s, x) => s + BigInt(x.amount), 0n),
    },
    ...splits.map((s) => ({ payTo: s.payTo, amount: BigInt(s.amount) })),
  ];
  const mint = requirement.asset as Address;
  const own = await associatedTokenAccount(client, mint);
  const transfers = rest.filter((ix) => ix.kind === 'token-transfer-checked');
  if (transfers.length !== legs.length) {
    failures.push(`${transfers.length} transfers for ${legs.length} legs`);
  }
  for (const [i, leg] of legs.entries()) {
    const t = transfers[i];
    if (t?.kind !== 'token-transfer-checked') continue;
    if (t.programAddress !== TOKEN_PROGRAM_ADDRESS) failures.push(`leg ${i} is not SPL Token`);
    if (t.source !== own) failures.push(`leg ${i} is not from the client's own token account`);
    if (t.authority !== client) failures.push(`leg ${i}'s authority is not the client`);
    if (t.mint !== mint) failures.push(`leg ${i} moves another mint`);
    if (t.destination !== (await associatedTokenAccount(leg.payTo as Address, mint))) {
      failures.push(`leg ${i} is not to ${leg.payTo}'s token account`);
    }
    if (t.amount !== leg.amount) failures.push(`leg ${i} is ${t.amount}, not ${leg.amount}`);
    if (t.extraAccounts.length > 0) failures.push(`leg ${i} carries extra accounts`);
  }
  // One memo, equal to `extra.memo`.
  const memos = rest.filter((ix) => ix.kind === 'memo');
  if (memos.length !== 1) failures.push(`${memos.length} memos`);
  const memo = memos[0];
  if (memo?.kind === 'memo' && memo.text !== requirement.extra.memo) {
    failures.push(`the memo is ${JSON.stringify(memo.text)}`);
  }
  // Nothing else.
  const extra = rest.filter((ix) => ix.kind !== 'token-transfer-checked' && ix.kind !== 'memo');
  for (const ix of extra) failures.push(`instruction ${ix.index} (${ix.kind}) is none of these`);
  return failures;
}

describe("buildExactPayment: Make.fun's x402 door", () => {
  it("passes every line of the door's static check, and the check refuses what is not the door", async () => {
    for (const creator of [0n, 1_000_000n]) {
      const fx = entryFeeX402Door(world, { creator });
      const payment = await buildDoor(fx);
      expect(await doorCheckFailures(decodedOf(payment), fx.requirement, wallet)).toEqual([]);
    }
    // The check is not vacuous: the house-paid quote is legacy, memo first, with a reference.
    const quote = entryFeeHousePaid(world);
    const door = entryFeeX402Door(world).requirement;
    expect(await doorCheckFailures(decodeWire(quote.wire, 'base64'), door, wallet)).not.toEqual([]);
  });

  it("reads back through the x402 SVM spec's section 5.7 layout, its legs the challenge’s", async () => {
    const fx = entryFeeX402Door(world, { creator: 250_000n });
    const payment = await buildDoor(fx);
    const read = readX402Layout(decodedOf(payment).instructions);
    if (!read.ok) throw new Error(read.why);
    const { layout } = read;
    expect(layout.limit?.units).toBe(exactComputeUnitLimit(0, 2));
    expect(layout.price?.microLamports).toBe(EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS);
    expect(layout.creates).toEqual([]);
    expect(layout.guards).toEqual([]);
    expect([layout.primary, ...layout.splits].map((t) => [t.destination, t.amount])).toEqual(
      payment.legs.map((leg) => [leg.destination, leg.amount]),
    );
    expect(layout.memo?.text).toBe('make.fun entry fee paid-bounty');
    expect(layout.memo?.program).toBe(EXACT_MEMO_PROGRAM);
  });

  it("compiles to the door fixture's message bytes exactly, with one split and with two", async () => {
    for (const creator of [0n, 1_000_000n]) {
      const fx = entryFeeX402Door(world, { creator });
      const payment = await buildDoor(fx);
      expect(Buffer.from(payment.transaction.messageBytes).toString('hex')).toBe(
        Buffer.from(fx.messageBytes).toString('hex'),
      );
      const limit = decodedOf(payment).instructions[0];
      expect(limit?.kind === 'compute-unit-limit' && limit.units).toBe(
        creator === 0n ? 28_000 : 36_000,
      );
    }
    expect(EXACT_MEMO_PROGRAM).toBe(ENTRY_FEE_MEMO_PROGRAM);
    expect(EXACT_MEMO_PROGRAM).toBe(LEGACY_MEMO_PROGRAM_ADDRESS_V3);
  });
});

describe('buildExactPayment: amounts', () => {
  it('pays each split exactly its amount and the remainder to payTo', async () => {
    const fx = entryFeeX402Door(world, { amount: 7_000_001n, fund: 1_000_000n, creator: 333_333n });
    const payment = await buildDoor(fx);
    const transfers = decodedOf(payment).instructions.filter(
      (ix) => ix.kind === 'token-transfer-checked',
    );
    expect(transfers.map((t) => [t.destination, t.amount])).toEqual([
      [world.vault, 5_666_668n],
      [world.tokenAccounts.fund, 1_000_000n],
      [world.tokenAccounts.creator, 333_333n],
    ]);
    expect(transfers.reduce((sum, t) => sum + t.amount, 0n)).toBe(7_000_001n);
    expect(payment.terms.primary).toBe(5_666_668n);
    for (const t of transfers) expect(t.decimals).toBe(6);
  });

  it('refuses splits that leave payTo nothing, and amounts that are not u64 base units', () => {
    const base = entryFeeX402Door(world).requirement;
    const cases: ExactRequirementsInput[] = [
      { ...base, extra: { ...base.extra, splits: [{ payTo: house, amount: base.amount }] } },
      { ...base, amount: '05000000' },
      { ...base, amount: '18446744073709551616' },
      { ...base, extra: { ...base.extra, splits: [{ payTo: base.payTo, amount: '1' }] } },
    ];
    for (const requirements of cases) {
      const read = readExactTerms(requirements, wallet);
      expect(read.ok ? null : read.reason).toBe('invalid_requirements');
    }
  });
});

describe('buildExactPayment: the lifetime', () => {
  it('uses extra.recentBlockhash with lastValidBlockHeight, as a number or a decimal string', async () => {
    const fx = entryFeeX402Door(world);
    const payment = await buildDoor(fx);
    expect(payment.blockhash).toBe(fx.blockhash);
    expect(payment.lastValidBlockHeight).toBe(fx.lastValidBlockHeight);
    const asText = {
      ...fx.requirement,
      extra: { ...fx.requirement.extra, lastValidBlockHeight: String(fx.lastValidBlockHeight) },
    };
    expect((await buildDoor(fx, asText)).lastValidBlockHeight).toBe(fx.lastValidBlockHeight);
  });

  it('uses extra.recentBlockhash without lastValidBlockHeight', async () => {
    const fx = entryFeeX402Door(world);
    const { lastValidBlockHeight: _dropped, ...extra } = fx.requirement.extra;
    const payment = await buildDoor(fx, { ...fx.requirement, extra });
    expect(payment.blockhash).toBe(fx.blockhash);
    expect(payment.lastValidBlockHeight).toBeNull();
    expect(payment.terms.requirement.extra).not.toHaveProperty('lastValidBlockHeight');
    expect(decodedOf(payment).lifetime).toEqual({ kind: 'blockhash', blockhash: fx.blockhash });
    expect(await doorCheckFailures(decodedOf(payment), fx.requirement, wallet)).toEqual([]);
  });

  it('fetches one through the reader when the challenge has none, or a malformed one', async () => {
    const fx = entryFeeX402Door(world);
    const latest = { blockhash: freshBlockhash(), lastValidBlockHeight: 99n };
    const reader: ExactPaymentReader = {
      accountOwners: makefunReader(fx).accountOwners,
      latestBlockhash: async () => latest,
    };
    const { recentBlockhash: _dropped, ...extra } = fx.requirement.extra;
    for (const requirements of [
      { ...fx.requirement, extra },
      { ...fx.requirement, extra: { ...extra, recentBlockhash: 'not a blockhash' } },
    ]) {
      const payment = await buildDoor(fx, requirements, reader);
      expect([payment.blockhash, payment.lastValidBlockHeight]).toEqual([latest.blockhash, 99n]);
    }
    const noFetch = buildDoor(fx, { ...fx.requirement, extra }, makefunReader(fx));
    await expect(noFetch).rejects.toMatchObject({ reason: 'no_blockhash' });
  });
});

describe('buildExactPayment: layout cases', () => {
  it("builds the plain case in the reference client's layout: limit, price, transfer, memo", async () => {
    const fx = entryFeeX402Door(world, { fund: 0n });
    const { memo: _memo, splits: _splits, ...extra } = fx.requirement.extra;
    const payment = await buildDoor(fx, { ...fx.requirement, extra });
    const ixs = decodedOf(payment).instructions;
    expect(ixs.map((ix) => ix.programAddress)).toEqual([
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      LEGACY_MEMO_PROGRAM_ADDRESS_V3,
    ]);
    expect(payment.computeUnitLimit).toBe(EXACT_COMPUTE_UNIT_LIMIT);
    // No extra.memo: 16 random bytes as hex, fresh each time.
    expect(payment.memo).toMatch(/^[0-9a-f]{32}$/);
    expect((await buildDoor(fx, { ...fx.requirement, extra })).memo).not.toBe(payment.memo);
    const memo = ixs[3];
    expect(memo?.kind === 'memo' && memo.text).toBe(payment.memo);
  });

  it('creates a marked recipient’s missing account, funded by the fee payer; never an unmarked or existing one', async () => {
    const fx = entryFeeX402Door(world, { creator: 1_000_000n });
    const r = fx.requirement;
    const splits = (r.extra.splits ?? []).map((s) => ({ ...s, ataCreationRequired: true }));
    const marked = { ...r, extra: { ...r.extra, ataCreationRequired: true, splits } };
    // The vault and the fund's account exist; the creator's does not.
    const payment = await buildDoor(fx, marked, withoutCreatorAccount(fx));
    const ixs = decodedOf(payment).instructions;
    const creates = ixs.filter((ix) => ix.kind === 'ata-create-idempotent');
    expect(creates).toHaveLength(1);
    const [create] = creates;
    if (create?.kind !== 'ata-create-idempotent') throw new Error('no create');
    expect(create.programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect([create.payer, create.ata, create.owner, create.mint]).toEqual([
      house,
      world.tokenAccounts.creator,
      world.keys.creator.address,
      world.mint,
    ]);
    expect(payment.created).toEqual([world.tokenAccounts.creator]);
    expect(payment.computeUnitLimit).toBe(EXACT_COMPUTE_UNIT_LIMIT + 60_000 + 2 * 8_000);
    const read = readX402Layout(ixs);
    if (!read.ok) throw new Error(read.why);
    expect(read.layout.creates).toHaveLength(1);
    // The fee payer stands in the create alone.
    for (const ix of ixs) {
      if (ix.kind !== 'ata-create-idempotent') expect(ix.accounts).not.toContain(house);
    }

    // Unmarked: no create, even though the account is missing.
    const unmarked = await buildDoor(fx, r, withoutCreatorAccount(fx));
    expect(decodedOf(unmarked).instructions.map((ix) => ix.kind)).not.toContain(
      'ata-create-idempotent',
    );
    // Marked and existing: no create.
    const accounts = new Map(fx.chain.accounts);
    accounts.set(world.tokenAccounts.creator, tokenAccountInfo(world.keys.creator.address, 0n));
    const existing = await buildDoor(fx, marked, makefunReader({ ...fx.chain, accounts }));
    expect(existing.created).toEqual([]);
  });
});

describe('readExactTerms: what is not paid', () => {
  it('refuses a facilitator that takes version 1 only, or a malformed version list', () => {
    const r = entryFeeX402Door(world).requirement;
    for (const transactionVersions of [[1], ['0'], [0, 'legacy'], 0]) {
      const read = readExactTerms({ ...r, extra: { ...r.extra, transactionVersions } }, wallet);
      expect(read.ok ? null : read.reason).toBe('unsupported_transaction_version');
    }
    const both = readExactTerms(
      { ...r, extra: { ...r.extra, transactionVersions: [1, 0] } },
      wallet,
    );
    expect(both.ok).toBe(true);
    const { transactionVersions: _absent, ...extra } = r.extra;
    expect(readExactTerms({ ...r, extra }, wallet).ok).toBe(true);
  });

  it('refuses no fee payer, the payer as fee payer, another scheme, and a network that is not Solana', () => {
    const r = entryFeeX402Door(world).requirement;
    const { feePayer: _absent, ...extra } = r.extra;
    const reasons = [
      readExactTerms({ ...r, extra }, wallet),
      readExactTerms({ ...r, extra: { ...r.extra, feePayer: wallet } }, wallet),
      readExactTerms({ ...r, scheme: 'upto' }, wallet),
      readExactTerms({ ...r, network: 'eip155:8453' }, wallet),
      readExactTerms({ ...r, network: 'solana' }, wallet),
    ].map((read) => (read.ok ? null : read.reason));
    expect(reasons).toEqual([
      'missing_fee_payer',
      'fee_payer_is_payer',
      'not_exact',
      'unsupported_network',
      'unsupported_network',
    ]);
  });

  it('refuses a mint whose decimals it does not know, unless given', async () => {
    const fx = entryFeeX402Door(world);
    const other = { ...fx.requirement, asset: world.keys.stranger.address };
    const build = (decimals?: number) =>
      buildExactPayment({
        requirements: other,
        payer: wallet,
        reader: makefunReader(fx),
        ...(decimals === undefined ? {} : { decimals }),
      });
    await expect(build()).rejects.toBeInstanceOf(ExactPaymentError);
    await expect(build()).rejects.toMatchObject({ reason: 'unknown_decimals' });
    const payment = await build(9);
    expect(payment.decimals).toBe(9);
  });

  it('refuses an asset of Token-2022 under its own name, named by the challenge or read off the chain, before building', async () => {
    const fx = entryFeeX402Door(world);
    const r = fx.requirement;
    const words = (mint: string) =>
      `the asset ${mint} is of the Token-2022 program, a token program this wallet does not pay ` +
      `with: it pays SPL Token (${TOKEN_PROGRAM_ADDRESS}) assets only`;

    // Named by the challenge's extra.tokenProgram: refused on the terms alone.
    const hinted = readExactTerms(
      { ...r, extra: { ...r.extra, tokenProgram: TOKEN_2022_PROGRAM } },
      wallet,
    );
    expect(hinted.ok ? null : [hinted.reason, hinted.why]).toEqual([
      'token_program_unsupported',
      words(r.asset),
    ]);
    const spl = readExactTerms(
      { ...r, extra: { ...r.extra, tokenProgram: TOKEN_PROGRAM_ADDRESS } },
      wallet,
    );
    expect(spl.ok).toBe(true);
    const odd = readExactTerms({ ...r, extra: { ...r.extra, tokenProgram: 'not one' } }, wallet);
    expect(odd.ok ? null : odd.reason).toBe('invalid_requirements');

    // Read off the chain: the mint's owner is the Token-2022 program, with or without decimals.
    const mint = freshAddress();
    const accounts = new Map(fx.chain.accounts);
    accounts.set(mint, { programOwner: TOKEN_2022_PROGRAM, lamports: 1_461_600n });
    const reader = makefunReader({ ...fx.chain, accounts });
    for (const decimals of [undefined, 6]) {
      const build = buildExactPayment({
        requirements: { ...r, asset: mint },
        payer: wallet,
        reader,
        ...(decimals === undefined ? {} : { decimals }),
      });
      await expect(build).rejects.toBeInstanceOf(ExactPaymentError);
      await expect(build).rejects.toMatchObject({
        reason: 'token_program_unsupported',
        message: words(mint),
      });
    }
    expect(reader.callsTo('accountOwners').map((call) => call.args[0])).toEqual([[mint], [mint]]);

    // The chain's USDC (an SPL Token mint) is never read for its program.
    const usdc = makefunReader(fx);
    await buildDoor(fx, r, usdc);
    for (const call of usdc.callsTo('accountOwners')) expect(call.args[0]).not.toContain(r.asset);
  });

  it('builds a message the transaction decoder reads with only the two signer slots, both empty', async () => {
    const fx = entryFeeX402Door(world);
    const payment = await buildDoor(fx);
    const tx = getTransactionDecoder().decode(Buffer.from(wireOf(payment), 'base64'));
    expect(Object.entries(tx.signatures)).toEqual([
      [house, null],
      [wallet, null],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// The payee's side: every kind of payment the builder makes verifies

/** The built payment with the wallet's slot signed, every other slot as it came. */
async function signedWire(payment: ExactPayment): Promise<string> {
  const signature = await signBytes(
    world.keys.wallet.keyPair.privateKey,
    payment.transaction.messageBytes,
  );
  const signatures: SignaturesMap = { ...payment.transaction.signatures, [wallet]: signature };
  return getBase64EncodedWireTransaction({
    messageBytes: payment.transaction.messageBytes,
    signatures,
  });
}

function accepted(requirements: ExactRequirementsInput): PaymentRequirements {
  return {
    scheme: 'exact',
    network: requirements.network as Network,
    asset: requirements.asset,
    amount: requirements.amount,
    payTo: requirements.payTo,
    maxTimeoutSeconds: requirements.maxTimeoutSeconds ?? 60,
    extra: { ...requirements.extra },
  };
}

/**
 * A clean simulation: the house pays two signatures, and the rent of each account it creates at
 * mainnet's figure, the one the fixtures' reader answers.
 */
function cleanSimulation(created: number): SimulationResult {
  const start = 5_000_000_000n;
  return {
    ok: true,
    unitsConsumed: 40_000n,
    preLamports: [start],
    postLamports: [start - 10_000n - BigInt(created) * rentExemptAt(165)],
    preTokenBalances: [],
    postTokenBalances: [],
    postAccounts: [],
    logs: [],
  };
}

const VERIFY: Omit<ExactSvmVerifyConfig, 'feePayers'> = {
  maxSplits: 8,
  ataCreationSponsored: true,
  transactionVersions: [0],
  maxComputeUnits: 400_000,
  maxPriceMicroLamports: 5_000_000,
};

/** The house key as `@x402/svm`'s facilitator signer: it signs and simulates, and sends nothing. */
function houseSigner(): FacilitatorSvmSigner {
  return {
    getAddresses: () => [house],
    signTransaction: async (transaction) => {
      const decoded = decodeWire(transaction, 'base64');
      const signature = await signBytes(
        world.keys.houseFeePayer.keyPair.privateKey,
        decoded.messageBytes,
      );
      return fillSignature(decoded, house, signature, 'base64');
    },
    simulateTransaction: async () => {},
    sendTransaction: async () => {
      throw new Error('verification sends nothing');
    },
    confirmTransaction: async () => {
      throw new Error('verification confirms nothing');
    },
  };
}

describe("the payee's verifier takes every payment the builder makes", () => {
  /** Each kind: plain, a sponsored create for a marked recipient, splits (all version 0). */
  async function kinds(): Promise<
    { name: string; requirements: ExactRequirementsInput; payment: ExactPayment }[]
  > {
    const plainFx = entryFeeX402Door(world, { fund: 0n });
    const { splits: _none, ...plainExtra } = plainFx.requirement.extra;
    const plain = { ...plainFx.requirement, extra: plainExtra };
    const { memo: _memo, ...nonceExtra } = plainExtra;
    const nonce = { ...plainFx.requirement, extra: nonceExtra };

    const splitFx = entryFeeX402Door(world, { creator: 1_000_000n });
    const r = splitFx.requirement;
    const markedSplits = (r.extra.splits ?? []).map((s) => ({ ...s, ataCreationRequired: true }));
    const create = { ...r, extra: { ...r.extra, splits: markedSplits } };

    return [
      { name: 'plain', requirements: plain, payment: await buildDoor(plainFx, plain) },
      { name: 'plain, nonce memo', requirements: nonce, payment: await buildDoor(plainFx, nonce) },
      { name: 'splits', requirements: r, payment: await buildDoor(splitFx, r) },
      {
        name: 'sponsored create',
        requirements: create,
        payment: await buildDoor(splitFx, create, withoutCreatorAccount(splitFx)),
      },
    ];
  }

  it('verifyExactSvmPayment verifies each, the create funded by the house', async () => {
    const all = await kinds();
    expect(all.map((k) => [k.name, k.payment.created.length])).toEqual([
      ['plain', 0],
      ['plain, nonce memo', 0],
      ['splits', 0],
      ['sponsored create', 1],
    ]);
    for (const { name, requirements, payment } of all) {
      const accept = accepted(requirements);
      const payload: PaymentPayload = {
        x402Version: 2,
        accepted: accept,
        payload: { transaction: await signedWire(payment) },
      };
      const reader = fakeReader({ simulation: cleanSimulation(payment.created.length) });
      const verdict = await verifyExactSvmPayment(payload, accept, reader, {
        ...VERIFY,
        feePayers: [house],
      });
      if (!verdict.ok) throw new Error(`${name}: ${verdict.reason}: ${verdict.why}`);
      expect(verdict.payer).toBe(wallet);
      expect(verdict.legs.map((l) => [l.destination, l.amount])).toEqual(
        payment.legs.map((l) => [l.destination, l.amount]),
      );
      expect(verdict.fundedCreates.map((c) => c.ata)).toEqual(payment.created);
    }
  });

  it('ExtendedExactSvmScheme verifies each: the plain ones through the stock @x402/svm scheme', async () => {
    for (const { name, requirements, payment } of await kinds()) {
      const accept = accepted(requirements);
      const payload: PaymentPayload = {
        x402Version: 2,
        accepted: accept,
        payload: { transaction: await signedWire(payment) },
      };
      const scheme = new ExtendedExactSvmScheme(houseSigner(), {
        reader: fakeReader({ simulation: cleanSimulation(payment.created.length) }),
        maxSplits: 2,
        ataCreationSponsored: true,
      });
      const answer = await scheme.verify(payload, accept);
      expect(answer, name).toMatchObject({ isValid: true, payer: wallet });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// From an allowance: the owner's token account, the payer its SPL delegate

describe("buildExactPayment: source 'allowance'", () => {
  async function ownersAllowance(): Promise<GateAllowance> {
    const owner = world.keys.other.address;
    return {
      owner,
      mint: world.mint,
      token_account: await associatedTokenAccount(owner, world.mint),
    };
  }

  it('keeps the stock layout: only the transfers’ source differs, and the payee’s verifiers take it', async () => {
    const allowance = await ownersAllowance();
    const fx = entryFeeX402Door(world, { creator: 1_000_000n });
    const r = fx.requirement;
    const own = await buildDoor(fx, r);
    const drawn = await buildExactPayment({
      requirements: r,
      payer: wallet,
      reader: makefunReader(fx),
      source: 'allowance',
      allowance,
    });
    expect([drawn.source, drawn.sourceKind]).toEqual([allowance.token_account, 'allowance']);
    expect([own.source, own.sourceKind]).toEqual([world.tokenAccounts.wallet, 'own']);

    // Instruction for instruction the same, the payer the authority of each leg; only the source moves.
    const ownIxs = decodedOf(own).instructions;
    const drawnIxs = decodedOf(drawn).instructions;
    expect(drawnIxs.map((ix) => [ix.kind, ix.programAddress])).toEqual(
      ownIxs.map((ix) => [ix.kind, ix.programAddress]),
    );
    for (const [i, ix] of drawnIxs.entries()) {
      const mine = ownIxs[i];
      if (ix.kind !== 'token-transfer-checked' || mine?.kind !== 'token-transfer-checked') {
        if (ix.kind !== 'memo') expect(ix.data).toEqual(mine?.data);
        continue;
      }
      expect([ix.source, ix.authority]).toEqual([allowance.token_account, wallet]);
      expect([ix.mint, ix.destination, ix.amount, ix.decimals]).toEqual([
        mine.mint,
        mine.destination,
        mine.amount,
        mine.decimals,
      ]);
    }
    // The door's static check passes but for the one line an allowance changes: the source.
    expect(await doorCheckFailures(decodedOf(drawn), r, wallet)).toEqual(
      drawn.legs.map((_, i) => `leg ${i} is not from the client's own token account`),
    );
    const read = readX402Layout(drawnIxs);
    if (!read.ok) throw new Error(read.why);
    expect(
      [read.layout.primary, ...read.layout.splits].map((t) => [t.destination, t.amount]),
    ).toEqual(drawn.legs.map((leg) => [leg.destination, leg.amount]));

    // The facilitators read the transfer (authority, mint, destination, amount), never its source.
    const accept = accepted(r);
    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: accept,
      payload: { transaction: await signedWire(drawn) },
    };
    const verdict = await verifyExactSvmPayment(
      payload,
      accept,
      fakeReader({ simulation: cleanSimulation(0) }),
      { ...VERIFY, feePayers: [house] },
    );
    if (!verdict.ok) throw new Error(`${verdict.reason}: ${verdict.why}`);
    expect(verdict.payer).toBe(wallet);
    const plainFx = entryFeeX402Door(world, { fund: 0n });
    const { splits: _none, ...plainExtra } = plainFx.requirement.extra;
    const plain = { ...plainFx.requirement, extra: plainExtra };
    const plainDrawn = await buildExactPayment({
      requirements: plain,
      payer: wallet,
      reader: makefunReader(plainFx),
      source: 'allowance',
      allowance,
    });
    const plainAccept = accepted(plain);
    const stock = new ExtendedExactSvmScheme(houseSigner(), {
      reader: fakeReader({ simulation: cleanSimulation(0) }),
      maxSplits: 2,
      ataCreationSponsored: true,
    });
    const answer = await stock.verify(
      {
        x402Version: 2,
        accepted: plainAccept,
        payload: { transaction: await signedWire(plainDrawn) },
      },
      plainAccept,
    );
    expect(answer).toMatchObject({ isValid: true, payer: wallet });
  });

  it('refuses an allowance it cannot draw on: none, another mint, the payer’s or the fee payer’s, not an address', async () => {
    const allowance = await ownersAllowance();
    const fx = entryFeeX402Door(world);
    const build = (a: GateAllowance | undefined) =>
      buildExactPayment({
        requirements: fx.requirement,
        payer: wallet,
        reader: makefunReader(fx),
        source: 'allowance',
        ...(a === undefined ? {} : { allowance: a }),
      });
    for (const a of [
      undefined,
      { ...allowance, mint: world.keys.stranger.address },
      { ...allowance, owner: wallet },
      { ...allowance, owner: house },
      { ...allowance, token_account: 'not an address' },
    ]) {
      await expect(build(a)).rejects.toMatchObject({ reason: 'allowance_mismatch' });
    }
    expect(allowanceProblem(wallet, { mint: world.mint, feePayer: house }, allowance)).toBeNull();
    // With source 'own' the allowance is unread.
    const own = await buildExactPayment({
      requirements: fx.requirement,
      payer: wallet,
      reader: makefunReader(fx),
      allowance: { ...allowance, mint: world.keys.stranger.address },
    });
    expect(own.sourceKind).toBe('own');
  });
});

describe('buildExactPayment: a live priority fee', () => {
  /** The plain door (no split, no create: 20 000 units) for `amount`, with `extra` added. */
  function plain(amount: bigint, extra: Record<string, unknown> = {}) {
    const fx = entryFeeX402Door(world, { fund: 0n });
    const { splits: _splits, ...rest } = fx.requirement.extra;
    const requirements = {
      ...fx.requirement,
      amount: amount.toString(),
      extra: { ...rest, ...extra },
    };
    return { fx, requirements };
  }

  /** The door's reader, answering `fees` (or throwing) for the recent prioritization fees. */
  function feeReader(fx: EntryFeeX402Fixture, fees: readonly bigint[] | Error) {
    const asked: (readonly Address[])[] = [];
    const reader: ExactPaymentReader = {
      accountOwners: makefunReader(fx).accountOwners,
      recentPrioritizationFees: async (writable) => {
        asked.push(writable);
        if (fees instanceof Error) throw fees;
        return fees;
      },
    };
    return { reader, asked };
  }

  /** The price the message itself carries: what the gate reads the fee from. */
  function priceIn(payment: ExactPayment): bigint | undefined {
    const price = decodedOf(payment).instructions[1];
    return price?.kind === 'compute-unit-price' ? price.microLamports : undefined;
  }

  const FIVE_USDC = 5_000_000n;

  it('sets the 75th percentile of the non-zero fees, over the accounts the payment writes', async () => {
    const { fx, requirements } = plain(FIVE_USDC);
    const { reader, asked } = feeReader(fx, [0n, 0n, 400n, 100n, 0n, 300n, 200n]);
    const payment = await buildDoor(fx, requirements, reader);
    expect(payment.computeUnitPriceMicroLamports).toBe(300n);
    expect(priceIn(payment)).toBe(300n);
    // The fee payer, the payer's token account and the destination: what the payment writes.
    expect(asked).toEqual([[house, payment.source, payment.legs[0]?.destination]]);
    expect(asked[0]).not.toContain(world.mint);
  });

  it('is the floor, 1, when every slot saw none', async () => {
    const { fx, requirements } = plain(FIVE_USDC);
    const payment = await buildDoor(fx, requirements, feeReader(fx, [0n, 0n, 0n]).reader);
    expect(priceIn(payment)).toBe(1n);
  });

  it("is clamped to the stated cap: 10 000 when none is stated, else the challenge's", async () => {
    const { fx, requirements } = plain(FIVE_USDC);
    const busy = feeReader(fx, [1_737_858n, 1_737_858n]).reader;
    expect(priceIn(await buildDoor(fx, requirements, busy))).toBe(10_000n);
    const stated = plain(FIVE_USDC, { maxPriorityFeeMicroLamports: 2_000 }).requirements;
    expect(priceIn(await buildDoor(fx, stated, busy))).toBe(2_000n);
    // A relay's quote states it to the builder directly.
    const relayed = await buildExactPayment({
      requirements,
      payer: wallet,
      reader: busy,
      priorityFeeCap: 3_000n,
    });
    expect(priceIn(relayed)).toBe(3_000n);
  });

  it("is clamped to the verifier's 5 000 000, whatever the payee states", async () => {
    const { fx, requirements } = plain(1_000_000_000_000n, {
      maxPriorityFeeMicroLamports: '50000000',
    });
    const busy = feeReader(fx, [40_000_000n]).reader;
    const payment = await buildDoor(fx, requirements, busy);
    expect(priceIn(payment)).toBe(5_000_000n);
  });

  it('is clamped so the whole priority fee is at most 1% of the amount, never below 1', async () => {
    // 0.001 USDC: 1% is 10 units, at 20 000 units a price of 500.
    const { fx, requirements } = plain(1_000n);
    const busy = feeReader(fx, [9_000n]).reader;
    const payment = await buildDoor(fx, requirements, busy);
    expect(priceIn(payment)).toBe(500n);
    expect((500n * BigInt(payment.computeUnitLimit)) / 1_000_000n).toBe(10n);
    // 1 unit: 1% is under a lamport, and the floor still pays 1.
    const tiny = plain(1n).requirements;
    expect(priceIn(await buildDoor(fx, tiny, busy))).toBe(1n);
  });

  it('builds at 1 when the fee read fails, and adds no refusal', async () => {
    const { fx, requirements } = plain(FIVE_USDC);
    const { reader, asked } = feeReader(fx, new Error('getRecentPrioritizationFees failed'));
    const payment = await buildDoor(fx, requirements, reader);
    expect(asked).toHaveLength(1);
    expect(priceIn(payment)).toBe(1n);
  });

  it("builds at 1 with the policy's fixed, and does not read the fees", async () => {
    const { fx, requirements } = plain(FIVE_USDC);
    const { reader, asked } = feeReader(fx, [9_000n]);
    const payment = await buildExactPayment({
      requirements,
      payer: wallet,
      reader,
      priorityFee: 'fixed',
    });
    expect(priceIn(payment)).toBe(EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS);
    expect(asked).toEqual([]);
  });
});
