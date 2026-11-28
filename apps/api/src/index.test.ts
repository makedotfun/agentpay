import { mkdtempSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAY_PATH } from '@agentpay/serve';
import { type Client, createClient, custom, numberToHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { PACKAGE_NAME, type RunningApi, readApiConfig, startApi } from './index.ts';

describe('@agentpay/api', () => {
  it('exports the name its manifest declares', () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
  });
});

// Behind a reverse proxy on the same host, the api is published on 127.0.0.1 and the proxy
// reaches it there, so inside the container every request arrives from the container network's
// gateway: here the one Docker's default bridge network has.
const BRIDGE_GATEWAY = '172.17.0.1';

const dirs: string[] = [];
let running: RunningApi | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-index-'));
  dirs.push(dir);
  return dir;
}

// What serve reads at boot; anything else fails like a dead RPC. The rate limit answers before
// the body is parsed, and `{}` is refused before the chain is read.
function fakeChain(): Client {
  return createClient({
    chain: base,
    transport: custom({
      async request({ method }: { method: string }) {
        switch (method) {
          case 'eth_chainId':
            return numberToHex(base.id);
          case 'eth_blockNumber':
            return numberToHex(1_000n);
          case 'eth_getBlockByNumber':
            return { number: numberToHex(1_000n), timestamp: numberToHex(1_800_000_000) };
          default:
            throw new Error(`fake chain: unexpected RPC ${method}`);
        }
      },
    }),
  });
}

/**
 * The api with one request a minute per client, and `send(peer, xff?)`: POST {} to the pay route
 * from `peer` (the socket address the api sees), answering 400 when the limit let it through and
 * 429 when it did not.
 */
async function bootLimited(): Promise<(peer: string, forwardedFor?: string) => Promise<number>> {
  running = await startApi(
    readApiConfig({
      AGENTPAY_NETWORK: 'base-fork',
      AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:1',
      AGENTPAY_AUTH_KEY: generatePrivateKey(),
      AGENTPAY_TREASURY: '0x00000000000000000000000000000000000e2e01',
      AGENTPAY_DATA_DIR: tempDir(),
      AGENTPAY_L1_FEE_WEI: '1000000000',
      AGENTPAY_DOCS_DIR: tempDir(),
      AGENTPAY_RATE_LIMIT_PER_MIN: '1',
      PORT: '0',
    }),
    { client: fakeChain(), onError: () => {}, onChannelEvent: () => {} },
  );
  let peer = '127.0.0.1';
  // Read when express asks, so a kept-alive socket takes the peer of the request it carries.
  running.server.on('connection', (socket: Socket) => {
    Object.defineProperty(socket, 'remoteAddress', { get: () => peer });
  });
  const url = `${running.url}${PAY_PATH}`;
  return async (from, forwardedFor) => {
    peer = from;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor;
    const res = await fetch(url, { method: 'POST', headers, body: '{}' });
    await res.body?.cancel();
    return res.status;
  };
}

describe('createApi behind a proxy: the rate limit keys on the client nginx saw', () => {
  it('gives each X-Forwarded-For client its own bucket through the bridge gateway', async () => {
    const send = await bootLimited();
    expect(await send(BRIDGE_GATEWAY, '203.0.113.7')).toBe(400);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.7')).toBe(429);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.8')).toBe(400);
    // The same gateway as Node reports it on a dual-stack socket, and nginx on loopback.
    expect(await send(`::ffff:${BRIDGE_GATEWAY}`, '203.0.113.9')).toBe(400);
    expect(await send('127.0.0.1', '203.0.113.10')).toBe(400);
    expect(await send('127.0.0.1', '203.0.113.7')).toBe(429);
  });

  it('ignores the header from a public peer: it is keyed on its own address', async () => {
    const send = await bootLimited();
    expect(await send('198.51.100.20', '203.0.113.7')).toBe(400);
    expect(await send('198.51.100.20', '203.0.113.8')).toBe(429);
    expect(await send('198.51.100.20')).toBe(429);
    expect(await send('198.51.100.21', '203.0.113.8')).toBe(400);
  });

  it('trusts one hop: what a client wrote ahead of the address nginx appended is not the key', async () => {
    const send = await bootLimited();
    expect(await send(BRIDGE_GATEWAY, '198.51.100.1, 203.0.113.7')).toBe(400);
    expect(await send(BRIDGE_GATEWAY, '198.51.100.2, 203.0.113.7')).toBe(429);
    // Also when nginx saw a private client: its address is the key, not the one it forged.
    expect(await send(BRIDGE_GATEWAY, '203.0.113.50, 10.0.0.5')).toBe(400);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.51, 10.0.0.5')).toBe(429);
  });
});
