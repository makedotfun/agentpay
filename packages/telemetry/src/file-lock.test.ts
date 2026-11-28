import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  adoptFileLock,
  type LockWait,
  lockHolderOf,
  lockSelf,
  lockTextFor,
  lockTextOf,
  setLockSelf,
  takeFileLock,
  tryFileLock,
} from './file-lock.ts';
import { flushSpool } from './flush.ts';
import { INGEST_HEADER, INGEST_VERSION } from './post.ts';
import type { Envelope } from './schema.ts';
import { NO_HELD_KEYS } from './screen.ts';
import { spoolDir, telemetryDir, writeSpool } from './spool.ts';

/**
 * The one file lock every agentpay home's lock takes (`file-lock.ts`): a lock naming a process of
 * this host is held for as long as that process runs, however old; a gone one's is broken at once
 * (its pid runs nothing, or a process started after it, or is this process's own in a lock this
 * process does not hold); age judges only a lock naming no pid, another host's or another pid
 * namespace's, or text naming nobody. A live holder here is a process of its own (`liveHolder`),
 * never this one: a lock naming this process's pid that it does not hold is a gone holder's. One breaker at a time
 * (`<lock>.break`) reads the lock again, moves it aside and removes it only while it is the stale
 * lock just read; the next taker settles what a break that died part-way left aside. A wait's
 * refusal names the lock file and the pid and host in it.
 *
 * The helper's own rows, then the telemetry flusher's lock (`telemetry/flush.lock`, which never
 * waits), then one guard per lock that fails when that lock's owner stops taking it through the
 * helper. The rows of the other locks sit beside their owners (`packages/wallet/src/home-locks.test.ts`,
 * `packages/wallet/src/window-lock.test.ts`).
 */

/** A deadline these rows give a wait: the refusal is the same at any deadline. */
const WAIT_MS = 400;
/** Older than every age a lock judged by its age is broken at here. */
const OLD_MS = 120_000;

let dir: string;
/** Where the live holders' scripts and their own locks are, out of each row's directory. */
let holders: string;

beforeAll(() => {
  holders = mkdtempSync(join(tmpdir(), 'agentpay-file-lock-holders-'));
});

afterAll(() => {
  rmSync(holders, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-file-lock-'));
});

afterEach(() => {
  setLockSelf();
  rmSync(dir, { recursive: true, force: true });
});

/** A lock file as a holder leaves it, its mtime `ageMs` back. */
function lockOf(path: string, text: string, ageMs: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  const then = (Date.now() - ageMs) / 1000;
  utimesSync(path, then, then);
}

/** The files beside `path` that a stale-break moved aside. */
function asidesOf(path: string): string[] {
  const name = `${basename(path)}.`;
  return readdirSync(dirname(path)).filter((entry) => entry.startsWith(name));
}

/** A pid that ran and has ended. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid as number;
  await new Promise<void>((done) => child.once('exit', () => done()));
  return pid;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('it did not refuse');
}

/** What a running holder of this host's refusal says, for `path` held by `pid`. */
function heldHere(path: string, pid: number): string[] {
  return [
    `by pid ${pid} on host ${hostname()}, which is running`,
    `if pid ${pid} is not an agentpay process`,
    `remove ${path}`,
  ];
}

interface ChildLine {
  [key: string]: unknown;
}

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

/**
 * Runs `node <args>` and answers the first JSON line it prints, which may come before it ends; one
 * that ends before a line throws how it ended and what it printed.
 */
function nodeLine(args: string[]): Promise<ChildLine> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    let err = '';
    let answered = false;
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const end = out.indexOf('\n');
      if (end === -1 || answered) return;
      answered = true;
      done(JSON.parse(out.slice(0, end)) as ChildLine);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on('close', (code, signal) => {
      if (!answered) {
        const how = `node exited ${code ?? signal} with no answer`;
        fail(new Error(`${how}; stdout: ${out}; stderr: ${err}`));
      }
    });
  });
}

/** An instant far enough ahead for every process started now to be waiting for it. */
const together = (): string => String(Date.now() + 1_500);

const HELPER_URL = new URL('./file-lock.ts', import.meta.url).href;

/**
 * A live holder in a process of its own: it takes a lock of its own through the helper and holds it
 * until the row ends; answers its pid and the text its lock holds (its pid, host, start and pid
 * namespace), for a row to write where it needs a live holder's lock.
 */
