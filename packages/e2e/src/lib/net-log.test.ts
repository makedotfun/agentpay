// net.json names each phase: an install phase may reach a registry, the runtime is loopback only,
// and the orchestrator fails a run whose runtime left loopback.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendNet,
  isInstallPhase,
  NET_FILE,
  type NetEntry,
  NO_PHASE,
  offLoopback,
  readNet,
  writeNet,
} from './net-log.ts';
import type { SummaryDoc } from './summary.ts';

const RUN = fileURLToPath(new URL('../run.ts', import.meta.url));
const REGISTRY = 'https://registry.npmjs.org';

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'e2e-net-log-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

function row(surface: string | null, origin: string, allowed = true): NetEntry {
  return {
    at: '2026-11-06T00:00:00.000Z',
    pid: 1,
    surface,
    origin,
    host: new URL(origin).hostname,
    allowed,
  };
}

describe('readNet phases', () => {
  it('files install rows under their phase and keeps their hosts out of runtimeHosts', () => {
    appendNet(run, row('fork-ready', 'http://127.0.0.1:8545'));
    appendNet(run, row('consumer:install', REGISTRY));
    appendNet(run, row('consumer:run', 'http://127.0.0.1:8545'));
    appendNet(run, row('consumer:run', 'http://127.0.0.1:9000'));
    const net = readNet(run);
    expect(net.hosts).toEqual(['127.0.0.1', 'registry.npmjs.org']);
    expect(net.origins).toEqual([
      'http://127.0.0.1:8545',
      'http://127.0.0.1:9000',
      'https://registry.npmjs.org',
    ]);
    expect(net.phases).toEqual({
      'consumer:install': { hosts: ['registry.npmjs.org'], origins: [REGISTRY] },
      'consumer:run': {
        hosts: ['127.0.0.1'],
        origins: ['http://127.0.0.1:8545', 'http://127.0.0.1:9000'],
      },
      'fork-ready': { hosts: ['127.0.0.1'], origins: ['http://127.0.0.1:8545'] },
    });
    expect(net.runtimeHosts).toEqual(['127.0.0.1']);
    expect(net.refused).toEqual([]);
    expect(offLoopback(net)).toEqual([]);
  });

  it('keeps a non-loopback host a runtime phase reached in runtimeHosts, naming the phases', () => {
    appendNet(run, row('consumer:install', REGISTRY));
    appendNet(run, row('consumer:run', REGISTRY));
    appendNet(run, row('sdk-pay', 'https://mainnet.base.org', false));
    appendNet(run, row(null, 'https://mainnet.base.org', false));
    const net = readNet(run);
    expect(net.runtimeHosts).toEqual(['mainnet.base.org', 'registry.npmjs.org']);
    expect(net.phases[NO_PHASE]).toEqual({
      hosts: ['mainnet.base.org'],
      origins: ['https://mainnet.base.org'],
    });
    expect(offLoopback(net)).toEqual([
      { host: 'mainnet.base.org', phases: [NO_PHASE, 'sdk-pay'] },
      { host: 'registry.npmjs.org', phases: ['consumer:run'] },
    ]);
    expect(net.refused.map((r) => r.surface)).toEqual(['sdk-pay', null]);
  });

  it('only a label ending in :install is an install phase', () => {
    expect(isInstallPhase('consumer:install')).toBe(true);
    expect(isInstallPhase('install')).toBe(false);
    expect(isInstallPhase('consumer:installed')).toBe(false);
    expect(isInstallPhase('consumer:run')).toBe(false);
  });

  it('folds nothing to an empty summary, and writeNet writes the fold', () => {
    expect(readNet(run)).toEqual({
      hosts: [],
      origins: [],
      runtimeHosts: [],
      phases: {},
      refused: [],
    });
    appendNet(run, row('consumer:install', REGISTRY));
    const net = writeNet(run);
    expect(JSON.parse(readFileSync(join(run, NET_FILE), 'utf8'))).toEqual(net);
    expect(net.phases['consumer:install']?.hosts).toEqual(['registry.npmjs.org']);
  });
});

// cdp skips without its keys and live-smoke without --confirm-mainnet: the pass spawns nothing,
// so net.jsonl holds only the rows seeded here.
describe('pnpm e2e net gate', () => {
  async function pass(): Promise<{ code: number; stdout: string; summary: SummaryDoc }> {
    const env = { ...process.env };
    for (const k of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET']) delete env[k];
    const args = [RUN, '--only', 'cdp,live-smoke', '--no-build', '--run-dir', run];
    let code = 0;
    let stdout: string;
    try {
      ({ stdout } = await promisify(execFile)(process.execPath, args, { env }));
    } catch (err) {
      ({ code, stdout } = err as { code: number; stdout: string });
    }
    const summary = JSON.parse(readFileSync(join(run, 'summary.json'), 'utf8')) as SummaryDoc;
    return { code, stdout, summary };
  }

  it('passes a run whose only non-loopback host is an install phase', {
    timeout: 30_000,
  }, async () => {
    appendNet(run, row('consumer:install', REGISTRY));
    appendNet(run, row('consumer:run', 'http://127.0.0.1:8545'));
    const r = await pass();
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain('NET ');
    expect(r.summary.net.runtimeHosts).toEqual(['127.0.0.1']);
    expect(r.summary.net.phases['consumer:install']?.hosts).toEqual(['registry.npmjs.org']);
  });

  it('fails a run whose runtime reached a non-loopback host, naming the phase', {
    timeout: 30_000,
  }, async () => {
    appendNet(run, row('consumer:install', REGISTRY));
    appendNet(run, row('consumer:run', REGISTRY));
    const r = await pass();
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^NET NOT LOOPBACK: registry\.npmjs\.org \(by consumer:run\)$/m);
    expect(r.stdout).not.toContain('NET REFUSED');
    expect(r.summary.net.runtimeHosts).toEqual(['registry.npmjs.org']);
  });

  it('names what the tripwire refused', { timeout: 30_000 }, async () => {
    appendNet(run, row('sdk-pay', 'https://mainnet.base.org', false));
    appendNet(run, row('sdk-pay', 'https://mainnet.base.org', false));
    const r = await pass();
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^NET NOT LOOPBACK: mainnet\.base\.org \(by sdk-pay\)$/m);
    expect(r.stdout).toMatch(/^NET REFUSED: https:\/\/mainnet\.base\.org \(by sdk-pay\)$/m);
  });
});
