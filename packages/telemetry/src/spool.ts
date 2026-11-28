/**
 * The spool, so nothing is lost while nothing posts: where a short-lived process leaves its events
 * for the flusher, and where a long-lived one leaves a batch the endpoint did not take.
 *
 * Under `<AGENTPAY_HOME>/telemetry/` (0700): `spool/` (0700) holds one file per write,
 * `<ms>-<pid>-<8 hex>-<events>-<bytes>.ndjson` (0600; the 8 hex digits count the process's writes
 * from its high-resolution clock, so the time, the process and the count make the name, nothing
 * random, and the exclusive create refuses one that is there), plain UTF-8: line 1 a head, each
 * further line one event. A writer writes its file and lists nothing. The name carries everything
 * the bounds need, so `trimSpool` holds the spool to them from one `readdir`: no stat, no read.
 * `claim/` holds what a flusher took under its lock. Every writer here swallows its failures:
 * telemetry never throws into a verb.
 *
 * A file comes in two forms:
 * - a RAW CAPTURE (what a short-lived process writes, `writeCapture`): line 1 a `CaptureHeader`
 *   (only what that process knew: its surface, release, runtime, harness and tier), each further
 *   line a `CapturedEvent` (its type, its instant in ms since the epoch, its fields as captured).
 *   No install id, no invocation, no event id, nothing checked or screened. Always unmarked.
 * - the WIRE's form (`writeSpool`): line 1 the envelope without `events`, each further line one
 *   event, as a batch carries them.
 *
 * A file whose every event is in the wire's form, checked against the table and screened for held
 * keys is MARKED by its name, `<ms>-<pid>-<8 hex>-<events>-<bytes>.screened.ndjson`, and only what
 * the key screen passed (a `ScreenedBatch`) is ever written under that name: the flusher marks a
 * file once it has completed (a raw capture), checked and screened it (`markScreened`), and a
 * long-lived process writes a batch its screen passed and the endpoint did not take
 * (`writeScreened`). Only a marked file is ever posted, and screened again as it is; an unmarked
 * one waits for the flusher first.
 *
 * ANOTHER RELEASE'S FILE. The CLI, the MCP server and the signer daemon of one home share this
 * spool, and they need not be one release. A file whose head carries a `capture` or envelope `v`
 * that is a well-formed version number this release does not know was written by another release,
 * whose own sender will take it: it is never read as this release's, never posted and never
 * deleted here (`readSpoolFile` answers it `otherRelease`), and it leaves only by the spool's own
 * bounds (`trimSpool`). `otherReleaseStats` counts what such files hold. A file that is no spool
 * file at all (a name, a head or a line this format cannot be) is deleted.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CaptureHeader, Sink, SinkLine } from './api.ts';
import { checkEnvelope, ENVELOPE_VERSION, type Envelope } from './schema.ts';
import { ScreenedBatch } from './screen.ts';

/**
 * What the spool keeps at most; past any one, `trimSpool` removes the oldest files first. A writer
 * does not trim, so between two trims (about 30 s apart while processes write: a flusher runs for
 * at most 30 s and the next run after it starts one, or inside a backoff the next 30 s slot does,
 * see `afterRun`) the spool may pass them by what the processes of that time wrote, never by more.
 */
export const SPOOL_BOUNDS: Readonly<{ events: number; bytes: number; ageMs: number }> = {
  events: 2000,
  bytes: 2 * 1024 * 1024,
  ageMs: 7 * 24 * 60 * 60 * 1000,
};

/** A file still being written (`<name>.part`) older than this was left by a crashed writer. */
const PART_STALE_MS = 60_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SPOOL_NAME =
  /^(\d{1,15})-(\d{1,10})-([0-9a-f]{8})-(\d{1,9})-(\d{1,12})(\.screened)?\.ndjson$/;
/** What a marked file's name carries before `.ndjson`. */
const SCREENED = '.screened';
const PART_NAME = /^(\d{1,15})-[^/]*\.ndjson\.part$/;

/** `<home>/telemetry`: the spool, the flusher's `state.json` and `flush.lock`. */
export function telemetryDir(home: string): string {
  return join(home, 'telemetry');
}

/** `<home>/telemetry/spool`: the files waiting to be sent. */
export function spoolDir(home: string): string {
  return join(telemetryDir(home), 'spool');
}

