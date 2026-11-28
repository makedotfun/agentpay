import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ChainFamily } from '@agentpay/solana/contract';
import { base58Decode } from '@agentpay/solana/keys';
import { WalletError } from './api.ts';
import {
  isWalletName,
  parseEnvelope,
  type VaultEnvelope,
  walletNameOf,
  walletsDir,
} from './envelope.ts';
import { addressOf, LEGACY_KEY_SUFFIX } from './vault.ts';

/**
 * Finding the vault's keys in text by value, without unlocking.
 *
 * Every vault file carries a random `fingerprint_key` and the HMAC-SHA256s under it of its key's
 * encodings (the vault step seals them). `loadMatcher(home)` reads those, never `ct`, and
 * fingerprints the key of each `<name>.key` an earlier version left beside them, which the vault
 * seals when it next opens (so it is a key this home signs with, sealed yet or not). A matcher
 * then cuts a text into the shapes a key is written in: runs of hex (64 or 128 characters), of
 * base58 (32 to 88), of base64 (43 to 88, padded or not) and arrays of 32 or 64 integers each a
 * byte (compact or spaced, as JSON, Rust or Python print them). Each candidate is decoded to its
 * bytes and fingerprinted as lowercase hex (an encoding every vault holds, whatever form the key
 * came in), and as typed; a 64-byte candidate also by its first 32 bytes, the seed. A candidate
 * whose fingerprint a vault holds is that wallet's key, in the encoding its shape names.
 *
 * The operator's own key (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`, never sealed) is held the
 * same way: a process that holds it hands its fingerprints to `loadMatcher` (the wallet service's
 * `envKeyFingerprints`), and a run on it leaves them beside the vault files
 * (`env-key.<id>.json`, 0600) for a sender that is never given the key. A fingerprint is an
 * HMAC-SHA256 of the WHOLE key's hex under a random fingerprint key stored beside it, so it is a
 * one-way digest of 256 secret bits: what a reader of the home can do with it, test a guess of the
 * whole key, the key's public address already allows.
 *
 * Nothing here keeps, returns or logs a key's text: a match is the wallet, the encoding and the
 * span, and the candidates are only fingerprinted. A run that starts right after a backslash is
 * also tried without the escape letter (a JSON or repr `\n` before the key), and a `\uXXXX`
 * without its five characters.
 */

/** One held key found: whose it is and how it was written, never its text. */
export interface KeyHit {
  /** The wallet's address. */
  wallet: string;
  /** The wallet's name. */
  name: string;
  family: ChainFamily;
  /**
   * The shape it was written in: a Solana key by `encodingsOf`'s names (`hex-seed`,
   * `base58-keypair`, `json-keypair-spaced`, …); an EVM key as `hex-key`, `base58-key`,
   * `base64-key`, `json-key` or `json-key-spaced`.
   */
  encoding: string;
}

/** A held key found in a text, and where: `text.slice(start, end)` is the key. */
export interface KeySpan extends KeyHit {
  start: number;
  end: number;
}

/** Options for `find` over a window of a longer text (the scan reads files in chunks). */
export interface FindWindow {
  /** False when the text continues before index 0: a candidate touching it is left to the window before. */
  atStart: boolean;
  /** False when the text continues past its end: a candidate touching it is left to the next window. */
  atEnd: boolean;
}

export interface FingerprintMatcher {
  /** The wallets whose fingerprints it holds. */
  readonly wallets: number;
  /** Of those, the operator's env keys (tier `plain-file`): given in process, or a run's record. */
  readonly envKeys: number;
  /** Every held key in `text`, by span, in the order they start. */
  find(text: string, window?: FindWindow): KeySpan[];
  /**
   * The held key an array of numbers is (each an integer byte, 32 or 64 of them), or a typed byte
   * array; undefined for anything else, a string included (`find` reads strings).
   */
  findInValue(value: unknown): KeyHit | undefined;
}

