import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type HeldLock,
  type LockStep,
  lockTextOf,
  setLockStepHook,
  tryFileLock,
} from './file-lock.ts';

/**
 * The lock helper with another process acting between two of its own steps, replayed without luck:
 * the helper's step hook (`setLockStepHook`) runs, at exactly one named step, what that other
 * process does there: a taker making the lock and settling what is aside, a holder releasing, a
 * second breaker moving the break lock. Each row is the interleaving a run with several processes
 * hits only now and then (a Linux CI runner refused one ledger writer of four with ENOENT on an
 * aside it had just made). A taker run inside the hook is this process, which holds the lock it
 * made: live, as another running process's would be. A live holder's lock written by hand names
 * another process that runs for the whole file (`other`): a lock naming this process's own pid
 * that it does not hold is a gone holder's.
 */

const rule = { staleMs: 10_000 };

let dir: string;
let lock: string;
let breakLock: string;
/** A process that runs for the whole file: the live holder a hand-written lock names. */
let other: ChildProcess;

beforeAll(() => {
  other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
});

afterAll(() => {
  other.kill('SIGKILL');
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-file-lock-race-'));
  lock = join(dir, 'a.lock');
  breakLock = `${lock}.break`;
});

afterEach(() => {
  setLockStepHook();
  rmSync(dir, { recursive: true, force: true });
});

/** A lock file as a holder leaves it, its mtime `ageMs` back. */
function lockOf(path: string, text: string, ageMs: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  const then = (Date.now() - ageMs) / 1000;
  utimesSync(path, then, then);
}

/** The files beside `path` that a break moved aside. */
function asidesOf(path: string): string[] {
  const name = `${basename(path)}.`;
  return readdirSync(dirname(path)).filter(
    (entry) => entry.startsWith(name) && entry !== `${basename(path)}.break`,
  );
}

/** A pid that ran and has ended. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid as number;
  await new Promise<void>((done) => child.once('exit', () => done()));
  return pid;
}

/** Runs `act` once, the first time the helper reaches `step` on `path`; answers whether it ran. */
function once(step: LockStep, path: string, act: (at: string) => void): () => boolean {
  let ran = false;
  setLockStepHook((reached, on, at) => {
    if (ran || reached !== step || on !== path) return;
    ran = true;
    act(at);
  });
  return () => ran;
}

/** A live holder's lock, as an earlier release wrote it: another running process of this host. */
const live = () => `${other.pid} ${hostname()}\n`;

