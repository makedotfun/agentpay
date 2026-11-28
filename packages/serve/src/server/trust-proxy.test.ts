import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { trustOneProxyHop } from '../index.ts';
import { rateLimiter } from './rate-limit.ts';

// What a container behind a Docker-published port sees as its peer: the compose bridge gateway.
const BRIDGE_GATEWAY = '172.22.0.1';

let server: Server | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  server = undefined;
});

/**
 * An app with one request a minute per client behind `trust`, and `send(peer, xff?)`: GET it from
 * `peer` (the socket address express sees), 200 when the limit let it through, 429 when not.
 */
async function limited(
  trust: string | ((addr: string, hop: number) => boolean),
): Promise<(peer: string, forwardedFor?: string) => Promise<number>> {
  const app = express();
  app.set('trust proxy', trust);
  app.get('/limited', rateLimiter({ perMinute: 1, burst: 1 }), (_req, res) => {
    res.json({ ok: true });
  });
  const listening = app.listen(0, '127.0.0.1');
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  let peer = '127.0.0.1';
  // Read when express asks, so a kept-alive socket takes the peer of the request it carries.
  listening.on('connection', (socket: Socket) => {
    Object.defineProperty(socket, 'remoteAddress', { get: () => peer });
  });
  const url = `http://127.0.0.1:${(listening.address() as AddressInfo).port}/limited`;
  return async (from, forwardedFor) => {
    peer = from;
    const headers: Record<string, string> = {};
    if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor;
    const res = await fetch(url, { headers });
    await res.body?.cancel();
    return res.status;
  };
}

describe('trustOneProxyHop: the rate limit keys on the client the proxy saw', () => {
  it('trusts hop 0 from a loopback or private peer only', () => {
    expect(trustOneProxyHop('127.0.0.1', 0)).toBe(true);
    expect(trustOneProxyHop(BRIDGE_GATEWAY, 0)).toBe(true);
    expect(trustOneProxyHop(`::ffff:${BRIDGE_GATEWAY}`, 0)).toBe(true);
    expect(trustOneProxyHop('10.0.0.5', 0)).toBe(true);
    expect(trustOneProxyHop('192.168.1.1', 0)).toBe(true);
    expect(trustOneProxyHop('::1', 0)).toBe(true);
    expect(trustOneProxyHop('fd00::1', 0)).toBe(true);
    expect(trustOneProxyHop('10.0.0.5', 1)).toBe(false);
    expect(trustOneProxyHop('198.51.100.20', 0)).toBe(false);
    expect(trustOneProxyHop('2001:db8::1', 0)).toBe(false);
    expect(trustOneProxyHop('unknown', 0)).toBe(false);
  });

  it('gives each X-Forwarded-For client its own bucket through a 172.x, ::ffff: or loopback peer', async () => {
    const send = await limited(trustOneProxyHop);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.7')).toBe(200);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.7')).toBe(429);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.8')).toBe(200);
    // The same gateway as Node reports it on a dual-stack socket, and a proxy on loopback.
    expect(await send(`::ffff:${BRIDGE_GATEWAY}`, '203.0.113.9')).toBe(200);
    expect(await send('127.0.0.1', '203.0.113.10')).toBe(200);
    expect(await send('127.0.0.1', '203.0.113.7')).toBe(429);
  });

  it('ignores the header from a public peer: it is keyed on its own address', async () => {
    const send = await limited(trustOneProxyHop);
    expect(await send('198.51.100.20', '203.0.113.7')).toBe(200);
    expect(await send('198.51.100.20', '203.0.113.8')).toBe(429);
    expect(await send('198.51.100.20')).toBe(429);
    expect(await send('198.51.100.21', '203.0.113.8')).toBe(200);
  });

  it('never keys on an address a client wrote left of the one the proxy appended', async () => {
    const send = await limited(trustOneProxyHop);
    expect(await send(BRIDGE_GATEWAY, '198.51.100.1, 203.0.113.7')).toBe(200);
    expect(await send(BRIDGE_GATEWAY, '198.51.100.2, 203.0.113.7')).toBe(429);
    // Also when the proxy saw a private client: its address is the key, not the one it forged.
    expect(await send(BRIDGE_GATEWAY, '203.0.113.50, 10.0.0.5')).toBe(200);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.51, 10.0.0.5')).toBe(429);
  });

  it("is what 'loopback, uniquelocal' is not: a private client forging the header gets a fresh bucket", async () => {
    const send = await limited('loopback, uniquelocal');
    expect(await send(BRIDGE_GATEWAY, '203.0.113.50, 10.0.0.5')).toBe(200);
    expect(await send(BRIDGE_GATEWAY, '203.0.113.51, 10.0.0.5')).toBe(200);
  });
});
