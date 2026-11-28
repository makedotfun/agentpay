import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { poll } from './poll.ts';
import {
  findSurvivors,
  killSurvivors,
  killTree,
  parseElapsed,
  processTable,
  readPidRecords,
  spawnHidden,
  treeOf,
} from './spawn.ts';

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'e2e-spawn-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

const alive = (pid: number): boolean => processTable().some((r) => r.pid === pid);

describe('spawnHidden', () => {
  it('logs stdout and stderr to the run dir and records the pid', async () => {
    const h = spawnHidden('sh', ['-c', 'echo out; echo err >&2'], {
      run,
      log: 'x.log',
      label: 'echoer',
      surface: 'unit',
    });
    expect(await h.exited).toEqual({ code: 0, signal: null });
    const log = readFileSync(join(run, 'x.log'), 'utf8');
    expect(log).toMatch(
      /^\[spawn [^\]]+\] echoer: sh -c echo out; echo err >&2\nout\nerr\n\[exit /,
    );
    expect(readPidRecords(run)).toEqual([
      expect.objectContaining({ pid: h.pid, label: 'echoer', surface: 'unit', log: 'x.log' }),
    ]);
    expect(h.exitInfo()).toEqual({ code: 0, signal: null });
  });

  it('redacts secrets from the log and pids.jsonl', async () => {
    const h = spawnHidden('sh', ['-c', 'echo url=https://rpc.example/v2/SECRET123'], {
      run,
      log: 'r.log',
      redact: ['https://rpc.example/v2/SECRET123'],
    });
    await h.exited;
    const log = readFileSync(join(run, 'r.log'), 'utf8');
    expect(log).toContain('url=<redacted>');
    expect(log).not.toContain('SECRET123');
    expect(readFileSync(join(run, 'pids.jsonl'), 'utf8')).not.toContain('SECRET123');
  });

  it('throws when the command cannot start', () => {
    expect(() => spawnHidden('/nonexistent/agentpay-e2e-bin', [], { run, log: 'n.log' })).toThrow(
      /could not spawn/,
    );
  });
});

describe('killTree', () => {
  it('stops a tree gracefully with its signal', async () => {
    const h = spawnHidden('sleep', ['30'], { run, log: 's.log' });
    expect(await h.stop(5_000)).toEqual({ graceful: true, killed: [] });
    expect((await h.exited).signal).toBe('SIGTERM');
  });

  it('escalates to SIGKILL for members that ignore the signal', async () => {
    const h = spawnHidden('sh', ['-c', 'trap "" TERM; sleep 30 & wait'], { run, log: 'k.log' });
    await poll(
      () => treeOf(h.pid, processTable()).length,
      (n) => n >= 2,
      { what: 'sh and its sleep', timeoutMs: 5_000 },
    );
    const result = await killTree(h, { graceMs: 300 });
    expect(result.graceful).toBe(false);
    expect(result.killed).toContain(h.pid);
    expect(alive(h.pid)).toBe(false);
  });
});

describe('survivors', () => {
  it('finds a process left running in a spawned group, and kills it', async () => {
    const h = spawnHidden('sh', ['-c', 'sleep 30 & echo $!'], {
      run,
      log: 'o.log',
      surface: 'demo',
    });
    await h.exited;
    const orphan = Number(/^\d+$/m.exec(readFileSync(join(run, 'o.log'), 'utf8'))?.[0]);
    const found = findSurvivors(run, (rec) => rec.surface === 'demo');
    expect(found.map((s) => s.pid)).toEqual([orphan]);
    expect(found[0]?.command).toMatch(/sleep 30/);
    expect(findSurvivors(run, (rec) => rec.surface === 'other')).toEqual([]);
    expect(killSurvivors(found)).toEqual([orphan]);
    await poll(
      () => alive(orphan),
      (v) => !v,
      { what: 'the orphan to die', timeoutMs: 5_000 },
    );
    expect(findSurvivors(run)).toEqual([]);
  });
});

describe('process table helpers', () => {
  it('parses ps etime', () => {
    expect(parseElapsed('00:05')).toBe(5);
    expect(parseElapsed('01:02:03')).toBe(3723);
    expect(parseElapsed('2-01:00:00')).toBe(2 * 86_400 + 3_600);
  });

  it('collects a root, its group and its descendants', () => {
    const row = (pid: number, ppid: number, pgid: number) => ({
      pid,
      ppid,
      pgid,
      elapsedS: 1,
      command: 'x',
    });
    const table = [
      row(10, 1, 10),
      row(11, 10, 10),
      row(12, 11, 99),
      row(13, 1, 10),
      row(20, 1, 20),
    ];
    expect(
      treeOf(10, table)
        .map((r) => r.pid)
        .sort(),
    ).toEqual([10, 11, 12, 13]);
  });
});
