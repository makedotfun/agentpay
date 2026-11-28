/**
 * The long-lived process's sink: the signer daemon's and the MCP server's, which outlive a post.
 * `push` only queues; an unref'd timer screens and posts what is queued, off the caller's turn, and
 * leaves a batch the endpoint did not take in the spool (`writeSpool`'s format; marked when the key
 * screen passed it, `writeScreened`), which the same timer flushes when `flushDue` says so. That
 * flush checks and screens whatever the home's spool holds, a CLI run's raw captures among them
 * (completed into the wire's form first, as every flush completes them), so the queue is given the
 * same held keys a flush is (`HeldKeys`), and refuses to be made without them. No child process is
 * spawned: a daemon's service manager stops its whole group, so a detached flusher would not
 * outlive it anyway. Nothing here throws once the sink is made.
 */
import type { Screen, Sink, SinkLine, SpoolLine } from './api.ts';
import {
  attemptOf,
  BACKOFF_MS,
  flushDue,
  flushSpool,
  packBatches,
  readState,
  recordAttempt,
  senderOf,
} from './flush.ts';
import { type FetchLike, postBatch, SEND_TIMEOUT_MS } from './post.ts';
import type { Envelope, Surface } from './schema.ts';
import { type HeldKeys, heldKeysOf, type ScreenedBatch, screenBatch } from './screen.ts';
import { SPOOL_BOUNDS, spoolStats, writeScreened, writeSpool } from './spool.ts';

/** How often the queue posts what it holds (and looks whether the spool is due a flush). */
export const QUEUE_FLUSH_MS = 10_000;

interface QueueBase {
  home: string;
  /** An http(s) origin; undefined (an endpoint override that is not one) posts nothing and spools. */
  endpoint: string | undefined;
  /** Default `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Milliseconds since the epoch, for the spool's names and the flusher's state; default `Date.now`. */
  now?: () => number;
  /** The timer's period; default `QUEUE_FLUSH_MS`. */
  flushMs?: number;
}

/**
 * The queue's options and its held keys (`HeldKeys`), both given explicitly and handed on to the
 * `flushSpool` its timer runs. Each of the queue's own batches is screened before it is posted
 * (`screenBatch`), by the searches its envelope's tier needs, as the flush screens the spool:
 *
 * - `matcher` (this home's vault: the daemon's own, the MCP server's): every batch is searched for
 *   its keys, whatever recorder made it.
 * - `screen` (the signer's scan: the MCP server's over the daemon's socket, the daemon's of its
 *   own vault): a batch of the separate-principal tier is asked of it too, and while a scan is
 *   still unanswered no other is asked for.
 *
 * A hit drops the event (a hit in the envelope drops the batch); a search that cannot be made (the
 * matcher throws, a scan throws or does not answer within `SEND_TIMEOUT_MS`, a tier that needs a
 * scan and has none) sends nothing and the batch goes to the spool unmarked.
 */
export type QueueSinkOptions = QueueBase & HeldKeys;

/** One batch: lines of one envelope, within `MAX_BATCH_EVENTS` and `MAX_BATCH_BYTES`. */
interface QueuedBatch {
  envelope: Envelope;
  envelopeLine: string;
  version: string;
  surface: Surface;
  lines: string[];
  /** Posted, dropped or spooled: nothing more is done with it. */
  settled: boolean;
  /**
   * What the key screen passed of it, once it did: a batch spooled is then written marked
   * (`writeScreened`). Unscreened (not yet sent, or a search that failed), it is spooled unmarked,
   * for the flusher to screen.
   */
  screened?: ScreenedBatch;
}

type Sent = 'done' | 'spool';

/**
 * The queued lines as batches: grouped by their envelope serialised (a `tier()` change makes a
 * second group), groups in the order their first line came, lines in push order, each group
 * packed by the flusher's own `packBatches`. An empty line or one holding a line break (no spool
 * could hold it), a line too big for any batch, or an envelope with no surface or version to send
 * under, is dropped (the flusher would drop it too).
 */
