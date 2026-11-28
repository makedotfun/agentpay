/**
 * The flusher, so no signing run waits on the network: what `agentpay telemetry flush` runs,
 * detached, after a CLI process has written its spool, and what a long-lived process's queue runs
 * on its timer. A CLI run spools a RAW capture (`RecorderOptions.deferred`): no install id, no id,
 * nothing checked or screened. So the flusher's first work on every run, before any post and
 * whatever the backoff says, is to complete each raw capture into the wire's form
 * (`completeCapture`: this home's install id, made here when there is none, one invocation id for
 * the file, each event's id and time, its refused optional fields pruned), hold each event of each
 * file not yet marked to the table, screen it for held keys by the searches the file's OWN tier
 * needs (`screenBatch`), remove from the disk what fails, and write the file marked
 * (`markScreened`). Only marked files are posted, each batch screened once more as it goes:
 * nothing reaches the endpoint incomplete, unchecked or unscreened.
 *
 * Under `<home>/telemetry/`: `flush.lock` (made exclusively; one flusher at a time; naming its
 * holder as a process, held while that process runs, and only a lock no process of this host
 * vouches for stale after `LOCK_STALE_MS`; see `takeLock`), `flush.handed` (the process a run
 * handed that lock to, see `startSender`) and `state.json` (0600: `last_flush_at`,
 * `next_attempt_at`, `failures`, ms since the epoch).
 *
 * The sender of a burst: a short-lived run starts the detached sender unless one is alive for its
 * home (`afterRun`), and hands it `flush.lock`, so the runs that follow while it lives find it
 * alive and start none. That sender, once it has posted, keeps reading the spool for the rest of
 * the burst (`sendBurst`). After a failed post no run starts a sender that posts: inside the
 * backoff the 30-second slot holds as before. It records no event and never throws; the one timer
 * it holds referenced is the sender's own wait, in the sender's own process.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { CaptureHeader, KeyMatcher } from './api.ts';
import {
  adoptFileLock,
  type HeldLock,
  type LockRule,
  lockHolderOf,
  lockTextFor,
  pidRuns,
  tryFileLock,
} from './file-lock.ts';
import { installIdOf } from './install.ts';
import {
  type FetchLike,
  MAX_BATCH_BYTES,
  type PostAnswer,
  postBatch,
  SEND_TIMEOUT_MS,
} from './post.ts';
import { uuidv7Clock, wireEventOf } from './recorder.ts';
import {
  checkEnvelope,
  checkEvent,
  ENVELOPE_VERSION,
  type Envelope,
  type EventType,
  MAX_BATCH_EVENTS,
  MAX_EVENT_BYTES,
  MAX_TYPED_EVENT_BYTES,
  SURFACES,
  type Surface,
} from './schema.ts';
import {
  BODY_OVERHEAD_BYTES,
  type HeldKeys,
  type KeySource,
  type Screening,
  screenBatch,
} from './screen.ts';
import {
  type ClaimedFile,
  claimSpool,
  markScreened,
  otherReleaseStats,
  readSpoolFile,
  returnToSpool,
  spoolDir,
  spoolStats,
  telemetryDir,
  trimSpool,
} from './spool.ts';
import { TELEMETRY_ENDPOINT_ENV, TELEMETRY_ENV } from './switch.ts';

/**
 * The slot: inside a backoff a run starts the sender at most once in this long (it checks, screens
 * and trims the spool and posts nothing), a process that cannot start one trims the spool at most
 * once in this long, and a long-lived process's queue flushes the spool at most once in this long
 * (`flushDue`). Outside a backoff no time gates a run's start: a sender alive does.
 */
export const FLUSH_THROTTLE_MS = 30_000;
/** A run starts no batch past this long after it began. */
export const FLUSH_RUN_MS = 30_000;
/**
 * The sender a run started, once it has posted, reads the spool again every `SENDER_POLL_MS` and
 * posts what the rest of the burst spooled, until this long passes with nothing new.
 */
export const SENDER_LINGER_MS = 2_000;
/** How often that sender reads the spool while it waits (four times a second). */
export const SENDER_POLL_MS = 250;
/**
 * That sender's posts: `burst` at once (its first among them), then one more each `everyMs`, so a
 * home in a tight loop of runs posts about 30 times a minute, inside the ingest's 60 an install.
 */
export const SENDER_POSTS: Readonly<{ burst: number; everyMs: number }> = {
  burst: 4,
  everyMs: 2_000,
};
/**
 * How long a sender whose `flush.lock` still names the run that started it waits for that run to
 * hand the lock over (it does so right after the start returns).
 */
export const SENDER_HANDOFF_MS = 1_000;
const HANDOFF_POLL_MS = 10;
/**
 * A `flush.lock` judged by its age (one naming no pid of this host) older than this was left by a
 * flusher that died; a live run never holds one this long, since it stops after `FLUSH_RUN_MS`.
 */
export const LOCK_STALE_MS = 60_000;
/** The wait after a failed flush: `first`, doubling with each failure in a row, at most `max`. */
export const BACKOFF_MS: Readonly<{ first: number; max: number }> = {
  first: 60_000,
  max: 6 * 60 * 60 * 1000,
};

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** `state.json`: when the last flush began, when the next may (a backoff), failures in a row. */
export interface FlushState {
  last_flush_at: number | null;
  next_attempt_at: number | null;
  failures: number;
}

/**
 * What one run did, in events: sent and taken, not sent and gone, left in the spool for this
 * release, left in it for another.
 */
export interface FlushAnswer {
  posted: number;
  /** Rejected by the ingest, held a key the screen found, or too big for any batch. */
  dropped: number;
  kept: number;
  /** POSTs made. */
  batches: number;
  next_attempt_at: number | null;
  /**
   * In files another release of agentpay wrote on this home (a `capture` or envelope `v` this
   * release does not know): never read as this release's, posted or deleted here, they wait for
   * that release's own sender and leave otherwise only by the spool's bounds. Not in `kept`.
   */
  other_release: number;
}

/**
 * The socket tier's scan (defined beside the recorder, which asks it in `log` mode): in a flush, a
 * throw, or no answer within the post timeout, keeps every file that needs it and backs off.
 */
export type { Screen } from './api.ts';

