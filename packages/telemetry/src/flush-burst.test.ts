import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliVerbFields } from './api.ts';
import {
  type AfterRun,
  afterRun,
  BACKOFF_MS,
  FLUSH_THROTTLE_MS,
  flushSpool,
  readState,
  SENDER_LINGER_MS,
  SENDER_POLL_MS,
  SENDER_POSTS,
  type Spawner,
} from './flush.ts';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION } from './post.ts';
import { createRecorder } from './recorder.ts';
import { NO_HELD_KEYS } from './screen.ts';
import { spoolSink, spoolStats, telemetryDir } from './spool.ts';

/**
 * What a short-lived sandbox sends. An agent's sandbox starts with no wallet home, runs a few
 * commands and is thrown away with everything in it. Each command here runs as a CLI run with
 * telemetry on does: a deferred recorder over the spool's sink (its one write after the answer
 * line), then `afterRun`, which starts the background sender unless one is alive for the home and
 * hands it the home's `flush.lock`. The sender a run starts is a detached process; here it is
 * `flushSpool` run by the test, `SENDER_LAG_MS` after the run that started it, against a stand-in
 * for the ingest that takes a batch at once. While that sender waits between two reads of the
 * spool, the commands that fall in the wait run, as they would beside it. Every instant is the
 * test's own clock: no real sleep, no real process, no network. The stand-in sender's pid is this
 * process's, so the lock handed to it is held while the test runs, as a live sender's is.
 *
 * The counts below are measurements of the sender as it is. A change to the sender that moves one
 * has to change the number here and the words on the usage board and in TELEMETRY.md that state it.
 */

const T0 = Date.UTC(2026, 10, 25, 12, 0, 0);
const ENDPOINT = 'http://127.0.0.1:44771';
/** How long after the run that starts it the detached sender has claimed the spool and posted. */
const SENDER_LAG_MS = 300;
/** The burst: three runs, a second apart. */
const RUNS_AT = [T0, T0 + 1000, T0 + 2000];
const LAST_RUN_AT = T0 + 2000;
/** The one more command of a home that lives on: 31 s after the burst's last run. */
const LATER_RUN_AT = LAST_RUN_AT + 31_000;

/** Events of the burst's three that reach the ingest when the sandbox outlives the sender's 2 s. */
const BURST_SENT_WHEN_THE_SENDER_HAS_ITS_2_S = 3;
/**
 * The same, when the sandbox ends 100 ms after the last run and the sender's next read of the
 * spool falls inside those 100 ms (it reads every 250 ms: two endings in five).
 */
const BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_AND_A_READ_FALLS_IN_THEM = 3;
/** The same, when the sender's next read falls after the sandbox has ended. */
const BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_BEFORE_THE_NEXT_READ = 2;
/** The same, when the home lives 31 s more and runs nothing. */
const BURST_SENT_WHEN_THE_HOME_IDLES_31_S = 3;
/** The same, when the home lives 31 s more and runs one more command then. */
const BURST_SENT_WHEN_A_RUN_COMES_31_S_LATER = 3;
/** Posts the one sender of ten runs in two seconds makes: four at once, then one 2 s on. */
const POSTS_FOR_TEN_RUNS_IN_2_S = 5;

const VERB: CliVerbFields = { verb: 'sign-transaction', exit: 0, code: 'signed', ms: 12 };

let sandbox: string;
let home: string;
/** The test's clock: each run's instant, and the sender's as it waits. */
let clock: number;
/** The runs still to come, in order. */
let schedule: number[];
/** When each sender a run started begins, in order. */
let senderStarts: number[];
/** When each sender the test ran answered. */
let senderEnds: number[];
/** What each run's `afterRun` answered, in order. */
let answers: AfterRun[];
/** When the sandbox is thrown away; undefined while it lives on. */
let endsAt: number | undefined;
/** True once a sender's wait reached the end of the sandbox. */
let gone: boolean;
/** The `at` of each event the ingest took, in order. */
let received: string[];
/** POSTs made, and whether the ingest answers them. */
let posts: number;
let ingestUp: boolean;
/** Senders started, counted at their start. */
let spawned: number;
/** The lag of the sender the next run starts. */
let lag: number;

const spawn: Spawner = () => {
  spawned += 1;
  senderStarts.push(clock + lag);
  return { pid: process.pid, unref: () => undefined, on: () => undefined };
};