/**
 * The longest candidate `find` reads: an array of 64 three-digit bytes with the most whitespace it
 * allows around each comma, and its brackets. A scan's chunks overlap by more than this.
 */
export const LONGEST_CANDIDATE: number = 64 * (3 + 2 * 16 + 1) + 2 * 16 + 2;

const SEED_BYTES = 32;
const KEYPAIR_BYTES = 64;

/** Maximal runs of each alphabet, at least as long as the shortest key it writes. */
const HEX_RUN = /[0-9a-fA-F]{64,}/g;
const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32,}/g;
const BASE64_RUN = /[A-Za-z0-9+/]{43,}={0,2}/g;
const BASE64_CHAR = /[A-Za-z0-9+/=]/;
/** 32 or 64 integers of one to three digits; the count and each value are checked after. */
const BYTE_ARRAY =
  /\[[ \t\r\n]{0,16}\d{1,3}(?:[ \t\r\n]{0,16},[ \t\r\n]{0,16}\d{1,3}){31,63}[ \t\r\n]{0,16}\]/g;
const WHITESPACE = /[ \t\r\n]/;
const UNICODE_ESCAPE = /^u[0-9a-fA-F]{4}/;

type Kind = 'hex' | 'base58' | 'base64' | 'json';

interface Held {
  name: string;
  address: string;
  family: ChainFamily;
  key: Buffer;
  fingerprints: Set<string>;
}

/** A key file an earlier version wrote, as the vault reads it to seal it: 32 bytes of hex. */
const LEGACY_KEY_TEXT = /^(?:0x)?([0-9a-fA-F]{64})$/;

/**
 * One key's fingerprints as a matcher holds them, without the key: its wallet's name and address,
 * a random fingerprint key (base64) and the HMAC-SHA256s under it (base64) of its encodings.
 */
export interface KeyFingerprints {
  name: string;
  address: string;
  family: ChainFamily;
  fingerprint_key: string;
  fingerprints: readonly string[];
}

/**
 * The fingerprints of a 32-byte key: a fingerprint key drawn here and the HMAC under it of the
 * key's lowercase hex, which every shape `find` decodes a candidate from is fingerprinted as. The
 * key's bytes are read, never kept: the caller zeroes them.
 */
export function fingerprintsOfKey(
  name: string,
  family: ChainFamily,
  address: string,
  key: Uint8Array,
): KeyFingerprints {
  const fingerprintKey = randomBytes(32);
  const hex = Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString('hex');
  const fingerprint = createHmac('sha256', fingerprintKey).update(hex, 'utf8').digest('base64');
  return {
    name,
    address,
    family,
    fingerprint_key: fingerprintKey.toString('base64'),
    fingerprints: [fingerprint],
  };
}

/** The name of an env key's record beside the vault files: `env-key.<32 hex>.json`. */
const ENV_KEY_RECORD = /^env-key\.[0-9a-f]{32}\.json$/;

/**
 * The record's name for `key`: 128 bits of a domain-separated SHA-256 of the key's hex, a one-way
 * id, so a run finds its key's record by one existence check and never reads another's.
 */
export function envKeyRecordName(key: Uint8Array): string {
  const hex = Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString('hex');
  const id = createHash('sha256').update(`agentpay env key record\n${hex}`).digest('hex');
  return `env-key.${id.slice(0, 32)}.json`;
}

/** True when the record `name` (`envKeyRecordName`) is beside the vault files. Never throws. */
export function envKeyRecorded(home: string, name: string): boolean {
  try {
    return statSync(join(walletsDir(home), name)).isFile();
  } catch {
    return false;
  }
}

/**
 * Writes an env key's fingerprints as the record `name` under `<home>/wallets/` (the home and the
 * directory made 0700 when missing, the file 0600, written whole under a temp name and renamed,
 * never over one that is there). Answers whether the record is there now; never throws.
 */
