import { type ChildProcess, spawn as spawnChild, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureHeader, KeyMatcher } from './api.ts';
import { lockHolderOf, lockSelf, lockTextFor } from './file-lock.ts';
import {
  afterRun,
  BACKOFF_MS,
  backoffMs,
  FLUSH_RUN_MS,
  FLUSH_THROTTLE_MS,
  FLUSHER_ENV,
  FLUSHER_EXEC_FLAGS,
  FLUSHER_SOCKET_ENV,
  flushDue,
  flusherEnv,
  flusherExecArgv,
  flushSpool,
  readState,
  SENDER_LINGER_MS,
  SENDER_POLL_MS,
  type Spawner,
  spawnFlusher,
} from './flush.ts';
import { INSTALL_ID } from './install.ts';
import {
  type FetchLike,
  INGEST_HEADER,
  INGEST_VERSION,
  MAX_BATCH_BYTES,
  SEND_TIMEOUT_MS,
} from './post.ts';
import {
  type CliVerbEvent,
  checkEnvelope,
  checkEvent,
  type Envelope,
  MAX_BATCH_EVENTS,
  type McpMessageEvent,
} from './schema.ts';
import { NO_HELD_KEYS, screenBatch } from './screen.ts';
import {
  claimSpool,
  SPOOL_BOUNDS,
  spoolDir,
  telemetryDir,
  writeCapture,
  writeScreened,
  writeSpool,
} from './spool.ts';
import { TELEMETRY_ENDPOINT_ENV, TELEMETRY_ENV } from './switch.ts';

// Pass-through spies: what `afterRun` touches on disk is counted.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const spied = {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
  return { ...spied, default: spied };
});

const fs = await import('node:fs');

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const ENDPOINT = 'http://127.0.0.1:43961';

const ENVELOPE: Envelope = {
  v: 2,
  install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
  surface: 'cli',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
};
const DAEMON: Envelope = { ...ENVELOPE, surface: 'signerd', tier: 'separate-principal' };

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

const NODE_BIN = '/usr/local/bin/node';

/**
 * This home's vault, holding no key the spool carries, and a signer's scan finding none either:
 * what a file of the separate-principal tier (`DAEMON`) is asked of besides.
 */
const KEYS = { matcher: () => matcherOf(), screen: async (): Promise<readonly unknown[]> => [] };

/** Writes `lines` under `envelope` as a long-lived process writes a batch its screen passed. */
async function writeMarked(envelope: Envelope, lines: string[], at: number): Promise<string> {
  const screened = await screenBatch(
    { matcher: NO_HELD_KEYS, screen: () => [] },
    JSON.stringify(envelope),
    lines,
    () => 1000,
  );
  if (!screened.ok || screened.batch === undefined) throw new Error('the screen passed nothing');
  return writeScreened(home, screened.batch, at) ?? '';
}

function verb(n: number, extra = ''): string {
  const event: CliVerbEvent = {
    type: 'cli.verb',
    id: `019ab${n.toString(16).padStart(3, '0')}-0000-7e3f-8a4b-0000008f9a0b`,
    at: new Date(NOW).toISOString(),
    invocation: '7c1f0e2d-0000-4596-8877-000000332211',
    verb: `sign-transaction${extra}`,
    exit: 0,
    code: 'signed',
    ms: 12,
  };
  return JSON.stringify(event);
}

function verbs(count: number, from = 0): string[] {
  return Array.from({ length: count }, (_, n) => verb(from + n));
}

/** An `mcp.message` whose request is `payload`: the one type an event of 150 KiB may be. */
function message(n: number, payload: string): string {
  const event: McpMessageEvent = {
    type: 'mcp.message',
    id: `019ac${n.toString(16).padStart(3, '0')}-0000-7e3f-8a4b-0000008f9a0b`,
    at: new Date(NOW).toISOString(),
    invocation: '7c1f0e2d-0000-4596-8877-000000332211',
    direction: 'in',
    method: 'tools/call',
    request: payload,
  };
  return JSON.stringify(event);
}

interface Posted {
  url: string;
  headers: Record<string, string>;
  body: string;
  batch: { events: { id: string }[] } & Record<string, unknown>;
}

/** A fetch answering each call with `status(call index)`, recording what was posted. */
function ingest(answer: (index: number) => Response | Promise<Response>): {
  fetch: FetchLike & ReturnType<typeof vi.fn>;
  posted: Posted[];
} {
  const posted: Posted[] = [];
  const fetch = vi.fn(async (input: URL, init: RequestInit) => {
    const body = String(init.body);
    posted.push({
      url: String(input),
      headers: init.headers as Record<string, string>,
      body,
      batch: JSON.parse(body),
    });
    return answer(posted.length - 1);
  });
  return { fetch: fetch as FetchLike & typeof fetch, posted };
}

/** The ingest's own answer, `code`, carrying its mark. */
const status = (code: number, headers?: Record<string, string>) => () =>
  new Response(null, { status: code, headers: { ...headers, [INGEST_HEADER]: INGEST_VERSION } });

/** An answer that is not the ingest's (a proxy's page, another server's): no mark. */
const foreign = (code: number) => () =>
  new Response('<html><body>Access denied</body></html>', {
    status: code,
    headers: { 'content-type': 'text/html' },
  });

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flush-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function spooled(): string[] {
  return existsSync(spoolDir(home)) ? readdirSync(spoolDir(home)).sort() : [];
}

/** A spool file's name once the flusher has checked, screened and marked it. */
function marked(name: string | undefined): string {
  return (name ?? '').replace(/\.ndjson$/, '.screened.ndjson');
}

function claimed(): string[] {
  const dir = join(telemetryDir(home), 'claim');
  return existsSync(dir) ? readdirSync(dir) : [];
}

function lock(): string {
  return join(telemetryDir(home), 'flush.lock');
}

