import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WalletService } from './api.ts';
import { runSignerd, type Signerd } from './daemon.ts';
import { sourceHook } from './test-support/source-hook.ts';
import { LOCK_STALE_MS, LOCK_WAIT_MS, UNLOCK_LOCK, withFirstWriteLock } from './unlock.ts';

/**
 * The locks a wallet home holds besides the spend ledger's (`window-lock.test.ts`), each taken
 * through the one file lock (`@agentpay/telemetry/file-lock`, whose own rows sit beside it): the
 * first unlock secret's (`unlock.lock`), the policy's (`policy.lock`, in `agentpay policy`; its
 * rows run it in processes of their own, which read the workspace's sources) and the signer
 * daemon's socket. A lock naming a process of this host is held for as long as that process runs,
 * however old; a gone one's is broken at once; a wait's refusal names the lock file and the pid
 * and host in it. A live holder is another process (`liveHolder`, or the test itself where the
 * take runs in a process of its own): a lock naming the taking process's own pid that it does not
 * hold is a gone holder's. Every wait is shortened through the lock's own deadline parameter,
 * which only a test passes.
 */

/** A deadline these rows give a wait: the refusal is the same at any deadline. */
const WAIT_MS = 400;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-file-lock-'));
});

const started: Signerd[] = [];