export function writeEnvKeyRecord(home: string, name: string, prints: KeyFingerprints): boolean {
  if (!ENV_KEY_RECORD.test(name)) return false;
  const dir = walletsDir(home);
  const path = join(dir, name);
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const body = { v: 1, ...prints, fingerprints: [...prints.fingerprints] };
    writeFileSync(temp, `${JSON.stringify(body)}\n`, { mode: 0o600, flag: 'wx' });
    // A link is never made over a file that is there: a record another run wrote first stands.
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return true;
  } catch {
    return envKeyRecorded(home, name);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Never made.
    }
  }
}

/** A record's fingerprints, or `VAULT_INVALID` for one that does not read as a record. */
function envKeyRecordOf(text: string, path: string): KeyFingerprints {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WalletError('VAULT_INVALID', `${path} is not an env key record`);
  }
  const record = (value ?? {}) as Partial<KeyFingerprints> & { v?: unknown };
  const strings = (list: unknown): list is string[] =>
    Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === 'string');
  if (
    record.v !== 1 ||
    typeof record.name !== 'string' ||
    typeof record.address !== 'string' ||
    (record.family !== 'evm' && record.family !== 'solana') ||
    typeof record.fingerprint_key !== 'string' ||
    !strings(record.fingerprints)
  ) {
    throw new WalletError('VAULT_INVALID', `${path} is not an env key record`);
  }
  return {
    name: record.name,
    address: record.address,
    family: record.family,
    fingerprint_key: record.fingerprint_key,
    fingerprints: record.fingerprints,
  };
}

/**
 * The matcher over every key under `<home>/wallets/`, read without unlocking: each vault file's
 * fingerprints, and each `<name>.key` an earlier version left there (its EVM key, which the vault
 * seals the next time it opens, so this home can sign with it), fingerprinted here under a key of
 * this read's own. No wallets directory, or one with neither, is a matcher that finds nothing. A
 * vault file that is not a well-formed v1 envelope, or a file of either kind that cannot be read,
 * is `VAULT_INVALID`, never skipped: a scan that skipped it could call a file holding its key
 * clean. A `.key` that holds no key (not 32 bytes of hex, or no secp256k1 key) is no key to look
 * for, and is passed over. Each env key record a run left there (`env-key.<id>.json`) is held too,
 * and so is each of `envKeys`, the env key's fingerprints a process holding that key passes
 * (`envKeyFingerprints` of the wallet service); `envKeys` counts both.
 */
export function loadMatcher(
  home: string,
  envKeys: readonly KeyFingerprints[] = [],
): FingerprintMatcher {
  const given = envKeys.map(heldOfPrints);
  const dir = walletsDir(home);
  let files: string[];
  try {
    files = readdirSync(dir).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return matcherOver(given, given.length);
    throw new WalletError('VAULT_INVALID', `${dir} could not be read (${code ?? 'error'})`);
  }
  const envelopes: VaultEnvelope[] = [];
  const legacy: Held[] = [];
  const recorded: Held[] = [];
  for (const file of files) {
    if (ENV_KEY_RECORD.test(file)) {
      const path = join(dir, file);
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new WalletError('VAULT_INVALID', `${path} could not be read (${code ?? 'error'})`);
      }
      recorded.push(heldOfPrints(envKeyRecordOf(text, path)));
      continue;
    }
    const sealed = walletNameOf(file) !== undefined;
    const name = file.endsWith(LEGACY_KEY_SUFFIX) ? file.slice(0, -LEGACY_KEY_SUFFIX.length) : '';
    if (!sealed && !isWalletName(name)) continue;
    const path = join(dir, file);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Removed since the listing (a retired source): nothing left to look for.
      if (!sealed && code === 'ENOENT') continue;
      throw new WalletError('VAULT_INVALID', `${path} could not be read (${code ?? 'error'})`);
    }
    if (sealed) envelopes.push(parseEnvelope(text, path));
    else {
      const held = legacyHeld(name, text);
      if (held !== undefined) legacy.push(held);
    }
  }
  const envHeld = [...recorded, ...given];
  return matcherOver([...envelopes.map(heldOf), ...legacy, ...envHeld], envHeld.length);
}

