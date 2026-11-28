import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyMatcher, Screen, Sink } from './api.ts';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION, postBatch } from './post.ts';
import { queueSink } from './queue.ts';
import { createRecorder } from './recorder.ts';
import { type CliVerbEvent, type Envelope, TIER_NAMES } from './schema.ts';
import {
  type HeldKeys,
  NO_HELD_KEYS,
  ScreenedBatch,
  SEARCHES,
  screenBatch,
  searchesOf,
  UNTIERED,
} from './screen.ts';
import { claimSpool, markScreened, spoolDir, writeScreened, writeSpool } from './spool.ts';

/**
 * The key screen is the one maker of what may leave: a batch is searched by what its own tier
 * needs, a search that cannot be made passes nothing, and the post and the screened-file writers
 * take only what the screen made, so a caller that skips it neither compiles nor sends.
 */

const ENDPOINT = 'http://127.0.0.1:43961';
const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const LOCAL_KEY = '4Nd1mYQzvDqWbZrPqXyJ2kLmNoPqRsTuVwXyZ1234567';
const SIGNER_KEY = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

const ENVELOPE: Envelope = {
  v: 2,
  install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
  surface: 'cli',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
};

function envelopeOn(tier: string | undefined): string {
  return JSON.stringify(tier === undefined ? ENVELOPE : { ...ENVELOPE, tier });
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

/** A matcher over the given keys, wherever one sits in a text. */
function matcherOf(...held: string[]): KeyMatcher {
  return {
    find: (text) =>
      held.flatMap((key) => {
        const start = text.indexOf(key);
        return start === -1 ? [] : [{ start, end: start + key.length }];
      }),
    findInValue: () => undefined,
  };
}

/** A signer's scan that finds `held`, and the texts it was asked. */
function signerOf(...held: string[]): Screen & { asked: string[] } {
  const asked: string[] = [];
  const scan = (text: string) => {
    asked.push(text);
    return held.some((key) => text.includes(key)) ? [{ wallet: 'signer' }] : [];
  };
  return Object.assign(scan, { asked });
}

const ms = () => 1000;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'screen-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('SEARCHES', () => {
  it("names every tier of the schema, this home's keys on each, the signer's on separate-principal alone, the env key's on plain-file alone", () => {
    expect(Object.keys(SEARCHES).sort()).toEqual([...TIER_NAMES, UNTIERED].sort());
    for (const [tier, searches] of Object.entries(SEARCHES)) {
      expect(searches, tier).toContain('local');
      expect(searches.includes('signer'), tier).toBe(tier === 'separate-principal');
      expect(searches.includes('env-key'), tier).toBe(tier === 'plain-file');
    }
  });

  it("reads a batch's needs from its own envelope: none named is untiered, an unknown or unreadable one needs every search", () => {
    const every = ['local', 'signer', 'env-key'];
    expect(searchesOf(envelopeOn(undefined))).toEqual(['local']);
    expect(searchesOf(envelopeOn('encrypted-file'))).toEqual(['local']);
    expect(searchesOf(envelopeOn('separate-principal'))).toEqual(['local', 'signer']);
    expect(searchesOf(envelopeOn('plain-file'))).toEqual(['local', 'env-key']);
    expect(searchesOf(envelopeOn('a tier from a later release'))).toEqual(every);
    expect(searchesOf('not json')).toEqual(every);
    expect(searchesOf('[]')).toEqual(every);
  });
});

