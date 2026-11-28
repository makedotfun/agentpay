import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyMatcher, SpoolLine } from './api.ts';
import { BACKOFF_MS, readState, type Screen } from './flush.ts';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION, SEND_TIMEOUT_MS } from './post.ts';
import { QUEUE_FLUSH_MS, queueSink } from './queue.ts';
import type { CliVerbEvent, Envelope } from './schema.ts';
import { NO_HELD_KEYS } from './screen.ts';
import { readSpoolFile, spoolDir, telemetryDir, writeSpool } from './spool.ts';

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const ENDPOINT = 'http://127.0.0.1:43961';

const ENVELOPE: Envelope = {
  v: 2,
  install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
  surface: 'signerd',
  tier: 'separate-principal',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
};

/** A matcher over the given held keys, wherever one sits in a text. */
function matcherOf(...held: string[]): KeyMatcher {
  return {
    find(text: string) {
      return held.flatMap((key) => {
        const start = text.indexOf(key);
        return start === -1 ? [] : [{ start, end: start + key.length }];
      });
    },
    findInValue() {
      return undefined;
    },
  };
}

/**
 * The daemon's vault, holding no key the queue or the spool carries, and its own scan of it: what
 * a batch of its tier (`separate-principal`) is asked of besides.
 */
const KEYS = { matcher: () => matcherOf(), screen: (): readonly unknown[] => [] };

function idOf(n: number): string {
  return `019ab${String(n).padStart(3, '0')}-0000-7e3f-8a4b-0000008f9a0b`;
}

function line(n: number, envelope: Envelope = ENVELOPE, verb = 'sign-transaction'): SpoolLine {
  const event: CliVerbEvent = {
    type: 'cli.verb',
    id: idOf(n),
    at: new Date(NOW).toISOString(),
    invocation: '7c1f0e2d-0000-4596-8877-000000332211',
    verb,
    exit: 0,
    code: 'signed',
    ms: 12,
  };
  return { envelope, event, line: JSON.stringify(event) };
}

interface PostedBatch extends Record<string, unknown> {
  events: { id: string; verb: string }[];
}

interface Posted {
  url: string;
  headers: Record<string, string>;
  batch: PostedBatch;
}

/** A fetch answering each call with `answer(call index)`, recording what was posted. */
function ingest(answer: (index: number) => Response | Promise<Response>): {
  fetch: FetchLike & ReturnType<typeof vi.fn>;
  posted: Posted[];
} {
  const posted: Posted[] = [];
  const fetch = vi.fn(async (input: URL, init: RequestInit) => {
    posted.push({
      url: String(input),
      headers: init.headers as Record<string, string>,
      batch: JSON.parse(String(init.body)) as PostedBatch,
    });
    return answer(posted.length - 1);
  });
  return { fetch: fetch as FetchLike & typeof fetch, posted };
}

/** The ingest's own answer, `code`, carrying its mark. */
const status = (code: number, headers?: Record<string, string>) => () =>
  new Response(null, { status: code, headers: { ...headers, [INGEST_HEADER]: INGEST_VERSION } });
const never = (): Promise<Response> => new Promise<Response>(() => undefined);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'queue-'));
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function spooled(): string[] {
  return existsSync(spoolDir(home)) ? readdirSync(spoolDir(home)).sort() : [];
}

/** The event ids of every spool file, oldest name first. */
function spooledIds(): string[] {
  return spooled().flatMap((name) =>
    readSpoolFile(join(spoolDir(home), name)).events.map(
      (text) => (JSON.parse(text) as { id: string }).id,
    ),
  );
}

