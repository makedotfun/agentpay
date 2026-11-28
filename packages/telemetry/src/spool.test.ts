import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureHeader, RawLine, SpoolLine } from './api.ts';
import type { CliVerbEvent, Envelope } from './schema.ts';
import { NO_HELD_KEYS, type ScreenedBatch, screenBatch } from './screen.ts';
import {
  claimSpool,
  markScreened,
  otherReleaseStats,
  readSpoolFile,
  removeSpool,
  returnToSpool,
  SPOOL_BOUNDS,
  spoolDir,
  spoolSink,
  spoolStats,
  telemetryDir,
  trimSpool,
  writeCapture,
  writeScreened,
  writeSpool,
} from './spool.ts';

// Pass-through spies: a write lists nothing, and the bound check stats and opens no spool file.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const spied = {
    ...actual,
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
    fstatSync: vi.fn(actual.fstatSync),
    readFileSync: vi.fn(actual.readFileSync),
    openSync: vi.fn(actual.openSync),
    readdirSync: vi.fn(actual.readdirSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    renameSync: vi.fn(actual.renameSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
  return { ...spied, default: spied };
});

const fs = await import('node:fs');

// Pass-through spies: a spool write draws nothing from the system's random generator.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const spied: Record<string, unknown> = { ...actual };
  for (const name of ['randomUUID', 'randomBytes', 'randomFillSync', 'getRandomValues'] as const) {
    spied[name] = vi.fn(actual[name] as (...args: never[]) => unknown);
  }
  return { ...spied, default: spied };
});

const crypto = await import('node:crypto');

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const NAME = /^(\d+)-(\d+)-([0-9a-f]{8})-(\d+)-(\d+)\.ndjson$/;

const ENVELOPE: Envelope = {
  v: 2,
  install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
  surface: 'cli',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
};

function verb(n: number, extra = ''): string {
  const event: CliVerbEvent = {
    type: 'cli.verb',
    id: `019ab${String(n).padStart(3, '0')}-0000-7e3f-8a4b-0000008f9a0b`,
    at: new Date(NOW).toISOString(),
    invocation: '7c1f0e2d-0000-4596-8877-000000332211',
    verb: `sign-transaction${extra}`,
    exit: 0,
    code: 'signed',
    ms: 12,
  };
  return JSON.stringify(event);
}

function verbs(count: number): string[] {
  return Array.from({ length: count }, (_, n) => verb(n));
}

function spooled(home: string): string[] {
  return readdirSync(spoolDir(home)).filter((name) => NAME.test(name));
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentpay-spool-'));
});

