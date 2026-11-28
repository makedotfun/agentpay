// The automated-run marker (`runtime.ci`, the CI service named, absent when none) on every form a
// batch takes: the CLI's raw capture and the batch its flusher posts, `log` mode's printed batch,
// and the queue the signer daemon and the MCP server post through. Each recorder decides it once
// from the environment it was given.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyMatcher, Sink, SinkLine } from './api.ts';
import type { CiName } from './ci.ts';
import { flushSpool } from './flush.ts';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION } from './post.ts';
import { QUEUE_FLUSH_MS, queueSink } from './queue.ts';
import { createRecorder, LOG_PREFIX } from './recorder.ts';
import { type Batch, checkBatch, checkEnvelope, type Surface, type TierName } from './schema.ts';
import { NO_HELD_KEYS } from './screen.ts';
import { spoolDir, spoolSink } from './spool.ts';

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const ENDPOINT = 'http://127.0.0.1:45011';
const INSTALL = '6a1f0b2c-0000-4d3e-8f4a-0000005b6c7d';
const VERB = { verb: 'sign-transaction', exit: 0, code: 'signed', ms: 12 } as const;
const RUNTIME = { node: process.version, platform: process.platform, arch: process.arch };

/** The runtime a batch carries when its environment named `ci`: no member at all when none. */
function runtimeWith(ci: CiName | undefined): Batch['runtime'] {
  return ci === undefined ? RUNTIME : { ...RUNTIME, ci };
}

/** A matcher holding no key any batch here carries. */
const NOTHING: KeyMatcher = { find: () => [], findInValue: () => undefined };
/** This home's vault and a signer's scan, neither holding a key the batches carry. */
const KEYS = { matcher: () => NOTHING, screen: (): readonly unknown[] => [] };

/** A fetch the ingest answers 204, keeping each posted batch. */
function ingest(): { fetch: FetchLike; posted: Batch[] } {
  const posted: Batch[] = [];
  const fetch = vi.fn(async (_input: URL, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)) as Batch);
    return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  });
  return { fetch: fetch as unknown as FetchLike, posted };
}

