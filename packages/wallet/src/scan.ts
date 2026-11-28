import type { Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ScanAnswer, ScanHit } from '@agentpay/solana/contract';
import { WalletError } from './api.ts';
import {
  type FindWindow,
  type FingerprintMatcher,
  LONGEST_CANDIDATE,
  loadMatcher,
} from './fingerprints.ts';

/**
 * `scan <path>...`: whether any file under the paths holds a key
 * the vault holds, in any of the shapes `fingerprints.ts` reads, found by fingerprint without
 * unlocking. The answer names files and wallet addresses, never the key, its encoding's text or
 * where in the file it is.
 *
 * Directories are walked whole, in name order. A symbolic link is never followed, so a link
 * inside a directory is passed over and a path given that is a link is refused; so are sockets,
 * devices and FIFOs given by name (inside a directory they are passed over: reading a FIFO would
 * wait forever). Files are read in chunks that overlap by more than the longest key text, so a
 * key across a chunk's edge is found, and a file's bytes are read as Latin-1, so a key's ASCII
 * text is found in a binary file too.
 *
 * A scan says `clean` only when it read everything it was given: a path where nothing is, a file
 * or directory it cannot read, and a file over the size cap are refused (`USAGE`, exit 2), never
 * passed over. A refusal names a path given by its place in the list, never its text (an
 * agent may have typed a key there); a file found under it exists and is named. With no
 * wallet in the vault every path scans clean, once it is known to be there.
 *
 * The walk, the refusals and the chunking are one, wherever the matching runs: `scan` matches in
 * this process against the vault under `home`; `scanThrough` hands each chunk to any
 * {@link ChunkMatcher}, which is how the signer socket's client (`socket.ts`) reads the files as
 * its own user and has the signer daemon match only the chunks' bytes.
 */

/** The most bytes one file may hold for a scan to read it whole: more is refused, not skipped. */
export const SCAN_MAX_FILE_BYTES: number = 64 * 1024 * 1024;

/** What a scan reads at once by default; consecutive chunks overlap by `SCAN_CHUNK_OVERLAP`. */
const CHUNK_BYTES = 1024 * 1024;
/** The characters a chunk carries over from the one before it: more than the longest key text. */
export const SCAN_CHUNK_OVERLAP: number = LONGEST_CANDIDATE + 2;

/** A held key found in a chunk: the wallet and the encoding, never the text or where it is. */
export interface ChunkHit {
  wallet: string;
  encoding: string;
}

/** What matches a scan's chunks: a vault's `FingerprintMatcher`, or the signer daemon's. */
export interface ChunkMatcher {
  /** The wallets whose keys it looks for: with none, every path that is there is clean. */
  readonly wallets: number;
  /** The held keys in one chunk, in the order they start; `window` as `FingerprintMatcher.find`. */
  find(text: string, window: FindWindow): readonly ChunkHit[] | Promise<readonly ChunkHit[]>;
}

/** Where and how a scan reads, whoever matches. */
export interface ScanWalkOptions {
  /** Files and directories, absolute or relative to `cwd`; one or more. */
  paths: readonly string[];
  /** What a relative path means; default `process.cwd()`. */
  cwd?: string;
  /** Default `SCAN_MAX_FILE_BYTES`. */
  maxFileBytes?: number;
  /** The bytes read at once (each chunk also carries the overlap); default 1 MiB. */
  chunkBytes?: number;
}

