import { type Address, blockhash, createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { decodeWire } from '../decode.ts';
import { type FakeReader, freshAddress } from '../fixtures.ts';
import {
  type EntryFeeX402Fixture,
  entryFeeX402Door,
  MAKEFUN_CHAIN,
  MAKEFUN_ORIGIN,
  type MakefunWorld,
  makefunKeys,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  type TestRails,
  testRails,
  tokenAccountInfo,
} from '../fixtures-makefun.ts';
import { associatedTokenAccount } from '../gate/rules.ts';
import type { GateAllowance, GateDecision, QuoteContext } from '../gate/types.ts';
import { judgeTransaction } from '../gate.ts';
import { verify } from '../keys.ts';
import { createChainReader, type FetchLike } from '../rpc.ts';
import {
  createSolanaSigner,
  SignerRefusal,
  type SolanaSigner,
  type TransactionJudgement,
} from '../signer.ts';
import { buildExactPayment, ExactPaymentError, TOKEN_2022_PROGRAM } from './builder.ts';
import { readX402Layout, x402ExpectedLegs } from './layout.ts';
import {
  EXACT_SETTLES_WITHIN_SECS,
  SOLANA_EXACT_REFUSED_OUTRIGHT,
  type SolanaExactRail,
  type SolanaExactReader,
  solanaExact,
} from './rail.ts';

/**
 * The rail over the whole gate: the wallet's signer judges every transaction with
 * `judgeTransaction` under the Make.fun test rails, as the wallet would, and its seed lives only in
 * this test's memory behind `unseal`.
 */

let world: MakefunWorld;
let rails: TestRails;
let wallet: Address;
let seed: Uint8Array;

beforeAll(async () => {
  seed = crypto.getRandomValues(new Uint8Array(32));
  const walletSigner = await createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(seed));
  const keys = { ...(await makefunKeys()), wallet: walletSigner };
  world = await makefunWorld(keys);
  rails = await testRails(keys);
  wallet = walletSigner.address;
});

interface Harness {
  fx: EntryFeeX402Fixture;
  /** The challenge's accept, as `@x402/core` hands it over. */
  accept: PaymentRequirements;
  /** The fixture's chain, as the gate and the rail read it. */
  reader: FakeReader & SolanaExactReader;
  signer: SolanaSigner;
  rail: SolanaExactRail;
  unseal: Mock<() => Promise<Uint8Array>>;
  judged: Mock<(request: TransactionJudgement) => Promise<GateDecision>>;
}

let h: Harness;

/** `gateBlockhashes`: what the gate's reader takes as still valid, beyond the fixture's own. */
function harness(fx: EntryFeeX402Fixture, gateBlockhashes: readonly string[] = []): Harness {
  const fixtureReader = makefunReader(fx, { blockhashes: [fx.blockhash, ...gateBlockhashes] });
  const reader: FakeReader & SolanaExactReader = {
    ...fixtureReader,
    latestBlockhash: async () => ({
      blockhash: blockhash(fx.blockhash),
      lastValidBlockHeight: fx.lastValidBlockHeight,
    }),
  };
  const unseal = vi.fn(async () => Uint8Array.from(seed));
  const judged = vi.fn(
    async (request: TransactionJudgement): Promise<GateDecision> =>
      judgeTransaction({
        wire: request.wire,
        encoding: request.encoding,
        wallet,
        chain: MAKEFUN_CHAIN,
        rails: [rails.pinned],
        policy: makefunPolicy(),
        reader,
        ...(request.quote === undefined ? {} : { quote: request.quote }),
      }),
  );
  const signer = createSolanaSigner({
    address: wallet,
    judge: {
      transaction: judged,
      message: async () => {
        throw new Error('the rail signs no message');
      },
    },
    unseal,
  });
  const rail = solanaExact({ signer, reader, chains: [MAKEFUN_CHAIN] });
  const accept = fx.requirement as unknown as PaymentRequirements;
  return { fx, accept, reader, signer, rail, unseal, judged };
}

beforeEach(() => {
  h = harness(entryFeeX402Door(world, { creator: 1_000_000n }));
});

const CONTEXT = { origin: MAKEFUN_ORIGIN, paymentId: 'pay_1' };

