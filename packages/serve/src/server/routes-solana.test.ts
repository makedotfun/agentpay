import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentpayWellKnownSchema, fromWire, HealthDocSchema } from '@agentpay/core';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type FixtureKeys,
  fixtureKeys,
  freshAddress,
  freshBlockhash,
  tokenAccountOf,
  x402Payment,
} from '@agentpay/solana/fixtures';
import { base58Encode } from '@agentpay/solana/keys';
import {
  type Address,
  type Blockhash,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  partiallySignTransaction,
} from '@solana/kit';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { appendPaymentIdentifierToExtensions } from '@x402/extensions/payment-identifier';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { type ServeConfigInput, type Served, serve } from '../index.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER } from '../relayer/test-chain.ts';
import { SOLANA_PAY_PATH, SOLANA_QUOTE_PATH } from './routes-solana.ts';

// serve()'s Solana send relay over HTTP: off unless relay mode and a `solana` block are both set
// (both routes 404 and the discovery document silent on them), and on, a quote, a relayed send
// and its replay through express, over Base's fake chain and a fake Solana JSON-RPC endpoint.

const MINT = USDC_MINT_DEVNET as Address;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const BASE_FEE_TO = '0x00000000000000000000000000000000000000cc';

let dataDir: string | undefined;
let keyDir: string | undefined;
let served: Served | undefined;
let servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  await served?.close();
  served = undefined;
  for (const dir of [dataDir, keyDir])
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dataDir = undefined;
  keyDir = undefined;
});

/** A fresh solana-keygen file, mode 0600, and the fee payer it holds. */
function feePayerKeyFile(): { path: string; address: Address } {
  keyDir ??= mkdtempSync(join(tmpdir(), 'agentpay-routes-solana-key-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d ?? '', 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const path = join(keyDir, 'fee-payer.json');
  writeFileSync(path, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, address: base58Encode(pub) as Address };
}

interface FakeRpc {
  url: string;
  blockhash: string;
  accounts: Map<string, unknown>;
  landed: Set<string>;
  methods: string[];
  sent: string[];
  /** getSignatureStatuses answers an error: a landing is never seen. */
  statusesDown: boolean;
  /** sendTransaction takes and lands the wire, then drops the connection unanswered. */
  dropSendAnswer: boolean;
}

function signatureOf(wire: string): string {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const first = Object.values(tx.signatures)[0];
  if (!first) throw new Error('an unsigned wire was sent');
  return base58Encode(first);
}

function tokenAccount(owner: Address): unknown {
  return {
    lamports: 1_488_440,
    owner: TOKEN_PROGRAM,
    executable: false,
    rentEpoch: 0,
    space: 165,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner,
          mint: MINT,
          isNative: false,
          state: 'initialized',
          tokenAmount: { amount: '0', decimals: 6, uiAmount: 0, uiAmountString: '0' },
        },
      },
    },
  };
}

