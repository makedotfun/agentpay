import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import {
  type FacilitatorClient,
  type RouteConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from '@x402/core/server';
import type { Price } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import {
  declarePaymentIdentifierExtension,
  PAYMENT_IDENTIFIER,
  paymentIdentifierResourceServerExtension,
} from '@x402/extensions/payment-identifier';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXECUTOR, RECEIVER } from '../relayer/test-chain.ts';
import { NETWORK } from '../server/facilitator.ts';
import { paymentFlow } from '../server/flow.ts';
import { type Ledger, openLedger } from '../store/ledger.ts';
import { AGENTPAY_SWAP, AgentpaySwapServerScheme, omitUnpricedSwap } from './agentpay-swap.ts';
import { BATCH_SETTLEMENT } from './batch-settlement.ts';

// The 402 is built from every scheme a route offers; agentpay-swap's price is a live quote
// (QuoterV2 and the gas oracle over RPC). Here the quote is a stub that a test can break.
// batch-settlement's server scheme is exact's, renamed: the 402 only reads its name and price.

const USDC_DOMAIN = { name: 'USD Coin', version: '2' };

let dataDir: string;
let ledger: Ledger;
let server: Server;
let base: string;
let quote: ReturnType<typeof vi.fn<() => Promise<Price>>>;
let errors: unknown[];

function route(schemes: readonly string[]): RouteConfig {
  const accept = (scheme: string): Exclude<RouteConfig['accepts'], unknown[]> =>
    scheme === AGENTPAY_SWAP
      ? { scheme, network: NETWORK, payTo: RECEIVER, maxTimeoutSeconds: 300, price: () => quote() }
      : {
          scheme,
          network: NETWORK,
          payTo: RECEIVER,
          price: { asset: ADDR.USDC, amount: '1000', extra: { ...USDC_DOMAIN } },
          maxTimeoutSeconds: 60,
        };
  return {
    description: schemes.join('+'),
    accepts: schemes.map(accept),
    extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) },
  };
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-swap-'));
  errors = [];
  ledger = openLedger({ dataDir });
  quote = vi.fn<() => Promise<Price>>(async () => ({ asset: ADDR.USDC, amount: '1300' }));
  const facilitator = {
    getSupported: async () => ({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: NETWORK },
        { x402Version: 2, scheme: BATCH_SETTLEMENT, network: NETWORK },
        { x402Version: 2, scheme: AGENTPAY_SWAP, network: NETWORK },
      ],
      extensions: [],
      signers: {},
    }),
    verify: async () => {
      throw new Error('no payment is verified here');
    },
    settle: async () => {
      throw new Error('no payment is settled here');
    },
  } as FacilitatorClient;
  const onError = (error: unknown) => errors.push(error);
  const resourceServer = new x402ResourceServer(facilitator)
    .register(NETWORK, new ExactEvmScheme())
    .register(NETWORK, Object.assign(new ExactEvmScheme(), { scheme: BATCH_SETTLEMENT }))
    .register(NETWORK, new AgentpaySwapServerScheme({ executor: EXECUTOR, maxValidToSeconds: 300 }))
    .registerExtension(paymentIdentifierResourceServerExtension);
  omitUnpricedSwap(resourceServer, onError);
  const http = new x402HTTPResourceServer(resourceServer, {
    'GET /all': route(['exact', BATCH_SETTLEMENT, AGENTPAY_SWAP]),
    'GET /swap': route([AGENTPAY_SWAP]),
  });
  await http.initialize();
  const app = express();
  app.use(paymentFlow({ server: resourceServer, http, facilitator, ledger, onError }));
  app.get('/all', (_req, res) => {
    res.json({ served: true });
  });
  app.get('/swap', (_req, res) => {
    res.json({ served: true });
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

/** The schemes a 402 offers, in its order, with each one's amount. */
async function offered(path: string): Promise<Array<[string, string]>> {
  const res = await fetch(base + path);
  expect(res.status).toBe(402);
  const header = res.headers.get('payment-required');
  if (header === null) throw new Error('the 402 has no payment-required header');
  return decodePaymentRequiredHeader(header).accepts.map((a): [string, string] => [
    a.scheme,
    a.amount,
  ]);
}

const rpcDown = () => Promise.reject(new Error('quoter: fetch failed'));

describe('a 402 when the swap quote fails', () => {
  it('lists every scheme while the quote prices', async () => {
    expect(await offered('/all')).toEqual([
      ['exact', '1000'],
      [BATCH_SETTLEMENT, '1000'],
      [AGENTPAY_SWAP, '1300'],
    ]);
    expect(errors).toEqual([]);
  });

  it('leaves agentpay-swap out and still offers exact and batch-settlement', async () => {
    quote.mockImplementation(rpcDown);
    expect(await offered('/all')).toEqual([
      ['exact', '1000'],
      [BATCH_SETTLEMENT, '1000'],
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toMatch(/agentpay-swap left out of the 402/);
    expect(((errors[0] as Error).cause as Error).message).toBe('quoter: fetch failed');
  });

  it('reports an outage once, and again only after the quote recovered', async () => {
    quote.mockImplementation(rpcDown);
    await offered('/all');
    await offered('/all');
    await offered('/all');
    expect(errors).toHaveLength(1);

    quote.mockResolvedValue({ asset: ADDR.USDC, amount: '1300' });
    expect((await offered('/all')).map(([scheme]) => scheme)).toContain(AGENTPAY_SWAP);
    expect(errors).toHaveLength(1);

    quote.mockImplementation(rpcDown);
    expect((await offered('/all')).map(([scheme]) => scheme)).not.toContain(AGENTPAY_SWAP);
    expect(errors).toHaveLength(2);
  });

  it('fails the route when agentpay-swap was all it offered', async () => {
    quote.mockImplementation(rpcDown);
    const res = await fetch(`${base}/swap`);
    expect(res.status).toBe(500);
    expect(res.headers.get('payment-required')).toBeNull();
  });
});
