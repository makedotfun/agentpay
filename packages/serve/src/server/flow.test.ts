import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import { base58Encode } from '@agentpay/solana/keys';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import {
  type FacilitatorClient,
  type RouteConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from '@x402/core/server';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import {
  appendPaymentIdentifierToExtensions,
  declarePaymentIdentifierExtension,
  PAYMENT_IDENTIFIER,
  paymentIdentifierResourceServerExtension,
} from '@x402/extensions/payment-identifier';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import express, { type Request, type Response } from 'express';
import type { Address, Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BATCH_SETTLEMENT } from '../schemes/batch-settlement.ts';
import { type Ledger, openLedger } from '../store/ledger.ts';
import { NETWORK } from './facilitator.ts';
import { paymentFlow, settleRecord } from './flow.ts';

const PAYER: Address = '0x00000000000000000000000000000000000000aa';
const RECEIVER: Address = '0x00000000000000000000000000000000000000bb';
const TX: Hex = `0x${'ab'.repeat(32)}`;
const CHANNEL: Hex = `0x${'cc'.repeat(32)}`;

// A Solana route beside Base's: its settle answers a base58 signature and payer.
const SOLANA_ROUTE = 'GET /solana';
const SOLANA_PAYER = base58Encode(new Uint8Array(32).fill(0xaa));
const SOLANA_FEE_PAYER = base58Encode(new Uint8Array(32).fill(0xfe));
const SOLANA_PAY_TO = base58Encode(new Uint8Array(32).fill(0xbb));
const SOLANA_SIGNATURE = base58Encode(new Uint8Array(64).fill(0x5a));

const solanaSettled = (): SettleResponse => ({
  success: true,
  transaction: SOLANA_SIGNATURE,
  network: SOLANA_DEVNET,
  payer: SOLANA_PAYER,
  amount: '1000',
});

// exact settles upfront (inside x402's processHTTPRequest); under the authorization flow x402
// would settle after the handler, so the flow settles it ahead of the handler itself.
// batch-settlement takes the authorization flow; its server scheme here is exact's, renamed:
// the flow only reads the scheme's name and the payment it reserves.
const ROUTES = {
  upfront: 'GET /upfront',
  authorization: 'GET /authorization',
  batch: 'GET /batch',
} as const;
type FlowName = keyof typeof ROUTES;

function route(flow: FlowName): RouteConfig {
  return {
    description: `paid (${flow})`,
    accepts: {
      scheme: flow === 'batch' ? BATCH_SETTLEMENT : 'exact',
      network: NETWORK,
      payTo: RECEIVER,
      price: { asset: ADDR.USDC, amount: '1000', extra: { name: 'USD Coin', version: '2' } },
      maxTimeoutSeconds: 60,
      extra: { paymentFlow: flow === 'batch' ? 'authorization' : flow },
    },
    extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const settled = (): SettleResponse => ({
  success: true,
  transaction: TX,
  network: NETWORK,
  payer: PAYER,
  amount: '1000',
});

/** batch-settlement's settle of a voucher: the charge is the channel's, no tx. */
const voucherSettled = (): SettleResponse => ({
  success: true,
  transaction: '',
  network: NETWORK,
  payer: PAYER,
  amount: '',
});

const settledFor = (flow: FlowName): SettleResponse =>
  flow === 'batch' ? voucherSettled() : settled();

let dataDir: string;
let ledger: Ledger;
let server: Server;
let base: string;
let facilitator: {
  getSupported: ReturnType<typeof vi.fn<() => Promise<SupportedResponse>>>;
  verify: ReturnType<
    typeof vi.fn<(p: PaymentPayload, r: PaymentRequirements) => Promise<VerifyResponse>>
  >;
  settle: ReturnType<
    typeof vi.fn<(p: PaymentPayload, r: PaymentRequirements) => Promise<SettleResponse>>
  >;
};
let handler: ReturnType<typeof vi.fn<(req: Request, res: Response) => void>>;
let errors: unknown[];

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-flow-'));
  errors = [];
  ledger = openLedger({ dataDir });
  facilitator = {
    getSupported: vi.fn(async () => ({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: NETWORK },
        { x402Version: 2, scheme: BATCH_SETTLEMENT, network: NETWORK },
        {
          x402Version: 2,
          scheme: 'exact',
          network: SOLANA_DEVNET,
          extra: { feePayer: SOLANA_FEE_PAYER },
        },
      ],
      extensions: [],
      signers: {},
    })),
    verify: vi.fn(async () => ({ isValid: true, payer: PAYER })),
    settle: vi.fn(async () => settled()),
  };
  const resourceServer = new x402ResourceServer(facilitator as FacilitatorClient)
    .register(NETWORK, new ExactEvmScheme())
    .register(NETWORK, Object.assign(new ExactEvmScheme(), { scheme: BATCH_SETTLEMENT }))
    .register(SOLANA_DEVNET, new ExactSvmScheme())
    .registerExtension(paymentIdentifierResourceServerExtension);
  const http = new x402HTTPResourceServer(resourceServer, {
    [ROUTES.upfront]: route('upfront'),
    [ROUTES.authorization]: route('authorization'),
    [ROUTES.batch]: route('batch'),
    [SOLANA_ROUTE]: {
      description: 'paid on Solana',
      accepts: {
        scheme: 'exact',
        network: SOLANA_DEVNET,
        payTo: SOLANA_PAY_TO,
        price: { asset: USDC_MINT_DEVNET, amount: '1000' },
        maxTimeoutSeconds: 60,
        extra: { paymentFlow: 'upfront' },
      },
      extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) },
    },
  });
  await http.initialize();
  handler = vi.fn((_req: Request, res: Response) => {
    res.json({ served: true });
  });
  const app = express();
  app.use(
    paymentFlow({
      server: resourceServer,
      http,
      facilitator: facilitator as FacilitatorClient,
      ledger,
      onError: (error) => errors.push(error),
    }),
  );
  app.get('/upfront', (req, res) => handler(req, res));
  app.get('/authorization', (req, res) => handler(req, res));
  app.get('/batch', (req, res) => handler(req, res));
  app.get('/solana', (req, res) => handler(req, res));
  app.get('/free', (_req, res) => {
    res.json({ free: true });
  });
  server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  ledger.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const pathOf = (flow: FlowName): string => ROUTES[flow].slice(ROUTES[flow].indexOf(' ') + 1);