/** `env` as a process environment that counts how often each name is read. */
function counted(env: Record<string, string>): {
  env: Record<string, string | undefined>;
  reads: Map<string, number>;
} {
  const reads = new Map<string, number>();
  const proxy = new Proxy(env, {
    get(target, name) {
      if (typeof name === 'string') reads.set(name, (reads.get(name) ?? 0) + 1);
      return Reflect.get(target, name);
    },
  });
  return { env: proxy, reads };
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'telemetry-ci-'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('the CLI: a raw capture, then the batch its flusher posts', () => {
  const cases: readonly (readonly [Record<string, string>, CiName | undefined, string?])[] = [
    [{ CI: 'true' }, 'generic'],
    [{ GITHUB_ACTIONS: 'true' }, 'github_actions'],
    [{ GITHUB_ACTIONS: 'true', CI: 'false' }, 'github_actions'],
    [{ CI: '1', GITLAB_CI: 'true' }, 'gitlab_ci'],
    // Cursor's agent sets `CI=1` on its commands: the CI is generic, and the harness is named.
    [{ CI: '1', CURSOR_AGENT: '1' }, 'generic', 'cursor-cli'],
    [{}, undefined],
    [{ CI: '0' }, undefined],
  ];
  for (const [env, ci, agent] of cases) {
    it(`carries runtime.ci ${ci} from ${JSON.stringify(env)} to the post`, async () => {
      const recorder = createRecorder({
        mode: 'on',
        deferred: true,
        install: INSTALL,
        surface: 'cli',
        version: '1.4.0',
        env,
        sink: spoolSink({ home, now: () => NOW }),
        now: () => NOW,
      });
      recorder.verb(VERB);
      recorder.closeSync();
      const [name] = readdirSync(spoolDir(home));
      const head = JSON.parse(
        readFileSync(join(spoolDir(home), name ?? ''), 'utf8').split('\n')[0] ?? '',
      );
      expect(head).toMatchObject({ capture: 1 });
      expect(head.runtime).toStrictEqual(runtimeWith(ci));

      const { fetch, posted } = ingest();
      const answer = await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
      expect(answer).toMatchObject({ posted: 1, dropped: 0 });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.runtime).toStrictEqual(runtimeWith(ci));
      // None named: no member, never a null or an empty string.
      expect('ci' in (posted[0]?.runtime ?? {})).toBe(ci !== undefined);
      expect(posted[0]?.agent).toBe(agent);
      expect(checkBatch(posted[0])).toEqual({ ok: true });
    });
  }

  it('posts a capture whose header did not say, saying nothing', async () => {
    const { fetch, posted } = ingest();
    const recorder = createRecorder({
      mode: 'on',
      deferred: true,
      install: INSTALL,
      surface: 'cli',
      version: '1.4.0',
      env: { CI: 'true' },
      // The header written without `ci`, as a capture made before the marker was.
      sink: ((inner: Sink): Sink => ({
        ...inner,
        push(line: SinkLine) {
          if (line.raw !== true) return inner.push(line);
          const header = JSON.parse(line.header);
          delete header.runtime.ci;
          inner.push({ ...line, header: JSON.stringify(header) });
        },
      }))(spoolSink({ home, now: () => NOW })),
      now: () => NOW,
    });
    recorder.verb(VERB);
    recorder.closeSync();
    await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.runtime).toStrictEqual(RUNTIME);
  });

  it('refuses at the flush a capture whose header holds a value off the list', async () => {
    const { fetch, posted } = ingest();
    const recorder = createRecorder({
      mode: 'on',
      deferred: true,
      install: INSTALL,
      surface: 'cli',
      version: '1.4.0',
      env: { CI: 'true' },
      // The boolean this marker replaced, as a file from before it would hold.
      sink: ((inner: Sink): Sink => ({
        ...inner,
        push(line: SinkLine) {
          if (line.raw !== true) return inner.push(line);
          const header = JSON.parse(line.header);
          header.runtime.ci = true;
          inner.push({ ...line, header: JSON.stringify(header) });
        },
      }))(spoolSink({ home, now: () => NOW })),
      now: () => NOW,
    });
    recorder.verb(VERB);
    recorder.closeSync();
    await flushSpool({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => NOW });
    expect(posted).toEqual([]);
  });
});

describe('log mode: the batch it prints', () => {
  it('prints runtime.ci as the environment says', () => {
    const cases: readonly (readonly [Record<string, string>, CiName | undefined])[] = [
      [{ TF_BUILD: 'True' }, 'azure_pipelines'],
      [{ CI: 'yes' }, 'generic'],
      [{ CI: '' }, undefined],
    ];
    for (const [env, ci] of cases) {
      const printed: string[] = [];
      const recorder = createRecorder({
        mode: 'log',
        install: INSTALL,
        surface: 'cli',
        version: '1.4.0',
        env,
        sink: { push() {}, closeSync() {}, async close() {} },
        stderr: (text) => printed.push(text),
        matcher: NO_HELD_KEYS,
        now: () => NOW,
      });
      recorder.verb(VERB);
      recorder.closeSync();
      expect(printed).toHaveLength(1);
      const batch = JSON.parse((printed[0] ?? '').slice(LOG_PREFIX.length));
      expect(batch.runtime).toStrictEqual(runtimeWith(ci));
    }
  });
});

