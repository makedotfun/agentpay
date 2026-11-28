import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { PAY_PATH, REFUND_PATH, type Served, serve } from '../index.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER, testAccount } from '../relayer/test-chain.ts';

// serve's body routes, found by walking the router serve() returns rather than listed by hand, so
// a body route added later is held to the same answers: a body its parser refuses is the parser's
// 4xx as a JSON INVALID_PAYMENT, never express's default HTML page. One parser for all of them.

const SRC = fileURLToPath(new URL('..', import.meta.url));
const FEE_TO = testAccount('json-body-fee').address;
const CHANNEL_ID = `0x${'ab'.repeat(32)}`;

let dataDir: string | undefined;
let served: Served | undefined;
let server: Server | undefined;

afterEach(async () => {
  const listening = server;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  await served?.close();
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  server = undefined;
  served = undefined;
  dataDir = undefined;
});

interface Layer {
  route?: { path: string; methods: Record<string, boolean | undefined> };
  handle: unknown;
}

/** Every path a POST route of `router` answers, through the routers mounted in it. */
function postPaths(router: unknown): string[] {
  const stack = (router as { stack?: Layer[] }).stack ?? [];
  return stack.flatMap((layer) => {
    if (layer.route !== undefined) return layer.route.methods.post ? [layer.route.path] : [];
    return postPaths(layer.handle);
  });
}

/** serve() in relay mode with every scheme, so every router it can mount is mounted. */
async function boot(): Promise<{ base: string; bodyRoutes: string[] }> {
  dataDir = mkdtempSync(join(tmpdir(), 'json-body-'));
  served = serve(
    {
      network: 'base',
      rpcUrl: 'http://127.0.0.1:1',
      receiver: RECEIVER,
      executorKey: EXECUTOR_KEY,
      routes: {
        'GET /v1/echo': {
          price: 1000,
          description: 'echo',
          schemes: ['exact', 'batch-settlement', 'agentpay-swap'],
        },
      },
      dataDir,
      reconcileIntervalMs: 0,
      relayThirdParty: true,
      fee: { to: FEE_TO },
    },
    { client: fakeChain().client, onError: () => {} },
  );
  await served.ready;
  const app = express();
  app.use(served.router);
  const listening = app.listen(0);
  server = listening;
  await new Promise<void>((r) => listening.once('listening', () => r()));
  return {
    base: `http://127.0.0.1:${(listening.address() as AddressInfo).port}`,
    bodyRoutes: [...new Set(postPaths(served.router))],
  };
}

function post(base: string, path: string, body: string): Promise<Response> {
  return fetch(`${base}${path.replace(/:\w+/g, CHANNEL_ID)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

/** A JSON body of about `kb` kilobytes. */
const padded = (kb: number): string => JSON.stringify({ pad: 'x'.repeat(kb * 1024) });

describe("serve()'s body routes", () => {
  it('are found in the router serve() returns: POST /pay and POST /channels/:channelId/refund', async () => {
    const { bodyRoutes } = await boot();
    expect(bodyRoutes).toEqual(expect.arrayContaining([PAY_PATH, REFUND_PATH]));
  });

  it('each answer a body over its limit 413 INVALID_PAYMENT, as JSON', async () => {
    const { base, bodyRoutes } = await boot();
    for (const path of bodyRoutes) {
      const res = await post(base, path, padded(300));
      expect({ path, status: res.status }).toEqual({ path, status: 413 });
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({
        code: 'INVALID_PAYMENT',
        detail: 'request entity too large',
      });
    }
  });

  it('each answer a body that is not JSON 400 INVALID_PAYMENT, as JSON', async () => {
    const { base, bodyRoutes } = await boot();
    for (const path of bodyRoutes) {
      const res = await post(base, path, '{"paymentId": ');
      expect({ path, status: res.status }).toEqual({ path, status: 400 });
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({ code: 'INVALID_PAYMENT', detail: expect.any(String) });
    }
  });

  it('keep their own limits: 64kb refund, 256kb pay', async () => {
    const { base } = await boot();
    const refund = await post(base, REFUND_PATH, padded(100));
    expect(refund.status).toBe(413);
    // Parsed and handed to the relayer, which refuses a body that is no payment.
    const pay = await post(base, PAY_PATH, padded(200));
    expect(pay.status).toBe(400);
    expect(await pay.json()).toEqual({
      code: 'INVALID_PAYMENT',
      detail: expect.not.stringMatching(/entity too large/),
    });
  });

  it('parse in json-body.ts alone: no other file under packages/serve/src calls express.json', () => {
    const callers = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /\bexpress\.json\(/.test(readFileSync(join(SRC, file), 'utf8')));
    expect(callers).toEqual([join('server', 'json-body.ts')]);
  });
});
