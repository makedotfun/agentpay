import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDR,
  AgentpayError,
  AgentpayWellKnownSchema,
  batchSettlementDomain,
  CHANNEL_DEFAULTS,
  ErrorCode,
  fromWire,
  HealthDocSchema,
  RelayReceiptSchema,
  ZERO_ADDRESS,
} from '@agentpay/core';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { type ChannelConfig, voucherTypes } from '@x402/evm';
import { computeChannelId } from '@x402/evm/batch-settlement';
import { appendPaymentIdentifierToExtensions } from '@x402/extensions/payment-identifier';
import express from 'express';
import { type Address, type Hex, isAddressEqual, toHex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import {
  ChannelManager,
  NETWORK,
  REFUND_PATH,
  SERVE_VERSION,
  type ServeConfigInput,
  type Served,
  type ServeOptions,
  type ServeScheme,
  serve,
} from '../index.ts';
import { Relayer } from '../relayer/relayer.ts';
import {
  EXECUTOR,
  EXECUTOR_KEY,
  fakeChain,
  RECEIVER,
  signedPayment,
  testAccount,
} from '../relayer/test-chain.ts';
import { openLedger } from '../store/ledger.ts';

const payer = testAccount('serve-payer');
const stranger = testAccount('serve-stranger');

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
  vi.unstubAllEnvs();
});

/** The serve instance the running test booted. */
function current(): Served {
  if (served === undefined) throw new Error('nothing booted');
  return served;
}

function headerOf(res: globalThis.Response, name: string): string {
  const value = res.headers.get(name);
  if (value === null) throw new Error(`no ${name} header`);
  return value;
}

function configFor(
  schemes: ServeScheme[],
  extra: Partial<ServeConfigInput> = {},
): ServeConfigInput {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-serve-'));
  return {
    network: 'base',
    rpcUrl: 'http://127.0.0.1:1',
    receiver: RECEIVER,
    executorKey: EXECUTOR_KEY,
    routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes } },
    dataDir,
    reconcileIntervalMs: 0,
    ...extra,
  };
}

async function boot(
  schemes: ServeScheme[],
  chain = fakeChain(),
  extra: Partial<ServeConfigInput> = {},
  options: ServeOptions = {},
): Promise<string> {
  served = serve(configFor(schemes, extra), {
    client: chain.client,
    onError: () => {},
    ...options,
  });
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

async function requirementsOf(base: string): Promise<{
  accepts: PaymentRequirements[];
  extensions: Record<string, unknown>;
}> {
  const res = await fetch(`${base}/v1/echo`);
  expect(res.status).toBe(402);
  const required = decodePaymentRequiredHeader(headerOf(res, 'payment-required'));
  return { accepts: required.accepts, extensions: required.extensions ?? {} };
}

/** An agentpay-swap payment for the 402's amount, as the SDK's scheme client builds it. */
async function swapHeader(base: string, paymentId: string): Promise<string> {
  const { accepts, extensions } = await requirementsOf(base);
  const accepted = accepts.find((a) => a.scheme === 'agentpay-swap');
  if (accepted === undefined) throw new Error('the 402 offers no agentpay-swap');
  const { wire } = await signedPayment({
    payer,
    buyAmount: BigInt(accepted.amount),
    paymentId,
  });
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted,
    payload: wire,
    extensions: appendPaymentIdentifierToExtensions(structuredClone(extensions), paymentId),
  };
  return encodePaymentSignatureHeader(payload);
}

/** A refund request's wire body for a channel `payer` opened with this payee, as the SDK posts it. */
async function refundBody(
  receiverAuthorizer: Address,
  signer = payer,
): Promise<{ channelId: Hex; body: string }> {
  const config: ChannelConfig = {
    payer: payer.address,
    payerAuthorizer: ZERO_ADDRESS,
    receiver: RECEIVER,
    receiverAuthorizer,
    token: ADDR.USDC,
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
    salt: toHex(1, { size: 32 }),
  };
  const channelId = computeChannelId(config, NETWORK).toLowerCase() as Hex;
  const signature = await signer.signTypedData({
    domain: batchSettlementDomain(),
    types: voucherTypes,
    primaryType: 'Voucher',
    message: { channelId, maxClaimableAmount: 0n },
  });
  const body = JSON.stringify({
    type: 'refund',
    channelConfig: config,
    voucher: { channelId, maxClaimableAmount: '0', signature },
    refundNonce: '0',
  });
  return { channelId, body };
}

