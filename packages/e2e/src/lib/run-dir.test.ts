import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRunDir, latestRunDir, repointLatest, runDir, runStamp } from './run-dir.ts';

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'e2e-run-dir-'));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('run dirs', () => {
  it('stamps YYYYMMDD-HHMMSS in UTC', () => {
    expect(runStamp(new Date('2026-11-05T23:31:07.123Z'))).toBe('20261105-233107');
  });

  it('creates <stamp>-<rand> under the base', () => {
    const dir = createRunDir(base, new Date('2026-11-05T23:31:07Z'));
    expect(dir).toMatch(/\/20261105-233107-[0-9a-f]{6}$/);
    expect(existsSync(dir)).toBe(true);
  });

  it('repoints latest with a relative symlink, and refuses a run dir outside the base', () => {
    const a = createRunDir(base);
    const b = createRunDir(base);
    expect(repointLatest(a, base)).toBe(true);
    expect(repointLatest(b, base)).toBe(true);
    expect(readlinkSync(join(base, 'latest'))).toBe(b.split('/').pop());
    expect(latestRunDir(base)).toBe(b);

    const elsewhere = mkdtempSync(join(tmpdir(), 'e2e-elsewhere-'));
    try {
      expect(repointLatest(elsewhere, base)).toBe(false);
      expect(latestRunDir(base)).toBe(b);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    expect(readdirSync(base).filter((n) => n.startsWith('.latest'))).toEqual([]);
  });

  it('moves a real directory squatting on latest aside instead of deleting it', () => {
    mkdirSync(join(base, 'latest'));
    writeFileSync(join(base, 'latest', 'keep.txt'), 'x');
    const run = createRunDir(base);
    repointLatest(run, base);
    expect(lstatSync(join(base, 'latest')).isSymbolicLink()).toBe(true);
    const stale = readdirSync(base).find((n) => n.startsWith('latest.stale-'));
    expect(stale && existsSync(join(base, stale, 'keep.txt'))).toBe(true);
  });

  it('reads a pointer file, and treats a dangling latest as none', () => {
    const run = createRunDir(base);
    writeFileSync(join(base, 'latest'), `${run}\n`);
    expect(latestRunDir(base)).toBe(run);
    rmSync(join(base, 'latest'));
    symlinkSync('gone', join(base, 'latest'));
    expect(latestRunDir(base)).toBeNull();
  });

  it('resolves AGENTPAY_E2E_RUN first, then latest, then <base>/local', () => {
    const explicit = join(base, 'explicit');
    expect(runDir({ AGENTPAY_E2E_RUN: explicit }, base)).toBe(explicit);
    expect(existsSync(explicit)).toBe(true);
    expect(runDir({}, base)).toBe(join(base, 'local'));
    const run = createRunDir(base);
    repointLatest(run, base);
    expect(runDir({}, base)).toBe(run);
  });
});
