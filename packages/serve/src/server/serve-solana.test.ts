import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import { fixtureKeys, freshBlockhash, x402Payment } from '@agentpay/solana/fixtures';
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
import { NETWORK, type ServeConfigInput, type Served, type ServeScheme, serve } from '../index.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER } from '../relayer/test-chain.ts';

// serve() with a `solana` block, over Base's fake chain and a fake Solana JSON-RPC endpoint: the
// facilitator reads, simulates, sends and confirms through it, and the 402's blockhash is its.

let dataDir: string;
let keyDir: string | undefined;
let served: Served | undefined;
let servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  await served?.close();
  served = undefined;
  rmSync(dataDir, { recursive: true, force: true });
  if (keyDir !== undefined) rmSync(keyDir, { recursive: true, force: true });
  keyDir = undefined;
});

/** A fresh solana-keygen file, mode 0600, and the fee payer it holds. */
function feePayerKeyFile(): { path: string; address: Address } {
  keyDir ??= mkdtempSync(join(tmpdir(), 'agentpay-serve-solana-key-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d ?? '', 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const path = join(keyDir, 'fee-payer.json');
  writeFileSync(path, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, address: base58Encode(pub) as Address };
}

interface FakeSolana {
  url: string;
  blockhash: string;
  /** Every method called, in order. */
  methods: string[];
  /** Each wire sendTransaction was given. */
  sent: string[];
}

/** The fee payer's signature (slot 0) of a base64 wire, base58: what sendTransaction answers. */
function signatureOf(wire: string): string {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const first = Object.values(tx.signatures)[0];
  if (!first) throw new Error('an unsigned wire was sent');
  return base58Encode(first);
}

/** A Solana JSON-RPC endpoint: a blockhash, a clean simulation, a send, a confirmed status. */
async function fakeSolana(): Promise<FakeSolana> {
  const fake: FakeSolana = { url: '', blockhash: freshBlockhash(), methods: [], sent: [] };
  const context = { slot: 100 };
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'getLatestBlockhash':
        return { context, value: { blockhash: fake.blockhash, lastValidBlockHeight: 150 } };
      case 'simulateTransaction':
        return {
          context,
          value: { err: null, logs: [], accounts: null, unitsConsumed: 6_000, returnData: null },
        };
      case 'sendTransaction': {
        const wire = params[0] as string;
        fake.sent.push(wire);
        return signatureOf(wire);
      }
      case 'getSignatureStatuses':
        return {
          context,
          value: (params[0] as string[]).map(() => ({
            slot: 101,
            confirmations: null,
            err: null,
            confirmationStatus: 'confirmed',
            status: { Ok: null },
          })),
        };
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

function configFor(schemes: ServeScheme[], solana?: ServeConfigInput['solana']): ServeConfigInput {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-serve-solana-'));
  return {
    network: 'base',
    rpcUrl: 'http://127.0.0.1:1',
    receiver: RECEIVER,
    executorKey: EXECUTOR_KEY,
    routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes } },
    dataDir,
    reconcileIntervalMs: 0,
    ...(solana === undefined ? {} : { solana }),
  };
}

/** Boots serve behind express; `hits` counts the paid handler's runs. */
async function boot(config: ServeConfigInput): Promise<{ base: string; hits: () => number }> {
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
    hits: () => hits,
  };
}

async function requirementsOf(base: string): Promise<{
  accepts: PaymentRequirements[];
  extensions: Record<string, unknown>;
}> {
  const res = await fetch(`${base}/v1/echo`);
  expect(res.status).toBe(402);
  const header = res.headers.get('payment-required');
  if (header === null) throw new Error('no payment-required header');
  const required = decodePaymentRequiredHeader(header);
  return { accepts: required.accepts, extensions: required.extensions ?? {} };
}

/**
 * The payer's side of the Solana entry, as `@x402/svm`'s client builds it: compute budget, its
 * TransferChecked of the amount to payTo's token account, a memo; the fee payer the 402's, the
 * blockhash the 402's, and only the payer's own slot signed.
 */
async function solanaPayment(
  accepted: PaymentRequirements,
  extensions: Record<string, unknown>,
  paymentId: string,
): Promise<string> {
  const keys = await fixtureKeys({ chain: SOLANA_DEVNET, mint: USDC_MINT_DEVNET as Address });
  const payment = await x402Payment(
    { ...keys, sponsor: accepted.extra.feePayer as Address, payee: accepted.payTo as Address },
    { amount: BigInt(accepted.amount), blockhash: accepted.extra.recentBlockhash as Blockhash },
  );
  const wallet = keys.signers.get(keys.wallet);
  if (wallet === undefined) throw new Error('no wallet signer');
  const signed = await partiallySignTransaction(
    [wallet.keyPair],
    getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
  );
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted,
    payload: { transaction: getBase64EncodedWireTransaction(signed) },
    extensions: appendPaymentIdentifierToExtensions(structuredClone(extensions), paymentId),
  };
  return encodePaymentSignatureHeader(payload);
}

