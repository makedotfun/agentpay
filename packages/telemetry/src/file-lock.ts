import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

/**
 * `@agentpay/telemetry/file-lock`: one process at a time over a file, by a lock file made with an
 * exclusive create that names its holder, for every lock an agentpay home holds across processes
 * (the spend ledger's, the first unlock secret's write, the policy's read-modify-write, the signer
 * socket's start and stop, the telemetry flusher's). It lives in this package because this is the
 * lowest package every lock's owner already depends on; it imports nothing of telemetry, only
 * node's own modules.
 *
 * A lock names its holder as a process, not only a pid: `<pid> <host> start=<start> pidns=<ns>`,
 * where `start` is when that process started (`proc:<clock ticks after boot>` from
 * `/proc/self/stat` on Linux, `wall:<unix seconds>` elsewhere) and `pidns` the pid namespace it
 * runs in (on Linux, the inode `/proc/self/ns/pid` names). A field this process could not read is
 * left out; a lock with neither (`<pid> <host>`, as earlier releases wrote it) is read as before.
 * A pid alone is not enough: a holder killed mid-write whose pid runs again (in a container, after
 * a restart, the pids are small and the hostname the same, and the wallet is often pid 1) would
 * hold its lock for good, and the new process would wait on a lock naming its own pid.
 *
 * Who a lock names judges it. A holder is of this host when the lock names this hostname and the
 * same pid namespace (when both name one) and a start this system reads the same way. One of this
 * host is held for as long as it runs, however old the lock is: a holder stopped and continued, or
 * a machine that slept, is still the holder, and breaking its lock would give the file two. It is
 * gone, and its lock stale at once, when its pid does not run; when its pid runs a process that
 * started after the one the lock records; or when the pid is this process's own and this process
 * does not hold that lock. Where a start cannot be read the pid alone judges, as before. Age
 * (`staleMs`) judges only what cannot be asked: a lock naming no pid yet (still being written),
 * another host's or another pid namespace's (two containers sharing a home and a hostname see no
 * process at each other's pids, and must not break each other's live lock), or text naming nobody.
 * Left: a dead holder whose pid another process took since, where no start can be read, keeps the
 * lock held until that process ends, which a wait's refusal names (`LockRefusal.words`), so the
 * owner can see what that pid is and remove the file.
 *
 * What the judging reads: this process's own start and namespace once (on Linux one read of
 * `/proc/self/stat` and one `readlink`, a few microseconds; elsewhere the time node started,
 * already in memory), when it first makes a lock. Another process's start is read only for a lock
 * that names a running pid of this host other than this one, so never on a take that finds no
 * lock: on Linux one read of `/proc/<pid>/stat` (microseconds); elsewhere one run of
 * `ps -o lstart= -p <pid>` (a few milliseconds), whose answer is kept for a second, so a wait that
 * tries again every few milliseconds runs it about once a second.
 *
 * A stale lock is broken by one process at a time, the one holding `<lock>.break` (made the same
 * way, held for the few calls a break takes, and judged by the same rule when its holder died
 * mid-break). Under it the lock is read again and, still stale, moved aside (`<lock>.<uuid>`) and
 * looked at there: removed only while it is the stale lock just read, and anything else linked back
 * to the path, never over a lock there. "The lock just read" is told by its device and inode
 * numbers, so the read file is held open from that read until the look: some file systems (ext4)
 * give a file made after another was removed that one's inode number at once, and a live holder's
 * lock made in its place would otherwise be taken for it and removed, leaving two holders. So a
 * break never removes a lock another taker made: with breakers one at a time, nothing changes the
 * lock between the break's read and its move (its holder is gone and no taker can make one while
 * it is there). Breakers that each read the stale lock and then each moved whatever was there by
 * then, unserialised, could evict a live holder's lock, and whichever put-back came last would
 * leave two holders.
 *
 * The next taker settles what a break left aside (`settleAsides`): a stale lock is removed, a live
 * holder's is put back over the taker's own (only while the lock there is still that taker's), and
 * that taker waits. A lock is released only while it is still the holder's own, under every name it
 * has (at the path, and aside where a break moved it), until it has none left. At the path it is
 * released by the same move-and-look a break does, never by removing the path: a break judged by
 * age can remove a live holder's lock and a newer taker make one between the holder's look and its
 * removal, and removing the path then would take the newer taker's lock and give the file two
 * holders at the next take. Moved aside, the file is removed only while it is the holder's own, and
 * anything else is linked back.
 *
 * Every step works on files other processes change between two steps of its own, and a file found
 * gone there has one meaning, which the step acts on rather than failing: the lock gone when a
 * break moves it was removed by another; an aside gone while its breaker looks at it, removes it
 * or links it back was settled by the taker that made the lock since (a stale one removed, a live
 * one put back) or released where it lay by its holder, so that break is over; an aside gone
 * while a taker settles it was settled by another; a name gone while a release removes it was
 * moved by a break, and is looked for again. A dead breaker's `<lock>.break` is broken by the same
 * move-and-look with no lock over it, so two processes can do it at once, and a breaker can find
 * its break lock moved from under it and another breaker beside it. That costs work, never a
 * second holder: every taker settles what is aside before it holds the lock, so a live lock moved
 * aside by either breaker is put back before anyone else holds it.
 */