/** `<home>/telemetry/claim`: the files a flusher took; only the holder of `flush.lock` reads it. */
function claimDir(home: string): string {
  return join(telemetryDir(home), 'claim');
}

/** A spool file, as its name describes it. */
export interface SpoolFileName {
  name: string;
  /** When it was written, ms since the epoch. */
  at: number;
  events: number;
  /** The file's size in bytes. */
  bytes: number;
  /** Marked: every event in it was checked against the table and screened for held keys. */
  screened: boolean;
}

/** A file a flusher claimed: `path` is where it now sits, under `claim/`. */
export interface ClaimedFile extends SpoolFileName {
  path: string;
}

export interface SpoolStats {
  files: number;
  events: number;
  bytes: number;
  /** The oldest file's time, ms since the epoch; null for an empty spool. */
  oldestAt: number | null;
}

/** A spool file's content: its head line and its event lines, each without a newline. */
export interface SpoolFile {
  /** Line 1: the envelope, or for a raw capture its header. */
  envelopeLine: string;
  events: string[];
  /** A raw capture's header, parsed; undefined for a file in the wire's form. */
  capture?: CaptureHeader;
  /**
   * True for a file another release wrote (its head's `capture` or `v` is a version number this
   * release does not know): answered with no head and no events, and left on disk untouched.
   */
  otherRelease?: true;
}

/** This release's raw capture: the `capture` its header carries. */
const CAPTURE_VERSION = 1;
/** The most digits a version number in a head may have and still be one (as the ingest's mark). */
const MAX_VERSION = 999_999;
/** The most of a spool file read for its head alone (`otherReleaseStats`). */
const HEAD_MAX_BYTES = 64 * 1024;

/** A version number: a whole number of at most six digits. */
function isVersion(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_VERSION
  );
}

/**
 * True when `head`, a spool file's line 1, was written by another release: a JSON object whose
 * `capture` (a raw capture's header) or, with none, whose `v` (an envelope) is a version number
 * other than this release's. Anything else (this release's head, or no head of any release) is
 * false.
 */
function otherReleaseHead(head: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(head);
  } catch {
    return false;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, 'capture')) {
    return isVersion(record.capture) && record.capture !== CAPTURE_VERSION;
  }
  return isVersion(record.v) && record.v !== ENVELOPE_VERSION;
}

/** What a spool file's name says, or undefined for a name that is not one. */
function parseName(name: string): SpoolFileName | undefined {
  const match = SPOOL_NAME.exec(name);
  if (match === null) return undefined;
  return {
    name,
    at: Number(match[1]),
    events: Number(match[4]),
    bytes: Number(match[5]),
    screened: match[6] !== undefined,
  };
}

function byAge(a: SpoolFileName, b: SpoolFileName): number {
  if (a.at !== b.at) return a.at - b.at;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** `readdirSync` that answers nothing for a directory that is not there or not readable. */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Gone already (a flusher claimed it) or not ours to remove: either way not the caller's.
  }
}