async function liveHolder(): Promise<{ pid: number; text: string }> {
  const script = join(holders, 'hold.mjs');
  writeFileSync(
    script,
    [
      `const { tryFileLock } = await import(${JSON.stringify(HELPER_URL)});`,
      'const held = tryFileLock(process.argv[2], { staleMs: 10000 });',
      "process.stdout.write(JSON.stringify({ took: held !== undefined, pid: process.pid }) + '\\n');",
      'setInterval(() => {}, 60000);',
    ].join('\n'),
  );
  const path = join(holders, `${randomUUID()}.lock`);
  const line = await nodeLine([script, path]);
  if (line.took !== true) throw new Error(`the live holder did not take ${path}`);
  return { pid: Number(line.pid), text: readFileSync(path, 'utf8') };
}

/**
 * The same lock text naming a start before the one it records: what a holder whose pid another
 * process took since left (on Linux any other start is another process; elsewhere the start is
 * whole seconds, and an hour earlier is no rounding).
 */
function startedEarlier(text: string): string {
  const [, kind, value] = /start=(proc|wall):(\d+)/.exec(text) ?? [];
  if (kind === undefined || value === undefined) throw new Error(`no start in ${text}`);
  const earlier = Number(value) - (kind === 'wall' ? 3_600 : 1);
  return text.replace(`start=${kind}:${value}`, `start=${kind}:${earlier}`);
}

// ---------------------------------------------------------------------------------------------