describe('queueSink', () => {
  it('posts a burst as one batch on the tick, under the envelope, and nothing before', async () => {
    const { fetch, posted } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    for (let n = 0; n < 5; n += 1) sink.push(line(n));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS - 1);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [post] = posted;
    expect(post?.url).toBe(`${ENDPOINT}/v1/telemetry`);
    expect(post?.headers['user-agent']).toBe('agentpay/1.4.0 (signerd)');
    expect(post?.headers['content-type']).toBe('application/json');
    const { events, ...envelope } = post?.batch ?? { events: [] };
    expect(envelope).toEqual(ENVELOPE);
    expect(events.map((event) => event.id)).toEqual([0, 1, 2, 3, 4].map(idOf));
    expect(spooled()).toEqual([]);
    // Nothing queued: the next tick posts nothing.
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    await sink.close();
  });

  it('returns from push before any fetch is called, on the caller turn and the next', async () => {
    const { fetch } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(1));
    expect(fetch).not.toHaveBeenCalled();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([]);
    sink.closeSync();
  });

  it('posts one batch per envelope when the tier changes, in the order they came', async () => {
    const { fetch, posted } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    const local: Envelope = { ...ENVELOPE, tier: 'os-store' };
    sink.push(line(0));
    sink.push(line(1, local));
    sink.push(line(2));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(posted.map((post) => post.batch.tier)).toEqual(['separate-principal', 'os-store']);
    expect(posted.map((post) => post.batch.events.map((event) => event.id))).toEqual([
      [idOf(0), idOf(2)],
      [idOf(1)],
    ]);
    await sink.close();
  });

  it('keeps the newest 2,000 queued events, in batches of at most 1,000', async () => {
    const { fetch, posted } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    for (let n = 0; n < 2005; n += 1) sink.push(line(n));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(posted.map((post) => post.batch.events.length)).toEqual([1000, 1000]);
    expect(posted[0]?.batch.events[0]?.id).toBe(idOf(5));
    expect(posted[1]?.batch.events.at(-1)?.id).toBe(idOf(2004));
    await sink.close();
  });

  it('spools a batch the ingest answers 503, backs off, and posts nothing until the backoff is over', async () => {
    const { fetch, posted } = ingest((index) => (index === 0 ? status(503)() : status(204)()));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    for (let n = 0; n < 3; n += 1) sink.push(line(n));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    const failedAt = NOW + QUEUE_FLUSH_MS;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooledIds()).toEqual([0, 1, 2].map(idOf));
    expect(readState(home)).toEqual({
      last_flush_at: null,
      next_attempt_at: failedAt + BACKOFF_MS.first,
      failures: 1,
    });
    // New events on every tick inside the backoff: spooled, never posted.
    let n = 3;
    while (Date.now() + QUEUE_FLUSH_MS < failedAt + BACKOFF_MS.first) {
      sink.push(line(n));
      n += 1;
      await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(n).toBe(3 + BACKOFF_MS.first / QUEUE_FLUSH_MS - 1);
    const held = spooledIds();
    expect(held).toHaveLength(n);
    // The first tick past it posts the new events, then the spool.
    sink.push(line(n));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(Date.now()).toBe(failedAt + BACKOFF_MS.first);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(posted[1]?.batch.events.map((event) => event.id)).toEqual([idOf(n)]);
    expect(posted[2]?.batch.events.map((event) => event.id)).toEqual(held);
    expect(posted[2]?.headers['user-agent']).toBe('agentpay/1.4.0 (signerd)');
    expect(spooled()).toEqual([]);
    expect(readState(home)).toMatchObject({ next_attempt_at: null, failures: 0 });
    await sink.close();
  });

  it('waits out a 429 Retry-After of 120 s before it posts again', async () => {
    const { fetch } = ingest((index) =>
      index === 0 ? status(429, { 'retry-after': '120' })() : status(204)(),
    );
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    const failedAt = Date.now();
    expect(readState(home)).toMatchObject({ next_attempt_at: failedAt + 120_000, failures: 1 });
    for (let n = 1; Date.now() + QUEUE_FLUSH_MS < failedAt + 120_000; n += 1) {
      sink.push(line(n));
      await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    sink.push(line(99));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(Date.now() - failedAt).toBeGreaterThanOrEqual(120_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    await sink.close();
  });

  it('clears the failures and the backoff once the ingest takes a post (accepted or rejected)', async () => {
    for (const code of [204, 400]) {
      mkdirSync(telemetryDir(home), { recursive: true });
      writeFileSync(
        join(telemetryDir(home), 'state.json'),
        JSON.stringify({ last_flush_at: NOW - 1000, next_attempt_at: NOW - 1, failures: 3 }),
      );
      const { fetch } = ingest(status(code));
      const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
      sink.push(line(0));
      await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(readState(home)).toEqual({
        last_flush_at: NOW - 1000,
        next_attempt_at: null,
        failures: 0,
      });
      await sink.close();
    }
  });

  it('doubles the wait for two failures in a row, and never waits past the cap', async () => {
    const { fetch } = ingest(status(503));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    const first = Date.now();
    expect(readState(home)).toMatchObject({ next_attempt_at: first + 60_000, failures: 1 });
    sink.push(line(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    const second = Date.now();
    expect(second).toBe(first + 60_000);
    expect(readState(home)).toMatchObject({ next_attempt_at: second + 120_000, failures: 2 });
    sink.closeSync();

    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: null, next_attempt_at: null, failures: 40 }),
    );
    const capped = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    capped.push(line(2));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(readState(home)).toMatchObject({
      next_attempt_at: Date.now() + BACKOFF_MS.max,
      failures: 41,
    });
    capped.closeSync();
  });

  it('close() inside the backoff a failed post wrote spools without posting', async () => {
    const { fetch } = ingest((index) => (index === 0 ? status(503)() : status(204)()));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    sink.push(line(1));
    await sink.close();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooledIds().sort()).toEqual([idOf(0), idOf(1)]);
  });

  it('spools the batches after a failed one in the same run, unposted', async () => {
    const { fetch } = ingest(status(503));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    sink.push(line(1, { ...ENVELOPE, tier: 'os-store' }));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooled()).toHaveLength(2);
    sink.closeSync();
  });

  it('drops a batch the ingest rejects with a 400: never spooled, never sent again', async () => {
    const { fetch } = ingest(status(400));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS * 3);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooled()).toEqual([]);
    await sink.close();
  });

  it.each([403, 404, 407, 400, 200, 204])(
    "spools a batch a %i that is not the ingest's answers, and backs off: it is never dropped",
    async (code) => {
      const { fetch } = ingest(
        () =>
          new Response(code === 204 ? null : '<html>not the ingest</html>', {
            status: code,
            headers: { 'content-type': 'text/html' },
          }),
      );
      const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
      sink.push(line(0));
      await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(spooledIds()).toEqual([idOf(0)]);
      expect(readState(home)).toMatchObject({ failures: 1 });
      sink.closeSync();
    },
  );

  it('spools without posting while the flusher backs off', async () => {
    mkdirSync(telemetryDir(home), { recursive: true });
    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: NOW - 1000, next_attempt_at: NOW + 600_000, failures: 2 }),
    );
    const { fetch } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS * 2);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds()).toEqual([idOf(0)]);
    await sink.close();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('spools without posting when there is no endpoint', async () => {
    const { fetch } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: undefined, fetch });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    sink.push(line(1));
    await sink.close();
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds().sort()).toEqual([idOf(0), idOf(1)]);
  });

  it('close() posts what is queued, leaves the queue empty and the timer cleared', async () => {
    const { fetch, posted } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    sink.push(line(1));
    expect(vi.getTimerCount()).toBe(1);
    await sink.close();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(posted[0]?.batch.events.map((event) => event.id)).toEqual([idOf(0), idOf(1)]);
    expect(vi.getTimerCount()).toBe(0);
    expect(spooled()).toEqual([]);
    // Nothing is left to post, and nothing pushed after is taken.
    sink.push(line(2));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS * 3);
    await sink.close();
    sink.closeSync();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooled()).toEqual([]);
  });

  it('close() spools what the ingest does not take', async () => {
    const { fetch } = ingest(status(503));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    await sink.close();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(spooledIds()).toEqual([idOf(0)]);
  });

  it('spools a batch its screen passed marked when the post fails', async () => {
    const { fetch } = ingest(status(503));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    await sink.close();
    expect(spooled()).toHaveLength(1);
    expect(spooled()[0]).toMatch(/^\d+-\d+-[0-9a-f]{8}-1-\d+\.screened\.ndjson$/);
  });

  it('closeSync() spools without posting and clears the timer', async () => {
    const { fetch } = ingest(status(204));
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch });
    sink.push(line(0));
    sink.push(line(1));
    sink.closeSync();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS * 2);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds()).toEqual([idOf(0), idOf(1)]);
  });

  it('holds no ref on the loop with a fetch that never settles, and close() returns within the abort', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const fetch = vi.fn(never);
    const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch: fetch as FetchLike });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    sink.push(line(1));
    const made = [...intervals.mock.results, ...timeouts.mock.results].map(
      (result) => result.value as NodeJS.Timeout,
    );
    expect(made.length).toBeGreaterThanOrEqual(2);
    for (const timer of made) expect(timer.hasRef()).toBe(false);

    let done = false;
    const started = Date.now();
    const closing = sink.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(done).toBe(true);
    expect(Date.now() - started).toBeLessThanOrEqual(SEND_TIMEOUT_MS);
    for (const result of timeouts.mock.results)
      expect((result.value as NodeJS.Timeout).hasRef()).toBe(false);
    // The tick's batch in flight and the one close() posted are both spooled, each once.
    expect(spooledIds().sort()).toEqual([idOf(0), idOf(1)]);
    expect(vi.getTimerCount()).toBe(0);
    // A late answer to the abandoned posts changes nothing.
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS * 2);
    expect(spooledIds().sort()).toEqual([idOf(0), idOf(1)]);
  });
});