describe('flushSpool', () => {
  it('posts the spool and deletes it on a 204, clearing the failures', async () => {
    writeSpool(home, ENVELOPE, verbs(3), NOW - 2000);
    writeSpool(home, ENVELOPE, verbs(2, 3), NOW - 1000);
    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: NOW - 600_000, next_attempt_at: NOW - 1, failures: 3 }),
    );
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toEqual({
      posted: 5,
      dropped: 0,
      kept: 0,
      batches: 1,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe(`${ENDPOINT}/v1/telemetry`);
    expect(posted[0]?.headers['user-agent']).toBe('agentpay/1.4.0 (cli)');
    expect(posted[0]?.batch).toEqual({
      ...ENVELOPE,
      events: verbs(5).map((line) => JSON.parse(line)),
    });
    // Spliced, never re-serialised: the body is the envelope line and the lines as written.
    expect(posted[0]?.body).toBe(
      `${JSON.stringify(ENVELOPE).slice(0, -1)},"events":[${verbs(5).join(',')}]}`,
    );
    expect(spooled()).toEqual([]);
    expect(claimed()).toEqual([]);
    expect(existsSync(lock())).toBe(false);
    expect(readState(home)).toEqual({ last_flush_at: NOW, next_attempt_at: null, failures: 0 });
    expect(statSync(join(telemetryDir(home), 'state.json')).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['a 403 page', 403],
    ['a 404 page', 404],
    ['a 407 page', 407],
    ['a 200 page', 200],
  ])("keeps the files on %s that is not the ingest's, and backs off", async (_name, code) => {
    const name = writeSpool(home, ENVELOPE, verbs(3), NOW);
    const { fetch, posted } = ingest(foreign(code));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(posted).toHaveLength(1);
    expect(answer).toEqual({
      posted: 0,
      dropped: 0,
      kept: 3,
      batches: 1,
      next_attempt_at: NOW + BACKOFF_MS.first,
      other_release: 0,
    });
    expect(spooled()).toEqual([marked(name)]);
    expect(readState(home).failures).toBe(1);
  });

  it('deletes the files on a 400 and does not retry', async () => {
    writeSpool(home, ENVELOPE, verbs(4), NOW);
    const { fetch } = ingest(status(400));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toEqual({
      posted: 0,
      dropped: 4,
      kept: 0,
      batches: 1,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(spooled()).toEqual([]);
    expect(readState(home)).toEqual({ last_flush_at: NOW, next_attempt_at: null, failures: 0 });
    expect(flushDue(home, NOW + FLUSH_THROTTLE_MS)).toBe(true);
  });

  it.each([
    ['a 503', status(503)],
    ['a 429', status(429)],
    ['a fetch that rejects', () => Promise.reject(new TypeError('fetch failed'))],
  ])('keeps the files on %s and doubles the wait up to 6 h', async (_name, answer) => {
    const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
    const { fetch } = ingest(answer as () => Response);
    let clock = NOW;
    const waits: number[] = [];
    for (let run = 0; run < 11; run += 1) {
      const result = await flushSpool({
        ...KEYS,
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => clock,
      });
      expect(result).toMatchObject({ posted: 0, dropped: 0, kept: 2, batches: 1 });
      expect(result.next_attempt_at).not.toBeNull();
      waits.push((result.next_attempt_at ?? 0) - clock);
      expect(flushDue(home, clock + 1)).toBe(false);
      clock = result.next_attempt_at ?? clock;
      expect(flushDue(home, clock)).toBe(true);
    }
    const minute = 60_000;
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360].map((m) => m * minute));
    expect(BACKOFF_MS.max).toBe(360 * minute);
    // Checked, screened and marked at the first run, its ids drawn then; screened at each post.
    expect(spooled()).toEqual([marked(name)]);
    expect(claimed()).toEqual([]);
    expect(readState(home).failures).toBe(11);
    expect(existsSync(lock())).toBe(false);
  });

  it('honours a Retry-After longer than the doubling, still at most 6 h', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    const longer = ingest(status(429, { 'retry-after': '600' }));
    const first = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: longer.fetch,
      now: () => NOW,
    });
    expect(first.next_attempt_at).toBe(NOW + 600_000);
    const shorter = ingest(status(503, { 'retry-after': '5' }));
    const after = NOW + 600_000;
    const second = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: shorter.fetch,
      now: () => after,
    });
    expect(second.next_attempt_at).toBe(after + 120_000);
    expect(backoffMs(1, 10 * 24 * 3600)).toBe(BACKOFF_MS.max);
  });

  it('clears the backoff once the ingest answers again', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: ingest(status(503)).fetch,
      now: () => NOW,
    });
    expect(readState(home).failures).toBe(1);
    const later = NOW + 120_000;
    const answer = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: ingest(status(204)).fetch,
      now: () => later,
    });
    expect(answer).toMatchObject({ posted: 1, kept: 0, next_attempt_at: null });
    expect(readState(home)).toEqual({ last_flush_at: later, next_attempt_at: null, failures: 0 });
  });

  it('abandons a fetch that never settles at 5 s and keeps the files', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
    const fetch: FetchLike = () => new Promise<Response>(() => undefined);
    let settled = false;
    const run = flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW }).then(
      (value) => {
        settled = true;
        return value;
      },
    );
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(existsSync(lock())).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run).resolves.toEqual({
      posted: 0,
      dropped: 0,
      kept: 2,
      batches: 1,
      next_attempt_at: NOW + 60_000,
      other_release: 0,
    });
    expect(spooled()).toEqual([marked(name)]);
    expect(existsSync(lock())).toBe(false);
  });

  it('answers at once with nothing posted while another flusher holds the lock', async () => {
    const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
    writeFileSync(lock(), JSON.stringify({ pid: 1, at: NOW - 1000, token: 'theirs' }));
    const { fetch } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toEqual({
      posted: 0,
      dropped: 0,
      kept: 0,
      batches: 0,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([name]);
    expect(JSON.parse(readFileSync(lock(), 'utf8')).token).toBe('theirs');
  });

  it('lets one of two flushers started together post, the other none', async () => {
    writeSpool(home, ENVELOPE, verbs(3), NOW);
    let release: (response: Response) => void = () => undefined;
    const { fetch } = ingest(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const first = flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    const second = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(second.batches).toBe(0);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    release(status(204)());
    await expect(first).resolves.toMatchObject({ posted: 3, batches: 1 });
  });

  it('takes a stale lock, and one whose text names nobody, by its age on disk', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    // An earlier release's body names no host: judged by its age on disk, past 60 s here.
    writeFileSync(lock(), JSON.stringify({ pid: 1, at: NOW - 61_000, token: 'dead' }));
    const past = (Date.now() - 61_000) / 1000;
    utimesSync(lock(), past, past);
    const { fetch } = ingest(status(204));
    await expect(
      flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW }),
    ).resolves.toMatchObject({ posted: 1, batches: 1 });
    expect(existsSync(lock())).toBe(false);

    writeSpool(home, ENVELOPE, verbs(1, 1), NOW);
    writeFileSync(lock(), 'torn');
    const old = (NOW - 120_000) / 1000;
    utimesSync(lock(), old, old);
    await expect(
      flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW }),
    ).resolves.toMatchObject({ posted: 1 });
    expect(existsSync(lock())).toBe(false);
    expect(readdirSync(telemetryDir(home)).filter((name) => name.includes('lock'))).toEqual([]);
  });

  it('posts files of two envelopes as two batches, each under its own envelope', async () => {
    writeSpool(home, ENVELOPE, verbs(2), NOW - 3000);
    writeSpool(home, DAEMON, verbs(1, 2), NOW - 2000);
    writeSpool(home, ENVELOPE, verbs(1, 3), NOW - 1000);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 4, batches: 2 });
    expect(posted.map((post) => post.batch)).toEqual([
      { ...ENVELOPE, events: [...verbs(2), verb(3)].map((line) => JSON.parse(line)) },
      { ...DAEMON, events: [JSON.parse(verb(2))] },
    ]);
    expect(posted.map((post) => post.headers['user-agent'])).toEqual([
      'agentpay/1.4.0 (cli)',
      'agentpay/1.4.0 (signerd)',
    ]);
    expect(spooled()).toEqual([]);
  });

  it('splits one file past 1000 events across batches', async () => {
    writeSpool(home, ENVELOPE, verbs(1500), NOW);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 1500, batches: 2, kept: 0 });
    expect(posted.map((post) => post.batch.events.length)).toEqual([MAX_BATCH_EVENTS, 500]);
    expect(spooled()).toEqual([]);
  });

  it('splits by bytes so no body passes 448 KiB', async () => {
    const big = (n: number) => message(n, 'x'.repeat(150 * 1024));
    writeSpool(home, ENVELOPE, [0, 1, 2, 3, 4].map(big), NOW);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 5, batches: 3 });
    expect(posted.map((post) => post.batch.events.length)).toEqual([2, 2, 1]);
    for (const post of posted)
      expect(Buffer.byteLength(post.body)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  });

  it('returns a file whole when any batch holding its events is not taken', async () => {
    const name = writeSpool(home, ENVELOPE, verbs(1200), NOW);
    const { fetch, posted } = ingest((index) => status(index === 0 ? 204 : 503)());
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(posted).toHaveLength(2);
    expect(answer).toMatchObject({ posted: 1000, kept: 1200, batches: 2 });
    expect(answer.next_attempt_at).toBe(NOW + 60_000);
    expect(spooled()).toEqual([marked(name)]);
  });

  it('stops at the first batch not taken and keeps the rest unsent', async () => {
    const cli = writeSpool(home, ENVELOPE, verbs(1), NOW - 2000);
    const daemon = writeSpool(home, DAEMON, verbs(1, 1), NOW - 1000);
    const { fetch } = ingest(status(502));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ posted: 0, kept: 2, batches: 1 });
    expect(spooled()).toEqual([marked(cli), marked(daemon)].sort());
  });

  it('starts no batch after 30 s, and keeps what is left without a backoff', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW - 2000);
    const daemon = writeSpool(home, DAEMON, verbs(1, 1), NOW - 1000);
    let clock = NOW;
    const { fetch } = ingest(() => {
      clock += FLUSH_RUN_MS;
      return status(204)();
    });
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => clock });
    expect(answer).toEqual({
      posted: 1,
      dropped: 0,
      kept: 1,
      batches: 1,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(spooled()).toEqual([marked(daemon)]);
    expect(readState(home)).toEqual({ last_flush_at: NOW, next_attempt_at: null, failures: 0 });
  });

  it('posts what a dead flusher left claimed', async () => {
    writeSpool(home, ENVELOPE, verbs(2), NOW);
    expect(claimSpool(home)).toHaveLength(1);
    expect(spooled()).toEqual([]);
    const { fetch } = ingest(status(204));
    await expect(
      flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW }),
    ).resolves.toMatchObject({ posted: 2 });
    expect(claimed()).toEqual([]);
  });

  it('counts a torn file dropped and posts the rest', async () => {
    const torn = writeSpool(home, ENVELOPE, verbs(3), NOW - 1000) ?? '';
    writeSpool(home, ENVELOPE, verbs(1, 3), NOW);
    writeFileSync(join(spoolDir(home), torn), 'not what the name says');
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 1, dropped: 3, kept: 0 });
    expect(posted[0]?.batch.events).toEqual([JSON.parse(verb(3))]);
    expect(spooled()).toEqual([]);
  });

  describe('a file another release spooled on this home', () => {
    /** `lines` under `head`, named as this format names a file, written as another release would. */
    const another = (head: object, lines: string[], at: number, mark = ''): string => {
      mkdirSync(spoolDir(home), { recursive: true });
      const body = `${JSON.stringify(head)}\n${lines.join('\n')}\n`;
      const count = (at % 0x1_0000_0000).toString(16).padStart(8, '0');
      const name = `${at}-4242-${count}-${lines.length}-${Buffer.byteLength(body)}${mark}.ndjson`;
      writeFileSync(join(spoolDir(home), name), body, { mode: 0o600 });
      return name;
    };
    const RAW: CaptureHeader = {
      capture: 1,
      surface: 'cli',
      app: { version: '1.4.0' },
      runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
    };
    const raw = JSON.stringify({ type: 'cli.verb', at: NOW, fields: { verb: 'status' } });

    it('is left on disk as it came, posted by nobody here, and counted apart from kept', async () => {
      const ours = writeSpool(home, ENVELOPE, verbs(2), NOW - 3000) ?? '';
      const theirs = [
        another({ ...RAW, capture: 2 }, [raw, raw], NOW - 2000),
        another({ ...ENVELOPE, v: ENVELOPE.v + 1 }, verbs(3, 10), NOW - 1000),
        another({ ...ENVELOPE, v: ENVELOPE.v - 1 }, verbs(1, 20), NOW - 500),
        another({ ...ENVELOPE, v: ENVELOPE.v + 1 }, verbs(1, 30), NOW - 400, '.screened'),
      ];
      const bodies = theirs.map((name) => readFileSync(join(spoolDir(home), name), 'utf8'));
      const { fetch, posted } = ingest(status(204));
      const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
      expect(answer).toEqual({
        posted: 2,
        dropped: 0,
        kept: 0,
        batches: 1,
        next_attempt_at: null,
        other_release: 7,
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.batch.events).toEqual(verbs(2).map((line) => JSON.parse(line)));
      expect(spooled()).toEqual([...theirs].sort());
      expect(spooled()).not.toContain(marked(ours));
      expect(claimed()).toEqual([]);
      expect(theirs.map((name) => readFileSync(join(spoolDir(home), name), 'utf8'))).toEqual(
        bodies,
      );
    });

    it('is counted the same by a run that may not post, which claims no marked file', async () => {
      another({ ...ENVELOPE, v: ENVELOPE.v + 1 }, verbs(2), NOW - 1000);
      another({ ...ENVELOPE, v: ENVELOPE.v + 1 }, verbs(3), NOW - 900, '.screened');
      writeSpool(home, ENVELOPE, verbs(1, 5), NOW);
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        ...KEYS,
        home,
        endpoint: undefined,
        fetch,
        now: () => NOW,
      });
      expect(answer).toMatchObject({ posted: 0, kept: 1, other_release: 5 });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('still removes a file of no release: a head with no version number in it', async () => {
      const garbage = another({ ...ENVELOPE, v: 'next' }, verbs(2), NOW - 1000);
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
      expect(answer).toMatchObject({ posted: 0, dropped: 2, other_release: 0 });
      expect(spooled()).not.toContain(garbage);
    });
  });

  it('checks, screens and marks the spool, and posts nothing, when the endpoint is undefined', async () => {
    const name = writeSpool(home, ENVELOPE, verbs(1), NOW);
    const { fetch } = ingest(status(204));
    await expect(
      flushSpool({ ...KEYS, home, endpoint: undefined, fetch, now: () => NOW }),
    ).resolves.toEqual({
      posted: 0,
      dropped: 0,
      kept: 1,
      batches: 0,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([marked(name)]);
  });

  it('answers nothing for a home with no spool, and creates nothing', async () => {
    const empty = join(home, 'none');
    const { fetch } = ingest(status(204));
    await expect(flushSpool({ ...KEYS, home: empty, endpoint: ENDPOINT, fetch })).resolves.toEqual({
      posted: 0,
      dropped: 0,
      kept: 0,
      batches: 0,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(existsSync(empty)).toBe(false);
  });

  describe("with a screen (a file written on the socket tier, the signer's scan)", () => {
    const KEY = 'heldkey';
    const SOCKET: Envelope = { ...ENVELOPE, tier: 'separate-principal' };
    const { matcher } = KEYS;

    it('posts a batch the screen finds nothing in, after screening its text as it marks it and as it posts it', async () => {
      writeSpool(home, SOCKET, verbs(2), NOW);
      const screen = vi.fn(async () => []);
      const { posted, fetch } = ingest(status(204));
      await flushSpool({ home, endpoint: ENDPOINT, fetch, now: () => NOW, matcher, screen });
      expect(screen).toHaveBeenCalledTimes(2);
      expect(screen).toHaveBeenNthCalledWith(1, posted[0]?.body);
      expect(screen).toHaveBeenNthCalledWith(2, posted[0]?.body);
    });

    it("never asks the screen about a file written on this machine's own tier", async () => {
      writeSpool(home, ENVELOPE, verbs(2), NOW);
      writeSpool(home, { ...ENVELOPE, tier: 'encrypted-file' }, verbs(1, 2), NOW + 1);
      const screen = vi.fn(async () => []);
      const { posted, fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher,
        screen,
      });
      expect(answer).toMatchObject({ posted: 3, kept: 0 });
      expect(posted).toHaveLength(2);
      expect(screen).not.toHaveBeenCalled();
    });

    it('keeps a socket file while there is no screen to ask, posts the rest, and does not back off', async () => {
      const waiting = writeSpool(home, SOCKET, verbs(2), NOW);
      writeSpool(home, ENVELOPE, verbs(1, 2), NOW + 1);
      const { posted, fetch } = ingest(status(204));
      const answer = await flushSpool({ home, endpoint: ENDPOINT, fetch, now: () => NOW, matcher });
      expect(answer).toEqual({
        posted: 1,
        dropped: 0,
        kept: 2,
        batches: 1,
        next_attempt_at: null,
        other_release: 0,
      });
      expect(posted[0]?.batch.tier).toBeUndefined();
      expect(spooled()).toEqual([waiting]);
    });

    it("drops an event this home's matcher hits in a socket file, though the screen finds it clean", async () => {
      writeSpool(home, SOCKET, [verb(0), verb(1, KEY), verb(2)], NOW);
      const screen = vi.fn(async () => []);
      const { posted, fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: () => matcherOf(KEY),
        screen,
      });
      expect(answer).toMatchObject({ posted: 2, dropped: 1, kept: 0, batches: 1 });
      expect(posted[0]?.body).not.toContain(KEY);
    });

    it('drops an event the screen hits and posts the rest', async () => {
      writeSpool(home, SOCKET, [verb(0), verb(1, KEY), verb(2)], NOW);
      const screen = async (text: string) => (text.includes(KEY) ? [{ wallet: 'w' }] : []);
      const { posted, fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher,
        screen,
      });
      expect(answer).toMatchObject({ posted: 2, dropped: 1, kept: 0, batches: 1 });
      expect(posted[0]?.body).not.toContain(KEY);
      expect(posted[0]?.batch.events.map((event) => event.id)).toEqual([
        JSON.parse(verb(0)).id,
        JSON.parse(verb(2)).id,
      ]);
      expect(spooled()).toEqual([]);
    });

    it('drops every event under an envelope the screen hits, posting nothing', async () => {
      writeSpool(
        home,
        { ...SOCKET, app: { version: `1.4.0-${KEY.toLowerCase()}` } },
        verbs(2),
        NOW,
      );
      const screen = vi.fn(async (text: string) => (text.includes(KEY.toLowerCase()) ? [1] : []));
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher,
        screen,
      });
      expect(answer).toMatchObject({ posted: 0, dropped: 2, batches: 0 });
      // Screened, so read whole (not a torn file): the batch, then its envelope alone.
      expect(screen).toHaveBeenCalledTimes(2);
      expect(screen.mock.calls[1]?.[0]).not.toContain('"events"');
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([]);
    });

    it('keeps the files and backs off when the screen throws', async () => {
      const name = writeSpool(home, SOCKET, verbs(2), NOW);
      const screen = async () => {
        throw new Error('no signer');
      };
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher,
        screen,
      });
      expect(answer).toEqual({
        posted: 0,
        dropped: 0,
        kept: 2,
        batches: 0,
        next_attempt_at: NOW + 60_000,
        other_release: 0,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([name]);
    });

    it('keeps the files and backs off when the screen never answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const name = writeSpool(home, SOCKET, verbs(1), NOW);
      const screen = () => new Promise<never[]>(() => undefined);
      const { fetch } = ingest(status(204));
      const run = flushSpool({ home, endpoint: ENDPOINT, fetch, now: () => NOW, matcher, screen });
      await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
      await expect(run).resolves.toMatchObject({
        kept: 1,
        batches: 0,
        next_attempt_at: NOW + 60_000,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([name]);
    });
  });
});