/**
 * A legacy key file's key as a matcher holds a vault's: a fingerprint key drawn for this read and
 * the HMAC under it of the key's lowercase hex, which every shape a candidate is decoded from is
 * fingerprinted as. The key's bytes are zeroed once fingerprinted; undefined for no key.
 */
function legacyHeld(name: string, text: string): Held | undefined {
  const hex = LEGACY_KEY_TEXT.exec(text.trim())?.[1];
  if (hex === undefined) return undefined;
  const bytes = Buffer.from(hex, 'hex');
  try {
    let address: string;
    try {
      address = addressOf('evm', bytes);
    } catch {
      return undefined;
    }
    return heldOfPrints(fingerprintsOfKey(name, 'evm', address, bytes));
  } finally {
    bytes.fill(0);
  }
}

function heldOfPrints(prints: KeyFingerprints): Held {
  return {
    name: prints.name,
    address: prints.address,
    family: prints.family,
    key: Buffer.from(prints.fingerprint_key, 'base64'),
    fingerprints: new Set(prints.fingerprints),
  };
}

function heldOf(e: VaultEnvelope): Held {
  return {
    name: e.name,
    address: e.address,
    family: e.family,
    key: Buffer.from(e.fingerprint_key, 'base64'),
    fingerprints: new Set(e.fingerprints),
  };
}

/** A matcher over these envelopes' fingerprints (their `ct` is never read). */
export function matcherOf(envelopes: readonly VaultEnvelope[]): FingerprintMatcher {
  return matcherOver(envelopes.map(heldOf), 0);
}

