import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runKeyringChild } from './keyring-child.ts';

/**
 * The keychain helper child keeps its own deadline: a store call that blocks its thread for good
 * (as `@napi-rs/keyring`'s Secret Service connection can) cannot keep it alive past the parent's
 * timeout, whether or not the parent is still there to kill it. The store is a stand-in whose
 * constructor notes the helper's pid and then blocks the thread; nothing reaches an OS store.
 */

let root: string;
const parents = new Set<ChildProcess>();
const helpers = new Set<number>();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-keyring-child-'));
});

afterAll(() => {
  for (const parent of parents) parent.kill('SIGKILL');
  for (const pid of helpers) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

/** A store module whose constructor writes the process's pid to `pidFile`, then blocks for good. */
function blockingStore(pidFile: string): string {
  const path = join(root, 'blocking-store.mjs');
  writeFileSync(
    path,
    [
      "import { writeFileSync } from 'node:fs';",
      "const pidFile = new URL(import.meta.url).searchParams.get('pid');",
      'export class AsyncEntry {',
      '  constructor() {',
      '    writeFileSync(pidFile, String(process.pid));',
      '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
      '  }',
      '}',
    ].join('\n'),
  );
  const url = pathToFileURL(path);
  url.searchParams.set('pid', pidFile);
  return url.href;
}

/**
 * Whether `pid` is still a running process: false once it is gone, or a zombie no one has reaped
 * yet (an orphan's reaper, in a container, may never reap it).
 */
function running(pid: number): boolean {
  const proc = `/proc/${pid}/stat`;
  if (existsSync('/proc/self/stat')) {
    try {
      const stat = readFileSync(proc, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    } catch {
      return false;
    }
  }
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const state = ps.stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

/** Resolves once `test` holds, polling every 10 ms; answers false if `ms` passes first. */
async function until(test: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

describe('the keychain helper child and its deadline', () => {
  it('a store that blocks, the parent alive: answered as no answer in time, the helper gone', async () => {
    const pidFile = join(root, 'alive.pid');
    const started = Date.now();
    const answer = await runKeyringChild(
      { module: blockingStore(pidFile), service: 's', account: 'a', op: 'get', bytes: 32 },
      500,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(answer).toMatchObject({ ok: false, stage: 'timeout', why: 'no answer within 500 ms' });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    helpers.add(pid);
    expect(await until(() => !running(pid), 1_000)).toBe(true);
  }, 20_000);

  it('a store that blocks, the parent killed before its timer: the helper ends itself at it', async () => {
    const pidFile = join(root, 'orphan.pid');
    const timeoutMs = 1_500;
    const script = join(root, 'parent.mjs');
    const childUrl = new URL('./keyring-child.ts', import.meta.url).href;
    writeFileSync(
      script,
      [
        `const { runKeyringChild } = await import(${JSON.stringify(childUrl)});`,
        'const [module, timeout] = process.argv.slice(2);',
        "await runKeyringChild({ module, service: 's', account: 'a', op: 'get', bytes: 32 }, Number(timeout));",
      ].join('\n'),
    );
    const startedAt = Date.now();
    const parent = spawn(process.execPath, [script, blockingStore(pidFile), String(timeoutMs)], {
      stdio: 'ignore',
    });
    parents.add(parent);
    const exited = new Promise<void>((resolve) => parent.once('exit', () => resolve()));
    // The helper is inside the store's call, its thread blocked.
    expect(
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 10_000),
    ).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    helpers.add(pid);
    // The parent dies before its timer can kill the helper (as one a signal ends does).
    expect(Date.now() - startedAt).toBeLessThan(timeoutMs);
    parent.kill('SIGKILL');
    await exited;
    parents.delete(parent);
    expect(running(pid)).toBe(true);
    // Gone by the parent's deadline, give or take the helper's own start.
    const gone = await until(() => !running(pid), timeoutMs + 1_000 - (Date.now() - startedAt));
    expect(gone, 'the helper outlived its deadline by 1 s').toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(timeoutMs - 100);
  }, 20_000);
});