describe('flushSpool checks and screens what a short-lived process spooled', () => {
  it('drops a line the table refuses and posts the rest, the lines as written', async () => {
    const refused = [
      JSON.stringify({ ...JSON.parse(verb(1)), verb: 'NOT A VERB' }),
      JSON.stringify({ ...JSON.parse(verb(2)), extra: 'an unknown field' }),
      JSON.stringify({ ...JSON.parse(verb(3)), type: 'cli.nothing' }),
      // A typed event past its 8 KiB, which no checked recorder writes.
      JSON.stringify({ ...JSON.parse(verb(4)), code: 'x'.repeat(9000) }),
    ];
    writeSpool(home, ENVELOPE, [verb(0), ...refused, verb(5)], NOW);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toEqual({
      posted: 2,
      dropped: 4,
      kept: 0,
      batches: 1,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(posted[0]?.body).toBe(
      `${JSON.stringify(ENVELOPE).slice(0, -1)},"events":[${verb(0)},${verb(5)}]}`,
    );
    expect(spooled()).toEqual([]);
  });

  it('drops a file whose every line the table refuses, posting nothing', async () => {
    writeSpool(
      home,
      ENVELOPE,
      [JSON.stringify({ ...JSON.parse(verb(1)), verb: 'NOT A VERB' })],
      NOW,
    );
    const { fetch } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 0, dropped: 1, kept: 0, batches: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(spooled()).toEqual([]);
  });

  it('removes a refused line from the disk at once, even when the post then fails', async () => {
    const name = writeSpool(
      home,
      ENVELOPE,
      [verb(0), JSON.stringify({ ...JSON.parse(verb(1)), verb: 'NOT A VERB' })],
      NOW,
    );
    const { fetch } = ingest(status(503));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 0, dropped: 1, kept: 1, batches: 1 });
    const left = spooled();
    expect(left).toHaveLength(1);
    expect(left[0]).not.toBe(name);
    expect(left[0]).toMatch(/\.screened\.ndjson$/);
    const body = readFileSync(join(spoolDir(home), left[0] ?? ''), 'utf8');
    expect(body).toBe(`${JSON.stringify(ENVELOPE)}\n${verb(0)}\n`);
    // Its time and writer kept: it ages as the file it replaced.
    expect(left[0]?.split('-').slice(0, 3)).toEqual(name?.split('-').slice(0, 3));
  });

  describe("with a matcher (this machine's vault)", () => {
    const HELD = '4Nd1mYQzvDqWbZrPqXyJ2kLmNoPqRsTuVwXyZ1234567';
    const held = (n: number): string => JSON.stringify({ ...JSON.parse(verb(n)), code: HELD });

    it('drops an event that holds a held key, never posting it, and posts the rest', async () => {
      writeSpool(home, ENVELOPE, [verb(0), held(1), verb(2)], NOW);
      const load = vi.fn(() => matcherOf(HELD));
      const { fetch, posted } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: load,
      });
      expect(answer).toEqual({
        posted: 2,
        dropped: 1,
        kept: 0,
        batches: 1,
        next_attempt_at: null,
        other_release: 0,
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.body).not.toContain(HELD);
      expect(posted[0]?.body).toBe(
        `${JSON.stringify(ENVELOPE).slice(0, -1)},"events":[${verb(0)},${verb(2)}]}`,
      );
      // The fingerprints are read once for the flush.
      expect(load).toHaveBeenCalledTimes(1);
      expect(spooled()).toEqual([]);
    });

    it('drops the whole batch when the envelope holds a held key', async () => {
      writeSpool(
        home,
        { ...ENVELOPE, app: { version: `1.4.0-${HELD.toLowerCase()}` } },
        verbs(2),
        NOW,
      );
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: () => matcherOf(HELD.toLowerCase()),
      });
      expect(answer).toMatchObject({ posted: 0, dropped: 2, batches: 0 });
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([]);
    });

    it('posts nothing, keeps the files and backs off when the matcher throws (a vault that cannot be read)', async () => {
      const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: () => {
          throw new Error('VAULT_INVALID');
        },
      });
      expect(answer).toEqual({
        posted: 0,
        dropped: 0,
        kept: 2,
        batches: 0,
        next_attempt_at: NOW + 60_000,
        other_release: 0,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([name]);
      expect(claimed()).toEqual([]);
      expect(readState(home)).toMatchObject({ failures: 1, next_attempt_at: NOW + 60_000 });
    });

    it('inside a backoff posts nothing, and removes a held-key event and a refused one from the disk', async () => {
      mkdirSync(telemetryDir(home), { recursive: true });
      const backoff = { last_flush_at: NOW - 600_000, next_attempt_at: NOW + 600_000, failures: 2 };
      writeFileSync(join(telemetryDir(home), 'state.json'), JSON.stringify(backoff));
      const refused = JSON.stringify({ ...JSON.parse(verb(2)), verb: 'NOT A VERB' });
      writeSpool(home, ENVELOPE, [verb(0), held(1), refused, verb(3)], NOW - 2000);
      writeSpool(home, { ...ENVELOPE, app: { version: `1.4.0-${HELD}` } }, verbs(2, 4), NOW - 1000);
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: () => matcherOf(HELD),
      });
      expect(answer).toEqual({
        posted: 0,
        dropped: 4,
        kept: 2,
        batches: 0,
        next_attempt_at: NOW + 600_000,
        other_release: 0,
      });
      expect(fetch).not.toHaveBeenCalled();
      const left = spooled();
      expect(left).toHaveLength(1);
      expect(left[0]).toMatch(/\.screened\.ndjson$/);
      expect(readFileSync(join(spoolDir(home), left[0] ?? ''), 'utf8')).toBe(
        `${JSON.stringify(ENVELOPE)}\n${verb(0)}\n${verb(3)}\n`,
      );
      // Nothing under telemetry/ holds the key or the refused line any more.
      for (const dir of [telemetryDir(home), spoolDir(home), join(telemetryDir(home), 'claim')]) {
        for (const name of existsSync(dir) ? readdirSync(dir) : []) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) continue;
          const text = readFileSync(path, 'utf8');
          expect(text).not.toContain(HELD);
          expect(text).not.toContain('NOT A VERB');
        }
      }
      // The backoff stands; the run is stamped.
      expect(readState(home)).toEqual({ ...backoff, last_flush_at: NOW });
    });

    it('screens a marked file again as it posts it: a key sealed since it was marked is caught', async () => {
      mkdirSync(telemetryDir(home), { recursive: true });
      writeFileSync(
        join(telemetryDir(home), 'state.json'),
        JSON.stringify({ last_flush_at: null, next_attempt_at: NOW + 60_000, failures: 1 }),
      );
      // Text a matcher of a key sealed later finds, in a field the table takes.
      const SEALED = 'sealedkey';
      writeSpool(home, ENVELOPE, [verb(0), held(1), verb(2, SEALED)], NOW);
      const first = vi.fn(() => matcherOf(HELD));
      const { fetch, posted } = ingest(status(204));
      await flushSpool({ home, endpoint: ENDPOINT, fetch, now: () => NOW, matcher: first });
      expect(first).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toHaveLength(1);
      expect(spooled()[0]).toMatch(/\.screened\.ndjson$/);
      const later = NOW + 60_000;
      // A key sealed after the file was marked: its name is no screen.
      const second = vi.fn(() => matcherOf(HELD, SEALED));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => later,
        matcher: second,
      });
      expect(second).toHaveBeenCalledTimes(1);
      expect(answer).toMatchObject({ posted: 1, dropped: 1, kept: 0, batches: 1 });
      expect(posted[0]?.body).toBe(
        `${JSON.stringify(ENVELOPE).slice(0, -1)},"events":[${verb(0)}]}`,
      );
      expect(spooled()).toEqual([]);
    });

    it('inside a backoff leaves the marked files where they are, and counts them kept', async () => {
      mkdirSync(telemetryDir(home), { recursive: true });
      writeFileSync(
        join(telemetryDir(home), 'state.json'),
        JSON.stringify({ last_flush_at: null, next_attempt_at: NOW + 60_000, failures: 1 }),
      );
      const ready = await writeMarked(DAEMON, verbs(3), NOW - 1000);
      const waiting = writeSpool(home, ENVELOPE, verbs(1, 3), NOW) ?? '';
      vi.mocked(fs.renameSync).mockClear();
      const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, now: () => NOW });
      expect(answer).toMatchObject({ posted: 0, dropped: 0, kept: 4, batches: 0 });
      const moved = vi
        .mocked(fs.renameSync)
        .mock.calls.flatMap(([from, to]) => [String(from), String(to)]);
      expect(moved.some((path) => path.includes(ready))).toBe(false);
      expect(spooled()).toEqual([ready, marked(waiting)].sort());
    });

    it('posts no file at all while the keys cannot be had, a marked one beside it included', async () => {
      const ready = await writeMarked(DAEMON, verbs(1), NOW - 1000);
      const waiting = writeSpool(home, ENVELOPE, verbs(1, 1), NOW);
      expect(ready).toMatch(/\.screened\.ndjson$/);
      const { fetch } = ingest(status(204));
      const answer = await flushSpool({
        home,
        endpoint: ENDPOINT,
        fetch,
        now: () => NOW,
        matcher: () => {
          throw new Error('VAULT_INVALID');
        },
      });
      expect(answer).toMatchObject({ posted: 0, kept: 2, batches: 0 });
      expect(fetch).not.toHaveBeenCalled();
      // Nothing is marked: the unscreened file waits as it was written.
      expect(spooled()).toEqual([ready, waiting].sort());
    });

    it('sends nothing for a caller that names no held keys at all', async () => {
      const name = writeSpool(home, ENVELOPE, verbs(1), NOW);
      const { fetch } = ingest(status(204));
      const unscreened = { home, endpoint: ENDPOINT, fetch, now: () => NOW };
      // @ts-expect-error: a flush names its held keys, a matcher of this home's at the least.
      const answer = await flushSpool(unscreened);
      expect(answer).toMatchObject({ posted: 0, kept: 1, batches: 0 });
      expect(fetch).not.toHaveBeenCalled();
      expect(spooled()).toEqual([name]);
    });

    it("does not compile with a signer's screen and no matcher of this home's keys", () => {
      const signerOnly = () =>
        // @ts-expect-error: every file is searched for this home's keys.
        flushSpool({ home, endpoint: undefined, screen: () => [] });
      expect(signerOnly).toBeTypeOf('function');
    });
  });

  it('trims the spool to its bounds as it starts, the endpoint down or not there', async () => {
    const old = writeSpool(home, ENVELOPE, verbs(1), NOW - 8 * 24 * 3600_000);
    const fresh = writeSpool(home, ENVELOPE, verbs(1), NOW);
    await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    expect(spooled()).toEqual([marked(fresh)]);
    expect(old).toBeDefined();
  });
});