/** How a lock is judged. */
export interface LockRule {
  /** How old a lock no running pid of this host vouches for must be before it is broken. */
  staleMs: number;
  /**
   * Reads a lock that names a pid and no host (`<pid>`) as a pid of this host: how earlier releases
   * wrote the lock, so a lock one of them holds is judged by its pid too.
   */
  barePid?: boolean;
}

/** A take that waits. */
export interface LockWait extends LockRule {
  /** How long a take waits for another holder before it is refused. */
  waitMs: number;
  /** The pause between two tries; default `LOCK_POLL_MS`. */
  pollMs?: number;
  /** The error a wait that ran out throws, made from what the lock names then. */
  refuse(refusal: LockRefusal): Error;
}

/** The process a lock names: its pid and host, and its start and pid namespace where it read them. */
export interface LockHolder {
  pid: number;
  host: string;
  /** When it started: `proc:<clock ticks after boot>` (Linux) or `wall:<unix seconds>`. */
  start?: string;
  /** The pid namespace it runs in (Linux: the inode `/proc/self/ns/pid` names). */
  pidns?: string;
}

/** What this process writes of itself into a lock it makes, after its pid and host. */
export interface LockSelf {
  start?: string;
  pidns?: string;
}

/** What a wait that ran out found holding the lock. */
export interface LockRefusal {
  path: string;
  waitMs: number;
  /** As the lock reads now; undefined when it names nobody (or is gone). */
  holder: LockHolder | undefined;
  /** Whether that holder is of this host (and so held for as long as it runs). */
  here: boolean;
  /**
   * The words that name the holder and what the owner can do, to follow "held for over N ms":
   * `by pid P on host H, which is running; ...remove <path>`.
   */
  words: string;
}

/** A lock this process holds. */
export interface HeldLock {
  readonly path: string;
  /**
   * Removes the lock while it is still this one (a lock broken and taken since is its new holder's),
   * or this one where a break left it aside. Never throws, and a second call does nothing: a lock
   * that cannot be removed names this pid in a lock this process no longer holds, stale at once.
   */
  release(): void;
}

/** The default pause between two tries of a wait. */
export const LOCK_POLL_MS = 20;

/** What a break names a lock it moves aside: `<lock>.<uuid>`. */
const ASIDE_SUFFIX = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** `<lock>.break`: held by the one process breaking a stale lock. */
const BREAK_SUFFIX = '.break';
/**
 * How many names a release removes, or finds moved, before it leaves the rest: each move is another
 * process's break, and a lock left names this pid in a lock this process no longer holds, stale
 * at once.
 */
const RELEASE_PASSES = 8;
/** What a lock records of its holder after `<pid> <host>`: `key=value` fields. */
const HOLDER_FIELDS = /^(\S+)((?: [a-z]+=\S+)+)$/;
const START_FIELD = /^(proc|wall):(\d+)$/;
const PIDNS_FIELD = /^\d+$/;
/**
 * How much later than the start a `wall:` field records a process found at that pid must have
 * started to be another process. The holder records when node started, a little after the system
 * started the process (what `ps` answers, in whole seconds), so the holder itself always reads as
 * no later; the slack keeps a clock stepped back during a holder's start from reading it as gone.
 */
