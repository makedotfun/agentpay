import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentpayWellKnownSchema, fromWire, HealthDocSchema } from '@agentpay/core';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { EXECUTOR, fakeChain, RECEIVER } from '../relayer/test-chain.ts';
import { type MetaRoutesOptions, metaRoutes, type SolanaMeta } from './meta.ts';

// The discovery document and health with and without exact on Solana: Base's keys stay as the
// core schema reads them, and Solana rides beside them only when serve has a `solana` block.

const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOLANA: SolanaMeta = {
  network: DEVNET,
  asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  feePayer: 'FeePay1111111111111111111111111111111111111',
};

let server: Server | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  server = undefined;
});

async function documents(
  extra: Partial<MetaRoutesOptions> = {},
): Promise<{ wellKnown: Record<string, unknown>; health: unknown }> {
  const app = express();
  app.use(
    metaRoutes({
      client: fakeChain().client,
      receiver: RECEIVER,
      executor: EXECUTOR,
      schemes: ['exact', 'batch-settlement'],
      version: 'test',
      ...extra,
    }),
  );
  const listening = app.listen(0);
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  const base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  const [wellKnown, health] = await Promise.all([
    fetch(`${base}/.well-known/agentpay.json`).then((r) => r.json()),
    fetch(`${base}/agentpay/v1/health`).then((r) => r.json()),
  ]);
  return { wellKnown: wellKnown as Record<string, unknown>, health };
}

describe('metaRoutes and Solana', () => {
  it('says nothing of Solana without a solana block', async () => {
    const { wellKnown, health } = await documents();
    expect(wellKnown.solana).toBeUndefined();
    expect(HealthDocSchema.parse(health).schemes).toEqual(['exact', 'batch-settlement']);
  });

  it("lists exact on Solana beside Base's schemes, in both documents", async () => {
    const { wellKnown, health } = await documents({ solana: SOLANA });
    expect(fromWire(AgentpayWellKnownSchema, wellKnown).schemes).toEqual([
      'exact',
      'batch-settlement',
    ]);
    expect(wellKnown.solana).toEqual({ ...SOLANA, schemes: ['exact'] });
    // Still exactly the six keys of the readiness contract.
    const parsed = HealthDocSchema.parse(health);
    expect(parsed.schemes).toEqual(['exact', 'batch-settlement', `exact@${DEVNET}`]);
  });

  it('names the Solana send relay, its fee and rent, in relay mode', async () => {
    const { wellKnown } = await documents({
      solana: {
        ...SOLANA,
        relay: {
          quoteEndpoint: '/agentpay/v1/solana/quote',
          payEndpoint: '/agentpay/v1/solana/pay',
          feeTo: 'FeeTo11111111111111111111111111111111111111',
          fee: { bps: 25, minAmount: 1000n },
          rentUsdc: 400_000n,
          maxComputeUnits: 120_000,
          maxPriorityFeeMicroLamports: 10_000,
        },
      },
    });
    expect(wellKnown.solana).toMatchObject({
      relay: {
        quoteEndpoint: '/agentpay/v1/solana/quote',
        payEndpoint: '/agentpay/v1/solana/pay',
        feeTo: 'FeeTo11111111111111111111111111111111111111',
        fee: { bps: 25, minAmount: '1000' },
        rentUsdc: '400000',
        maxComputeUnits: 120_000,
        maxPriorityFeeMicroLamports: 10_000,
      },
    });
  });
});