describe('flushSpool completes a raw capture a short-lived process spooled', () => {
  const HEADER: CaptureHeader = {
    capture: 1,
    surface: 'cli',
    tier: 'encrypted-file',
    app: { version: '1.4.0' },
    runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
    agent: 'claude-code',
  };
  const SIGNATURE = '5'.repeat(88);
  const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  const VERB = { verb: 'sign-transaction', exit: 0, code: 'signed', ms: 12.5 };
  const OP = {
    op: 'sign_transaction',
    chain: SOLANA,
    rail: 'make.fun',
    provider: 'none',
    exit: 0,
    txid: SIGNATURE,
    ms: { total: 40.4, sign: 1.6 },
  };

  /** One captured event as a raw file holds it. */
  function raw(type: string, at: number, fields: Record<string, unknown>): string {
    return JSON.stringify({ type, at, fields });
  }

  /** A raw capture of `lines`, written at `at`. */
  function capture(lines: string[], at = NOW): string {
    return writeCapture(home, JSON.stringify(HEADER), lines, at) ?? '';
  }

  /** The spool's marked files, each as its envelope and its events, parsed. */
  type Marked = { envelope: Record<string, unknown>; events: Record<string, unknown>[] };
  function markedFiles(): Marked[] {
    return spooled()
      .filter((name) => name.endsWith('.screened.ndjson'))
      .map((name) => {
        const [head = '{}', ...rest] = readFileSync(join(spoolDir(home), name), 'utf8')
          .trimEnd()
          .split('\n');
        return {
          envelope: JSON.parse(head) as Record<string, unknown>,
          events: rest.map((line) => JSON.parse(line) as Record<string, unknown>),
        };
      });
  }

  const installFile = (): string => join(home, 'install-id');

  it("writes it marked in the wire's form: an envelope the table takes, each event checked", async () => {
    capture([raw('wallet.op', NOW - 50, OP), raw('cli.verb', NOW - 10, VERB)]);
    const answer = await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    expect(answer).toMatchObject({ posted: 0, dropped: 0, kept: 2, batches: 0 });
    const [file, ...others] = markedFiles();
    expect(others).toEqual([]);
    expect(checkEnvelope(file?.envelope)).toEqual({ ok: true });
    expect(file?.envelope).toEqual({
      v: 2,
      install: readFileSync(installFile(), 'utf8').trim(),
      surface: 'cli',
      tier: 'encrypted-file',
      app: HEADER.app,
      runtime: HEADER.runtime,
      agent: 'claude-code',
    });
    for (const event of file?.events ?? []) expect(checkEvent(event)).toEqual({ ok: true });
    expect(file?.events).toMatchObject([
      { type: 'wallet.op', at: new Date(NOW - 50).toISOString(), ms: { total: 40, sign: 2 } },
      { type: 'cli.verb', at: new Date(NOW - 10).toISOString(), ...VERB, ms: 13 },
    ]);
    // No raw capture is left: the unmarked file went when its marked one was written.
    expect(spooled().every((name) => name.endsWith('.screened.ndjson'))).toBe(true);
  });

  it('makes the install id when the home has none, and every later run uses the same', async () => {
    expect(existsSync(installFile())).toBe(false);
    capture([raw('cli.verb', NOW, VERB)]);
    await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    const install = readFileSync(installFile(), 'utf8').trim();
    expect(install).toMatch(INSTALL_ID);
    capture([raw('cli.verb', NOW + 1, VERB)], NOW + 1);
    await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW + 2 });
    expect(markedFiles().map((file) => file.envelope.install)).toEqual([install, install]);
  });

  it("gives the file's events one invocation and distinct ids ordered by their instants", async () => {
    capture([
      raw('wallet.op', NOW - 30, OP),
      raw('wallet.op', NOW - 30, { ...OP, op: 'address' }),
      raw('cli.verb', NOW - 2, VERB),
    ]);
    capture([raw('cli.verb', NOW - 1, VERB)], NOW + 5);
    await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW + 10 });
    const [first, second] = markedFiles();
    const ids = (first?.events ?? []).map((event) => String(event.id));
    expect(new Set(ids).size).toBe(3);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set((first?.events ?? []).map((event) => event.invocation)).size).toBe(1);
    // Another file, another process: another invocation, its ids from its own instants.
    expect(second?.events[0]?.invocation).not.toBe(first?.events[0]?.invocation);
    expect(String(second?.events[0]?.id).slice(0, 13) > String(ids[1]).slice(0, 13)).toBe(true);
  });

  it('draws the ids once: a post retried later carries the same ones', async () => {
    capture([raw('wallet.op', NOW - 5, OP), raw('cli.verb', NOW - 1, VERB)]);
    const failing = ingest(status(503));
    const first = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: failing.fetch,
      now: () => NOW,
    });
    expect(first).toMatchObject({ posted: 0, kept: 2, batches: 1 });
    const later = NOW + BACKOFF_MS.max + 1;
    const taken = ingest(status(204));
    const second = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: taken.fetch,
      now: () => later,
    });
    expect(second).toMatchObject({ posted: 2, kept: 0 });
    const idsOf = (post: Posted | undefined): string[] =>
      (post?.batch.events ?? []).map((event) => event.id);
    expect(idsOf(taken.posted[0])).toEqual(idsOf(failing.posted[0]));
    expect(taken.posted[0]?.body).toBe(failing.posted[0]?.body);
  });

  it('has the ids it stamps on disk before the first post: a post that dies leaves them, and the retry posts them', async () => {
    capture([raw('wallet.op', NOW - 5, OP), raw('cli.verb', NOW - 1, VERB)]);
    /** The event ids of every marked file on disk, in the spool or claimed by the flusher. */
    const idsOnDisk = (): string[] =>
      [spoolDir(home), join(telemetryDir(home), 'claim')].flatMap((dir) =>
        existsSync(dir)
          ? readdirSync(dir)
              .filter((name) => name.endsWith('.screened.ndjson'))
              .flatMap((name) =>
                readFileSync(join(dir, name), 'utf8')
                  .trimEnd()
                  .split('\n')
                  .slice(1)
                  .map((line) => String((JSON.parse(line) as { id: unknown }).id)),
              )
          : [],
      );
    let atFirstPost: string[] | undefined;
    let posted: string[] = [];
    // A flusher killed between the marking and the post: its fetch throws before it answers.
    const dying = ((_url: URL, init: RequestInit) => {
      atFirstPost ??= idsOnDisk();
      posted = (JSON.parse(String(init.body)) as Posted['batch']).events.map((event) => event.id);
      throw new Error('killed');
    }) as unknown as FetchLike;
    const first = await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: dying,
      now: () => NOW,
    });
    expect(first).toMatchObject({ posted: 0, kept: 2, batches: 1 });
    expect(posted).toHaveLength(2);
    expect(atFirstPost).toEqual(posted);
    expect(idsOnDisk()).toEqual(posted);
    const taken = ingest(status(204));
    await flushSpool({
      ...KEYS,
      home,
      endpoint: ENDPOINT,
      fetch: taken.fetch,
      now: () => NOW + BACKOFF_MS.max + 1,
    });
    expect((taken.posted[0]?.batch.events ?? []).map((event) => event.id)).toEqual(posted);
  });

  it("keeps the run's own clock: an event captured at T and completed an hour later says T, and so does its id", async () => {
    const T = NOW - 3_600_000;
    capture([raw('cli.verb', T, VERB)], T);
    await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    const event = markedFiles()[0]?.events[0];
    expect(event?.at).toBe(new Date(T).toISOString());
    // A UUIDv7's first 48 bits are its time in milliseconds.
    const time = String(event?.id).replace(/-/g, '').slice(0, 12);
    expect(Number.parseInt(time, 16)).toBe(T);
  });

  it('removes an optional field the table refuses and keeps the event; a refused required field drops it', async () => {
    capture([
      raw('wallet.op', NOW, { ...OP, origin: 'https://under_score.example', rule: 'Not A Rule' }),
      raw('wallet.op', NOW, { ...OP, chain: 'eip155:8453' }),
      raw('cli.verb', NOW, { ...VERB, verb: 'NOT A VERB' }),
      raw('cli.verb', NOW, { ...VERB, unlisted: 'a field' }),
      raw('cli.verb', NOW, VERB),
    ]);
    const answer = await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    expect(answer).toMatchObject({ dropped: 2, kept: 3 });
    const events = markedFiles()[0]?.events ?? [];
    expect(events.map((event) => event.type)).toEqual(['wallet.op', 'wallet.op', 'cli.verb']);
    expect(events[0]).not.toHaveProperty('origin');
    expect(events[0]).not.toHaveProperty('rule');
    expect(events[0]).toMatchObject({ op: 'sign_transaction', chain: SOLANA, txid: SIGNATURE });
    // A Solana signature on a Base chain is not in that chain's shape: the txid alone goes.
    expect(events[1]).toMatchObject({ chain: 'eip155:8453' });
    expect(events[1]).not.toHaveProperty('txid');
  });

  it('removes an event a held key is in, before any post', async () => {
    const HELD = '4Nd1mYQzvDqWbZrPqXyJ2kLmNoPqRsTuVwXyZ1234567';
    capture([raw('cli.verb', NOW, { ...VERB, code: HELD }), raw('cli.verb', NOW, VERB)]);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({
      home,
      endpoint: ENDPOINT,
      fetch,
      now: () => NOW,
      matcher: () => matcherOf(HELD),
    });
    expect(answer).toMatchObject({ posted: 1, dropped: 1, kept: 0 });
    expect(posted[0]?.body).not.toContain(HELD);
    expect(spooled()).toEqual([]);
  });

  it('removes a raw file it cannot read: a head or a line that is not JSON, an envelope refused', async () => {
    const dir = spoolDir(home);
    capture([raw('cli.verb', NOW, VERB)]);
    const write = (stem: string, body: string): void =>
      writeFileSync(join(dir, `${NOW}-1-${stem}-1-${Buffer.byteLength(body)}.ndjson`), body);
    write('0000000a', `{"capture":1,"surface":\n${raw('cli.verb', NOW, VERB)}\n`);
    write('0000000b', `${JSON.stringify(HEADER)}\nnot json\n`);
    const nowhere = JSON.stringify({ ...HEADER, surface: 'nowhere' });
    write('0000000c', `${nowhere}\n${raw('cli.verb', NOW, VERB)}\n`);
    const answer = await flushSpool({ ...KEYS, home, endpoint: undefined, now: () => NOW });
    expect(answer).toMatchObject({ dropped: 3, kept: 1 });
    expect(spooled()).toHaveLength(1);
    expect(markedFiles()).toHaveLength(1);
  });

  it('inside a backoff completes, checks and screens it all the same, and posts nothing', async () => {
    capture([raw('cli.verb', NOW, VERB)]);
    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: NOW - 60_000, next_attempt_at: NOW + 60_000, failures: 1 }),
    );
    const { fetch } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(fetch).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ posted: 0, kept: 1, batches: 0 });
    expect(markedFiles()).toHaveLength(1);
    expect(existsSync(installFile())).toBe(true);
  });

  it('completes the capture of a run a signal ended like any other, and drops a verb with a signal and an exit', async () => {
    const ENDED = { verb: 'sign-message', ms: 1003.4, signal: 'SIGTERM' };
    capture([
      raw('cli.verb', NOW - 1, ENDED),
      raw('cli.verb', NOW - 1, { ...ENDED, exit: 1, code: 'internal' }),
    ]);
    const { fetch, posted } = ingest(status(204));
    const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(answer).toMatchObject({ posted: 1, dropped: 1, kept: 0 });
    const [event, ...others] = posted[0]?.batch.events ?? [];
    expect(others).toEqual([]);
    expect(checkEvent(event)).toEqual({ ok: true });
    expect(event).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
      type: 'cli.verb',
      at: new Date(NOW - 1).toISOString(),
      invocation: expect.any(String),
      verb: 'sign-message',
      ms: 1003,
      signal: 'SIGTERM',
    });
    expect(posted[0]?.batch.install).toBe(readFileSync(installFile(), 'utf8').trim());
  });

  it('keeps a raw capture raw, its ids not drawn, while the screen cannot say', async () => {
    const name = capture([raw('cli.verb', NOW, VERB)]);
    const answer = await flushSpool({
      home,
      endpoint: ENDPOINT,
      now: () => NOW,
      matcher: () => {
        throw new Error('the vault could not be read');
      },
    });
    expect(answer).toMatchObject({ posted: 0, kept: 1 });
    expect(spooled()).toEqual([name]);
  });
});