afterEach(async () => {
  for (const daemon of started.splice(0)) await daemon.close();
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

/**
 * A live holder in a process of its own: it takes a lock of its own (beside the home) through the
 * helper and holds it until the row ends; answers its pid and the text its lock holds.
 */
async function liveHolder(): Promise<{ pid: number; text: string }> {
  const script = join(dir, 'hold-lock.mjs');
  writeFileSync(
    script,
    [
      "const { tryFileLock } = await import('@agentpay/telemetry/file-lock');",
      'const held = tryFileLock(process.argv[2], { staleMs: 10000 });',
      "process.stdout.write(JSON.stringify({ took: held !== undefined, pid: process.pid }) + '\\n');",
      'setInterval(() => {}, 60000);',
    ].join('\n'),
  );
  const own = join(dir, `held-${randomUUID()}.lock`);
  const line = await nodeLine(['--import', sourceHook(dir), script, own]);
  if (line.took !== true) throw new Error(`the live holder did not take ${own}`);
  return { pid: Number(line.pid), text: readFileSync(own, 'utf8') };
}

// ---------------------------------------------------------------------------------------------

/**
 * A script that takes one wallet-home lock (`unlock`: the first unlock secret's; `policy`: the
 * policy's) once the clock passes `start`, waiting at most `waitMs`, and while it holds it makes
 * `marker` exclusively for `holdMs`: a second holder at once finds the marker there. It prints
 * what the take answered.
 */
function takerScript(): { script: string; hook: string } {
  const script = join(dir, 'take-lock.mjs');
  writeFileSync(
    script,
    [
      "import { closeSync, openSync, unlinkSync } from 'node:fs';",
      'const [mode, home, waitMs, start, holdMs, marker] = process.argv.slice(2);',
      "const take = mode === 'unlock'",
      "  ? (await import('@agentpay/wallet/unlock')).withFirstWriteLock",
      "  : (await import('@agentpay/cli/commands/policy')).withPolicyLock;",
      'while (Date.now() < Number(start)) await new Promise((done) => setTimeout(done, 1));',
      'let overlap = false;',
      'let answer;',
      'try {',
      '  answer = await take(home, async () => {',
      "    if (marker !== '') {",
      "      try { closeSync(openSync(marker, 'wx')); } catch { overlap = true; }",
      '      await new Promise((done) => setTimeout(done, Number(holdMs)));',
      '      if (!overlap) unlinkSync(marker);',
      '    }',
      '    return { took: true };',
      '  }, Number(waitMs));',
      '} catch (error) {',
      '  answer = { thrown: error.code ?? error.name, message: error.message };',
      '}',
      "process.stdout.write(JSON.stringify({ ...answer, overlap }) + '\\n');",
    ].join('\n'),
  );
  return { script, hook: sourceHook(dir) };
}

/** `count` processes taking `mode`'s lock of `home` together; each one's answer. */
async function takeTogether(
  mode: 'unlock' | 'policy',
  home: string,
  options: { count: number; waitMs: number; holdMs?: number; marker?: string },
): Promise<ChildLine[]> {
  const { script, hook } = takerScript();
  const start = together();
  return Promise.all(
    Array.from({ length: options.count }, () =>
      nodeLine([
        '--import',
        hook,
        script,
        mode,
        home,
        String(options.waitMs),
        start,
        String(options.holdMs ?? 0),
        options.marker ?? '',
      ]),
    ),
  );
}

describe('the first unlock secret’s lock', () => {
  const lockPath = () => join(dir, 'home', UNLOCK_LOCK);
  const task = async () => 'written';

  it('holds a live holder’s lock of this host past the old stale age, and the refusal names the file, the pid and the host', async () => {
    const holder = await liveHolder();
    lockOf(lockPath(), holder.text, LOCK_STALE_MS + 10_000);
    const refused = await rejection(withFirstWriteLock(join(dir, 'home'), task, WAIT_MS));
    expect(refused).toMatchObject({ name: 'WalletError', code: 'LOCKED' });
    expect(refused.message).toContain(`the lock on this home's first unlock secret, ${lockPath()}`);
    expect(refused.message).toContain(`has been held for over ${WAIT_MS} ms`);
    for (const words of heldHere(lockPath(), holder.pid)) expect(refused.message).toContain(words);
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder.text);
  }, 30_000);

  it('breaks a dead holder’s lock at once, as this release and an earlier one write it', async () => {
    for (const text of [`${await deadPid()} ${hostname()}\n`, `${await deadPid()}\n`]) {
      lockOf(lockPath(), text, 0);
      const begun = Date.now();
      await expect(withFirstWriteLock(join(dir, 'home'), task, WAIT_MS)).resolves.toBe('written');
      expect(Date.now() - begun).toBeLessThan(WAIT_MS);
      expect(existsSync(lockPath())).toBe(false);
      expect(asidesOf(lockPath())).toEqual([]);
    }
  }, 30_000);

  it('puts back a live holder’s lock a dead breaker left aside, and waits for that holder', async () => {
    const { text: holder } = await liveHolder();
    lockOf(`${lockPath()}.${randomUUID()}`, holder, 0);
    const refused = await rejection(withFirstWriteLock(join(dir, 'home'), task, WAIT_MS));
    expect(refused).toMatchObject({ code: 'LOCKED' });
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder);
  }, 30_000);

  it('breaks at once a lock naming this process’s own pid that it does not hold, as an earlier release with this pid left it', async () => {
    lockOf(lockPath(), `${process.pid}\n`, 0);
    const begun = Date.now();
    await expect(withFirstWriteLock(join(dir, 'home'), task, WAIT_MS)).resolves.toBe('written');
    expect(Date.now() - begun).toBeLessThan(WAIT_MS);
    expect(existsSync(lockPath())).toBe(false);
    expect(asidesOf(lockPath())).toEqual([]);
  });

  it('takes only a wait from 1 ms to its own deadline', async () => {
    for (const waitMs of [0, -1, 1.5, Number.NaN, LOCK_WAIT_MS + 1]) {
      await expect(withFirstWriteLock(join(dir, 'home'), task, waitMs)).rejects.toThrow(RangeError);
    }
  });

  it('breakers of one dead holder’s lock in processes of their own hold it one at a time', async () => {
    const home = join(dir, 'home');
    lockOf(lockPath(), `${await deadPid()} ${hostname()}\n`, 0);
    const marker = join(dir, 'holding');
    const lines = await takeTogether('unlock', home, {
      count: 4,
      waitMs: 8_000,
      holdMs: 150,
      marker,
    });
    // Whole lines: a take that threw shows its code and message here.
    expect(lines).toEqual(Array.from({ length: 4 }, () => ({ took: true, overlap: false })));
    expect(existsSync(lockPath())).toBe(false);
    expect(asidesOf(lockPath())).toEqual([]);
  }, 60_000);
});

