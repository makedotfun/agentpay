import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentpayFetchOptions, MemoryStore } from '@agentpay/sdk';
import {
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type FakeLapseState,
  type FakeReader,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeLapseReader,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  freshBlockhash,
} from '@agentpay/solana/fixtures';
import type { LapseReader } from '@agentpay/solana/gate';
import type { SolanaExactReader } from '@agentpay/solana/x402';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { Outcome, PayAnswer, PayInput, SignTransactionInput } from '../api.ts';
import { type LapseSweep, sweepLapsed } from '../lapse.ts';
import { type SignTransactionContext, signTransaction } from '../ops/sign-transaction.ts';
import { type BaseHalf, channelDepositOf, type PayContext, pay } from '../pay.ts';
import { loadPolicy } from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * `pay` with fakes: a payee that answers 402 until it is paid, the Solana rail over
 * an in-memory chain, and the wallet's own `sign-transaction` (the gate, the window, the vault on
 * the file tier) as its signer. Nothing reaches a network, and no key leaves the test's home.
 */

const USDC = 1_000_000n;
const ORIGIN = 'https://pay.example.test';
const URL_ = `${ORIGIN}/v1/report?id=7`;
const PRICE = 1_500_000n;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-pay-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  home: string;
  keys: FixtureKeys;
  spendFile: string;
  /** How many times the vault was asked to unlock. */
  opens: { count: number };
  signs: Mock<(request: SignTransactionInput) => Promise<Outcome<SignTransactionAnswer>>>;
  reader: FakeReader & SolanaExactReader;
  context(payee: typeof globalThis.fetch): PayContext;
  window(): SpendWindow;
}

/** The policy file's fields, from the keys, so a pin can name the fixture's payee and sponsor. */
type PolicyOf = (keys: FixtureKeys) => Record<string, unknown>;

/**
 * A home on the file tier with a Solana wallet in use, the policy `policy` and a funded chain. With
 * `lapse`, the sweep of lapsed sponsored spends runs over it (in `sign-transaction` and in `pay`).
 */