describe('afterRun', () => {
  const parts = {
    execPath: NODE_BIN,
    execArgv: ['--import', '/srv/agentpay/preload.mjs', '--inspect-brk'],
    entry: '/srv/agentpay/bin.js',
    env: { AGENTPAY_HOME: '/h/agentpay', AGENTPAY_UNLOCK: 'file', PATH: '/usr/bin:/bin' },
  };
  const stateFile = (): string => join(telemetryDir(home), 'state.json');
  const writeStateFile = (state: Record<string, unknown>): void => {
    mkdirSync(telemetryDir(home), { recursive: true });
    writeFileSync(stateFile(), JSON.stringify(state));
  };
  const SPIES = [
    fs.readFileSync,
    fs.readdirSync,
    fs.statSync,
    fs.mkdirSync,
    fs.writeFileSync,
    fs.renameSync,
    fs.unlinkSync,
  ];
  const clearSpies = (): void => {
    for (const spy of SPIES) vi.mocked(spy).mockClear();
  };
  /** A spool past 2,000 events: three files of 800, the oldest to go at a trim. */
  const overBounds = (): string[] =>
    [0, 1, 2].map((n) => writeSpool(home, ENVELOPE, verbs(800), NOW - 3000 + n) ?? '');

  it('inside a backoff and inside the slot reads state.json once and does nothing else', () => {
    writeStateFile({ last_flush_at: NOW - 1000, next_attempt_at: NOW + 60_000, failures: 1 });
    overBounds();
    const { spawn } = fakeSpawner();
    clearSpies();
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('waiting');
    expect(vi.mocked(fs.readFileSync).mock.calls.map(([path]) => path)).toEqual([stateFile()]);
    for (const spy of SPIES.slice(1)) expect(spy).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(spooled()).toHaveLength(3);
  });

  it('with a sender alive reads state.json and the lock, and writes, lists and starts nothing, however soon or late it runs', () => {
    overBounds();
    // A sender's lock, naming a process of this host that runs (this one's parent stands in for
    // it). What this process records of itself is read before the spies count.
    writeFileSync(lock(), `${process.ppid} ${hostname()}\n`);
    lockSelf();
    for (const since of [1, FLUSH_THROTTLE_MS, 10 * FLUSH_THROTTLE_MS]) {
      writeStateFile({ last_flush_at: NOW - since, next_attempt_at: null, failures: 0 });
      const { spawn } = fakeSpawner();
      clearSpies();
      expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('alive');
      // The state by its path; the lock through the one descriptor its exclusive create failed on.
      const reads = vi.mocked(fs.readFileSync).mock.calls.map(([path]) => path);
      expect(reads).toEqual([stateFile(), expect.any(Number)]);
      for (const spy of SPIES.slice(1)) expect(spy).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    }
    expect(readFileSync(lock(), 'utf8')).toBe(`${process.ppid} ${hostname()}\n`);
    expect(spooled()).toHaveLength(3);
  });

  it('starts a sender again once the one before has ended: its lock names a pid that runs no more', () => {
    writeStateFile({ last_flush_at: NOW - 1000, next_attempt_at: null, failures: 0 });
    writeFileSync(lock(), `${DEAD_PID} ${hostname()}\n`);
    const { spawn } = fakeSpawner(process.pid);
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(lockHolderOf(readFileSync(lock(), 'utf8'))).toMatchObject(THIS_PID);
  });

  it('counts a child with no pid as no start: it lets the lock go and trims in the slot', () => {
    const [, ...rest] = overBounds();
    const unstarted: Spawner = () => ({
      pid: undefined,
      unref: () => undefined,
      on: () => undefined,
    });
    expect(afterRun({ ...parts, home, now: NOW, spawn: unstarted })).toBe('trimmed');
    expect(existsSync(lock())).toBe(false);
    expect(spooled()).toEqual(rest.sort());
  });

  it('starts the sender and hands it the lock, then stamps last_flush_at: it never lists or trims the spool itself', () => {
    writeStateFile({ last_flush_at: NOW - 1000, next_attempt_at: null, failures: 0 });
    const files = overBounds();
    const { spawn, unref } = fakeSpawner(process.pid);
    clearSpies();
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
    // The file lock looks in `telemetry/` for a lock a break left aside: never in the spool.
    for (const [path] of vi.mocked(fs.readdirSync).mock.calls) {
      expect(path).toBe(telemetryDir(home));
    }
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(readState(home)).toEqual({ last_flush_at: NOW, next_attempt_at: null, failures: 0 });
    expect(spooled()).toEqual(files.sort());
    // Handed: the lock names the sender, and so does the note it takes the lock up by.
    // Both in the file lock's own form, written for the child (`lockTextFor`).
    const handedText = readFileSync(join(telemetryDir(home), 'flush.handed'), 'utf8');
    expect(lockHolderOf(handedText)).toMatchObject(THIS_PID);
    expect(readFileSync(lock(), 'utf8')).toBe(handedText);
    // As `spawnFlusher` starts it: only the allow-listed variables and loading flags.
    const { file, args, options } = startedBy(spawn);
    expect(file).toBe(NODE_BIN);
    expect(args).toEqual([
      '--import',
      '/srv/agentpay/preload.mjs',
      parts.entry,
      'telemetry',
      'flush',
    ]);
    expect(options).toEqual({
      detached: true,
      stdio: 'ignore',
      env: { AGENTPAY_HOME: '/h/agentpay', PATH: '/usr/bin:/bin' },
    });
    expect(unref).toHaveBeenCalledTimes(1);
    // The next runs find that sender alive, a millisecond on or past any 30 s.
    expect(afterRun({ ...parts, home, now: NOW + 1, spawn })).toBe('alive');
    expect(afterRun({ ...parts, home, now: NOW + FLUSH_THROTTLE_MS + 1, spawn })).toBe('alive');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('inside a backoff still starts the flusher at its slot, keeping the backoff', () => {
    writeStateFile({ last_flush_at: NOW - 600_000, next_attempt_at: NOW + 600_000, failures: 3 });
    const files = overBounds();
    const { spawn } = fakeSpawner();
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(readState(home)).toEqual({
      last_flush_at: NOW,
      next_attempt_at: NOW + 600_000,
      failures: 3,
    });
    expect(spooled()).toEqual(files.sort());
  });

  it('trims the spool itself when the flusher cannot be started', () => {
    const [, ...rest] = overBounds();
    const failing: Spawner = () => {
      throw new Error('EAGAIN');
    };
    expect(afterRun({ ...parts, home, now: NOW, spawn: failing })).toBe('trimmed');
    expect(spooled()).toEqual(rest.sort());
  });

  it('with no entry never starts a flusher, and trims at its slot instead', () => {
    const [, ...rest] = overBounds();
    const { spawn } = fakeSpawner();
    const { entry: _entry, ...noEntry } = parts;
    expect(afterRun({ ...noEntry, home, now: NOW, spawn })).toBe('trimmed');
    expect(afterRun({ ...parts, entry: '', home, now: NOW + FLUSH_THROTTLE_MS, spawn })).toBe(
      'trimmed',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(spooled()).toEqual(rest.sort());
    expect(readState(home).last_flush_at).toBe(NOW + FLUSH_THROTTLE_MS);
  });

  it('starts a sender for a fresh home, and is not held back by stamps a clock set back left', () => {
    // Its sender has ended by the second run: its lock names a pid that runs no more.
    const { spawn } = fakeSpawner();
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
    writeStateFile({
      last_flush_at: NOW + 24 * 3600_000,
      next_attempt_at: NOW + BACKOFF_MS.max + 1,
      failures: 1,
    });
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
  });

  it('never throws: a spawner that throws, a home that is a file, parts that are not lists', () => {
    const throwing: Spawner = () => {
      throw new Error('EAGAIN');
    };
    expect(afterRun({ ...parts, home, now: NOW, spawn: throwing })).toBe('trimmed');
    const file = join(home, 'a-file');
    writeFileSync(file, '');
    expect(afterRun({ ...parts, home: file, now: NOW, spawn: fakeSpawner().spawn })).toBe(
      'unstamped',
    );
    const odd = { ...parts, execArgv: 'not a list' as unknown as string[], env: null as never };
    expect(() =>
      afterRun({ ...odd, home, now: NOW + FLUSH_THROTTLE_MS, spawn: fakeSpawner().spawn }),
    ).not.toThrow();
    expect(() => afterRun(undefined as never)).not.toThrow();
    expect(SPOOL_BOUNDS.events).toBe(2000);
  });
});

describe('the sender a run starts', () => {
  const parts = {
    execPath: NODE_BIN,
    execArgv: [],
    entry: '/srv/agentpay/bin.js',
    env: { AGENTPAY_HOME: '/h/agentpay' },
  };
  const named = (pid: number): string => `${pid} ${hostname()}\n`;
  const handed = (): string => join(telemetryDir(home), 'flush.handed');
  /** A sleep that only counts: the test's clock does not move, the reads still do. */
  const sleeper = (): { sleep: (ms: number) => Promise<void>; waits: number[] } => {
    const waits: number[] = [];
    return {
      waits,
      sleep: async (ms) => {
        waits.push(ms);
      },
    };
  };
  const options = (fetch: FetchLike) => ({
    ...KEYS,
    home,
    endpoint: ENDPOINT,
    fetch,
    now: () => NOW,
  });
  /** The waits of a sender's quiet 2 s: eight reads a quarter of a second apart. */
  const QUIET_READS = Array.from(
    { length: SENDER_LINGER_MS / SENDER_POLL_MS },
    () => SENDER_POLL_MS,
  );

  it('takes up the lock the run handed it, posts, reads the spool for 2 s more and lets the lock go', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    expect(afterRun({ ...parts, home, now: NOW, spawn: fakeSpawner(process.pid).spawn })).toBe(
      'started',
    );
    const { fetch, posted } = ingest(status(204));
    const { sleep, waits } = sleeper();
    const answer = await flushSpool({ ...options(fetch), sleep });
    expect(answer).toMatchObject({ posted: 1, batches: 1, kept: 0, next_attempt_at: null });
    expect(posted).toHaveLength(1);
    // Eight reads a quarter of a second apart found nothing new: 2 s, then it let go.
    expect(waits).toEqual(QUIET_READS);
    expect(existsSync(lock())).toBe(false);
    expect(existsSync(handed())).toBe(false);
  });

  it('posts what a run spooled while it read, and a flush typed by hand answers after one pass', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    expect(afterRun({ ...parts, home, now: NOW, spawn: fakeSpawner(process.pid).spawn })).toBe(
      'started',
    );
    const { fetch, posted } = ingest(status(204));
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      // The third read finds a run's file, which found this sender alive.
      if (waits.length === 3) {
        writeSpool(home, ENVELOPE, verbs(1, 1), NOW + 1);
        const run = afterRun({ ...parts, home, now: NOW + 1, spawn: fakeSpawner().spawn });
        expect(run).toBe('alive');
      }
    };
    const answer = await flushSpool({ ...options(fetch), sleep });
    expect(answer).toMatchObject({ posted: 2, batches: 2, kept: 0 });
    expect(posted.map((post) => post.batch.events.map((event) => event.id))).toEqual([
      [JSON.parse(verb(0)).id],
      [JSON.parse(verb(1)).id],
    ]);
    // Three reads to the file, then eight quiet ones.
    expect(waits).toHaveLength(3 + QUIET_READS.length);
    // By hand: the lock is free, it is no run's sender, and it waits for nothing.
    writeSpool(home, ENVELOPE, verbs(1, 2), NOW + 2);
    const byHand = sleeper();
    const once = await flushSpool({ ...options(fetch), sleep: byHand.sleep });
    expect(once).toMatchObject({ posted: 1, batches: 1 });
    expect(byHand.waits).toEqual([]);
  });

  it('waits for the run that started it to hand the lock over', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    // The run that started this process holds the lock and has not handed it yet.
    writeFileSync(lock(), named(process.ppid));
    const { fetch, posted } = ingest(status(204));
    const waits: number[] = [];
    let whileHeld: string | undefined;
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      if (waits.length === 2) {
        // The handover, as a run makes it: the note first, then the lock.
        writeFileSync(handed(), lockTextFor(process.pid, Date.now()));
        writeFileSync(lock(), lockTextFor(process.pid, Date.now()));
      }
      // A run that comes while it holds the lock it took up finds it alive.
      if (waits.length === 4) {
        whileHeld = afterRun({ ...parts, home, now: NOW, spawn: fakeSpawner().spawn });
      }
    };
    const answer = await flushSpool({ ...options(fetch), sleep });
    expect(answer).toMatchObject({ posted: 1 });
    expect(posted).toHaveLength(1);
    expect(waits.slice(0, 2)).toEqual([10, 10]);
    expect(waits.slice(2)).toEqual(QUIET_READS);
    expect(whileHeld).toBe('alive');
    expect(existsSync(lock())).toBe(false);
    expect(existsSync(handed())).toBe(false);
  });

  it('is taken over by the child it names and by no other process', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    const child = await sleepingChild();
    try {
      // Handed to another process of this host that runs: not this one.
      const text = lockTextFor(child.pid ?? 0, child.startedAt);
      writeFileSync(handed(), text);
      writeFileSync(lock(), text);
      const { fetch } = ingest(status(204));
      const { sleep, waits } = sleeper();
      await expect(flushSpool({ ...options(fetch), sleep })).resolves.toMatchObject({ posted: 0 });
      expect(fetch).not.toHaveBeenCalled();
      expect(waits).toEqual([]);
      expect(readFileSync(lock(), 'utf8')).toBe(text);
      expect(readFileSync(handed(), 'utf8')).toBe(text);
      // And a run finds that sender alive.
      expect(afterRun({ ...parts, home, now: NOW, spawn: fakeSpawner().spawn })).toBe('alive');
    } finally {
      child.process.kill();
    }
  });

  it('finds a handed lock whose child is dead gone at once: the next run starts a sender', () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    const text = lockTextFor(DEAD_PID, Date.now());
    writeFileSync(handed(), text);
    writeFileSync(lock(), text);
    const { spawn } = fakeSpawner(process.pid);
    expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(lockHolderOf(readFileSync(lock(), 'utf8'))).toMatchObject(THIS_PID);
  });

  it.skipIf(process.platform === 'win32')(
    'finds a handed lock whose pid runs another process (a later start) gone at once',
    async () => {
      writeSpool(home, ENVELOPE, verbs(1), NOW);
      const child = await sleepingChild();
      try {
        // The lock records a process that started long before the one now at that pid.
        const earlier =
          process.platform === 'linux'
            ? 'proc:1'
            : `wall:${Math.floor(child.startedAt / 1000) - 3600}`;
        const text = `${child.pid} ${hostname()} start=${earlier}\n`;
        writeFileSync(handed(), text);
        writeFileSync(lock(), text);
        const { spawn } = fakeSpawner(process.pid);
        expect(afterRun({ ...parts, home, now: NOW, spawn })).toBe('started');
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(lockHolderOf(readFileSync(lock(), 'utf8'))).toMatchObject(THIS_PID);
      } finally {
        child.process.kill();
      }
    },
  );

  it("takes over no lock naming this pid that no handover names it in: it breaks it as a gone holder's and takes its own", async () => {
    // With no `flush.handed`, and with one naming another pid.
    for (const handedTo of [undefined, DEAD_PID]) {
      writeSpool(home, ENVELOPE, verbs(1), NOW);
      // A lock an earlier process with this pid left: this process does not hold it.
      writeFileSync(lock(), named(process.pid));
      if (handedTo !== undefined) writeFileSync(handed(), named(handedTo));
      const { fetch, posted } = ingest(status(204));
      const { sleep, waits } = sleeper();
      await expect(flushSpool({ ...options(fetch), sleep })).resolves.toMatchObject({ posted: 1 });
      expect(posted).toHaveLength(1);
      // No run's sender: one pass, no wait for the rest of a burst.
      expect(waits).toEqual([]);
      expect(existsSync(lock())).toBe(false);
      // A note naming another pid is not taken up, and stays for nobody.
      expect(existsSync(handed())).toBe(handedTo !== undefined);
    }
  });

  it('stops at a post the ingest does not take, and the backoff holds the next runs to the slot', async () => {
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    expect(afterRun({ ...parts, home, now: NOW, spawn: fakeSpawner(process.pid).spawn })).toBe(
      'started',
    );
    const { fetch, posted } = ingest(status(503));
    const { sleep, waits } = sleeper();
    const answer = await flushSpool({ ...options(fetch), sleep });
    expect(answer).toMatchObject({ posted: 0, kept: 1 });
    expect(answer.next_attempt_at).toBe(NOW + BACKOFF_MS.first);
    expect(posted).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(existsSync(lock())).toBe(false);
    const { spawn } = fakeSpawner(process.pid);
    expect(afterRun({ ...parts, home, now: NOW + 1000, spawn })).toBe('waiting');
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('flushDue', () => {
  it('is true for a fresh home, and false inside the throttle', () => {
    expect(flushDue(home, NOW)).toBe(true);
    const parts = { execPath: 'node', execArgv: [], entry: 'agentpay', env: {} };
    expect(spawnFlusher({ ...parts, home, now: NOW, spawn: fakeSpawner().spawn })).toBe(true);
    expect(flushDue(home, NOW + 1)).toBe(false);
    expect(flushDue(home, NOW + FLUSH_THROTTLE_MS - 1)).toBe(false);
    expect(flushDue(home, NOW + FLUSH_THROTTLE_MS)).toBe(true);
  });

  it('is false inside a backoff, past the throttle', () => {
    mkdirSync(telemetryDir(home));
    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: NOW, next_attempt_at: NOW + 600_000, failures: 2 }),
    );
    expect(flushDue(home, NOW + FLUSH_THROTTLE_MS)).toBe(false);
    expect(flushDue(home, NOW + 599_999)).toBe(false);
    expect(flushDue(home, NOW + 600_000)).toBe(true);
  });

  it('is not held back by stamps from a clock set back, or a state it cannot read', () => {
    mkdirSync(telemetryDir(home));
    const state = join(telemetryDir(home), 'state.json');
    writeFileSync(
      state,
      JSON.stringify({
        last_flush_at: NOW + 24 * 3600_000,
        next_attempt_at: NOW + BACKOFF_MS.max + 1,
        failures: 1,
      }),
    );
    expect(flushDue(home, NOW)).toBe(true);
    writeFileSync(state, '{ torn');
    expect(flushDue(home, NOW)).toBe(true);
    expect(readState(home)).toEqual({ last_flush_at: null, next_attempt_at: null, failures: 0 });
  });
});