describe('solanaExact: the rail', () => {
  it('is a PaymentRail for the wallet on its chains', () => {
    expect(h.rail.id).toBe('solana-exact');
    expect(h.rail.payer).toBe(wallet);
    expect(h.rail.networks).toEqual([MAKEFUN_CHAIN]);
    expect(
      solanaExact({ signer: h.signer, reader: h.reader, chains: ['solana'] }).networks,
    ).toEqual([MAKEFUN_CHAIN]);
    expect(() =>
      solanaExact({ signer: h.signer, reader: h.reader, chains: ['eip155:8453'] }),
    ).toThrow(TypeError);
  });

  it('offers each payable accept in order, priced in USDC units and funded from the payer’s USDC', async () => {
    const base: PaymentRequirements = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '5000000',
      payTo: '0x0000000000000000000000000000000000000001',
      maxTimeoutSeconds: 60,
      extra: {},
    };
    const tooDear = { ...h.accept, amount: '100000001' };
    const v1Only = { ...h.accept, extra: { ...h.accept.extra, transactionVersions: [1] } };
    const otherMint = { ...h.accept, asset: world.keys.stranger.address };
    const affordable = { ...h.accept, amount: '100000000' };
    const offers = await h.rail.offers([base, h.accept, v1Only, tooDear, otherMint, affordable], {
      origin: MAKEFUN_ORIGIN,
    });
    expect(offers.map((o) => [o.requirements, o.cost, o.funded])).toEqual([
      [h.accept, 5_000_000n, true],
      [tooDear, 100_000_001n, false],
      [affordable, 100_000_000n, true],
    ]);
    // The payer's USDC is read once.
    expect(h.reader.callsTo('tokenBalance')).toHaveLength(1);
    expect(h.reader.callsTo('tokenBalance')[0]?.args).toEqual([world.tokenAccounts.wallet]);
  });

  it('fetches its own blockhash through createChainReader when the challenge carries none', async () => {
    // getLatestBlockhash as api.mainnet.solana.com answered it on 2026-11-24T06:56Z (Agave 4.4.0).
    const RECORDED = '2PyTqBx2oGG2Uso73cuK98Qmfnr3d5E8UMCJYGKxzLbN';
    const methods: string[] = [];
    const fetch: FetchLike = async (_url, init) => {
      const request = JSON.parse(init.body) as { id: unknown; method: string };
      methods.push(request.method);
      const result =
        request.method === 'getLatestBlockhash'
          ? {
              context: { apiVersion: '4.4.0', slot: 473_251_796 },
              value: { blockhash: RECORDED, lastValidBlockHeight: 451_265_118 },
            }
          : request.method === 'getTokenAccountBalance'
            ? {
                context: { slot: 1 },
                value: { amount: '100000000', decimals: 6, uiAmount: 100, uiAmountString: '100' },
              }
            : undefined;
      const answer =
        result === undefined
          ? { error: { code: -32601, message: `${request.method} is not recorded` } }
          : { result };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const g = harness(h.fx, [RECORDED]);
    const rail = solanaExact({
      signer: g.signer,
      reader: createChainReader({ rpcUrl: 'http://127.0.0.1:8899', fetch }),
      chains: [MAKEFUN_CHAIN],
    });
    const { recentBlockhash: _absent, lastValidBlockHeight: _height, ...extra } = g.accept.extra;
    const accept = { ...g.accept, extra };
    const offers = await rail.offers([accept], { origin: MAKEFUN_ORIGIN });
    expect(offers.map((o) => [o.cost, o.funded])).toEqual([[5_000_000n, true]]);

    const result = await rail.scheme(accept, CONTEXT).createPaymentPayload(2, accept);
    const wire = result.payload.transaction;
    if (typeof wire !== 'string') throw new Error('no transaction');
    expect(decodeWire(wire, 'base64').lifetime).toEqual({ kind: 'blockhash', blockhash: RECORDED });
    // The builder prices the payment live: the recent fees of the accounts it writes.
    expect(methods).toEqual([
      'getTokenAccountBalance',
      'getLatestBlockhash',
      'getRecentPrioritizationFees',
    ]);
    expect(await g.judged.mock.results[0]?.value).toMatchObject({ kind: 'allow' });
  });
});