describe('serve with a solana block', () => {
  it("lists Base's entries first, then exact on Solana for the same price", async () => {
    const rpc = await fakeSolana();
    const key = feePayerKeyFile();
    const payTo = (await fixtureKeys()).payee;
    const { base } = await boot(
      configFor(['exact', 'batch-settlement'], {
        network: SOLANA_DEVNET,
        rpcUrl: rpc.url,
        payTo,
        feePayerKeyFile: key.path,
      }),
    );
    const { accepts } = await requirementsOf(base);
    expect(accepts.map((a) => [a.scheme, a.network])).toEqual([
      ['exact', NETWORK],
      ['batch-settlement', NETWORK],
      ['exact', SOLANA_DEVNET],
    ]);
    expect(accepts[0]).toMatchObject({ amount: '1000', asset: ADDR.USDC, payTo: RECEIVER });
    expect(accepts[2]).toEqual({
      scheme: 'exact',
      network: SOLANA_DEVNET,
      amount: '1000',
      asset: USDC_MINT_DEVNET,
      payTo,
      maxTimeoutSeconds: 60,
      extra: {
        paymentFlow: 'upfront',
        feePayer: key.address,
        transactionVersions: [0],
        recentBlockhash: rpc.blockhash,
        lastValidBlockHeight: '150',
      },
    });
  });

  it('marks payTo ataCreationRequired when the fee payer sponsors account creation', async () => {
    const rpc = await fakeSolana();
    const { base } = await boot(
      configFor(['exact'], {
        network: SOLANA_DEVNET,
        rpcUrl: rpc.url,
        payTo: (await fixtureKeys()).payee,
        feePayerKeyFile: feePayerKeyFile().path,
        ataCreationSponsored: true,
      }),
    );
    const { accepts } = await requirementsOf(base);
    expect(accepts[1]?.extra).toMatchObject({ ataCreationRequired: true });
  });

  it('verifies, settles and serves a Solana payment once, and serves a replay from the ledger', async () => {
    const rpc = await fakeSolana();
    const key = feePayerKeyFile();
    const { base, hits } = await boot(
      configFor(['exact'], {
        network: SOLANA_DEVNET,
        rpcUrl: rpc.url,
        payTo: (await fixtureKeys()).payee,
        feePayerKeyFile: key.path,
      }),
    );
    const { accepts, extensions } = await requirementsOf(base);
    const accepted = accepts.find((a) => a.network === SOLANA_DEVNET);
    if (accepted === undefined) throw new Error('the 402 offers no Solana entry');
    const header = await solanaPayment(accepted, extensions, 'pay_solana_000000001');

    const first = await fetch(`${base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ echo: true });
    expect(first.headers.get('cache-control')).toBe('no-store');
    const settled = decodePaymentResponseHeader(first.headers.get('payment-response') ?? '');
    expect(rpc.sent).toHaveLength(1);
    const [wire] = rpc.sent as [string];
    expect(settled).toMatchObject({
      success: true,
      network: SOLANA_DEVNET,
      transaction: signatureOf(wire),
    });
    // The fee payer co-signed the payer's wire: its slot is the one sent.
    const sentTx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    expect(Object.keys(sentTx.signatures)[0]).toBe(key.address);
    expect(rpc.methods).toContain('simulateTransaction');
    expect(rpc.methods).toContain('getSignatureStatuses');
    expect(hits()).toBe(1);

    const methodsBefore = rpc.methods.length;
    const replay = await fetch(`${base}/v1/echo`, { headers: { 'payment-signature': header } });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ echo: true });
    expect(replay.headers.get('cache-control')).toBe('no-store');
    expect(decodePaymentResponseHeader(replay.headers.get('payment-response') ?? '')).toMatchObject(
      { success: true, transaction: settled.transaction },
    );
    // Served again, never verified or settled again.
    expect(rpc.sent).toHaveLength(1);
    expect(rpc.methods.slice(methodsBefore)).toEqual([]);
    expect(hits()).toBe(2);
    expect(served?.ledger.getPayment('pay_solana_000000001')).toMatchObject({
      status: 'settled',
      scheme: 'exact',
    });
  });

  it('refuses at boot a payTo that is the fee payer, before the ledger opens', async () => {
    const rpc = await fakeSolana();
    const key = feePayerKeyFile();
    const config = configFor(['exact'], {
      network: SOLANA_DEVNET,
      rpcUrl: rpc.url,
      payTo: key.address,
      feePayerKeyFile: key.path,
    });
    expect(() => serve(config, { client: fakeChain().client, onError: () => {} })).toThrow(
      /solana\.payTo .* is the fee payer/,
    );
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('refuses at boot a fee-payer key file others can read', async () => {
    const rpc = await fakeSolana();
    const key = feePayerKeyFile();
    chmodSync(key.path, 0o644);
    const config = configFor(['exact'], {
      network: SOLANA_DEVNET,
      rpcUrl: rpc.url,
      payTo: (await fixtureKeys()).payee,
      feePayerKeyFile: key.path,
    });
    expect(() => serve(config, { client: fakeChain().client, onError: () => {} })).toThrow(
      /mode 0644: a key file allows its owner only \(chmod 600\)/,
    );
    expect(existsSync(join(dataDir, 'channels'))).toBe(false);
  });
});

describe('serve without a solana block', () => {
  it('offers Base only and registers no Solana kind', async () => {
    const { base } = await boot(configFor(['exact', 'batch-settlement']));
    const { accepts } = await requirementsOf(base);
    expect(accepts.map((a) => [a.scheme, a.network])).toEqual([
      ['exact', NETWORK],
      ['batch-settlement', NETWORK],
    ]);
    expect(served?.facilitator.solana).toBeUndefined();
    const kinds = served?.facilitator.facilitator.getSupported().kinds ?? [];
    expect(kinds.every((k) => k.network === NETWORK)).toBe(true);
  });
});
