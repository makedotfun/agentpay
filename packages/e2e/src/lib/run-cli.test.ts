// The orchestrator's argument contract. A full pass runs here only under --run-dir in a temp dir,
// with surfaces that skip before they spawn anything: a real pass repoints .tmp/e2e/latest,
// which belongs to `pnpm e2e`.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SURFACES } from '../manifest.ts';
import { latestRunDir } from './run-dir.ts';
import type { SummaryDoc } from './summary.ts';

const RUN = fileURLToPath(new URL('../run.ts', import.meta.url));

interface Cli {
  code: number;
  stdout: string;
  stderr: string;
}

async function cliWith(env: NodeJS.ProcessEnv, args: string[]): Promise<Cli> {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [RUN, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

async function cli(...args: string[]): Promise<Cli> {
  return cliWith(process.env, args);
}

describe('pnpm e2e arguments', () => {
  it('--list prints every surface in run order with what it proves', async () => {
    const r = await cli('--list');
    expect(r.code).toBe(0);
    const names = r.stdout
      .trim()
      .split('\n')
      .map((l) => l.split(/\s+/)[0]);
    expect(names).toEqual(SURFACES.map((s) => s.name));
    expect(names.slice(0, 2)).toEqual(['unit', 'fork-ready']);
    expect(r.stdout).toMatch(/^fork-ready\s+chain, block, code-hash pins/m);
  });

  it('refuses an unknown surface name, listing the known ones', async () => {
    const r = await cli('--only', 'unit,nope');
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^unknown surface: nope; known: unit, fork-ready, /);
    expect(r.stdout).toBe('');
  });

  it('refuses an unknown flag with the usage line', async () => {
    const r = await cli('--frobnicate');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('usage: pnpm e2e [--only a,b]');
  });

  it('refuses an unknown --require name', async () => {
    const r = await cli('--require', 'fork-ready,nope');
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^unknown surface: nope; known: unit, fork-ready, /);
    expect(r.stdout).toBe('');
  });

  it('refuses a --require naming a surface --only leaves out: it would never run', async () => {
    const r = await cli('--only', 'fork-ready', '--require', 'fork-ready,sdk-pay');
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^--require names a surface --only leaves out: sdk-pay\n/);
    expect(r.stdout).toBe('');
  });

  it('refuses a --require that names no surface', async () => {
    const r = await cli('--require=,');
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^--require names no surface\nusage: /);
  });

  it('--require-ci requires every surface but cdp (CDP keys) and live-smoke (mainnet)', async () => {
    // --only cdp leaves out every CI surface, so the refusal lists them all, in run order
    const r = await cli('--only', 'cdp', '--require-ci');
    expect(r.code).toBe(2);
    const ci = SURFACES.map((s) => s.name).filter((n) => n !== 'cdp' && n !== 'live-smoke');
    expect(ci).toEqual(expect.arrayContaining(['unit', 'fork-ready', 'sdk-pay', 'consumer']));
    expect(r.stderr).toMatch(
      new RegExp(`^--require-ci names a surface --only leaves out: ${ci.join(', ')}\nusage: `),
    );
    expect(r.stdout).toBe('');
  });

  it('refuses two of --require, --require-all and --require-ci at once', async () => {
    for (const args of [
      ['--require', 'cdp', '--require-ci'],
      ['--require-all', '--require-ci'],
      ['--require', 'cdp', '--require-all'],
    ]) {
      const r = await cli(...args);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(
        /^--require, --require-all and --require-ci are alternatives: pass one\nusage: /,
      );
    }
  });
});

// cdp skips without its keys before it looks for anvil; live-smoke skips without
// --confirm-mainnet. Neither spawns anything, so a pass over both takes no fork and no network.
const CDP_SKIP = 'needs CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET';