function headerOf(res: globalThis.Response, name: string): string {
  const value = res.headers.get(name);
  if (value === null) throw new Error(`no ${name} header`);
  return value;
}

/**
 * A payment for the route's 402, as a client builds it; `nonce` varies the signed payload. exact
 * signs an EIP-3009 authorization, batch-settlement a voucher on CHANNEL, both from `payer`.
 */
async function payment(
  flow: FlowName,
  id: string | undefined,
  nonce = 1,
  payer: Address = PAYER,
): Promise<string> {
  const unpaid = await fetch(base + pathOf(flow));
  expect(unpaid.status).toBe(402);
  const required = decodePaymentRequiredHeader(headerOf(unpaid, 'payment-required'));
  const [accepted] = required.accepts;
  if (accepted === undefined) throw new Error('the 402 accepts nothing');
  const extensions = structuredClone(required.extensions ?? {});
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload:
      flow === 'batch'
        ? {
            type: 'voucher',
            channelConfig: { payer, receiver: RECEIVER },
            voucher: {
              channelId: CHANNEL,
              maxClaimableAmount: String(1000 * nonce),
              signature: `0x${'22'.repeat(65)}`,
            },
          }
        : {
            signature: `0x${'11'.repeat(65)}`,
            authorization: {
              from: payer,
              to: RECEIVER,
              value: '1000',
              validAfter: '0',
              validBefore: '99999999999',
              nonce: `0x${nonce.toString(16).padStart(64, '0')}`,
            },
          },
    extensions: id === undefined ? {} : appendPaymentIdentifierToExtensions(extensions, id),
  };
  return encodePaymentSignatureHeader(payload);
}