export interface ScanOptions extends ScanWalkOptions {
  /** `AGENTPAY_HOME`, whose vaults' fingerprints are looked for. */
  home: string;
  /** The fingerprints to look for; default `loadMatcher(home)`. */
  matcher?: FingerprintMatcher;
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

/** Scans the paths against the vault under `home`; every refusal is a `WalletError`. */
export async function scan(options: ScanOptions): Promise<ScanAnswer> {
  return scanThrough(options, () => options.matcher ?? loadMatcher(options.home));
}

/**
 * Scans the paths, each chunk matched by the matcher `matcherOf` gives (asked once, after the
 * list is known not to be empty and before any path is looked at). Every refusal is a
 * `WalletError`; a matcher's throw passes through as it is. Chunks are handed over one at a time,
 * in file order.
 */
export async function scanThrough(
  options: ScanWalkOptions,
  matcherOf: () => ChunkMatcher | Promise<ChunkMatcher>,
): Promise<ScanAnswer> {
  const { paths } = options;
  if (paths.length === 0) {
    throw new WalletError('USAGE', 'scan takes one or more paths');
  }
  const cwd = options.cwd ?? process.cwd();
  const max = options.maxFileBytes ?? SCAN_MAX_FILE_BYTES;
  const chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  const matcher = await matcherOf();

  // Every path is checked before any is read: one that is not there refuses the whole scan.
  const roots: Array<{ path: string; stat: Stats }> = [];
  for (const [index, given] of paths.entries()) {
    const which = `path ${index + 1} of the ${paths.length} given`;
    if (given === '') throw new WalletError('USAGE', `${which} is empty`);
    const path = resolve(cwd, given);
    let stat: Stats;
    try {
      stat = await lstat(path);
    } catch (error) {
      const code = errno(error);
      throw new WalletError(
        'USAGE',
        code === 'ENOENT' || code === 'ENOTDIR'
          ? `nothing is at ${which}`
          : `${which} cannot be reached (${code})`,
      );
    }
    if (stat.isSymbolicLink()) {
      throw new WalletError(
        'USAGE',
        `${which} is a symbolic link, which scan does not follow: give the path it points to`,
      );
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new WalletError('USAGE', `${which} is neither a file nor a directory`);
    }
    roots.push({ path, stat });
  }

  // No wallet: no key to find, so every path that is there is clean.
  if (matcher.wallets === 0) return { ok: true, clean: true, hits: [] };

  const hits: ScanHit[] = [];
  const done = new Set<string>();
  const readFile = async (path: string, stat: Stats): Promise<void> => {
    if (done.has(path)) return;
    done.add(path);
    if (stat.size > max) {
      throw new WalletError(
        'USAGE',
        `${path} is ${stat.size} bytes, more than the ${max} a scanned file may hold, so it ` +
          'cannot be called clean: scan the files beside it, or move it out of the paths given',
      );
    }
    const found = new Map<string, ScanHit>();
    for (const hit of await scanFile(path, matcher, chunkBytes)) {
      found.set(`${hit.wallet}\u0000${hit.encoding}`, { file: path, ...hit });
    }
    hits.push(...found.values());
  };
  const walk = async (dir: string): Promise<void> => {
    if (done.has(dir)) return;
    done.add(dir);
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch (error) {
      throw new WalletError(
        'USAGE',
        `the directory ${dir} could not be read (${errno(error)}), so it cannot be called clean`,
      );
    }
    for (const name of names) {
      const path = join(dir, name);
      let stat: Stats;
      try {
        stat = await lstat(path);
      } catch (error) {
        if (errno(error) === 'ENOENT') continue;
        throw new WalletError(
          'USAGE',
          `${path} could not be read (${errno(error)}), so it cannot be called clean`,
        );
      }
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) await readFile(path, stat);
    }
  };

  for (const root of roots) {
    if (root.stat.isDirectory()) await walk(root.path);
    else await readFile(root.path, root.stat);
  }
  return { ok: true, clean: hits.length === 0, hits };
}

/** The held keys in one file, by wallet and encoding (in the order first found). */
async function scanFile(
  path: string,
  matcher: ChunkMatcher,
  chunkBytes: number,
): Promise<ChunkHit[]> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    throw new WalletError(
      'USAGE',
      `${path} could not be read (${errno(error)}), so it cannot be called clean`,
    );
  }
  try {
    return await matchChunks(
      async (buffer, length) => {
        try {
          return (await handle.read(buffer, 0, length, null)).bytesRead;
        } catch (error) {
          throw new WalletError(
            'USAGE',
            `${path} could not be read (${errno(error)}), so it cannot be called clean`,
          );
        }
      },
      matcher.find.bind(matcher),
      chunkBytes,
    );
  } finally {
    await handle.close();
  }
}

/**
 * The held keys in `bytes`, a text that is no file (an MCP event on its way to telemetry), read
 * exactly as a file's bytes are: as Latin-1, in chunks of `chunkBytes` that carry the overlap, so a
 * key across a chunk's edge is found. `find` matches each chunk, one at a time and in order; its
 * throw passes through as it is.
 */
export async function scanBytes(
  bytes: Uint8Array,
  find: ChunkMatcher['find'],
  chunkBytes: number = CHUNK_BYTES,
): Promise<ChunkHit[]> {
  let offset = 0;
  return matchChunks(
    async (buffer, length) => {
      const read = Math.min(length, bytes.byteLength - offset);
      buffer.set(bytes.subarray(offset, offset + read));
      offset += read;
      return read;
    },
    find,
    chunkBytes,
  );
}

/** Reads up to `length` bytes into the start of `buffer`; 0 at the end. */
type ChunkSource = (buffer: Buffer, length: number) => Promise<number>;

/**
 * The one chunker every scan reads through: `read` until it answers 0, each chunk (with the tail
 * carried from the one before it, `SCAN_CHUNK_OVERLAP` characters) handed to `find`. The hits by
 * wallet and encoding, each once, in the order first found (a key in the overlap is found in two
 * chunks); the read buffer is zeroed after.
 */
async function matchChunks(
  read: ChunkSource,
  find: ChunkMatcher['find'],
  chunkBytes: number,
): Promise<ChunkHit[]> {
  const out = new Map<string, ChunkHit>();
  const buffer = Buffer.alloc(chunkBytes);
  try {
    let carry = '';
    let atStart = true;
    for (;;) {
      const got = await read(buffer, chunkBytes);
      const atEnd = got === 0;
      const text = carry + buffer.toString('latin1', 0, got);
      if (text !== '') {
        for (const span of await find(text, { atStart, atEnd })) {
          const at = `${span.wallet}\u0000${span.encoding}`;
          if (!out.has(at)) out.set(at, { wallet: span.wallet, encoding: span.encoding });
        }
      }
      if (atEnd) break;
      // Keep the tail: a candidate touching this chunk's end is found whole in the next.
      const keep = Math.min(SCAN_CHUNK_OVERLAP, text.length);
      atStart = atStart && keep === text.length;
      carry = text.slice(text.length - keep);
    }
  } finally {
    buffer.fill(0);
  }
  return [...out.values()];
}