/** One directory level, 0700; never the home itself, so a home that is not there stays not there. */
function makeDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Creates `part` (never over another's) and writes `body`; a write that fails part-way (a full disk) leaves no file. */
function writePart(part: string, body: Buffer): void {
  try {
    writeFileSync(part, body, { mode: FILE_MODE, flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'ENOENT') unlinkQuietly(part);
    throw error;
  }
}

function clockOf(now: number): number {
  return Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
}

/** The newest lines that fit the bounds alone, each a single line. */
function linesToKeep(envelopeLine: string, lines: readonly string[]): string[] {
  let keep = lines.filter((line) => line !== '' && !line.includes('\n') && !line.includes('\r'));
  if (keep.length > SPOOL_BOUNDS.events) keep = keep.slice(keep.length - SPOOL_BOUNDS.events);
  let size = Buffer.byteLength(envelopeLine) + 1;
  for (const line of keep) size += Buffer.byteLength(line) + 1;
  let first = 0;
  while (size > SPOOL_BOUNDS.bytes && first < keep.length) {
    size -= Buffer.byteLength(keep[first] ?? '') + 1;
    first += 1;
  }
  return first === 0 ? keep : keep.slice(first);
}

/** How `writeSpool` makes its file. */
export interface WriteSpoolOptions {
  /**
   * Make the home itself (0700, and what leads to it) when the write finds it missing. Default
   * false: a home that is not there stays not there.
   */
  makeHome?: boolean;
}

/**
 * Writes one spool file in the wire's form, of `envelope` and `lines` (each one serialised event),
 * unmarked (the flusher screens it before it may be posted), and lists nothing: the file is
 * written under a `.part` name and renamed, so a flusher never claims half of it, and
 * `telemetry/` and `spool/` are made only when the write finds them missing. The bounds are
 * `trimSpool`'s, never the writer's (one write alone is held to them). Answers the file's name, or
 * undefined when nothing was written (no lines, an unwritable home, a full disk): it never throws.
 */
export function writeSpool(
  home: string,
  envelope: Envelope,
  lines: readonly string[],
  now: number = Date.now(),
  options: WriteSpoolOptions = {},
): string | undefined {
  try {
    return writeLines(home, JSON.stringify(envelope), lines, now, options);
  } catch {
    return undefined;
  }
}

/**
 * Writes what the key screen passed as `writeSpool` writes a file, but MARKED: the one writer of a
 * new file under the screened name. Anything but a `ScreenedBatch` the screen made is refused, and
 * nothing is written. Answers the file's name, or undefined when nothing was written; never throws.
 */
export function writeScreened(
  home: string,
  batch: ScreenedBatch,
  now: number = Date.now(),
): string | undefined {
  try {
    if (!ScreenedBatch.holds(batch)) return undefined;
    return writeLines(home, batch.envelopeLine, batch.lines, now, {}, true);
  } catch {
    return undefined;
  }
}

/**
 * Writes one RAW CAPTURE, unmarked: `header` (a serialised `CaptureHeader`) as line 1 and `lines`
 * (each a serialised `CapturedEvent`), as `writeSpool` writes a file, under a name that counts its
 * events. Nothing is checked here: the flusher completes, checks and screens it before it may be
 * posted. Answers the file's name, or undefined when nothing was written; never throws.
 */
export function writeCapture(
  home: string,
  header: string,
  lines: readonly string[],
  now: number = Date.now(),
): string | undefined {
  try {
    return writeLines(home, header, lines, now, {});
  } catch {
    return undefined;
  }
}

/** Names tried before a write gives up when each one is there already. */
const NAME_TRIES = 4;
/**
 * The name's third part, counted up by each write of this process: it starts at the nanoseconds of
 * the high-resolution clock when the process first writes, so two processes that share an id and
 * a millisecond (two containers over one home) still name their files apart. A clock, not a draw.
 */
let count: number | undefined;

/** The next count of this process's writes, as the name's 8 hex digits. */
function nextCount(): string {
  count = count === undefined ? process.hrtime()[1] % 0x1_0000_0000 : (count + 1) % 0x1_0000_0000;
  return count.toString(16).padStart(8, '0');
}

/**
 * `writeSpool` of a head line already serialised (an envelope's, or a capture's header). Draws
 * nothing random: the name is the time, the process id and the count of its writes (`nextCount`),
 * and a name whose `.part` is there already is refused by the exclusive create and the next count
 * tried. Touches the disk twice: the write and the rename. Throws; its callers do not.
 */
function writeLines(
  home: string,
  headLine: string,
  lines: readonly string[],
  now: number,
  options: WriteSpoolOptions,
  screened = false,
): string | undefined {
  const at = clockOf(now);
  const keep = linesToKeep(headLine, lines);
  if (keep.length === 0) return undefined;
  const body = Buffer.from(`${headLine}\n${keep.join('\n')}\n`, 'utf8');
  const mark = screened ? SCREENED : '';
  const dir = spoolDir(home);
  for (let attempt = 1; ; attempt += 1) {
    const name = `${at}-${process.pid}-${nextCount()}-${keep.length}-${body.length}${mark}.ndjson`;
    const part = join(dir, `${name}.part`);
    try {
      try {
        writePart(part, body);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (options.makeHome === true) mkdirSync(home, { recursive: true, mode: DIR_MODE });
        makeDir(telemetryDir(home));
        makeDir(dir);
        writePart(part, body);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < NAME_TRIES) continue;
      throw error;
    }
    try {
      renameSync(part, join(dir, name));
    } catch (error) {
      unlinkQuietly(part);
      throw error;
    }
    return name;
  }
}

/**
 * Holds the spool to `SPOOL_BOUNDS` from one `readdir` of the names, marked files and unmarked
 * alike: past 2,000 events, 2 MiB or 7 days the oldest files are unlinked first, and a `.part`
 * file a crashed writer left (older than a minute) goes too. Called by the flusher as each run
 * starts, and by `afterRun` in the slot of a process that cannot start a flusher, so a spool
 * nothing is delivered from is still bounded. Never throws; a spool that is not there is left not
 * there.
 */
export function trimSpool(home: string, now: number = Date.now()): void {
  try {
    trimDir(spoolDir(home), clockOf(now));
  } catch {
    // A spool that cannot be read or trimmed now is trimmed by a later slot.
  }
}

function trimDir(dir: string, now: number): void {
  const files: SpoolFileName[] = [];
  let events = 0;
  let bytes = 0;
  let oldest = now;
  for (const name of listDir(dir)) {
    const file = parseName(name);
    if (file !== undefined) {
      files.push(file);
      events += file.events;
      bytes += file.bytes;
      if (file.at < oldest) oldest = file.at;
      continue;
    }
    const part = PART_NAME.exec(name);
    if (part !== null && Number(part[1]) < now - PART_STALE_MS) unlinkQuietly(join(dir, name));
  }
  const cutoff = now - SPOOL_BOUNDS.ageMs;
  // Within every bound (nearly every write): nothing to order, nothing to unlink.
  if (events <= SPOOL_BOUNDS.events && bytes <= SPOOL_BOUNDS.bytes && oldest >= cutoff) return;
  files.sort(byAge);
  for (const file of files) {
    if (events <= SPOOL_BOUNDS.events && bytes <= SPOOL_BOUNDS.bytes && file.at >= cutoff) break;
    unlinkQuietly(join(dir, file.name));
    events -= file.events;
    bytes -= file.bytes;
  }
}

export interface SpoolSinkOptions {
  home: string;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /**
   * Make the home (0700) when the first write finds it missing: a CLI run on a home nothing has
   * made yet (`agentpay --version` before any wallet) keeps its events. Default false.
   */
  makeHome?: boolean;
}

/**
 * The short-lived process's sink: `push` only buffers (the newest `SPOOL_BOUNDS.events` lines);
 * `closeSync` writes them, one file per distinct head (a `tier` change mid-run makes two), in the
 * order they were pushed: a raw capture's lines under their header (`writeCapture`'s form), lines
 * in the wire's form under their envelope, both unmarked; `close` resolves after the same. No
 * method throws.
 */
export function spoolSink(options: SpoolSinkOptions): Sink {
  let buffered: SinkLine[] = [];
  const clock = options.now ?? Date.now;
  const closeSync = (): void => {
    try {
      const lines = buffered;
      buffered = [];
      if (lines.length === 0) return;
      // By the head as serialised: the recorder's own text when it gave it. A capture's header and
      // an envelope never read alike (`capture` against `v` as the first key).
      const groups = new Map<string, string[]>();
      for (const line of lines) {
        const key =
          line.raw === true ? line.header : (line.envelopeLine ?? JSON.stringify(line.envelope));
        let group = groups.get(key);
        if (group === undefined) {
          group = [];
          groups.set(key, group);
        }
        group.push(line.line);
      }
      let now: number;
      try {
        now = clock();
      } catch {
        now = Date.now();
      }
      for (const [headLine, group] of groups) {
        try {
          writeLines(options.home, headLine, group, now, { makeHome: options.makeHome === true });
        } catch {
          // This file is lost; the next head's is still written.
        }
      }
    } catch {
      // Telemetry never throws into the verb.
    }
  };
  return {
    push(line: SinkLine): void {
      try {
        buffered.push(line);
        if (buffered.length > SPOOL_BOUNDS.events) buffered.shift();
      } catch {
        // As above.
      }
    },
    closeSync,
    close(): Promise<void> {
      closeSync();
      return Promise.resolve();
    },
  };
}

/** Files, events, bytes and the oldest time of what is on disk, spooled or claimed, from names alone. */
export function spoolStats(home: string): SpoolStats {
  const stats: SpoolStats = { files: 0, events: 0, bytes: 0, oldestAt: null };
  for (const dir of [spoolDir(home), claimDir(home)]) {
    for (const name of listDir(dir)) {
      const file = parseName(name);
      if (file === undefined) continue;
      stats.files += 1;
      stats.events += file.events;
      stats.bytes += file.bytes;
      if (stats.oldestAt === null || file.at < stats.oldestAt) stats.oldestAt = file.at;
    }
  }
  return stats;
}

/** What the files another release wrote hold: files and events, by their names. */
export interface OtherReleaseStats {
  files: number;
  events: number;
}

/**
 * The files on disk, spooled or claimed, that another release wrote (`otherReleaseHead`), and the
 * events their names count. Reads each spool file's first line (at most 64 KiB of it), and
 * nothing else; writes nothing. Never throws: a file that cannot be read is not counted.
 */
export function otherReleaseStats(home: string): OtherReleaseStats {
  const stats: OtherReleaseStats = { files: 0, events: 0 };
  for (const dir of [spoolDir(home), claimDir(home)]) {
    for (const name of listDir(dir)) {
      const file = parseName(name);
      if (file === undefined) continue;
      const head = headOf(join(dir, name));
      if (head === undefined || !otherReleaseHead(head)) continue;
      stats.files += 1;
      stats.events += file.events;
    }
  }
  return stats;
}

/** A file's first line, read alone; undefined when it cannot be read or none ends in the cap. */
function headOf(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_MAX_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_MAX_BYTES, 0);
    const end = buffer.subarray(0, read).indexOf(0x0a);
    return end === -1 ? undefined : buffer.subarray(0, end).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Closed already: nothing held.
      }
    }
  }
}

