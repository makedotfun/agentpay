import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import type { FingerprintMatcher, KeySpan } from '@agentpay/wallet/fingerprints';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTelemetry, Telemetry, type TelemetrySetup } from './telemetry.ts';

/**
 * The MCP server's telemetry over a signer's socket still loads THIS home's vault (the Base payer
 * among it), so `log` mode searches a payload for this home's keys as well as asking the signer
 * before it prints it, as `on` mode does before it posts. And no `Telemetry` is made in `on` mode
 * without a source of held keys to screen by.
 */

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ap-tel-logkeys-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A matcher over this home's one key, wherever its hex sits in a text. */
function matcherOf(hex: string): FingerprintMatcher {
  return {
    wallets: 1,
    envKeys: 0,
    find(text: string): KeySpan[] {
      const start = text.indexOf(hex);
      if (start < 0) return [];
      return [
        {
          wallet: '0x0000000000000000000000000000000000000001',
          name: 'base-payer',
          family: 'evm',
          encoding: 'hex-key',
          start,
          end: start + hex.length,
        },
      ];
    },
    findInValue: () => undefined,
  };
}

describe("log mode over a signer's socket", () => {
  it("prints no wallet.op that holds this home's own key, though the signer finds it clean", async () => {
    const hex = randomBytes(32).toString('hex');
    const printed: string[] = [];
    const asked: string[] = [];
    const telemetry = createTelemetry({
      env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: 'log' },
      signerSocket: join(home, 'signer.sock'),
      signerScan: async (text) => {
        asked.push(text);
        return [];
      },
      matcher: () => matcherOf(hex),
      stderr: (text) => printed.push(text),
      warn: () => undefined,
    });
    expect(telemetry).toBeDefined();
    const trace = telemetry?.recorder.op('pay');
    trace?.set({ chain: 'eip155:8453', txid: `0x${hex}` });
    trace?.end({ exit: 0 });
    const clean = telemetry?.recorder.op('pay');
    clean?.set({ chain: 'eip155:8453', txid: `0x${'ab'.repeat(32)}` });
    clean?.end({ exit: 0 });
    await telemetry?.flush();
    expect(printed.join('')).not.toContain(hex);
    // The clean one is printed, once the signer was asked about it.
    expect(printed.filter((line) => line.includes('"wallet.op"'))).toHaveLength(1);
    expect(asked.length).toBeGreaterThan(0);
  });
});

describe('a Telemetry with nothing to screen by', () => {
  it('is refused when it is made in on mode with no matcher', () => {
    const setup = {
      env: { AGENTPAY_HOME: home },
      mode: 'on',
      home,
      installId: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
      endpoint: 'http://127.0.0.1:9',
      fetch: async () =>
        new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }),
      flushMs: 60_000,
    } as unknown as TelemetrySetup;
    expect(() => new Telemetry(setup)).toThrow(/held keys/);
  });
});

describe("the operator's env key (tier plain-file), which this server pays Base with", () => {
  it('is never posted from a wallet.op, and the rest of the batch is', async () => {
    const hex = randomBytes(32).toString('hex');
    const bodies: string[] = [];
    const telemetry = createTelemetry({
      env: { AGENTPAY_HOME: home, AGENTPAY_PRIVATE_KEY: hex },
      endpoint: 'http://127.0.0.1:43631',
      fetch: async (_input, init) => {
        bodies.push(String(init?.body));
        return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
      },
      flushMs: 3_600_000,
      warn: () => undefined,
    });
    telemetry?.recorder.tier('plain-file');
    const leaked = telemetry?.recorder.op('pay');
    leaked?.set({ chain: 'eip155:8453', txid: `0x${hex}` });
    leaked?.end({ exit: 0 });
    const clean = telemetry?.recorder.op('pay');
    clean?.set({ chain: 'eip155:8453', txid: `0x${'cd'.repeat(32)}` });
    clean?.end({ exit: 0 });
    await telemetry?.flush();
    const sent = bodies.join('\n');
    expect(sent).not.toContain(hex);
    expect(sent).toContain('cd'.repeat(32));
    expect(JSON.parse(bodies[0] ?? '{}').tier).toBe('plain-file');
  });

  it('is never printed in log mode', async () => {
    const hex = randomBytes(32).toString('hex');
    const printed: string[] = [];
    const telemetry = createTelemetry({
      env: { AGENTPAY_HOME: home, AGENTPAY_PRIVATE_KEY: hex, AGENTPAY_TELEMETRY: 'log' },
      stderr: (text) => printed.push(text),
      warn: () => undefined,
    });
    telemetry?.recorder.tier('plain-file');
    const leaked = telemetry?.recorder.op('pay');
    leaked?.set({ chain: 'eip155:8453', txid: `0x${hex}` });
    leaked?.end({ exit: 0 });
    telemetry?.recorder.op('status').end({ exit: 0 });
    await telemetry?.flush();
    expect(printed.join('')).not.toContain(hex);
    expect(printed.filter((line) => line.includes('"status"'))).toHaveLength(1);
  });
});
