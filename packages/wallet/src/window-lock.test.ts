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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockTextOf } from '@agentpay/telemetry/file-lock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sourceHook } from './test-support/source-hook.ts';
import { LEDGER_LOCK_WAIT_MS, SpendWindow } from './window.ts';

/**
 * The ledger lock's stale-break killed part-way. It moves a lock aside (`<lock>.<uuid>`) before it
 * looks at what it moved, and puts back one taken since it judged the old one stale; a process
 * ended between the move and the put-back (a signal inside the wait, or SIGKILL anywhere) leaves
 * that file aside. These rows build exactly what such a death leaves and run the next take.
 */

const ONE_USDC = 1_000_000n;

/**
 * Takes the lock as another server of an earlier release would (`<pid> <host>`), says so, and lets
 * it go after `ms`.
 */
const HOLDER = `
import { openSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
const [lock, ms] = process.argv.slice(1);
const fd = openSync(lock, 'wx', 0o600);
writeSync(fd, process.pid + ' ' + hostname() + '\\n');
process.send('held');
setTimeout(() => {
  try { unlinkSync(lock); } catch {}
  process.disconnect();
}, Number(ms));
`;

/**
 * Takes a lock through the helper, as this release's servers do (its pid, host, start and pid
 * namespace in it), says so, and holds it until the row ends.
 */
const HELPER_HOLDER = `
import { tryFileLock } from '@agentpay/telemetry/file-lock';
const [lock] = process.argv.slice(1);
const held = tryFileLock(lock, { staleMs: 10000 });
process.send(held === undefined ? 'refused' : 'held');
setInterval(() => {}, 60000);
`;

const children: ChildProcess[] = [];
let dir: string;
let file: string;
let lock: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-window-lock-'));
  file = join(dir, 'wallets', 'mcp-spend.json');
  lock = `${file}.lock`;
  mkdirSync(join(dir, 'wallets'), { recursive: true, mode: 0o700 });
});

afterEach(() => {
  for (const proc of children.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  }
  rmSync(dir, { recursive: true, force: true });
});

/** `node -e code args`; with `hook`, `@agentpay/*` resolves to the workspace's sources. */
function child(code: string, args: string[], hook?: string) {
  const flags = hook === undefined ? [] : ['--import', hook];
  const proc = spawn(process.execPath, [...flags, '--input-type=module', '-e', code, ...args], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(proc);
  return {
    pid: proc.pid,
    next: () => new Promise<unknown>((resolve) => proc.once('message', resolve)),
    exited: () => new Promise<void>((resolve) => proc.once('exit', () => resolve())),
  };
}

/** The files beside the lock that a stale-break moved aside. */
function asides(): string[] {
  const prefix = 'mcp-spend.json.lock.';
  return readdirSync(join(dir, 'wallets')).filter((name) => name.startsWith(prefix));
}

describe('the ledger lock, after a stale-break that died part-way', () => {
  it('puts back a live holder’s lock a dead breaker left aside, and waits for that holder', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    window.record('first', 1n);
    const holder = child(HOLDER, [lock, '400']);
    await holder.next();
    // The worst point: a breaker judged an older lock stale, then moved this one, taken since,
    // aside, and was killed before it could put it back. The holder still holds the ledger.
    renameSync(lock, `${lock}.${randomUUID()}`);
    expect(existsSync(lock)).toBe(false);

    const started = Date.now();
    window.reserve('a', 600_000n);

    // Taken only once the holder let go, never beside it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  }, 30_000);

  it('drops a gone holder’s lock a dead breaker left aside, and takes the ledger at once', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    window.record('first', 1n);
    const gone = child('', []);
    await gone.exited();
    // The stale lock it had moved aside and not yet removed.
    writeFileSync(`${lock}.${randomUUID()}`, `${gone.pid} ${hostname()}\n`, { mode: 0o600 });

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  }, 30_000);

  it('leaves alone a file beside the lock that no stale-break made', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    const other = `${lock}.bak`;
    writeFileSync(other, 'not a lock\n', { mode: 0o600 });
    window.record('first', 1n);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });
});

/**
 * A live holder in a process of its own, holding a lock of its own (beside the ledger, so the
 * ledger stays free) taken through the helper: its pid and the text its lock holds.
 */
async function liveHolder(): Promise<{ pid: number; text: string }> {
  const own = join(dir, `held-${randomUUID()}.lock`);
  const holder = child(HELPER_HOLDER, [own], sourceHook(dir));
  const said = await holder.next();
  if (said !== 'held') throw new Error(`the live holder answered ${String(said)}`);
  return { pid: holder.pid as number, text: readFileSync(own, 'utf8') };
}

/** A lock file as a holder leaves it, its mtime `ageMs` back. */
function lockOf(text: string, ageMs: number): void {
  writeFileSync(lock, text, { mode: 0o600 });
  const then = (Date.now() - ageMs) / 1000;
  utimesSync(lock, then, then);
}