const WALL_START_SLACK_S = 2;
/** How long a start read of another process (a run of `ps` where there is no `/proc`) is kept. */
const START_READ_KEPT_MS = 1_000;
/** How long a run of `ps` may take before its answer is taken as unread. */
const PS_TIMEOUT_MS = 2_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The lock files this process holds open (`<dev>:<ino>`), shared by every copy of this module in
 * the process (the built form and the sources can both be loaded), so a lock naming this pid is
 * known for this process's own or for one an earlier process with this pid left.
 */
const HELD_KEY = Symbol.for('@agentpay/telemetry/file-lock:held');
const shared = globalThis as unknown as Record<symbol, Set<string> | undefined>;
const heldFiles: Set<string> = shared[HELD_KEY] ?? new Set<string>();
shared[HELD_KEY] = heldFiles;

/** This copy's open lock descriptors, and the key each holds in `heldFiles`. */
const heldKeys = new Map<number, string>();

let ownSelf: LockSelf | undefined;
let selfSet: LockSelf | undefined;
/** Starts of other processes read lately, by `<pid> <start the lock records>`. */
const startReads = new Map<string, { at: number; start: string | undefined }>();

/**
 * The points between two of the helper's own steps where another process can change the files, for
 * a test to replay that change at exactly one of them (`setLockStepHook`).
 */
export type LockStep =
  /**
   * A file read and found stale, held open, moved aside next: the lock (`path`), read again holding
   * `<lock>.break` (`at`); or a dead breaker's `<lock>.break` (`path` and `at` both name it).
   */
  | 'judged'
  /**
   * A taker made the lock (`path`, `at` the same) and wrote its text; what a break left aside is
   * settled next.
   */
  | 'made'
  /** A lock (`path`) moved aside to `at`, by a break or a release; the aside is looked at next. */
  | 'moved'
  /** The aside `at` looked at; it is removed (the file just read) or linked back to `path` next. */
  | 'looked'
  /** The aside `at` linked back to `path`; its name `at` is removed next. */
  | 'linked'
  /**
   * A release found its lock (`path`) under the name `at`: at `path` it is moved aside next (and
   * `moved`, `looked` follow), under an aside's name that name is removed next.
   */
  | 'releasing';

/** Called at each `LockStep` with the lock's path (or its break lock's) and the name in play. */
export type LockStepHook = (step: LockStep, path: string, at: string) => void;

let stepHook: LockStepHook | undefined;

/**
 * Sets (or with none, clears) the hook the helper calls at each `LockStep`. Only a test sets it, to
 * replay another process's move between two steps without waiting on luck; unset, no step calls
 * anything.
 */
export function setLockStepHook(hook?: LockStepHook): void {
  stepHook = hook;
}

function step(name: LockStep, path: string, at: string): void {
  stepHook?.(name, path, at);
}

/**
 * This process as its locks record it after its pid and host (`LockSelf`), read once: its start,
 * and its pid namespace where the system has one; a field it could not read is absent.
 */
export function lockSelf(): LockSelf {
  if (selfSet !== undefined) return selfSet;
  ownSelf ??= readSelf();
  return ownSelf;
}

/**
 * Sets (or with none, clears) what this process takes itself for in the locks it makes and judges.
 * Only a test sets it, to stand for a process in another pid namespace than the locks it reads;
 * unset, `lockSelf` reads this process's own.
 */
export function setLockSelf(self?: LockSelf): void {
  selfSet = self;
}

/** The text a lock this process makes holds: `<pid> <host>`, then what it read of itself. */
export function lockTextOf(self: LockSelf = lockSelf()): string {
  return textFor(process.pid, self);
}

/**
 * The text of a lock made for ANOTHER process of this host, `pid`, a child this process started
 * (a handover: the holder of a lock gives it to that child): its pid and host, its start as this
 * system reads one, and this process's pid namespace, which a child it started shares. On Linux the
 * start is read from `/proc/<pid>/stat` (the fork's, which an exec keeps); elsewhere it is
 * `startedAt` (ms since the epoch), the caller's clock read just before it started the child,
 * which is no later than the system's record of the child's start and within `WALL_START_SLACK_S`
 * of it, so the child reads as itself and a later process at that pid as another. A start that
 * cannot be read is left out, and the pid alone judges the lock. The child takes the lock up with
 * `adoptFileLock`.
 */
export function lockTextFor(pid: number, startedAt: number): string {
  const self = lockSelf();
  const kind = startKind();
  const child: LockSelf = self.pidns === undefined ? {} : { pidns: self.pidns };
  const start =
    kind === 'proc'
      ? procStart(String(pid))
      : kind === 'wall' && Number.isFinite(startedAt)
        ? `wall:${Math.floor(startedAt / 1000)}`
        : undefined;
  if (start !== undefined) child.start = start;
  return textFor(pid, child);
}