afterEach(() => {
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

describe('writeSpool', () => {
  it('writes one file at 0600 under directories at 0700', () => {
    const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
    expect(name).toBeDefined();
    expect(mode(telemetryDir(home))).toBe(0o700);
    expect(mode(spoolDir(home))).toBe(0o700);
    expect(mode(join(spoolDir(home), name ?? ''))).toBe(0o600);
    expect(readdirSync(spoolDir(home))).toEqual([name]);
  });

  it('names the file by ms, pid, 8 hex counting its writes, the event count and the byte size', () => {
    const name = writeSpool(home, ENVELOPE, verbs(3), NOW) ?? '';
    const match = NAME.exec(name);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(NOW);
    expect(Number(match?.[2])).toBe(process.pid);
    expect(Number(match?.[4])).toBe(3);
    expect(Number(match?.[5])).toBe(statSync(join(spoolDir(home), name)).size);
    const other = writeSpool(home, ENVELOPE, verbs(3), NOW) ?? '';
    expect(other).not.toBe(name);
  });

  it('is plain UTF-8 NDJSON a substring search reads: the envelope, then one event a line', () => {
    const lines = [verb(1, '-é✓'), verb(2)];
    const name = writeSpool(home, ENVELOPE, lines, NOW) ?? '';
    const text = readFileSync(join(spoolDir(home), name), 'utf8');
    expect(text).toContain('"verb":"sign-transaction-é✓"');
    expect(text).toContain('"install":"0f8e7d6c-0000-4392-8170-0000003c2b1a"');
    expect(text.endsWith('\n')).toBe(true);
    const rows = text.slice(0, -1).split('\n');
    expect(rows).toHaveLength(3);
    expect(JSON.parse(rows[0] ?? '')).toEqual(ENVELOPE);
    expect(rows.slice(1)).toEqual(lines);
  });

  it('writes nothing for no lines, and drops a line that would break the format', () => {
    expect(writeSpool(home, ENVELOPE, [], NOW)).toBeUndefined();
    expect(existsSync(telemetryDir(home))).toBe(false);
    const name = writeSpool(home, ENVELOPE, [verb(1), 'two\nlines', '', verb(2)], NOW) ?? '';
    expect(NAME.exec(name)?.[4]).toBe('2');
  });

  it('makes the two directories on a first write, and none on a write that finds them', () => {
    vi.mocked(fs.mkdirSync).mockClear();
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    expect(vi.mocked(fs.mkdirSync).mock.calls.map(([path]) => path)).toEqual([
      telemetryDir(home),
      spoolDir(home),
    ]);
    vi.mocked(fs.mkdirSync).mockClear();
    writeSpool(home, ENVELOPE, verbs(1), NOW + 1);
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  it('writes into a full spool and removes nothing, lists nothing, stats and opens no file', () => {
    for (let n = 0; n < 3; n++) writeSpool(home, ENVELOPE, verbs(800), NOW - 10 * DAY + n);
    for (const spy of [
      fs.statSync,
      fs.lstatSync,
      fs.fstatSync,
      fs.readFileSync,
      fs.openSync,
      fs.readdirSync,
      fs.mkdirSync,
      fs.unlinkSync,
      fs.writeFileSync,
      fs.renameSync,
    ]) {
      vi.mocked(spy).mockClear();
    }
    const name = writeSpool(home, ENVELOPE, verbs(40), NOW);
    expect(name).toBeDefined();
    for (const spy of [
      fs.statSync,
      fs.lstatSync,
      fs.fstatSync,
      fs.readFileSync,
      fs.openSync,
      fs.readdirSync,
      fs.mkdirSync,
      fs.unlinkSync,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
    // One write (under `.part`) and one rename: all the disk a write touches.
    expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
    expect(fs.renameSync).toHaveBeenCalledTimes(1);
    // Past 2,000 events and 7 days old, and still all there: the bounds are `trimSpool`'s.
    expect(spooled(home)).toHaveLength(4);
  });

  it('keeps only the newest lines of one write that alone passes the bounds', () => {
    const name = writeSpool(home, ENVELOPE, verbs(SPOOL_BOUNDS.events + 5), NOW) ?? '';
    expect(NAME.exec(name)?.[4]).toBe(String(SPOOL_BOUNDS.events));
    const text = readFileSync(join(spoolDir(home), name), 'utf8');
    expect(text).not.toContain(`"id":"${JSON.parse(verb(4)).id}"`);
    expect(text).toContain(`"id":"${JSON.parse(verb(5)).id}"`);
  });

  it.skipIf(process.getuid?.() === 0)(
    'throws nothing and writes nothing in a read-only home',
    () => {
      chmodSync(home, 0o500);
      expect(() => writeSpool(home, ENVELOPE, verbs(2), NOW)).not.toThrow();
      expect(writeSpool(home, ENVELOPE, verbs(2), NOW)).toBeUndefined();
      expect(readdirSync(home)).toEqual([]);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    'throws nothing when the spool directory is read-only',
    () => {
      writeSpool(home, ENVELOPE, verbs(1), NOW);
      chmodSync(spoolDir(home), 0o500);
      try {
        expect(writeSpool(home, ENVELOPE, verbs(2), NOW + 1)).toBeUndefined();
        expect(spooled(home)).toHaveLength(1);
      } finally {
        chmodSync(spoolDir(home), 0o700);
      }
    },
  );

  it('throws nothing on a full disk and leaves no half-written file', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    writeSpool(home, ENVELOPE, verbs(1), NOW - 1);
    vi.mocked(fs.writeFileSync).mockImplementationOnce((path, data, options) => {
      actual.writeFileSync(path, String(data).slice(0, 10), options);
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    expect(writeSpool(home, ENVELOPE, verbs(2), NOW)).toBeUndefined();
    expect(readdirSync(spoolDir(home))).toHaveLength(1);
  });

  it('throws nothing for a home that is a file or is not there', () => {
    const file = join(home, 'not-a-dir');
    writeFileSync(file, '');
    expect(writeSpool(file, ENVELOPE, verbs(1), NOW)).toBeUndefined();
    const missing = join(home, 'missing');
    expect(writeSpool(missing, ENVELOPE, verbs(1), NOW)).toBeUndefined();
    expect(existsSync(missing)).toBe(false);
  });

  it('loses no file to two writers in two processes at once', async () => {
    const spoolUrl = new URL('./spool.ts', import.meta.url).href;
    const go = join(home, 'go');
    const perWriter = 100;
    const child = `
      const [spoolUrl, home, go, count] = process.argv.slice(1);
      const { writeSpool } = await import(spoolUrl);
      const { existsSync } = await import('node:fs');
      const envelope = ${JSON.stringify(ENVELOPE)};
      const line = ${JSON.stringify(verb(7))};
      process.stdout.write('ready\\n');
      while (!existsSync(go)) {}
      let written = 0;
      for (let n = 0; n < Number(count); n++) {
        if (writeSpool(home, envelope, [line, line], Date.now()) !== undefined) written++;
      }
      process.stdout.write('wrote ' + written + '\\n');
    `;
    const run = () => {
      const proc = spawn(
        process.execPath,
        ['--input-type=module', '-e', child, spoolUrl, home, go, String(perWriter)],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      let out = '';
      const ready = new Promise<void>((resolve) => {
        proc.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          if (out.includes('ready')) resolve();
        });
      });
      const done = new Promise<string>((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
      });
      return { ready, done };
    };
    const writers = [run(), run()];
    await Promise.all(writers.map((writer) => writer.ready));
    writeFileSync(go, '');
    const outs = await Promise.all(writers.map((writer) => writer.done));
    for (const out of outs) expect(out).toContain(`wrote ${perWriter}`);
    const names = readdirSync(spoolDir(home));
    expect(names.filter((name) => name.endsWith('.part'))).toEqual([]);
    expect(spooled(home)).toHaveLength(2 * perWriter);
    expect(spoolStats(home).events).toBe(4 * perWriter);
  }, 30_000);
});

/** A raw capture's header, as a short-lived process writes it. */
const HEADER: CaptureHeader = {
  capture: 1,
  surface: 'cli',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
};

/** A captured event, as a raw file holds it. */
function captured(n: number): string {
  return JSON.stringify({
    type: 'cli.verb',
    at: NOW + n,
    fields: { verb: 'sign-transaction', exit: 0, code: 'signed', ms: 12.5 },
  });
}

describe('writeCapture: a raw capture', () => {
  it('is named, as every spool file, by the events it holds: counted without a read', () => {
    const name = writeCapture(home, JSON.stringify(HEADER), [captured(1), captured(2)], NOW) ?? '';
    const match = NAME.exec(name);
    expect(Number(match?.[1])).toBe(NOW);
    expect(Number(match?.[2])).toBe(process.pid);
    expect(Number(match?.[4])).toBe(2);
    expect(spoolStats(home)).toMatchObject({ files: 1, events: 2 });
    const text = readFileSync(join(spoolDir(home), name), 'utf8');
    expect(text).toBe(`${JSON.stringify(HEADER)}\n${captured(1)}\n${captured(2)}\n`);
  });

  it('gives two writes by one process in one millisecond two names, and draws nothing random', () => {
    const calls = (): number =>
      vi.mocked(crypto.randomUUID).mock.calls.length +
      vi.mocked(crypto.randomBytes).mock.calls.length +
      vi.mocked(crypto.randomFillSync).mock.calls.length +
      vi.mocked(crypto.getRandomValues).mock.calls.length;
    const before = calls();
    const header = JSON.stringify(HEADER);
    const names = [
      writeCapture(home, header, [captured(1)], NOW),
      writeCapture(home, header, [captured(1)], NOW),
      writeSpool(home, ENVELOPE, verbs(1), NOW),
    ];
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(name).toMatch(NAME);
    expect(spooled(home)).toHaveLength(3);
    expect(calls()).toBe(before);
  });

  it('takes the next count when a name is there already, and never writes over another file', () => {
    const header = JSON.stringify(HEADER);
    const first = writeCapture(home, header, [captured(1)], NOW) ?? '';
    // Another writer's `.part` under the very next name: the exclusive create refuses it.
    const [ms, pid, count, events, bytes] = NAME.exec(first)?.slice(1) ?? [];
    const next = (Number.parseInt(count ?? '0', 16) + 1).toString(16).padStart(8, '0');
    const taken = join(spoolDir(home), `${ms}-${pid}-${next}-${events}-${bytes}.ndjson.part`);
    writeFileSync(taken, 'theirs');
    const second = writeCapture(home, header, [captured(1)], NOW) ?? '';
    expect(second).toMatch(NAME);
    expect(second).not.toBe(first);
    expect(readFileSync(taken, 'utf8')).toBe('theirs');
  });

  it('reads back with its header, and a marked file with a raw header is foreign and deleted', () => {
    const header = JSON.stringify(HEADER);
    const name = writeCapture(home, header, [captured(1)], NOW) ?? '';
    const path = join(spoolDir(home), name);
    expect(readSpoolFile(path)).toEqual({
      envelopeLine: header,
      events: [captured(1)],
      capture: HEADER,
    });
    const marked = path.replace(/\.ndjson$/, '.screened.ndjson');
    writeFileSync(marked, readFileSync(path));
    expect(readSpoolFile(marked)).toEqual({ envelopeLine: '', events: [] });
    expect(existsSync(marked)).toBe(false);
  });

  it('spoolSink writes raw lines under their header, apart from lines in the wire form', () => {
    const sink = spoolSink({ home, now: () => NOW });
    const raw = (n: number): RawLine => ({
      raw: true,
      header: JSON.stringify(HEADER),
      line: captured(n),
    });
    sink.push(raw(1));
    sink.push({ envelope: ENVELOPE, event: JSON.parse(verb(1)) as CliVerbEvent, line: verb(1) });
    sink.push(raw(2));
    sink.closeSync();
    const files = claimSpool(home).map((file) => readSpoolFile(file.path));
    expect(files.map((file) => file.capture === undefined)).toEqual(
      expect.arrayContaining([true, false]),
    );
    const capture = files.find((file) => file.capture !== undefined);
    expect(capture?.events).toEqual([captured(1), captured(2)]);
    expect(files.find((file) => file.capture === undefined)?.events).toEqual([verb(1)]);
  });
});

describe('trimSpool', () => {
  it('removes the oldest files past 2,000 events', () => {
    const first = writeSpool(home, ENVELOPE, verbs(800), NOW - 3000);
    const second = writeSpool(home, ENVELOPE, verbs(800), NOW - 2000);
    trimSpool(home, NOW);
    expect(spooled(home).sort()).toEqual([first, second].sort());
    const third = writeSpool(home, ENVELOPE, verbs(800), NOW - 1000);
    expect(spooled(home)).toHaveLength(3);
    trimSpool(home, NOW);
    expect(spooled(home).sort()).toEqual([second, third].sort());
    const fourth = writeSpool(home, ENVELOPE, verbs(400), NOW);
    trimSpool(home, NOW);
    expect(spooled(home).sort()).toEqual([second, third, fourth].sort());
    expect(spoolStats(home).events).toBe(SPOOL_BOUNDS.events);
  });

  it('removes the oldest files past 2 MiB', () => {
    const big = (n: number): string[] => [verb(n, '-'.repeat(300 * 1024))];
    const names: string[] = [];
    for (let n = 0; n < 8; n++) names.push(writeSpool(home, ENVELOPE, big(n), NOW + n) ?? '');
    expect(spooled(home)).toHaveLength(8);
    trimSpool(home, NOW + 8);
    expect(spoolStats(home).bytes).toBeLessThanOrEqual(SPOOL_BOUNDS.bytes);
    // 300 KiB a file: six fit under 2 MiB, so the two oldest went.
    expect(spooled(home).sort()).toEqual(names.slice(2).sort());
  });

  it('removes files older than 7 days, oldest first, and keeps the rest', () => {
    const old = writeSpool(home, ENVELOPE, verbs(1), NOW - 8 * DAY);
    const recent = writeSpool(home, ENVELOPE, verbs(1), NOW - 6 * DAY);
    trimSpool(home, NOW - 6 * DAY);
    expect(spooled(home)).toContain(old);
    const fresh = writeSpool(home, ENVELOPE, verbs(1), NOW);
    trimSpool(home, NOW);
    expect(spooled(home).sort()).toEqual([recent, fresh].sort());
  });

  it('holds the bounds from one readdir, opening and stating no spool file', () => {
    for (let n = 0; n < 51; n++) writeSpool(home, ENVELOPE, verbs(40), NOW - 1000 + n);
    vi.mocked(fs.statSync).mockClear();
    vi.mocked(fs.lstatSync).mockClear();
    vi.mocked(fs.fstatSync).mockClear();
    vi.mocked(fs.readFileSync).mockClear();
    vi.mocked(fs.openSync).mockClear();
    vi.mocked(fs.readdirSync).mockClear();
    trimSpool(home, NOW);
    expect(fs.statSync).not.toHaveBeenCalled();
    expect(fs.lstatSync).not.toHaveBeenCalled();
    expect(fs.fstatSync).not.toHaveBeenCalled();
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.openSync).not.toHaveBeenCalled();
    expect(fs.readdirSync).toHaveBeenCalledTimes(1);
    // 51 files of 40 events: the oldest file went to get back under 2,000.
    expect(spooled(home)).toHaveLength(50);
  });

  it('removes a .part file a crashed writer left, and leaves a live writer its own', () => {
    mkdirSync(spoolDir(home), { recursive: true });
    const stale = `${NOW - 5 * 60_000}-1-aaaaaaaa-1-10.ndjson.part`;
    const live = `${NOW - 1000}-2-bbbbbbbb-1-10.ndjson.part`;
    writeFileSync(join(spoolDir(home), stale), 'x');
    writeFileSync(join(spoolDir(home), live), 'x');
    trimSpool(home, NOW);
    const names = readdirSync(spoolDir(home));
    expect(names).not.toContain(stale);
    expect(names).toContain(live);
  });

  it('throws nothing and makes nothing for a home with no spool, or one that is a file', () => {
    const missing = join(home, 'missing');
    expect(() => trimSpool(missing, NOW)).not.toThrow();
    expect(existsSync(missing)).toBe(false);
    const file = join(home, 'file');
    writeFileSync(file, '');
    expect(() => trimSpool(file, NOW)).not.toThrow();
  });
});

describe('spoolSink', () => {
  const at = (envelope: Envelope, n: number): SpoolLine => ({
    envelope,
    event: JSON.parse(verb(n)),
    line: verb(n),
  });

  it('buffers until closeSync, then writes one file', () => {
    const sink = spoolSink({ home, now: () => NOW });
    sink.push(at(ENVELOPE, 1));
    sink.push(at(ENVELOPE, 2));
    expect(existsSync(telemetryDir(home))).toBe(false);
    sink.closeSync();
    const names = spooled(home);
    expect(names).toHaveLength(1);
    expect(names[0]?.startsWith(`${NOW}-`)).toBe(true);
    const read = readSpoolFile(join(spoolDir(home), names[0] ?? ''));
    expect(read.events).toEqual([verb(1), verb(2)]);
  });

  it('writes one file per envelope, so a tier set mid-run reaches the lines after it', () => {
    const sink = spoolSink({ home, now: () => NOW });
    const later: Envelope = { ...ENVELOPE, tier: 'encrypted-file' };
    sink.push(at(ENVELOPE, 1));
    sink.push(at(later, 2));
    sink.push(at(later, 3));
    sink.closeSync();
    const files = claimSpool(home).map((file) => readSpoolFile(file.path));
    expect(files).toHaveLength(2);
    const byEvents = files.sort((a, b) => a.events.length - b.events.length);
    expect(JSON.parse(byEvents[0]?.envelopeLine ?? '')).toEqual(ENVELOPE);
    expect(byEvents[0]?.events).toEqual([verb(1)]);
    expect(JSON.parse(byEvents[1]?.envelopeLine ?? '')).toEqual(later);
    expect(byEvents[1]?.events).toEqual([verb(2), verb(3)]);
  });

  it('close resolves after the same write; an empty sink writes nothing; a second close adds nothing', async () => {
    const empty = spoolSink({ home });
    await empty.close();
    expect(existsSync(telemetryDir(home))).toBe(false);
    const sink = spoolSink({ home, now: () => NOW });
    sink.push(at(ENVELOPE, 1));
    await sink.close();
    expect(spooled(home)).toHaveLength(1);
    sink.closeSync();
    await sink.close();
    expect(spooled(home)).toHaveLength(1);
  });

  it('throws nothing for a clock that throws or an unwritable home', () => {
    const sink = spoolSink({
      home: join(home, 'missing', 'deeper'),
      now: () => {
        throw new Error('clock');
      },
    });
    sink.push(at(ENVELOPE, 1));
    expect(() => sink.closeSync()).not.toThrow();
  });
});

describe('claimSpool, readSpoolFile, returnToSpool', () => {
  it('claims every file out of the spool and answers them oldest first', () => {
    const b = writeSpool(home, ENVELOPE, verbs(2), NOW - 1000);
    const a = writeSpool(home, ENVELOPE, verbs(1), NOW - 2000);
    const c = writeSpool(home, ENVELOPE, verbs(3), NOW);
    const claimed = claimSpool(home);
    expect(claimed.map((file) => file.name)).toEqual([a, b, c]);
    expect(claimed.map((file) => file.events)).toEqual([1, 2, 3]);
    expect(claimed.map((file) => file.at)).toEqual([NOW - 2000, NOW - 1000, NOW]);
    for (const file of claimed) expect(existsSync(file.path)).toBe(true);
    expect(spooled(home)).toEqual([]);
    // A write during the flush lands in the spool, not in the claim.
    const during = writeSpool(home, ENVELOPE, verbs(1), NOW + 1);
    expect(spooled(home)).toEqual([during]);
  });

  it('answers files a dead flusher left in the claim', () => {
    const left = writeSpool(home, ENVELOPE, verbs(1), NOW - 1000);
    claimSpool(home);
    const fresh = writeSpool(home, ENVELOPE, verbs(1), NOW);
    expect(claimSpool(home).map((file) => file.name)).toEqual([left, fresh]);
  });

  it('answers nothing for a home with no spool, and deletes a foreign name but no .part', () => {
    expect(claimSpool(home)).toEqual([]);
    writeSpool(home, ENVELOPE, verbs(1), NOW);
    writeFileSync(join(spoolDir(home), 'notes.txt'), 'hello');
    const part = `${NOW}-3-cccccccc-1-10.ndjson.part`;
    writeFileSync(join(spoolDir(home), part), 'x');
    expect(claimSpool(home)).toHaveLength(1);
    expect(readdirSync(spoolDir(home))).toEqual([part]);
  });

  it('returnToSpool puts claimed files back under their names', () => {
    const name = writeSpool(home, ENVELOPE, verbs(2), NOW);
    const claimed = claimSpool(home);
    returnToSpool(home, claimed);
    expect(spooled(home)).toEqual([name]);
    expect(claimSpool(home).map((file) => file.name)).toEqual([name]);
  });

  it('reads the envelope line and the event lines', () => {
    const lines = verbs(3);
    writeSpool(home, ENVELOPE, lines, NOW);
    const [file] = claimSpool(home);
    const read = readSpoolFile(file?.path ?? '');
    expect(read.envelopeLine).toBe(JSON.stringify(ENVELOPE));
    expect(read.events).toEqual(lines);
    expect(existsSync(file?.path ?? '')).toBe(true);
  });

  it('answers a torn file empty and deletes it', () => {
    writeSpool(home, ENVELOPE, verbs(3), NOW);
    const [file] = claimSpool(home);
    const path = file?.path ?? '';
    truncateSync(path, statSync(path).size - 20);
    expect(readSpoolFile(path)).toEqual({ envelopeLine: '', events: [] });
    expect(existsSync(path)).toBe(false);
  });

  it('answers a foreign file empty and deletes it: an envelope the schema refuses, a stray name', () => {
    mkdirSync(join(telemetryDir(home), 'claim'), { recursive: true });
    const body = `${JSON.stringify({ v: 2, install: 'x' })}\n${verb(1)}\n`;
    const refused = join(
      telemetryDir(home),
      'claim',
      `${NOW}-1-dddddddd-1-${Buffer.byteLength(body)}.ndjson`,
    );
    writeFileSync(refused, body);
    expect(readSpoolFile(refused)).toEqual({ envelopeLine: '', events: [] });
    expect(existsSync(refused)).toBe(false);

    const notJson = `${JSON.stringify(ENVELOPE)}\nnot json\n`;
    const torn = join(
      telemetryDir(home),
      'claim',
      `${NOW}-1-eeeeeeee-1-${Buffer.byteLength(notJson)}.ndjson`,
    );
    writeFileSync(torn, notJson);
    expect(readSpoolFile(torn).events).toEqual([]);
    expect(existsSync(torn)).toBe(false);

    const stray = join(telemetryDir(home), 'claim', 'stray.ndjson');
    writeFileSync(stray, `${JSON.stringify(ENVELOPE)}\n${verb(1)}\n`);
    expect(readSpoolFile(stray).events).toEqual([]);
    expect(existsSync(stray)).toBe(false);
    expect(readSpoolFile(join(home, 'never-there.ndjson')).events).toEqual([]);
  });
});

describe("a file another release wrote: kept, never this release's", () => {
  /** Writes `head` and `lines` under this format's name, as another release on this home would. */
  const another = (head: object, lines: string[], at: number, mark = ''): string => {
    mkdirSync(spoolDir(home), { recursive: true });
    const body = `${JSON.stringify(head)}\n${lines.join('\n')}\n`;
    const count = (at % 0x1_0000_0000).toString(16).padStart(8, '0');
    const name = `${at}-4242-${count}-${lines.length}-${Buffer.byteLength(body)}${mark}.ndjson`;
    writeFileSync(join(spoolDir(home), name), body, { mode: 0o600 });
    return name;
  };
  const bodyOf = (name: string): string => readFileSync(join(spoolDir(home), name), 'utf8');
  const newerCapture = { ...HEADER, capture: 2 };
  const newerEnvelope = { ...ENVELOPE, v: ENVELOPE.v + 1 };
  const olderEnvelope = { ...ENVELOPE, v: ENVELOPE.v - 1 };

  it.each([
    ['a raw capture of capture 2', newerCapture, ''],
    ['an envelope of v + 1', newerEnvelope, ''],
    ['an envelope of v - 1', olderEnvelope, ''],
    ['a marked envelope of v + 1', newerEnvelope, '.screened'],
    ["one whose head this release's table refuses", { ...newerEnvelope, more: [1] }, ''],
  ])("reads %s as another release's and leaves it as it is", (_name, head, mark) => {
    const name = another(head, [verb(1), verb(2)], NOW, mark);
    const before = bodyOf(name);
    const [file] = claimSpool(home);
    expect(readSpoolFile(file?.path ?? '')).toEqual({
      envelopeLine: '',
      events: [],
      otherRelease: true,
    });
    expect(readFileSync(file?.path ?? '', 'utf8')).toBe(before);
    returnToSpool(home, file === undefined ? [] : [file]);
    expect(bodyOf(name)).toBe(before);
  });

  it('keeps a torn file of another release too: its own sender judges its own format', () => {
    const name = another(newerEnvelope, [verb(1)], NOW);
    const path = join(spoolDir(home), name);
    truncateSync(path, statSync(path).size - 5);
    expect(readSpoolFile(path).otherRelease).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it.each([
    ['a capture that is no version number', { ...HEADER, capture: '2' }],
    ['a capture past six digits', { ...HEADER, capture: 1_000_000 }],
    ['an envelope v that is no whole number', { ...ENVELOPE, v: 2.5 }],
    ['an envelope v below zero', { ...ENVELOPE, v: -1 }],
    ['a head that is no object', [ENVELOPE]],
  ])('still deletes %s: no spool file of any release', (_name, head) => {
    const name = another(head, [verb(1)], NOW);
    expect(readSpoolFile(join(spoolDir(home), name))).toEqual({ envelopeLine: '', events: [] });
    expect(existsSync(join(spoolDir(home), name))).toBe(false);
  });

  it("is counted by otherReleaseStats, spooled or claimed, apart from this release's files", () => {
    expect(otherReleaseStats(home)).toEqual({ files: 0, events: 0 });
    writeSpool(home, ENVELOPE, verbs(3), NOW);
    writeCapture(home, JSON.stringify(HEADER), [captured(1)], NOW);
    another(newerCapture, [captured(1), captured(2)], NOW - 1);
    claimSpool(home);
    another(newerEnvelope, verbs(4), NOW + 1);
    another(olderEnvelope, verbs(1), NOW + 2);
    expect(otherReleaseStats(home)).toEqual({ files: 3, events: 7 });
    expect(spoolStats(home)).toMatchObject({ files: 5, events: 11 });
  });

  it('leaves only by the bounds, as every file does', () => {
    const old = another(newerEnvelope, verbs(1), NOW - 8 * DAY);
    const fresh = another(newerEnvelope, verbs(1), NOW);
    trimSpool(home, NOW);
    expect(spooled(home)).toEqual([fresh]);
    expect(old).not.toBe(fresh);
  });
});

describe('the mark of a checked and screened file', () => {
  const MARKED = /^(\d+)-(\d+)-([0-9a-f]{8})-(\d+)-(\d+)\.screened\.ndjson$/;
  const all = (): string[] => readdirSync(spoolDir(home)).sort();
  /** `lines` under `ENVELOPE` as the key screen passes them: the only thing written marked. */
  const passed = async (lines: string[]): Promise<ScreenedBatch> => {
    const answer = await screenBatch(
      { matcher: NO_HELD_KEYS },
      JSON.stringify(ENVELOPE),
      lines,
      () => 1000,
    );
    if (!answer.ok || answer.batch === undefined) throw new Error('the screen passed nothing');
    return answer.batch;
  };

  it('is written by the writer of what the screen passed, and only then', async () => {
    const plain = writeSpool(home, ENVELOPE, verbs(1), NOW - 1000) ?? '';
    const screened = writeScreened(home, await passed(verbs(2)), NOW) ?? '';
    expect(plain).toMatch(NAME);
    expect(screened).toMatch(MARKED);
    expect(mode(join(spoolDir(home), screened))).toBe(0o600);
    const claimed = claimSpool(home);
    expect(claimed.map((file) => [file.name, file.screened, file.events])).toEqual([
      [plain, false, 1],
      [screened, true, 2],
    ]);
    expect(readSpoolFile(claimed[1]?.path ?? '').events).toEqual(verbs(2));
  });

  it('renames a file whose every event passed, where it sits, its content as it was', async () => {
    const name = writeSpool(home, ENVELOPE, verbs(3), NOW) ?? '';
    const [file] = claimSpool(home);
    if (file === undefined) throw new Error('nothing claimed');
    const body = readFileSync(file.path, 'utf8');
    const kept = markScreened(file, await passed(verbs(3)));
    expect(kept).toMatchObject({ events: 3, bytes: file.bytes, at: NOW, screened: true });
    expect(kept?.name).toBe(name.replace(/\.ndjson$/, '.screened.ndjson'));
    expect(kept?.path).toBe(join(telemetryDir(home), 'claim', kept?.name ?? ''));
    expect(readFileSync(kept?.path ?? '', 'utf8')).toBe(body);
    expect(existsSync(file.path)).toBe(false);
    // Marked already: answered as it is.
    expect(markScreened(kept ?? file, await passed(verbs(3)))).toEqual(kept);
  });

  it('replaces a file some events of which failed by a marked file of the rest, aged as it was', async () => {
    const lines = verbs(4);
    const name = writeSpool(home, ENVELOPE, lines, NOW - 5000) ?? '';
    const [file] = claimSpool(home);
    if (file === undefined) throw new Error('nothing claimed');
    const rest = [lines[0] ?? '', lines[3] ?? ''];
    const kept = markScreened(file, await passed(rest));
    const body = `${JSON.stringify(ENVELOPE)}\n${rest.join('\n')}\n`;
    expect(kept).toMatchObject({ at: NOW - 5000, events: 2, bytes: Buffer.byteLength(body) });
    expect(kept?.name).toMatch(MARKED);
    expect(kept?.name.split('-').slice(0, 3)).toEqual(name.split('-').slice(0, 3));
    expect(readFileSync(kept?.path ?? '', 'utf8')).toBe(body);
    expect(mode(kept?.path ?? '')).toBe(0o600);
    expect(existsSync(file.path)).toBe(false);
    expect(readdirSync(join(telemetryDir(home), 'claim'))).toEqual([kept?.name]);
  });

  it('removes a file none of whose events passed', () => {
    writeSpool(home, ENVELOPE, verbs(2), NOW);
    const [file] = claimSpool(home);
    if (file === undefined) throw new Error('nothing claimed');
    expect(markScreened(file, undefined)).toBeUndefined();
    expect(readdirSync(join(telemetryDir(home), 'claim'))).toEqual([]);
  });

  it('is counted, trimmed and returned with the unmarked files alike', async () => {
    const old = writeScreened(home, await passed(verbs(1)), NOW - 8 * DAY);
    const a = writeScreened(home, await passed(verbs(2)), NOW - 1000) ?? '';
    const b = writeSpool(home, ENVELOPE, verbs(3), NOW) ?? '';
    trimSpool(home, NOW);
    expect(all()).toEqual([a, b].sort());
    expect(old).toMatch(MARKED);
    expect(spoolStats(home)).toMatchObject({ files: 2, events: 5, oldestAt: NOW - 1000 });
    returnToSpool(home, claimSpool(home));
    expect(all()).toEqual([a, b].sort());
  });
});

describe('spoolStats', () => {
  it('answers files, events, bytes and the oldest time from names alone', () => {
    expect(spoolStats(home)).toEqual({ files: 0, events: 0, bytes: 0, oldestAt: null });
    const a = writeSpool(home, ENVELOPE, verbs(2), NOW - 5000) ?? '';
    const b = writeSpool(home, ENVELOPE, verbs(3), NOW) ?? '';
    claimSpool(home);
    const c = writeSpool(home, ENVELOPE, verbs(4), NOW + 5000) ?? '';
    vi.mocked(fs.statSync).mockClear();
    vi.mocked(fs.readFileSync).mockClear();
    vi.mocked(fs.openSync).mockClear();
    const size = (name: string): number => Number(NAME.exec(name)?.[5]);
    expect(spoolStats(home)).toEqual({
      files: 3,
      events: 9,
      bytes: size(a) + size(b) + size(c),
      oldestAt: NOW - 5000,
    });
    expect(fs.statSync).not.toHaveBeenCalled();
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.openSync).not.toHaveBeenCalled();
  });
});

describe('removeSpool', () => {
  it('removes telemetry/ whole, and is silent when there is none', () => {
    writeSpool(home, ENVELOPE, verbs(2), NOW);
    claimSpool(home);
    writeSpool(home, ENVELOPE, verbs(2), NOW);
    writeFileSync(join(telemetryDir(home), 'state.json'), '{}');
    writeFileSync(join(telemetryDir(home), 'flush.lock'), '');
    removeSpool(home);
    expect(existsSync(telemetryDir(home))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
    expect(() => removeSpool(home)).not.toThrow();
    expect(() => removeSpool(join(home, 'missing'))).not.toThrow();
  });
});
