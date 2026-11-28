import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { type ServeConfigInput, type Served, serve } from '../index.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER } from '../relayer/test-chain.ts';
import { clientKey, type RateLimit, rateLimiter } from './rate-limit.ts';
import { PAY_PATH } from './routes-pay.ts';
import { QUOTE_PATH } from './routes-quote.ts';

const FEE_TO = '0x00000000000000000000000000000000000fee70';

let server: Server | undefined;
let served: Served | undefined;
let dataDir: string | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  await served?.close();
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  server = undefined;
  served = undefined;
  dataDir = undefined;
});

async function listen(app: Express): Promise<string> {
  const listening = app.listen(0, '127.0.0.1');
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

/** An app answering GET /limited 200 behind the limiter, on a clock the test moves. */
async function limitedApp(
  limit: RateLimit,
  trustProxy?: string,
): Promise<{ base: string; clock: { ms: number } }> {
  const clock = { ms: 1_000_000 };
  const app = express();
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  app.get('/limited', rateLimiter(limit, { now: () => clock.ms }), (_req, res) => {
    res.json({ ok: true });
  });
  return { base: await listen(app), clock };
}

async function statuses(url: string, n: number, headers: Record<string, string> = {}) {
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) out.push((await fetch(url, { headers })).status);
  return out;
}

describe('rateLimiter: a token bucket per client', () => {
  it('passes a burst, then answers 429 RATE_LIMITED with Retry-After', async () => {
    const { base } = await limitedApp({ perMinute: 6, burst: 3 });
    expect(await statuses(`${base}/limited`, 3)).toEqual([200, 200, 200]);
    const res = await fetch(`${base}/limited`);
    expect(res.status).toBe(429);
    // 6 a minute: one token every 10 s.
    expect(res.headers.get('retry-after')).toBe('10');
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe('RATE_LIMITED');
    expect(body.detail).toMatch(/6 requests a minute/);
  });

  it('refills at perMinute: one token back after 60/perMinute s, never more than the burst', async () => {
    const { base, clock } = await limitedApp({ perMinute: 6, burst: 2 });
    expect(await statuses(`${base}/limited`, 3)).toEqual([200, 200, 429]);
    clock.ms += 9_999;
    expect(await statuses(`${base}/limited`, 1)).toEqual([429]);
    clock.ms += 1;
    expect(await statuses(`${base}/limited`, 2)).toEqual([200, 429]);
    // An hour quiet refills to the burst, not to 360.
    clock.ms += 3_600_000;
    expect(await statuses(`${base}/limited`, 3)).toEqual([200, 200, 429]);
  });

  it("keys on the forwarded client when the app trusts its loopback proxy (nginx's X-Forwarded-For)", async () => {
    const { base } = await limitedApp({ perMinute: 1, burst: 1 }, 'loopback');
    const from = (ip: string) => ({ 'X-Forwarded-For': ip });
    expect(await statuses(`${base}/limited`, 2, from('203.0.113.7'))).toEqual([200, 429]);
    expect(await statuses(`${base}/limited`, 1, from('203.0.113.8'))).toEqual([200]);
    // A client's own X-Forwarded-For sits left of the address nginx appends: it cannot escape.
    expect(await statuses(`${base}/limited`, 1, from('198.51.100.1, 203.0.113.7'))).toEqual([429]);
  });

  it('ignores X-Forwarded-For when the app trusts no proxy: a spoofed header buys no new bucket', async () => {
    const { base } = await limitedApp({ perMinute: 1, burst: 1 });
    expect(await statuses(`${base}/limited`, 1, { 'X-Forwarded-For': '203.0.113.7' })).toEqual([
      200,
    ]);
    expect(await statuses(`${base}/limited`, 1, { 'X-Forwarded-For': '203.0.113.8' })).toEqual([
      429,
    ]);
  });
});

describe('clientKey', () => {
  it('keys IPv4 (and IPv4-mapped IPv6) by the address, IPv6 by its /64', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(clientKey('64:ff9b:1:2:3:4:192.0.2.4')).toBe('64:ff9b:1:2::/64');
    expect(clientKey('1::2:3:4:5:192.0.2.4')).toBe('1:0:2:3::/64');
    expect(clientKey(undefined)).toBe('unknown');
  });
});

describe('serve: rateLimit on quote and pay', () => {
  async function boot(extra: Partial<ServeConfigInput>): Promise<string> {
    dataDir = mkdtempSync(join(tmpdir(), 'agentpay-rate-'));
    served = serve(
      {
        network: 'base',
        rpcUrl: 'http://127.0.0.1:1',
        receiver: RECEIVER,
        executorKey: EXECUTOR_KEY,
        routes: { 'GET /v1/echo': { price: 1000, description: 'echo', schemes: ['exact'] } },
        dataDir,
        reconcileIntervalMs: 0,
        relayThirdParty: true,
        fee: { to: FEE_TO },
        ...extra,
      },
      { client: fakeChain().client, onError: () => {} },
    );
    await served.ready;
    const app = express();
    app.use(served.router);
    return listen(app);
  }

  const post = (base: string) =>
    fetch(`${base}${PAY_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

  it('draws one bucket per IP across POST /pay and GET /quote, and leaves every other route alone', async () => {
    const base = await boot({ rateLimit: { perMinute: 1, burst: 2 } });
    expect((await post(base)).status).toBe(400);
    expect((await fetch(`${base}${QUOTE_PATH}`)).status).toBe(400);
    const limited = await post(base);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
    expect(((await limited.json()) as { code: string }).code).toBe('RATE_LIMITED');
    expect((await fetch(`${base}${QUOTE_PATH}`)).status).toBe(429);
    // The receipt replay, health and the well-known document spend no RPC on a caller's say.
    expect(await statuses(`${base}${PAY_PATH}/0xabc`, 3)).toEqual([404, 404, 404]);
    expect(await statuses(`${base}/agentpay/v1/health`, 3)).not.toContain(429);
    expect(await statuses(`${base}/.well-known/agentpay.json`, 3)).toEqual([200, 200, 200]);
  });

  it('limits nothing when rateLimit is absent (the default)', async () => {
    const base = await boot({});
    for (let i = 0; i < 20; i += 1) expect((await post(base)).status).toBe(400);
    expect(await statuses(`${base}${QUOTE_PATH}`, 20)).not.toContain(429);
  });
});