/**
 * Takes the spool for one flush: renames every spool file into `claim/` (with `unmarkedOnly`, only
 * the files not yet marked: a run that will post nothing has no use for the rest), which only the
 * holder of `flush.lock` reads (so call it under that lock), and answers the claim oldest first,
 * files a dead flusher left in `claim/` included. A name in `spool/` that is not a spool file is
 * deleted; a `.part` file is a writer's, and stays. A file is sent and deleted, or put back with
 * `returnToSpool`. Never throws: a spool that cannot be read answers nothing.
 */
export function claimSpool(home: string, unmarkedOnly = false): ClaimedFile[] {
  const claim = claimDir(home);
  const claimed: ClaimedFile[] = [];
  try {
    const waiting = listDir(spoolDir(home));
    if (waiting.length > 0) makeDir(claim);
    for (const name of listDir(claim)) {
      const file = parseName(name);
      if (file === undefined) unlinkQuietly(join(claim, name));
      else claimed.push({ ...file, path: join(claim, name) });
    }
    for (const name of waiting) {
      const from = join(spoolDir(home), name);
      const file = parseName(name);
      if (file === undefined) {
        if (!PART_NAME.test(name)) unlinkQuietly(from);
        continue;
      }
      if (unmarkedOnly && file.screened) continue;
      const path = join(claim, name);
      try {
        renameSync(from, path);
        claimed.push({ ...file, path });
      } catch {
        // Bounded away by a writer between the readdir and the rename.
      }
    }
  } catch {
    // An unreadable spool claims nothing.
  }
  return claimed.sort(byAge);
}

