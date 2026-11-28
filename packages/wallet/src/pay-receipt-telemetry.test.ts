import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR, AgentpayError, BASE, ErrorCode } from '@agentpay/core';
import { type AgentpayFetchOptions, MemoryStore } from '@agentpay/sdk';
import { SOLANA_MAINNET, USDC_MINT_MAINNET } from '@agentpay/solana/contract';
import {
  type FixtureKeyOptions,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  freshBlockhash,
} from '@agentpay/solana/fixtures';
import type { ChainReader } from '@agentpay/solana/gate';
import type { SolanaExactReader } from '@agentpay/solana/x402';
import type { OpEnd, OpFields, Recorder } from '@agentpay/telemetry/api';
import { pruneEvent, type WalletOp } from '@agentpay/telemetry/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome, PayAnswer, PayInput } from './api.ts';
import { type SignTransactionContext, signTransaction } from './ops/sign-transaction.ts';
import { type BaseHalf, feePayerOfScheme, type PayContext, pay } from './pay.ts';
import { loadPolicy, policyPath } from './policy.ts';
import { currentTrace, recordOp } from './telemetry.ts';
import { unlockSources } from './unlock.ts';
import { Vault } from './vault.ts';
import { SpendWindow } from './window.ts';

/**
 * The payment and its receipt: `pay` sets each payment it chooses on the `wallet.op` in flight
 * (its chain, the accept's asset, the amount, who pays the network fee, and rail `x402` off
 * Solana), before the window's reserve and the signature, so a payment that is not made names
 * them too, and the payee's `PAYMENT-RESPONSE` names its `txid`, captured as it is and kept on
 * the wire only in the shape of the event's chain's transaction id (`pruneEvent`). On Solana the
 * rail is the signature's word, set on the same trace from where the gate placed it (`x402`, or
 * `x402-unlisted` under the unlisted allowance): `pay` leaves it as the signature set it. Nothing
 * in `pay`'s answer changes, and no request is added.
 *
 * The SDK's paying fetch is mostly stood in for (`createFetch`): it sends the request once with a
 * PAYMENT-SIGNATURE for the given accept through the fetch `pay` hands it, as the SDK does once it
 * has signed. Where a Solana signature would set its rail on the trace, the stand-in sets the one
 * it is given. The case of a signature the gate refuses runs the real one over a fake chain.
 * Nothing reaches a network.
 */

interface Captured {
  name: WalletOp;
  sets: Partial<OpFields>[];
  ends: OpEnd[];
}

function fakeRecorder(): Recorder & { traces: Captured[] } {
  const traces: Captured[] = [];
  return {
    mode: 'log',
    invocation: randomUUID(),
    traces,
    op(name) {
      const trace: Captured = { name, sets: [], ends: [] };
      traces.push(trace);
      return {
        set: (fields) => void trace.sets.push({ ...fields }),
        phase: () => undefined,
        rpc: () => undefined,
        end: (result) => void trace.ends.push({ ...result }),
      };
    },
    verb: () => undefined,
    message: () => undefined,
    tier: () => undefined,
    closeSync: () => undefined,
    close: async () => undefined,
  };
}

function fieldsOf(trace: Captured): Partial<OpFields> {
  return Object.assign({}, ...trace.sets) as Partial<OpFields>;
}

/** What of a trace's fields its event keeps on the wire, once the table has pruned it. */
function wireFieldsOf(trace: Captured): Record<string, unknown> {
  return pruneEvent({ type: 'wallet.op', op: 'pay', ...fieldsOf(trace) });
}

const ORIGIN = 'https://pay.example.test';
const URL_ = `${ORIGIN}/v1/report?key=sk-live-123`;
const PRICE = 1_500_000n;
const SOLANA_TXID =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const EVM_TXID = `0x${'ab12'.repeat(16)}`;

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-pay-receipt-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Accept {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
}

const SOLANA_ACCEPT: Accept = {
  scheme: 'exact',
  network: SOLANA_MAINNET,
  asset: USDC_MINT_MAINNET,
  amount: PRICE.toString(),
};

const BASE_ACCEPT: Accept = {
  scheme: 'exact',
  network: BASE.caip2,
  asset: ADDR.USDC,
  amount: PRICE.toString(),
};

/** A Base half that never signs: the stand-in SDK sends a payment it made up. */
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