function textFor(pid: number, self: LockSelf): string {
  const start = self.start === undefined ? '' : ` start=${self.start}`;
  const pidns = self.pidns === undefined ? '' : ` pidns=${self.pidns}`;
  return `${pid} ${hostname()}${start}${pidns}\n`;
}

/**
 * Takes up the lock at `path` that another process made for this one (`lockTextFor`, a handover):
 * when the lock there names this process's pid and this host, it is held from here as if this
 * process had made it (marked held, so this process does not judge its own pid in it gone, and
 * released as any lock it makes), and its text rewritten as this process's own (`lockTextOf`).
 * Undefined when there is no lock there or it names another. The file is never removed or made
 * anew, so no other process ever finds the path free in between: to them the lock names a running
 * process all along. The helper cannot tell a handover from a lock an earlier process with this
 * pid left (which `tryFileLock` breaks): the caller takes a lock up only on its own word that it
 * was handed one. A file-system failure throws.
 */
export function adoptFileLock(path: string): HeldLock | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r+');
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const named = lockHolderOf(readFileSync(fd, 'utf8'));
    if (named === undefined || named.pid !== process.pid || named.host !== hostname()) {
      closeSync(fd);
      return undefined;
    }
    hold(fd);
    // Moved aside since it was opened (only a break does that): not the lock at the path.
    if (!ours(path, fd)) {
      unhold(fd);
      closeSync(fd);
      return undefined;
    }
    ftruncateSync(fd, 0);
    writeSync(fd, lockTextOf(), 0);
    return heldLock(path, fd);
  } catch (error) {
    unhold(fd);
    closeSync(fd);
    throw error;
  }
}

/**
 * One try at the lock, a stale one broken first: the lock held, or undefined while another holds
 * it (or another process is breaking it). A file-system failure throws.
 */
export function tryFileLock(path: string, rule: LockRule): HeldLock | undefined {
  for (let breaks = 0; ; breaks += 1) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      // One break per try is enough: a lock that is stale again at once is left to the next try.
      if (breaks === 0 && breakStale(path, rule)) continue;
      return undefined;
    }
    let taken: boolean;
    try {
      hold(fd);
      writeSync(fd, lockTextOf());
      step('made', path, path);
      settleAsides(path, fd, rule);
      taken = ours(path, fd);
    } catch (error) {
      releaseFd(path, fd);
      throw error;
    }
    if (taken) return heldLock(path, fd);
    // A live holder's lock was put back over this one: held.
    releaseFd(path, fd);
    return undefined;
  }
}

/**
 * The lock, waited for while another process holds it, one try every `pollMs`; a wait that has
 * lasted `waitMs` throws `refuse`'s error, made from the holder the lock names then.
 */