/** Puts claimed files back into the spool (a post to retry later). Never throws. */
export function returnToSpool(home: string, files: readonly ClaimedFile[]): void {
  const dir = spoolDir(home);
  try {
    makeDir(dir);
  } catch {
    return;
  }
  for (const file of files) {
    try {
      renameSync(file.path, join(dir, file.name));
    } catch {
      // Already gone: nothing to return.
    }
  }
}

/**
 * Marks a claimed file checked and screened, keeping of its events only what the key screen passed
 * (`screened`: its lines, in order, under its envelope line; undefined when nothing passed): with
 * every event kept, as read, the file is renamed to its marked name where it sits; with some gone,
 * or `completed` (a raw capture, its lines and its envelope now the wire's), a marked file of what
 * passed replaces it (written as `.part` and renamed, its time, pid and count kept, so it ages as
 * the original did), and the original is unlinked; with nothing passed it is unlinked. So what the
 * table refused or a held key was found in leaves the disk at that run, and so does every raw
 * capture. Answers the marked file, undefined when nothing is left, or the file as it was when a
 * rename of the whole could not be made, or when `screened` is not a batch the screen made (it
 * stays unmarked, for the next run). A rewrite that fails unlinks the original too: a line that
 * must go never stays. Never throws.
 */
export function markScreened(
  file: ClaimedFile,
  screened: ScreenedBatch | undefined,
  completed = false,
): ClaimedFile | undefined {
  const dir = dirname(file.path);
  if (screened === undefined) {
    unlinkQuietly(file.path);
    return undefined;
  }
  if (!ScreenedBatch.holds(screened)) return file;
  const { envelopeLine, lines } = screened;
  const head = SPOOL_NAME.exec(file.name);
  if (head === null) {
    unlinkQuietly(file.path);
    return undefined;
  }
  const stem = `${head[1]}-${head[2]}-${head[3]}`;
  if (lines.length === file.events && !completed) {
    if (file.screened) return file;
    const name = `${stem}-${file.events}-${file.bytes}${SCREENED}.ndjson`;
    const path = join(dir, name);
    try {
      renameSync(file.path, path);
      return { ...file, name, path, screened: true };
    } catch {
      return file;
    }
  }
  const body = Buffer.from(`${envelopeLine}\n${lines.join('\n')}\n`, 'utf8');
  const name = `${stem}-${lines.length}-${body.length}${SCREENED}.ndjson`;
  const path = join(dir, name);
  const part = `${path}.part`;
  try {
    writePart(part, body);
    try {
      renameSync(part, path);
    } catch (error) {
      unlinkQuietly(part);
      throw error;
    }
  } catch {
    unlinkQuietly(file.path);
    return undefined;
  }
  unlinkQuietly(file.path);
  return { ...file, name, path, events: lines.length, bytes: body.length, screened: true };
}