/** The operator's budget the homes here are given, unless a case names its own. */
const BUDGET = { per_tx_usdc: '5', per_day_usdc: '20' };

/** A home with a Solana wallet in use and the operator's budget, so the Base half may pay too. */
async function context(
  accept: Accept,
  receipt: string | undefined,
  signerRail?: string,
  budget: Record<string, string> = BUDGET,
): Promise<{ ctx: PayContext; requests: number[] }> {
  const home = join(root, `home-${randomUUID()}`);
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  await vault.seal({ name: 'solana', family: 'solana', key: new Uint8Array(randomBytes(32)) });
  vault.use('solana');
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, budget }), { mode: 0o600 });
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const requests: number[] = [0];
  // The payee: answers the paid request with the report and, when given, the receipt.
  const payee = (async () => {
    requests[0] = (requests[0] ?? 0) + 1;
    return new Response(JSON.stringify({ report: 'ok' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(receipt === undefined ? {} : { 'payment-response': receipt }),
      },
    });
  }) as typeof globalThis.fetch;
  // The SDK, once it signed: the request again, with the payment. Its signature, like the real
  // one, sets its rail on the operation's trace before the payment is sent.
  const createFetch = (options: AgentpayFetchOptions) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (signerRail !== undefined) currentTrace()?.set({ rail: signerRail });
      return (options.fetch ?? globalThis.fetch)(input, {
        ...init,
        headers: {
          'payment-signature': base64({
            x402Version: 2,
            accepted: { ...accept, payTo: BASE_PAYER, maxTimeoutSeconds: 60, extra: {} },
            payload: {},
          }),
        },
      });
    }) as typeof globalThis.fetch;
  const ctx: PayContext = {
    vault,
    policy: () => loadPolicy(home, {}),
    fetch: payee,
    now: () => Date.parse('2026-11-24T12:00:00.000Z'),
    signTransaction: async () => {
      throw new Error('the stand-in SDK signs nothing');
    },
    reader: () => {
      throw new Error('no chain is read here');
    },
    window: (caps) => new SpendWindow({ ...caps, file: spendFile }),
    base: async () => (accept.network === BASE.caip2 ? baseHalf() : null),
    store: () => new MemoryStore(),
    createFetch: createFetch as unknown as PayContext['createFetch'],
  };
  return { ctx, requests };
}

const input: PayInput = { url: URL_, method: 'GET', maxPrice: '2' };

/** `pay` inside a `wallet.op`, as the service runs it, and the same run with no trace. */
async function both(
  accept: Accept,
  receipt: string | undefined,
  signerRail?: string,
): Promise<{ traced: Outcome<PayAnswer>; plain: Outcome<PayAnswer>; trace: Captured }> {
  const recorder = fakeRecorder();
  const first = await context(accept, receipt, signerRail);
  const traced = await recordOp(recorder, 'pay', input, () => {
    const trace = currentTrace();
    return pay({ ...first.ctx, ...(trace === undefined ? {} : { trace }) }, input);
  });
  const second = await context(accept, receipt, signerRail);
  const plain = await pay(second.ctx, input);
  // The receipt is read off the answer already in hand: no request is added.
  expect(first.requests).toEqual(second.requests);
  expect(first.requests).toEqual([1]);
  expect(recorder.traces).toHaveLength(1);
  return { traced, plain, trace: recorder.traces[0] as Captured };
}

/** The answer of a traced run is the answer of the run without. */
function expectSameAnswer(traced: Outcome<PayAnswer>, plain: Outcome<PayAnswer>): void {
  expect(traced.ok).toBe(true);
  expect(traced).toEqual(plain);
}