describe('queueSink with a screen', () => {
  it('drops an event the screen finds a held key in and posts the rest', async () => {
    const { fetch, posted } = ingest(status(204));
    const screen = vi.fn<Screen>((text) => (text.includes('HELDKEY') ? [{ wallet: 'w' }] : []));
    const sink = queueSink({ home, endpoint: ENDPOINT, fetch, matcher: NO_HELD_KEYS, screen });
    sink.push(line(0));
    sink.push(line(1, ENVELOPE, 'sign-HELDKEY'));
    sink.push(line(2));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.batch.events.map((event) => event.id)).toEqual([idOf(0), idOf(2)]);
    expect(JSON.stringify(posted[0]?.batch)).not.toContain('HELDKEY');
    expect(spooled()).toEqual([]);
    await sink.close();
  });

  it('drops the whole batch when the envelope holds a held key', async () => {
    const { fetch } = ingest(status(204));
    const screen: Screen = (text) => (text.includes('HELDKEY') ? [{ wallet: 'w' }] : []);
    const sink = queueSink({ home, endpoint: ENDPOINT, fetch, matcher: NO_HELD_KEYS, screen });
    sink.push(line(0, { ...ENVELOPE, app: { version: 'HELDKEY' } }));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([]);
    await sink.close();
  });

  it('sends nothing when the scan fails, and keeps the batch in the spool', async () => {
    const { fetch } = ingest(status(204));
    const screen: Screen = () => {
      throw new Error('the signer refused the scan');
    };
    const sink = queueSink({ home, endpoint: ENDPOINT, fetch, matcher: NO_HELD_KEYS, screen });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS * 2);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds()).toEqual([idOf(0)]);
    // Unscreened, so unmarked: the flusher screens it before it can be posted.
    expect(spooled()[0]).not.toContain('.screened.');
    await sink.close();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('spools a batch its scan passed marked when the post fails', async () => {
    const { fetch } = ingest(status(503));
    const sink = queueSink({
      home,
      endpoint: ENDPOINT,
      fetch,
      matcher: NO_HELD_KEYS,
      screen: () => [],
    });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    await vi.waitFor(() => expect(spooled()).toHaveLength(1));
    expect(spooled()[0]).toMatch(/\.screened\.ndjson$/);
    sink.closeSync();
  });

  it('sends nothing when the scan is late, and asks for no other until it answers', async () => {
    const { fetch } = ingest(status(204));
    const screen = vi.fn<Screen>(() => new Promise<readonly unknown[]>(() => undefined));
    const sink = queueSink({ home, endpoint: ENDPOINT, fetch, matcher: NO_HELD_KEYS, screen });
    sink.push(line(0));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS + SEND_TIMEOUT_MS);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds()).toEqual([idOf(0)]);
    sink.push(line(1));
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    expect(screen).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(spooledIds().sort()).toEqual([idOf(0), idOf(1)]);
    sink.closeSync();
  });
});