async function home(policy: PolicyOf, lapse?: LapseReader): Promise<Harness> {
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
  writeFileSync(join(home, 'policy.json'), JSON.stringify({ v: 1, ...policy(keys) }), {
    mode: 0o600,
  });
  const blockhash = freshBlockhash();
  const state = await fixtureChain(keys);
  const reader: FakeReader & SolanaExactReader = {
    ...fakeReader({ ...state, blockhashes: [blockhash] }),
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000n }),
  };
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const sweep =
    lapse === undefined
      ? undefined
      : (): LapseSweep => ({
          window: new SpendWindow({ perCall: 0n, perDay: 0n, file: spendFile }),
          reader: () => lapse,
        });
  const signing: SignTransactionContext = {
    vault,
    rails: {
      pinnedRails: () => [],
      ensureRails: async (origin) => {
        throw new Error(`pay never pins rails: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(home, {}),
    reader: () => reader,
    window,
    ...(sweep === undefined ? {} : { lapse: sweep }),
  };
  const signs = vi.fn((request: SignTransactionInput) => signTransaction(signing, request));
  return {
    home,
    keys,
    spendFile,
    opens,
    signs,
    reader,
    context: (payee) => ({
      vault,
      policy: () => loadPolicy(home, {}),
      fetch: payee,
      now: () => Date.now(),
      signTransaction: signs,
      reader: () => reader,
      window,
      ...(sweep === undefined ? {} : { sweep: () => sweepLapsed(sweep()) }),
      base: async () => null,
      store: () => new MemoryStore(),
    }),
    window: () => {
      const loaded = loadPolicy(home, {});
      return window({
        perCall: loaded.caps.perTxUsdc,
        perDay: loaded.caps.perDayUsdc,
        unlistedPerDay: 2n * USDC,
      });
    },
  };
}

const pinned: PolicyOf = (keys) => ({
  x402: {
    origins: [
      { origin: ORIGIN, network: SOLANA_MAINNET, pay_to: keys.payee, fee_payer: keys.sponsor },
    ],
  },
});

const unlisted =
  (allowance: string): PolicyOf =>
  () => ({ x402: { origins: [], unlisted_per_day_usdc: allowance } });

/** A daily limit the owner wrote (the defaults set none), so `left` shows what was counted. */
const OWNER_DAY = { caps: { per_day_usdc: '100' } };

/** The payee's x402 `exact` accept on Solana mainnet, sponsored by the fixture's sponsor. */
function accept(keys: FixtureKeys, amount: bigint = PRICE) {
  return {
    scheme: 'exact',
    network: SOLANA_MAINNET,
    asset: USDC_MINT_MAINNET,
    amount: amount.toString(),
    payTo: keys.payee,
    maxTimeoutSeconds: 60,
    extra: { feePayer: keys.sponsor },
  };
}

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64');

/** A payee over a mocked fetch: 402 with `accepts` until a PAYMENT-SIGNATURE comes, then 200. */
function payee(accepts: () => unknown[]) {
  const headers: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const header = request.headers.get('payment-signature');
    if (header === null) {
      return new Response('{}', {
        status: 402,
        headers: {
          'payment-required': base64({
            x402Version: 2,
            resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
            accepts: accepts(),
          }),
        },
      });
    }
    headers.push(header);
    return new Response(JSON.stringify({ report: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, mock: fetch, headers };
}

const request = (maxPrice: string): PayInput => ({ url: URL_, method: 'GET', maxPrice });

function paid(answer: Outcome<PayAnswer>): PayAnswer {
  if (!answer.ok)
    throw new Error(
      `expected a paid answer, got exit ${answer.exit} ${answer.rule}: ${answer.why}`,
    );
  return answer;
}

function failed(answer: Outcome<PayAnswer>, exit: number, rule: string) {
  expect(FailureAnswerSchema.parse(answer)).toMatchObject({ ok: false, exit, rule });
  return answer as Extract<Outcome<PayAnswer>, { ok: false }>;
}

function spendsIn(file: string): { paymentId: string; amount: string }[] {
  try {
    return (
      JSON.parse(readFileSync(file, 'utf8')) as { spends: { paymentId: string; amount: string }[] }
    ).spends;
  } catch {
    return [];
  }
}

describe('pay: a Solana 402', () => {
  it('pays within maxPrice through the gate, and counts the payment once', async () => {
    const h = await home((keys) => ({ ...pinned(keys), ...OWNER_DAY }));
    const site = payee(() => [accept(h.keys)]);

    const answer = paid(await pay(h.context(site.fetch), request('2')));

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ report: 'ok' });
    expect(answer.body_encoding).toBe('utf8');
    expect(answer.paid).toEqual([
      expect.objectContaining({ scheme: 'exact', network: SOLANA_MAINNET, amount: '1500000' }),
    ]);
    expect(answer.unsettled).toEqual([]);
    // Signed once, bound to its quote, from this origin, never above maxPrice.
    expect(h.signs).toHaveBeenCalledTimes(1);
    const signed = h.signs.mock.calls[0]?.[0];
    expect(signed?.quote).toMatchObject({ kind: 'x402', origin: ORIGIN });
    expect(signed?.maxOut).toBe('2');
    expect(h.opens.count).toBe(1);
    // The payee got the transaction with the wallet's slot filled and the sponsor's empty.
    const [header] = site.headers;
    const payload = JSON.parse(Buffer.from(header as string, 'base64').toString()) as {
      payload: { transaction: string };
    };
    const decoded = decodeWire(payload.payload.transaction, 'base64');
    expect(decoded.feePayer).toBe(h.keys.sponsor);
    const slots = Object.fromEntries(decoded.signers.map((s) => [s.address, s.signature]));
    expect(slots[h.keys.wallet]).not.toBeNull();
    expect(slots[h.keys.sponsor]).toBeNull();
    // Counted once in the one window: its message bytes, not again under its payment id.
    const spends = spendsIn(h.spendFile);
    expect(spends).toHaveLength(1);
    expect(spends[0]).toMatchObject({ amount: '1500000' });
    expect(spends[0]?.paymentId.startsWith('sol_')).toBe(true);
    expect(h.window().left()).toBe(100n * USDC - PRICE);
  });

  it('signs nothing above maxPrice, and nothing above the caps', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);

    const answer = failed(await pay(h.context(site.fetch), request('1')), 7, 'over_budget');
    expect(answer.why).toContain('1500000');

    // A maxPrice above the price, but a per-transaction cap below it.
    writeFileSync(
      join(h.home, 'policy.json'),
      JSON.stringify({ v: 1, caps: { per_tx_usdc: '1', per_day_usdc: '100' }, ...pinned(h.keys) }),
      { mode: 0o600 },
    );
    const capped = failed(await pay(h.context(site.fetch), request('5')), 7, 'over_budget');
    // The owner's limit, told by its setting first, then the amount and the limit.
    expect(capped.why).toBe(
      `caps.per_tx_usdc in ${join(h.home, 'policy.json')} sets the USDC one payment may send, ` +
        "and the policy file is the wallet owner's to change: this wallet would send $1.5, above " +
        'the per-payment limit $1',
    );

    expect(h.signs).not.toHaveBeenCalled();
    expect(h.opens.count).toBe(0);
    expect(site.headers).toEqual([]);
    expect(spendsIn(h.spendFile)).toEqual([]);
  });
});

describe('pay: an x402 origin the policy does not list', () => {
  it('is held for the owner, nothing counted or unlocked', async () => {
    const h = await home(unlisted('0'));
    const site = payee(() => [accept(h.keys)]);

    const held = failed(await pay(h.context(site.fetch), request('2')), 5, 'x402_origin_unlisted');
    expect(held.why).toContain(ORIGIN);
    expect(held.why).toContain('x402.origins');
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(h.opens.count).toBe(0);
    expect(site.headers).toEqual([]);
    expect(spendsIn(h.spendFile)).toEqual([]);
  });

  it('pays inside unlisted_per_day_usdc, and holds the day to it across payments', async () => {
    const h = await home((keys) => ({ ...unlisted('2')(keys), ...OWNER_DAY }));
    const site = payee(() => [accept(h.keys)]);

    // 1.5 of a 2 USDC allowance: paid. Each quote alone fits; the second passes the day.
    paid(await pay(h.context(site.fetch), request('2')));
    expect(h.window().unlistedLeft()).toBe(2n * USDC - PRICE);
    const over = failed(await pay(h.context(site.fetch), request('2')), 7, 'over_budget');
    expect(over.why).toContain('x402.unlisted_per_day_usdc');
    expect(over.why).toContain('budget.per_tx_usdc and budget.per_day_usdc');
    expect(over.why).not.toContain('AGENTPAY_BUDGET');

    // The refused one was never unlocked for, sent or counted.
    expect(h.opens.count).toBe(1);
    expect(site.headers).toHaveLength(1);
    expect(spendsIn(h.spendFile)).toHaveLength(1);
    expect(h.window().left()).toBe(100n * USDC - PRICE);
  });
});

describe('pay: the request', () => {
  it('refuses a body on GET, a maxPrice that is no USDC amount, and a URL that is not http(s)', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const context = h.context(site.fetch);

    await expect(pay(context, { ...request('1'), body: 'x' })).rejects.toThrow(/has no body/);
    await expect(pay(context, request('1.0000001'))).rejects.toThrow(/not a USDC amount/);
    await expect(pay(context, { ...request('1'), url: 'file:///etc/passwd' })).rejects.toThrow(
      /http\(s\)/,
    );
    expect(site.mock).not.toHaveBeenCalled();
  });

  it('answers a response that asks no payment as it came, paying nothing', async () => {
    const h = await home(pinned);
    const free = vi.fn(
      async () =>
        new Response(new Uint8Array([0, 1, 2]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    );
    const answer = paid(await pay(h.context(free as unknown as typeof fetch), request('1')));
    expect(answer).toMatchObject({ status: 200, body: 'AAEC', body_encoding: 'base64', paid: [] });
    expect(h.signs).not.toHaveBeenCalled();
  });
});

describe('pay: the Base half takes what the MCP gave the SDK', () => {
  const BASE_PAYER = '0x00000000000000000000000000000000000000a1';
  const baseHalf = (): BaseHalf => ({
    client: {} as BaseHalf['client'],
    signer: {
      address: BASE_PAYER,
      signTypedData: async () => {
        throw new Error('nothing is signed here');
      },
      signAuthorization: async () => {
        throw new Error('nothing is signed here');
      },
    },
  });

  /** Runs `pay` with a Base half and a fetch builder that records its options. */
  async function built(channel: PayContext['channel']) {
    const h = await home(() => ({ budget: { per_tx_usdc: '5', per_day_usdc: '20' } }));
    const options: AgentpayFetchOptions[] = [];
    const stores: string[] = [];
    const createFetch = vi.fn((given: AgentpayFetchOptions) => {
      options.push(given);
      return (async () => new Response('ok', { status: 200 })) as typeof globalThis.fetch;
    });
    const context: PayContext = {
      ...h.context(payee(() => []).fetch),
      base: async () => baseHalf(),
      store: (payer) => {
        stores.push(payer);
        return new MemoryStore();
      },
      createFetch,
      ...(channel === undefined ? {} : { channel }),
    };
    paid(await pay(context, request('2')));
    expect(createFetch).toHaveBeenCalledTimes(1);
    return { given: options[0] as AgentpayFetchOptions, stores };
  }

  it('builds the fetch with the channel deposit when one is configured', async () => {
    const { given, stores } = await built({ deposit: 5n * USDC });

    expect(given.channel).toEqual({ deposit: 5n * USDC });
    expect(given.signer?.address).toBe(BASE_PAYER);
    expect(given.client).toBeDefined();
    // The Base payer's store, and the operator's budget inside maxPrice.
    expect(stores).toEqual([BASE_PAYER]);
    expect(given.budget).toEqual({ perCall: 2n * USDC, perDay: 20n * USDC });
  });

  it('builds it as before without one: vouchers on an open channel only', async () => {
    const { given } = await built(undefined);

    expect(given).not.toHaveProperty('channel');
    expect(given.signer?.address).toBe(BASE_PAYER);
  });

  it('reads AGENTPAY_CHANNEL_DEPOSIT as the MCP did', () => {
    expect(channelDepositOf({})).toBeUndefined();
    expect(channelDepositOf({ AGENTPAY_CHANNEL_DEPOSIT: 'all' })).toBe('all');
    expect(channelDepositOf({ AGENTPAY_CHANNEL_DEPOSIT: '$25' })).toBe(25n * USDC);
    expect(channelDepositOf({ AGENTPAY_CHANNEL_DEPOSIT: '0.5' })).toBe(500_000n);
    expect(() => channelDepositOf({ AGENTPAY_CHANNEL_DEPOSIT: '0' })).toThrow(/above 0/);
    expect(() => channelDepositOf({ AGENTPAY_CHANNEL_DEPOSIT: 'lots' })).toThrow(/above 0/);
  });
});

describe('pay: a payment that fails says what happened', () => {
  /** A 402 challenge with `accepts`, as the payee's first answer. */
  const challenge = (accepts: unknown[], error?: string): Response =>
    new Response('{}', {
      status: 402,
      headers: {
        'payment-required': base64({
          x402Version: 2,
          ...(error === undefined ? {} : { error }),
          resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
          accepts,
        }),
      },
    });

  it('answers insufficient_funds naming the asset, the chain, what is needed and held, and the address', async () => {
    const h = await home((keys) => ({
      caps: { per_tx_usdc: '5000', per_day_usdc: '10000' },
      ...pinned(keys),
    }));
    // The fixture's wallet holds 1 000 USDC; the payee asks 2 000.
    const site = payee(() => [accept(h.keys, 2_000n * USDC)]);

    const refused = failed(
      await pay(h.context(site.fetch), request('3000')),
      4,
      'insufficient_funds',
    );

    expect(refused.why).toContain(`USDC (${USDC_MINT_MAINNET}) on ${SOLANA_MAINNET}`);
    expect(refused.why).toContain('needs 2000000000 units');
    expect(refused.why).toContain('holds 1000000000');
    expect(refused.why).toContain(`fund ${h.keys.wallet}`);
    expect(refused.why).not.toContain(URL_);
    expect(h.signs).not.toHaveBeenCalled();
    expect(site.headers).toEqual([]);
  });

  it('answers no_payable_offer listing what was offered and what this wallet pays', async () => {
    const h = await home(pinned);
    const base = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '10000',
      payTo: '0x00000000000000000000000000000000000000b2',
      maxTimeoutSeconds: 60,
      extra: {},
    };
    const site = payee(() => [base]);

    const refused = failed(await pay(h.context(site.fetch), request('1')), 4, 'no_payable_offer');

    expect(refused.why).toContain(`${ORIGIN} offers nothing this wallet pays`);
    expect(refused.why).toContain(base.asset);
    expect(refused.why).toContain(`exact in USDC on ${SOLANA_MAINNET}`);
    expect(refused.why).toContain(h.keys.wallet);
    expect(refused.why).not.toContain(URL_);
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('answers token_program_unsupported when what the payee offers on Solana is a Token-2022 asset', async () => {
    const h = await home(pinned);
    const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
    // The mint as the chain has it: owned by the Token-2022 program.
    const mint = freshAddress();
    const read = h.reader.accountOwners;
    h.reader.accountOwners = async (addresses) => {
      const owners = await read(addresses);
      if (addresses.includes(mint)) {
        owners.set(mint, { programOwner: TOKEN_2022 as typeof mint, lamports: 1n });
      }
      return owners;
    };
    const site = payee(() => [{ ...accept(h.keys), asset: mint }]);

    const refused = failed(
      await pay(h.context(site.fetch), request('1')),
      4,
      'token_program_unsupported',
    );

    expect(refused.why).toContain(
      `${ORIGIN} asks to be paid in an asset this wallet does not pay with`,
    );
    expect(refused.why).toContain(`the asset ${mint} is of the Token-2022 program`);
    expect(refused.why).toContain(`exact in USDC on ${SOLANA_MAINNET}`);
    expect(refused.why).not.toContain(URL_);
    expect(h.signs).not.toHaveBeenCalled();
    expect(site.headers).toEqual([]);

    // Named by the challenge's extra.tokenProgram: the same answer, with no chain read for it.
    const hinted = payee(() => [
      { ...accept(h.keys), extra: { feePayer: h.keys.sponsor, tokenProgram: TOKEN_2022 } },
    ]);
    const named = failed(
      await pay(h.context(hinted.fetch), request('1')),
      4,
      'token_program_unsupported',
    );
    expect(named.why).toContain(`the asset ${USDC_MINT_MAINNET} is of the Token-2022 program`);
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('answers payee_unreachable with no payment signed when the payee never answers', async () => {
    const h = await home(pinned);
    const dead = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });

    const refused = failed(
      await pay(h.context(dead as unknown as typeof fetch), request('2')),
      1,
      'payee_unreachable',
    );

    expect(refused.why).toContain(`${ORIGIN} gave no answer`);
    expect(refused.why).toContain('no payment was signed');
    expect(refused.why).not.toContain(URL_);
    expect(refused).not.toHaveProperty('payment_ids');
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('answers payee_unreachable naming the payment signed before the payee went silent', async () => {
    const h = await home(pinned);
    const site = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.get('payment-signature') === null) return challenge([accept(h.keys)]);
      throw new TypeError('fetch failed');
    });

    const refused = failed(
      await pay(h.context(site as unknown as typeof fetch), request('2')),
      1,
      'payee_unreachable',
    );

    expect(refused.payment_ids).toHaveLength(1);
    const [id] = refused.payment_ids ?? [];
    expect(refused.why).toContain(`payment ${id} was signed and sent before the failure`);
    expect(refused.why).toContain(
      'stays counted until its blockhash lapses, and is freed then if it never landed',
    );
    expect(refused.why).toContain('with no Idempotency-Key on the request nothing re-sends it');
    expect(refused.why).not.toContain(URL_);
    expect(h.signs).toHaveBeenCalledTimes(1);
    // Counted when it was signed, and it stays counted.
    expect(spendsIn(h.spendFile)).toHaveLength(1);
  });

  /** A payee that answers every paid request with a 402 carrying `code`. */
  const refusing = (h: Harness, code: string) =>
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      return request.headers.get('payment-signature') === null
        ? challenge([accept(h.keys)])
        : challenge([accept(h.keys)], code);
    });

  it('answers payee_refused with the payee’s code and the payment it holds, which the same key re-sends', async () => {
    const h = await home(pinned);
    const site = refusing(h, 'payee_busy');

    const refused = failed(
      await pay(h.context(site as unknown as typeof fetch), {
        ...request('2'),
        headers: { 'Idempotency-Key': 'order-0001' },
      }),
      4,
      'payee_refused',
    );

    expect(refused.payment_ids).toHaveLength(1);
    const [id] = refused.payment_ids ?? [];
    expect(refused.why).toContain(`${ORIGIN} answered payment ${id} with HTTP 402 payee_busy`);
    expect(refused.why).toContain('the payee holds it or has it pending, not rejected');
    expect(refused.why).toContain(
      'stays counted until its blockhash lapses, and is freed then if it never landed',
    );
    expect(refused.why).toContain(
      'the same request with the same Idempotency-Key re-sends that payment; a new key pays again',
    );
    expect(refused.why).not.toContain(URL_);
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(spendsIn(h.spendFile)).toHaveLength(1);
  });

  it('says a payment the payee rejected outright is never re-sent: a retry pays anew', async () => {
    const h = await home(pinned);
    const site = refusing(h, 'invalid_exact_svm_payload_amount_mismatch');

    const refused = failed(
      await pay(h.context(site as unknown as typeof fetch), {
        ...request('2'),
        headers: { 'Idempotency-Key': 'order-0002' },
      }),
      4,
      'payee_refused',
    );

    expect(refused.payment_ids?.length).toBeGreaterThan(0);
    expect(refused.why).toContain('invalid_exact_svm_payload_amount_mismatch');
    expect(refused.why).toContain('rejected it outright');
    expect(refused.why).toContain('a retry signs a new payment');
    expect(refused.why).not.toContain('re-sends that payment');
  });

  it('never repeats the URL, the maxPrice or the method given', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const context = h.context(site.fetch);
    const typed = 'k3yLike5ecretTextThatMustNeverBeEchoedBack1234567890';

    for (const input of [
      { ...request(typed) },
      { ...request('1'), url: `${typed}:not-a-url` },
      { ...request('1'), url: `ftp://host/${typed}` },
      { ...request('1'), method: 'GET', body: typed },
    ]) {
      const message = await pay(context, input).then(
        (answer) => (answer.ok ? '' : answer.why),
        (error: Error) => error.message,
      );
      expect(message).not.toBe('');
      expect(message).not.toContain(typed);
    }
  });
});