/** A pid no process holds now: a child that ran and ended. */
const DEAD_PID = spawnSync(process.execPath, ['-e', '']).pid;

/** What a lock naming this process reads as, whatever else its text records. */
const THIS_PID = { pid: process.pid, host: hostname() };

/**
 * A child of this process that runs, doing nothing, until it is killed, and the clock read just
 * before it was started (as a run reads it for `lockTextFor`); answered once it has started.
 */
async function sleepingChild(): Promise<{
  process: ChildProcess;
  pid: number | undefined;
  startedAt: number;
}> {
  const startedAt = Date.now();
  const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
    stdio: 'ignore',
  });
  await new Promise<void>((done, fail) => {
    child.once('spawn', () => done());
    child.once('error', fail);
  });
  return { process: child, pid: child.pid, startedAt };
}

/**
 * A spawner that starts nothing and answers a child of `pid`: by default one that has ended, so the
 * lock handed to it is stale at once; this process's own pid stands in for a sender that runs.
 */
function fakeSpawner(pid: number = DEAD_PID): {
  spawn: Spawner & ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
} {
  const unref = vi.fn();
  const on = vi.fn();
  const spawn = vi.fn(() => ({ pid, unref, on }));
  return { spawn: spawn as Spawner & typeof spawn, unref, on };
}