describe('the policy’s lock', () => {
  const home = () => join(dir, 'home');
  const lockPath = () => join(home(), 'policy.lock');

  it('holds a live holder’s lock of this host past the old stale age, and the refusal names the file, the pid and the host', async () => {
    const holder = `${process.pid} ${hostname()}\n`;
    lockOf(lockPath(), holder, LOCK_STALE_MS + 10_000);
    const [line] = await takeTogether('policy', home(), { count: 1, waitMs: WAIT_MS });
    expect(line).toMatchObject({ ok: false, rule: 'locked' });
    const why = String(line?.why);
    expect(why).toContain(`the policy lock ${lockPath()} has been held for over ${WAIT_MS} ms`);
    for (const words of heldHere(lockPath(), process.pid)) expect(why).toContain(words);
    expect(why).toContain('nothing was changed');
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder);
  }, 30_000);

  it('breaks a dead holder’s lock at once, as this release and an earlier one write it', async () => {
    for (const text of [`${await deadPid()} ${hostname()}\n`, `${await deadPid()}\n`]) {
      lockOf(lockPath(), text, 0);
      const [line] = await takeTogether('policy', home(), { count: 1, waitMs: WAIT_MS });
      expect(line).toEqual({ took: true, overlap: false });
      expect(existsSync(lockPath())).toBe(false);
      expect(asidesOf(lockPath())).toEqual([]);
    }
  }, 30_000);

  it('puts back a live holder’s lock a dead breaker left aside, and waits for that holder', async () => {
    const holder = `${process.pid} ${hostname()}\n`;
    lockOf(`${lockPath()}.${randomUUID()}`, holder, 0);
    const [line] = await takeTogether('policy', home(), { count: 1, waitMs: WAIT_MS });
    expect(line).toMatchObject({ ok: false, rule: 'locked' });
    expect(readFileSync(lockPath(), 'utf8')).toBe(holder);
  }, 30_000);

  it('breakers of one dead holder’s lock in processes of their own hold it one at a time', async () => {
    lockOf(lockPath(), `${await deadPid()} ${hostname()}\n`, 0);
    const marker = join(dir, 'holding');
    const lines = await takeTogether('policy', home(), {
      count: 4,
      waitMs: 8_000,
      holdMs: 150,
      marker,
    });
    expect(lines).toEqual(Array.from({ length: 4 }, () => ({ took: true, overlap: false })));
    expect(existsSync(lockPath())).toBe(false);
    expect(asidesOf(lockPath())).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------

describe('the signer daemon’s socket', () => {
  const socketPath = () => join(dir, 's.sock');
  const stub = () => ({}) as unknown as WalletService;
  const start = () => {
    mkdirSync(join(dir, 'signer'), { recursive: true, mode: 0o700 });
    return runSignerd({
      home: join(dir, 'signer'),
      socketPath: socketPath(),
      env: {},
      openService: stub,
    });
  };

  /** Whether something answers on the socket at `path`. */
  const answers = (path: string) =>
    new Promise<boolean>((done) => {
      const probe = connect(path);
      probe.once('connect', () => {
        probe.destroy();
        done(true);
      });
      probe.once('error', () => done(false));
    });

  /** Leaves at `path` a socket nothing listens on, as a daemon killed outright leaves it. */
  async function deadSocket(path: string): Promise<void> {
    const server = createServer();
    const bound = `${path}.bound`;
    await new Promise<void>((done) => server.listen(bound, done));
    linkSync(bound, path);
    await new Promise<void>((done) => server.close(() => done()));
  }

  it('two daemons started together over a dead socket: one listens, the other refuses, and the socket is the one listening', async () => {
    for (let round = 0; round < 5; round += 1) {
      await deadSocket(socketPath());
      const both = await Promise.allSettled([start(), start()]);
      const up = both.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []));
      started.push(...up);
      const refused = both.flatMap((one) => (one.status === 'rejected' ? [one.reason] : []));
      expect(up).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ name: 'WalletError', code: 'CONFIG' });
      expect(String((refused[0] as Error).message)).toContain('already listens on');
      expect(await answers(socketPath())).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(['s.sock', 'signer']);
      await started.pop()?.close();
      expect(existsSync(socketPath())).toBe(false);
    }
  }, 60_000);

  it('a stopping daemon leaves the socket another daemon now listens on', async () => {
    const first = await start();
    // The first's socket removed from its path (by hand, or an older daemon), and a second
    // daemon listening there since.
    unlinkSync(socketPath());
    const second = await start();
    started.push(second);
    const secondSocket = lstatSync(socketPath()).ino;
    await first.close();
    expect(existsSync(socketPath())).toBe(true);
    expect(lstatSync(socketPath()).ino).toBe(secondSocket);
    expect(await answers(socketPath())).toBe(true);
  }, 30_000);

  it('a stop removes its own socket and leaves no lock or bound name behind', async () => {
    const daemon = await start();
    expect(lstatSync(socketPath()).mode & 0o777).toBe(0o660);
    expect(readdirSync(dir).sort()).toEqual(['s.sock', 'signer']);
    await daemon.close();
    expect(readdirSync(dir).sort()).toEqual(['signer']);
  }, 30_000);

  it('removes a socket a start killed between its bind and its link left beside the path', async () => {
    await deadSocket(`${socketPath()}.0a1b2c3d`);
    const daemon = await start();
    started.push(daemon);
    expect(readdirSync(dir).sort()).toEqual(['s.sock', 'signer']);
  }, 30_000);
});
