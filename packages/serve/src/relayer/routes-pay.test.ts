import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentpayErrorSchema, ErrorCode, RelayReceiptSchema, toWire } from '@agentpay/core';
import express from 'express';
import { createClient, custom, keccak256, toHex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PAY_PATH, type PayRoutesOptions, payRoutes } from '../server/routes-pay.ts';
import { type Ledger, openLedger } from '../store/ledger.ts';
import { Relayer, type RelayerOptions } from './relayer.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER, signedPayment, testAccount } from './test-chain.ts';
import { MAX_VALID_TO_SECONDS } from './verify.ts';

// The /pay routes over real HTTP (express on an ephemeral port), against the fake chain.

const payer = testAccount('payer');
const FOREIGN_DELEGATE = '0x8a6700000000000000000000000000000000408a';

let dataDir: string;
let ledger: Ledger;
let server: Server | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-routes-pay-'));
  ledger = openLedger({ dataDir });
});

afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
  ledger.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function serve(
  client: RelayerOptions['client'],
  extra: Partial<RelayerOptions> = {},
  options: PayRoutesOptions = {},
): Promise<string> {
  const relayer = new Relayer({
    client,
    executorKey: EXECUTOR_KEY,
    receiver: RECEIVER,
    ledger,
    pollingIntervalMs: 5,
    receiptTimeoutMs: 2_000,
    ...extra,
  });
  const app = express();
  app.use(payRoutes(relayer, options));
  const listening = app.listen(0, '127.0.0.1');
  server = listening;
  await new Promise((resolve) => listening.once('listening', resolve));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

const post = (origin: string, body: unknown) =>
  fetch(`${origin}${PAY_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /agentpay/v1/pay', () => {
  it('answers 200 with the wire RelayReceipt once settled, and GET replays it', async () => {
    const chain = fakeChain();
    const origin = await serve(chain.client);
    const { payment, wire } = await signedPayment({ payer });

    const res = await post(origin, wire);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      paymentId: payment.paymentId,
      status: 'settled',
      txHash: chain.state.sent[0]?.hash,
      received: '1000000',
    });

    const got = await fetch(`${origin}${PAY_PATH}/${payment.paymentId}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(body);
    expect(body).toEqual(toWire(RelayReceiptSchema, RelayReceiptSchema.parse(body)));
  });

  it('answers GET for an unknown or unsettled id with 404', async () => {
    const origin = await serve(fakeChain().client);
    const res = await fetch(`${origin}${PAY_PATH}/pay_nobody_00000001`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers a crafted chainId-0 authorization with 400 CHAIN_ID_ZERO (N5) and broadcasts nothing', async () => {
    const chain = fakeChain();
    const origin = await serve(chain.client);
    const { wire } = await signedPayment({ payer });
    (wire.authorization as Record<string, unknown>).chainId = 0;
    const res = await post(origin, wire);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: ErrorCode.CHAIN_ID_ZERO });
    expect(chain.state.sent).toHaveLength(0);
  });

  it('answers an authorization to a non-allow-listed delegate with 400 DELEGATE_NOT_ALLOWED (N4)', async () => {
    const chain = fakeChain();
    const origin = await serve(chain.client);
    const { wire } = await signedPayment({ payer, delegate: FOREIGN_DELEGATE });
    const res = await post(origin, wire);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: ErrorCode.DELEGATE_NOT_ALLOWED });
    expect(chain.state.sent).toHaveLength(0);
  });

  it('answers a body that is not JSON, or not a SignedPayment, with 400 INVALID_PAYMENT', async () => {
    const origin = await serve(fakeChain().client);
    for (const body of ['{not json', { paymentId: 'pay_x' }]) {
      const res = await post(origin, body);
      expect(res.status).toBe(400);
      const json = AgentpayErrorSchema.parse(await res.json());
      expect(json.code).toBe(ErrorCode.INVALID_PAYMENT);
      expect(json.detail).not.toBe('');
    }
  });

  it('answers a validTo beyond the payee window with 400 DEADLINE_TOO_FAR and broadcasts nothing', async () => {
    const chain = fakeChain();
    const origin = await serve(chain.client);
    const now = Math.floor(Date.now() / 1000);
    const { wire } = await signedPayment({ payer, validTo: now + MAX_VALID_TO_SECONDS + 60 });
    const res = await post(origin, wire);
    expect(res.status).toBe(400);
    const json = AgentpayErrorSchema.parse(await res.json());
    expect(json.code).toBe(ErrorCode.DEADLINE_TOO_FAR);
    expect(chain.state.sent).toHaveLength(0);
  });

  it('answers a concurrent duplicate with 409 DUPLICATE_PENDING and Retry-After in seconds', async () => {
    // The first tx stays unmined until the duplicate has been answered.
    const chain = fakeChain({ mine: () => 'pending' });
    const origin = await serve(chain.client, { retryAfterSecs: 3 });
    const { wire } = await signedPayment({ payer });
    const first = post(origin, wire);
    for (let i = 0; i < 200 && chain.state.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const conflict = await post(origin, wire);
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('retry-after')).toBe('3');
    expect(await conflict.json()).toMatchObject({ code: ErrorCode.DUPLICATE_PENDING });

    chain.minePending();
    expect((await first).status).toBe(200);
    expect(chain.state.sent).toHaveLength(1);
  });

  it('answers a reverting simulation with 422 SIMULATION_REVERTED', async () => {
    const chain = fakeChain({ estimate: 'revert' });
    const origin = await serve(chain.client);
    const { wire } = await signedPayment({ payer });
    const res = await post(origin, wire);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: ErrorCode.SIMULATION_REVERTED });
  });

  it('answers an unexpected failure with a bare 500 and hands the error to onError', async () => {
    const seen: unknown[] = [];
    const down = createClient({
      transport: custom({
        async request() {
          throw new Error('rpc https://secret.example/key is down');
        },
      }),
    });
    const origin = await serve(down, {}, { onError: (e) => seen.push(e) });
    const { wire } = await signedPayment({ payer });
    const res = await post(origin, wire);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.detail).not.toContain('secret');
    expect(seen).toHaveLength(1);
  });
});