describe('a breaker whose aside another process settled', () => {
  it.each([
    ['before the breaker looked at it', 'moved'],
    ['after it looked, before it removed it', 'looked'],
  ] as const)(
    'a taker that made the lock since removed the stale lock aside %s: the break is over, and the taker holds',
    async (_, step) => {
      lockOf(lock, `${await deadPid()} ${hostname()}\n`, 0);
      let taker: HeldLock | undefined;
      const ran = once(step, lock, () => {
        // The path is empty since the move: a taker makes the lock and settles what is aside.
        taker = tryFileLock(lock, rule);
      });
      expect(tryFileLock(lock, rule)).toBeUndefined();
      expect(ran()).toBe(true);
      expect(taker).toBeDefined();
      expect(readFileSync(lock, 'utf8')).toBe(lockTextOf());
      expect(asidesOf(lock)).toEqual([]);
      expect(existsSync(breakLock)).toBe(false);
      taker?.release();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('a taker that made the lock since put back the live lock the break moved, before the breaker linked it back: the break is over, and the live holder still holds', () => {
    // Another host's lock, stale by its age, read stale under the break lock.
    lockOf(lock, `${process.pid} not-${hostname()}\n`, 20_000);
    once('judged', lock, () => {
      // Between that read and the move, its holder let go and a live holder of this host took it.
      unlinkSync(lock);
      lockOf(lock, live(), 0);
      once('looked', lock, () => {
        // The move took the live lock; a taker makes the lock and puts the live one back.
        expect(tryFileLock(lock, rule)).toBeUndefined();
      });
    });
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(readFileSync(lock, 'utf8')).toBe(live());
    expect(asidesOf(lock)).toEqual([]);
    expect(existsSync(breakLock)).toBe(false);
  });

  it('a holder whose lock was linked back let go under both names before the breaker removed the aside: the next taker holds, and the released lock is not put back', () => {
    lockOf(lock, `${process.pid} not-${hostname()}\n`, 20_000);
    let holder: HeldLock | undefined;
    let next: HeldLock | undefined;
    once('judged', lock, () => {
      unlinkSync(lock);
      holder = tryFileLock(lock, rule);
      once('linked', lock, () => {
        // The move took the holder's lock and linked it back: two names, one lock.
        holder?.release();
        next = tryFileLock(lock, rule);
      });
    });
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(holder).toBeDefined();
    expect(next).toBeDefined();
    expect(asidesOf(lock)).toEqual([]);
    next?.release();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('a dead breaker’s break lock, broken while others work', () => {
  it.each([
    ['before its breaker looked at it', 'moved'],
    ['after it looked, before it removed it', 'looked'],
  ] as const)(
    'a taker removed the stale break lock aside %s: that try waits, and the taker holds',
    async (_, step) => {
      lockOf(lock, `${await deadPid()} ${hostname()}\n`, 0);
      lockOf(breakLock, `${await deadPid()} ${hostname()}\n`, 0);
      let taker: HeldLock | undefined;
      once(step, breakLock, () => {
        // The break lock is free since the move: a taker breaks the stale lock under a break lock
        // of its own, takes the lock and settles the stale break lock aside.
        taker = tryFileLock(lock, rule);
      });
      expect(tryFileLock(lock, rule)).toBeUndefined();
      expect(taker).toBeDefined();
      expect(readFileSync(lock, 'utf8')).toBe(lockTextOf());
      taker?.release();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('a breaker whose break lock a second breaker moved aside as it let go leaves no break lock behind', async () => {
    lockOf(lock, `${await deadPid()} ${hostname()}\n`, 0);
    // A second breaker read a dead breaker's break lock, which was removed since and taken by
    // this breaker; it moves what is there now, this breaker's, aside as this breaker lets go.
    const moved = `${breakLock}.${randomUUID()}`;
    once('releasing', breakLock, () => renameSync(breakLock, moved));
    const held = tryFileLock(lock, rule);
    expect(held).toBeDefined();
    // The second breaker goes on as the move-and-look does with a file that is not the one it
    // read: it links it back to the path, then removes the aside.
    if (existsSync(moved)) {
      linkSync(moved, breakLock);
      unlinkSync(moved);
    }
    expect(existsSync(breakLock)).toBe(false);
    held?.release();
    // A break lock left naming this running pid would hold every later break off.
    lockOf(lock, `${await deadPid()} ${hostname()}\n`, 0);
    const again = tryFileLock(lock, rule);
    expect(again).toBeDefined();
    again?.release();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('a release whose lock another process changed since it found it', () => {
  it('a break judged by age removed it and a newer taker made the lock before the release moved it: the newer taker still holds', () => {
    const held = tryFileLock(lock, rule);
    expect(held).toBeDefined();
    let newer: HeldLock | undefined;
    let newerFile = -1;
    const ran = once('releasing', lock, () => {
      // Between the release finding its lock at the path and removing it: a breaker that judged
      // it by its age (another host's, or another pid namespace's) removed it, and a taker made
      // the lock anew.
      unlinkSync(lock);
      newer = tryFileLock(lock, rule);
      newerFile = statSync(lock).ino;
    });
    held?.release();
    expect(ran()).toBe(true);
    expect(newer).toBeDefined();
    expect(statSync(lock).ino).toBe(newerFile);
    expect(asidesOf(lock)).toEqual([]);
    // Held: the next take waits for it.
    expect(tryFileLock(lock, rule)).toBeUndefined();
    newer?.release();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('a taker settling what is aside', () => {
  it('puts back one live lock over its own, and leaves another live one aside for the next taker rather than over the first', () => {
    // Two live holders' locks a break moved and could not link back.
    lockOf(`${lock}.${randomUUID()}`, live(), 0);
    lockOf(`${lock}.${randomUUID()}`, live(), 0);
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(readFileSync(lock, 'utf8')).toBe(live());
    expect(asidesOf(lock)).toHaveLength(1);
    // Its holder lets go; the next taker puts the other back.
    unlinkSync(lock);
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(readFileSync(lock, 'utf8')).toBe(live());
    expect(asidesOf(lock)).toEqual([]);
  });

  it.each([
    ['removes the aside after', true],
    ['died before it removed the aside', false],
  ] as const)(
    'a taker whose new lock a break moved and linked back before it settled holds it, and leaves the second name to that break, which %s',
    (_, breakerFinishes) => {
      let second = '';
      const ran = once('made', lock, () => {
        // A breaker that judged the lock there by its age moved this taker's new lock aside, found
        // it was not the file it read, linked it back, and has not removed the aside yet: one
        // file, two names. A rename of one of them over the other is one POSIX says does nothing
        // and some systems have made one that removes the source, so the taker never makes it.
        second = `${lock}.${randomUUID()}`;
        renameSync(lock, second);
        linkSync(second, lock);
      });
      const held = tryFileLock(lock, rule);
      expect(ran()).toBe(true);
      expect(held).toBeDefined();
      expect(readFileSync(lock, 'utf8')).toBe(lockTextOf());
      expect(asidesOf(lock)).toEqual([basename(second)]);
      expect(statSync(second).ino).toBe(statSync(lock).ino);
      // Held: the next take waits on it.
      expect(tryFileLock(lock, rule)).toBeUndefined();
      if (breakerFinishes) unlinkSync(second);
      held?.release();
      // Released under every name it had.
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('still throws a read error that is not a file found gone', () => {
    mkdirSync(`${lock}.${randomUUID()}`);
    expect(() => tryFileLock(lock, rule)).toThrow(/EISDIR/);
    expect(() => tryFileLock(join(dir, 'no-such-dir', 'a.lock'), rule)).toThrow(/ENOENT/);
  });
});

describe('a file made where a judged one was removed, on a file system that gives it that number', () => {
  // ext4 gives a file made after another was removed that one's inode number at once (APFS and
  // tmpfs do not), and a break tells "the stale lock it read" by device and inode numbers. Each
  // row asserts the new file's number is not the judged one's, which holds on every system only
  // while the break holds the judged file open, and then that the live file is left in place.

  it('a live holder took the lock after the breaker judged the stale one: the break links it back, and the live holder still holds', () => {
    // Another host's lock, stale by its age, read stale under the break lock.
    lockOf(lock, `${process.pid} not-${hostname()}\n`, 20_000);
    const judged = statSync(lock).ino;
    let made = -1;
    const ran = once('judged', lock, () => {
      // Between that read and the move: its holder let go and a live holder of this host took it.
      unlinkSync(lock);
      lockOf(lock, live(), 0);
      made = statSync(lock).ino;
    });
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(ran()).toBe(true);
    expect(made).not.toBe(judged);
    expect(readFileSync(lock, 'utf8')).toBe(live());
    expect(statSync(lock).ino).toBe(made);
    expect(asidesOf(lock)).toEqual([]);
    expect(existsSync(breakLock)).toBe(false);
  });

  it('a live breaker took the break lock after this one judged the dead breaker’s: this one links it back and waits, and the live breaker still holds it', async () => {
    const dead = `${await deadPid()} ${hostname()}\n`;
    lockOf(lock, dead, 0);
    lockOf(breakLock, `${await deadPid()} ${hostname()}\n`, 0);
    const judged = statSync(breakLock).ino;
    let made = -1;
    const ran = once('judged', breakLock, () => {
      // Between that read and the move: another breaker removed the dead break lock, and a live
      // breaker took the break lock since.
      unlinkSync(breakLock);
      lockOf(breakLock, live(), 0);
      made = statSync(breakLock).ino;
    });
    expect(tryFileLock(lock, rule)).toBeUndefined();
    expect(ran()).toBe(true);
    expect(made).not.toBe(judged);
    expect(readFileSync(breakLock, 'utf8')).toBe(live());
    expect(statSync(breakLock).ino).toBe(made);
    expect(asidesOf(breakLock)).toEqual([]);
    // The lock itself is the live breaker's to break.
    expect(readFileSync(lock, 'utf8')).toBe(dead);
    expect(asidesOf(lock)).toEqual([]);
  });
});