describe('pay: the payment and its receipt on the wallet.op', () => {
  it('a paid Solana request whose receipt names a well-shaped signature: that signature is the txid', async () => {
    const receipt = base64({
      success: true,
      transaction: SOLANA_TXID,
      network: SOLANA_MAINNET,
      payer: 'someone',
    });
    const { traced, plain, trace } = await both(SOLANA_ACCEPT, receipt, 'x402');
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).toEqual({
      chain: SOLANA_MAINNET,
      rail: 'x402',
      asset: USDC_MINT_MAINNET,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      txid: SOLANA_TXID,
      origin: ORIGIN,
      outcome: 'submitted',
    });
    expect(trace.ends).toEqual([{ exit: 0 }]);
    const text = JSON.stringify(trace);
    for (const part of ['sk-live-123', '/v1/report', BASE_PAYER]) expect(text).not.toContain(part);
  });

  it.each([
    ['missing', undefined],
    ['undecodable', '%%% not base64 json %%%'],
    ['ill-shaped', base64({ success: true, transaction: 'not-a-signature' })],
    ['an EVM-shaped id on a Solana payment', base64({ success: true, transaction: EVM_TXID })],
    ['not an object', base64('just a string')],
  ])('a %s receipt leaves txid absent on the wire and is no error', async (_name, receipt) => {
    const { traced, plain, trace } = await both(SOLANA_ACCEPT, receipt);
    expectSameAnswer(traced, plain);
    const fields = fieldsOf(trace);
    // An ill-shaped id is captured as the payee wrote it; the event never keeps it.
    expect(wireFieldsOf(trace)).not.toHaveProperty('txid');
    expect(fields).not.toHaveProperty('rail');
    expect(fields).toMatchObject({ fee_payer: 'facilitator', outcome: 'submitted' });
  });

  it('a Solana payment its signature set x402-unlisted on keeps that rail', async () => {
    const receipt = base64({ success: true, transaction: SOLANA_TXID });
    const { traced, plain, trace } = await both(SOLANA_ACCEPT, receipt, 'x402-unlisted');
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).toEqual({
      chain: SOLANA_MAINNET,
      rail: 'x402-unlisted',
      asset: USDC_MINT_MAINNET,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      txid: SOLANA_TXID,
      origin: ORIGIN,
      outcome: 'submitted',
    });
    expect(trace.sets.filter((set) => 'rail' in set)).toEqual([{ rail: 'x402-unlisted' }]);
  });

  it('a Solana payment its signature set no rail on has no rail from pay', async () => {
    const receipt = base64({ success: true, transaction: SOLANA_TXID });
    const { traced, plain, trace } = await both(SOLANA_ACCEPT, receipt);
    expectSameAnswer(traced, plain);
    expect(trace.sets.some((set) => 'rail' in set)).toBe(false);
    expect(fieldsOf(trace)).toMatchObject({ chain: SOLANA_MAINNET, txid: SOLANA_TXID });
  });

  it('a Base payment: chain eip155:8453, the token contract as asset, and its 0x id as txid', async () => {
    const receipt = base64({ success: true, transaction: EVM_TXID, network: BASE.caip2 });
    const { traced, plain, trace } = await both(BASE_ACCEPT, receipt);
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).toEqual({
      chain: 'eip155:8453',
      rail: 'x402',
      asset: ADDR.USDC,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      txid: EVM_TXID,
      origin: ORIGIN,
      outcome: 'submitted',
    });
    expect(JSON.stringify(trace)).not.toContain(BASE_PAYER);
  });

  it.each([
    ['exact', 'facilitator'],
    ['batch-settlement', 'facilitator'],
    ['agentpay-swap', 'relay'],
  ])('a Base payment under %s: the network fee is paid by the %s', async (scheme, feePayer) => {
    const receipt = base64({ success: true, transaction: EVM_TXID, network: BASE.caip2 });
    const { traced, plain, trace } = await both({ ...BASE_ACCEPT, scheme }, receipt);
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).toMatchObject({ rail: 'x402', fee_payer: feePayer, txid: EVM_TXID });
    expect(feePayerOfScheme(scheme)).toBe(feePayer);
  });

  it('a scheme this wallet does not know names no fee payer', async () => {
    const { traced, plain, trace } = await both({ ...BASE_ACCEPT, scheme: 'upto' }, undefined);
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).not.toHaveProperty('fee_payer');
    expect(feePayerOfScheme('upto')).toBeUndefined();
    expect(feePayerOfScheme('toString')).toBeUndefined();
  });

  it('a Solana signature on a Base payment is captured as written and never kept on the wire', async () => {
    const receipt = base64({ success: true, transaction: SOLANA_TXID });
    const { traced, plain, trace } = await both(BASE_ACCEPT, receipt);
    expectSameAnswer(traced, plain);
    expect(fieldsOf(trace)).toMatchObject({ chain: 'eip155:8453', txid: SOLANA_TXID });
    expect(wireFieldsOf(trace)).toMatchObject({ chain: 'eip155:8453' });
    expect(wireFieldsOf(trace)).not.toHaveProperty('txid');
  });

  it('a trace that throws at every touch changes no answer', async () => {
    const receipt = base64({ success: true, transaction: SOLANA_TXID });
    const boom = (): never => {
      throw new Error('trace failed');
    };
    const first = await context(SOLANA_ACCEPT, receipt);
    const traced = await pay(
      { ...first.ctx, trace: { set: boom, phase: boom, rpc: boom, end: boom } },
      input,
    );
    const second = await context(SOLANA_ACCEPT, receipt);
    expectSameAnswer(traced, await pay(second.ctx, input));
  });
});

