import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NODE_SWEEP_FS, type SweepFs, type SweepOptions, sweepFiles } from './sweep-files.ts';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-sweep-files-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes `files` (relative path → text) under `root` and returns `root`. */
function tree(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

/** Every `look` call in order, and the bytes of the files read whole, keyed by path. */
function reader(): {
  calls: { path: string; text: string }[];
  seen: Map<string, string>;
  look: (path: string, bytes: Buffer) => void;
} {
  const calls: { path: string; text: string }[] = [];
  const seen = new Map<string, string>();
  return {
    calls,
    seen,
    look: (path, bytes) => {
      const text = bytes.toString('latin1');
      calls.push({ path, text });
      seen.set(path, text);
    },
  };
}

function errno(code: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected, '${path}'`), { code, path });
}

/** Small sizes, so no test writes a large file: whole reads up to 16 bytes, chunks of 8. */
const NEEDLE = 'SECRET';
const CHUNK = 8;
const SMALL: SweepOptions = { maxBytes: 16, chunkBytes: CHUNK, overlap: NEEDLE.length - 1 };

/** Whether any one `look` call for `path` held `needle` whole. */
function found(calls: { path: string; text: string }[], path: string, needle: string): boolean {
  return calls.some((c) => c.path === path && c.text.includes(needle));
}

describe('sweepFiles', () => {
  it('reads every regular file under each root, nested; an excluded path is never read; a file over the cap is read in chunks', () => {
    const a = tree(join(dir, 'a'), { 'one.txt': '1', 'deep/two.txt': '2', 'keys.json': 'key' });
    const b = tree(join(dir, 'b'), { 'big.bin': 'x'.repeat(32), 'three.txt': '3' });
    const { calls, seen, look } = reader();
    const sweep = sweepFiles([a, b], look, { ...SMALL, exclude: [join(a, 'keys.json')] });
    expect(seen.get(join(a, 'one.txt'))).toBe('1');
    expect(seen.get(join(a, 'deep/two.txt'))).toBe('2');
    expect(seen.get(join(b, 'three.txt'))).toBe('3');
    expect(seen.has(join(a, 'keys.json'))).toBe(false);
    const big = calls.filter((c) => c.path === join(b, 'big.bin'));
    // 32 bytes in chunks of 8 stepping 8 - 5 = 3: starts 0, 3, ..., 24; every chunk within bounds
    expect(big.map((c) => c.text.length)).toEqual([8, 8, 8, 8, 8, 8, 8, 8, 8]);
    expect(sweep).toEqual({
      files: 4,
      read: 4,
      chunked: 1,
      skipped: [],
      vanished: [],
      roots: [
        { root: a, listed: 2, read: 2, chunked: 0, vanished: 0 },
        { root: b, listed: 2, read: 2, chunked: 1, vanished: 0 },
      ],
    });
  });

  it('finds a needle wholly inside a later chunk of a file over the cap', () => {
    const root = tree(join(dir, 'ledger'), {
      'rocksdb/000020.log': `${'a'.repeat(30)}${NEEDLE}${'b'.repeat(4)}`,
    });
    const log = join(root, 'rocksdb/000020.log');
    const { calls, look } = reader();
    const sweep = sweepFiles([root], look, SMALL);
    expect(found(calls, log, NEEDLE)).toBe(true);
    // not in the first chunk: a later read found it
    expect(calls[0]?.text.includes(NEEDLE)).toBe(false);
    expect(calls.every((c) => c.path === log && c.text.length <= CHUNK)).toBe(true);
    expect(sweep.chunked).toBe(1);
    expect(sweep.skipped).toEqual([]);
  });

  it('finds a needle straddling a chunk boundary, by the overlap the caller gives', () => {
    // bytes 6..11: the first chunk [0, 8) holds only "SE"
    const root = tree(join(dir, 'r'), { 'wal.log': `${'a'.repeat(6)}${NEEDLE}${'b'.repeat(12)}` });
    const log = join(root, 'wal.log');
    const withOverlap = reader();
    sweepFiles([root], withOverlap.look, SMALL);
    expect(found(withOverlap.calls, log, NEEDLE)).toBe(true);
    // the same file with no overlap: the boundary is real, and splits the needle
    const without = reader();
    sweepFiles([root], without.look, { ...SMALL, overlap: 0 });
    expect(found(without.calls, log, NEEDLE)).toBe(false);
  });

  it('records a file removed between two chunk reads as vanished, and walks on', () => {
    const root = tree(join(dir, 'r'), { 'wal.log': 'w'.repeat(40), 'kept.txt': 'kept' });
    const doomed = join(root, 'wal.log');
    let chunks = 0;
    const fs: SweepFs = {
      ...NODE_SWEEP_FS,
      readChunk: (path, position, length) => {
        // rocksdb drops a write-ahead log once its memtable is flushed
        if (path === doomed && ++chunks === 2) rmSync(path);
        return NODE_SWEEP_FS.readChunk(path, position, length);
      },
    };
    const { seen, look } = reader();
    const sweep = sweepFiles([root], look, { ...SMALL, fs });
    expect(seen.get(join(root, 'kept.txt'))).toBe('kept');
    expect(sweep.vanished).toEqual([doomed]);
    expect(sweep.roots).toEqual([{ root, listed: 2, read: 1, chunked: 0, vanished: 1 }]);
  });

  it('records a file that shrinks between two chunk reads as vanished', () => {
    const root = tree(join(dir, 'r'), { 'wal.log': 'w'.repeat(40) });
    const shrunk = join(root, 'wal.log');
    let chunks = 0;
    const fs: SweepFs = {
      ...NODE_SWEEP_FS,
      readChunk: (path, position, length) => {
        if (++chunks === 2) truncateSync(path, 4);
        return NODE_SWEEP_FS.readChunk(path, position, length);
      },
    };
    const sweep = sweepFiles([root], reader().look, { ...SMALL, fs });
    expect(sweep.vanished).toEqual([shrunk]);
    expect(sweep.read).toBe(0);
  });

  it('refuses an overlap that leaves a chunk no step', () => {
    const root = tree(join(dir, 'r'), { 'a.txt': 'a' });
    expect(() => sweepFiles([root], reader().look, { ...SMALL, overlap: 8 })).toThrow(RangeError);
    expect(() => sweepFiles([root], reader().look, { ...SMALL, overlap: -1 })).toThrow(RangeError);
  });

  it('records a file removed between the listing and its stat as vanished, and reads the rest', () => {
    const root = tree(join(dir, 'ledger'), { 'accounts/run/114.16': 'slot', 'kept.txt': 'kept' });
    const doomed = join(root, 'accounts/run/114.16');
    const fs: SweepFs = {
      ...NODE_SWEEP_FS,
      lstat: (path) => {
        // what solana-test-validator does to accounts/run/<slot>.<n> once the slot is done
        if (path === doomed) rmSync(path);
        return NODE_SWEEP_FS.lstat(path);
      },
    };
    const { seen, look } = reader();
    const sweep = sweepFiles([root], look, { ...SMALL, fs });
    expect([...seen.keys()]).toEqual([join(root, 'kept.txt')]);
    expect(sweep.vanished).toEqual([doomed]);
    expect(sweep.roots).toEqual([{ root, listed: 2, read: 1, chunked: 0, vanished: 1 }]);
  });

  it('records a file removed between its stat and its read as vanished', () => {
    const root = tree(join(dir, 'r'), { 'gone.txt': 'g', 'kept.txt': 'k' });
    const doomed = join(root, 'gone.txt');
    const fs: SweepFs = {
      ...NODE_SWEEP_FS,
      readFile: (path) => {
        if (path === doomed) rmSync(path);
        return NODE_SWEEP_FS.readFile(path);
      },
    };
    const { seen, look } = reader();
    const sweep = sweepFiles([root], look, { ...SMALL, fs });
    expect([...seen.keys()]).toEqual([join(root, 'kept.txt')]);
    expect(sweep.vanished).toEqual([doomed]);
    expect(sweep.read).toBe(1);
  });

  it('records a directory removed mid-walk, or replaced by a file, as vanished and walks on', () => {
    const root = tree(join(dir, 'r'), {
      'gone/inner.txt': 'i',
      'swapped/inner.txt': 's',
      'kept/inner.txt': 'k',
    });
    const fs: SweepFs = {
      ...NODE_SWEEP_FS,
      readdir: (path) => {
        const entries = NODE_SWEEP_FS.readdir(path);
        if (path === root) {
          // listed, then gone before the walk enters them
          rmSync(join(root, 'gone'), { recursive: true });
          rmSync(join(root, 'swapped'), { recursive: true });
          writeFileSync(join(root, 'swapped'), 'now a file');
        }
        return entries;
      },
    };
    const { seen, look } = reader();
    const sweep = sweepFiles([root], look, { ...SMALL, fs });
    expect([...seen.keys()]).toEqual([join(root, 'kept/inner.txt')]);
    expect([...sweep.vanished].sort()).toEqual([join(root, 'gone'), join(root, 'swapped')]);
    expect(sweep.roots).toEqual([{ root, listed: 1, read: 1, chunked: 0, vanished: 2 }]);
  });

  it('records a root that is not there as vanished, with nothing read under it', () => {
    const missing = join(dir, 'never-made');
    const sweep = sweepFiles([missing], reader().look, SMALL);
    expect(sweep.vanished).toEqual([missing]);
    expect(sweep.roots).toEqual([{ root: missing, listed: 0, read: 0, chunked: 0, vanished: 1 }]);
  });

  it('throws an EACCES from a read, a chunk read, a stat or a listing, as a sweep that cannot read a file proved nothing', () => {
    const root = tree(join(dir, 'r'), { 'locked.txt': 'l', 'locked.log': 'L'.repeat(40) });
    const locked = join(root, 'locked.txt');
    const log = join(root, 'locked.log');
    const { look } = reader();
    const deny =
      <A extends unknown[], T>(at: string, call: (path: string, ...rest: A) => T) =>
      (path: string, ...rest: A): T => {
        if (path === at) throw errno('EACCES', path);
        return call(path, ...rest);
      };
    const fs = (over: Partial<SweepFs>): SweepOptions => ({
      ...SMALL,
      fs: { ...NODE_SWEEP_FS, ...over },
    });
    expect(() =>
      sweepFiles([root], look, fs({ readFile: deny(locked, NODE_SWEEP_FS.readFile) })),
    ).toThrow(/EACCES/);
    expect(() =>
      sweepFiles([root], look, fs({ readChunk: deny(log, NODE_SWEEP_FS.readChunk) })),
    ).toThrow(/EACCES/);
    expect(() =>
      sweepFiles([root], look, fs({ lstat: deny(locked, NODE_SWEEP_FS.lstat) })),
    ).toThrow(/EACCES/);
    expect(() =>
      sweepFiles([root], look, fs({ readdir: deny(root, NODE_SWEEP_FS.readdir) })),
    ).toThrow(/EACCES/);
  });
});