/**
 * A spool file's head line and event lines, and for a raw capture its header. A file another
 * release wrote (its head's `capture` or `v` a version number this release does not know) answers
 * empty with `otherRelease` and is left as it is, whatever else it holds: that release's sender
 * reads it. A torn file (its size or line count not what its name says, a line that is not a JSON
 * object) or a foreign one (a name that is not a spool file's, a head that is neither an envelope
 * `checkEnvelope` takes nor, in an unmarked file, a capture's header) answers empty and is
 * deleted: never posted.
 */
export function readSpoolFile(path: string): SpoolFile {
  const file = parseName(basename(path));
  let body: Buffer;
  try {
    if (file === undefined) throw new Error('foreign name');
    body = readFileSync(path);
  } catch {
    unlinkQuietly(path);
    return { envelopeLine: '', events: [] };
  }
  const end = body.indexOf(0x0a);
  if (end !== -1 && otherReleaseHead(body.subarray(0, end).toString('utf8'))) {
    return { envelopeLine: '', events: [], otherRelease: true };
  }
  if (body.length !== file.bytes) {
    unlinkQuietly(path);
    return { envelopeLine: '', events: [] };
  }
  const text = body.toString('utf8');
  const read = parseBody(text, file.events, file.screened);
  if (read === undefined) {
    unlinkQuietly(path);
    return { envelopeLine: '', events: [] };
  }
  return read;
}

/** A capture's header as a raw file's line 1 holds it, or undefined for anything else. */
function captureOf(value: unknown): CaptureHeader | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return (value as { capture?: unknown }).capture === 1 ? (value as CaptureHeader) : undefined;
}

function parseBody(text: string, events: number, screened: boolean): SpoolFile | undefined {
  if (!text.endsWith('\n')) return undefined;
  const lines = text.slice(0, -1).split('\n');
  const [envelopeLine, ...eventLines] = lines;
  if (envelopeLine === undefined || eventLines.length !== events || events === 0) return undefined;
  let capture: CaptureHeader | undefined;
  try {
    const head: unknown = JSON.parse(envelopeLine);
    // A raw capture is never marked: a marked file holds the wire's form only.
    capture = screened ? undefined : captureOf(head);
    if (capture === undefined && !checkEnvelope(head).ok) return undefined;
    for (const line of eventLines) {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    }
  } catch {
    return undefined;
  }
  return capture === undefined
    ? { envelopeLine, events: eventLines }
    : { envelopeLine, events: eventLines, capture };
}

/** Removes `telemetry/` whole (the switch turned off). Silent when there is none. */
export function removeSpool(home: string): void {
  try {
    rmSync(telemetryDir(home), { recursive: true, force: true });
  } catch {
    // Nothing to remove, or nothing we may remove: off still sends nothing.
  }
}