describe('queueSink flushing a spool a CLI run wrote in the same home', () => {
  const HELD = '4Nd1mYQzvDqWbZrPqXyJ2kLmNoPqRsTuVwXyZ1234567';
  const CLI: Envelope = { ...ENVELOPE, surface: 'cli', tier: 'encrypted-file' };
  /** What a CLI run spools: unchecked and unscreened, one event holding a held key. */
  const cliFile = (): string | undefined =>
    writeSpool(
      home,
      CLI,
      [
        line(10, CLI).line,
        JSON.stringify({ ...line(11, CLI).event, code: HELD }),
        line(12, CLI).line,
      ],
      NOW - 5000,
    );

  it('does not post the event that holds a held key (the matcher), and posts the rest', async () => {
    cliFile();
    const { fetch, posted } = ingest(status(204));
    const load = vi.fn(() => matcherOf(HELD));
    const sink = queueSink({
      home,
      endpoint: ENDPOINT,
      fetch,
      now: () => Date.now(),
      matcher: load,
    });
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.batch.events.map((event) => event.id)).toEqual([idOf(10), idOf(12)]);
    expect(JSON.stringify(posted[0]?.batch)).not.toContain(HELD);
    expect(posted[0]?.headers['user-agent']).toBe('agentpay/1.4.0 (cli)');
    expect(load).toHaveBeenCalled();
    expect(spooled()).toEqual([]);
    await sink.close();
  });

  it('posts nothing of the spool while its matcher throws, and keeps the file', async () => {
    const name = cliFile();
    const { fetch } = ingest(status(204));
    const sink = queueSink({
      home,
      endpoint: ENDPOINT,
      fetch,
      now: () => Date.now(),
      matcher: () => {
        throw new Error('VAULT_INVALID');
      },
    });
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
    await vi.waitFor(() => expect(readState(home).failures).toBe(1));
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([name]);
    sink.closeSync();
  });
});