function postRefund(base: string, channelId: Hex, body: string): Promise<globalThis.Response> {
  return fetch(`${base}${REFUND_PATH.replace(':channelId', channelId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('serve', () => {
  it('publishes the discovery document and a six-key health document', async () => {
    const base = await boot(['exact', 'agentpay-swap']);
    const wellKnown = AgentpayWellKnownSchema.parse(
      await (await fetch(`${base}/.well-known/agentpay.json`)).json(),
    );
    expect(wellKnown).toEqual({
      v: 1,
      chainId: 8453,
      receiver: RECEIVER,
      executor: EXECUTOR,
      schemes: ['exact', 'agentpay-swap'],
      payEndpoint: '/agentpay/v1/pay',
      delegate: ADDR.CALIBUR,
      relayThirdParty: false,
    });
    const health = (await (await fetch(`${base}/agentpay/v1/health`)).json()) as object;
    expect(Object.keys(health).sort()).toEqual(
      ['block', 'chainId', 'executor', 'receiver', 'schemes', 'version'].sort(),
    );
    expect(HealthDocSchema.parse(health)).toMatchObject({ chainId: 8453, block: '1000' });
  });

  const RELEASE = '0123456789abcdef0123456789abcdef01234567';
  it.each([
    ['the release sha the deploy baked in', RELEASE, RELEASE],
    ['the package version without a release', undefined, SERVE_VERSION],
    ['the package version for an empty release', '', SERVE_VERSION],
  ])('reports as its health version %s', async (_, release, version) => {
    vi.stubEnv('AGENTPAY_RELEASE', release);
    const base = await boot(['exact']);
    const health = HealthDocSchema.parse(await (await fetch(`${base}/agentpay/v1/health`)).json());
    expect(health.version).toBe(version);
  });

  it('offers the three schemes in order, each with the extra its client needs', async () => {
    const base = await boot(['agentpay-swap', 'batch-settlement', 'exact']);
    const { accepts } = await requirementsOf(base);
    expect(accepts.map((a) => a.scheme)).toEqual(['exact', 'batch-settlement', 'agentpay-swap']);
    const [exact, batch, swap] = accepts as [
      PaymentRequirements,
      PaymentRequirements,
      PaymentRequirements,
    ];
    expect(exact).toMatchObject({
      amount: '1000',
      asset: ADDR.USDC,
      payTo: RECEIVER,
      maxTimeoutSeconds: 60,
      extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
    });
    expect(batch).toMatchObject({
      amount: '1000',
      payTo: RECEIVER,
      extra: {
        name: 'USD Coin',
        version: '2',
        receiverAuthorizer: EXECUTOR,
        withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
        minDeposit: '100000',
      },
    });
    expect(swap).toMatchObject({
      asset: ADDR.USDC,
      payTo: RECEIVER,
      extra: {
        delegate: ADDR.CALIBUR,
        executor: EXECUTOR,
        laneIndex: '0',
        sellTokens: [ADDR.WETH],
        maxValidToSeconds: 300,
        priceIncludesGas: true,
      },
    });
    // agentpay-swap asks the price plus the relay's gas.
    expect(BigInt(swap.amount)).toBeGreaterThan(1000n);
  });

  it('settles an agentpay-swap payment before serving it, and serves a repeat free', async () => {
    const chain = fakeChain();
    const base = await boot(['agentpay-swap'], chain);
    const header = await swapHeader(base, 'pay_serve_swap_00001');
    const res = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echo: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(chain.state.sent).toHaveLength(1);
    const settle = decodePaymentResponseHeader(headerOf(res, 'payment-response'));
    expect(settle).toMatchObject({ success: true, transaction: chain.state.sent[0]?.hash });

    // The relay receipt is where /pay keeps it.
    const receipt = fromWire(
      RelayReceiptSchema,
      await (await fetch(`${base}/agentpay/v1/pay/pay_serve_swap_00001`)).json(),
    );
    expect(receipt).toMatchObject({ status: 'settled', txHash: settle.transaction });

    const again = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(again.status).toBe(200);
    expect(chain.state.sent).toHaveLength(1);
  });

  it('refuses a swap payment for less than the 402 asked, without relaying', async () => {
    const chain = fakeChain();
    const base = await boot(['agentpay-swap'], chain);
    const { accepts, extensions } = await requirementsOf(base);
    const [accepted] = accepts;
    if (accepted === undefined) throw new Error('the 402 accepts nothing');
    const { wire } = await signedPayment({
      payer,
      buyAmount: BigInt(accepted.amount) - 1n,
      paymentId: 'pay_serve_short_0001',
    });
    const header = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted,
      payload: wire,
      extensions: appendPaymentIdentifierToExtensions(
        structuredClone(extensions),
        'pay_serve_short_0001',
      ),
    });
    const res = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(headerOf(res, 'payment-required'));
    expect(required.error).toContain(ErrorCode.AMOUNT_MISMATCH);
    expect(chain.state.sent).toHaveLength(0);
  });

  it('answers a reverted relay with a bodiless 402 and frees the id', async () => {
    const chain = fakeChain({ mine: () => ({ status: 'reverted', transfers: [] }) });
    const base = await boot(['agentpay-swap'], chain);
    const res = await fetch(`${base}/v1/echo`, {
      headers: { 'PAYMENT-SIGNATURE': await swapHeader(base, 'pay_serve_revert_001') },
    });
    expect(res.status).toBe(402);
    expect(await res.text()).toBe('');
    expect(decodePaymentResponseHeader(headerOf(res, 'payment-response'))).toMatchObject({
      success: false,
      errorReason: ErrorCode.SETTLEMENT_FAILED,
    });
    expect(current().ledger.getPayment('pay_serve_revert_001')?.status).toBe('failed');
  });

  it('keeps a relay that timed out reserved, and reconciles it once it mines', async () => {
    const chain = fakeChain({ mine: () => 'pending' });
    const base = await boot(['agentpay-swap'], chain, { receiptTimeoutMs: 50 });
    const header = await swapHeader(base, 'pay_serve_timeout_01');
    const res = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: ErrorCode.SETTLEMENT_FAILED });
    expect(current().ledger.getPayment('pay_serve_timeout_01')?.status).toBe('reserved');

    // Still unmined: a retry is told to wait, and reconcile leaves it be.
    const waiting = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(waiting.status).toBe(409);
    expect(await current().reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_serve_timeout_01'],
    });

    chain.minePending();
    expect(await current().reconcile()).toEqual({
      settled: ['pay_serve_timeout_01'],
      failed: [],
      pending: [],
    });
    const retry = await fetch(`${base}/v1/echo`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(retry.status).toBe(200);
    expect(chain.state.sent).toHaveLength(1);
  });

  it('returns its channel manager, ticking once ready; close() stops it with no timer left', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const errors: unknown[] = [];
    const chain = fakeChain();
    await boot(
      ['batch-settlement'],
      chain,
      { claimIntervalSecs: 1_200, settleIntervalSecs: 7_200 },
      { onError: (error) => errors.push(error) },
    );
    const { channels } = current();
    expect(channels).toBeInstanceOf(ChannelManager);
    expect(channels).toMatchObject({ claimIntervalSecs: 1_200, settleIntervalSecs: 7_200 });

    // The first tick reads receivers() off a chain with no batch-settlement contract; by
    // default its failure reaches onError.
    await vi.waitFor(() =>
      expect(errors.map(String)).toContainEqual(
        expect.stringMatching(/channels: settle-failed: receivers\(\)/),
      ),
    );
    // The tick timer (60s) is running, and the withdraw watcher subscribed and is polling.
    const tickAt = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
    expect(tickAt).toBeGreaterThanOrEqual(0);
    const tickTimer = setIntervalSpy.mock.results[tickAt]?.value;
    expect(chain.state.calls.some((c) => c.method === 'eth_newFilter')).toBe(true);
    const polls = (): number =>
      chain.state.calls.filter((c) => c.method === 'eth_blockNumber').length;
    const polled = polls();
    await vi.waitFor(() => expect(polls()).toBeGreaterThan(polled));

    // A tick by hand, as the e2e runs one: the claim waits for its interval, the settle retries.
    const report = await channels.tick();
    expect(report.claim).toBeUndefined();
    expect(report.settle).toMatchObject({ status: 'failed' });

    await current().close();
    served = undefined;
    expect(clearIntervalSpy).toHaveBeenCalledWith(tickTimer);
    const stopped = polls();
    await new Promise((r) => setTimeout(r, 50));
    expect(polls()).toBe(stopped);
  });

  it("mounts the refund route on serve's channel manager, signer and executor", async () => {
    const chain = fakeChain();
    const base = await boot(['batch-settlement'], chain);

    const garbled = await postRefund(base, `0x${'00'.repeat(32)}`, '{}');
    expect(garbled.status).toBe(400);
    expect(await garbled.json()).toMatchObject({ code: ErrorCode.INVALID_PAYMENT });

    // A channel whose receiverAuthorizer is not this payee's executor is not this payee's.
    const foreign = await refundBody(stranger.address);
    const notOurs = await postRefund(base, foreign.channelId, foreign.body);
    expect(notOurs.status).toBe(400);
    expect(((await notOurs.json()) as { detail: string }).detail).toContain(
      `is not this payee's (${RECEIVER}, ${EXECUTOR}, ${ADDR.USDC})`,
    );

    // Ours, but signed by someone else: the facilitator's signer asked the payer's code.
    const forged = await refundBody(EXECUTOR, stranger);
    const unsigned = await postRefund(base, forged.channelId, forged.body);
    expect(unsigned.status).toBe(400);
    expect(((await unsigned.json()) as { detail: string }).detail).toContain(
      `not signed by the payer ${payer.address}`,
    );
    expect(
      chain.state.calls.some(
        (c) =>
          c.method === 'eth_getCode' && isAddressEqual((c.params as [Address])[0], payer.address),
      ),
    ).toBe(true);
  });

  it('answers every refund 503 under refuse-refund, a fault booted only with AGENTPAY_E2E=1', async () => {
    vi.stubEnv('AGENTPAY_E2E', '0');
    expect(() =>
      serve(configFor(['batch-settlement'], { faults: ['refuse-refund'] }), {
        client: fakeChain().client,
      }),
    ).toThrow(/e2e-only/);
    // Refused before the ledger (or anything else) opened.
    expect(readdirSync(dataDir)).toEqual([]);
    rmSync(dataDir, { recursive: true, force: true });

    vi.stubEnv('AGENTPAY_E2E', '1');
    const base = await boot(['batch-settlement'], fakeChain(), { faults: ['refuse-refund'] });
    expect(current().relayer.faults.has('refuse-refund')).toBe(true);
    const { channelId, body } = await refundBody(EXECUTOR);
    const res = await postRefund(base, channelId, body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: ErrorCode.SETTLEMENT_FAILED,
      detail: 'this payee refuses refunds',
    });
  });

  it('refuses relay mode without a fee, and a fork without its L1-fee fixture', () => {
    const config = configFor(['exact', 'agentpay-swap']);
    const codeOf = (input: ServeConfigInput): string => {
      try {
        void serve(input, { client: fakeChain().client }).close();
      } catch (error) {
        if (error instanceof AgentpayError) return error.code;
        throw error;
      }
      return 'booted';
    };
    expect(() =>
      serve({ ...config, relayThirdParty: true }, { client: fakeChain().client }),
    ).toThrow(ZodError);
    expect(codeOf({ ...config, network: 'base-fork' })).toBe(ErrorCode.FORK_L1_PRICING);
  });
});

describe('Relayer.reconcile', () => {
  it('fails a reservation that never broadcast once its deadline has surely passed', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'agentpay-reconcile-'));
    const ledger = openLedger({ dataDir });
    let now = Date.now();
    const chain = fakeChain();
    const relayer = new Relayer({
      client: chain.client,
      executorKey: EXECUTOR_KEY,
      receiver: RECEIVER,
      ledger,
      receiptTimeoutMs: 1_000,
      maxValidToSeconds: 300,
      clock: () => now,
    });
    ledger.reserve('pay_never_broadcast1', `0x${'00'.repeat(32)}`, 'agentpay-swap');
    ledger.reserve('pay_exact_untouched1', `0x${'00'.repeat(32)}`, 'exact');

    now += 2_000;
    expect(await relayer.reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_never_broadcast1'],
    });
    now += 301_000;
    expect(await relayer.reconcile()).toEqual({
      settled: [],
      failed: ['pay_never_broadcast1'],
      pending: [],
    });
    expect(ledger.getPayment('pay_never_broadcast1')?.status).toBe('failed');
    expect(ledger.getPayment('pay_exact_untouched1')?.status).toBe('reserved');
    ledger.close();
  });
});