describe('screenBatch', () => {
  it("drops an event that holds this home's key on every tier, the signer asked only on its own", async () => {
    for (const tier of [undefined, ...TIER_NAMES]) {
      const signer = signerOf();
      const keys: HeldKeys = {
        matcher: () => ({ ...matcherOf(LOCAL_KEY), envKeys: 1 }),
        screen: signer,
      };
      const lines = [verb(1), verb(2, LOCAL_KEY)];
      const screened = await screenBatch(keys, envelopeOn(tier), lines, ms);
      expect(screened, String(tier)).toMatchObject({ ok: true, dropped: 1 });
      expect(screened.ok && screened.batch?.lines).toEqual([verb(1)]);
      expect(signer.asked.length > 0, String(tier)).toBe(tier === 'separate-principal');
    }
  });

  it("passes nothing of a plain-file batch to a matcher that holds no env key, and drops the env key's text with one", async () => {
    const ENV_KEY = 'ab'.repeat(32);
    const lines = [verb(1), verb(2, ENV_KEY)];
    await expect(
      screenBatch({ matcher: () => matcherOf(LOCAL_KEY) }, envelopeOn('plain-file'), lines, ms),
    ).resolves.toEqual({ ok: false, failed: 'env-key', asked: false });
    const held = await screenBatch(
      { matcher: () => ({ ...matcherOf(ENV_KEY), envKeys: 1 }) },
      envelopeOn('plain-file'),
      lines,
      ms,
    );
    expect(held.ok && held.batch?.lines).toEqual([verb(1)]);
  });

  it("drops an event that holds the signer's key on the separate-principal tier", async () => {
    const keys: HeldKeys = { matcher: NO_HELD_KEYS, screen: signerOf(SIGNER_KEY) };
    const screened = await screenBatch(
      keys,
      envelopeOn('separate-principal'),
      [verb(1, SIGNER_KEY), verb(2)],
      ms,
    );
    expect(screened.ok && screened.batch?.lines).toEqual([verb(2)]);
  });

  it('passes nothing of a separate-principal batch with no scan to ask, or a scan that fails or is late', async () => {
    const lines = [verb(1)];
    const tier = envelopeOn('separate-principal');
    await expect(screenBatch({ matcher: NO_HELD_KEYS }, tier, lines, ms)).resolves.toEqual({
      ok: false,
      failed: 'signer',
      asked: false,
    });
    const throwing: Screen = () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(
      screenBatch({ matcher: NO_HELD_KEYS, screen: throwing }, tier, lines, ms),
    ).resolves.toEqual({ ok: false, failed: 'signer', asked: true });
    const late: Screen = () => new Promise(() => undefined);
    await expect(
      screenBatch({ matcher: NO_HELD_KEYS, screen: late }, tier, lines, () => 5),
    ).resolves.toEqual({ ok: false, failed: 'signer', asked: true });
    const shapeless = (() => 'clean') as unknown as Screen;
    await expect(
      screenBatch({ matcher: NO_HELD_KEYS, screen: shapeless }, tier, lines, ms),
    ).resolves.toEqual({ ok: false, failed: 'signer', asked: true });
  });

  it("passes nothing when this home's keys cannot be read, on any tier", async () => {
    const unreadable = (): KeyMatcher => {
      throw new Error('VAULT_INVALID');
    };
    const shapeless = () => ({ find: () => 'none' }) as unknown as KeyMatcher;
    for (const matcher of [unreadable, shapeless]) {
      for (const tier of [undefined, 'separate-principal']) {
        await expect(
          screenBatch({ matcher, screen: signerOf() }, envelopeOn(tier), [verb(1)], ms),
        ).resolves.toEqual({ ok: false, failed: 'local', asked: true });
      }
    }
  });

  it('drops the batch whose envelope holds a key, and answers no batch when nothing passed', async () => {
    const envelope = JSON.stringify({ ...ENVELOPE, agent: undefined, install: ENVELOPE.install });
    const keys: HeldKeys = { matcher: () => matcherOf(ENVELOPE.install) };
    await expect(screenBatch(keys, envelope, [verb(1), verb(2)], ms)).resolves.toEqual({
      ok: true,
      batch: undefined,
      dropped: 2,
    });
    await expect(screenBatch({ matcher: NO_HELD_KEYS }, envelope, [], ms)).resolves.toEqual({
      ok: true,
      batch: undefined,
      dropped: 0,
    });
  });
});