/** The ingest's stand-in: takes every batch with its own 204, or answers its own 503 while down. */
const fetch: FetchLike = async (_input, init) => {
  posts += 1;
  if (!ingestUp) {
    return new Response(null, { status: 503, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  }
  const batch = JSON.parse(String(init.body)) as { events: { at: string }[] };
  for (const event of batch.events) received.push(event.at);
  return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
};

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'flush-burst-'));
  // A fresh home: nothing has made it, no install id, no spool, no sender's state.
  home = join(sandbox, 'agentpay');
  clock = T0;
  schedule = [];
  senderStarts = [];
  senderEnds = [];
  answers = [];
  endsAt = undefined;
  gone = false;
  received = [];
  posts = 0;
  ingestUp = true;
  spawned = 0;
  lag = SENDER_LAG_MS;
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** One CLI run at `at`: its event spooled after its line, then its `afterRun`. */
function run(at: number): AfterRun {
  clock = at;
  const recorder = createRecorder({
    mode: 'on',
    deferred: true,
    get install(): string {
      throw new Error('a CLI run with telemetry on reads no install id');
    },
    surface: 'cli',
    version: '1.4.0',
    env: {},
    sink: spoolSink({ home, now: () => at, makeHome: true }),
    now: () => at,
  });
  recorder.verb(VERB);
  recorder.closeSync();
  const answer = afterRun({
    execPath: '/usr/local/bin/node',
    execArgv: [],
    entry: '/srv/agentpay/bin.js',
    env: { AGENTPAY_HOME: home },
    home,
    now: at,
    spawn,
  });
  answers.push(answer);
  return answer;
}

/** The sender's wait: the runs that fall in it run, and a sandbox ending in it takes it along. */
async function sleep(ms: number): Promise<void> {
  const until = clock + ms;
  while (schedule.length > 0 && (schedule[0] ?? Infinity) <= until) {
    const at = schedule.shift() ?? until;
    if (endsAt !== undefined && at >= endsAt) break;
    run(at);
  }
  if (endsAt !== undefined && until > endsAt) {
    gone = true;
    throw new Error('the sandbox is gone');
  }
  clock = until;
}

/**
 * Plays the schedule: each run at its instant, each sender a run started at its own, until nothing
 * is left or the sandbox ends; then the sandbox ends, if it does, with its home.
 */
async function play(runsAt: readonly number[], ends?: number): Promise<void> {
  schedule = [...runsAt];
  endsAt = ends;
  while (!gone) {
    const nextRun = schedule[0];
    const nextSender = senderStarts[0];
    if (nextRun === undefined && nextSender === undefined) break;
    if (nextSender !== undefined && (nextRun === undefined || nextSender < nextRun)) {
      senderStarts.shift();
      if (endsAt !== undefined && nextSender >= endsAt) break;
      clock = nextSender;
      await flushSpool({
        matcher: NO_HELD_KEYS,
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => clock,
        sleep,
      });
      if (!gone) senderEnds.push(clock);
      continue;
    }
    schedule.shift();
    if (endsAt !== undefined && (nextRun ?? 0) >= endsAt) break;
    run(nextRun ?? clock);
  }
  if (endsAt !== undefined) {
    rmSync(sandbox, { recursive: true, force: true });
    expect(existsSync(home)).toBe(false);
  }
}

/** How many of the given runs' own events the ingest took. */
const receivedOf = (runsAt: readonly number[]): number =>
  received.filter((at) => runsAt.map((t) => new Date(t).toISOString()).includes(at)).length;

const lockFile = (): string => join(telemetryDir(home), 'flush.lock');

describe('a short-lived sandbox: three runs a second apart in a fresh home', () => {
  it(`sends ${BURST_SENT_WHEN_THE_SENDER_HAS_ITS_2_S} of the 3 events before the sandbox ends when the sender has its ${SENDER_LINGER_MS / 1000} s: the first run starts the one sender, the other two find it alive and it takes their events as they come`, async () => {
    await play(RUNS_AT);
    expect(answers).toEqual(['started', 'alive', 'alive']);
    expect(spawned).toBe(1);
    // It read the spool every 250 ms and posted each run's event at the next read.
    expect(posts).toBe(3);
    // It let go once 2 s of reads found nothing new after the last run's event.
    expect(senderEnds).toHaveLength(1);
    expect(senderEnds[0]).toBeLessThanOrEqual(LAST_RUN_AT + SENDER_LINGER_MS + SENDER_POLL_MS);
    expect(existsSync(lockFile())).toBe(false);
    expect(spoolStats(home).events).toBe(0);
    // The sandbox ends after that: nothing it signed is left behind.
    rmSync(sandbox, { recursive: true, force: true });
    expect(receivedOf(RUNS_AT)).toBe(BURST_SENT_WHEN_THE_SENDER_HAS_ITS_2_S);
  });

  it(`sends ${BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_AND_A_READ_FALLS_IN_THEM} of the 3 when the sandbox ends 100 ms after the last run and the sender's next read falls inside those 100 ms`, async () => {
    // Started 300 ms after the first run, it reads at …, 1.80 s, 2.05 s: 50 ms after the last.
    lag = 300;
    await play(RUNS_AT, LAST_RUN_AT + 100);
    expect(answers).toEqual(['started', 'alive', 'alive']);
    expect(receivedOf(RUNS_AT)).toBe(BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_AND_A_READ_FALLS_IN_THEM);
  });

  it(`sends ${BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_BEFORE_THE_NEXT_READ} of the 3 when the sandbox ends 100 ms after the last run before the sender reads again: the last run's event goes with the home`, async () => {
    // Started 150 ms after the first run, it reads at …, 1.90 s, 2.15 s: 150 ms after the last.
    lag = 150;
    await play(RUNS_AT, LAST_RUN_AT + 100);
    expect(answers).toEqual(['started', 'alive', 'alive']);
    expect(gone).toBe(true);
    expect(receivedOf(RUNS_AT)).toBe(BURST_SENT_WHEN_IT_ENDS_100_MS_AFTER_BEFORE_THE_NEXT_READ);
    expect(received).toEqual(RUNS_AT.slice(0, 2).map((at) => new Date(at).toISOString()));
  });

  it(`sends ${BURST_SENT_WHEN_THE_HOME_IDLES_31_S} of the 3 when the home lives 31 s more and runs nothing: the sender sent them all and ended`, async () => {
    await play(RUNS_AT);
    clock = LATER_RUN_AT;
    expect(senderStarts).toEqual([]);
    expect(existsSync(lockFile())).toBe(false);
    expect(spoolStats(home).events).toBe(0);
    rmSync(sandbox, { recursive: true, force: true });
    expect(receivedOf(RUNS_AT)).toBe(BURST_SENT_WHEN_THE_HOME_IDLES_31_S);
  });

  it(`sends ${BURST_SENT_WHEN_A_RUN_COMES_31_S_LATER} of the 3 when one more command comes 31 s after the last, and that command's own event with a sender of its own`, async () => {
    await play([...RUNS_AT, LATER_RUN_AT]);
    expect(answers).toEqual(['started', 'alive', 'alive', 'started']);
    expect(spawned).toBe(2);
    expect(spoolStats(home).events).toBe(0);
    expect(receivedOf(RUNS_AT)).toBe(BURST_SENT_WHEN_A_RUN_COMES_31_S_LATER);
    expect(receivedOf([LATER_RUN_AT])).toBe(1);
  });
});