describe('an MPP-only 402 is named, and the price is set before the gate', () => {
  const MPP =
    'Payment id="ch_1", realm="pay.example.test", method="solana", intent="charge", ' +
    'request="eyJhbW91bnQiOiIxMDAwMCJ9"';

  /** A payee answering every request 402 with an MPP challenge, and `x402` when given. */
  function mppPayee(x402?: unknown[]) {
    const fetch = vi.fn(async () => {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('www-authenticate', MPP);
      headers.append('www-authenticate', MPP.replace('ch_1', 'ch_2'));
      if (x402 !== undefined) {
        headers.set(
          'payment-required',
          base64({
            x402Version: 2,
            resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
            accepts: x402,
          }),
        );
      }
      return new Response(
        JSON.stringify({ error: 'payment_required', payment: { protocol: 'mpp' } }),
        {
          status: 402,
          headers,
        },
      );
    });
    return fetch as unknown as typeof globalThis.fetch;
  }

  it('answers no_payable_offer saying the payee asks for MPP, which this wallet does not speak', async () => {
    const h = await home(pinned);
    const refused = failed(await pay(h.context(mppPayee()), request('1')), 4, 'no_payable_offer');
    expect(refused.why).toContain(`${ORIGIN} offers nothing this wallet pays`);
    expect(refused.why).toContain('the MPP protocol');
    expect(refused.why).toContain('which this wallet does not speak');
    expect(refused.why).toContain('no x402 PAYMENT-REQUIRED offer');
    expect(refused.why).toContain(`exact in USDC on ${SOLANA_MAINNET}`);
    expect(refused.why).not.toContain(URL_);
    expect(refused.why).not.toMatch(/\{|agentpay /);
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('names MPP too when the 402 carries an x402 offer this wallet cannot pay beside it', async () => {
    const h = await home(pinned);
    const baseOnly = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '10000',
      payTo: '0x00000000000000000000000000000000000000b2',
      maxTimeoutSeconds: 60,
      extra: {},
    };
    const refused = failed(
      await pay(h.context(mppPayee([baseOnly])), request('1')),
      4,
      'no_payable_offer',
    );
    expect(refused.why).toContain('the MPP protocol');
    expect(refused.why).toContain(baseOnly.asset);
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('pays an x402 offer it can pay beside an MPP challenge, as before', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const both = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const response = await site.fetch(input, init);
      if (response.status !== 402) return response;
      const headers = new Headers(response.headers);
      headers.append('www-authenticate', MPP);
      return new Response(await response.text(), { status: 402, headers });
    });
    const answer = paid(await pay(h.context(both as unknown as typeof fetch), request('2')));
    expect(answer.status).toBe(200);
    expect(h.signs).toHaveBeenCalledTimes(1);
  });

  /** The compute-unit price the wire handed to the gate carries. */
  function priceSigned(h: Harness): bigint | undefined {
    const wire = h.signs.mock.calls[0]?.[0].transaction;
    const price = wire === undefined ? undefined : decodeWire(wire, 'base64').instructions[1];
    return price?.kind === 'compute-unit-price' ? price.microLamports : undefined;
  }

  it("sets the payment's price from the recent fees, inside the caps, in the bytes the gate judges", async () => {
    const h = await home(pinned);
    h.reader.recentPrioritizationFees = async () => [0n, 2_000n, 4_000n, 0n];
    paid(await pay(h.context(payee(() => [accept(h.keys)]).fetch), request('2')));
    expect(priceSigned(h)).toBe(4_000n);
  });

  it("builds at 1 with the policy's priority_fee fixed, and when the fee read fails", async () => {
    const fixed = await home((keys) => ({ ...pinned(keys), solana: { priority_fee: 'fixed' } }));
    fixed.reader.recentPrioritizationFees = async () => [4_000n];
    paid(await pay(fixed.context(payee(() => [accept(fixed.keys)]).fetch), request('2')));
    expect(priceSigned(fixed)).toBe(1n);

    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const failing = await home(pinned);
    failing.reader.recentPrioritizationFees = async () => {
      throw new Error('getRecentPrioritizationFees: the RPC could not be reached');
    };
    paid(await pay(failing.context(payee(() => [accept(failing.keys)]).fetch), request('2')));
    expect(priceSigned(failing)).toBe(1n);
  });
});

describe('pay never says ok for a 402 it did not pay', () => {
  /** An x402 version 1 challenge: in the JSON body, `maxAmountRequired`, no PAYMENT-REQUIRED. */
  const v1 = (keys: FixtureKeys, network = 'solana') => ({
    x402Version: 1,
    error: 'X-PAYMENT header is required',
    accepts: [
      {
        scheme: 'exact',
        network,
        maxAmountRequired: PRICE.toString(),
        resource: URL_,
        description: 'a report',
        mimeType: 'application/json',
        payTo: keys.payee,
        maxTimeoutSeconds: 60,
        asset: USDC_MINT_MAINNET,
        extra: { feePayer: keys.sponsor },
      },
    ],
  });

  /** A payee answering every request with `answer()`, recording each PAYMENT-SIGNATURE. */
  function answering(answer: () => Response) {
    const signatures: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const header = new Request(input, init).headers.get('payment-signature');
      if (header !== null) signatures.push(header);
      return answer();
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, mock: fetch, signatures };
  }

  const json402 = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 402,
      headers: { 'content-type': 'application/json' },
    });

  it('answers no_payable_offer for an x402 version 1 challenge, naming its version and offer', async () => {
    const h = await home(pinned);
    const site = answering(() => json402(v1(h.keys)));

    const refused = failed(await pay(h.context(site.fetch), request('2')), 4, 'no_payable_offer');

    expect(refused.why).toContain(`${ORIGIN} offers nothing this wallet pays`);
    expect(refused.why).toContain(
      'it asks to be paid by x402 version 1 (its challenge in the response body), a version ' +
        'this wallet does not pay: it pays x402 version 2 (a PAYMENT-REQUIRED header)',
    );
    expect(refused.why).toContain(
      `it offers exact on solana in ${USDC_MINT_MAINNET} (${PRICE} units)`,
    );
    expect(refused.why).toContain(`exact in USDC on ${SOLANA_MAINNET}`);
    expect(refused.why).toContain(h.keys.wallet);
    // What this wallet pays and that nothing was signed come before what the payee offered.
    expect(refused.why).toContain(
      '. Nothing was signed (offered: it asks to be paid by x402 version 1',
    );
    expect(refused.why).not.toContain('MPP');
    expect(refused.why).not.toContain(URL_);
    expect(refused).not.toHaveProperty('payment_ids');
    expect(h.signs).not.toHaveBeenCalled();
    expect(site.signatures).toEqual([]);
    expect(spendsIn(h.spendFile)).toEqual([]);
  });

  it('repeats only the short tokens of what the payee offered, and counts what it does not list', async () => {
    const h = await home(pinned);
    const leaky = 'https://pay.example.test/v1/report?api_key=s3cr3t';
    const [first] = v1(h.keys).accepts;
    const body = {
      x402Version: '1',
      accepts: [
        { ...first, network: leaky, asset: 'an asset { with: "json" }' },
        ...['base', 'base-sepolia', 'solana-devnet', 'avalanche'].map((network) => ({
          ...first,
          network,
        })),
      ],
    };
    const site = answering(() => json402(body));

    const refused = failed(await pay(h.context(site.fetch), request('2')), 4, 'no_payable_offer');

    expect(refused.why).toContain('x402 version 1');
    expect(refused.why).toContain(`it offers exact on an unnamed network (${PRICE} units)`);
    expect(refused.why).toContain('exact on solana-devnet');
    expect(refused.why).not.toContain('avalanche');
    expect(refused.why).toContain('exact on solana-devnet in');
    expect(refused.why).toContain(', and 1 more)');
    expect(refused.why).not.toContain('s3cr3t');
    expect(refused.why).not.toContain('json');
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('answers no_payable_offer for a 402 with nothing this wallet can read', async () => {
    const h = await home(pinned);
    for (const [answer, says] of [
      [
        () => new Response('Payment Required', { status: 402 }),
        'the 402 carries nothing this wallet can read: no x402 PAYMENT-REQUIRED offer, and no ' +
          'x402 challenge in its body',
      ],
      [
        () => json402({ error: 'payment_required', price: '0.01' }),
        'the 402 carries nothing this wallet can read',
      ],
      [() => new Response(null, { status: 402 }), 'the 402 carries nothing this wallet can read'],
      [
        () =>
          new Response('{}', {
            status: 402,
            headers: { 'payment-required': 'not an x402 challenge' },
          }),
        'its PAYMENT-REQUIRED header is not an x402 version 2 challenge this wallet can read',
      ],
      [
        () => json402({ x402Version: 7, accepts: [] }),
        'it asks to be paid by x402 version 7 (its challenge in the response body), a version ' +
          'this wallet does not pay',
      ],
      [
        () => json402({ x402Version: 2, accepts: [accept(h.keys)] }),
        'its x402 version 2 challenge is in the response body, with no PAYMENT-REQUIRED header, ' +
          `which is where this wallet reads one; it offers exact on ${SOLANA_MAINNET}`,
      ],
    ] as const) {
      const site = answering(answer);
      const refused = failed(await pay(h.context(site.fetch), request('2')), 4, 'no_payable_offer');
      expect(refused.why).toContain(`${ORIGIN} offers nothing this wallet pays; this wallet pays `);
      expect(refused.why).toContain(`. Nothing was signed (offered: ${says}`);
      expect(refused.why).not.toContain('MPP');
      expect(site.signatures).toEqual([]);
    }
    expect(h.signs).not.toHaveBeenCalled();
    expect(spendsIn(h.spendFile)).toEqual([]);
  });

  it('keeps payee_refused for a 402 after a payment was sent, whatever that 402 carries', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const refusing = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const response = await site.fetch(input, init);
      return response.status === 402 ? response : json402(v1(h.keys));
    });

    const refused = failed(
      await pay(h.context(refusing as unknown as typeof fetch), request('2')),
      4,
      'payee_refused',
    );

    expect(refused.payment_ids).toHaveLength(1);
    expect(refused.why).toContain(`${ORIGIN} answered payment ${refused.payment_ids?.[0]}`);
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(spendsIn(h.spendFile)).toHaveLength(1);
  });

  it('hands back any other status as it came, paying nothing', async () => {
    const h = await home(pinned);
    for (const status of [200, 401, 403, 404, 429, 500]) {
      const site = answering(() =>
        Response.json({ x402Version: 1, accepts: v1(h.keys).accepts }, { status }),
      );
      const answer = paid(await pay(h.context(site.fetch), request('2')));
      expect(answer).toMatchObject({ status, paid: [], unsettled: [] });
      expect(JSON.parse(answer.body)).toMatchObject({ x402Version: 1 });
    }
    expect(h.signs).not.toHaveBeenCalled();
  });
});