describe('pay: a payment that is not made still names what it was about to be', () => {
  /**
   * `pay` inside a `wallet.op`, then without one, over the one home `make` builds: a payment that
   * is not made counts nothing, so both runs meet the same home.
   */
  async function bothRefused(
    make: () => Promise<{ ctx: PayContext; requests: number[] }>,
  ): Promise<{ traced: Outcome<PayAnswer>; plain: Outcome<PayAnswer>; trace: Captured }> {
    const recorder = fakeRecorder();
    const { ctx, requests } = await make();
    const traced = await recordOp(recorder, 'pay', input, () => {
      const trace = currentTrace();
      return pay({ ...ctx, ...(trace === undefined ? {} : { trace }) }, input);
    });
    const tracedRequests = requests[0] ?? 0;
    const plain = await pay(ctx, input);
    expect(traced.ok).toBe(false);
    expect(traced).toEqual(plain);
    // Telemetry adds no request.
    expect((requests[0] ?? 0) - tracedRequests).toBe(tracedRequests);
    expect(recorder.traces).toHaveLength(1);
    return { traced, plain, trace: recorder.traces[0] as Captured };
  }

  it('a Base payment over the operator’s budget, refused before it is sent: chain, rail, asset, amount, fee payer', async () => {
    const { traced, trace } = await bothRefused(async () => {
      const made = await context(BASE_ACCEPT, undefined, undefined, {
        per_tx_usdc: '1',
        per_day_usdc: '20',
      });
      return made;
    });
    expect(traced).toMatchObject({ ok: false, exit: 7, rule: 'over_budget' });
    expect(fieldsOf(trace)).toEqual({
      chain: 'eip155:8453',
      rail: 'x402',
      asset: ADDR.USDC,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      origin: ORIGIN,
      outcome: 'over_budget',
    });
    expect(trace.ends).toEqual([{ exit: 7, rule: 'over_budget' }]);
    expect(JSON.stringify(trace)).not.toContain(BASE_PAYER);
  });

  it('a payment the paying fetch refuses as over budget before it signs: the offer it would have paid', async () => {
    const { traced, trace } = await bothRefused(() => sdkOverBudget());
    expect(traced).toMatchObject({ ok: false, exit: 7, rule: 'over_budget' });
    expect(fieldsOf(trace)).toEqual({
      chain: 'eip155:8453',
      rail: 'x402',
      asset: ADDR.USDC,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      origin: ORIGIN,
      outcome: 'over_budget',
    });
  });

  it('a Solana payment whose signature the gate refuses: chain, asset, amount, and the rail the signature set', async () => {
    const { traced, trace } = await bothRefused(() => solanaRefused());
    expect(traced).toMatchObject({ ok: false, exit: 4, rule: 'assertion_mismatch' });
    expect(fieldsOf(trace)).toEqual({
      chain: SOLANA_MAINNET,
      rail: 'x402',
      asset: USDC_MINT_MAINNET,
      amount: PRICE.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      origin: ORIGIN,
      outcome: 'refused',
    });
    expect(trace.ends).toEqual([{ exit: 4, rule: 'assertion_mismatch' }]);
    for (const set of trace.sets) expect(set).not.toHaveProperty('txid');
  });

  it('origin is the URL’s for every exit, a usage refusal included', async () => {
    const recorder = fakeRecorder();
    const { ctx } = await context(BASE_ACCEPT, undefined);
    const bad = { ...input, maxPrice: 'ten' };
    await expect(
      recordOp(recorder, 'pay', bad, () => {
        const trace = currentTrace();
        return pay({ ...ctx, ...(trace === undefined ? {} : { trace }) }, bad);
      }),
    ).rejects.toThrow();
    expect(fieldsOf(recorder.traces[0] as Captured)).toEqual({
      origin: ORIGIN,
      outcome: 'failed',
    });
  });
});