function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** How old a lock judged by its age must be to be broken (`LOCK_STALE_MS` in the window). */
const STALE_MS = 10_000;
/**
 * The wait these rows give a take, shortened through the window's `lockWaitMs`: the refusal at the
 * deadline and the stale-break inside it are the same at any deadline, without waiting 8 s each.
 */
const WAIT_MS = 600;

/** A window over the temp ledger whose take waits `WAIT_MS` for the lock. */
const shortWait = () =>
  new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file, lockWaitMs: WAIT_MS });

/**
 * Who a lock names judges it: a process of this host by whether it runs, however old the lock
 * (gone when its pid runs nothing, or a process started after it, or is this process's own in a
 * lock this process does not hold); age (`LOCK_STALE_MS`, 10 s) only a lock naming no pid yet,
 * another host's or another pid namespace's, or one whose text names nobody. A live holder is a
 * process of its own (`liveHolder`), never this one.
 */
describe('the ledger lock, judged by its holder', () => {
  it('waits 8 s by default, under the 10 s a caller gives a signature, and only a shorter wait is taken', () => {
    expect(LEDGER_LOCK_WAIT_MS).toBe(8_000);
    expect(LEDGER_LOCK_WAIT_MS).toBeLessThan(10_000);
    expect(new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file }).lockWaitMs).toBe(
      LEDGER_LOCK_WAIT_MS,
    );
    expect(shortWait().lockWaitMs).toBe(WAIT_MS);
    for (const lockWaitMs of [0, -1, 1.5, Number.NaN, LEDGER_LOCK_WAIT_MS + 1]) {
      expect(() => new SpendWindow({ perCall: null, perDay: null, file, lockWaitMs })).toThrow(
        RangeError,
      );
    }
  });

  it('holds a live holder’s lock of this host however old: the wait runs out naming the lock and the pid', async () => {
    const window = shortWait();
    // A holder stopped and continued, or a laptop that slept: alive, its lock 20 s old.
    const holder = await liveHolder();
    lockOf(holder.text, 20_000);

    const started = Date.now();
    const refused = thrownBy(() => window.reserve('a', 600_000n));

    expect(refused).toMatchObject({ name: 'WalletError', code: 'LEDGER_UNREADABLE' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(WAIT_MS);
    const { message } = refused as Error;
    expect(message).toContain(`budget ledger lock ${lock}`);
    expect(message).toContain(`for over ${WAIT_MS} ms by pid ${holder.pid} on host ${hostname()}`);
    expect(message).toContain(`if pid ${holder.pid} is not an agentpay process`);
    expect(message).toContain(`remove ${lock}`);
    // Never taken: the holder's lock as it was, and no ledger written beside it.
    expect(readFileSync(lock, 'utf8')).toBe(holder.text);
    expect(existsSync(file)).toBe(false);
  }, 30_000);

  it.each([
    ['as this release writes it', () => lockTextOf()],
    ['as an earlier release wrote it', () => `${process.pid} ${hostname()}\n`],
  ])(
    'never waits on itself: a ledger lock naming this process’s own pid, left by an earlier process with that pid (a wallet restarted as pid 1), is broken at once, %s',
    (_, text) => {
      const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
      lockOf(text(), 0);

      const started = Date.now();
      window.reserve('a', 600_000n);

      expect(Date.now() - started).toBeLessThan(2_000);
      expect(window.has('a')).toBe(true);
      expect(existsSync(lock)).toBe(false);
      expect(asides()).toEqual([]);
    },
  );

  it('breaks at once a dead holder’s lock whose pid runs again: the process there started after the one the lock records', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    const holder = await liveHolder();
    const [, kind, value] = /start=(proc|wall):(\d+)/.exec(holder.text) ?? [];
    expect(kind).toBeDefined();
    // On Linux any other start is another process; elsewhere starts are whole seconds.
    const earlier = Number(value) - (kind === 'wall' ? 3_600 : 1);
    lockOf(holder.text.replace(`start=${kind}:${value}`, `start=${kind}:${earlier}`), 0);

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  }, 30_000);

  it('breaks at once a lock of this host whose pid is gone, however new', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    const gone = child('', []);
    await gone.exited();
    lockOf(`${gone.pid} ${hostname()}\n`, 0);

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it.each([
    ['a lock of another host', `${process.pid} not-${hostname()}\n`],
    ['a lock naming no pid yet', ''],
    ['a lock whose text names nobody', 'not a holder\n'],
  ])('breaks %s by its age alone', (_, text) => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    lockOf(text, 20_000);

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  });

  it('breaks inside the wait a lock of another host that turns stale before the deadline, and takes the ledger', () => {
    const window = shortWait();
    // Stale half-way into the wait.
    lockOf(`${process.pid} not-${hostname()}\n`, STALE_MS - WAIT_MS / 2);

    const started = Date.now();
    window.reserve('a', 600_000n);

    // Held at the first try, broken once past 10 s old, well inside the deadline.
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(WAIT_MS / 2 - 100);
    expect(waited).toBeLessThan(WAIT_MS);
    expect(window.has('a')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  }, 30_000);

  it('refuses at the deadline, naming it, a lock of another host 1 s old when the wait begins', () => {
    const window = shortWait();
    const host = `not-${hostname()}`;
    const holder = `${process.pid} ${host}\n`;
    lockOf(holder, 1_000);

    const started = Date.now();
    const refused = thrownBy(() => window.reserve('a', 600_000n));

    // The deadline comes before the lock's 10 s: refused once, broken at the next try.
    expect(refused).toMatchObject({ name: 'WalletError', code: 'LEDGER_UNREADABLE' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(WAIT_MS);
    const { message } = refused as Error;
    expect(message).toContain(`budget ledger lock ${lock}`);
    expect(message).toContain(`for over ${WAIT_MS} ms by pid ${process.pid} on host ${host}`);
    expect(message).toContain(
      `remove ${lock} if no agentpay on ${host} is running as pid ${process.pid}`,
    );
    expect(readFileSync(lock, 'utf8')).toBe(holder);
    expect(existsSync(file)).toBe(false);
  }, 30_000);
});

/**
 * Several processes breaking one dead holder's lock at once, as a crashed server's leaves it, and
 * each then writing the ledger several times. Each write is a read-modify-write under the lock:
 * two holders at once lose one's spends (the later save writes over a ledger read before the
 * earlier save), and no holder at all ends a process's take in the wait's refusal. Every spend of
 * every process must be in the ledger, every round.
 */
describe('the ledger lock, broken by several processes at once', () => {
  const ROUNDS = 4;
  const PROCESSES = 4;
  const WRITES = 5;
  const WINDOW_URL = new URL('./window.ts', import.meta.url).href;
  /** Writes `WRITES` spends of its own once the clock passes `start`; prints what it did. */
  const WRITER = `
const [windowUrl, file, tag, start, writes] = process.argv.slice(1);
const { SpendWindow } = await import(windowUrl);
const window = new SpendWindow({ perCall: null, perDay: null, file, lockWaitMs: 3000 });
while (Date.now() < Number(start)) await new Promise((next) => setTimeout(next, 1));
try {
  for (let n = 0; n < Number(writes); n += 1) window.record(tag + '-' + n, 1n);
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, why: error.message }) + '\\n');
}
`;

  function writer(hook: string, args: string[]): Promise<{ ok: boolean; why?: string }> {
    return new Promise((done, fail) => {
      const proc = spawn(
        process.execPath,
        ['--import', hook, '--input-type=module', '-e', WRITER, ...args],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      children.push(proc);
      let out = '';
      let err = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      proc.stderr?.on('data', (chunk: Buffer) => {
        err += chunk.toString();
      });
      proc.on('close', (code, signal) => {
        if (code === 0 && out.trim() !== '') done(JSON.parse(out.trim()));
        else fail(new Error(`writer exited ${code ?? signal}; stdout: ${out}; stderr: ${err}`));
      });
    });
  }

  it('two ordinary signers, one after the other and then at once, never refuse each other', async () => {
    const hook = sourceHook(dir);
    const one = (tag: string, start: string) =>
      writer(hook, [WINDOW_URL, file, tag, start, String(WRITES)]);
    // One after the other: each finds no lock, or the other's released.
    expect(await one('first', String(Date.now()))).toEqual({ ok: true });
    expect(await one('second', String(Date.now()))).toEqual({ ok: true });
    // At once: one waits the few milliseconds the other holds the ledger.
    const start = String(Date.now() + 1_500);
    expect(await Promise.all([one('third', start), one('fourth', start)])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    const window = new SpendWindow({ perCall: null, perDay: null, file });
    const missing = ['first', 'second', 'third', 'fourth'].flatMap((tag) =>
      Array.from({ length: WRITES }, (_, n) => `${tag}-${n}`).filter((id) => !window.has(id)),
    );
    expect(missing).toEqual([]);
    expect(existsSync(lock)).toBe(false);
    expect(asides()).toEqual([]);
  }, 60_000);

  it('never ends a round with no holder, and never has two at once', async () => {
    const hook = sourceHook(dir);
    for (let round = 0; round < ROUNDS; round += 1) {
      rmSync(file, { force: true });
      const gone = child('', []);
      await gone.exited();
      lockOf(`${gone.pid} ${hostname()}\n`, 0);
      const start = String(Date.now() + 1_500);
      const tags = Array.from({ length: PROCESSES }, (_, n) => `r${round}p${n}`);
      const answers = await Promise.all(
        tags.map((tag) => writer(hook, [WINDOW_URL, file, tag, start, String(WRITES)])),
      );
      expect(answers).toEqual(tags.map(() => ({ ok: true })));
      const window = new SpendWindow({ perCall: null, perDay: null, file });
      const missing = tags.flatMap((tag) =>
        Array.from({ length: WRITES }, (_, n) => `${tag}-${n}`).filter((id) => !window.has(id)),
      );
      expect(missing).toEqual([]);
      expect(existsSync(lock)).toBe(false);
      expect(asides()).toEqual([]);
    }
  }, 120_000);
});
