import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDR,
  AgentpayQuoteSchema,
  AgentpayWellKnownSchema,
  ErrorCode,
  feeFor,
  fromWire,
  laneOf,
} from '@agentpay/core';
import { quoteExactOut } from '@agentpay/sdk';
import express, { type Router } from 'express';
import { getAddress } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ServeConfigInput, type Served, serve } from '../index.ts';
import { EXECUTOR, EXECUTOR_KEY, fakeChain, RECEIVER, testAccount } from '../relayer/test-chain.ts';
import { MAX_VALID_TO_SECONDS, MIN_HEADROOM_SECS } from '../relayer/verify.ts';
import { QUOTE_PATH, quoteRoutes } from './routes-quote.ts';

vi.mock('@agentpay/sdk', async (importActual) => {
  const actual = await importActual<typeof import('@agentpay/sdk')>();
  return { ...actual, quoteExactOut: vi.fn(actual.quoteExactOut) };
});

const THIRD = testAccount('quote-third').address;
const FEE_TO = testAccount('quote-fee').address;
const SCHEDULE = { bps: 25, minAmount: 0n, to: FEE_TO };
const GAS_USDC = 3_100n;
const ONE_USDC = 1_000_000n;

let server: Server | undefined;
let served: Served | undefined;
let dataDir: string | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  await served?.close();
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  server = undefined;
  served = undefined;
  dataDir = undefined;
});