describe('solanaExact: the scheme', () => {
  it('builds the door payment with the builder and signs it behind the gate, bound to its quote', async () => {
    const scheme = h.rail.scheme(h.accept, CONTEXT);
    expect(scheme.scheme).toBe('exact');
    const result = await scheme.createPaymentPayload(2, h.accept);
    expect(result.x402Version).toBe(2);
    const wire = result.payload.transaction;
    if (typeof wire !== 'string') throw new Error('no transaction');

    // The gate saw this wire, bound to the challenge, and allowed it.
    expect(h.judged).toHaveBeenCalledTimes(1);
    const [request] = h.judged.mock.calls[0] ?? [];
    expect(request?.quote).toMatchObject({
      kind: 'x402',
      origin: MAKEFUN_ORIGIN,
      requirement: { payTo: world.escrow, amount: '5000000' },
    });
    const decision = await h.judged.mock.results[0]?.value;
    expect(decision).toMatchObject({ kind: 'allow', rail: 'make.fun', usdcOut: 5_000_000n });
    expect(h.unseal).toHaveBeenCalledTimes(1);

    // Only the payer's slot is filled, with its signature over the message bytes as built.
    const decoded = decodeWire(wire, 'base64');
    const [houseSlot, walletSlot] = decoded.signers;
    expect(houseSlot).toEqual({ address: world.keys.houseFeePayer.address, signature: null });
    expect(walletSlot?.address).toBe(wallet);
    const signature = walletSlot?.signature;
    if (!signature) throw new Error('the wallet did not sign');
    expect(await verify(wallet, signature, decoded.messageBytes)).toBe(true);

    // Its legs are the challenge's.
    const read = readX402Layout(decoded.instructions);
    if (!read.ok) throw new Error(read.why);
    const expected = await x402ExpectedLegs(h.fx.requirement);
    expect(
      [read.layout.primary, ...read.layout.splits].map((t) => [t.destination, t.amount]),
    ).toEqual(expected?.map((leg) => [leg.destination, leg.amount]));
  });

  it('refuses to sign requirements whose legs differ from its quote, before the gate or the key', async () => {
    const scheme = h.rail.scheme(h.accept, CONTEXT);
    const splits = (h.fx.requirement.extra.splits ?? []).map((s, i) =>
      i === 0 ? { ...s, amount: String(BigInt(s.amount) + 1n) } : s,
    );
    const other = { ...h.accept, extra: { ...h.accept.extra, splits } };
    const refused = scheme.createPaymentPayload(2, other);
    await expect(refused).rejects.toBeInstanceOf(ExactPaymentError);
    await expect(refused).rejects.toMatchObject({ reason: 'not_the_quote' });
    const redirected = scheme.createPaymentPayload(2, {
      ...h.accept,
      payTo: world.keys.stranger.address,
    });
    await expect(redirected).rejects.toMatchObject({ reason: 'not_the_quote' });
    expect(h.judged).not.toHaveBeenCalled();
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it('the bound signer refuses a payment whose legs differ from the quote it was bound to', async () => {
    // A payment built for one challenge, put to the signer bound to another (a split moved): the
    // gate answers assertion_mismatch and the key is never unsealed.
    const payment = await buildExactPayment({
      requirements: h.fx.requirement,
      payer: wallet,
      reader: h.reader,
    });
    const splits = (h.fx.requirement.extra.splits ?? []).map((s) => ({ ...s }));
    const [fund, creator] = splits;
    if (!fund || !creator) throw new Error('two splits');
    fund.amount = String(BigInt(fund.amount) + 1n);
    const quote: QuoteContext = {
      kind: 'x402',
      origin: MAKEFUN_ORIGIN,
      requirement: { ...h.fx.requirement, extra: { ...h.fx.requirement.extra, splits } },
    };
    const signing = h.signer.bound(quote).signTransactions([payment.transaction]);
    await expect(signing).rejects.toBeInstanceOf(SignerRefusal);
    await expect(signing).rejects.toMatchObject({ decision: { rule: 'assertion_mismatch' } });
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it('refuses an x402 version other than 2, and an accept it does not offer', async () => {
    const scheme = h.rail.scheme(h.accept, CONTEXT);
    await expect(scheme.createPaymentPayload(1, h.accept)).rejects.toMatchObject({
      reason: 'unsupported_x402_version',
    });
    const v1Only = { ...h.accept, extra: { ...h.accept.extra, transactionVersions: [1] } };
    expect(() => h.rail.scheme(v1Only, CONTEXT)).toThrow(ExactPaymentError);
    const elsewhere = { ...h.accept, network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' as const };
    expect(() => h.rail.scheme(elsewhere, CONTEXT)).toThrow(/not one of the rail's/);
    expect(h.unseal).not.toHaveBeenCalled();
  });
});

describe('solanaExact: after a refusal', () => {
  it('refuses outright on the invalid_exact_svm_payload_* family of @x402/svm 2.32.0', () => {
    expect(h.rail.refusedOutright).toBe(SOLANA_EXACT_REFUSED_OUTRIGHT);
    expect(h.rail.refusedOutright.size).toBe(28);
    for (const error of h.rail.refusedOutright) {
      expect(error.startsWith('invalid_exact_svm_payload_')).toBe(true);
    }
    expect(h.rail.refusedOutright.has('invalid_exact_svm_payload_amount_mismatch')).toBe(true);
    expect(h.rail.refusedOutright.has('duplicate_settlement')).toBe(false);
    expect(h.rail.refusedOutright.has('invalid_exact_svm_transaction_simulation_failed')).toBe(
      false,
    );
  });

  it('counts a signed payment until 150 s after signing', async () => {
    const result = await h.rail.scheme(h.accept, CONTEXT).createPaymentPayload(2, h.accept);
    const header = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: { url: `${MAKEFUN_ORIGIN}/x402/entry` },
      accepted: h.accept,
      payload: result.payload,
    });
    const signedAt = 1_800_000_000;
    expect(EXACT_SETTLES_WITHIN_SECS).toBe(150);
    expect(h.rail.settlesUntil(header, signedAt)).toBe(signedAt + 150);
    const elsewhere = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: { url: `${MAKEFUN_ORIGIN}/x402/entry` },
      accepted: { ...h.accept, network: 'eip155:8453' },
      payload: result.payload,
    });
    expect(h.rail.settlesUntil(elsewhere, signedAt)).toBeUndefined();
    expect(h.rail.settlesUntil('%not base64%', signedAt)).toBeUndefined();
    expect(h.rail.settlesUntil(header, -1)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// From an allowance

describe('solanaExact: an asset of Token-2022', () => {
  /** The harness's rail over a chain where `mint` is owned by `program`. */
  function railWithMint(mint: Address, program: Address) {
    const accounts = new Map(h.fx.chain.accounts);
    accounts.set(mint, { programOwner: program, lamports: 1_461_600n });
    const reader: FakeReader & SolanaExactReader = {
      ...makefunReader({ ...h.fx.chain, accounts }, { blockhashes: [h.fx.blockhash] }),
      latestBlockhash: h.reader.latestBlockhash,
    };
    return { reader, rail: solanaExact({ signer: h.signer, reader, chains: [MAKEFUN_CHAIN] }) };
  }

  it('refuses a 402 whose only accept is one, under its own name, before anything is built or signed', async () => {
    const mint = freshAddress();
    const { reader, rail } = railWithMint(mint, TOKEN_2022_PROGRAM);
    const only = { ...h.accept, asset: mint };
    const offered = rail.offers([only], { origin: MAKEFUN_ORIGIN });
    await expect(offered).rejects.toBeInstanceOf(ExactPaymentError);
    await expect(offered).rejects.toMatchObject({
      reason: 'token_program_unsupported',
      message: expect.stringContaining(`the asset ${mint} is of the Token-2022 program`),
    });
    expect(reader.callsTo('accountOwners').map((call) => call.args[0])).toContainEqual([mint]);
    // Named by the challenge itself: refused the same, and the scheme will not sign it.
    const hinted = { ...h.accept, extra: { ...h.accept.extra, tokenProgram: TOKEN_2022_PROGRAM } };
    await expect(h.rail.offers([hinted], { origin: MAKEFUN_ORIGIN })).rejects.toMatchObject({
      reason: 'token_program_unsupported',
    });
    expect(() => h.rail.scheme(hinted, CONTEXT)).toThrow(ExactPaymentError);
    expect(h.judged).not.toHaveBeenCalled();
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it('offers what it pays beside one, and leaves an SPL Token mint that is not USDC as it was', async () => {
    const mint = freshAddress();
    const { rail } = railWithMint(mint, TOKEN_2022_PROGRAM);
    const offers = await rail.offers([{ ...h.accept, asset: mint }, h.accept], {
      origin: MAKEFUN_ORIGIN,
    });
    expect(offers.map((o) => o.requirements)).toEqual([h.accept]);
    const other = freshAddress();
    const spl = railWithMint(other, TOKEN_PROGRAM_ADDRESS);
    expect(
      await spl.rail.offers([{ ...h.accept, asset: other }], { origin: MAKEFUN_ORIGIN }),
    ).toEqual([]);
  });
});

describe("solanaExact: source 'allowance'", () => {
  /** The owner's USDC account: `balance` held, `delegated` of it delegated to the wallet. */
  async function allowanceHarness(delegated: bigint, balance = 10_000_000n) {
    const owner = world.keys.other.address;
    const allowance: GateAllowance = {
      owner,
      mint: world.mint,
      token_account: await associatedTokenAccount(owner, world.mint),
    };
    const fx = h.fx;
    const accounts = new Map(fx.chain.accounts);
    const info = tokenAccountInfo(owner, balance, world.mint);
    if (info.token === undefined) throw new Error('a token account');
    accounts.set(allowance.token_account as Address, {
      ...info,
      token: { ...info.token, delegate: wallet, delegatedAmount: delegated },
    });
    const chain = makefunReader({ ...fx.chain, accounts }, { blockhashes: [fx.blockhash] });
    const reader: FakeReader & SolanaExactReader = {
      ...chain,
      latestBlockhash: async () => ({
        blockhash: blockhash(fx.blockhash),
        lastValidBlockHeight: fx.lastValidBlockHeight,
      }),
    };
    const judged = vi.fn(
      async (request: TransactionJudgement): Promise<GateDecision> =>
        judgeTransaction({
          wire: request.wire,
          encoding: request.encoding,
          wallet,
          chain: MAKEFUN_CHAIN,
          rails: [rails.pinned],
          policy: makefunPolicy({ allowance }),
          reader,
          ...(request.quote === undefined ? {} : { quote: request.quote }),
        }),
    );
    const signer = createSolanaSigner({
      address: wallet,
      judge: {
        transaction: judged,
        message: async () => {
          throw new Error('the rail signs no message');
        },
      },
      unseal: async () => Uint8Array.from(seed),
    });
    const rail = solanaExact({
      signer,
      reader,
      chains: [MAKEFUN_CHAIN],
      source: 'allowance',
      allowance,
    });
    return { allowance, reader, judged, signer, rail };
  }

  it('offers an accept funded by what the allowance lets it move: the delegated amount and the balance', async () => {
    const enough = await allowanceHarness(5_000_000n);
    const offers = await enough.rail.offers([h.accept, { ...h.accept, amount: '5000001' }], {
      origin: MAKEFUN_ORIGIN,
    });
    expect(offers.map((o) => [o.cost, o.funded])).toEqual([
      [5_000_000n, true],
      [5_000_001n, false],
    ]);
    // The allowance is read once, never the wallet's own USDC.
    expect(enough.reader.callsTo('tokenBalance')).toEqual([]);
    expect(enough.reader.callsTo('accountOwners').map((c) => c.args[0])).toEqual([
      [enough.allowance.token_account],
    ]);

    const short = await allowanceHarness(4_999_999n);
    expect((await short.rail.offers([h.accept], { origin: MAKEFUN_ORIGIN }))[0]?.funded).toBe(
      false,
    );
    const poor = await allowanceHarness(5_000_000n, 4_000_000n);
    expect((await poor.rail.offers([h.accept], { origin: MAKEFUN_ORIGIN }))[0]?.funded).toBe(false);
  });

  it('pays from the owner’s account behind the gate, which allows it against the policy’s allowance', async () => {
    const g = await allowanceHarness(5_000_000n);
    const result = await g.rail.scheme(h.accept, CONTEXT).createPaymentPayload(2, h.accept);
    const wire = result.payload.transaction;
    if (typeof wire !== 'string') throw new Error('no transaction');
    expect(await g.judged.mock.results[0]?.value).toMatchObject({
      kind: 'allow',
      usdcOut: 5_000_000n,
    });
    const transfers = decodeWire(wire, 'base64').instructions.filter(
      (ix) => ix.kind === 'token-transfer-checked',
    );
    expect(transfers.length).toBeGreaterThan(0);
    for (const t of transfers) {
      expect(t.kind === 'token-transfer-checked' && [t.source, t.authority]).toEqual([
        g.allowance.token_account,
        wallet,
      ]);
    }
  });

  it('pays nothing the allowance cannot cover, and needs an allowance to be made', async () => {
    const g = await allowanceHarness(5_000_000n);
    const elsewhere = solanaExact({
      signer: g.signer,
      reader: g.reader,
      chains: [MAKEFUN_CHAIN],
      source: 'allowance',
      allowance: { ...g.allowance, mint: world.keys.stranger.address },
    });
    expect(await elsewhere.offers([h.accept], { origin: MAKEFUN_ORIGIN })).toEqual([]);
    expect(() => elsewhere.scheme(h.accept, CONTEXT)).toThrow(ExactPaymentError);
    expect(() =>
      solanaExact({
        signer: g.signer,
        reader: g.reader,
        chains: [MAKEFUN_CHAIN],
        source: 'allowance',
      }),
    ).toThrow(TypeError);

    // The gate refuses a draw beyond the delegated amount, before the key.
    const short = await allowanceHarness(4_999_999n);
    const signing = short.rail.scheme(h.accept, CONTEXT).createPaymentPayload(2, h.accept);
    await expect(signing).rejects.toBeInstanceOf(SignerRefusal);
    await expect(signing).rejects.toMatchObject({ decision: { rule: 'wallet_role' } });
  });
});