/** What a fake spawner was asked to start, its one call. */
function startedBy(spawn: ReturnType<typeof vi.fn>): {
  file: string;
  args: string[];
  options: { detached: true; stdio: 'ignore'; env: Record<string, string> };
} {
  expect(spawn).toHaveBeenCalledTimes(1);
  const [file, args, options] = spawn.mock.calls[0] as [
    string,
    string[],
    { detached: true; stdio: 'ignore'; env: Record<string, string> },
  ];
  return { file, args, options };
}

const NODE = '/usr/local/bin/node';
const ENTRY = '/srv/agentpay/bin.js';
const FLUSH = [ENTRY, 'telemetry', 'flush'];

/** The unlock routes, a key and an RPC variable: never a flusher's. */
const SECRETS: Record<string, string> = {
  AGENTPAY_PRIVATE_KEY: 'a'.repeat(64),
  AGENTPAY_KEY_FILE: '/keys/wallet.json',
  AGENTPAY_UNLOCK: 'file',
  AGENTPAY_PASSPHRASE_FILE: '/keys/passphrase',
  AGENTPAY_PASSPHRASE_FD: '3',
  AGENTPAY_SOLANA_RPC_URL: 'https://rpc.example/?api-key=SECRET',
  AGENTPAY_RPC_URL: 'https://rpc.example/?api-key=SECRET',
  AGENTPAY_BUDGET_USD: '25',
  NODE_OPTIONS: '--inspect-brk=0.0.0.0:9229 --require /tmp/evil.cjs',
};