// An orphan settlement of /pay: the tx outlived its reservation (attempt 1 failed, a retry
// reserved the id again) and landed, charging the payer. Its receipt is on chain, so GET reads
// it for anyone; claiming it is a state change, so only the payer's own signed payment does.
describe('GET /agentpay/v1/pay/:paymentId for an orphan settlement', () => {
  async function orphaned(paymentId: string) {
    const chain = fakeChain({ mine: () => 'pending' });
    const origin = await serve(chain.client);
    const { wire } = await signedPayment({ payer, paymentId });
    const paying = post(origin, wire);
    for (let i = 0; i < 200 && chain.state.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(ledger.markFailed(paymentId, { attempt: 1 })).toEqual({ kind: 'applied' });
    expect(
      ledger.reserve(paymentId, keccak256(toHex('retry-intent')), 'agentpay-swap'),
    ).toMatchObject({ kind: 'retry-after-failed', attempt: 2 });
    chain.minePending();
    const refused = await paying;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: ErrorCode.PAYMENT_ID_CONFLICT });
    const claimedAt = () => ledger.orphansOf(paymentId)[0]?.claimedAt;
    return { chain, origin, wire, claimedAt, txHash: chain.state.sent[0]?.hash };
  }

  it('answers the receipt to every GET and never claims it', async () => {
    const { origin, claimedAt, txHash } = await orphaned('pay_swap_orphan_get_r1');
    for (let i = 0; i < 3; i++) {
      const got = await fetch(`${origin}${PAY_PATH}/pay_swap_orphan_get_r1`);
      expect(got.status).toBe(200);
      expect(await got.json()).toMatchObject({ status: 'settled', txHash, received: '1000000' });
    }
    expect(claimedAt()).toBeNull();
  });

  it("claims it on a POST of the payer's same signed payment, relaying nothing", async () => {
    const { chain, origin, wire, claimedAt, txHash } = await orphaned('pay_swap_orphan_post_r1');
    await fetch(`${origin}${PAY_PATH}/pay_swap_orphan_post_r1`);
    expect(claimedAt()).toBeNull();
    const again = await post(origin, wire);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: 'settled', txHash });
    expect(claimedAt()).toEqual(expect.any(Number));
    expect(chain.state.sent).toHaveLength(1);
  });

  it("refuses another payer's payment under the id with 409 PAYMENT_ID_CONFLICT, unclaimed", async () => {
    const { chain, origin, claimedAt } = await orphaned('pay_swap_orphan_who_r1');
    const other = await signedPayment({
      payer: testAccount('payer-other'),
      paymentId: 'pay_swap_orphan_who_r1',
    });
    const res = await post(origin, other.wire);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: ErrorCode.PAYMENT_ID_CONFLICT });
    expect(claimedAt()).toBeNull();
    expect(chain.state.sent).toHaveLength(1);
  });
});

describe('fault drop-response-after-broadcast (e2e only)', () => {
  it('hangs up after the broadcast; the retry gets the cached receipt and no second tx (N6a)', async () => {
    const chain = fakeChain();
    const origin = await serve(chain.client, {
      faults: new Set(['drop-response-after-broadcast']),
    });
    const { payment, wire } = await signedPayment({ payer });

    await expect(post(origin, wire)).rejects.toThrow();
    // The relayer keeps settling after the hang-up.
    for (let i = 0; i < 100 && ledger.getPayment(payment.paymentId)?.status !== 'settled'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const retry = await post(origin, wire);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ txHash: chain.state.sent[0]?.hash });
    expect(chain.state.sent).toHaveLength(1);
  });
});