/**
 * A home whose paying fetch reads the payee's 402 and refuses it as over its budget before it
 * signs anything, as the SDK does when no accept fits the budget it steers by: the 402 offers the
 * Base accept and a cheaper one on a chain this wallet has no half for.
 */
async function sdkOverBudget(): Promise<{ ctx: PayContext; requests: number[] }> {
  const made = await context(BASE_ACCEPT, undefined);
  const requests: number[] = [0];
  const payee = (async () => {
    requests[0] = (requests[0] ?? 0) + 1;
    return new Response('{}', {
      status: 402,
      headers: {
        'payment-required': base64({
          x402Version: 2,
          resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
          accepts: [
            { ...BASE_ACCEPT, network: 'eip155:1', amount: '1', payTo: BASE_PAYER, extra: {} },
            { ...BASE_ACCEPT, payTo: BASE_PAYER, maxTimeoutSeconds: 60, extra: {} },
          ],
        }),
      },
    });
  }) as typeof globalThis.fetch;
  const createFetch = (options: AgentpayFetchOptions) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await (options.fetch ?? globalThis.fetch)(input, init);
      await response.body?.cancel();
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `the payee asks ${PRICE}; perCall is 1000000 and 20000000 of perDay 20000000 is left`,
      );
    }) as typeof globalThis.fetch;
  return {
    ctx: { ...made.ctx, fetch: payee, createFetch: createFetch as PayContext['createFetch'] },
    requests,
  };
}

/**
 * A home with the real paying fetch, the Solana rail over a fake chain and the wallet's own
 * `sign-transaction` inside the operation's trace (as the service runs it), where the policy pins
 * the payee's origin with another payee than its quote names: the gate places the payment on the
 * x402 rail, then refuses it (exit 4 `assertion_mismatch`).
 */
async function solanaRefused(): Promise<{ ctx: PayContext; requests: number[] }> {
  const home = join(root, `home-${randomUUID()}`);
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const pin = {
    origin: ORIGIN,
    network: SOLANA_MAINNET,
    pay_to: freshAddress(),
    fee_payer: keys.sponsor,
  };
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, x402: { origins: [pin] } }), {
    mode: 0o600,
  });
  const blockhash = freshBlockhash();
  const reader: SolanaExactReader & ChainReader = {
    ...fakeReader({ ...(await fixtureChain(keys)), blockhashes: [blockhash] }),
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000n }),
  };
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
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
  };
  const requests: number[] = [0];
  const payee = (async (url: string | URL | Request, init?: RequestInit) => {
    requests[0] = (requests[0] ?? 0) + 1;
    if (new Request(url, init).headers.get('payment-signature') !== null) {
      throw new Error('the refused payment is never sent');
    }
    return new Response('{}', {
      status: 402,
      headers: {
        'payment-required': base64({
          x402Version: 2,
          resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
          accepts: [
            {
              ...SOLANA_ACCEPT,
              payTo: keys.payee,
              maxTimeoutSeconds: 60,
              extra: { feePayer: keys.sponsor },
            },
          ],
        }),
      },
    });
  }) as typeof globalThis.fetch;
  const ctx: PayContext = {
    vault,
    policy: () => loadPolicy(home, {}),
    fetch: payee,
    now: () => Date.now(),
    signTransaction: (request) => {
      const trace = currentTrace();
      return signTransaction({ ...signing, ...(trace === undefined ? {} : { trace }) }, request);
    },
    reader: () => reader,
    window,
    base: async () => null,
    store: () => new MemoryStore(),
  };
  return { ctx, requests };
}

describe("the txid's shapes", () => {
  it('are asked by the chain family of the event, where the event is made (pruneEvent)', () => {
    const kept = (chain: string, txid: string): boolean =>
      'txid' in pruneEvent({ type: 'wallet.op', op: 'pay', chain, txid });
    expect(kept(SOLANA_MAINNET, SOLANA_TXID)).toBe(true);
    expect(kept(SOLANA_MAINNET, EVM_TXID)).toBe(false);
    expect(kept('eip155:8453', EVM_TXID)).toBe(true);
    expect(kept('eip155:8453', SOLANA_TXID)).toBe(false);
  });
});