/** A Solana JSON-RPC endpoint: accounts, a clean simulation, a send that lands and its balances. */
async function fakeRpc(): Promise<FakeRpc> {
  const fake: FakeRpc = {
    url: '',
    blockhash: freshBlockhash(),
    accounts: new Map(),
    landed: new Set(),
    methods: [],
    sent: [],
    statusesDown: false,
    dropSendAnswer: false,
  };
  const context = { slot: 100 };
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'getLatestBlockhash':
        return { context, value: { blockhash: fake.blockhash, lastValidBlockHeight: 1_150 } };
      case 'getMultipleAccounts':
        return {
          context,
          value: (params[0] as string[]).map((a) => fake.accounts.get(a) ?? null),
        };
      case 'simulateTransaction': {
        // The stock scheme simulates watching no account; the extended one names its own.
        const keys =
          (params[1] as { accounts?: { addresses: string[] } }).accounts?.addresses ?? [];
        const states = keys.map(
          (k) =>
            fake.accounts.get(k) ?? {
              lamports: 1_000_000_000,
              owner: SYSTEM_PROGRAM,
              data: ['', 'base64'],
              executable: false,
              rentEpoch: 0,
              space: 0,
            },
        );
        const lamports = states.map((s) => (s as { lamports: number }).lamports);
        return {
          context,
          value: {
            err: null,
            logs: [],
            accounts: states,
            preBalances: lamports,
            postBalances: lamports,
            unitsConsumed: 6_000,
            returnData: null,
          },
        };
      }
      case 'getTokenAccountBalance':
        return { context, value: { amount: '0', decimals: 6, uiAmount: 0, uiAmountString: '0' } };
      case 'sendTransaction': {
        const wire = params[0] as string;
        fake.sent.push(wire);
        fake.landed.add(signatureOf(wire));
        return signatureOf(wire);
      }
      case 'getSignatureStatuses':
        if (fake.statusesDown) return undefined;
        return {
          context,
          value: (params[0] as string[]).map((s) =>
            fake.landed.has(s)
              ? { slot: 101, confirmations: null, err: null, confirmationStatus: 'confirmed' }
              : null,
          ),
        };
      case 'getTransaction': {
        const wire = fake.sent.find((w) => signatureOf(w) === params[0]);
        if (wire === undefined) return null;
        const decoded = decodeWire(wire, 'base64');
        const keys = decoded.accounts.map((a) => a.address);
        const rows = decoded.instructions.flatMap((ix) =>
          ix.kind === 'token-transfer-checked'
            ? [
                {
                  accountIndex: keys.indexOf(ix.destination),
                  mint: ix.mint,
                  uiTokenAmount: { amount: ix.amount.toString(), decimals: 6 },
                },
              ]
            : [],
        );
        return {
          slot: 101,
          blockTime: null,
          meta: { err: null, preTokenBalances: [], postTokenBalances: rows },
          transaction: { message: { accountKeys: keys }, signatures: [params[0]] },
        };
      }
      case 'getBlockHeight':
        return 1_000;
      default:
        return undefined;
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const request = JSON.parse(body) as { id: unknown; method: string; params?: unknown[] };
      fake.methods.push(request.method);
      const result = answer(request.method, request.params ?? []);
      if (request.method === 'sendTransaction' && fake.dropSendAnswer) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          result === undefined
            ? { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'not faked' } }
            : { jsonrpc: '2.0', id: request.id, result },
        ),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

interface Booted {
  base: string;
  rpc: FakeRpc;
  /** The fixture keys, their sponsor the fee payer of the key file. */
  keys: FixtureKeys;
  feePayer: Address;
  feeTo: Address;
  /** Runs of the paid route's handler. */
  hits: () => number;
}

/** serve() behind express with a `solana` block; relay mode as asked. */
async function boot(
  options: { relay: boolean; solana?: boolean; receiptTimeoutMs?: number } = { relay: true },
): Promise<Booted> {
  const rpc = await fakeRpc();
  const key = feePayerKeyFile();
  const keys = {
    ...(await fixtureKeys({ chain: SOLANA_DEVNET, mint: MINT })),
    sponsor: key.address,
  };
  const feeTo = freshAddress();
  for (const owner of [feeTo, keys.payee]) {
    rpc.accounts.set(await tokenAccountOf(owner, MINT), tokenAccount(owner));
  }
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-routes-solana-'));
  const config: ServeConfigInput = {
    network: 'base',
    rpcUrl: 'http://127.0.0.1:1',
    receiver: RECEIVER,
    executorKey: EXECUTOR_KEY,
    routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes: ['exact'] } },
    dataDir,
    reconcileIntervalMs: 0,
    ...(options.receiptTimeoutMs === undefined
      ? {}
      : { receiptTimeoutMs: options.receiptTimeoutMs }),
    ...(options.relay
      ? { relayThirdParty: true, fee: { bps: 25, minAmount: 1000, to: BASE_FEE_TO } }
      : {}),
    ...(options.solana === false
      ? {}
      : {
          solana: {
            network: SOLANA_DEVNET,
            rpcUrl: rpc.url,
            payTo: freshAddress(),
            feePayerKeyFile: key.path,
            ...(options.relay ? { relayFeeTo: feeTo } : {}),
          },
        }),
  };
  served = serve(config, { client: fakeChain().client, onError: () => {} });
  await served.ready;
  let hits = 0;
  const app = express();
  app.use(served.router);
  app.get('/v1/echo', (_req, res) => {
    hits += 1;
    res.json({ echo: true });
  });
  const listening = app.listen(0);
  servers.push(listening);
  await new Promise<void>((r) => listening.once('listening', () => r()));
  return {
    base: `http://127.0.0.1:${(listening.address() as AddressInfo).port}`,
    rpc,
    keys,
    feePayer: key.address,
    feeTo,
    hits: () => hits,
  };
}

