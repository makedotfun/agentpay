// The leak sweep's walker: every regular file under the roots a surface names, every byte read.
//
// A root can be live while it is swept: solana-pay's run dir holds `solana-ledger`, which
// solana-test-validator is still writing (it makes and removes `accounts/run/<slot>.<n>` every
// slot, and rocksdb drops a write-ahead log once it is flushed). A file listed and gone by the
// time it is read, or a directory listed and gone by the time it is entered, is no leak and no
// failure: the walker records it as VANISHED and goes on. Any other error (EACCES, EIO, ...) is
// thrown, as a sweep that cannot read a file has not proved it clean.
//
// A file up to `maxBytes` is read whole. A larger one (the ledger's write-ahead log, where the
// run's transactions sit) is read in chunks of `chunkBytes`, each starting `overlap` bytes before
// the last one ended, so a needle up to `overlap + 1` bytes long that straddles a boundary is
// still whole in one chunk. Memory stays bounded whatever the file's size.

import {
  closeSync,
  type Dirent,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';

/** The file-system calls the walker makes: the seam its tests use. */
export interface SweepFs {
  readdir(dir: string): Dirent[];
  lstat(path: string): Pick<Stats, 'size'>;
  /** The whole file, for one up to `maxBytes`. */
  readFile(path: string): Buffer;
  /**
   * Up to `length` bytes from `position`, the file opened for this read alone (a file removed
   * between two chunks answers ENOENT); fewer only at the end of the file.
   */
  readChunk(path: string, position: number, length: number): Buffer;
}

export const NODE_SWEEP_FS: SweepFs = {
  readdir: (dir) => readdirSync(dir, { withFileTypes: true }),
  lstat: (path) => lstatSync(path),
  readFile: (path) => readFileSync(path),
  readChunk: (path, position, length) => {
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const n = readSync(fd, buffer, filled, length - filled, position + filled);
        if (n === 0) break;
        filled += n;
      }
      return filled === length ? buffer : buffer.subarray(0, filled);
    } finally {
      closeSync(fd);
    }
  },
};

/** A chunk's size when the caller names none. */
export const SWEEP_CHUNK_BYTES: number = 16 * 1024 * 1024;

/** Error codes that mean the path went away (or stopped being a directory) mid-walk. */
const GONE = new Set(['ENOENT', 'ENOTDIR']);
const VANISHED: unique symbol = Symbol('vanished');

export interface SweepOptions {
  /** A file up to this size is read whole; a larger one in chunks. */
  maxBytes: number;
  /** A chunk's size (default SWEEP_CHUNK_BYTES). */
  chunkBytes?: number;
  /**
   * Bytes each chunk repeats from the one before: the longest needle's length minus one, so a
   * needle across a boundary is whole in one chunk. 0 ≤ overlap < chunkBytes.
   */
  overlap: number;
  /** Exact paths left out by design (keys on purpose): never read, not counted. */
  exclude?: readonly string[];
  fs?: SweepFs;
}

/** What the walk did under one root. */
export interface RootSweep {
  root: string;
  /** Regular files listed under it, excluded ones not counted. */
  listed: number;
  /** Files whose every byte was handed to `look` (whole or in chunks). */
  read: number;
  /** Of those, the files over `maxBytes`, read in chunks. */
  chunked: number;
  /** Paths (files or directories, the root itself included) gone before they were read. */
  vanished: number;
}

export interface Sweep {
  /** Regular files listed under every root, excluded ones not counted. */
  files: number;
  /** Files whose every byte was handed to `look`. */
  read: number;
  /** Of those, the files over `maxBytes`, read in chunks. */
  chunked: number;
  /**
   * Files listed and not read for their size. Always empty since a file over `maxBytes` is read
   * in chunks; kept so a record names what it did not search, were that ever to change.
   */
  skipped: string[];
  /** Absolute paths gone (or shrunk) before they were read through. */
  vanished: string[];
  /** The same counts, root by root, in the order given. */
  roots: RootSweep[];
}

/**
 * Hands `look` the bytes of every regular file under each of `roots`, recursively (symlinks and
 * other non-regular entries are not followed): a file up to `maxBytes` in one call, a larger one
 * in one call per chunk, each with the file's path. A path that answers ENOENT or ENOTDIR to its
 * listing, stat or a read, or a file that comes up short of the size its stat gave, is recorded
 * as vanished; any other error is thrown.
 */
export function sweepFiles(
  roots: readonly string[],
  look: (path: string, bytes: Buffer) => void,
  options: SweepOptions,
): Sweep {
  const fs = options.fs ?? NODE_SWEEP_FS;
  const chunkBytes = options.chunkBytes ?? SWEEP_CHUNK_BYTES;
  const { overlap } = options;
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1)
    throw new RangeError(`chunkBytes must be a positive integer, not ${chunkBytes}`);
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkBytes)
    throw new RangeError(`overlap must be an integer in [0, ${chunkBytes}), not ${overlap}`);
  const exclude = new Set(options.exclude ?? []);
  const sweep: Sweep = { files: 0, read: 0, chunked: 0, skipped: [], vanished: [], roots: [] };

  /** Every chunk of `path`'s first `size` bytes to `look`; false when it vanished or shrank. */
  const readInChunks = (path: string, size: number): boolean => {
    for (let position = 0; ; position += chunkBytes - overlap) {
      const length = Math.min(chunkBytes, size - position);
      const bytes = attempt(() => fs.readChunk(path, position, length));
      if (bytes === VANISHED || bytes.length < length) return false;
      look(path, bytes);
      if (position + length >= size) return true;
    }
  };

  for (const root of roots) {
    const tally: RootSweep = { root, listed: 0, read: 0, chunked: 0, vanished: 0 };
    sweep.roots.push(tally);
    const gone = (path: string): void => {
      sweep.vanished.push(path);
      tally.vanished += 1;
    };

    const walk = (dir: string): void => {
      const entries = attempt(() => fs.readdir(dir));
      if (entries === VANISHED) {
        gone(dir);
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!entry.isFile() || exclude.has(path)) continue;
        tally.listed += 1;
        sweep.files += 1;
        const stat = attempt(() => fs.lstat(path));
        if (stat === VANISHED) {
          gone(path);
          continue;
        }
        if (stat.size > options.maxBytes) {
          if (!readInChunks(path, stat.size)) {
            gone(path);
            continue;
          }
          tally.chunked += 1;
          sweep.chunked += 1;
        } else {
          const bytes = attempt(() => fs.readFile(path));
          if (bytes === VANISHED) {
            gone(path);
            continue;
          }
          look(path, bytes);
        }
        tally.read += 1;
        sweep.read += 1;
      }
    };
    walk(root);
  }
  return sweep;
}

/** `call()`, or VANISHED when it answers ENOENT or ENOTDIR; any other error is rethrown. */
function attempt<T>(call: () => T): T | typeof VANISHED {
  try {
    return call();
  } catch (error) {
    if (GONE.has(String((error as NodeJS.ErrnoException)?.code))) return VANISHED;
    throw error;
  }
}