describe('the lock helper', () => {
  const rule = { staleMs: 10_000 };
  const wait = (path: string): LockWait => ({
    ...rule,
    waitMs: WAIT_MS,
    refuse: ({ words }) => new Error(`${path} held ${words}`),
  });

  it('holds a live holder’s lock of this host however old, its true start in it: the wait runs out naming the file, the pid and the host', async () => {
    const path = join(dir, 'a.lock');
    const holder = await liveHolder();
    expect(lockHolderOf(holder.text)?.start).toMatch(/^(proc|wall):\d+$/);
    lockOf(path, holder.text, OLD_MS);
    const begun = Date.now();
    const refused = await rejection(takeFileLock(path, wait(path)));
    expect(Date.now() - begun).toBeGreaterThanOrEqual(WAIT_MS);
    for (const words of heldHere(path, holder.pid)) expect(refused.message).toContain(words);
    expect(readFileSync(path, 'utf8')).toBe(holder.text);
    expect(asidesOf(path)).toEqual([]);
  }, 30_000);

  it('breaks at once a lock of this host whose pid is gone, however new', async () => {
    const path = join(dir, 'a.lock');
    lockOf(path, `${await deadPid()} ${hostname()}\n`, 0);
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    expect(readFileSync(path, 'utf8')).toBe(lockTextOf());
    held?.release();
    expect(existsSync(path)).toBe(false);
    expect(asidesOf(path)).toEqual([]);
  });

  it('breaks at once a dead holder’s lock whose pid runs again: the process there started after the one the lock records', async () => {
    const path = join(dir, 'a.lock');
    const holder = await liveHolder();
    lockOf(path, startedEarlier(holder.text), 0);
    const begun = Date.now();
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    expect(Date.now() - begun).toBeLessThan(WAIT_MS);
    held?.release();
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  it.each([
    ['as this release writes it', () => lockTextOf()],
    ['as an earlier release wrote it', () => `${process.pid} ${hostname()}\n`],
  ])(
    'breaks at once a lock naming this process’s own pid that this process does not hold (a restarted wallet that is pid 1 again), %s',
    (_, text) => {
      const path = join(dir, 'a.lock');
      lockOf(path, text(), 0);
      const held = tryFileLock(path, rule);
      expect(held).toBeDefined();
      held?.release();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('holds a lock this process holds against its own next take, and the refusal never asks whether its own pid is an agentpay process', async () => {
    const path = join(dir, 'a.lock');
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    expect(tryFileLock(path, rule)).toBeUndefined();
    const refused = await rejection(takeFileLock(path, wait(path)));
    expect(refused.message).toContain(
      `by pid ${process.pid} on host ${hostname()}, which is this process's own pid`,
    );
    expect(refused.message).not.toContain('is not an agentpay process');
    held?.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('reads a lock naming no start as before: held for as long as its pid runs, however old', async () => {
    const path = join(dir, 'a.lock');
    const { pid } = await liveHolder();
    const earlier = `${pid} ${hostname()}\n`;
    lockOf(path, earlier, OLD_MS);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(earlier);
    // A start of a form this release does not know is no start.
    const unknown = `${pid} ${hostname()} start=boot:1\n`;
    lockOf(path, unknown, OLD_MS);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(unknown);
  }, 30_000);

  it('judges by its age a lock of another pid namespace under this hostname, and by its holder one of the same namespace', async () => {
    const path = join(dir, 'a.lock');
    const own = lockSelf();
    // This process as one in a namespace of its own; a container beside it shares the home.
    setLockSelf({ ...own, pidns: '4026532001' });
    const dead = await deadPid();
    const beside = `${dead} ${hostname()} pidns=4026532002\n`;
    lockOf(path, beside, 1_000);
    // Its pid runs nothing here, as no pid of another namespace does: held while it is fresh.
    expect(tryFileLock(path, rule)).toBeUndefined();
    const refused = await rejection(takeFileLock(path, wait(path)));
    expect(refused.message).toContain(
      `by pid ${dead} on host ${hostname()} in another pid namespace`,
    );
    expect(refused.message).toContain(`remove ${path} if no agentpay there is running as pid`);
    expect(readFileSync(path, 'utf8')).toBe(beside);
    lockOf(path, beside, 20_000);
    const broken = tryFileLock(path, rule);
    expect(broken).toBeDefined();
    expect(readFileSync(path, 'utf8')).toContain(' pidns=4026532001');
    broken?.release();
    // The same namespace: of this host, and a gone pid's lock is broken at once.
    lockOf(path, `${dead} ${hostname()} pidns=4026532001\n`, 0);
    const same = tryFileLock(path, rule);
    expect(same).toBeDefined();
    same?.release();
    // A start read another way than this system reads one is another system's too.
    const otherKind = own.start?.startsWith('proc:') === true ? 'wall' : 'proc';
    lockOf(path, `${dead} ${hostname()} start=${otherKind}:1\n`, 1_000);
    expect(tryFileLock(path, rule)).toBeUndefined();
    // Where this process names no namespace, a lock naming one is judged by its holder.
    setLockSelf({ ...(own.start === undefined ? {} : { start: own.start }) });
    lockOf(path, beside, 0);
    const unnamed = tryFileLock(path, rule);
    expect(unnamed).toBeDefined();
    unnamed?.release();
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  it('writes its holder as a process: pid, host, start, and the pid namespace where the system has one', () => {
    const text = lockTextOf();
    const holder = lockHolderOf(text);
    expect(holder).toMatchObject({ pid: process.pid, host: hostname() });
    if (process.platform === 'linux') {
      expect(text).toMatch(/^\d+ \S+ start=proc:\d+ pidns=\d+\n$/);
    } else {
      expect(text).toMatch(/^\d+ \S+ start=wall:\d+\n$/);
    }
    expect(lockHolderOf('12 h start=proc:5 pidns=7\n')).toEqual({
      pid: 12,
      host: 'h',
      start: 'proc:5',
      pidns: '7',
    });
    expect(lockHolderOf('12 h start=x:5 pidns=y\n')).toEqual({ pid: 12, host: 'h' });
    expect(lockHolderOf('12 h\n')).toEqual({ pid: 12, host: 'h' });
  });

  it('says the text of a lock for a child it started: its pid, this host, its start as this system reads one, this pid namespace', async () => {
    const startedAt = Date.now();
    const live = await liveHolder();
    const text = lockTextFor(live.pid, startedAt);
    expect(lockHolderOf(text)).toMatchObject({ pid: live.pid, host: hostname() });
    if (process.platform === 'linux') {
      // Read from the system's own record of it: what the child writes of itself.
      expect(text).toBe(live.text);
    } else {
      const start = Math.floor(startedAt / 1000);
      expect(text).toBe(`${live.pid} ${hostname()} start=wall:${start}\n`);
    }
    // Written for that child, the lock is held while the child runs, however old.
    const path = join(dir, 'a.lock');
    lockOf(path, text, OLD_MS);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(text);
  }, 30_000);

  it('takes up a lock naming this process as its own, and none naming another', async () => {
    const path = join(dir, 'a.lock');
    expect(adoptFileLock(path)).toBeUndefined();
    const other = `${await deadPid()} ${hostname()}\n`;
    lockOf(path, other, 0);
    expect(adoptFileLock(path)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(other);
    // Made for this process by another (a handover): held from here, never made anew.
    lockOf(path, `${process.pid} ${hostname()}\n`, 0);
    const before = statSync(path).ino;
    const adopted = adoptFileLock(path);
    expect(adopted).toBeDefined();
    expect(statSync(path).ino).toBe(before);
    expect(readFileSync(path, 'utf8')).toBe(lockTextOf());
    // Its own now: its next take waits on it rather than breaking it.
    expect(tryFileLock(path, rule)).toBeUndefined();
    adopted?.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['a lock of another host', `${process.pid} not-${hostname()}\n`],
    ['a lock naming no pid yet', ''],
    ['a lock whose text names nobody', 'not a holder\n'],
  ])('judges %s by its age alone', (_, text) => {
    const path = join(dir, 'a.lock');
    lockOf(path, text, 1_000);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(text);
    lockOf(path, text, 20_000);
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    held?.release();
    expect(asidesOf(path)).toEqual([]);
  });

  it('names another host’s holder and what the owner can do', async () => {
    const path = join(dir, 'a.lock');
    const host = `not-${hostname()}`;
    lockOf(path, `${process.pid} ${host}\n`, 0);
    const refused = await rejection(takeFileLock(path, wait(path)));
    expect(refused.message).toContain(`by pid ${process.pid} on host ${host}; try again`);
    expect(refused.message).toContain(
      `remove ${path} if no agentpay on ${host} is running as pid ${process.pid}`,
    );
    lockOf(path, '', 0);
    expect((await rejection(takeFileLock(path, wait(path)))).message).toContain(
      'by a process that names no pid in it',
    );
  });

  it('reads a lone pid as this host’s only where the lock says an earlier release wrote it so', async () => {
    expect(lockHolderOf('123\n')).toBeUndefined();
    expect(lockHolderOf('123\n', true)).toEqual({ pid: 123, host: hostname() });
    expect(lockHolderOf('0 h\n')).toBeUndefined();
    const path = join(dir, 'a.lock');
    lockOf(path, `${await deadPid()}\n`, 0);
    expect(tryFileLock(path, rule)).toBeUndefined();
    const held = tryFileLock(path, { ...rule, barePid: true });
    expect(held).toBeDefined();
    held?.release();
    const { pid } = await liveHolder();
    lockOf(path, `${pid}\n`, OLD_MS);
    expect(tryFileLock(path, { ...rule, barePid: true })).toBeUndefined();
  }, 30_000);

  it('releases only its own lock: one broken and taken since is its new holder’s', () => {
    const path = join(dir, 'a.lock');
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    // Taken from it as a break would (this process holds it, so only by hand) and made anew.
    renameSync(path, join(dir, 'gone'));
    const theirs = `${process.pid} not-${hostname()}\n`;
    writeFileSync(path, theirs);
    held?.release();
    held?.release();
    expect(readFileSync(path, 'utf8')).toBe(theirs);
  });

  it('puts back a live holder’s lock a dead breaker left aside, and holds nothing itself', async () => {
    const path = join(dir, 'a.lock');
    const holder = await liveHolder();
    // A breaker moved this live lock aside and died before putting it back.
    lockOf(join(dir, `a.lock.${randomUUID()}`), holder.text, 0);
    expect(existsSync(path)).toBe(false);
    const refused = await rejection(takeFileLock(path, wait(path)));
    expect(refused.message).toContain(`by pid ${holder.pid} on host ${hostname()}`);
    expect(readFileSync(path, 'utf8')).toBe(holder.text);
    expect(asidesOf(path)).toEqual([]);
  }, 30_000);

  it('drops a gone holder’s lock a dead breaker left aside, and takes the lock at once', async () => {
    const path = join(dir, 'a.lock');
    lockOf(join(dir, `a.lock.${randomUUID()}`), `${await deadPid()} ${hostname()}\n`, 0);
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    held?.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('breaks one stale lock at a time: a live breaker’s break lock holds the break off, a dead one’s is removed', async () => {
    const path = join(dir, 'a.lock');
    lockOf(path, `${await deadPid()} ${hostname()}\n`, 0);
    const breaking = `${path}.break`;
    lockOf(breaking, (await liveHolder()).text, OLD_MS);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(existsSync(path)).toBe(true);
    expect(existsSync(breaking)).toBe(true);
    // A breaker that died mid-break: its break lock goes at this try, the stale lock at the next.
    lockOf(breaking, `${await deadPid()} ${hostname()}\n`, 0);
    expect(tryFileLock(path, rule)).toBeUndefined();
    expect(existsSync(breaking)).toBe(false);
    const held = tryFileLock(path, rule);
    expect(held).toBeDefined();
    held?.release();
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  it('leaves alone a file beside the lock that no break made', () => {
    const path = join(dir, 'a.lock');
    writeFileSync(join(dir, 'a.lock.bak'), 'not a lock\n');
    tryFileLock(path, rule)?.release();
    expect(readdirSync(dir)).toEqual(['a.lock.bak']);
  });

  it('two breakers of one dead holder’s lock, in processes of their own, end with exactly one holder', async () => {
    const path = join(dir, 'a.lock');
    const script = join(dir, 'try-once.mjs');
    writeFileSync(
      script,
      [
        `const { tryFileLock } = await import(${JSON.stringify(new URL('./file-lock.ts', import.meta.url).href)});`,
        "import { existsSync } from 'node:fs';",
        'const [path, start, done] = process.argv.slice(2);',
        'while (Date.now() < Number(start)) await new Promise((next) => setTimeout(next, 1));',
        'const held = tryFileLock(path, { staleMs: 10000 });',
        "process.stdout.write(JSON.stringify({ took: held !== undefined }) + '\\n');",
        // Held until every try has answered, so no try finds it gone rather than held.
        'const until = Date.now() + 20000;',
        'while (held !== undefined && !existsSync(done) && Date.now() < until) {',
        '  await new Promise((next) => setTimeout(next, 10));',
        '}',
        'held?.release();',
      ].join('\n'),
    );
    for (let round = 0; round < 3; round += 1) {
      lockOf(path, `${await deadPid()} ${hostname()}\n`, 0);
      const start = together();
      const done = join(dir, `answered-${round}`);
      const lines = await Promise.all(
        Array.from({ length: 6 }, () => nodeLine([script, path, start, done])),
      );
      expect(lines.filter((line) => line.took === true)).toHaveLength(1);
      writeFileSync(done, '');
      for (let tries = 0; existsSync(path) && tries < 500; tries += 1) {
        await new Promise((next) => setTimeout(next, 10));
      }
      expect(existsSync(path)).toBe(false);
      expect(asidesOf(path)).toEqual([]);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------

describe('the telemetry flusher’s lock', () => {
  const NOW = Date.now();
  const ENVELOPE: Envelope = {
    v: 2,
    install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
    surface: 'cli',
    app: { version: '1.4.0' },
    runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
  };
  const VERB = JSON.stringify({
    type: 'cli.verb',
    id: '019ab000-0000-7e3f-8a4b-0000008f9a0b',
    at: new Date(NOW).toISOString(),
    invocation: '7c1f0e2d-0000-4596-8877-000000332211',
    verb: 'sign-transaction',
    exit: 0,
    code: 'signed',
    ms: 12,
  });
  const home = () => join(dir, 'home');
  const lockPath = () => join(telemetryDir(home()), 'flush.lock');
  const keys = { matcher: NO_HELD_KEYS, screen: async (): Promise<readonly unknown[]> => [] };
  const body = (pid: number) => `${pid} ${hostname()}\n`;

  /** One spooled file; a flusher that took the lock marks it screened. */
  function spoolOne(): string {
    const name = writeSpool(home(), ENVELOPE, [VERB], NOW, { makeHome: true });
    if (name === undefined) throw new Error('nothing spooled');
    return name;
  }
  const spooled = () => readdirSync(spoolDir(home())).sort();
  const flushOnce = () =>
    flushSpool({ ...keys, home: home(), endpoint: undefined, now: () => NOW });

  it('leaves a live flusher’s lock of this host older than the old stale age, and does nothing', async () => {
    const name = spoolOne();
    const { text: holder } = await liveHolder();
    lockOf(lockPath(), holder, OLD_MS);
    await expect(flushOnce()).resolves.toMatchObject({ posted: 0, batches: 0, kept: 0 });
    expect(spooled()).toEqual([name]);
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder);
  }, 30_000);

  it('breaks a dead flusher’s lock at once, however new', async () => {
    const name = spoolOne();
    lockOf(lockPath(), body(await deadPid()), 0);
    await expect(flushOnce()).resolves.toMatchObject({ kept: 1 });
    expect(spooled()).toEqual([name.replace(/\.ndjson$/, '.screened.ndjson')]);
    expect(existsSync(lockPath())).toBe(false);
    expect(asidesOf(lockPath())).toEqual([]);
  });

  it('puts back a live flusher’s lock a dead breaker left aside, and does nothing', async () => {
    const name = spoolOne();
    const { text: holder } = await liveHolder();
    lockOf(`${lockPath()}.${randomUUID()}`, holder, 0);
    await expect(flushOnce()).resolves.toMatchObject({ kept: 0 });
    expect(spooled()).toEqual([name]);
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder);
    expect(asidesOf(lockPath())).toEqual([]);
  }, 30_000);

  it('two flushers over one dead flusher’s lock: exactly one holds it and posts', async () => {
    spoolOne();
    lockOf(lockPath(), body(await deadPid()), 0);
    let posts = 0;
    let answer: (response: Response) => void = () => undefined;
    const fetch = async (): Promise<Response> => {
      posts += 1;
      return new Promise<Response>((done) => {
        answer = done;
      });
    };
    const options = { ...keys, home: home(), endpoint: 'http://127.0.0.1:43961', fetch };
    const first = flushSpool({ ...options, now: () => NOW });
    const second = await flushSpool({ ...options, now: () => NOW });
    expect(second).toMatchObject({ posted: 0, batches: 0 });
    // The first holds the lock, its own, named by this process.
    expect(readFileSync(lockPath(), 'utf8')).toBe(lockTextOf());
    for (let tries = 0; posts === 0 && tries < 200; tries += 1) {
      await new Promise((done) => setTimeout(done, 10));
    }
    answer(new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }));
    await first;
    expect(posts).toBe(1);
    expect(existsSync(lockPath())).toBe(false);
  });

  it('judges by its age on disk the lock an earlier release wrote (a JSON body naming no host)', async () => {
    const name = spoolOne();
    const earlier = JSON.stringify({ pid: process.pid, at: NOW, token: 'old' });
    lockOf(lockPath(), earlier, 1_000);
    await expect(flushOnce()).resolves.toMatchObject({ kept: 0 });
    expect(readFileSync(lockPath(), 'utf8')).toBe(earlier);
    lockOf(lockPath(), earlier, OLD_MS);
    await expect(flushOnce()).resolves.toMatchObject({ kept: 1 });
    expect(spooled()).toEqual([name.replace(/\.ndjson$/, '.screened.ndjson')]);
  });
});

// ---------------------------------------------------------------------------------------------

/**
 * Each lock's owner, and how it takes the lock. A guard reads the owner's source: it takes the
 * lock through this helper (imports it and calls one of its takes), and judges no holder itself
 * (no `process.kill` and no `pidRunning` liveness probe of its own). What it does not catch: a second lock made by hand with no liveness probe
 * (judged by age alone), or the helper called with a path other than the lock's own; the rows of
 * each lock catch those by behaviour.
 */
const OWNERS = [
  [
    'the spend ledger’s lock',
    '../../wallet/src/window.ts',
    '@agentpay/telemetry/file-lock',
    'tryFileLock(',
  ],
  [
    'the first unlock secret’s lock',
    '../../wallet/src/unlock.ts',
    '@agentpay/telemetry/file-lock',
    'withFileLock(',
  ],
  [
    'the policy’s lock',
    '../../cli/src/commands/policy.ts',
    '@agentpay/telemetry/file-lock',
    'takeFileLock(',
  ],
  [
    'the signer socket’s lock',
    '../../wallet/src/daemon.ts',
    '@agentpay/telemetry/file-lock',
    'withFileLock(',
  ],
  ['the telemetry flusher’s lock', './flush.ts', './file-lock.ts', 'tryFileLock('],
] as const;

describe('every lock goes through the helper', () => {
  it.each(OWNERS)('%s', (_, file, from, take) => {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(source).toContain(`from '${from}'`);
    expect(source).toContain(take);
    expect(source).not.toContain('process.kill(');
    expect(source).not.toContain('pidRunning(');
  });
});