describe('only the screen makes what may leave', () => {
  it('refuses a recorder that would screen, and a queue, made with no matcher', () => {
    const sink: Sink = { push() {}, closeSync() {}, close: async () => {} };
    const base = {
      install: ENVELOPE.install,
      surface: 'mcp',
      version: '1',
      env: {},
      sink,
    } as const;
    expect(() => createRecorder({ ...base, mode: 'on', eager: true })).toThrow(TypeError);
    expect(() => createRecorder({ ...base, mode: 'log' })).toThrow(TypeError);
    expect(() => createRecorder({ ...base, mode: 'on', screen: signerOf() })).toThrow(TypeError);
    expect(() => createRecorder({ ...base, mode: 'on', matcher: NO_HELD_KEYS })).not.toThrow();
    expect(() =>
      queueSink({ home, endpoint: ENDPOINT } as unknown as Parameters<typeof queueSink>[0]),
    ).toThrow(TypeError);
    expect(() =>
      queueSink({ home, endpoint: ENDPOINT, screen: signerOf() } as unknown as Parameters<
        typeof queueSink
      >[0]),
    ).toThrow(TypeError);
    const made = queueSink({ home, endpoint: ENDPOINT, matcher: NO_HELD_KEYS, flushMs: 60_000 });
    made.closeSync();
  });

  it('posts nothing a screen did not make: a body, a batch, or a look-alike of a screened one', async () => {
    const fetch = vi.fn<FetchLike>(
      async () => new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }),
    );
    const options = { fetch, version: '1.4.0', surface: 'cli' as const };
    const body = `${envelopeOn(undefined).slice(0, -1)},"events":[${verb(1)}]}`;
    const forged = [
      body,
      JSON.parse(body),
      { envelopeLine: envelopeOn(undefined), lines: [verb(1)], body },
      Object.create(ScreenedBatch.prototype, { body: { value: body } }),
    ];
    for (const batch of forged) {
      await expect(postBatch(ENDPOINT, batch as ScreenedBatch, options)).resolves.toEqual({
        result: 'retry',
      });
    }
    expect(fetch).not.toHaveBeenCalled();
    const screened = await screenBatch(
      { matcher: NO_HELD_KEYS },
      envelopeOn(undefined),
      [verb(1)],
      ms,
    );
    if (!screened.ok || screened.batch === undefined) throw new Error('the screen passed nothing');
    await expect(postBatch(ENDPOINT, screened.batch, options)).resolves.toEqual({
      result: 'accepted',
      status: 204,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[1].body)).toBe(body);
  });

  it('makes no screened batch outside the screen', () => {
    const make = ScreenedBatch as unknown as new (
      mint: symbol,
      envelopeLine: string,
      lines: string[],
    ) => ScreenedBatch;
    expect(() => new make(Symbol('the key screen'), envelopeOn(undefined), [verb(1)])).toThrow(
      TypeError,
    );
  });

  it('writes nothing under the screened name that a screen did not make', async () => {
    const forged = { envelopeLine: envelopeOn(undefined), lines: [verb(1)], body: '' };
    expect(writeScreened(home, forged as unknown as ScreenedBatch, NOW)).toBeUndefined();
    expect(existsSync(spoolDir(home))).toBe(false);
    // A file a writer left unmarked stays unmarked when handed a look-alike.
    writeSpool(home, ENVELOPE, [verb(1)], NOW);
    const [file] = claimSpool(home);
    if (file === undefined) throw new Error('nothing claimed');
    expect(markScreened(file, forged as unknown as ScreenedBatch)).toEqual(file);
    expect(file.name).not.toContain('.screened.');
    // What the screen made is written marked.
    const screened = await screenBatch(
      { matcher: NO_HELD_KEYS },
      envelopeOn(undefined),
      [verb(2)],
      ms,
    );
    if (!screened.ok || screened.batch === undefined) throw new Error('the screen passed nothing');
    const name = writeScreened(home, screened.batch, NOW);
    expect(name).toMatch(/\.screened\.ndjson$/);
    expect(readdirSync(spoolDir(home))).toContain(name);
  });

  it('is what the compiler asks for: a body or a plain object does not type as a screened batch', () => {
    const typed = (batch: ScreenedBatch) => batch.body;
    // @ts-expect-error a string is no screened batch
    expect(typed('{}')).toBeUndefined();
    // @ts-expect-error a look-alike lacks the screen's private brand
    typed({ envelopeLine: '{}', lines: [], body: '' });
    // @ts-expect-error postBatch takes no unscreened body
    void postBatch(ENDPOINT, '{}', { version: '1', surface: 'cli' });
    // @ts-expect-error a queue is not made without a matcher
    expect(() => queueSink({ home, endpoint: ENDPOINT })).toThrow(TypeError);
  });
});