describe('the signer daemon and the MCP server: the batch the queue posts', () => {
  const cases: readonly [Surface, TierName | undefined][] = [
    ['signerd', 'separate-principal'],
    ['mcp', undefined],
  ];
  for (const [surface, tier] of cases) {
    for (const ci of ['circleci', undefined] as const) {
      it(`${surface} posts runtime.ci ${ci}`, async () => {
        vi.useFakeTimers({ now: NOW });
        const { fetch, posted } = ingest();
        const sink = queueSink({ ...KEYS, home, endpoint: ENDPOINT, fetch, now: () => Date.now() });
        const recorder = createRecorder({
          mode: 'on',
          eager: true,
          install: INSTALL,
          surface,
          ...(tier === undefined ? {} : { tier }),
          version: '1.4.0',
          env: ci ? { CIRCLECI: 'true', CI: 'true' } : { HOME: '/home/a' },
          sink,
          matcher: () => NOTHING,
        });
        recorder.verb(VERB);
        await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ surface, install: INSTALL });
        expect(posted[0]?.runtime).toStrictEqual(runtimeWith(ci));
        expect(checkBatch(posted[0])).toEqual({ ok: true });
        await recorder.close();
      });
    }
  }
});

describe('once a process', () => {
  /** Names the detector reads when none is set: each read once, one decision for the recorder. */
  const ONLY_READ_ONCE = ['TF_BUILD', 'PROW_JOB_ID', 'GITHUB_ACTIONS', 'CI'];

  it('decides it once for a full recorder, as it is made, whatever the environment does after', () => {
    const lines: SinkLine[] = [];
    const { env, reads } = counted({});
    const recorder = createRecorder({
      mode: 'on',
      install: INSTALL,
      surface: 'cli',
      version: '1.4.0',
      env,
      sink: { push: (line) => lines.push(line), closeSync() {}, async close() {} },
      matcher: NO_HELD_KEYS,
      now: () => NOW,
    });
    // Set after the recorder was made: no envelope of this process says so, a new tier's neither.
    (env as Record<string, string>).CI = 'true';
    recorder.verb(VERB);
    recorder.tier('os-store');
    recorder.verb(VERB);
    recorder.tier('encrypted-file');
    recorder.verb(VERB);
    recorder.closeSync();
    const envelopes = lines.map((line) => (line.raw === true ? undefined : line.envelope));
    expect(envelopes.map((envelope) => [envelope?.tier, envelope?.runtime])).toEqual([
      [undefined, RUNTIME],
      ['os-store', RUNTIME],
      ['encrypted-file', RUNTIME],
    ]);
    for (const envelope of envelopes) expect(checkEnvelope(envelope)).toEqual({ ok: true });
    for (const name of ONLY_READ_ONCE) expect(reads.get(name), name).toBe(1);
  });

  it('decides it once for a capture recorder, across tiers', () => {
    const lines: SinkLine[] = [];
    const { env, reads } = counted({});
    const recorder = createRecorder({
      mode: 'on',
      deferred: true,
      install: INSTALL,
      surface: 'cli',
      version: '1.4.0',
      env,
      sink: { push: (line) => lines.push(line), closeSync() {}, async close() {} },
      now: () => NOW,
    });
    recorder.verb(VERB);
    (env as Record<string, string>).CI = 'true';
    recorder.tier('os-store');
    recorder.verb(VERB);
    recorder.closeSync();
    const headers = lines.map((line) => (line.raw === true ? JSON.parse(line.header) : undefined));
    expect(headers.map((header) => [header?.tier, header?.runtime])).toEqual([
      [undefined, RUNTIME],
      ['os-store', RUNTIME],
    ]);
    for (const name of ONLY_READ_ONCE) expect(reads.get(name), name).toBe(1);
  });

  it('never reads it from a command line: the recorder takes no such option', () => {
    // Only the environment decides it: an option named `ci` is not one a recorder reads.
    const lines: SinkLine[] = [];
    const recorder = createRecorder({
      mode: 'on',
      install: INSTALL,
      surface: 'cli',
      version: '1.4.0',
      env: {},
      sink: { push: (line) => lines.push(line), closeSync() {}, async close() {} },
      matcher: NO_HELD_KEYS,
      now: () => NOW,
      ...({ ci: true } as object),
    });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(lines.map((line) => (line.raw === true ? undefined : line.envelope.runtime))).toEqual([
      RUNTIME,
    ]);
  });
});