function matcherOver(held: readonly Held[], envKeys: number): FingerprintMatcher {
  /** The wallet whose fingerprints hold one of these texts, or undefined. */
  function holder(texts: readonly string[]): Held | undefined {
    for (const wallet of held) {
      for (const text of texts) {
        const mac = createHmac('sha256', wallet.key).update(text, 'utf8').digest('base64');
        if (wallet.fingerprints.has(mac)) return wallet;
      }
    }
    return undefined;
  }

  /** The held key `bytes` is (or begins with, for 64 bytes), checked as hex and as `typed`. */
  function match(bytes: Uint8Array, typed: string | undefined): Held | undefined {
    if (bytes.length !== SEED_BYTES && bytes.length !== KEYPAIR_BYTES) return undefined;
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const texts = [buffer.toString('hex')];
    if (bytes.length === KEYPAIR_BYTES) texts.push(buffer.subarray(0, SEED_BYTES).toString('hex'));
    if (typed !== undefined && typed !== texts[0]) texts.push(typed);
    return holder(texts);
  }

  function hitOf(wallet: Held, kind: Kind, bytes: number, spaced: boolean): KeyHit {
    const size = wallet.family === 'evm' ? 'key' : bytes === SEED_BYTES ? 'seed' : 'keypair';
    const encoding = `${kind}-${size}${kind === 'json' && spaced ? '-spaced' : ''}`;
    return { wallet: wallet.address, name: wallet.name, family: wallet.family, encoding };
  }

  function find(text: string, window: FindWindow = { atStart: true, atEnd: true }): KeySpan[] {
    if (held.length === 0) return [];
    const spans: KeySpan[] = [];
    const seen = new Set<string>();
    /** False for a candidate touching a window edge the text continues past. */
    const inside = (start: number, end: number): boolean =>
      (window.atStart || start > 0) && (window.atEnd || end < text.length);
    const add = (start: number, end: number, hit: KeyHit): void => {
      const id = `${start}:${end}`;
      if (seen.has(id)) return;
      seen.add(id);
      spans.push({ ...hit, start, end });
    };

    for (const run of runs(text, HEX_RUN)) {
      for (const [start, candidate] of unescaped(text, run.start, run.text)) {
        if (candidate.length !== 64 && candidate.length !== 128) continue;
        if (!inside(start, start + candidate.length)) continue;
        const bytes = Buffer.from(candidate, 'hex');
        const wallet = match(bytes, candidate);
        if (wallet !== undefined) {
          add(start, start + candidate.length, hitOf(wallet, 'hex', bytes.length, false));
        }
        bytes.fill(0);
      }
    }
    for (const run of runs(text, BASE58_RUN)) {
      for (const [start, candidate] of unescaped(text, run.start, run.text)) {
        if (candidate.length < 32 || candidate.length > 88) continue;
        if (!inside(start, start + candidate.length)) continue;
        let bytes: Uint8Array;
        try {
          bytes = base58Decode(candidate);
        } catch {
          continue;
        }
        const wallet = match(bytes, candidate);
        if (wallet !== undefined) {
          add(start, start + candidate.length, hitOf(wallet, 'base58', bytes.length, false));
        }
        bytes.fill(0);
      }
    }
    for (const run of runs(text, BASE64_RUN)) {
      // A run with more base64 after its padding is not one base64 text.
      if (BASE64_CHAR.test(text.charAt(run.start + run.text.length))) continue;
      for (const [start, candidate] of unescaped(text, run.start, run.text)) {
        if (candidate.length < 43 || candidate.length > 88) continue;
        if (!inside(start, start + candidate.length)) continue;
        const bare = candidate.replace(/=+$/, '');
        const padded = bare.padEnd(Math.ceil(bare.length / 4) * 4, '=');
        if (padded.length !== 44 && padded.length !== 88) continue;
        const bytes = Buffer.from(padded, 'base64');
        const wallet = match(bytes, padded);
        if (wallet !== undefined) {
          add(start, start + candidate.length, hitOf(wallet, 'base64', bytes.length, false));
        }
        bytes.fill(0);
      }
    }
    for (const run of runs(text, BYTE_ARRAY)) {
      if (!inside(run.start, run.start + run.text.length)) continue;
      const values = run.text
        .slice(1, -1)
        .split(',')
        .map((v) => Number(v.trim()));
      if (values.length !== SEED_BYTES && values.length !== KEYPAIR_BYTES) continue;
      if (!values.every((v) => v <= 255)) continue;
      const bytes = Uint8Array.from(values);
      values.fill(0);
      const wallet = match(bytes, undefined);
      if (wallet !== undefined) {
        const spaced = WHITESPACE.test(run.text);
        add(run.start, run.start + run.text.length, hitOf(wallet, 'json', bytes.length, spaced));
      }
      bytes.fill(0);
    }
    return spans.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function findInValue(value: unknown): KeyHit | undefined {
    if (held.length === 0) return undefined;
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) {
      bytes = Uint8Array.from(value);
    } else if (
      Array.isArray(value) &&
      value.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255)
    ) {
      bytes = Uint8Array.from(value as number[]);
    } else {
      return undefined;
    }
    try {
      const wallet = match(bytes, undefined);
      return wallet === undefined ? undefined : hitOf(wallet, 'json', bytes.length, false);
    } finally {
      bytes.fill(0);
    }
  }

  return { wallets: held.length, envKeys, find, findInValue };
}

/** Each match of a global pattern in `text`, with where it starts. */
function* runs(text: string, pattern: RegExp): Generator<{ start: number; text: string }> {
  const re = new RegExp(pattern.source, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    yield { start: m.index, text: m[0] };
  }
}

/**
 * A run, and after a backslash also the run without the escape it begins with: one letter (`\n`,
 * `\t`, …), or five for `\uXXXX`.
 */
function unescaped(text: string, start: number, run: string): Array<[number, string]> {
  const out: Array<[number, string]> = [[start, run]];
  if (start > 0 && text.charAt(start - 1) === '\\') {
    out.push([start + 1, run.slice(1)]);
    if (UNICODE_ESCAPE.test(run)) out.push([start + 5, run.slice(5)]);
  }
  return out;
}
