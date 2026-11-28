// The unit suite's network guard, as the root vitest config installs it. This file imports nothing
// of unit-net-guard.ts: importing it would install the guard here whatever the config says, so
// every test below would pass with the setup file unwired.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** The global key unit-net-guard.ts keeps its refusals under, spelled out (see above). */
const KEY = Symbol.for('agentpay.e2e.unit-net-guard');

/** The refusals the guard kept since the last test ended, taken so this test's end does not fail. */
function takeRefused(): string[] {
  const state = (globalThis as Record<symbol, { refused: string[] } | undefined>)[KEY];
  expect(state, 'no unit net guard is installed: is it in the root setupFiles?').toBeDefined();
  return state?.refused.splice(0) ?? [];
}

/** Why `fetch` failed: undici's `fetch failed` carries the dispatcher's error as its cause. */
async function fetchFailure(url: string, init?: RequestInit): Promise<string> {
  try {
    const res = await fetch(url, init);
    return `reached: ${res.status}`;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? cause.message : String(error);
  }
}

let server: Server;
let port: number;
beforeAll(async () => {
  server = createServer((_req, res) => res.end('hi'));
  port = await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe('the unit net guard', () => {
  it('refuses a real fetch to a host that is not loopback, naming the guard, and keeps it', async () => {
    // `.invalid` never resolves: unguarded, these fail on DNS, never posting anywhere.
    const got = await fetchFailure('https://unit-net-guard.invalid/v1/key');
    const posted = await fetchFailure('https://ingest.unit-net-guard.invalid/v1/batch', {
      method: 'POST',
      body: '{}',
    });
    const refused = takeRefused();
    expect(got).toBe(
      'UNIT_NET_GUARD: refused GET https://unit-net-guard.invalid: unit tests reach loopback only; inject a fetch or serve it on 127.0.0.1',
    );
    expect(posted).toMatch(
      /^UNIT_NET_GUARD: refused POST https:\/\/ingest\.unit-net-guard\.invalid:/,
    );
    expect(refused).toEqual([got, posted]);
    // The path never reaches the message: a keyed URL stays out of the log.
    expect(refused.join('\n')).not.toContain('/v1/');
  });

  // `fails` flips the result after the afterEach hooks have run: this passes only because the
  // guard's afterEach fails the test, since the body itself swallows the refusal and never throws.
  it.fails('fails the test a refusal happened in, even when the code swallows it', async () => {
    await fetch('https://swallowed.unit-net-guard.invalid/').catch(() => undefined);
  });

  it('lets a loopback fetch through', async () => {
    for (const host of ['127.0.0.1', 'localhost']) {
      const res = await fetch(`http://${host}:${port}/`);
      expect(res.status, host).toBe(200);
      expect(await res.text()).toBe('hi');
    }
    // Nothing left over from the test above: its end took its refusal.
    expect(takeRefused()).toEqual([]);
  });
});