describe('pnpm e2e --require', () => {
  let dir: string;
  let latest: string | null;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-run-cli-'));
    latest = latestRunDir();
  });
  afterEach(() => {
    expect(latestRunDir()).toBe(latest);
    rmSync(dir, { recursive: true, force: true });
  });

  function pass(...args: string[]): Promise<Cli> {
    const env = { ...process.env };
    for (const k of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET']) delete env[k];
    return cliWith(env, ['--only', 'cdp,live-smoke', '--no-build', '--run-dir', dir, ...args]);
  }

  function summary(): SummaryDoc {
    return JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as SummaryDoc;
  }

  it('a skip outside --require leaves the run green', { timeout: 30_000 }, async () => {
    const r = await pass();
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^SKIP cdp \\(\\d+ms\\): ${CDP_SKIP}$`, 'm'));
    expect(r.stdout).toMatch(/^SKIP live-smoke \(\d+ms\): /m);
    expect(r.stdout).not.toContain('REQUIRED SKIPPED');
    expect(summary().surfaces.cdp?.status).toBe('skip');
  });

  it('a required surface that skips fails the run, naming it and why', {
    timeout: 30_000,
  }, async () => {
    const r = await pass('--require', 'cdp');
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^required: cdp$/m);
    expect(r.stdout).toMatch(
      new RegExp(`^FAIL cdp \\(\\d+ms\\): required surface skipped: ${CDP_SKIP}$`, 'm'),
    );
    expect(r.stdout).toMatch(/^SKIP live-smoke \(\d+ms\): /m);
    expect(r.stdout).toMatch(new RegExp(`^REQUIRED SKIPPED: cdp \\(${CDP_SKIP}\\)$`, 'm'));
    const doc = summary();
    expect(doc.surfaces.cdp).toMatchObject({
      status: 'fail',
      reason: `required surface skipped: ${CDP_SKIP}`,
    });
    expect(doc.surfaces['live-smoke']?.status).toBe('skip');
  });

  it('--require-all requires every surface the pass runs', { timeout: 30_000 }, async () => {
    const r = await pass('--require-all');
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^FAIL cdp \(\d+ms\): required surface skipped: /m);
    expect(r.stdout).toMatch(/^FAIL live-smoke \(\d+ms\): required surface skipped: /m);
    expect(r.stdout).toMatch(/^REQUIRED SKIPPED: cdp \(.+\), live-smoke \(.+\)$/m);
  });
});

// A fork surface merges its custody checks into invariants.json; seeding the file stands in for
// one, so a pass of skips alone shows the gate.
describe('pnpm e2e custody gate', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-run-cli-custody-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function passWith(invariants: string): Promise<Cli & { summary: SummaryDoc }> {
    writeFileSync(join(dir, 'invariants.json'), invariants);
    const env = { ...process.env };
    for (const k of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET']) delete env[k];
    const r = await cliWith(env, ['--only', 'cdp,live-smoke', '--no-build', '--run-dir', dir]);
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as SummaryDoc;
    return { ...r, summary };
  }

  const VIOLATION = {
    surface: 'sdk-pay',
    block: '53746405',
    rule: 'payer-to-ezo',
    detail: 'Transfer(A 0xA → TREASURY 0xT) of 5 token 0xU in tx 0x1',
  };

  it('fails a run whose invariants.json holds a violation, printing each', {
    timeout: 30_000,
  }, async () => {
    const r = await passWith(
      JSON.stringify({
        ok: false,
        violations: [VIOLATION, { ...VIOLATION, surface: 'relay', block: '53746411' }],
        checks: [],
      }),
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^SKIP cdp \(\d+ms\): /m);
    expect(r.stdout).toContain(
      [
        'CUSTODY VIOLATED (invariants.json):',
        `  sdk-pay block 53746405 payer-to-ezo: ${VIOLATION.detail}`,
        `  relay block 53746411 payer-to-ezo: ${VIOLATION.detail}`,
      ].join('\n'),
    );
    expect(r.summary.custody).toEqual({ file: 'invariants.json', ok: false, violations: 2 });
  });

  it('passes a run whose custody held', { timeout: 30_000 }, async () => {
    const r = await passWith(JSON.stringify({ ok: true, violations: [], checks: [] }));
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain('CUSTODY');
    expect(r.summary.custody).toEqual({ file: 'invariants.json', ok: true, violations: 0 });
  });

  it('fails a torn invariants.json, and a verdict that lists no violation', {
    timeout: 30_000,
  }, async () => {
    const torn = await passWith('{torn');
    expect(torn.code).toBe(1);
    expect(torn.stdout).toMatch(
      /^CUSTODY VIOLATED \(invariants\.json\):\n {2}invariants\.json is not valid JSON$/m,
    );
    const counted = await passWith(JSON.stringify({ ok: false, violations: 3 }));
    expect(counted.code).toBe(1);
    expect(counted.stdout).toMatch(/^ {2}ok false, violations 3, none listed$/m);
  });

  // A pass of a custody surface needs a fork, so outcome.test.ts holds the failing side; here an
  // anvil that answers no version skips two of them before they spawn.
  it('owes no custody check for a custody surface that skipped', { timeout: 30_000 }, async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'anvil'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
    const r = await cliWith(env, ['--only', 'sdk-pay,relay', '--no-build', '--run-dir', dir]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^SKIP sdk-pay \(\d+ms\): anvil 1\.7\.1 not on PATH$/m);
    expect(r.stdout).toMatch(/^SKIP relay \(\d+ms\): anvil 1\.7\.1 not on PATH$/m);
    expect(r.stdout).not.toMatch(/CUSTODY|custody check/);
    expect(existsSync(join(dir, 'invariants.json'))).toBe(false);
  });
});
