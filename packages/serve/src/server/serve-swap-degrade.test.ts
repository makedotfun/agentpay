import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromWire, RelayReceiptSchema } from '@agentpay/core';
import { GAS_HEADROOM_BPS } from '@agentpay/sdk';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { appendPaymentIdentifierToExtensions } from '@x402/extensions/payment-identifier';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Served, type ServeScheme, serve } from '../index.ts';
import { GAS_QUOTE_TTL_MS } from '../relayer/gas.ts';
import {
  EXECUTOR_KEY,
  fakeChain,
  RECEIVER,
  signedPayment,
  testAccount,
} from '../relayer/test-chain.ts';

let dataDir: string;
let served: Served | undefined;
let server: Server | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  await served?.close();
  server = undefined;
  served = undefined;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A chain whose quoter is down: agentpay-swap cannot be priced. */
function deadQuoter(): ReturnType<typeof fakeChain> {
  const chain = fakeChain();
  chain.state.usdcForWei = () => {
    throw new Error('quoter down');
  };
  return chain;
}

async function boot(
  schemes: ServeScheme[],
  errors: unknown[],
  chain = deadQuoter(),
): Promise<string> {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-wire-'));
  served = serve(
    {
      network: 'base',
      rpcUrl: 'http://127.0.0.1:1',
      receiver: RECEIVER,
      executorKey: EXECUTOR_KEY,
      routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes } },
      dataDir,
      reconcileIntervalMs: 0,
    },
    { client: chain.client, onError: (e) => errors.push(e) },
  );
  await served.ready;
  const app = express();
  app.use(served.router);
  app.get('/v1/echo', (_req, res) => {
    res.json({ echo: true });
  });
  const listening = app.listen(0);
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

describe('serve() with a dead quoter', () => {
  it('402s with exact and batch-settlement only', async () => {
    const errors: unknown[] = [];
    const base = await boot(['exact', 'batch-settlement', 'agentpay-swap'], errors);
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${base}/v1/echo`);
      expect(res.status).toBe(402);
      const required = decodePaymentRequiredHeader(res.headers.get('payment-required') ?? '');
      expect(required.accepts.map((a) => a.scheme)).toEqual(['exact', 'batch-settlement']);
    }
    expect(errors.filter((e) => /agentpay-swap left out/.test((e as Error).message))).toHaveLength(
      1,
    );
  });

  it('fails a swap-only route', async () => {
    const base = await boot(['agentpay-swap'], []);
    expect((await fetch(`${base}/v1/echo`)).status).toBe(500);
  });
});

describe('serve() when gas rises between the 402 and the paid retry', () => {
  const payer = testAccount('serve-gas-rise');

  /** A paid request for `accepted`, its intent buying `buyAmount`, as the SDK's client sends it. */
  async function pay(
    base: string,
    accepted: PaymentRequirements,
    extensions: Record<string, unknown>,
    buyAmount: bigint,
    paymentId: string,
  ): Promise<globalThis.Response> {
    const { wire } = await signedPayment({ payer, buyAmount, paymentId });
    const header = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: { ...accepted, amount: buyAmount.toString() },
      payload: wire,
      extensions: appendPaymentIdentifierToExtensions(structuredClone(extensions), paymentId),
    });
    return fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
  }

  it('settles a payment offering headroom on the 402 gas part, the receiver getting exactly it', async () => {
    // Gas is quoted at most once per GAS_QUOTE_TTL_MS: the clock moves past it for the retry.
    const wall = Date.now;
    let skew = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => wall() + skew);
    const chain = fakeChain();
    const base = await boot(['agentpay-swap'], [], chain);

    const res = await fetch(`${base}/v1/echo`);
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers.get('payment-required') ?? '');
    const [accepted] = required.accepts;
    if (accepted === undefined) throw new Error('the 402 accepts nothing');
    // The 402 says what part of its amount is gas.
    const gasUsdc = BigInt(String(accepted.extra.gasUsdc));
    expect(gasUsdc).toBeGreaterThan(0n);
    expect(BigInt(accepted.amount)).toBe(1000n + gasUsdc);

    const usdcForWei = chain.state.usdcForWei;
    chain.state.usdcForWei = (wei) => usdcForWei(wei) + 1n;
    skew = GAS_QUOTE_TTL_MS;
    const extensions = required.extensions ?? {};

    // Exactly the 402's amount is below the new quote: challenged again, nothing relayed.
    const exact = await pay(
      base,
      accepted,
      extensions,
      BigInt(accepted.amount),
      'pay_gas_rise_0001',
    );
    expect(exact.status).toBe(402);
    await exact.body?.cancel();
    expect(chain.state.sent).toHaveLength(0);

    // What the SDK offers: the amount plus GAS_HEADROOM_BPS of the gas part, rounded up.
    const offered =
      BigInt(accepted.amount) + (gasUsdc * BigInt(GAS_HEADROOM_BPS) + 9_999n) / 10_000n;
    const paid = await pay(base, accepted, extensions, offered, 'pay_gas_rise_0002');
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual({ echo: true });
    expect(chain.state.sent).toHaveLength(1);
    const settle = decodePaymentResponseHeader(paid.headers.get('payment-response') ?? '');
    expect(settle).toMatchObject({ success: true, amount: offered.toString() });
    const receipt = fromWire(
      RelayReceiptSchema,
      await (await fetch(`${base}/agentpay/v1/pay/pay_gas_rise_0002`)).json(),
    );
    expect(receipt).toMatchObject({ status: 'settled', received: offered });
  });
});