export async function takeFileLock(path: string, wait: LockWait): Promise<HeldLock> {
  const started = Date.now();
  const pollMs = wait.pollMs ?? LOCK_POLL_MS;
  for (;;) {
    const held = tryFileLock(path, wait);
    if (held !== undefined) return held;
    if (Date.now() - started >= wait.waitMs) throw wait.refuse(refusalOf(path, wait));
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

/** Runs `task` holding the lock (`takeFileLock`), and releases it after, whatever `task` does. */
export async function withFileLock<T>(
  path: string,
  wait: LockWait,
  task: () => Promise<T> | T,
): Promise<T> {
  const held = await takeFileLock(path, wait);
  try {
    return await task();
  } finally {
    held.release();
  }
}

/**
 * Whether a lock (`text`, the file `file` read through one descriptor) is a gone holder's: one
 * naming a holder of this host by whether that process runs, anything else by its age (`staleMs`).
 */
export function staleLock(text: string, file: Stats, rule: LockRule): boolean {
  const named = lockHolderOf(text, rule.barePid === true);
  if (named !== undefined && ofThisHost(named)) return holderGone(named, file);
  return Date.now() - file.mtimeMs > rule.staleMs;
}

/**
 * The process a lock's text names (`<pid> <host>`, then `start=` and `pidns=` where its holder
 * read them, or with `barePid` a lone `<pid>` as this host's), or undefined when it names none. A
 * field of a form this release does not know is left out, and the lock is judged without it.
 */
export function lockHolderOf(text: string, barePid = false): LockHolder | undefined {
  const trimmed = text.trim();
  // No pid 0: `kill(0, 0)` asks this process's group, which always answers.
  const [, pid, rest] = /^([1-9]\d*) (.+)$/.exec(trimmed) ?? [];
  if (pid !== undefined && rest !== undefined) {
    const [, host, fields] = HOLDER_FIELDS.exec(rest) ?? [];
    if (host === undefined || fields === undefined) return { pid: Number(pid), host: rest };
    const holder: LockHolder = { pid: Number(pid), host };
    for (const [, key, value = ''] of fields.matchAll(/ ([a-z]+)=(\S+)/g)) {
      if (key === 'start' && START_FIELD.test(value)) holder.start = value;
      if (key === 'pidns' && PIDNS_FIELD.test(value)) holder.pidns = value;
    }
    return holder;
  }
  const bare = barePid ? /^([1-9]\d*)$/.exec(trimmed)?.[1] : undefined;
  return bare === undefined ? undefined : { pid: Number(bare), host: hostname() };
}

/**
 * Whether a holder a lock names is of this host, and so judged by whether it runs: this hostname,
 * the same pid namespace when both name one, and a start read the way this system reads one. Any
 * other is another system's, whose pids this process cannot ask about.
 */
function ofThisHost(holder: LockHolder): boolean {
  if (holder.host !== hostname()) return false;
  const self = lockSelf();
  if (holder.pidns !== undefined && self.pidns !== undefined && holder.pidns !== self.pidns) {
    return false;
  }
  const kind = startKind();
  return holder.start === undefined || kind === undefined || holder.start.startsWith(`${kind}:`);
}

/**
 * Whether a holder of this host is gone: this process's own pid in a lock (`file`) this process
 * does not hold, a pid that does not run, or one that runs a process started after the one the
 * lock records. Where that start cannot be read, the pid running is the holder.
 */
function holderGone(holder: LockHolder, file: Stats): boolean {
  if (holder.pid === process.pid) return !heldFiles.has(fileKey(file));
  if (!pidRuns(holder.pid)) return true;
  if (holder.start === undefined) return false;
  const now = startRead(holder.pid, holder.start);
  return now !== undefined && laterStart(holder.start, now);
}

/** Whether a process that started at `now` is not the one that recorded `recorded`. */
function laterStart(recorded: string, now: string): boolean {
  const [, kind, then = ''] = START_FIELD.exec(recorded) ?? [];
  const [, nowKind, at = ''] = START_FIELD.exec(now) ?? [];
  if (kind === undefined || kind !== nowKind) return false;
  // Both read from the system's own record of the process: one process, one value.
  if (kind === 'proc') return at !== then;
  return Number(at) - Number(then) > WALL_START_SLACK_S;
}

/** How this system reads a process's start: `proc` on Linux, `wall` (`ps`) elsewhere but Windows. */
function startKind(): 'proc' | 'wall' | undefined {
  if (process.platform === 'linux') return 'proc';
  return process.platform === 'win32' ? undefined : 'wall';
}

/** This process's own start and pid namespace, as `lockSelf` keeps them. */
function readSelf(): LockSelf {
  const self: LockSelf = {};
  const kind = startKind();
  if (kind === 'proc') {
    const start = procStart('self');
    if (start !== undefined) self.start = start;
    const pidns = pidNamespace();
    if (pidns !== undefined) self.pidns = pidns;
  } else if (kind === 'wall') {
    // When node started this process: the system's own record of it is no later.
    self.start = `wall:${Math.floor(performance.timeOrigin / 1000)}`;
  }
  return self;
}

/**
 * The start of the process now at `pid`, as a lock records one (`proc:` or `wall:`), or undefined
 * when it cannot be read; a read is kept a second for the same pid and recorded start, so a wait
 * that tries every few milliseconds runs `ps` about once a second. Kept, a read can only keep a
 * lock held a moment longer: a pid whose process changed since is read anew under the newer
 * holder's recorded start, and a process found later than the one recorded stays later.
 */
function startRead(pid: number, recorded: string): string | undefined {
  const key = `${pid} ${recorded}`;
  const now = Date.now();
  const kept = startReads.get(key);
  if (kept !== undefined && now - kept.at < START_READ_KEPT_MS) return kept.start;
  const start = startKind() === 'proc' ? procStart(String(pid)) : psStart(pid);
  for (const [old, read] of startReads) {
    if (now - read.at >= START_READ_KEPT_MS) startReads.delete(old);
  }
  startReads.set(key, { at: now, start });
  return start;
}

/**
 * A process's start from `/proc/<pid>/stat` (`proc:<field 22>`, clock ticks after boot), or
 * undefined when it cannot be read. The command name (field 2) is in parentheses and may hold
 * spaces and parentheses itself, so the fields are counted after the last `)`.
 */
function procStart(pid: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  // Field 3 (the state) is the first after the name: field 22 is the 20th.
  const ticks = fields[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? `proc:${ticks}` : undefined;
}

/** This process's pid namespace, the inode `/proc/self/ns/pid` names, or undefined. */
function pidNamespace(): string | undefined {
  try {
    return /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * A process's start from `ps -o lstart= -p <pid>` (`wall:<unix seconds>`), or undefined when `ps`
 * cannot answer (none, a sandbox that refuses it, a pid gone since). Asked in the C locale and in
 * UTC, so its words are the same in every process whatever its own settings.
 */
function psStart(pid: number): string | undefined {
  let out: string;
  try {
    const ran = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PS_TIMEOUT_MS,
    });
    if (ran.status !== 0 || typeof ran.stdout !== 'string') return undefined;
    out = ran.stdout.trim();
  } catch {
    return undefined;
  }
  // `Thu Nov 26 04:31:24 2026`
  const [, month = '', day, hour, minute, second, year] =
    /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(out) ?? [];
  const index = MONTHS.indexOf(month);
  if (index === -1) return undefined;
  const at = Date.UTC(
    Number(year),
    index,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return Number.isFinite(at) ? `wall:${at / 1000}` : undefined;
}

/** Whether a process with this pid runs (one this process may not signal still does). */
export function pidRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) === 'EPERM';
  }
}

/**
 * The words naming who holds `path` now, for a wait's refusal (`takeFileLock`'s, or a caller's
 * own wait around `tryFileLock`).
 */
export function refusalOf(path: string, wait: LockRule & { waitMs: number }): LockRefusal {
  let text = '';
  try {
    text = readLock(path)?.text ?? '';
  } catch {
    // Named as a holder unread below; the wait's refusal is what matters.
  }
  const holder = lockHolderOf(text, wait.barePid === true);
  const here = holder !== undefined && ofThisHost(holder);
  let words: string;
  if (holder === undefined) {
    words =
      `by a process that names no pid in it; try again, or remove ${path} if no agentpay ` +
      'is running';
  } else if (here && holder.pid === process.pid) {
    // Never "is pid N an agentpay process": N is the reader's own. A lock naming it that this
    // process does not hold is broken at the next try; one it holds, it waits on itself.
    words =
      `by pid ${holder.pid} on host ${holder.host}, which is this process's own pid: either this ` +
      'process holds the lock already and waits on itself, or an earlier process with this pid ' +
      'left it, and the next try removes it; try again';
  } else if (here) {
    words =
      `by pid ${holder.pid} on host ${holder.host}, which is running; the lock is held for as ` +
      `long as that pid runs: if pid ${holder.pid} is not an agentpay process (its holder ended ` +
      `and the pid was taken since), remove ${path}`;
  } else if (holder.host === hostname()) {
    words =
      `by pid ${holder.pid} on host ${holder.host} in another pid namespace (another container ` +
      `or system sharing this home under this hostname); try again, or remove ${path} if no ` +
      `agentpay there is running as pid ${holder.pid}`;
  } else {
    words =
      `by pid ${holder.pid} on host ${holder.host}; try again, or remove ${path} if no agentpay ` +
      `on ${holder.host} is running as pid ${holder.pid}`;
  }
  return { path, waitMs: wait.waitMs, holder, here, words };
}

function heldLock(path: string, fd: number): HeldLock {
  let open = true;
  return {
    path,
    release: () => {
      if (!open) return;
      open = false;
      try {
        releaseFd(path, fd);
      } catch {
        // Left: it names this pid in a lock this process no longer holds, stale at once.
      }
    },
  };
}

/** Marks the lock file `fd` holds open as this process's own (`heldFiles`). */
function hold(fd: number): void {
  const key = fileKey(fstatSync(fd));
  heldFiles.add(key);
  heldKeys.set(fd, key);
}

/** Unmarks it, before its descriptor is closed and its inode can be another file's. */
function unhold(fd: number): void {
  const key = heldKeys.get(fd);
  if (key === undefined) return;
  heldKeys.delete(fd);
  heldFiles.delete(key);
}

function fileKey(file: Stats): string {
  return `${file.dev}:${file.ino}`;
}

/**
 * Removes the lock `fd` made under every name it has: at the path while it is still this one (one
 * taken since is its new holder's), and where a break moved it aside. At the path the lock is
 * moved aside and removed there only while it is this one (`moveAsideIfStill`), never removed by
 * name: between finding it there and removing it, a break judged by age can remove it and a newer
 * taker make the lock, which removing the path would take from that taker. A break can move it
 * between finding a name and removing it (that name is then gone, and the lock is looked for
 * again), and one linking it back gives it two names for a moment, so the release goes on until
 * the lock has no name left (`nlink` 0), when nothing can put it back where a later taker would
 * find it. A name that is neither the path nor an aside (moved by hand) is left alone. Once done,
 * this process no longer holds the lock, so a name left behind is stale at once.
 */
function releaseFd(path: string, fd: number): void {
  try {
    for (let pass = 0; pass < RELEASE_PASSES; pass += 1) {
      const own = fstatSync(fd);
      if (own.nlink === 0) return;
      if (ours(path, fd)) {
        step('releasing', path, path);
        moveAsideIfStill(path, own);
        continue;
      }
      const name = ownAside(path, fd);
      if (name === undefined) return;
      step('releasing', path, name);
      try {
        // An aside's name is never another lock's: removed by name.
        unlinkSync(name);
      } catch (error) {
        // Moved by a break, or put back by a taker, since it was found: looked for again.
        if (errno(error) !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    // The lock's directory itself is gone, and with it every name the lock had.
    if (errno(error) !== 'ENOENT') throw error;
  } finally {
    unhold(fd);
    closeSync(fd);
  }
}

/** Whether `path` is the file `fd` holds open; false when there is no lock. */
function ours(path: string, fd: number): boolean {
  try {
    return same(statSync(path), fstatSync(fd));
  } catch (error) {
    if (errno(error) === 'ENOENT') return false;
    throw error;
  }
}

/** The paths of the locks a break moved aside from `path` and has not removed. */
function asidesOf(path: string): string[] {
  const dir = dirname(path);
  const name = basename(path);
  return readdirSync(dir)
    .filter((entry) => entry.startsWith(name) && ASIDE_SUFFIX.test(entry.slice(name.length)))
    .map((entry) => join(dir, entry));
}

/** The file at `path`, read through one descriptor: its stat and its text; none if it is gone. */
function readLock(path: string): LockRead | undefined {
  return withLockRead(path, (read) => read);
}

/** A lock file read through one descriptor: its stat and its text. */
interface LockRead {
  held: Stats;
  text: string;
}

/**
 * Runs `act` on the file at `path` (its stat and its text, read through one descriptor) while that
 * descriptor is still open, and closes it after; undefined, with `act` not run, if it is gone. A
 * step that judges a file and then acts on it by its identity (`same`: its device and inode
 * numbers) holds it open in between: a file system may give a file made after another was
 * removed the removed one's inode number at once (ext4 does, the next free one; APFS and tmpfs
 * never reuse one so soon), and a file held open keeps its number while it is open, removed or
 * not. Without that, a live holder's lock made in the place of the stale one just read could take
 * its number and be judged that stale lock, and removed.
 */
function withLockRead<T>(path: string, act: (read: LockRead) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return act({ held: fstatSync(fd), text: readFileSync(fd, 'utf8') });
  } finally {
    closeSync(fd);
  }
}

/**
 * Settles, as the one that just made the lock (`fd`), what a break left aside: a stale lock (a
 * break that died part-way, or one still at work) is removed, the break lock's own included; a live
 * holder's lock (one a break moved and could not link back) is put back over the one just made,
 * which then is not this try's, and its holder holds the lock again where it is looked for. One is
 * put back only while the lock at the path is still this try's own, so a put-back never takes the
 * place of another's lock; a live lock left aside then waits for the next taker. A live break lock
 * aside is its breaker's to remove. An aside that is the lock just made, under a second name (a
 * break moved it and linked it back, and has not yet removed the aside), is left to that break or
 * to this lock's release: it is never renamed over the path, where both names are one file, which
 * POSIX makes a rename that does nothing and some systems have made one that removes the source.
 * Each aside is judged and acted on while it is held open (`withLockRead`). An aside gone by the
 * time it is read, removed or put back was settled by another taker, removed by its breaker, or
 * released by its holder: there is nothing left to do with it.
 */
function settleAsides(path: string, fd: number, rule: LockRule): void {
  for (const aside of asidesOf(path)) {
    try {
      withLockRead(aside, (read) => {
        if (same(read.held, fstatSync(fd))) return;
        if (staleLock(read.text, read.held, rule)) unlinkSync(aside);
        else if (ours(path, fd)) renameSync(aside, path);
      });
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }
  for (const aside of asidesOf(path + BREAK_SUFFIX)) {
    try {
      withLockRead(aside, (read) => {
        if (staleLock(read.text, read.held, rule)) unlinkSync(aside);
      });
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }
}

/** The aside that is the file `fd` holds open, where a break left it; undefined if none. */
function ownAside(path: string, fd: number): string | undefined {
  const own = fstatSync(fd);
  for (const aside of asidesOf(path)) {
    try {
      if (same(statSync(aside), own)) return aside;
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

/**
 * Removes the lock at `path` if it is stale, holding `<lock>.break` while it does; true to try the
 * lock again at once, false while it is held or another process is breaking it.
 */
function breakStale(path: string, rule: LockRule): boolean {
  const first = readLock(path);
  if (first === undefined) return true;
  if (!staleLock(first.text, first.held, rule)) return false;
  const breakPath = path + BREAK_SUFFIX;
  let fd: number;
  try {
    fd = openSync(breakPath, 'wx', 0o600);
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
    // Another breaker's, or a dead one's: that one is removed by the same move-and-look, held
    // open from its judging to its move, so a live breaker's break lock made since in its place
    // cannot take its inode number and be removed for it.
    withLockRead(breakPath, (held) => {
      if (!staleLock(held.text, held.held, rule)) return;
      step('judged', breakPath, breakPath);
      moveAsideIfStill(breakPath, held.held);
    });
    return false;
  }
  try {
    hold(fd);
    writeSync(fd, lockTextOf());
    // Read again under the break lock: what is there now is what the move takes, held open until
    // the move has looked at it (`withLockRead`).
    const broken = withLockRead(path, (read) => {
      if (!staleLock(read.text, read.held, rule)) return false;
      step('judged', path, breakPath);
      moveAsideIfStill(path, read.held);
      return true;
    });
    return broken ?? true;
  } finally {
    releaseFd(breakPath, fd);
  }
}

/**
 * Moves the file at `path` aside and removes it there while it is `held` (the file just read, or
 * the lock a release holds open). The caller holds that file open until this returns, so no file
 * made since can have its device and inode numbers (`withLockRead`): a file the move finds with
 * them is that file. Anything else (what a holder judged by its age left and made again, or a
 * newer taker's lock a release found at its path) is linked back to the path, never over a file
 * there, and left aside when one is there by then, for the next taker to settle.
 * Death after the move leaves the file aside, for the next taker to remove or put back.
 *
 * Once the move has emptied the path, a taker can make the lock there and settle the asides at once
 * (`settleAsides`), and a holder can release where its lock lies: the aside found gone at any step
 * after the move was settled by one of them (a stale one removed, a live one put back, a released
 * one removed), and this break is over. A lock found at the path when the aside is linked back was
 * made since by a taker, which settles the aside before it holds the lock (or the next one does).
 */
function moveAsideIfStill(path: string, held: Stats): void {
  const aside = `${path}.${randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    // Gone already: removed by another, so there is nothing to break.
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
  step('moved', path, aside);
  let moved: Stats;
  try {
    moved = statSync(aside);
  } catch (error) {
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
  step('looked', path, aside);
  try {
    if (same(moved, held)) {
      unlinkSync(aside);
      return;
    }
    linkSync(aside, path);
  } catch (error) {
    const code = errno(error);
    if (code === 'ENOENT' || code === 'EEXIST') return;
    throw error;
  }
  step('linked', path, aside);
  try {
    unlinkSync(aside);
  } catch (error) {
    // Its holder released it under both names while it had them.
    if (errno(error) !== 'ENOENT') throw error;
  }
}

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}
