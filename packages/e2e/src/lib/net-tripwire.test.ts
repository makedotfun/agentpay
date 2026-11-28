import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isLoopbackHost, readNet } from './net-log.ts';

const TRIPWIRE = fileURLToPath(new URL('./net-tripwire.ts', import.meta.url));

let run: string;
let server: Server;
let port: number;
beforeEach(async () => {
  run = mkdtempSync(join(tmpdir(), 'e2e-net-'));
  server = createServer((_req, res) => res.end('hi'));
  port = await new Promise((r) =>
    server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)),
  );
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(run, { recursive: true, force: true });
});

// Two loopback fetches (one line in net.jsonl: first contact only), then a refused external one.
const ACTOR = `
const loop = process.env.LOOP;
console.log('loop', (await fetch(loop)).status, (await fetch(loop)).status);
try {
  await fetch('https://example.com/v2/key');
  console.log('external reached');
} catch (err) {
  console.log('external:', err.cause?.message);
}
`;

describe('net tripwire', () => {
  it('lets loopback through, refuses any other host, and records both in net.json', async () => {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--import', TRIPWIRE, '--input-type=module', '-e', ACTOR],
      {
        env: {
          ...process.env,
          AGENTPAY_E2E_RUN: run,
          AGENTPAY_E2E_SURFACE: 'demo',
          LOOP: `http://127.0.0.1:${port}/`,
        },
      },
    );
    expect(stdout).toContain('loop 200 200');
    expect(stdout).toContain(
      'external: NET_TRIPWIRE: refused GET https://example.com: e2e actors reach loopback only',
    );
    expect(stderr).toContain('NET_TRIPWIRE: refused GET https://example.com');
    const net = JSON.parse(readFileSync(join(run, 'net.json'), 'utf8'));
    expect(net).toEqual(readNet(run));
    expect(net.hosts).toEqual(['127.0.0.1', 'example.com']);
    expect(net.origins).toEqual([`http://127.0.0.1:${port}`, 'https://example.com']);
    expect(net.refused).toEqual([
      expect.objectContaining({ origin: 'https://example.com', surface: 'demo' }),
    ]);
    const lines = readFileSync(join(run, 'net.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain('/v2/key');
  });
});

describe('isLoopbackHost', () => {
  it('accepts localhost, 127/8 and ::1 only', () => {
    for (const h of ['localhost', 'api.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
      expect(isLoopbackHost(h)).toBe(true);
    }
    for (const h of [
      'mainnet.base.org',
      '10.0.0.1',
      '0.0.0.0',
      '128.0.0.1',
      '::2',
      'localhost.evil.com',
    ]) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });
});