/** The payer's signed send for a quote: amount to the recipient, the fee, the memo its id. */
async function signedSend(
  b: Booted,
  quote: { amount: string; fee: string; blockhash: string },
  paymentId: string,
  fee = BigInt(quote.fee),
): Promise<string> {
  const payment = await x402Payment(b.keys, {
    amount: BigInt(quote.amount) + fee,
    splits: [{ payTo: b.feeTo, amount: fee }],
    memo: paymentId,
    blockhash: quote.blockhash as Blockhash,
  });
  const wallet = b.keys.signers.get(b.keys.wallet);
  if (wallet === undefined) throw new Error('no wallet signer');
  const signed = await partiallySignTransaction(
    [wallet.keyPair],
    getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
  );
  return getBase64EncodedWireTransaction(signed);
}

function post(base: string, body: unknown): Promise<globalThis.Response> {
  return fetch(`${base}${SOLANA_PAY_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function wellKnownOf(base: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/.well-known/agentpay.json`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe('the Solana send relay is off by default', () => {
  it('without relay mode: both routes are 404 and the document names no relay', async () => {
    const b = await boot({ relay: false });
    const quote = await fetch(`${b.base}${SOLANA_QUOTE_PATH}?to=${b.keys.payee}&amount=1000`);
    expect(quote.status).toBe(404);
    expect(
      (await post(b.base, { transaction: 'AQID', paymentId: 'send_off_000000001' })).status,
    ).toBe(404);
    expect(served?.solanaRelay).toBeUndefined();

    const wellKnown = await wellKnownOf(b.base);
    expect(fromWire(AgentpayWellKnownSchema, wellKnown).relayThirdParty).toBe(false);
    // Solana's exact is listed; nothing of a relay or its routes.
    expect(wellKnown.solana).toEqual({
      network: SOLANA_DEVNET,
      schemes: ['exact'],
      asset: MINT,
      payTo: expect.any(String),
      feePayer: b.feePayer,
    });
    expect(JSON.stringify(wellKnown)).not.toContain('/agentpay/v1/solana/');
    const health = HealthDocSchema.parse(
      await (await fetch(`${b.base}/agentpay/v1/health`)).json(),
    );
    expect(health.schemes).toEqual(['exact', `exact@${SOLANA_DEVNET}`]);
    // Nothing was read from the Solana RPC for either route.
    expect(b.rpc.methods).not.toContain('getMultipleAccounts');
  });

  it('in relay mode without a solana block: both routes are 404', async () => {
    const b = await boot({ relay: true, solana: false });
    const quote = await fetch(`${b.base}${SOLANA_QUOTE_PATH}?to=${b.keys.payee}&amount=1000`);
    expect(quote.status).toBe(404);
    expect(
      (await post(b.base, { transaction: 'AQID', paymentId: 'send_off_000000002' })).status,
    ).toBe(404);
    const wellKnown = await wellKnownOf(b.base);
    expect(wellKnown.relayThirdParty).toBe(true);
    expect(wellKnown.solana).toBeUndefined();
  });
});

describe('the Solana send relay in relay mode', () => {
  it('advertises its routes and fee, quotes, lands a send and answers its replay once', async () => {
    const b = await boot();
    const wellKnown = await wellKnownOf(b.base);
    expect(wellKnown.solana).toMatchObject({
      network: SOLANA_DEVNET,
      feePayer: b.feePayer,
      relay: {
        quoteEndpoint: SOLANA_QUOTE_PATH,
        payEndpoint: SOLANA_PAY_PATH,
        feeTo: b.feeTo,
        fee: { bps: 25, minAmount: '1000' },
        maxComputeUnits: 120_000,
        maxPriorityFeeMicroLamports: 10_000,
      },
    });

    const quoted = await fetch(`${b.base}${SOLANA_QUOTE_PATH}?to=${b.keys.payee}&amount=2000000`);
    expect(quoted.status).toBe(200);
    expect(quoted.headers.get('cache-control')).toBe('no-store');
    const quote = (await quoted.json()) as Record<string, string | boolean>;
    expect(quote).toEqual({
      network: SOLANA_DEVNET,
      asset: MINT,
      to: b.keys.payee,
      toTokenAccount: await tokenAccountOf(b.keys.payee, MINT),
      amount: '2000000',
      fee: '5000',
      rent: '0',
      createAccount: false,
      feeTo: b.feeTo,
      feeToTokenAccount: await tokenAccountOf(b.feeTo, MINT),
      feePayer: b.feePayer,
      blockhash: b.rpc.blockhash,
      lastValidBlockHeight: '1150',
      maxComputeUnits: 120_000,
      maxPriorityFeeMicroLamports: 10_000,
      payEndpoint: SOLANA_PAY_PATH,
    });

    const paymentId = 'send_http_000000001';
    const transaction = await signedSend(
      b,
      quote as { amount: string; fee: string; blockhash: string },
      paymentId,
    );
    const paid = await post(b.base, { transaction, paymentId });
    expect(paid.status).toBe(200);
    const receipt = (await paid.json()) as Record<string, string>;
    expect(b.rpc.sent).toHaveLength(1);
    expect(receipt).toMatchObject({
      paymentId,
      status: 'settled',
      signature: signatureOf(b.rpc.sent[0] as string),
      payer: b.keys.wallet,
      to: b.keys.payee,
      amount: '2000000',
      fee: '5000',
      feeTo: b.feeTo,
    });

    const replay = await post(b.base, { transaction, paymentId });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    expect(b.rpc.sent).toHaveLength(1);
  });

  it('answers a fee below the schedule 400 FEE_MISMATCH and a malformed body 400', async () => {
    const b = await boot();
    const quote = (await (
      await fetch(`${b.base}${SOLANA_QUOTE_PATH}?to=${b.keys.payee}&amount=2000000`)
    ).json()) as { amount: string; fee: string; blockhash: string };
    const paymentId = 'send_http_000000002';
    const transaction = await signedSend(b, quote, paymentId, BigInt(quote.fee) - 1n);
    const short = await post(b.base, { transaction, paymentId });
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ code: 'FEE_MISMATCH' });

    const malformed = await post(b.base, { transaction });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: 'INVALID_PAYMENT' });
    const missing = await fetch(`${b.base}${SOLANA_QUOTE_PATH}?to=${b.keys.payee}`);
    expect(missing.status).toBe(400);
    expect(b.rpc.sent).toEqual([]);
  });
});

