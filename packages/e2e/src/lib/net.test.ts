import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assertPortFree, fetchRetry429, freePort } from './net.ts';
import { PollAbortedError, PollTimeoutError, poll } from './poll.ts';

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

function listen(handler: RequestListener): Promise<number> {
  const srv = createServer(handler);
  server = srv;
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () => resolve((srv.address() as AddressInfo).port)),
  );
}

describe('ports', () => {
  it('hands out a free loopback port, and refuses one already bound', async () => {
    const port = await freePort();
    await expect(assertPortFree(port)).resolves.toBeUndefined();
    const bound = await listen((_req, res) => res.end());
    await expect(assertPortFree(bound)).rejects.toThrow(`port ${bound} is already bound`);
  });
});

describe('fetchRetry429', () => {
  it('waits out one 429 by Retry-After and tries again', async () => {
    let hits = 0;
    const port = await listen((_req, res) => {
      hits += 1;
      if (hits === 1) {
        res.writeHead(429, { 'retry-after': '1' }).end('slow down');
        return;
      }
      res.end('ok');
    });
    const r = await fetchRetry429(`http://127.0.0.1:${port}/`);
    expect(r.retried429).toBe(true);
    expect(r.waited429Ms).toBe(1_000);
    expect(await r.res.text()).toBe('ok');
  });

  it('aborts an attempt at its deadline', async () => {
    const port = await listen(() => {}); // never answers
    await expect(fetchRetry429(`http://127.0.0.1:${port}/`, {}, 200)).rejects.toThrow();
  });
});

describe('poll', () => {
  it('returns the first accepted value', async () => {
    let n = 0;
    expect(
      await poll(
        () => ++n,
        (v) => v >= 3,
        { what: 'n', intervalMs: 1 },
      ),
    ).toBe(3);
  });

  it('quotes the last value it read when it times out, keeping read errors as readings', async () => {
    let n = 0;
    const err = await poll(
      () => {
        n += 1;
        if (n % 2) throw new Error('not yet');
        return { n, big: 1n };
      },
      () => false,
      { what: 'a value', timeoutMs: 50, intervalMs: 5 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PollTimeoutError);
    expect((err as Error).message).toMatch(
      /^timeout after 50ms waiting for a value \(last value: (?:\{"n":\d+,"big":"1n"\}|read failed: not yet)\)$/,
    );
  });

  it('stops at once when abort names a reason', async () => {
    await expect(
      poll(
        () => 1,
        () => false,
        { what: 'anvil', abort: () => 'anvil exited (code 1)' },
      ),
    ).rejects.toThrow(new PollAbortedError('gave up waiting for anvil: anvil exited (code 1)'));
  });
});