const send = (flow: FlowName, header: string): Promise<globalThis.Response> =>
  fetch(base + pathOf(flow), { headers: { 'PAYMENT-SIGNATURE': header } });

/** Lets the server reach its next await (the settle call) before the test looks. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

describe('paymentFlow', () => {
  it('lets an unpaid path through and answers a paid one with a 402', async () => {
    expect(await (await fetch(`${base}/free`)).json()).toEqual({ free: true });
    const unpaid = await fetch(`${base}/upfront`);
    expect(unpaid.status).toBe(402);
    const required = decodePaymentRequiredHeader(headerOf(unpaid, 'payment-required'));
    expect(required.accepts).toMatchObject([
      { scheme: 'exact', amount: '1000', asset: ADDR.USDC, payTo: RECEIVER },
    ]);
    expect(required.extensions?.[PAYMENT_IDENTIFIER]).toBeDefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['upfront', 'authorization'] as const)(
    'never runs the handler before settle resolves (%s)',
    async (flow) => {
      const gate = deferred<SettleResponse>();
      facilitator.settle.mockImplementationOnce(() => gate.promise);
      const response = send(flow, await payment(flow, 'pay_settle_first_0001'));
      await until(() => facilitator.settle.mock.calls.length === 1);
      await new Promise((r) => setTimeout(r, 50));
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.getPayment('pay_settle_first_0001')?.status).toBe('reserved');
      gate.resolve(settled());
      const res = await response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ served: true });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(ledger.getPayment('pay_settle_first_0001')).toMatchObject({
        status: 'settled',
        scheme: 'exact',
        txHash: TX,
      });
    },
  );

  it.each(['upfront', 'authorization'] as const)(
    'answers a failed settle with a bodiless 402 and frees the id (%s)',
    async (flow) => {
      facilitator.settle.mockResolvedValueOnce({
        success: false,
        errorReason: 'insufficient_funds',
        transaction: '',
        network: NETWORK,
      });
      const res = await send(flow, await payment(flow, 'pay_settle_fails_001'));
      expect(res.status).toBe(402);
      expect(await res.text()).toBe('');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(decodePaymentResponseHeader(headerOf(res, 'payment-response'))).toMatchObject({
        success: false,
        errorReason: 'insufficient_funds',
      });
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.getPayment('pay_settle_fails_001')?.status).toBe('failed');

      // The id is free again: a retry settles.
      const retry = await send(flow, await payment(flow, 'pay_settle_fails_001', 2));
      expect(retry.status).toBe(200);
      expect(facilitator.settle).toHaveBeenCalledTimes(2);
    },
  );

  it('answers a settle that throws with a 402 and frees the id', async () => {
    facilitator.settle.mockRejectedValueOnce(new Error('rpc down'));
    const res = await send('authorization', await payment('authorization', 'pay_settle_throws_1'));
    expect(res.status).toBe(402);
    expect(await res.text()).toBe('');
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.getPayment('pay_settle_throws_1')?.status).toBe('failed');
  });

  it.each(['upfront', 'authorization'] as const)(
    'settles a repeated payment id once and serves it again (%s)',
    async (flow) => {
      const header = await payment(flow, 'pay_repeat_000000001');
      const first = await send(flow, header);
      const second = await send(flow, header);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledTimes(2);
      const receipt = (r: globalThis.Response) =>
        decodePaymentResponseHeader(headerOf(r, 'payment-response'));
      expect(receipt(second)).toMatchObject({ success: true, transaction: TX });
      expect(receipt(second).transaction).toBe(receipt(first).transaction);
    },
  );

  it('tells a concurrent duplicate to retry, then serves it from the first settle', async () => {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const header = await payment('authorization', 'pay_concurrent_00001');
    const first = send('authorization', header);
    await until(() => facilitator.settle.mock.calls.length === 1);
    const duplicate = await send('authorization', header);
    expect(duplicate.status).toBe(409);
    expect(duplicate.headers.get('retry-after')).toBe('2');
    expect(await duplicate.json()).toMatchObject({ code: 'DUPLICATE_PENDING' });
    gate.resolve(settled());
    expect((await first).status).toBe(200);
    expect((await send('authorization', header)).status).toBe(200);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('refuses a settled id carrying a different payment, or paying another route', async () => {
    expect((await send('upfront', await payment('upfront', 'pay_conflict_000001'))).status).toBe(
      200,
    );
    const other = await send('upfront', await payment('upfront', 'pay_conflict_000001', 2));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ code: 'PAYMENT_ID_CONFLICT' });
    const elsewhere = await send(
      'authorization',
      await payment('authorization', 'pay_conflict_000001'),
    );
    expect(elsewhere.status).toBe(409);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('marks paid responses no-store, served again or not', async () => {
    const header = await payment('upfront', 'pay_no_store_0000001');
    for (const res of [await send('upfront', header), await send('upfront', header)]) {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('payment-response')).toBeTruthy();
    }
  });

  it('requires a payment identifier before verifying or settling', async () => {
    const res = await send('authorization', await payment('authorization', undefined));
    expect(res.status).toBe(402);
    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('verifies an upfront payment before reserving its id', async () => {
    facilitator.verify.mockResolvedValueOnce({
      isValid: false,
      invalidReason: 'invalid_signature',
    });
    const res = await send('upfront', await payment('upfront', 'pay_bad_signature_01'));
    expect(res.status).toBe(402);
    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(ledger.getPayment('pay_bad_signature_01')).toBeUndefined();
  });

  it('marks a payment unserved when the handler throws, and serves it on retry', async () => {
    handler.mockImplementationOnce(() => {
      throw new Error('handler broke');
    });
    const header = await payment('upfront', 'pay_unserved_000001');
    const broken = await send('upfront', header);
    expect(broken.status).toBe(500);
    await until(() => ledger.getPayment('pay_unserved_000001')?.status === 'settled-unserved');
    const retry = await send('upfront', header);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ served: true });
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(ledger.getPayment('pay_unserved_000001')?.status).toBe('settled');
  });
});

// Reconcile resolves a reservation older than its receipt timeout from the payment stored with
// it, and cannot see a settle still running in the flow: these play its writes mid-settle.
describe('paymentFlow beside reconcile', () => {
  /** The attempt holding `paymentId`: reconcile resolves the row it listed, at that row's attempt. */
  function attemptOf(paymentId: string): number {
    const row = ledger.getPayment(paymentId);
    if (row === undefined) throw new Error(`no payment ${paymentId}`);
    return row.attempt;
  }

  /** What reconcile writes on settling the id: exact's tx; batch-settlement has none. */
  function reconcileSettles(flow: FlowName, paymentId: string, tx: Hex = TX): void {
    ledger.markSettled(paymentId, {
      attempt: attemptOf(paymentId),
      ...(flow === 'batch' ? {} : { txHash: tx }),
      receipt: {
        success: true,
        transaction: flow === 'batch' ? '' : tx,
        network: NETWORK,
        payer: PAYER,
        amount: '1000',
      },
    });
  }

  /** Sends `flow`'s payment under `paymentId` and returns once its settle is running. */
  async function settling(flow: FlowName, paymentId: string) {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const header = await payment(flow, paymentId);
    const response = send(flow, header);
    await until(() => facilitator.settle.mock.calls.length === 1);
    return { sent: decodePaymentSignatureHeader(header), gate, response };
  }

  it.each(['upfront', 'batch'] as const)(
    'reserves the id with the payment reconcile resolves it from (%s)',
    async (flow) => {
      const { sent, gate, response } = await settling(flow, 'pay_reserved_with_01');
      const row = ledger.getPayment('pay_reserved_with_01');
      gate.resolve(settledFor(flow));
      expect((await response).status).toBe(200);
      expect(row?.status).toBe('reserved');
      expect(row?.payment).toEqual({
        accepted: expect.objectContaining({
          scheme: flow === 'batch' ? BATCH_SETTLEMENT : 'exact',
          network: NETWORK,
          amount: '1000',
          asset: ADDR.USDC,
          payTo: RECEIVER,
        }),
        payload: sent.payload,
      });
      expect(ledger.getPayment('pay_reserved_with_01')?.payment).toEqual(row?.payment);
    },
  );

  it.each(['upfront', 'authorization', 'batch'] as const)(
    'serves a payment reconcile settled with the same tx while its settle ran (%s)',
    async (flow) => {
      const { gate, response } = await settling(flow, 'pay_reconcile_won_01');
      reconcileSettles(flow, 'pay_reconcile_won_01');
      const reconciled = ledger.getPayment('pay_reconcile_won_01');
      gate.resolve(settledFor(flow));
      const res = await response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ served: true });
      expect(decodePaymentResponseHeader(headerOf(res, 'payment-response'))).toMatchObject({
        success: true,
        transaction: flow === 'batch' ? '' : TX,
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(ledger.getPayment('pay_reconcile_won_01')).toEqual(reconciled);
      expect(reconciled).toMatchObject({ status: 'settled', txHash: flow === 'batch' ? null : TX });
    },
  );

  it.each([
    [
      'settled it with another tx',
      (id: string) => reconcileSettles('authorization', id, `0x${'cd'.repeat(32)}`),
    ],
    ['failed it', (id: string) => ledger.markFailed(id, { attempt: attemptOf(id) })],
  ] as const)(
    'answers a 500 and keeps the row when reconcile %s while the settle ran',
    async (_outcome, write) => {
      const { gate, response } = await settling('authorization', 'pay_reconcile_differs');
      write('pay_reconcile_differs');
      const reconciled = ledger.getPayment('pay_reconcile_differs');
      gate.resolve(settled());
      expect((await response).status).toBe(500);
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.getPayment('pay_reconcile_differs')).toEqual(reconciled);
    },
  );

  it('answers a failed settle with a 402 when reconcile already failed the id', async () => {
    const { gate, response } = await settling('authorization', 'pay_reconcile_failed1');
    ledger.markFailed('pay_reconcile_failed1', { attempt: attemptOf('pay_reconcile_failed1') });
    gate.resolve({
      success: false,
      errorReason: 'invalid_exact_evm_payload_authorization_valid_before',
      transaction: '',
      network: NETWORK,
    });
    const res = await response;
    expect(res.status).toBe(402);
    expect(await res.text()).toBe('');
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.getPayment('pay_reconcile_failed1')?.status).toBe('failed');
  });
});