function planBatches(lines: readonly SpoolLine[]): QueuedBatch[] {
  const groups = new Map<string, { envelope: Envelope; lines: string[] }>();
  for (const line of lines) {
    const key = JSON.stringify(line.envelope);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { envelope: line.envelope, lines: [line.line] });
    else group.lines.push(line.line);
  }
  const batches: QueuedBatch[] = [];
  for (const [envelopeLine, group] of groups) {
    const sender = senderOf(group.envelope);
    if (sender === undefined) continue;
    const sendable = group.lines.filter((line) => line !== '' && !/[\r\n]/.test(line));
    for (const lines of packBatches(envelopeLine, sendable).batches) {
      batches.push({
        envelope: group.envelope,
        envelopeLine,
        ...sender,
        lines,
        settled: false,
      });
    }
  }
  return batches;
}

/**
 * The queue sink. `push` appends (past `SPOOL_BOUNDS.events` queued lines the oldest go) and
 * returns: no I/O, no fetch. Every `flushMs` an unref'd timer, one run at a time:
 *
 * - takes the queue, screens each batch (`screenBatch`) and posts what it passed (`postBatch`, its
 *   5 s abort), one batch after another; a batch the ingest `accepted` or `rejected` (in an
 *   answer of its own, `fromIngest`) is done and clears the flusher's failures and backoff; one
 *   to `retry` is spooled, and so is every batch after it in that run (no post into
 *   an endpoint that just failed), and it writes the backoff at once, as the flusher does
 *   (`recordAttempt`: one more failure in a row, the next attempt `backoffMs` ahead). While that
 *   backoff is in force (`state.json`'s `next_attempt_at`), or with no endpoint, the batches are
 *   spooled unposted, and the first tick after it posts again;
 * - then, when no post failed in the run, the spool holds files and `flushDue` says so, runs
 *   `flushSpool` with the queue's held keys, which checks and screens every file it posts.
 *
 * `close()` stops the timer and posts what is queued once more, returning within
 * `SEND_TIMEOUT_MS`: whatever is not answered by then, a run's batches still in flight included,
 * is spooled. `closeSync()` stops the timer and spools without posting. A `push` after either is
 * ignored. A batch spooled while its post is in flight may be sent twice; the event ids and the
 * store's replacing table make that harmless.
 */