/** The paid route's Solana entry, and the payer's payment of it as `@x402/svm`'s client signs it. */
async function paidRoutePayment(b: Booted, paymentId: string): Promise<string> {
  const res = await fetch(`${b.base}/v1/echo`);
  expect(res.status).toBe(402);
  const required = decodePaymentRequiredHeader(res.headers.get('payment-required') ?? '');
  const accepted = required.accepts.find((a) => a.network === SOLANA_DEVNET) as
    | PaymentRequirements
    | undefined;
  if (accepted === undefined) throw new Error('the 402 offers no Solana entry');
  const payment = await x402Payment(
    { ...b.keys, payee: accepted.payTo as Address },
    { amount: BigInt(accepted.amount), blockhash: accepted.extra.recentBlockhash as Blockhash },
  );
  const wallet = b.keys.signers.get(b.keys.wallet);
  if (wallet === undefined) throw new Error('no wallet signer');
  const signed = await partiallySignTransaction(
    [wallet.keyPair],
    getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
  );
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted,
    payload: { transaction: getBase64EncodedWireTransaction(signed) },
    extensions: appendPaymentIdentifierToExtensions(
      structuredClone(required.extensions ?? {}),
      paymentId,
    ),
  };
  return encodePaymentSignatureHeader(payload);
}