// A settle that outlives its reservation: reconcile fails attempt 1, a retry reserves the id
// again (attempt 2), and only then does attempt 1's settle come back. Whatever it came to, the
// row is the retry's: attempt 1 neither settles, fails nor frees it. A settle that charged the
// payer is kept as an orphan settlement, served once to the same payment sent again.
describe('paymentFlow after its id was failed and reserved again', () => {
  const RETRY_INTENT: Hex = `0x${'ee'.repeat(32)}`;
  const OTHER_PAYER: Address = '0x00000000000000000000000000000000000000dd';

  /** Sends `flow`'s payment and, while its settle runs, fails attempt 1 and reserves attempt 2. */
  async function outlived(flow: FlowName, paymentId: string) {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const header = await payment(flow, paymentId);
    const response = send(flow, header);
    await until(() => facilitator.settle.mock.calls.length === 1);
    const first = ledger.getPayment(paymentId);
    expect(first).toMatchObject({ status: 'reserved', attempt: 1 });
    expect(ledger.markFailed(paymentId, { attempt: 1 })).toEqual({ kind: 'applied' });
    expect(ledger.reserve(paymentId, RETRY_INTENT, 'exact')).toEqual({
      kind: 'retry-after-failed',
      attempt: 2,
    });
    return {
      gate,
      header,
      response,
      charged: first?.intentHash,
      retry: ledger.getPayment(paymentId),
    };
  }

  /** outlived, with the stale settle succeeding: the payer is charged and answered 409. */
  async function orphaned(flow: FlowName, paymentId: string) {
    const outcome = await outlived(flow, paymentId);
    outcome.gate.resolve(settledFor(flow));
    expect((await outcome.response).status).toBe(409);
    return outcome;
  }

  it.each(['upfront', 'authorization', 'batch'] as const)(
    'answers a stale settle that succeeds with a 409 naming its tx, and keeps the charge as one orphan (%s)',
    async (flow) => {
      const { gate, response, charged, retry } = await outlived(flow, 'pay_outlived_settle1');
      gate.resolve(settledFor(flow));
      const res = await response;
      expect(res.status).toBe(409);
      const txHash = flow === 'batch' ? null : TX;
      const { detail, ...body } = (await res.json()) as { detail: string };
      expect(body).toEqual({ code: 'PAYMENT_ID_CONFLICT', txHash });
      expect(detail).toContain(flow === 'batch' ? 'by its voucher' : `under tx ${TX}`);
      expect(detail).toContain(`send this same payment again to ${ROUTES[flow]}`);
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.getPayment('pay_outlived_settle1')).toEqual(retry);
      expect(retry).toMatchObject({ status: 'reserved', attempt: 2, intentHash: RETRY_INTENT });

      expect(ledger.orphansOf('pay_outlived_settle1')).toEqual([
        {
          paymentId: 'pay_outlived_settle1',
          attempt: 1,
          txHash,
          scheme: flow === 'batch' ? BATCH_SETTLEMENT : 'exact',
          amount: '1000',
          routeKey: ROUTES[flow],
          payer: PAYER,
          intentHash: charged,
          receipt: expect.objectContaining({ success: true, transaction: txHash ?? '' }),
          createdAt: expect.any(Number),
          claimedAt: null,
        },
      ]);
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toMatch(
        /orphan settlement: payment pay_outlived_settle1 attempt 1 charged 0x0+aa 1000 for GET \/\w+.* after attempt 2 reserved the id again/,
      );
    },
  );

  it.each(['upfront', 'authorization', 'batch'] as const)(
    'serves the orphan once to the same payment sent again, then refuses it (%s)',
    async (flow) => {
      const { header, retry } = await orphaned(flow, 'pay_orphan_redeem01');

      const redeemed = await send(flow, header);
      expect(redeemed.status).toBe(200);
      expect(await redeemed.json()).toEqual({ served: true });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(decodePaymentResponseHeader(headerOf(redeemed, 'payment-response')).transaction).toBe(
        flow === 'batch' ? '' : TX,
      );
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
      expect(ledger.orphansOf('pay_orphan_redeem01')[0]?.claimedAt).toEqual(expect.any(Number));
      expect(ledger.getPayment('pay_orphan_redeem01')).toEqual(retry);

      const again = await send(flow, header);
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({
        code: 'PAYMENT_ID_CONFLICT',
        detail: expect.stringMatching(/was already redeemed/),
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(facilitator.settle).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses the orphan to another payer's payment under its id", async () => {
    const { header } = await orphaned('upfront', 'pay_orphan_payer001');
    const other = await send(
      'upfront',
      await payment('upfront', 'pay_orphan_payer001', 1, OTHER_PAYER),
    );
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({
      code: 'PAYMENT_ID_CONFLICT',
      detail: expect.stringMatching(/used for a different payment or route/),
    });
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.orphansOf('pay_orphan_payer001')[0]?.claimedAt).toBeNull();

    // The payer's own payment still redeems it.
    expect((await send('upfront', header)).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('owes the orphan again when its redemption is not served', async () => {
    const { header } = await orphaned('authorization', 'pay_orphan_unserved');
    handler.mockImplementationOnce((_req, res) => {
      res.status(500).json({ error: 'handler failed' });
    });
    expect((await send('authorization', header)).status).toBe(500);
    await until(() => ledger.orphansOf('pay_orphan_unserved')[0]?.claimedAt === null);

    expect((await send('authorization', header)).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(ledger.orphansOf('pay_orphan_unserved')[0]?.claimedAt).toEqual(expect.any(Number));
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it.each(['upfront', 'authorization'] as const)(
    'answers a stale settle that fails with a 402 and leaves the retry reservation (%s)',
    async (flow) => {
      const { gate, response, retry } = await outlived(flow, 'pay_outlived_failed1');
      gate.resolve({
        success: false,
        errorReason: 'invalid_exact_evm_payload_authorization_valid_before',
        transaction: '',
        network: NETWORK,
      });
      const res = await response;
      expect(res.status).toBe(402);
      expect(await res.text()).toBe('');
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.getPayment('pay_outlived_failed1')).toEqual(retry);
    },
  );

  it('answers a stale settle that throws with a 402 and leaves the retry reservation', async () => {
    let fail!: (error: Error) => void;
    facilitator.settle.mockImplementationOnce(
      () =>
        new Promise<SettleResponse>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const response = send('authorization', await payment('authorization', 'pay_outlived_throw01'));
    await until(() => facilitator.settle.mock.calls.length === 1);
    expect(ledger.markFailed('pay_outlived_throw01', { attempt: 1 })).toEqual({ kind: 'applied' });
    ledger.reserve('pay_outlived_throw01', RETRY_INTENT, 'exact');
    const retry = ledger.getPayment('pay_outlived_throw01');
    fail(new Error('facilitator down'));
    expect((await response).status).toBe(402);
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.getPayment('pay_outlived_throw01')).toEqual(retry);
    expect(retry).toMatchObject({ status: 'reserved', attempt: 2 });
  });
});

// serve records a Solana settle's transaction id (a base58 signature) and its payer (a base58
// address), on its payment row and on an orphan settlement, as it records Base's.
describe('paymentFlow on a Solana route', () => {
  /** A payment for the Solana route's 402: the payload is the facilitator's to read, faked here. */
  async function solanaPayment(id: string, nonce = 1): Promise<string> {
    const unpaid = await fetch(`${base}/solana`);
    expect(unpaid.status).toBe(402);
    const required = decodePaymentRequiredHeader(headerOf(unpaid, 'payment-required'));
    const [accepted] = required.accepts;
    if (accepted === undefined) throw new Error('the 402 accepts nothing');
    expect(accepted).toMatchObject({
      network: SOLANA_DEVNET,
      extra: { feePayer: SOLANA_FEE_PAYER },
    });
    const payload: PaymentPayload = {
      x402Version: 2,
      resource: required.resource,
      accepted,
      payload: { transaction: `signed-wire-${nonce}` },
      extensions: appendPaymentIdentifierToExtensions(
        structuredClone(required.extensions ?? {}),
        id,
      ),
    };
    return encodePaymentSignatureHeader(payload);
  }

  const sendSolana = (header: string): Promise<globalThis.Response> =>
    fetch(`${base}/solana`, { headers: { 'PAYMENT-SIGNATURE': header } });

  it("records the settle's base58 signature on the payment row", async () => {
    facilitator.settle.mockResolvedValueOnce(solanaSettled());
    const res = await sendSolana(await solanaPayment('pay_solana_row_00001'));
    expect(res.status).toBe(200);
    expect(decodePaymentResponseHeader(headerOf(res, 'payment-response'))).toMatchObject({
      success: true,
      transaction: SOLANA_SIGNATURE,
    });
    expect(ledger.getPayment('pay_solana_row_00001')).toMatchObject({
      status: 'settled',
      scheme: 'exact',
      txHash: SOLANA_SIGNATURE,
    });
  });

  it('keeps a stale Solana settle as an orphan naming its signature and its payer', async () => {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const header = await solanaPayment('pay_solana_orphan001');
    const response = sendSolana(header);
    await until(() => facilitator.settle.mock.calls.length === 1);
    const charged = ledger.getPayment('pay_solana_orphan001')?.intentHash;
    expect(ledger.markFailed('pay_solana_orphan001', { attempt: 1 })).toEqual({ kind: 'applied' });
    ledger.reserve('pay_solana_orphan001', `0x${'ee'.repeat(32)}`, 'exact');
    gate.resolve(solanaSettled());
    const res = await response;
    expect(res.status).toBe(409);
    const { detail, ...body } = (await res.json()) as { detail: string };
    expect(body).toEqual({ code: 'PAYMENT_ID_CONFLICT', txHash: SOLANA_SIGNATURE });
    expect(detail).toContain(`under tx ${SOLANA_SIGNATURE}`);
    expect(ledger.orphansOf('pay_solana_orphan001')).toEqual([
      {
        paymentId: 'pay_solana_orphan001',
        attempt: 1,
        txHash: SOLANA_SIGNATURE,
        scheme: 'exact',
        amount: '1000',
        routeKey: SOLANA_ROUTE,
        payer: SOLANA_PAYER,
        intentHash: charged,
        receipt: expect.objectContaining({ success: true, transaction: SOLANA_SIGNATURE }),
        createdAt: expect.any(Number),
        claimedAt: null,
      },
    ]);
    expect(String(errors[0])).toContain(`charged ${SOLANA_PAYER} 1000 for ${SOLANA_ROUTE}`);

    // The same payment sent again redeems it once, answered with its signature.
    const redeemed = await sendSolana(header);
    expect(redeemed.status).toBe(200);
    expect(decodePaymentResponseHeader(headerOf(redeemed, 'payment-response')).transaction).toBe(
      SOLANA_SIGNATURE,
    );
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it('serves a Solana payment reconcile settled with the same signature', async () => {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const response = sendSolana(await solanaPayment('pay_solana_reconcile1'));
    await until(() => facilitator.settle.mock.calls.length === 1);
    const attempt = ledger.getPayment('pay_solana_reconcile1')?.attempt ?? 0;
    ledger.markSettled('pay_solana_reconcile1', {
      attempt,
      txHash: SOLANA_SIGNATURE,
      receipt: solanaSettled(),
    });
    gate.resolve(solanaSettled());
    expect((await response).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('answers a 500 when reconcile settled it under a signature differing only in case', async () => {
    const gate = deferred<SettleResponse>();
    facilitator.settle.mockImplementationOnce(() => gate.promise);
    const response = sendSolana(await solanaPayment('pay_solana_reconcile2'));
    await until(() => facilitator.settle.mock.calls.length === 1);
    const attempt = ledger.getPayment('pay_solana_reconcile2')?.attempt ?? 0;
    const other = SOLANA_SIGNATURE.toLowerCase();
    expect(other).not.toBe(SOLANA_SIGNATURE);
    ledger.markSettled('pay_solana_reconcile2', { attempt, txHash: other, receipt: {} });
    gate.resolve(solanaSettled());
    expect((await response).status).toBe(500);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('settleRecord', () => {
  it('reads a Solana settle in base58 and a Base settle in 0x hex, each only on its own chain', () => {
    expect(settleRecord(SOLANA_DEVNET, solanaSettled())).toEqual({
      txHash: SOLANA_SIGNATURE,
      payer: SOLANA_PAYER,
    });
    expect(settleRecord(NETWORK, settled())).toEqual({ txHash: TX, payer: PAYER });
    // Each chain's shape on the other is not recorded.
    expect(settleRecord(NETWORK, solanaSettled())).toEqual({ txHash: undefined, payer: null });
    expect(settleRecord(SOLANA_DEVNET, settled())).toEqual({ txHash: undefined, payer: null });
    // A voucher's empty transaction, and no payer.
    expect(settleRecord(SOLANA_DEVNET, { transaction: '' })).toEqual({
      txHash: undefined,
      payer: null,
    });
  });
});