export function queueSink(options: QueueSinkOptions): Sink {
  const { home, endpoint } = options;
  /** What the queue and the timer's flush screen by: refused here when there is no matcher. */
  const keys: HeldKeys = heldKeysOf(options, 'queueSink');
  const screen = keys.screen;
  const period =
    options.flushMs !== undefined && Number.isFinite(options.flushMs) && options.flushMs > 0
      ? options.flushMs
      : QUEUE_FLUSH_MS;
  const clock = (): number => {
    try {
      const value = (options.now ?? Date.now)();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };
  let queue: SpoolLine[] = [];
  /** Batches taken from the queue and not yet settled. */
  const open = new Set<QueuedBatch>();
  let running = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  /** Scans asked for and not yet answered (a late one stays counted until it settles). */
  let scansOpen = 0;

  const settle = (batch: QueuedBatch, how: Sent): void => {
    if (batch.settled) return;
    batch.settled = true;
    open.delete(batch);
    if (how !== 'spool') return;
    if (batch.screened !== undefined) writeScreened(home, batch.screened, clock());
    else if (batch.lines.length > 0) writeSpool(home, batch.envelope, batch.lines, clock());
  };

  const take = (): QueuedBatch[] => {
    const lines = queue;
    queue = [];
    const batches = planBatches(lines);
    for (const batch of batches) open.add(batch);
    return batches;
  };

  /** True while the flusher's backoff holds the endpoint off (a stamp past the longest is a clock set back). */
  const backingOff = (): boolean => {
    const next = readState(home).next_attempt_at;
    if (next === null) return false;
    const wait = next - clock();
    return wait > 0 && wait <= BACKOFF_MS.max;
  };

  /**
   * The screen as the queue asks it: while a scan is still unanswered (a late one stays counted
   * until it settles) no other is asked for, and the ask fails, so the batch is not sent.
   */
  const guarded = (scan: Screen): Screen => {
    return (text) => {
      if (scansOpen > 0) throw new Error('a scan is still open');
      scansOpen += 1;
      let asked: Promise<readonly unknown[]>;
      try {
        asked = Promise.resolve(scan(text));
      } catch (error) {
        scansOpen -= 1;
        throw error;
      }
      asked.then(
        () => {
          scansOpen -= 1;
        },
        () => {
          scansOpen -= 1;
        },
      );
      return asked;
    };
  };
  /** What each of the queue's own batches is screened by: the scan asked one at a time. */
  const sendKeys: HeldKeys =
    screen === undefined
      ? { matcher: keys.matcher }
      : { matcher: keys.matcher, screen: guarded(screen) };

  /**
   * Screens and posts one batch, settling it, and writes what the post came to into the flusher's
   * state (`recordAttempt`); answers whether it is done or was spooled.
   */
  const send = async (batch: QueuedBatch, to: string): Promise<Sent> => {
    const screening = await screenBatch(
      sendKeys,
      batch.envelopeLine,
      batch.lines,
      () => SEND_TIMEOUT_MS,
    );
    if (batch.settled) return 'spool';
    if (!screening.ok) {
      settle(batch, 'spool');
      return 'spool';
    }
    // A hit is dropped here, so it is never spooled either.
    const passed = screening.batch;
    if (passed === undefined) {
      settle(batch, 'done');
      return 'done';
    }
    batch.screened = passed;
    batch.lines = [...passed.lines];
    const posted = await postBatch(to, passed, {
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      version: batch.version,
      surface: batch.surface,
      timeoutMs: SEND_TIMEOUT_MS,
    });
    // The flusher's own step: a post not taken backs every sender of this home off at once.
    const attempt = attemptOf(posted);
    recordAttempt(home, attempt, clock());
    const how: Sent = attempt.taken ? 'done' : 'spool';
    settle(batch, how);
    return how;
  };

  /**
   * Posts `batches` in order; after a failure, or with no way to post, the rest are spooled. A
   * timer's run (`final` false) starts no post once the sink is closing: `close` spools what it
   * left. Answers whether a post failed.
   */
  const sendAll = async (batches: readonly QueuedBatch[], final: boolean): Promise<boolean> => {
    let failed = endpoint === undefined || (batches.length > 0 && backingOff());
    for (const batch of batches) {
      if (!final && closed) return true;
      if (batch.settled) continue;
      if (failed || endpoint === undefined) {
        settle(batch, 'spool');
        continue;
      }
      if ((await send(batch, endpoint)) === 'spool') failed = true;
    }
    return failed;
  };

  const tick = async (): Promise<void> => {
    if (running || closed) return;
    running = true;
    try {
      const failed = await sendAll(take(), false);
      if (failed || closed || endpoint === undefined || scansOpen > 0) return;
      if (spoolStats(home).files === 0 || !flushDue(home, clock())) return;
      await flushSpool({
        home,
        endpoint,
        now: clock,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...keys,
      });
    } catch {
      // Telemetry never throws into the process it rides in.
    } finally {
      running = false;
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    timer = setInterval(() => {
      void tick();
    }, period);
    timer.unref?.();
  } catch {
    timer = undefined;
  }

  const stop = (): void => {
    closed = true;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  const spoolOpen = (): void => {
    for (const batch of [...open]) settle(batch, 'spool');
  };

  const closeSync = (): void => {
    try {
      stop();
      take();
      spoolOpen();
    } catch {
      // As above.
    }
  };

  const closeAsync = async (): Promise<void> => {
    try {
      stop();
      const batches = take();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sendAll(batches, true).catch(() => true),
          new Promise<void>((resolve) => {
            deadline = setTimeout(resolve, SEND_TIMEOUT_MS);
            deadline.unref?.();
          }),
        ]);
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
      }
      spoolOpen();
    } catch {
      // As above.
    }
  };

  return {
    push(line: SinkLine): void {
      try {
        // Only lines in the wire's form, checked and screened, are posted: a raw capture is a
        // short-lived process's, for its spool, never this queue's.
        if (closed || line.raw === true) return;
        queue.push(line);
        if (queue.length > SPOOL_BOUNDS.events) queue.shift();
      } catch {
        // As above.
      }
    },
    closeSync,
    close(): Promise<void> {
      if (closing === undefined) closing = closeAsync();
      return closing;
    },
  };
}