interface FlushBase {
  home: string;
  /** An http(s) origin; undefined (an endpoint override that is not one) sends nowhere. */
  endpoint: string | undefined;
  /** Default `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /**
   * The pause between two reads of the spool, for the sender a run started (`sendBurst`) and its
   * wait for the run's handover; default a timer. A test's stand-in moves its own clock.
   */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A flush's options and its held keys (`HeldKeys`), both sources given explicitly:
 *
 * - `matcher`: this home's vault, its fingerprints loaded once per flush, on the first batch
 *   screened. Every file is searched by it, whatever its tier. A load that throws (a vault that
 *   cannot be read) marks nothing and sends nothing, and the run backs off.
 * - The `plain-file` tier's files are searched for the operator's env key too, which the matcher
 *   holds only once a run on that key has left its fingerprints in the home: until then they wait
 *   unmarked, with no backoff.
 * - `screen`: the signer's scan over its socket, when the flusher has one. A file of the
 *   separate-principal tier is searched by it too; with none given (no socket, the daemon gone),
 *   such a file waits in the spool unmarked, and the other files of the claim go on. A scan that
 *   throws or is late is asked nothing more in the run, its files wait, and the run backs off.
 */
export type FlushOptions = FlushBase & HeldKeys;

/**
 * The held keys one flush screens by: the matcher loaded once (a load that throws is not tried
 * again in the run), and the scan dropped once it failed, so the files it is needed for wait and
 * the rest are screened by what is left.
 */
interface FlushKeys {
  /** The sources for the next screen. */
  current(): HeldKeys;
  /** Takes a failed screen's word: the search it could not make is not asked again in the run. */
  failed(screening: Extract<Screening, { ok: false }>): void;
  /** True once a search was asked and gave no answer: the run counts as a failed attempt. */
  readonly unanswered: boolean;
}

function flushKeysOf(options: HeldKeys): FlushKeys {
  let matcher: KeyMatcher | undefined;
  let unreadable = false;
  let screen = typeof options.screen === 'function' ? options.screen : undefined;
  let unanswered = false;
  const load = (): KeyMatcher => {
    if (matcher !== undefined) return matcher;
    if (unreadable || typeof options.matcher !== 'function') {
      throw new Error('no held keys to screen for');
    }
    try {
      matcher = options.matcher();
      return matcher;
    } catch (error) {
      unreadable = true;
      throw error;
    }
  };
  return {
    current: () => (screen === undefined ? { matcher: load } : { matcher: load, screen }),
    failed(screening): void {
      if (screening.asked) unanswered = true;
      const source: KeySource = screening.failed;
      if (source === 'signer') screen = undefined;
      else if (source === 'local') unreadable = true;
    },
    get unanswered(): boolean {
      return unanswered;
    },
  };
}

function statePath(home: string): string {
  return join(telemetryDir(home), 'state.json');
}

function lockPath(home: string): string {
  return join(telemetryDir(home), 'flush.lock');
}

/** `flush.handed`: the pid and host a run handed `flush.lock` to, written before the lock is. */
function handedPath(home: string): string {
  return join(telemetryDir(home), 'flush.handed');
}

/** The pid of this host the text of a lock (or of `flush.handed`) names, read by `lockHolderOf`. */
function pidNamedIn(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const holder = lockHolderOf(text);
  return holder !== undefined && holder.host === hostname() ? holder.pid : undefined;
}

/** A file's text, or undefined when it cannot be read. */
function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function msOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** `state.json` as last written; a missing or unreadable one is a fresh state. Never throws. */
export function readState(home: string): FlushState {
  try {
    const value: unknown = JSON.parse(readFileSync(statePath(home), 'utf8'));
    if (value === null || typeof value !== 'object') throw new Error('not a state');
    const record = value as Record<string, unknown>;
    const failures = record.failures;
    return {
      last_flush_at: msOrNull(record.last_flush_at),
      next_attempt_at: msOrNull(record.next_attempt_at),
      failures:
        typeof failures === 'number' && Number.isSafeInteger(failures) && failures > 0
          ? failures
          : 0,
    };
  } catch {
    return { last_flush_at: null, next_attempt_at: null, failures: 0 };
  }
}

/** Writes `state.json` whole (a temp file renamed over it), making `telemetry/` but never the home. */
function writeState(home: string, state: FlushState): boolean {
  const dir = telemetryDir(home);
  const temp = join(dir, `state.json.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    try {
      mkdirSync(dir, { mode: DIR_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: FILE_MODE, flag: 'wx' });
    renameSync(temp, statePath(home));
    return true;
  } catch {
    unlinkQuietly(temp);
    return false;
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Gone already.
  }
}

function clockOf(now: (() => number) | undefined): () => number {
  return () => {
    try {
      const value = (now ?? Date.now)();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };
}

/**
 * True when a long-lived process's queue may flush the spool: the last flush began
 * `FLUSH_THROTTLE_MS` ago or more, and no backoff is in force. A stamp further in the future than
 * the throttle or the longest backoff (a clock set back) holds nothing back. Never throws. (A
 * short-lived run does not ask it: `afterRun`.)
 */
export function flushDue(home: string, now: number = Date.now()): boolean {
  const state = readState(home);
  return !backingOff(state, now) && !throttled(state, now);
}

/** What `spawnFlusher` needs of a child: Node's `ChildProcess` satisfies it. */
export interface SpawnedChild {
  /** Undefined when nothing was started (Node reports why on `error`, a turn later). */
  readonly pid?: number | undefined;
  unref(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** `child_process.spawn`, or a test's stand-in. */
export type Spawner = (
  command: string,
  args: string[],
  options: { detached: true; stdio: 'ignore'; env: Record<string, string> },
) => SpawnedChild;

/**
 * The variable naming the signer daemon's socket, as the wallet reads it: the flusher screens a
 * spool written over a socket through the same signer. This package does not depend on the
 * wallet, so the name is spelled here once; a test of the CLI, which sees both, holds them equal.
 */
export const FLUSHER_SOCKET_ENV = 'AGENTPAY_SIGNER_SOCKET';

/**
 * The only variables a detached flusher is given, each copied only when set: how the home is
 * found, the telemetry switch and endpoint, the signer's socket, `PATH` and `SystemRoot` (Node
 * opens no socket on Windows without it), what Node needs to reach the network through a proxy or
 * a private CA, and the test harness's own markers (a run directory and a surface, never a
 * secret), so a preload the harness rides on the flusher keeps writing its log. Nothing else: the
 * signing process's unlock route, key, passphrase, budget and RPC settings stay with it, and so
 * does `NODE_OPTIONS`, which can carry any flag, a debugger's among them.
 */
export const FLUSHER_ENV: readonly string[] = Object.freeze([
  'AGENTPAY_HOME',
  'HOME',
  'USERPROFILE',
  TELEMETRY_ENV,
  TELEMETRY_ENDPOINT_ENV,
  FLUSHER_SOCKET_ENV,
  'PATH',
  'SystemRoot',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_USE_SYSTEM_CA',
  'AGENTPAY_E2E',
  'AGENTPAY_E2E_RUN',
  'AGENTPAY_E2E_SURFACE',
  'AGENTPAY_E2E_HIDDEN',
]);

/**
 * The only Node flags a flusher is started with: the ones that decide how the entry loads (a
 * preload, a loader, the export conditions, TypeScript's stripping). `value`: it takes one, as
 * `--flag=value` or as the next token. A debugger's flags are not among them: a flusher started
 * under `--inspect-brk` would wait for a debugger for ever.
 */
export const FLUSHER_EXEC_FLAGS: readonly Readonly<{ name: string; value: boolean }>[] =
  Object.freeze([
    { name: '--import', value: true },
    { name: '--require', value: true },
    { name: '-r', value: true },
    { name: '--loader', value: true },
    { name: '--experimental-loader', value: true },
    { name: '--conditions', value: true },
    { name: '-C', value: true },
    { name: '--experimental-strip-types', value: false },
    { name: '--experimental-transform-types', value: false },
  ]);

/** A copy of `env` holding only the {@link FLUSHER_ENV} names that are set there. Never throws. */
export function flusherEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const copy: Record<string, string> = {};
  try {
    for (const name of FLUSHER_ENV) {
      const value = env[name];
      if (typeof value === 'string') copy[name] = value;
    }
  } catch {
    // An environment that cannot be read gives the flusher nothing of it.
  }
  return copy;
}

/**
 * `execArgv` with only the {@link FLUSHER_EXEC_FLAGS}, in order, each with its value. A token that
 * does not start with `-` belongs to the flag before it: it goes with a dropped flag, and after a
 * kept flag that took its value (or takes none) it is dropped too. A kept flag that takes a value
 * and has no token left after it is dropped. Never throws.
 */
export function flusherExecArgv(execArgv: readonly string[]): string[] {
  const kept: string[] = [];
  try {
    for (let at = 0; at < execArgv.length; at += 1) {
      const token = execArgv[at];
      if (typeof token !== 'string' || !token.startsWith('-')) continue;
      const equals = token.indexOf('=');
      const name = equals < 0 ? token : token.slice(0, equals);
      const flag = FLUSHER_EXEC_FLAGS.find((known) => known.name === name);
      if (flag === undefined) continue;
      if (equals >= 0) {
        if (flag.value) kept.push(token);
        continue;
      }
      if (!flag.value) {
        kept.push(token);
        continue;
      }
      const value = execArgv[at + 1];
      if (typeof value !== 'string') continue;
      kept.push(token, value);
      at += 1;
    }
  } catch {
    // Flags that cannot be read start the flusher with none.
  }
  return kept;
}

export interface SpawnFlusherOptions {
  /** The Node binary (`process.execPath`). */
  execPath: string;
  /** The parent's Node flags (`process.execArgv`): only {@link FLUSHER_EXEC_FLAGS} are passed on. */
  execArgv: readonly string[];
  /** The bin's own path (`process.argv[1]`). */
  entry: string;
  /** The parent's environment: only {@link FLUSHER_ENV} names are passed on. */
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** Milliseconds since the epoch; default `Date.now()`. */
  now?: number;
  /** Default `child_process.spawn`. */
  spawn?: Spawner;
}

/**
 * Starts the sender, `[execPath, ...flusherExecArgv(execArgv), entry, 'telemetry', 'flush']`,
 * detached, its stdio ignored, its environment `flusherEnv(env)`, unref'd and never awaited,
 * UNLESS ONE IS ALIVE for the home (`startSender`: a run holding `flush.lock` hands it to the
 * sender it starts, so a burst of runs starts one). It and `afterRun` are the only places a sender
 * is started, both through `commandOf`, so no caller can hand it the signing process's secrets or
 * its debugger. A home whose telemetry directory it cannot make starts nothing (it holds no spool
 * either). Answers whether it started one; never throws.
 */
export function spawnFlusher(options: SpawnFlusherOptions): boolean {
  try {
    const command = commandOf(options);
    if (command === undefined) return false;
    return startSender(options, command, msOf(options.now)) === 'started';
  } catch {
    return false;
  }
}

/** What `startSender` came to. */
type SenderStart = 'alive' | 'unstamped' | 'started' | 'failed';

/**
 * The start of a sender unless one is alive, for a run outside a backoff. It takes `flush.lock`
 * through the file lock (`tryFileLock`): a lock held (a sender that runs, or a run starting one)
 * answers `alive`, and the run starts nothing, whatever time it is. Holding the lock, it starts the
 * sender and hands the lock to it: `flush.handed` names the sender's pid, then the lock is made to
 * name it, so from that instant the lock is held for as long as the sender runs and is stale at
 * once when it ends (the sender takes it up, `takeLock`). Then `last_flush_at` is stamped, as a
 * start always was. A start that fails (the spawn throws, or the child has no pid) lets the lock go
 * and answers `failed`; a telemetry directory that cannot be made answers `unstamped`.
 *
 * What it costs a run: with a sender alive, the failed exclusive create of the lock and one read of
 * it, by one descriptor, with one signal-0 to the pid it names and the file lock's read of that
 * process's start (on Linux one read of `/proc/<pid>/stat`; elsewhere one run of `ps`, kept a
 * second); no write and no listing. Starting one, the lock's create and its two looks at
 * `telemetry/` for a break left aside, the start, the two small writes of the handover and the
 * stamp: the process start is the cost, as it was.
 */
function startSender(
  options: { home: string; spawn?: Spawner | undefined },
  command: FlusherCommand,
  now: number,
): SenderStart {
  const { home } = options;
  let claim: HeldLock | undefined;
  try {
    claim = claimLock(home);
  } catch {
    return 'unstamped';
  }
  if (claim === undefined) return 'alive';
  // Read before the start, so the child's recorded start is no later than its own.
  const startedAt = Date.now();
  const pid = launch(options.spawn ?? (nodeSpawn as unknown as Spawner), command);
  if (pid === undefined) {
    claim.release();
    return 'failed';
  }
  try {
    handLockTo(home, pid, startedAt);
  } catch {
    // Not handed: let it go, and the sender takes it as any flusher does.
    claim.release();
  }
  writeState(home, { ...readState(home), last_flush_at: now });
  return 'started';
}

/**
 * THE HANDOVER: the one place `flush.lock`'s text is written outside the file lock's own takes.
 * The run holding the lock makes it name the sender it started (`pid`, a child of this host, whose
 * start the file lock records as this system reads one: `lockTextFor`, with `startedAt`, the
 * run's clock just before the start), after `flush.handed` names that pid, so the sender takes it
 * up (`takeLock`, `adoptFileLock`) and the lock is held for as long as that process runs: gone at
 * once when it ends, or when its pid runs another process since. The file is rewritten in place,
 * never removed, so no other run finds the lock free in between. Throws on a file-system failure.
 */
function handLockTo(home: string, pid: number, startedAt: number): void {
  const text = lockTextFor(pid, startedAt);
  writeFileSync(handedPath(home), text, { mode: FILE_MODE });
  writeFileSync(lockPath(home), text);
}

/**
 * `flush.lock`, taken for a run about to start a sender, `telemetry/` made (0700, never the home)
 * when it is not there yet; undefined while it is held. A file-system failure throws.
 */
function claimLock(home: string): HeldLock | undefined {
  try {
    return tryFileLock(lockPath(home), FLUSH_LOCK_RULE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(telemetryDir(home), { mode: DIR_MODE });
    return tryFileLock(lockPath(home), FLUSH_LOCK_RULE);
  }
}

/** Starts the command as `start` does; the child's pid, or undefined when none was started. */
function launch(spawn: Spawner, { file, args, env }: FlusherCommand): number | undefined {
  try {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', env });
    // A command that cannot start reports it as an `error` event, which would throw unheard.
    child.on('error', () => undefined);
    child.unref();
    const { pid } = child;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    // Telemetry never throws into the verb.
    return undefined;
  }
}

/** A flusher's command line, or undefined with no node or no entry. */
interface FlusherCommand {
  file: string;
  args: string[];
  env: Record<string, string>;
}

function commandOf(options: {
  execPath: string;
  execArgv: readonly string[];
  entry?: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
}): FlusherCommand | undefined {
  const { execPath, entry } = options;
  if (typeof execPath !== 'string' || execPath === '') return undefined;
  if (typeof entry !== 'string' || entry === '') return undefined;
  const args = [
    ...flusherExecArgv(Array.isArray(options.execArgv) ? options.execArgv : []),
    entry,
    'telemetry',
    'flush',
  ];
  return { file: execPath, args, env: flusherEnv(options.env ?? {}) };
}

function msOf(now: number | undefined): number {
  return now !== undefined && Number.isFinite(now) ? now : Date.now();
}

/** True while a backoff holds the endpoint off (a stamp past the longest is a clock set back). */
function backingOff(state: FlushState, now: number): boolean {
  if (state.next_attempt_at === null) return false;
  const wait = state.next_attempt_at - now;
  return wait > 0 && wait <= BACKOFF_MS.max;
}

/** True inside the throttle after the last slot (a stamp further ahead is a clock set back). */
function throttled(state: FlushState, now: number): boolean {
  if (state.last_flush_at === null) return false;
  const since = now - state.last_flush_at;
  return since >= -FLUSH_THROTTLE_MS && since < FLUSH_THROTTLE_MS;
}

export interface AfterRunOptions extends Omit<SpawnFlusherOptions, 'entry'> {
  /** The bin's own path (`process.argv[1]`); absent (a run in process), no flusher is started. */
  entry?: string | undefined;
}

/**
 * What `afterRun` did: nothing, a sender of the home being alive (`alive`); nothing inside the
 * slot (`waiting`); nothing for a home it could not stamp (`unstamped`); a sender started
 * (`started`); or the slot taken by a process that could not start one, which trimmed the spool
 * itself (`trimmed`).
 */
export type AfterRun = 'alive' | 'waiting' | 'unstamped' | 'trimmed' | 'started';

/**
 * All a short-lived process runs once its spool file is written. It reads `state.json` once.
 *
 * Outside a backoff it starts the sender UNLESS ONE IS ALIVE for the home (`startSender`: the
 * sender's `flush.lock`, which the run that starts it hands it), with only the allow-listed
 * variables and Node flags: no time gates the start. So a run alone sends its events, a run after
 * a long quiet sends them, and the runs of a burst find the sender the first one started, which
 * takes their events as they come (`sendBurst`).
 *
 * Inside a backoff (a post failed) the slot holds as before: inside `FLUSH_THROTTLE_MS` of the
 * last slot it does nothing more; else it stamps `last_flush_at` and starts the flusher, which
 * checks, screens and trims the spool and posts nothing, so what this process wrote rests
 * unchecked and unscreened no longer than until that run, and an ingest that is down sees no post
 * from it until the backoff ends.
 *
 * A process that cannot start a sender (it was given no entry, or the start failed) trims the
 * spool to its bounds itself (`trimSpool`) in that slot, since nothing else would. It never lists
 * the spool to decide and never throws.
 */
export function afterRun(options: AfterRunOptions): AfterRun {
  try {
    const { home } = options;
    const now = msOf(options.now);
    const state = readState(home);
    const command = commandOf(options);
    if (command === undefined) return slot(options, state, now, undefined);
    if (backingOff(state, now)) return slot(options, state, now, command);
    const begun = startSender(options, command, now);
    return begun === 'failed' ? slot(options, state, now, undefined) : begun;
  } catch {
    return 'waiting';
  }
}

/**
 * The 30-second slot, as `state` read it: nothing inside `FLUSH_THROTTLE_MS` of the last; else
 * `last_flush_at` stamped and the `command` started (no lock taken: the flusher takes it as any
 * does), or, with none or a start that failed, the spool trimmed here.
 */
function slot(
  options: AfterRunOptions,
  state: FlushState,
  now: number,
  command: FlusherCommand | undefined,
): AfterRun {
  const { home } = options;
  if (throttled(state, now)) return 'waiting';
  if (!writeState(home, { ...state, last_flush_at: now })) return 'unstamped';
  if (command !== undefined && start(options.spawn ?? (nodeSpawn as unknown as Spawner), command))
    return 'started';
  trimSpool(home, now);
  return 'trimmed';
}

function start(spawn: Spawner, { file, args, env }: FlusherCommand): boolean {
  try {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', env });
    // A command that cannot start reports it as an `error` event, which would throw unheard.
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    // Telemetry never throws into the verb.
    return false;
  }
}

/**
 * `flush.lock` is taken through the one file lock every agentpay lock takes (`file-lock.ts`): it
 * names its holder as a process (its pid and host, and its start and pid namespace where they are
 * read), is held for as long as that process runs, and only a lock no process of this host vouches
 * for (another host's, one naming no pid, or text naming nobody, as an earlier release's JSON
 * body is) turns stale after `LOCK_STALE_MS` on disk. A held lock answers undefined at once: the
 * flusher never waits, but for the one handover below.
 */
const FLUSH_LOCK_RULE: LockRule = { staleMs: LOCK_STALE_MS };

/** `flush.lock` as this run holds it; `fromRun` when a run started this process to send for it. */
interface TakenLock {
  lock: HeldLock;
  fromRun: boolean;
}

/** `flush.lock`, held by this run, or undefined while another flusher holds or breaks it. */
function tryLock(home: string): HeldLock | undefined {
  try {
    return tryFileLock(lockPath(home), FLUSH_LOCK_RULE);
  } catch {
    // No telemetry directory, or one this run cannot write: nothing to flush here.
    return undefined;
  }
}

/**
 * `flush.lock` for this run, read first for who it names (`lockHolderOf`, whatever form its text
 * has):
 *
 * - This process, with `flush.handed` naming this process too: the run that started this process
 *   handed it the lock (`handLockTo`), and it takes it up as it is (`adoptFileLock`), never
 *   breaking it, so no other run finds the lock free in between. The file lock alone would judge a
 *   lock naming this pid that this process does not hold gone, and break it.
 * - This process with no `flush.handed` naming it: a lock an earlier process with this pid left.
 *   It is not taken up; `tryLock` breaks it, as the file lock does any gone holder's, and takes a
 *   lock of this process's own, as any flusher does.
 * - The parent this process was started by, while that pid runs: the parent is handing it over. It
 *   waits for that, reading again every `HANDOFF_POLL_MS`, at most `SENDER_HANDOFF_MS`, and
 *   never tries the lock meanwhile (a try would break the lock the instant it names this pid). A
 *   parent that ended first leaves a lock naming a pid that runs no more, which `tryLock` breaks.
 * - Anything else, or no lock: `tryLock`, which answers undefined at once while another holds it.
 */
async function takeLock(
  home: string,
  sleep: (ms: number) => Promise<void>,
): Promise<TakenLock | undefined> {
  const path = lockPath(home);
  const parent = process.ppid;
  let fromRun = false;
  for (let tries = 0; ; tries += 1) {
    const named = pidNamedIn(textOf(path));
    if (named === process.pid && pidNamedIn(textOf(handedPath(home))) === process.pid) {
      const adopted = takeUp(home);
      if (adopted !== undefined) return { lock: adopted, fromRun: true };
    } else if (named === parent && named !== process.pid && pidRuns(parent)) {
      fromRun = true;
      if (tries >= SENDER_HANDOFF_MS / HANDOFF_POLL_MS) return undefined;
      await sleep(HANDOFF_POLL_MS);
      continue;
    }
    const held = tryLock(home);
    return held === undefined ? undefined : { lock: held, fromRun };
  }
}

/**
 * The lock a run handed this process, taken up (`adoptFileLock`): held as this process's own from
 * here, `flush.handed` removed. Undefined when it could not be (the lock gone or changed since it
 * was read).
 */
function takeUp(home: string): HeldLock | undefined {
  let adopted: HeldLock | undefined;
  try {
    adopted = adoptFileLock(lockPath(home));
  } catch {
    return undefined;
  }
  if (adopted !== undefined) unlinkQuietly(handedPath(home));
  return adopted;
}

/** A timer, referenced: the sender's own process stays up for its wait. */
function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** One claimed file, read, checked and screened: marked, so it may be posted. */
interface ReadFile {
  file: ClaimedFile;
  envelopeLine: string;
  events: string[];
  /** The batches holding any of its events. */
  batches: number[];
}

interface PlannedBatch {
  envelopeLine: string;
  version: string;
  surface: Surface;
  lines: string[];
}

/**
 * The `user-agent`'s words from the envelope a batch goes under, or undefined for one no ingest
 * would take (no known surface, no version, not an envelope at all). Never throws.
 */
export function senderOf(envelope: Envelope): { version: string; surface: Surface } | undefined {
  try {
    const surface = SURFACES.find((name) => name === envelope.surface);
    const version = envelope.app?.version;
    if (surface === undefined || typeof version !== 'string') return undefined;
    return { version, surface };
  } catch {
    return undefined;
  }
}

/** One envelope's event lines packed into batches, and how many were too big for any. */
export interface PackedLines {
  /** Each batch's lines, in the order given; no batch is empty. */
  batches: string[][];
  /** For each line given, the index in `batches` of the batch holding it; -1 for one dropped. */
  placed: number[];
  /** Lines too big for any batch (every line, for an envelope line that is not an object's text). */
  oversized: number;
}

/**
 * Packs one envelope's event lines, in order, into batches of at most `MAX_BATCH_EVENTS` events
 * and `MAX_BATCH_BYTES` bytes of body (the screen's `bodyOf`), a new batch begun when the next
 * line would pass either. A line too big for a batch of its own is dropped and counted, and so is
 * every line when the envelope line does not end its object (no body could be spliced into it).
 */
export function packBatches(envelopeLine: string, lines: readonly string[]): PackedLines {
  const packed: PackedLines = { batches: [], placed: [], oversized: 0 };
  if (!envelopeLine.endsWith('}')) {
    packed.placed = lines.map(() => -1);
    packed.oversized = lines.length;
    return packed;
  }
  const base = Buffer.byteLength(envelopeLine) + BODY_OVERHEAD_BYTES;
  let current: string[] | undefined;
  let size = base;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line);
    if (base + bytes > MAX_BATCH_BYTES) {
      packed.oversized += 1;
      packed.placed.push(-1);
      continue;
    }
    if (
      current === undefined ||
      current.length >= MAX_BATCH_EVENTS ||
      size + bytes + 1 > MAX_BATCH_BYTES
    ) {
      current = [];
      packed.batches.push(current);
      size = base;
    }
    size += bytes + (current.length === 0 ? 0 : 1);
    current.push(line);
    packed.placed.push(packed.batches.length - 1);
  }
  return packed;
}

/** An envelope line parsed, or undefined for one that is not JSON. */
function envelopeOf(envelopeLine: string): Envelope | undefined {
  try {
    return JSON.parse(envelopeLine) as Envelope;
  } catch {
    return undefined;
  }
}

/**
 * Splits the claimed files into batches: grouped by their envelope line as bytes (oldest group
 * first), each packed by `packBatches`, so one big file may span several. An event too big for
 * any batch, or under an envelope no ingest would take, is counted dropped.
 */
function planBatches(files: ReadFile[]): { batches: PlannedBatch[]; oversized: number } {
  const groups = new Map<string, ReadFile[]>();
  for (const read of files) {
    const group = groups.get(read.envelopeLine);
    if (group === undefined) groups.set(read.envelopeLine, [read]);
    else group.push(read);
  }
  const batches: PlannedBatch[] = [];
  let oversized = 0;
  for (const [envelopeLine, group] of groups) {
    const envelope = envelopeOf(envelopeLine);
    const sender = envelope === undefined ? undefined : senderOf(envelope);
    if (sender === undefined) {
      for (const read of group) oversized += read.events.length;
      continue;
    }
    const packed = packBatches(
      envelopeLine,
      group.flatMap((read) => read.events),
    );
    oversized += packed.oversized;
    const first = batches.length;
    for (const lines of packed.batches) batches.push({ envelopeLine, ...sender, lines });
    let at = 0;
    for (const read of group) {
      for (let line = 0; line < read.events.length; line += 1) {
        const placed = packed.placed[at] ?? -1;
        at += 1;
        if (placed < 0) continue;
        const index = first + placed;
        if (read.batches.at(-1) !== index) read.batches.push(index);
      }
    }
  }
  return { batches, oversized };
}

/** The wait after `failures` failures in a row, a longer `Retry-After` honoured, at most `max`. */
export function backoffMs(failures: number, retryAfterSeconds?: number): number {
  const doublings = Math.min(Math.max(0, failures - 1), 30);
  let wait = Math.min(BACKOFF_MS.first * 2 ** doublings, BACKOFF_MS.max);
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)) {
    // Capped like the doubling: a server's word is a wait, never a brake (none is built).
    wait = Math.max(wait, Math.min(retryAfterSeconds * 1000, BACKOFF_MS.max));
  }
  return wait;
}

/**
 * What one attempt at the endpoint came to: `taken` when the ingest answered for the batch
 * (accepted it, or rejected it as malformed, in an answer carrying its own mark), else not taken (a
 * 429, a 5xx, an answer without the ingest's mark, no answer, a scan that could not say), with the
 * server's `Retry-After` in seconds when it gave one.
 */
export type Attempt = { taken: true } | { taken: false; retryAfter?: number };

/** The attempt a post's answer is. */
export function attemptOf(answer: PostAnswer): Attempt {
  if (answer.result !== 'retry') return { taken: true };
  return answer.retryAfter === undefined
    ? { taken: false }
    : { taken: false, retryAfter: answer.retryAfter };
}

/**
 * The state after one attempt at `now`: not taken, one more failure in a row and the next
 * attempt `backoffMs` ahead (a `Retry-After` honoured under the same cap); taken, no failures and
 * no backoff. `last_flush_at` is left as it was. The flusher and a long-lived process's queue
 * both step through this, so the two back off alike.
 */
export function afterAttempt(state: FlushState, attempt: Attempt, now: number): FlushState {
  if (attempt.taken) return { ...state, failures: 0, next_attempt_at: null };
  const failures = state.failures + 1;
  return { ...state, failures, next_attempt_at: now + backoffMs(failures, attempt.retryAfter) };
}

/**
 * Writes `afterAttempt` of `state.json` as it stands (nothing when it would not change it) and
 * answers the state as it now is. Never throws.
 */
export function recordAttempt(home: string, attempt: Attempt, now: number): FlushState {
  try {
    const state = readState(home);
    const after = afterAttempt(state, attempt, now);
    if (after.failures === state.failures && after.next_attempt_at === state.next_attempt_at)
      return state;
    writeState(home, after);
    return after;
  } catch {
    return readState(home);
  }
}

function nothing(home: string): FlushAnswer {
  return {
    posted: 0,
    dropped: 0,
    kept: 0,
    batches: 0,
    next_attempt_at: readState(home).next_attempt_at,
    other_release: 0,
  };
}

/**
 * The event lines of one spool file that the table takes: each parsed and held to `checkEvent`
 * and to its type's size (`MAX_TYPED_EVENT_BYTES`, an `mcp.message` `MAX_EVENT_BYTES`), as the
 * recorder holds an event it checks. A line refused is counted, never posted.
 */
export function checkedLines(lines: readonly string[]): { lines: string[]; refused: number } {
  const kept: string[] = [];
  let refused = 0;
  for (const line of lines) {
    try {
      const event: unknown = JSON.parse(line);
      if (!checkEvent(event).ok) throw new Error('refused by the table');
      const limit =
        (event as { type?: unknown }).type === 'mcp.message'
          ? MAX_EVENT_BYTES
          : MAX_TYPED_EVENT_BYTES;
      if (Buffer.byteLength(line, 'utf8') > limit) throw new Error('too big');
      kept.push(line);
    } catch {
      refused += 1;
    }
  }
  return { lines: kept, refused };
}

/** A raw capture in the wire's form: its envelope line, and the event lines the table takes. */
export interface CompletedCapture {
  envelopeLine: string;
  lines: string[];
}

/** A raw event line's capture, or undefined for a line that is not one. */
function capturedOf(
  line: string,
): { type: EventType; at: number; fields: Record<string, unknown> } | undefined {
  const value: unknown = JSON.parse(line);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { type, at, fields } = value as Record<string, unknown>;
  if (typeof type !== 'string' || typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
  return { type: type as EventType, at, fields: fields as Record<string, unknown> };
}

/**
 * One raw capture (a spool file a short-lived process wrote) made into the wire's form, as that
 * process's recorder would have made it in its own: the envelope from the header and `install`,
 * ONE invocation id for the whole file, each event its id (a time-ordered sequence of the file's
 * own, from the event's instant) and its ISO time, every optional field the table refuses removed,
 * checked and sized (`wireEventOf`). An event line that is not a capture, or that the table
 * refuses, is left out. Undefined when the envelope the header makes is refused: nothing of the
 * file may be sent. The ids are drawn here, once: the marked file holds them, so a post retried
 * later carries the same ones.
 */
export function completeCapture(
  header: CaptureHeader,
  lines: readonly string[],
  install: string,
): CompletedCapture | undefined {
  const envelope: Envelope = {
    v: ENVELOPE_VERSION,
    install,
    surface: header.surface,
    ...(header.tier === undefined ? {} : { tier: header.tier }),
    app: header.app,
    runtime: header.runtime,
    ...(header.agent === undefined ? {} : { agent: header.agent }),
    ...(header.mcp === undefined ? {} : { mcp: header.mcp }),
  };
  if (!checkEnvelope(envelope).ok) return undefined;
  const invocation = randomUUID();
  const ids = uuidv7Clock();
  const kept: string[] = [];
  for (const line of lines) {
    try {
      const captured = capturedOf(line);
      if (captured === undefined) continue;
      const { type, at, fields } = captured;
      const made = wireEventOf(type, at, Object.entries(fields), invocation, ids);
      if (made !== undefined) kept.push(made.line);
    } catch {
      // An instant no id holds, a line that is not JSON: that event is left out.
    }
  }
  return { envelopeLine: JSON.stringify(envelope), lines: kept };
}

/** What checking and screening the claimed files came to. */
interface Screened {
  /** Marked files, read: the only ones that may be posted. */
  ready: ReadFile[];
  /**
   * Files left as they were, unmarked: a search their tier needs could not be made, or the run's
   * time ran out.
   */
  waiting: ClaimedFile[];
  /** Events gone from the disk: refused by the table, holding a held key, torn or foreign. */
  dropped: number;
  /** Files another release wrote, read and left as they are, for that release's sender. */
  otherRelease: ClaimedFile[];
}

/**
 * Reads every claimed file; each one not yet marked is completed when it is a raw capture
 * (`completeCapture`, under the install id `install` answers) or else checked (`checkedLines`),
 * screened (`screenBatch`, by the searches the file's own tier needs) and then marked, what failed
 * removed from the disk (`markScreened`). A file whose search cannot be made, and every file once
 * the run's time is spent, is left unmarked as it is: a raw capture keeps its raw form, its ids not
 * yet drawn. The other files go on.
 */
async function screenClaimed(
  files: readonly ClaimedFile[],
  keys: FlushKeys,
  left: () => number,
  install: () => string,
): Promise<Screened> {
  const done: Screened = { ready: [], waiting: [], dropped: 0, otherRelease: [] };
  for (const file of files) {
    if (left() <= 0) {
      done.waiting.push(file);
      continue;
    }
    const read = readSpoolFile(file.path);
    if (read.otherRelease === true) {
      done.otherRelease.push(file);
      continue;
    }
    // A torn or foreign file: `readSpoolFile` deleted it; what its name counted is gone.
    if (read.envelopeLine === '') {
      done.dropped += file.events;
      continue;
    }
    if (file.screened) {
      // Screened again as it is posted: its name is never taken for that.
      done.ready.push({ file, envelopeLine: read.envelopeLine, events: read.events, batches: [] });
      continue;
    }
    let envelopeLine = read.envelopeLine;
    let lines: string[];
    if (read.capture !== undefined) {
      const completed = completeCapture(read.capture, read.events, install());
      if (completed === undefined) {
        // An envelope the table refuses: nothing of the file may be sent, so it goes.
        markScreened(file, undefined);
        done.dropped += file.events;
        continue;
      }
      envelopeLine = completed.envelopeLine;
      lines = completed.lines;
    } else {
      lines = checkedLines(read.events).lines;
    }
    const screening = await screenBatch(keys.current(), envelopeLine, lines, () =>
      Math.min(SEND_TIMEOUT_MS, Math.max(0, left())),
    );
    if (!screening.ok) {
      keys.failed(screening);
      done.waiting.push(file);
      continue;
    }
    const marked = markScreened(file, screening.batch, read.capture !== undefined);
    if (marked === undefined) {
      done.dropped += file.events;
    } else if (!marked.screened) {
      // Checked and screened, but its mark could not be written: it is screened again next run.
      done.waiting.push(marked);
    } else {
      done.dropped += file.events - marked.events;
      const events = screening.batch === undefined ? [] : [...screening.batch.lines];
      done.ready.push({ file: marked, envelopeLine, events, batches: [] });
    }
  }
  return done;
}

/**
 * One run of the flusher over the spool: the bounds first (`trimSpool`), then the lock (another
 * flusher holding it answers at once, nothing done), the claim, and then, before any post and
 * whatever the backoff says, every file not yet marked completed, checked and screened
 * (`screenClaimed`): a raw capture made into the wire's form (`completeCapture`, under this home's
 * install id, read once and made by this run when there is none), each other unmarked event line
 * held to the table (`checkedLines`), every event screened for held keys through `screenBatch` by
 * the searches the FILE's own tier needs (this home's keys always, the signer's scan too for the
 * separate-principal tier), an event the table refuses or a key is found in removed from the file
 * on disk (a key in the envelope removes the file), and the file marked (`markScreened`). A file
 * another release wrote goes back to the spool as it came, counted under `other_release`. A file
 * whose search cannot be made waits as it is, and the other files go on: a search that was asked
 * and gave no answer (a vault that cannot be read, a scan refused or late) is not asked again in
 * the run and counts as a failed attempt; one there was nothing to ask (no socket given) does not.
 * Then, only with an endpoint and outside a backoff (`state.json`'s `next_attempt_at`), the MARKED
 * files are posted in batches, in order, each batch screened once more as it goes (a marked name is
 * never taken for a screen), until one is not taken; an unmarked file is never posted. An
 * `accepted` or `rejected` batch is done; a `retry` stops the run, and every file not wholly done
 * goes back to the spool, marked, with `next_attempt_at` set (`backoffMs`). A file is deleted only
 * when every batch holding one of its events is done, and returned whole otherwise: a retry may
 * then send again events the ingest already took, which the event ids and the store's replacing
 * table make harmless. Any answer clears `failures`. Nothing starts after `FLUSH_RUN_MS`; what is
 * left is kept, with no backoff.
 *
 * The sender a run started (it took up the lock that run handed it, `takeLock`) goes on, once that
 * pass has posted, for the rest of the burst (`sendBurst`); any other flush (one typed by hand, a
 * long-lived process's queue) answers after its one pass.
 */
export async function flushSpool(options: FlushOptions): Promise<FlushAnswer> {
  const { home } = options;
  const clock = clockOf(options.now);
  const sleep = typeof options.sleep === 'function' ? options.sleep : pause;
  try {
    trimSpool(home, clock());
    const started = clock();
    const taken = await takeLock(home, sleep);
    if (taken === undefined) return nothing(home);
    if (taken.fromRun) return await sendBurst(options, clock, started, taken.lock, sleep);
    try {
      return await flushHeld(options, clock, started);
    } finally {
      taken.lock.release();
    }
  } catch {
    return nothing(home);
  }
}

/** Reads of the spool a quiet `SENDER_LINGER_MS` is. */
const QUIET_READS = Math.ceil(SENDER_LINGER_MS / SENDER_POLL_MS);
/** Reads of the spool between two posts' worth of `SENDER_POSTS.everyMs`. */
const READS_PER_POST = Math.ceil(SENDER_POSTS.everyMs / SENDER_POLL_MS);
/** The most reads one sender makes: its whole `FLUSH_RUN_MS`, whatever its clock says. */
const MOST_READS = Math.ceil(FLUSH_RUN_MS / SENDER_POLL_MS);

/** True when a pass posted and every post was taken: nothing failed, no backoff began. */
function sentAll(answer: FlushAnswer): boolean {
  return answer.batches > 0 && answer.next_attempt_at === null;
}

/** The names of the spool's files now (not a writer's `.part`); empty when it cannot be read. */
function spoolNames(home: string): Set<string> {
  try {
    return new Set(readdirSync(spoolDir(home)).filter((name) => name.endsWith('.ndjson')));
  } catch {
    return new Set();
  }
}

/** True when the spool holds a file `seen` does not name: one a run spooled since. */
function freshIn(home: string, seen: ReadonlySet<string>): boolean {
  for (const name of spoolNames(home)) if (!seen.has(name)) return true;
  return false;
}

/** `total` with one more pass added: its counts summed, what is left and the backoff the pass's. */
function addPass(total: FlushAnswer, pass: FlushAnswer): void {
  total.posted += pass.posted;
  total.dropped += pass.dropped;
  total.batches += pass.batches;
  total.kept = pass.kept;
  total.other_release = pass.other_release;
  total.next_attempt_at = pass.next_attempt_at;
}

/**
 * The sender of a burst: one pass (`flushHeld`), and, once that pass has posted with every post
 * taken, the rest of the burst. It reads the spool's names every `SENDER_POLL_MS`; a file it has
 * not seen (another run of the burst spooled it, found this sender alive and started none) is
 * claimed, screened and posted by another pass, at most `SENDER_POSTS.burst` passes at once and
 * then one more each `SENDER_POSTS.everyMs`, so a file waits for the next allowance, never for
 * another run. It stops when `SENDER_LINGER_MS` of reads find nothing new, when a pass's post is
 * not taken (the backoff that pass began then holds every run's start to its slot), or at the
 * end of its `FLUSH_RUN_MS`. When it stops quiet it lets the lock go and reads the spool once
 * more: a run that found it alive in between spooled its file before it looked, so that file is
 * there now, and the sender takes the lock again and goes on (or leaves it to the sender another
 * run has started since). A run that finds it alive in the last instants of its `FLUSH_RUN_MS`
 * waits for the next run's sender.
 */
async function sendBurst(
  options: FlushOptions,
  clock: () => number,
  started: number,
  lock: HeldLock,
  sleep: (ms: number) => Promise<void>,
): Promise<FlushAnswer> {
  const { home } = options;
  let held: HeldLock | undefined = lock;
  const total: FlushAnswer = {
    posted: 0,
    dropped: 0,
    kept: 0,
    batches: 0,
    next_attempt_at: null,
    other_release: 0,
  };
  try {
    let pass = await flushHeld(options, clock, started, false);
    addPass(total, pass);
    if (!sentAll(pass)) return total;
    let seen = spoolNames(home);
    let allowance = SENDER_POSTS.burst - 1;
    let quiet = 0;
    for (let reads = 1; reads <= MOST_READS; reads += 1) {
      if (clock() - started >= FLUSH_RUN_MS) break;
      await sleep(SENDER_POLL_MS);
      if (reads % READS_PER_POST === 0) allowance = Math.min(SENDER_POSTS.burst, allowance + 1);
      if (!freshIn(home, seen)) {
        quiet += 1;
        if (quiet < QUIET_READS) continue;
        held?.release();
        held = undefined;
        if (!freshIn(home, seen) || clock() - started >= FLUSH_RUN_MS) break;
        held = tryLock(home);
        if (held === undefined) break;
      }
      quiet = 0;
      if (allowance < 1) continue;
      allowance -= 1;
      pass = await flushHeld(options, clock, started, false);
      addPass(total, pass);
      if (!sentAll(pass)) break;
      seen = spoolNames(home);
    }
    return total;
  } finally {
    held?.release();
  }
}

/**
 * One pass of `flushSpool` under the lock. It stamps `last_flush_at` with `started`, but for
 * the sender a run started (`stamp` false): that run stamped it as it started the sender, so the
 * stamp moves once for each start, as a run's start is counted.
 */
async function flushHeld(
  options: FlushOptions,
  clock: () => number,
  started: number,
  stamp = true,
): Promise<FlushAnswer> {
  const { home, endpoint } = options;
  const answer: FlushAnswer = {
    posted: 0,
    dropped: 0,
    kept: 0,
    batches: 0,
    next_attempt_at: null,
    other_release: 0,
  };
  const left = (): number => FLUSH_RUN_MS - (clock() - started);
  let claimed: ClaimedFile[] = [];
  let screened: Screened | undefined;
  try {
    // Inside a backoff, or with nowhere to post, only the unmarked files are worth claiming.
    const mayPost = endpoint !== undefined && !backingOff(readState(home), clock());
    claimed = claimSpool(home, !mayPost);
    // Read once, on the first raw capture, and made then when the home has none: a signing run
    // never reads or makes it.
    let install: string | undefined;
    const installOf = (): string => {
      install ??= installIdOf(home);
      return install;
    };
    const keys = flushKeysOf(options);
    screened = await screenClaimed(claimed, keys, left, installOf);
    answer.dropped += screened.dropped;
    /** The run's last post: a batch not taken stops it. */
    let attempt: Attempt | undefined;
    const reads = screened.ready;
    const done = new Set<number>();
    const posting = mayPost && reads.length > 0;
    if (posting) {
      const { batches, oversized } = planBatches(reads);
      answer.dropped += oversized;
      for (const [index, batch] of batches.entries()) {
        if (left() <= 0) break;
        // The screen makes what is posted: a marked file's name is never taken for it.
        const screening = await screenBatch(keys.current(), batch.envelopeLine, batch.lines, () =>
          Math.min(SEND_TIMEOUT_MS, Math.max(0, left())),
        );
        if (!screening.ok) {
          // Its files wait, whole; the batches of other tiers go on.
          keys.failed(screening);
          continue;
        }
        answer.dropped += screening.dropped;
        const screenedBatch = screening.batch;
        if (screenedBatch === undefined) {
          done.add(index);
          continue;
        }
        answer.batches += 1;
        const posted = await postBatch(endpoint, screenedBatch, {
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          version: batch.version,
          surface: batch.surface,
          timeoutMs: Math.min(SEND_TIMEOUT_MS, left()),
        });
        attempt = attemptOf(posted);
        if (!attempt.taken) break;
        done.add(index);
        if (posted.result === 'accepted') answer.posted += screenedBatch.lines.length;
        else answer.dropped += screenedBatch.lines.length;
      }
    }
    // A search asked that gave no answer, and no post after it: a failed attempt.
    if (attempt === undefined && keys.unanswered) attempt = { taken: false };
    const back: ClaimedFile[] = [...screened.waiting];
    for (const file of screened.waiting) answer.kept += file.events;
    for (const read of reads) {
      if (posting && read.batches.every((index) => done.has(index))) {
        unlinkQuietly(read.file.path);
      } else {
        back.push(read.file);
        answer.kept += read.events.length;
      }
    }
    // Another release's files go back as they came, for its own sender.
    for (const file of screened.otherRelease) answer.other_release += file.events;
    returnToSpool(home, [...back, ...screened.otherRelease]);
    if (!mayPost) {
      // The marked files a run that may not post left unclaimed wait too, another release's apart.
      const other = otherReleaseStats(home);
      answer.other_release = other.events;
      answer.kept = Math.max(0, spoolStats(home).events - other.events);
    }
    const current: FlushState = readState(home);
    const stamped: FlushState = stamp ? { ...current, last_flush_at: started } : current;
    const state = attempt === undefined ? stamped : afterAttempt(stamped, attempt, clock());
    writeState(home, state);
    answer.next_attempt_at = state.next_attempt_at;
    return answer;
  } catch {
    // What is still claimed goes back as it is now named, marked or not.
    returnToSpool(
      home,
      screened === undefined
        ? claimed
        : [
            ...screened.waiting,
            ...screened.ready.map((read) => read.file),
            ...screened.otherRelease,
          ],
    );
    answer.next_attempt_at = readState(home).next_attempt_at;
    return answer;
  }
}
