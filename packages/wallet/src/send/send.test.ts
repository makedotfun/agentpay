import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type FakeChainState,
  type FakeLapseState,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeLapseReader,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  freshBlockhash,
  rentExemptAt,
  tokenAccountOf,
} from '@agentpay/solana/fixtures';
import type { LapseReader } from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import { ChainReadError, type SolanaChainReader } from '@agentpay/solana/rpc';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  type Outcome,
  type SendAnswer,
  type SendInput,
  type SignTransactionInput,
  WalletError,
} from '../api.ts';
import { Approvals } from '../approvals.ts';
import { sweepLapsed } from '../lapse.ts';
import { type SignTransactionContext, signTransaction } from '../ops/sign-transaction.ts';
import { type LoadedPolicy, loadPolicy, toGatePolicy } from '../policy.ts';
import {
  RELAY_PAY_PATH,
  RELAY_QUOTE_PATH,
  type SendContext,
  type SolanaSubmitter,
  send,
} from '../send.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * `send` with fakes: the wallet's own `sign-transaction` (the gate, the window, the
 * vault on the file tier) over an in-memory chain, a fake RPC submitter for a self-paid send, and a
 * fake relay for a relayed one. Nothing reaches a network.
 */

const USDC = 1_000_000n;
const RELAY = 'https://relay.example.test';
/** A fee the fake relay quotes: 0.1 USDC. */
const RELAY_FEE = 100_000n;
/** A base58 signature the fake relay's receipt names. */
const RELAY_SIGNATURE =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-send-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type PolicyOf = (keys: FixtureKeys) => Record<string, unknown>;

/**
 * The limits these cases count against, the owner's: 25 USDC a payment and 100 a day where a case
 * names neither `caps` nor a `budget`, and 100 000 lamports a day of self-paid fees where it names
 * no `solana.self_fee_lamports_per_day`. The defaults set none; `'none'` leaves them out.
 */
function withOwnerLimits(policy: Record<string, unknown>): Record<string, unknown> {
  const solana = (policy.solana ?? {}) as Record<string, unknown>;
  return {
    ...(policy.caps === undefined && policy.budget === undefined
      ? { caps: { per_tx_usdc: '25', per_day_usdc: '100' } }
      : {}),
    ...policy,
    solana: { self_fee_lamports_per_day: 100_000, ...solana },
  };
}

interface Harness {
  home: string;
  keys: FixtureKeys;
  blockhash: string;
  opens: { count: number };
  signs: Mock<
    (
      request: SignTransactionInput,
      policy: () => LoadedPolicy,
    ) => Promise<Outcome<SignTransactionAnswer>>
  >;
  submitter: SolanaSubmitter & { sent: string[] };
  /** The owner's approvals under this home: a hold records its intent here. */
  approvals: Approvals;
  context(relay?: typeof globalThis.fetch): SendContext;
  window(): SpendWindow;
}

/**
 * A home on the file tier with a Solana wallet in use, the policy `policy` (under the owner's
 * limits, `withOwnerLimits`, unless `limits` is `'none'`) and a funded chain. With `lapse`,
 * `sign-transaction` counts each spend with the lapse read through it.
 */
async function home(
  policy: PolicyOf,
  chain: (keys: FixtureKeys) => Partial<FakeChainState> = () => ({}),
  lapse?: LapseReader,
  limits: 'owner' | 'none' = 'owner',
): Promise<Harness> {
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const base = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const opens = { count: 0 };
  const unlock: VaultUnlock = {
    forSeal: () => base.forSeal(),
    forOpen: (kind) => {
      opens.count++;
      return base.forOpen(kind);
    },
  };
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: crypto.getRandomValues(new Uint8Array(32)),
  });
  vault.use('solana');
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const written = limits === 'owner' ? withOwnerLimits(policy(keys)) : policy(keys);
  writeFileSync(join(home, 'policy.json'), JSON.stringify({ v: 1, ...written }), {
    mode: 0o600,
  });
  const blockhash = freshBlockhash();
  const state = await fixtureChain(keys);
  const reader = {
    ...fakeReader({ ...state, ...chain(keys), blockhashes: [blockhash] }),
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000n }),
  } as unknown as SolanaChainReader;
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const approvals = new Approvals({ home });
  const signing = (policy: () => LoadedPolicy): SignTransactionContext => ({
    vault,
    rails: {
      pinnedRails: () => [],
      ensureRails: async (origin) => {
        throw new Error(`send never pins rails: --origin ${origin}`);
      },
    },
    policy,
    reader: () => reader,
    window,
    approvals,
    ...(lapse === undefined
      ? {}
      : {
          lapse: () => ({
            window: new SpendWindow({ perCall: 0n, perDay: 0n, file: spendFile }),
            reader: () => lapse,
          }),
        }),
  });
  const signs = vi.fn((request: SignTransactionInput, policy: () => LoadedPolicy) =>
    signTransaction(signing(policy), request),
  );
  const sent: string[] = [];
  const submitter: SolanaSubmitter & { sent: string[] } = {
    sent,
    send: async (wire) => {
      sent.push(wire);
      const slot = decodeWire(wire, 'base64').signers[0]?.signature;
      if (slot === null || slot === undefined) throw new Error('sent unsigned');
      return answerSignature(wire);
    },
    status: async () => ({ confirmation: 'confirmed', err: null }),
    blockHeight: async () => 900n,
  };
  return {
    home,
    keys,
    blockhash,
    opens,
    signs,
    submitter,
    approvals,
    context: (relay) => ({
      vault,
      policy: () => loadPolicy(home, {}),
      signTransaction: signs,
      reader: () => reader,
      window,
      submitter: () => submitter,
      fetch:
        relay ??
        (async () => {
          throw new Error('no relay in this test');
        }),
      sleep: async () => {},
      ...(lapse === undefined
        ? {}
        : {
            sweep: () =>
              sweepLapsed({
                window: new SpendWindow({ perCall: 0n, perDay: 0n, file: spendFile }),
                reader: () => lapse,
              }),
          }),
    }),
    window: () => {
      const loaded = loadPolicy(home, {});
      return window({
        perCall: loaded.caps.perTxUsdc,
        perDay: loaded.caps.perDayUsdc,
        selfFeeLamportsPerDay: toGatePolicy(loaded).self_fee_lamports_per_day,
      });
    },
  };
}