describe('a burst is one sender', () => {
  const TEN_IN_2_S = Array.from({ length: 10 }, (_, n) => T0 + n * 200);

  it(`ten runs in two seconds start ONE sender, which sends all ten events in ${POSTS_FOR_TEN_RUNS_IN_2_S} posts`, async () => {
    await play(TEN_IN_2_S);
    expect(spawned).toBe(1);
    expect(answers).toEqual(['started', ...Array.from({ length: 9 }, () => 'alive')]);
    expect(receivedOf(TEN_IN_2_S)).toBe(10);
    // Four posts at once, then one more each 2 s: what came meanwhile waits for it, all of it.
    expect(SENDER_POSTS).toEqual({ burst: 4, everyMs: 2000 });
    expect(posts).toBe(POSTS_FOR_TEN_RUNS_IN_2_S);
    expect(spoolStats(home).events).toBe(0);
  });

  it('with the ingest down, ten runs start one sender and then none that posts until the backoff ends', async () => {
    ingestUp = false;
    await play(TEN_IN_2_S);
    // The second run came before the sender had posted, and found it alive. The sender's one post
    // failed: the backoff began and it ended at once, waiting for nothing; every run after that
    // is inside the backoff and inside its 30 s slot.
    expect(spawned).toBe(1);
    expect(posts).toBe(1);
    expect(answers).toEqual(['started', 'alive', ...Array.from({ length: 8 }, () => 'waiting')]);
    const state = readState(home);
    expect(state.failures).toBe(1);
    const backoffEnds = state.next_attempt_at ?? 0;
    expect(backoffEnds).toBe(T0 + SENDER_LAG_MS + BACKOFF_MS.first);
    // Past its 30 s slot, still inside the backoff: a run starts the sender that checks, screens
    // and trims the spool, and it posts nothing.
    const inTheBackoff = T0 + SENDER_LAG_MS + FLUSH_THROTTLE_MS;
    expect(inTheBackoff).toBeLessThan(backoffEnds);
    await play([inTheBackoff, inTheBackoff + 1000]);
    expect(answers.slice(10)).toEqual(['started', 'waiting']);
    expect(spawned).toBe(2);
    expect(posts).toBe(1);
    // The backoff over and the ingest back, the next run's sender sends all thirteen events.
    ingestUp = true;
    await play([backoffEnds + 1]);
    expect(answers.at(-1)).toBe('started');
    expect(spawned).toBe(3);
    expect(received).toHaveLength(13);
    expect(spoolStats(home).events).toBe(0);
  });
});

describe('the honest caller', () => {
  it('one run alone sends its event, and its sender ends 2 s after its post', async () => {
    await play([T0]);
    expect(answers).toEqual(['started']);
    expect(received).toEqual([new Date(T0).toISOString()]);
    expect(posts).toBe(1);
    expect(senderEnds).toEqual([T0 + SENDER_LAG_MS + SENDER_LINGER_MS]);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('a home quiet for an hour sends on its next run, as it always did', async () => {
    const later = T0 + 3600_000;
    await play([T0, later]);
    expect(answers).toEqual(['started', 'started']);
    expect(receivedOf([T0, later])).toBe(2);
    expect(spoolStats(home).events).toBe(0);
  });
});