async function listen(router: Router): Promise<string> {
  const app = express();
  app.use(router);
  const listening = app.listen(0);
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

/** The quote router alone over a fake chain, its gas at GAS_USDC unless `gasUsdc` says else. */
function quoteApp(gasUsdc: () => Promise<bigint> = async () => GAS_USDC, onError = vi.fn()) {
  const chain = fakeChain();
  const router = quoteRoutes({
    client: chain.client,
    receiver: RECEIVER,
    executor: EXECUTOR,
    fee: SCHEDULE,
    gasUsdc,
    onError,
  });
  return { chain, router, onError };
}

function quoteUrl(base: string, query: Record<string, string>): string {
  return `${base}${QUOTE_PATH}?${new URLSearchParams(query)}`;
}

describe('GET /agentpay/v1/quote', () => {
  it('quotes a third-party receiver: buyAmount + feeFor(buyAmount, schedule, live gas), direct', async () => {
    const base = await listen(quoteApp().router);
    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: ONE_USDC.toString(), sellToken: ADDR.USDC }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    const fee = feeFor(ONE_USDC, SCHEDULE, GAS_USDC);
    expect(fee).toBe(2_500n + GAS_USDC);
    expect(quote).toEqual({
      route: { kind: 'direct' },
      sellAmountMax: ONE_USDC + fee,
      fee: { to: FEE_TO, amount: fee, gasUsdc: GAS_USDC },
      executor: EXECUTOR,
      delegate: ADDR.CALIBUR,
      lane: laneOf(THIRD),
      validToWindow: { minHeadroomSeconds: MIN_HEADROOM_SECS, maxSeconds: MAX_VALID_TO_SECONDS },
    });
  });

  it("quotes the v3 swap through the SDK's quoteExactOut for buyAmount + fee", async () => {
    // The fake chain has no Multicall3, so the SDK's v3 quote is stood in for here.
    const v3 = {
      route: {
        kind: 'v3' as const,
        path: `${ADDR.WETH}0001f4${ADDR.USDC.slice(2)}` as const,
        fees: [500],
        quotedIn: 452_000_000_000n,
      },
      sellAmountMax: 454_260_000_000n,
    };
    vi.mocked(quoteExactOut).mockResolvedValueOnce(v3 as never);
    const { chain, router } = quoteApp();
    const base = await listen(router);
    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: ONE_USDC.toString(), sellToken: ADDR.WETH }),
    );
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    const fee = feeFor(ONE_USDC, SCHEDULE, GAS_USDC);
    expect(quoteExactOut).toHaveBeenCalledWith({
      client: chain.client,
      sellToken: ADDR.WETH,
      buyToken: ADDR.USDC,
      buyAmount: ONE_USDC + fee,
    });
    expect(quote).toMatchObject({ ...v3, fee: { amount: fee } });
  });

  it("quotes the payee's own receiver with no fee and no gas read", async () => {
    const gasUsdc = vi.fn(async () => GAS_USDC);
    const base = await listen(quoteApp(gasUsdc).router);
    const res = await fetch(
      quoteUrl(base, {
        receiver: RECEIVER.toLowerCase(),
        buyAmount: ONE_USDC.toString(),
        sellToken: ADDR.USDC,
      }),
    );
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    expect(quote.fee).toBeUndefined();
    expect(quote.sellAmountMax).toBe(ONE_USDC);
    expect(quote.lane).toBe(laneOf(RECEIVER));
    expect(gasUsdc).not.toHaveBeenCalled();
  });

  it.each([
    ['no receiver', `buyAmount=1000000&sellToken=${ADDR.USDC}`],
    ['a receiver that is no address', `receiver=0x1234&buyAmount=1000000&sellToken=${ADDR.USDC}`],
    [
      'a repeated receiver',
      `receiver=${THIRD}&receiver=${THIRD}&buyAmount=1&sellToken=${ADDR.USDC}`,
    ],
    ['no sellToken', `receiver=${THIRD}&buyAmount=1000000`],
    ['a buyAmount of 0', `receiver=${THIRD}&buyAmount=0&sellToken=${ADDR.USDC}`],
    ['a fractional buyAmount', `receiver=${THIRD}&buyAmount=1.5&sellToken=${ADDR.USDC}`],
    ['a negative buyAmount', `receiver=${THIRD}&buyAmount=-1&sellToken=${ADDR.USDC}`],
    [
      'a buyAmount past uint256',
      `receiver=${THIRD}&buyAmount=${1n << 256n}&sellToken=${ADDR.USDC}`,
    ],
  ])('refuses %s with 400 { code, detail }', async (_name, query) => {
    const base = await listen(quoteApp().router);
    const res = await fetch(`${base}${QUOTE_PATH}?${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: ErrorCode.INVALID_PAYMENT,
      detail: expect.any(String),
    });
  });

  it('answers a failure that is not an AgentpayError with a bare 500, seen by onError', async () => {
    const boom = new Error('rpc down');
    const { router, onError } = quoteApp(async () => {
      throw boom;
    });
    const base = await listen(router);
    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: '1', sellToken: ADDR.USDC }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

describe('serve: relay mode and the public quote route', () => {
  async function boot(extra: Partial<ServeConfigInput>): Promise<string> {
    dataDir = mkdtempSync(join(tmpdir(), 'agentpay-quote-'));
    served = serve(
      {
        network: 'base',
        rpcUrl: 'http://127.0.0.1:1',
        receiver: RECEIVER,
        executorKey: EXECUTOR_KEY,
        routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes: ['exact'] } },
        dataDir,
        reconcileIntervalMs: 0,
        ...extra,
      },
      { client: fakeChain().client, onError: () => {} },
    );
    await served.ready;
    return listen(served.router);
  }

  async function wellKnownOf(base: string) {
    const res = await fetch(`${base}/.well-known/agentpay.json`);
    return fromWire(AgentpayWellKnownSchema, await res.json());
  }

  it('relay mode: advertises the fee and the quote endpoint the gas part needs, and quotes with the live gas', async () => {
    const base = await boot({ relayThirdParty: true, fee: { to: FEE_TO } });
    const wellKnown = await wellKnownOf(base);
    expect(wellKnown).toMatchObject({
      relayThirdParty: true,
      fee: { bps: 25, minAmount: 0n, to: getAddress(FEE_TO) },
      quoteEndpoint: QUOTE_PATH,
    });
    // Relay mode offers agentpay-swap through /pay even with no paid route that does.
    expect(wellKnown.schemes).toEqual(['exact', 'agentpay-swap']);

    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: ONE_USDC.toString(), sellToken: ADDR.USDC }),
    );
    expect(res.status).toBe(200);
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    const gasUsdc = quote.fee?.gasUsdc ?? 0n;
    expect(gasUsdc).toBeGreaterThan(0n);
    expect(quote.fee).toEqual({
      to: getAddress(FEE_TO),
      amount: feeFor(ONE_USDC, SCHEDULE, gasUsdc),
      gasUsdc,
    });
    expect(quote.executor).toBe(EXECUTOR);
  });

  it('relay mode with its own fee schedule: advertises and quotes at that bps', async () => {
    const base = await boot({ relayThirdParty: true, fee: { to: FEE_TO, bps: 30 } });
    const wellKnown = await wellKnownOf(base);
    expect(wellKnown).toMatchObject({
      relayThirdParty: true,
      fee: { bps: 30, minAmount: 0n, to: getAddress(FEE_TO) },
      quoteEndpoint: QUOTE_PATH,
    });
    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: ONE_USDC.toString(), sellToken: ADDR.USDC }),
    );
    expect(res.status).toBe(200);
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    const gasUsdc = quote.fee?.gasUsdc ?? 0n;
    expect(gasUsdc).toBeGreaterThan(0n);
    expect(quote.fee).toEqual({
      to: getAddress(FEE_TO),
      amount: feeFor(ONE_USDC, { bps: 30, minAmount: 0n }, gasUsdc),
      gasUsdc,
    });
  });

  it('off by default: no relay, no fee, no quote route', async () => {
    const base = await boot({});
    const wellKnown = await wellKnownOf(base);
    expect(wellKnown.relayThirdParty).toBe(false);
    expect(wellKnown.fee).toBeUndefined();
    expect(wellKnown.quoteEndpoint).toBeUndefined();
    expect(wellKnown.schemes).toEqual(['exact']);
    const res = await fetch(
      quoteUrl(base, { receiver: THIRD, buyAmount: '1', sellToken: ADDR.USDC }),
    );
    expect(res.status).not.toBe(200);
  });
});