/** The signed wire's own signature (the fee payer's slot), as an RPC would answer it. */
function answerSignature(wire: string): string {
  const [first] = decodeWire(wire, 'base64').signers;
  if (first?.signature === null || first === undefined) throw new Error('no signature');
  return base58Encode(first.signature);
}

function sent(answer: Outcome<SendAnswer>): SendAnswer {
  if (!answer.ok)
    throw new Error(`expected a send, got exit ${answer.exit} ${answer.rule}: ${answer.why}`);
  return answer;
}

function failed(answer: Outcome<SendAnswer>, exit: number, rule: string) {
  expect(FailureAnswerSchema.parse(answer)).toMatchObject({ ok: false, exit, rule });
  return answer as Extract<Outcome<SendAnswer>, { ok: false }>;
}

const sendTo = (to: string, extra: Partial<SendInput> = {}): SendInput => ({
  to,
  amount: '1',
  chain: 'solana',
  ...extra,
});

/** The program of each instruction, in order. */
function programsOf(wire: string): string[] {
  return decodeWire(wire, 'base64').instructions.map((ix) => ix.programAddress);
}

describe('send: self-paid', () => {
  it('builds a send to a payout wallet, gates it, signs it, submits it and polls it', async () => {
    const h = await home((keys) => ({ payout_wallets: [keys.payee] }));

    const answer = sent(await send(h.context(), sendTo(h.keys.payee)));

    expect(answer).toMatchObject({
      status: 'confirmed',
      chain: SOLANA_MAINNET,
      signer: h.keys.wallet,
      to: h.keys.payee,
      mint: USDC_MINT_MAINNET,
      amount: '1000000',
      fee: '0',
      relay: null,
      fee_payer: h.keys.wallet,
      payment_id: null,
      why: null,
    });
    expect(answer.effects.token_out).toEqual([
      {
        mint: USDC_MINT_MAINNET,
        amount: '1000000',
        to: await tokenAccountOf(h.keys.payee, h.keys.mint),
      },
    ]);
    // Gated with its intent bound, then submitted once, signed by the wallet.
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(h.signs.mock.calls[0]?.[0].quote).toEqual({
      kind: 'send',
      to: h.keys.payee,
      mint: USDC_MINT_MAINNET,
      amount: USDC,
    });
    expect(h.submitter.sent).toHaveLength(1);
    const wire = h.submitter.sent[0] as string;
    expect(answer.signature).toBe(answerSignature(wire));
    const decoded = decodeWire(wire, 'base64');
    expect(decoded.feePayer).toBe(h.keys.wallet);
    expect(decoded.messageSha256).toBe(answer.message_sha256);
    // The recipient's account exists: no create.
    expect(programsOf(wire)).toEqual([
      'ComputeBudget111111111111111111111111111111',
      'ComputeBudget111111111111111111111111111111',
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    ]);
    // The amount counts in the caps, its fee in the self-fee allowance.
    expect(h.window().left()).toBe(99n * USDC);
    expect(h.window().lamportsLeft()).toBe(100_000n - 5_001n);
  });

  it('creates the recipient’s token account when the chain does not hold it', async () => {
    const fresh = freshAddress();
    const h = await home(() => ({ send_to: [fresh] }));

    const answer = sent(await send(h.context(), sendTo(fresh, { amount: '0.25' })));

    expect(answer.status).toBe('confirmed');
    const wire = h.submitter.sent[0] as string;
    expect(programsOf(wire)).toEqual([
      'ComputeBudget111111111111111111111111111111',
      'ComputeBudget111111111111111111111111111111',
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    ]);
    expect(h.window().left()).toBe(100n * USDC - 250_000n);
  });

  it('holds a send to an address the policy does not list for its owner, with an approval id', async () => {
    const h = await home(() => ({}));

    const held = failed(
      await send(h.context(), sendTo(h.keys.stranger)),
      5,
      'destination_needs_owner',
    );

    // Recorded for the owner, who approves it in a terminal: nothing tells the caller to.
    expect(held.approval_id).toMatch(/^ap_[0-9a-f]{16}$/);
    expect(held.why).toContain(`approval ${held.approval_id}`);
    expect(held.why).toContain("the wallet's owner");
    expect(held.why).toContain('in a terminal');
    expect(held.why).not.toContain('agentpay approvals approve');
    expect(held.why).toContain('send_to');
    expect(held.why).toContain(join(h.home, 'policy.json'));
    expect(held.why).toContain('budget.per_tx_usdc and budget.per_day_usdc');
    expect(held.why).not.toContain('AGENTPAY_BUDGET');
    expect(h.approvals.list()).toMatchObject([
      { id: held.approval_id, rule: 'destination_needs_owner', counterparty: h.keys.stranger },
    ]);
    // Judged, never unlocked, counted or sent.
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(h.opens.count).toBe(0);
    expect(h.submitter.sent).toEqual([]);
    expect(h.window().left()).toBe(100n * USDC);
  });

  it('signs a held send once the owner approved it, once, and holds the next one again', async () => {
    const h = await home(() => ({}));
    const held = failed(
      await send(h.context(), sendTo(h.keys.stranger)),
      5,
      'destination_needs_owner',
    );
    h.approvals.approve(held.approval_id as string);

    const answer = sent(await send(h.context(), sendTo(h.keys.stranger)));
    expect(answer).toMatchObject({ status: 'confirmed', to: h.keys.stranger, amount: '1000000' });
    expect(h.submitter.sent).toHaveLength(1);
    expect(h.window().left()).toBe(99n * USDC);

    // The approval's one use is spent: the same send is held again.
    const again = failed(
      await send(h.context(), sendTo(h.keys.stranger)),
      5,
      'destination_needs_owner',
    );
    expect(again.approval_id).toMatch(/^ap_[0-9a-f]{16}$/);
    expect(h.submitter.sent).toHaveLength(1);
    expect(h.opens.count).toBe(1);
  });

  it('opens an unlisted address inside the operator’s budget, and only inside it', async () => {
    const h = await home(() => ({ budget: { per_tx_usdc: '2', per_day_usdc: '5' } }));

    sent(await send(h.context(), sendTo(h.keys.stranger)));
    const over = failed(
      await send(h.context(), sendTo(h.keys.stranger, { amount: '3' })),
      7,
      'over_budget',
    );
    expect(over.why).toContain("the operator's budget");
    expect(h.submitter.sent).toHaveLength(1);
  });

  it('answers exit 4 insufficient_funds for a wallet with no SOL and no relay, naming a relay', async () => {
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee] }),
      (keys) => ({ balances: { [keys.wallet]: 0n } }),
    );

    const refused = failed(await send(h.context(), sendTo(h.keys.payee)), 4, 'insufficient_funds');

    expect(refused.why).toContain('too little SOL');
    expect(refused.why).toContain(SOLANA_MAINNET);
    expect(refused.why).toContain('holds 0');
    expect(refused.why).toContain(`fund ${h.keys.wallet}`);
    expect(refused.why).toContain('a 0-SOL send needs a relay');
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.submitter.sent).toEqual([]);
  });

  it('answers exit 4 relay_required when the self-fee allowance rules the fee out', async () => {
    const h = await home((keys) => ({
      payout_wallets: [keys.payee],
      solana: { self_fee_lamports_per_day: 0 },
    }));

    const refused = failed(await send(h.context(), sendTo(h.keys.payee)), 4, 'relay_required');

    expect(refused.why).toContain('self_fee_lamports_per_day 0');
    expect(refused.why).toContain('a 0-SOL send needs a relay');
    // What is refused and the steps first (the relay, the owner's field), then why.
    expect(
      refused.why.startsWith(
        'this wallet cannot pay its own fee, so this send is refused: a 0-SOL send needs a relay: ' +
          `the wallet's owner pins one under relays in ${join(h.home, 'policy.json')}`,
      ),
    ).toBe(true);
    expect(refused.why).toContain("the policy file is the wallet owner's to change. Ruled out: ");
    expect(refused.why).not.toMatch(/agentpay |`|\{/);
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('answers exit 4 insufficient_funds for a wallet short of USDC, before anything is signed', async () => {
    const h = await home((keys) => ({ payout_wallets: [keys.payee] }));

    // The fixture's wallet holds 1 000 USDC.
    const refused = failed(
      await send(h.context(), sendTo(h.keys.payee, { amount: '1000.5' })),
      4,
      'insufficient_funds',
    );

    expect(refused.why).toContain(`too little USDC (${USDC_MINT_MAINNET})`);
    expect(refused.why).toContain(`needs 1000500000 units on ${SOLANA_MAINNET}`);
    expect(refused.why).toContain('holds 1000000000');
    expect(refused.why).toContain(`fund ${h.keys.wallet}`);
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.opens.count).toBe(0);
    expect(h.submitter.sent).toEqual([]);
  });

  it('never repeats the --to, --amount or --max-out given in a refusal', async () => {
    const h = await home((keys) => ({ payout_wallets: [keys.payee] }));
    // Key-shaped: 64 random bytes as base58, as a secret key pasted into the wrong flag would be.
    const typed = base58Encode(crypto.getRandomValues(new Uint8Array(64)));

    await expect(send(h.context(), sendTo(typed))).rejects.toThrow('the --to given');
    await expect(send(h.context(), sendTo(h.keys.payee, { amount: typed }))).rejects.toThrow(
      'the --amount given',
    );
    await expect(send(h.context(), sendTo(h.keys.payee, { maxOut: typed }))).rejects.toThrow(
      'the --max-out given',
    );
    await expect(send(h.context(), sendTo(h.keys.wallet))).rejects.toThrow(
      'the --to given is the sending wallet itself',
    );
    for (const input of [sendTo(typed), sendTo(h.keys.payee, { amount: typed })]) {
      const message = await send(h.context(), input).then(
        () => '',
        (error: Error) => error.message,
      );
      expect(message).not.toContain(typed);
    }
  });
});

/** A fake relay: its quote for the send asked, and its pay route answering `pay`. */
function relayOf(
  h: Harness,
  pay: (body: { transaction: string; paymentId: string }) => Response = (body) =>
    Response.json({
      paymentId: body.paymentId,
      status: 'settled',
      network: SOLANA_MAINNET,
      signature: RELAY_SIGNATURE,
      payer: h.keys.wallet,
      to: h.keys.payee,
      amount: '1000000',
      fee: RELAY_FEE.toString(),
      feeTo: h.keys.fund,
    }),
) {
  const posted: { transaction: string; paymentId: string }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== RELAY) throw new Error(`not the relay: ${url.origin}`);
    if (request.method === 'GET' && url.pathname === RELAY_QUOTE_PATH) {
      const to = url.searchParams.get('to') as string;
      return Response.json({
        network: SOLANA_MAINNET,
        asset: USDC_MINT_MAINNET,
        to,
        toTokenAccount: await tokenAccountOf(to as never, h.keys.mint),
        amount: url.searchParams.get('amount'),
        fee: RELAY_FEE.toString(),
        rent: '0',
        createAccount: false,
        feeTo: h.keys.fund,
        feeToTokenAccount: await tokenAccountOf(h.keys.fund, h.keys.mint),
        feePayer: h.keys.sponsor,
        blockhash: h.blockhash,
        lastValidBlockHeight: '1000',
        maxComputeUnits: 200_000,
        maxPriorityFeeMicroLamports: 1_000,
        payEndpoint: RELAY_PAY_PATH,
      });
    }
    if (request.method === 'POST' && url.pathname === RELAY_PAY_PATH) {
      const body = (await request.json()) as { transaction: string; paymentId: string };
      posted.push(body);
      return pay(body);
    }
    return new Response('not found', { status: 404 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, mock: fetch, posted };
}

const relayed: PolicyOf = (keys) => ({
  payout_wallets: [keys.payee],
  relays: [{ origin: RELAY, fee_payer: keys.sponsor, fee_to: keys.fund }],
});

describe('send: through a relay', () => {
  it('refuses a send whose quoted fee takes it above --max-out, before anything is signed', async () => {
    const h = await home(relayed);
    const relay = relayOf(h);

    const refused = failed(
      await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY, maxOut: '1.05' })),
      4,
      'assertion_mismatch',
    );

    expect(refused.why).toContain('--max-out');
    expect(refused.why).toContain('100000');
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.opens.count).toBe(0);
    expect(relay.posted).toEqual([]);
  });

  it('builds the send its relay takes, gates it with the relay as fee payer, and counts the fee', async () => {
    const h = await home(relayed);
    const relay = relayOf(h);

    const answer = sent(
      await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY, maxOut: '1.1' })),
    );

    expect(answer).toMatchObject({
      status: 'settled',
      signature: RELAY_SIGNATURE,
      fee: '100000',
      relay: RELAY,
      fee_payer: h.keys.sponsor,
    });
    expect(relay.posted).toHaveLength(1);
    const [body] = relay.posted;
    expect(body?.paymentId).toBe(answer.payment_id);
    const decoded = decodeWire(body?.transaction as string, 'base64');
    expect(decoded.feePayer).toBe(h.keys.sponsor);
    const slots = Object.fromEntries(decoded.signers.map((s) => [s.address, s.signature]));
    expect(slots[h.keys.wallet]).not.toBeNull();
    expect(slots[h.keys.sponsor]).toBeNull();
    expect(h.signs.mock.calls[0]?.[0].quote).toMatchObject({ kind: 'send', relay: RELAY });
    // The fee leg counts in the caps beside the amount; the relayer pays the SOL.
    expect(h.window().left()).toBe(100n * USDC - USDC - RELAY_FEE);
    expect(h.window().lamportsLeft()).toBe(100_000n);
  });

  it('says a send the relay has not seen land is pending, and signs nothing again', async () => {
    const h = await home(relayed);
    const relay = relayOf(h, () => Response.json({ code: 'DUPLICATE_PENDING' }, { status: 409 }));

    const answer = sent(await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY })));

    expect(answer.status).toBe('pending');
    expect(answer.why).toContain('120 s');
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(relay.posted).toHaveLength(1);
  });

  it('refuses a relay the policy does not pin, without repeating it', async () => {
    const h = await home((keys) => ({ payout_wallets: [keys.payee] }));
    const relay = relayOf(h);

    const refused = failed(
      await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY })),
      4,
      'fee_payer_not_pinned',
    );
    expect(refused.why).toContain('the --relay given');
    expect(refused.why).not.toContain(RELAY);
    expect(relay.mock).not.toHaveBeenCalled();
  });

  it('answers insufficient_funds when the amount and the relay’s fee are more than it holds', async () => {
    const h = await home(relayed);
    const relay = relayOf(h);

    // 1 000 USDC held: the amount fits, the amount and the 0.1 fee do not.
    const refused = failed(
      await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY, amount: '999.95' })),
      4,
      'insufficient_funds',
    );

    expect(refused.why).toContain('needs 1000050000 units');
    expect(refused.why).toContain('holds 1000000000');
    expect(refused.why).toContain(`fund ${h.keys.wallet}`);
    expect(h.signs).not.toHaveBeenCalled();
    expect(relay.posted).toEqual([]);
  });
});

describe('send: a live priority fee', () => {
  /** The compute-unit price, and the limit, a wire carries. */
  function priceOf(wire: string): { price: bigint | undefined; limit: number | undefined } {
    const [limit, price] = decodeWire(wire, 'base64').instructions;
    return {
      price: price?.kind === 'compute-unit-price' ? price.microLamports : undefined,
      limit: limit?.kind === 'compute-unit-limit' ? limit.units : undefined,
    };
  }

  it('a self-paid send sets the 75th percentile of the recent non-zero fees, under the cap', async () => {
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee] }),
      () => ({ priorityFees: [0n, 3_000n, 9_000n, 0n, 6_000n] }),
    );
    sent(await send(h.context(), sendTo(h.keys.payee)));
    const { price, limit } = priceOf(h.submitter.sent[0] as string);
    expect(price).toBe(9_000n);
    // Its fee counts in the self-fee allowance: the signature and the priority fee.
    expect(h.window().lamportsLeft()).toBe(
      100_000n - 5_000n - (9_000n * BigInt(limit ?? 0)) / 1_000_000n,
    );
  });

  it("with no allowance written, a self-paid send keeps the builder's own ceiling", async () => {
    // Busy slots ask 50 000 micro-lamports a unit; with no allowance the price stops at the cap a
    // self-paid send states (10 000), below the verifier's and 1% of the amount, and it signs.
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee] }),
      () => ({ priorityFees: [50_000n] }),
      undefined,
      'none',
    );
    sent(await send(h.context(), sendTo(h.keys.payee)));
    const { price, limit } = priceOf(h.submitter.sent[0] as string);
    expect(limit).toBe(20_000);
    expect(price).toBe(10_000n);
    expect(h.window().lamportsLeft()).toBeNull();
  });

  it('a self-paid send never sets a fee above what is left of the self-fee allowance', async () => {
    // 5 100 a day: after the 5 000 signature, 100 lamports of priority fee at most.
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee], solana: { self_fee_lamports_per_day: 5_100 } }),
      () => ({ priorityFees: [9_000n] }),
    );
    sent(await send(h.context(), sendTo(h.keys.payee)));
    const { price, limit } = priceOf(h.submitter.sent[0] as string);
    expect(limit).toBe(20_000);
    expect(price).toBe(5_000n);
    expect(h.window().lamportsLeft()).toBe(0n);
  });

  it('stops at the allowance: with no room past the signature it is relay_required, unsigned', async () => {
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee], solana: { self_fee_lamports_per_day: 5_000 } }),
      () => ({ priorityFees: [9_000n] }),
    );
    const refused = failed(await send(h.context(), sendTo(h.keys.payee)), 4, 'relay_required');
    expect(refused.why).toContain('its 5001-lamport fee is above the 5000 left');
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.submitter.sent).toEqual([]);
  });

  it("a self-paid send builds at 1 with the policy's fixed, and when the fee read fails", async () => {
    const fixed = await home(
      (keys) => ({ payout_wallets: [keys.payee], solana: { priority_fee: 'fixed' } }),
      () => ({ priorityFees: [9_000n] }),
    );
    sent(await send(fixed.context(), sendTo(fixed.keys.payee)));
    expect(priceOf(fixed.submitter.sent[0] as string).price).toBe(1n);

    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const failing = await home(
      (keys) => ({ payout_wallets: [keys.payee] }),
      () => ({
        priorityFees: [9_000n],
        fail: { recentPrioritizationFees: new Error('getRecentPrioritizationFees failed') },
      }),
    );
    sent(await send(failing.context(), sendTo(failing.keys.payee)));
    expect(priceOf(failing.submitter.sent[0] as string).price).toBe(1n);
  });

  it("a relayed send takes the relay's quoted cap on the price", async () => {
    const h = await home(relayed, () => ({ priorityFees: [9_000n] }));
    const relay = relayOf(h);
    sent(await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY, maxOut: '1.1' })));
    const [body] = relay.posted;
    expect(priceOf(body?.transaction as string).price).toBe(1_000n);
  });

  it('a chain read the RPC refused is chain_read_failed with its words, nothing signed', async () => {
    const h = await home((keys) => ({ payout_wallets: [keys.payee] }));
    const refusal = new ChainReadError(
      'transport',
      'getTokenAccountBalance',
      "the RPC at https://rpc.example refused this machine's address (HTTP 403 to getTokenAccountBalance)",
    );
    const context = h.context();
    const reader = context.reader;
    const refused = failed(
      await send(
        {
          ...context,
          reader: (chain, policy) => ({
            ...reader(chain, policy),
            tokenBalance: async () => {
              throw refusal;
            },
          }),
        },
        sendTo(h.keys.payee),
      ),
      6,
      'chain_read_failed',
    );
    expect(refused.why).toBe(refusal.message);
    expect(h.signs).not.toHaveBeenCalled();
  });
});

describe("send: self-paid, the recipient's new token account", () => {
  /** Mainnet's rent of the 165-byte token account a send creates, as the fake chain reads it. */
  const RENT = rentExemptAt(165);

  it('answers insufficient_funds when the SOL covers the fee but not the fee and the rent, before anything is signed', async () => {
    const fresh = freshAddress();
    const h = await home(
      () => ({ send_to: [fresh] }),
      (keys) => ({ balances: { [keys.wallet]: RENT + 5_000n } }),
    );

    const refused = failed(await send(h.context(), sendTo(fresh)), 4, 'insufficient_funds');

    expect(refused.why).toContain('too little SOL');
    expect(refused.why).toContain(`${RENT} of rent`);
    expect(refused.why).toContain(`holds ${RENT + 5_000n}`);
    expect(refused.why).toContain(`fund ${h.keys.wallet}`);
    expect(refused.why).not.toContain(fresh);
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.opens.count).toBe(0);
    expect(h.submitter.sent).toEqual([]);
  });

  it('still sends to an account that exists with only the fee in SOL', async () => {
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee] }),
      (keys) => ({ balances: { [keys.wallet]: 10_000n } }),
    );
    expect(sent(await send(h.context(), sendTo(h.keys.payee))).status).toBe('confirmed');
  });

  it('counts the rent it funds against sol_per_day_lamports, and needs a relay once the day has no room for it', async () => {
    const fresh = freshAddress();
    const h = await home(() => ({ send_to: [fresh] }));
    const solWindow = () =>
      new SpendWindow({
        perCall: 25n * USDC,
        perDay: 100n * USDC,
        solPerDayLamports: 50_000_000n,
        file: join(h.home, 'wallets', 'mcp-spend.json'),
      });

    sent(await send(h.context(), sendTo(fresh)));
    expect(solWindow().solLeft()).toBe(50_000_000n - RENT);

    const tight = freshAddress();
    writeFileSync(
      join(h.home, 'policy.json'),
      JSON.stringify({ v: 1, send_to: [tight], solana: { sol_per_day_lamports: Number(RENT) } }),
      { mode: 0o600 },
    );
    const refused = failed(await send(h.context(), sendTo(tight)), 4, 'relay_required');
    expect(refused.why).toContain('sol_per_day_lamports');
    expect(h.signs).toHaveBeenCalledTimes(1);
  });
});

describe("the caller's budget variables open no recipient", () => {
  const HIGH = { AGENTPAY_BUDGET_PER_CALL: '10000', AGENTPAY_BUDGET_PER_DAY: '10000' };

  it('(4) caller with the variables set and an unlisted recipient: held, not opened', async () => {
    const h = await home(() => ({}));
    const context = { ...h.context(), policy: () => loadPolicy(h.home, HIGH, 'caller') };

    const held = failed(await send(context, sendTo(h.keys.stranger)), 5, 'destination_needs_owner');
    expect(held.why).toContain(`budget.per_tx_usdc and budget.per_day_usdc in ${h.home}`);
    expect(held.why).toContain("the wallet owner's to change");
    for (const banned of ['AGENTPAY_BUDGET', 'export ', '{']) {
      expect(held.why, banned).not.toContain(banned);
    }
    expect(h.opens.count).toBe(0);
    expect(h.submitter.sent).toEqual([]);
  });

  it('operator: the same variables are its budget and open it', async () => {
    const h = await home(() => ({}));
    const context = { ...h.context(), policy: () => loadPolicy(h.home, HIGH, 'operator') };
    sent(await send(context, sendTo(h.keys.stranger)));
    expect(h.submitter.sent).toHaveLength(1);
  });

  it("operator: over its variables' budget, the refusal says whose it is and that a listed recipient needs none", async () => {
    const h = await home(() => ({}));
    const low = { AGENTPAY_BUDGET_PER_CALL: '2', AGENTPAY_BUDGET_PER_DAY: '5' };
    const context = { ...h.context(), policy: () => loadPolicy(h.home, low, 'operator') };
    sent(await send(context, sendTo(h.keys.stranger)));
    const over = failed(
      await send(context, sendTo(h.keys.stranger, { amount: '3' })),
      7,
      'over_budget',
    );
    // The environment's budget is the operator's, the policy file's way the
    // owner's; no variable, no field of a budget the file does not hold.
    expect(over.why).toContain(
      "the per-call budget in the operator's environment sets the operator's budget, which a " +
        "send to a recipient the policy does not list must fit, and it is the operator's to " +
        'change, in the environment the signer runs in; a recipient the policy file lists needs ' +
        "no such budget, and the policy file is the wallet owner's to change: this wallet would " +
        'send $3, above the per-payment limit $2',
    );
    expect(over.why).not.toMatch(/AGENTPAY_BUDGET|budget\.per_/);
    expect(h.submitter.sent).toHaveLength(1);
  });

  it("caller: the file's budget opens it, and an over-budget refusal names no variable", async () => {
    const h = await home(() => ({ budget: { per_tx_usdc: '2', per_day_usdc: '5' } }));
    const context = { ...h.context(), policy: () => loadPolicy(h.home, HIGH, 'caller') };
    sent(await send(context, sendTo(h.keys.stranger)));
    const over = failed(
      await send(context, sendTo(h.keys.stranger, { amount: '3' })),
      7,
      'over_budget',
    );
    // The budget's field it is over, its file, then the amount and that limit.
    expect(over.why).toContain(`budget.per_tx_usdc in ${h.home}`);
    expect(over.why).toContain('this wallet would send $3, above the per-payment limit $2');
    expect(over.why).not.toContain('AGENTPAY_BUDGET');
  });
});

describe('send: a relayed send the relay refused is freed once it provably never landed', () => {
  it('says it stays counted until its blockhash lapses, and a sweep after the lapse frees it', async () => {
    const chain: FakeLapseState = { slot: 777n };
    const lapse = fakeLapseReader(chain);
    const h = await home(relayed, () => ({}), lapse);
    const relay = relayOf(h, () =>
      Response.json({ code: 'SETTLE_FAILED', detail: 'simulation failed' }, { status: 400 }),
    );

    const error = await send(h.context(relay.fetch), sendTo(h.keys.payee, { relay: RELAY })).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).message).toContain('SETTLE_FAILED');
    expect((error as WalletError).message).toContain(
      'the signed send stays counted until its blockhash lapses (after block 1000 at the latest), ' +
        'and is freed then if it never landed',
    );
    expect(relay.posted).toHaveLength(1);
    expect(h.window().left()).toBe(100n * USDC - USDC - RELAY_FEE);

    // Counted as sponsored: the relayer pays the fee, so the wallet's history decides.
    const spendFile = join(h.home, 'wallets', 'mcp-spend.json');
    const ledger = new SpendWindow({ perCall: 0n, perDay: 0n, file: spendFile });
    const [spend] = ledger.sponsoredLapsing(5);
    expect(spend).toMatchObject({
      chain: SOLANA_MAINNET,
      signer: h.keys.wallet,
      blockhash: h.blockhash,
      slot: 777n,
      signedHeight: 1_000n,
    });

    // Before finality passes signedHeight + 150 nothing is read, nothing freed.
    expect((await sweepLapsed({ window: ledger, reader: () => lapse })).freed).toEqual([]);
    expect(lapse.callsTo('history')).toEqual([]);
    expect(h.window().left()).toBe(100n * USDC - USDC - RELAY_FEE);

    // Past it, its blockhash lapsed and the wallet's history from the slot on does not hold it: freed.
    chain.finalizedHeight = 1_151n;
    const result = await sweepLapsed({ window: ledger, reader: () => lapse });
    expect(result.freed).toEqual([spend?.paymentId]);
    expect(lapse.callsTo('history')).toEqual([{ method: 'history', args: [h.keys.wallet, 777n] }]);
    expect(h.window().left()).toBe(100n * USDC);
  });
});

describe('send: its own pre-sign checks sweep once before they refuse', () => {
  const RENT = rentExemptAt(165);

  /**
   * A sponsored spend this wallet signed earlier, counted with `spend`, its blockhash `blockhash`:
   * it lapsed unless the lapse state still lists that blockhash.
   */
  function earlier(
    h: Harness,
    blockhash: string,
    spend: { amount?: bigint; lamports?: bigint; solLamports?: bigint },
  ): string {
    const hash = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const id = `sol_${hash}`;
    new SpendWindow({
      perCall: 100n * USDC,
      perDay: 100n * USDC,
      selfFeeLamportsPerDay: 1_000_000n,
      solPerDayLamports: 10_000_000_000n,
      file: join(h.home, 'wallets', 'mcp-spend.json'),
    }).reserveTransaction(id, {
      amount: spend.amount ?? 0n,
      lamports: spend.lamports ?? 0n,
      solLamports: spend.solLamports ?? 0n,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: h.keys.wallet,
        blockhash,
        slot: 500n,
        signedHeight: 500n,
      },
    });
    return id;
  }

  it("the operator's budget for an unlisted recipient: kept while it may land, freed once it never landed", async () => {
    const chain: FakeLapseState = {};
    const h = await home(
      () => ({ budget: { per_tx_usdc: '2', per_day_usdc: '5' } }),
      () => ({}),
      fakeLapseReader(chain),
    );
    const blockhash = freshBlockhash();
    earlier(h, blockhash, { amount: 4_500_000n });

    chain.blockhashes = [blockhash];
    const over = failed(await send(h.context(), sendTo(h.keys.stranger)), 7, 'over_budget');
    expect(over.why).toContain("the operator's budget");
    expect(h.signs).not.toHaveBeenCalled();

    chain.blockhashes = [];
    sent(await send(h.context(), sendTo(h.keys.stranger)));
    expect(h.submitter.sent).toHaveLength(1);
    // The caps are the policy's budget (5 a day): the earlier 4.5 is freed, the 1 sent counts.
    expect(h.window().left()).toBe(4n * USDC);
  });

  it('the daily SOL cap on the rent it funds: swept, then the send funds the account', async () => {
    const fresh = freshAddress();
    const h = await home(
      () => ({ send_to: [fresh], solana: { sol_per_day_lamports: Number(RENT) } }),
      () => ({}),
      fakeLapseReader(),
    );
    earlier(h, freshBlockhash(), { solLamports: RENT });

    const answer = sent(await send(h.context(), sendTo(fresh)));
    expect(answer.status).toBe('confirmed');
    expect(programsOf(h.submitter.sent[0] as string)).toContain(
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    );
  });

  it('the self-fee allowance: swept, then the wallet pays its own fee', async () => {
    const h = await home(
      (keys) => ({ payout_wallets: [keys.payee], solana: { self_fee_lamports_per_day: 10_000 } }),
      () => ({}),
      fakeLapseReader(),
    );
    earlier(h, freshBlockhash(), { lamports: 10_000n });
    expect(h.window().lamportsLeft()).toBe(0n);

    expect(sent(await send(h.context(), sendTo(h.keys.payee))).status).toBe('confirmed');
    expect(h.submitter.sent).toHaveLength(1);
  });
});

describe('send from a wallet rotated out', () => {
  it('is exit 3 wallet_retired naming the successor, and nothing is signed', async () => {
    const h = await home(() => ({}));
    const ctx = h.context();
    const vault = ctx.vault as Vault;
    const successor = await vault.seal({
      name: 'solana-2',
      family: 'solana',
      key: crypto.getRandomValues(new Uint8Array(32)),
    });
    vault.retire('solana', 'solana-2');

    const f = failed(
      await send(ctx, sendTo(h.keys.payee, { wallet: 'solana' })),
      3,
      'wallet_retired',
    );

    expect(f.successor).toBe(successor.address);
    expect(f.why).toContain('was retired at');
    expect(f.why).toContain('sends nothing');
    expect(f.why).not.toContain('agentpay wallet use');
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.submitter.sent).toEqual([]);
  });
});