describe("pay's signer signs only as its quote was judged", () => {
  it('refuses a signature whose bound quote never reached the gate, and pays nothing', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const context = h.context(site.fetch);
    // A signer between pay and the gate that loses the quote on the way: the gate judges the
    // transaction unbound (the pinned origin's sponsor allows it) and it is signed.
    const dropped = vi.fn(async ({ quote: _quote, ...unbound }: SignTransactionInput) =>
      h.signs(unbound),
    );
    const answer = failed(
      await pay({ ...context, signTransaction: dropped }, request('2')),
      1,
      'internal',
    );
    expect(answer.why).toContain('did not reach the pre-sign checks');
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(h.signs.mock.calls[0]?.[0].quote).toBeUndefined();
    // Nothing reached the payee.
    expect(site.headers).toEqual([]);
  });
});

describe('pay: a payment the payee refused is freed once it provably never landed', () => {
  it('stays counted while its blockhash lands, and is freed after the lapse when the chain does not hold it', async () => {
    const chain: FakeLapseState = {};
    const h = await home(
      (keys) => ({ ...pinned(keys), caps: { per_tx_usdc: '2', per_day_usdc: '2' } }),
      fakeLapseReader(chain),
    );
    const challenged = (error?: string) =>
      new Response('{}', {
        status: 402,
        headers: {
          'payment-required': base64({
            x402Version: 2,
            ...(error === undefined ? {} : { error }),
            resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
            accepts: [accept(h.keys)],
          }),
        },
      });
    let refuse = true;
    const site = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.get('payment-signature') === null) return challenged();
      if (refuse) return challenged('payee_busy');
      return new Response(JSON.stringify({ report: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const payee = site as unknown as typeof fetch;
    const keyed = (key: string): PayInput => ({
      ...request('2'),
      headers: { 'Idempotency-Key': key },
    });

    // The payee refuses the signed payment: it stays counted until its blockhash lapses.
    const refused = failed(await pay(h.context(payee), keyed('order-1')), 4, 'payee_refused');
    expect(refused.why).toContain(
      'stays counted until its blockhash lapses, and is freed then if it never landed',
    );
    const [counted] = spendsIn(h.spendFile) as {
      paymentId: string;
      lapse?: { blockhash: string };
    }[];
    expect(counted?.lapse?.blockhash).toBeDefined();
    expect(h.window().left()).toBe(500_000n);

    // Finality has not passed the bound yet (signed at the default processed height
    // 1 000, finality at 968): the fresh blockhash is unknown to the finalized bank and the history
    // empty, and still nothing is freed (a rule that took an unknown blockhash for a lapse freed
    // it here).
    refuse = false;
    failed(await pay(h.context(payee), keyed('order-2a')), 7, 'over_budget');
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(spendsIn(h.spendFile).map((s) => s.paymentId)).toEqual([counted?.paymentId]);

    // Past the bound, its blockhash still lands: nothing is freed, and the over-budget refusal
    // says when room frees.
    chain.finalizedHeight = 1_151n;
    chain.blockhashes = [counted?.lapse?.blockhash as string];
    const over = failed(await pay(h.context(payee), keyed('order-2')), 7, 'over_budget');
    expect(over.why).toContain('caps.per_day_usdc in ');
    expect(over.why).toContain('room for it frees by');
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(spendsIn(h.spendFile).map((s) => s.paymentId)).toEqual([counted?.paymentId]);

    // Lapsed, and the wallet's history does not hold it: freed, and the next payment is paid.
    chain.blockhashes = [];
    const answer = paid(await pay(h.context(payee), keyed('order-3')));
    expect(answer.status).toBe(200);
    expect(h.signs).toHaveBeenCalledTimes(2);
    const now = spendsIn(h.spendFile).map((s) => s.paymentId);
    expect(now).toHaveLength(1);
    expect(now).not.toContain(counted?.paymentId);
  });
});

describe('pay from a wallet rotated out', () => {
  it('is exit 3 wallet_retired naming the successor, and nothing is signed', async () => {
    const h = await home(pinned);
    const site = payee(() => [accept(h.keys)]);
    const ctx = h.context(site.fetch);
    const vault = ctx.vault as Vault;
    const successor = await vault.seal({
      name: 'solana-2',
      family: 'solana',
      key: crypto.getRandomValues(new Uint8Array(32)),
    });
    vault.retire('solana', 'solana-2');
    const opens = h.opens.count;

    const f = failed(await pay(ctx, { ...request('2'), wallet: 'solana' }), 3, 'wallet_retired');

    expect(f.successor).toBe(successor.address);
    expect(f.why).toContain('was retired at');
    expect(f.why).toContain('pays nothing');
    expect(f.why).not.toContain('agentpay wallet use');
    expect(h.signs).not.toHaveBeenCalled();
    expect(h.opens.count).toBe(opens);
  });
});