describe('a Solana payment on a paid route whose landing was not seen', () => {
  it('stays reserved while it may land, then is settled by reconcile and served once', async () => {
    const b = await boot({ relay: true, receiptTimeoutMs: 1 });
    const paymentId = 'pay_pending_00000001';
    const header = await paidRoutePayment(b, paymentId);
    // The send goes out; its confirmation is never seen.
    b.rpc.statusesDown = true;
    const first = await fetch(`${b.base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ code: 'SETTLEMENT_FAILED' });
    expect(b.rpc.sent).toHaveLength(1);
    expect(b.hits()).toBe(0);
    // Not failed: it may still land, and a failed id would be charged again on a retry.
    expect(served?.ledger.getPayment(paymentId)?.status).toBe('reserved');

    const again = await fetch(`${b.base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'DUPLICATE_PENDING' });
    expect(b.rpc.sent).toHaveLength(1);

    // It landed: reconcile finds the fee payer's own signature on chain.
    b.rpc.statusesDown = false;
    await new Promise((r) => setTimeout(r, 5));
    expect(await served?.reconcile()).toMatchObject({ settled: [paymentId] });
    const [wire] = b.rpc.sent as [string];

    const served1 = await fetch(`${b.base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(served1.status).toBe(200);
    expect(await served1.json()).toEqual({ echo: true });
    expect(
      decodePaymentResponseHeader(served1.headers.get('payment-response') ?? ''),
    ).toMatchObject({ success: true, transaction: signatureOf(wire) });
    // Counted once: one send, one settled row, one service.
    expect(b.rpc.sent).toHaveLength(1);
    expect(b.hits()).toBe(1);
    expect(served?.ledger.getPayment(paymentId)).toMatchObject({ status: 'settled', attempt: 1 });
  });
});

describe('a Solana payment on a paid route whose send call threw', () => {
  it('stays reserved after the node took it, then is settled by reconcile and served once', async () => {
    const b = await boot({ relay: true, receiptTimeoutMs: 1 });
    const paymentId = 'pay_dropped_00000001';
    const header = await paidRoutePayment(b, paymentId);
    // The node takes the transaction and the answer is lost; its landing is not seen yet.
    b.rpc.dropSendAnswer = true;
    b.rpc.statusesDown = true;
    const first = await fetch(`${b.base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ code: 'SETTLEMENT_FAILED' });
    expect(b.rpc.sent).toHaveLength(1);
    expect(b.hits()).toBe(0);
    expect(served?.ledger.getPayment(paymentId)?.status).toBe('reserved');

    // It landed: reconcile finds it under the fee payer's own signature.
    b.rpc.dropSendAnswer = false;
    b.rpc.statusesDown = false;
    await new Promise((r) => setTimeout(r, 5));
    expect(await served?.reconcile()).toMatchObject({ settled: [paymentId] });

    const again = await fetch(`${b.base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(again.status).toBe(200);
    expect(decodePaymentResponseHeader(again.headers.get('payment-response') ?? '')).toMatchObject({
      success: true,
      transaction: signatureOf(b.rpc.sent[0] as string),
    });
    expect(b.rpc.sent).toHaveLength(1);
    expect(b.hits()).toBe(1);
    expect(served?.ledger.getPayment(paymentId)).toMatchObject({ status: 'settled', attempt: 1 });
  });
});

describe('Solana relay mode at boot', () => {
  it('refuses a zero fee.minAmount, naming the worst case a send costs the relayer', async () => {
    const rpc = await fakeRpc();
    dataDir = mkdtempSync(join(tmpdir(), 'agentpay-routes-solana-'));
    const config: ServeConfigInput = {
      network: 'base',
      rpcUrl: 'http://127.0.0.1:1',
      receiver: RECEIVER,
      executorKey: EXECUTOR_KEY,
      routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes: ['exact'] } },
      dataDir,
      reconcileIntervalMs: 0,
      relayThirdParty: true,
      fee: { bps: 25, to: BASE_FEE_TO },
      solana: {
        network: SOLANA_DEVNET,
        rpcUrl: rpc.url,
        payTo: freshAddress(),
        feePayerKeyFile: feePayerKeyFile().path,
      },
    };
    expect(() => serve(config, { client: fakeChain().client, onError: () => {} })).toThrow(
      /fee\.minAmount is 0: .*11200 lamports/,
    );
    expect(rpc.methods).toEqual([]);
  });
});