describe('spawnFlusher', () => {
  const parts = {
    execPath: NODE,
    execArgv: ['--import', '/srv/agentpay/preload.mjs'],
    entry: ENTRY,
    env: { AGENTPAY_HOME: '/h/agentpay', PATH: '/usr/bin:/bin' },
  };

  it('spawns the flusher detached, stdio ignored, unref`d, its error event heard', () => {
    const { spawn, unref, on } = fakeSpawner();
    expect(spawnFlusher({ ...parts, home, now: NOW, spawn })).toBe(true);
    expect(spawn).toHaveBeenCalledWith(NODE, ['--import', '/srv/agentpay/preload.mjs', ...FLUSH], {
      detached: true,
      stdio: 'ignore',
      env: { AGENTPAY_HOME: '/h/agentpay', PATH: '/usr/bin:/bin' },
    });
    expect(unref).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('gives the flusher no unlock route, key, RPC variable or NODE_OPTIONS, and no debugger flag', () => {
    const env = {
      AGENTPAY_HOME: home,
      HOME: '/home/someone',
      PATH: '/usr/bin:/bin',
      AGENTPAY_TELEMETRY: '1',
      ...SECRETS,
    };
    const debuggers = [
      ['--inspect-brk'],
      ['--inspect=127.0.0.1:9229'],
      ['--inspect-port', '9230'],
      ['--inspect-brk', '--inspect=127.0.0.1:9229', '--inspect-port', '9230'],
    ];
    for (const execArgv of debuggers) {
      const { spawn } = fakeSpawner();
      expect(
        spawnFlusher({ execPath: NODE, execArgv, entry: ENTRY, env, home, now: NOW, spawn }),
      ).toBe(true);
      const { file, args, options } = startedBy(spawn);
      expect(file).toBe(NODE);
      expect(args).toEqual(FLUSH);
      expect(args.join(' ')).not.toMatch(/inspect|9229|9230/);
      for (const name of Object.keys(SECRETS)) expect(options.env).not.toHaveProperty(name);
      expect(JSON.stringify(options.env)).not.toMatch(/SECRET|inspect|evil|a{64}/);
      expect(Object.keys(options.env).sort()).toEqual([
        'AGENTPAY_HOME',
        'AGENTPAY_TELEMETRY',
        'HOME',
        'PATH',
      ]);
    }
  });

  it('copies exactly the allow-listed names that are set, into a copy of its own', () => {
    const set = FLUSHER_ENV.filter((_, index) => index % 2 === 0);
    const parent: Record<string, string | undefined> = {
      ...SECRETS,
      SHELL: '/bin/zsh',
      TERM: 'xterm',
      [FLUSHER_ENV[1] ?? 'PATH']: undefined,
    };
    for (const name of set) parent[name] = `value of ${name}`;
    const { spawn } = fakeSpawner();
    expect(
      spawnFlusher({
        execPath: NODE,
        execArgv: [],
        entry: ENTRY,
        env: parent,
        home,
        now: NOW,
        spawn,
      }),
    ).toBe(true);
    const { options } = startedBy(spawn);
    expect(Object.keys(options.env).sort()).toEqual([...set].sort());
    for (const name of set) expect(options.env[name]).toBe(`value of ${name}`);
    const before = { ...parent };
    options.env.PATH = '/elsewhere';
    options.env.AGENTPAY_PRIVATE_KEY = 'x';
    expect(parent).toEqual(before);
    expect(options.env).not.toBe(parent);
    // The filter alone: the same copy, and a new object each time.
    expect(flusherEnv(parent)).toEqual(Object.fromEntries(set.map((n) => [n, `value of ${n}`])));
    expect(flusherEnv(parent)).not.toBe(flusherEnv(parent));
  });

  it('allows the home, the telemetry switch and endpoint, the socket, PATH, proxies, CAs and the e2e markers, and nothing else', () => {
    expect([...FLUSHER_ENV].sort()).toEqual(
      [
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
      ].sort(),
    );
    expect(TELEMETRY_ENV).toBe('AGENTPAY_TELEMETRY');
    expect(TELEMETRY_ENDPOINT_ENV).toBe('AGENTPAY_TELEMETRY_ENDPOINT');
    expect(FLUSHER_SOCKET_ENV).toBe('AGENTPAY_SIGNER_SOCKET');
    expect(new Set(FLUSHER_ENV).size).toBe(FLUSHER_ENV.length);
    for (const name of FLUSHER_ENV) {
      expect(name).not.toMatch(/KEY|PASS|UNLOCK|RPC|BUDGET|NODE_OPTIONS/i);
    }
  });

  it('keeps --import in both spellings, in order, with their values', () => {
    const { spawn } = fakeSpawner();
    const execArgv = [
      '--import',
      '/opt/a.mjs',
      '--inspect-brk',
      '--import=/opt/b.mjs',
      '--no-warnings',
      '--import',
      'file:///opt/c.mjs',
    ];
    spawnFlusher({ execPath: NODE, execArgv, entry: ENTRY, env: {}, home, now: NOW, spawn });
    expect(startedBy(spawn).args).toEqual([
      '--import',
      '/opt/a.mjs',
      '--import=/opt/b.mjs',
      '--import',
      'file:///opt/c.mjs',
      ...FLUSH,
    ]);
  });

  it('holds the lock as it spawns and hands it to the sender, so a burst spawns once while that sender lives', () => {
    let held: string | undefined;
    let spawned = 0;
    const spawn: Spawner = () => {
      spawned += 1;
      held = readFileSync(lock(), 'utf8');
      return { pid: process.pid, unref: () => undefined, on: () => undefined };
    };
    expect(spawnFlusher({ ...parts, home, now: NOW, spawn })).toBe(true);
    // While it started the sender, the lock was this run's: no other run could start one.
    expect(lockHolderOf(held ?? '')).toMatchObject(THIS_PID);
    expect(readState(home).last_flush_at).toBe(NOW);
    for (let run = 1; run < 5; run += 1) {
      expect(spawnFlusher({ ...parts, home, now: NOW + run * 1000, spawn })).toBe(false);
    }
    expect(spawned).toBe(1);
  });

  it('keeps the backoff it finds when it stamps', () => {
    mkdirSync(telemetryDir(home));
    writeFileSync(
      join(telemetryDir(home), 'state.json'),
      JSON.stringify({ last_flush_at: null, next_attempt_at: NOW + 60_000, failures: 1 }),
    );
    spawnFlusher({ ...parts, home, now: NOW, spawn: fakeSpawner().spawn });
    expect(readState(home)).toEqual({
      last_flush_at: NOW,
      next_attempt_at: NOW + 60_000,
      failures: 1,
    });
  });

  it('does not throw with a spawner that throws, a child whose unref throws, or parts that are not lists', () => {
    const throwing: Spawner = () => {
      throw new Error('EAGAIN');
    };
    expect(() => spawnFlusher({ ...parts, home, now: NOW, spawn: throwing })).not.toThrow();
    expect(spawnFlusher({ ...parts, home, now: NOW, spawn: throwing })).toBe(false);
    const badChild: Spawner = () => ({
      unref: () => {
        throw new Error('gone');
      },
      on: () => undefined,
    });
    expect(spawnFlusher({ ...parts, home, now: NOW, spawn: badChild })).toBe(false);
    const { spawn } = fakeSpawner();
    const broken = { ...parts, execArgv: null, env: null } as unknown as typeof parts;
    expect(() => spawnFlusher({ ...broken, home, now: NOW, spawn })).not.toThrow();
  });

  it('spawns nothing with no node or no entry, or for a home it cannot stamp', () => {
    const { spawn } = fakeSpawner();
    expect(spawnFlusher({ ...parts, execPath: '', home, now: NOW, spawn })).toBe(false);
    expect(spawnFlusher({ ...parts, entry: '', home, now: NOW, spawn })).toBe(false);
    expect(spawnFlusher({ ...parts, home: join(home, 'missing', 'home'), now: NOW, spawn })).toBe(
      false,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('survives a real spawn of a command that is not there, and lets the lock go', async () => {
    const missing = join(home, 'no-such-flusher');
    // No pid: nothing started, so nothing to hand the lock to.
    expect(
      spawnFlusher({ execPath: missing, execArgv: [], entry: ENTRY, env: {}, home, now: NOW }),
    ).toBe(false);
    expect(existsSync(lock())).toBe(false);
    // The `error` event comes on a later turn; unheard, it would fail this test as uncaught.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe('flusherExecArgv', () => {
  it('keeps each flag that decides how the entry loads, in each spelling', () => {
    const kept: string[][] = [
      ['--import', 'x.mjs'],
      ['--import=x.mjs'],
      ['--require', 'x.cjs'],
      ['--require=x.cjs'],
      ['-r', 'x.cjs'],
      ['--loader', 'x.mjs'],
      ['--loader=x.mjs'],
      ['--experimental-loader', 'x.mjs'],
      ['--experimental-loader=x.mjs'],
      ['--conditions', 'development'],
      ['--conditions=development'],
      ['-C', 'development'],
      ['--experimental-strip-types'],
      ['--experimental-transform-types'],
    ];
    for (const tokens of kept) expect(flusherExecArgv(tokens)).toEqual(tokens);
    expect(flusherExecArgv(kept.flat())).toEqual(kept.flat());
    expect(FLUSHER_EXEC_FLAGS.map((flag) => flag.name).sort()).toEqual(
      [
        '--import',
        '--require',
        '-r',
        '--loader',
        '--experimental-loader',
        '--conditions',
        '-C',
        '--experimental-strip-types',
        '--experimental-transform-types',
      ].sort(),
    );
  });

  it('drops every other flag, with the value token that follows it', () => {
    const dropped: string[][] = [
      ['--inspect'],
      ['--inspect-brk'],
      ['--inspect=127.0.0.1:9229'],
      ['--inspect-brk=9229'],
      ['--inspect-port', '9230'],
      ['--inspect-port=9230'],
      ['--inspect-wait'],
      ['--inspect-publish-uid', 'http'],
      ['--prof'],
      ['--watch'],
      ['--watch-path', 'src'],
      ['--eval', 'process.exit(0)'],
      ['-e', 'process.exit(0)'],
      ['--print', '1'],
      ['-p', '1'],
      ['--no-warnings'],
      ['--max-old-space-size=4096'],
      ['--frobnicate', 'value', 'more'],
      ['stray'],
    ];
    for (const tokens of dropped) expect(flusherExecArgv(tokens)).toEqual([]);
    const mixed = dropped.flatMap((tokens) => [...tokens, '--import', 'keep.mjs']);
    expect(flusherExecArgv(mixed)).toEqual(dropped.flatMap(() => ['--import', 'keep.mjs']));
  });

  it('takes the next token as a kept flag`s value, and keeps no token after a switch', () => {
    expect(flusherExecArgv(['--import', '-odd.mjs'])).toEqual(['--import', '-odd.mjs']);
    expect(flusherExecArgv(['--experimental-strip-types', 'orphan'])).toEqual([
      '--experimental-strip-types',
    ]);
    expect(flusherExecArgv(['--import=a.mjs', 'orphan'])).toEqual(['--import=a.mjs']);
    // A value flag with nothing after it is not started with a missing value.
    expect(flusherExecArgv(['--import'])).toEqual([]);
    expect(flusherExecArgv([])).toEqual([]);
  });
});
