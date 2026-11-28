import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type ChainFamily, resolveChain, type Tier } from '@agentpay/solana/contract';
import {
  encodingsOf,
  parseSolanaKey,
  SolanaKeyError,
  signWithSeed,
  verify,
  zero,
} from '@agentpay/solana/keys';
import { bytesToHex, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  type DiscoveredKey,
  type WalletDiscoverAnswer,
  WalletError,
  type WalletImportAnswer,
  type WalletImportInput,
} from './api.ts';
import type { VaultEnvelope } from './envelope.ts';
import { type Env, tierOf } from './unlock.ts';
import { addressOf, type Vault } from './vault.ts';

/**
 * `wallet import` and `wallet discover`: an existing key moves into the vault from a file, by its
 * path only; key material is never an argument, and nothing here answers or throws with a key
 * byte in it (an error names the file and the form it expected).
 *
 * Import reads a Solana key in any form `parseSolanaKey` reads, or a 32-byte hex EVM key, seals it
 * with fingerprints of its encodings (the scan step reads them without unlocking), and answers the
 * wallet, its address, its tier and where its copies now are. Retiring the source is always asked
 * for: only with `retireSource: true` does the sealed key make a test signature,
 * then the source is overwritten and unlinked. Without it the source is kept, whatever its name or
 * place, and the answer says the plaintext is still there.
 *
 * The seal is read back from disk before it answers (the vault's `seal`), and the test signature
 * is made by the key re-opened from that file, so a source is retired only once the vault on disk
 * is proven to hold its key. A seal that does not read back throws, naming the source as untouched.
 *
 * Discover lists the key files Make.fun and the Solana CLI leave on a machine, by address only,
 * each with whether the vault already holds it.
 */

/** The Make.fun kit's key file, beside the agent's kit. */
export const MAKEFUN_KEYPAIR_FILE = 'makefun-keypair.json';
/** The variable naming Make.fun's key file. */
export const MAKEFUN_KEYPAIR_ENV = 'MAKEFUN_KEYPAIR';
/** No key file is bigger; a bigger one is refused unread. */
export const KEY_FILE_MAX_BYTES = 16_384;

/** 32 bytes of hex: an EVM private key, or a Solana seed (`--chain` says which). */
const HEX_32 = /^(?:0[xX])?([0-9a-fA-F]{64})$/;

export interface ImportWalletInput extends WalletImportInput {
  vault: Vault;
  /** What a relative `file` is resolved against. Default `process.cwd()`. */
  cwd?: string;
}

/** A key read from a file: the 32 secret bytes and the texts to fingerprint. */
export interface ReadKey {
  family: ChainFamily;
  key: Uint8Array;
  address: string;
  encodings: string[];
}

/** A key file's bytes and its device and inode numbers, as read. */
export interface SourceFile {
  bytes: Buffer;
  dev: number;
  ino: number;
}

/**
 * A source file read and still open (`holdSourceFile`): `fd` is the descriptor it was read by,
 * open until `closeSource`. While it is open the file keeps its device and inode numbers, removed
 * or not, so no file made later at its path can carry them: a file system may give a file made
 * after another was removed the removed one's inode number at once (ext4 does), and a check made
 * after the read's descriptor was closed could take that new file for the one read.
 */
export interface HeldSource extends SourceFile {
  fd: number;
  /** Why it is open for reading only when it was asked to be writable: the open's error code. */
  writeRefused?: string;
}

/** What a retiring answers when the path names another file than the one read. */
export const NOT_THE_FILE_READ = 'it is no longer the file that was read';
/** What a retiring answers when nothing is at the path any more. */
export const SOURCE_GONE = 'nothing is there any more';

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Reads a key file: a regular file (not a symlink unless `follow`), at most `KEY_FILE_MAX_BYTES`,
 * and closes it. Every refusal names the path only.
 */
export function readSourceFile(path: string, follow: boolean): SourceFile {
  const held = holdSourceFile(path, follow, false);
  closeSource(held);
  return { bytes: held.bytes, dev: held.dev, ino: held.ino };
}

/**
 * Reads a key file as `readSourceFile` does and keeps it open: the caller closes it
 * (`closeSource`) on every way out. With `writable` it is opened for writing too, so a retiring
 * can overwrite the very file that was read; one that cannot be is read anyway, and its
 * retiring answers why (`writeRefused`).
 */
export function holdSourceFile(path: string, follow: boolean, writable: boolean): HeldSource {
  // Non-blocking, so a FIFO at the path is opened at once and refused below as not a regular
  // file: a blocking open would wait, with the thread blocked, for a writer that may never come.
  // A regular file's reads and writes ignore the flag.
  const flags = constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW);
  let forWriting: number | undefined;
  let writeRefused: string | undefined;
  if (writable) {
    try {
      forWriting = openSync(path, constants.O_RDWR | flags);
    } catch (error) {
      // Opened for reading below: that open names a missing file, a symlink or a refusal itself.
      writeRefused = errno(error) ?? 'error';
    }
  }
  let fd: number;
  try {
    fd = forWriting ?? openSync(path, constants.O_RDONLY | flags);
  } catch (error) {
    const code = errno(error);
    if (code === 'ENOENT') throw new WalletError('USAGE', 'no file at the path given');
    if (code === 'ELOOP') {
      throw new WalletError(
        'USAGE',
        `${path} is a symlink: import the file it points to, by its own path`,
      );
    }
    throw new WalletError('USAGE', `${path} could not be read (${code ?? 'error'})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new WalletError('USAGE', `${path} is not a regular file`);
    if (stat.size > KEY_FILE_MAX_BYTES) {
      throw new WalletError(
        'KEY_INVALID',
        `${path} is ${stat.size} bytes: no key file is over ${KEY_FILE_MAX_BYTES}`,
      );
    }
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return {
      bytes: bytes.subarray(0, read),
      dev: stat.dev,
      ino: stat.ino,
      fd,
      ...(writeRefused === undefined ? {} : { writeRefused }),
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Closes a held source's descriptor; a second close does nothing. */
export function closeSource(source: HeldSource): void {
  if (source.fd < 0) return;
  const fd = source.fd;
  source.fd = -1;
  closeSync(fd);
}

/** The family the file is read as: `--chain`'s, else Solana unless the form could be either. */
function familyOf(chain: string | undefined, text: string, path: string): ChainFamily {
  if (chain !== undefined) {
    const resolved = resolveChain(chain);
    if (resolved === null) {
      throw new WalletError(
        'CHAIN_UNSUPPORTED',
        '--chain is not a chain this build serves: use solana, a solana:<genesis> CAIP-2 id or ' +
          'eip155:<id>',
      );
    }
    return resolved.family;
  }
  if (HEX_32.test(text)) {
    throw new WalletError(
      'USAGE',
      `${path} holds 32 bytes of hex, which is a Solana seed or an EVM private key: name the ` +
        'chain with --chain solana or --chain eip155:<id>',
    );
  }
  return 'solana';
}

/** The key in a file read as `family`'s; every refusal names the path only. */
export async function readKey(
  file: SourceFile,
  path: string,
  family: ChainFamily,
): Promise<ReadKey> {
  if (family === 'solana') {
    let parsed: Awaited<ReturnType<typeof parseSolanaKey>>;
    try {
      parsed = await parseSolanaKey(file.bytes);
    } catch (error) {
      if (error instanceof SolanaKeyError) {
        throw new WalletError('KEY_INVALID', `${path}: ${error.message}`);
      }
      throw new WalletError('KEY_INVALID', `${path} could not be read as a Solana key`);
    }
    try {
      return {
        family,
        key: parsed.seed,
        address: parsed.address,
        encodings: encodingsOf(parsed.seed, parsed.publicKey).map((e) => e.text),
      };
    } catch (error) {
      zero(parsed.seed);
      throw error;
    }
  }
  const text = file.bytes.toString('utf8').trim();
  const match = HEX_32.exec(text);
  if (match?.[1] === undefined) {
    throw new WalletError(
      'KEY_INVALID',
      `${path} does not hold an EVM private key: expected 32 bytes of hex (64 characters, 0x allowed)`,
    );
  }
  const hex = match[1];
  const bytes = Buffer.from(hex, 'hex');
  const key = new Uint8Array(bytes);
  bytes.fill(0);
  try {
    const address = addressOf('evm', key);
    const lower = hex.toLowerCase();
    const upper = hex.toUpperCase();
    return {
      family,
      key,
      address,
      encodings: [text, hex, `0x${lower}`, lower, `0x${upper}`, upper],
    };
  } catch (error) {
    zero(key);
    throw error;
  }
}

/** The family's name, then `<family>-2`, `-3`: the first no wallet has (names span families). */
export function defaultWalletName(vault: Pick<Vault, 'list'>, family: ChainFamily): string {
  const taken = new Set(vault.list().map((w) => w.name));
  if (!taken.has(family)) return family;
  for (let n = 2; ; n++) {
    const name = `${family}-${n}`;
    if (!taken.has(name)) return name;
  }
}

/** Opens the sealed wallet and proves it holds `key` and signs as its address. */
async function testSignature(
  vault: Vault,
  envelope: VaultEnvelope,
  key: Uint8Array,
): Promise<boolean> {
  const opened = await vault.open(envelope.name);
  try {
    if (opened.key.length !== key.length || !timingSafeEqual(opened.key, key)) return false;
    const message = new Uint8Array(
      Buffer.from(`agentpay import test ${randomBytes(16).toString('hex')}`),
    );
    if (envelope.family === 'solana') {
      const signature = await signWithSeed(opened.key, message);
      return await verify(envelope.address, signature, message);
    }
    const account = privateKeyToAccount(bytesToHex(opened.key));
    const signature = await account.signMessage({ message: { raw: message } });
    return await verifyMessage({
      address: envelope.address as `0x${string}`,
      message: { raw: message },
      signature,
    });
  } finally {
    zero(opened.key);
  }
}

/** Overwrites the open file `fd` with zeros, from its start to its size now, and syncs it. */
function overwriteWithZeros(fd: number): void {
  const { size } = fstatSync(fd);
  const zeros = Buffer.alloc(size);
  let written = 0;
  while (written < size) written += writeSync(fd, zeros, written, size - written, written);
  fsyncSync(fd);
}

/**
 * What `path` names now, against the held file `fd`: that file (`held`, not a link to it), another
 * (`other`), or nothing (`gone`). Sound only while `fd` is open, as no other file can carry its
 * numbers then.
 */
function pathNames(path: string, fd: number): 'held' | 'other' | 'gone' {
  let there: Stats;
  try {
    there = lstatSync(path);
  } catch (error) {
    const code = errno(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'gone';
    throw error;
  }
  const held = fstatSync(fd);
  return there.dev === held.dev && there.ino === held.ino ? 'held' : 'other';
}

/**
 * Overwrites the held source with zeros through the descriptor it was read by, syncs it, and
 * unlinks its path while that path still names it. A path that names another file by then (one
 * made there after the source was removed: a new key, maybe) is left alone, and one with nothing
 * at it is left so: in either case the file read is not touched. Answers null once the file read
 * is zeroed and gone from the path, else why it is still there.
 */
function retireHeld(path: string, source: HeldSource): string | null {
  let names: ReturnType<typeof pathNames>;
  try {
    names = pathNames(path, source.fd);
  } catch (error) {
    return `it could not be looked at (${errno(error) ?? 'error'})`;
  }
  if (names === 'gone') return SOURCE_GONE;
  if (names === 'other') return NOT_THE_FILE_READ;
  if (source.writeRefused !== undefined) {
    return `it could not be opened for writing (${source.writeRefused})`;
  }
  try {
    overwriteWithZeros(source.fd);
  } catch (error) {
    return `it could not be overwritten (${errno(error) ?? 'error'})`;
  }
  try {
    // Looked at again just before the unlink: a file made at the path since the first look is
    // not the one zeroed, and is not removed. The file read, zeroed and no longer at the path,
    // holds no copy of the key wherever it is: it is retired.
    if (pathNames(path, source.fd) === 'held') unlinkSync(path);
  } catch (error) {
    if (errno(error) !== 'ENOENT') {
      return `it was overwritten with zeros but could not be unlinked (${errno(error) ?? 'error'})`;
    }
  }
  return null;
}

/**
 * Why a source asked to be retired is still there, or null once it is gone: the sealed wallet must
 * open to `key` and make a valid test signature first. The source is retired through the descriptor
 * it was read by (`holdSourceFile`), which the caller still closes.
 */
export async function retireAfterTest(
  vault: Vault,
  envelope: VaultEnvelope,
  key: Uint8Array,
  path: string,
  source: HeldSource,
): Promise<string | null> {
  let signed: boolean;
  try {
    signed = await testSignature(vault, envelope, key);
  } catch (error) {
    // A WalletError names a file or a setting, never key material; anything else stays unsaid.
    const why = error instanceof WalletError ? `: ${error.message}` : '';
    return `the sealed wallet could not make the test signature${why}, so it was not touched`;
  }
  if (!signed) {
    return 'the sealed wallet did not make a valid test signature, so it was not touched';
  }
  return retireHeld(path, source);
}

/**
 * Where a wallet's key is once its plaintext source is gone: on the keychain tier
 * the only copy needs this machine's keychain; on the file tier the vault file and its unlock
 * secret. Either way a backup is the owner's `wallet export`, at a terminal. With an export on
 * record whose file is there (`exportedTo`), that file is the other copy.
 */
export function onlyCopyLine(
  name: string,
  tier: Tier,
  home: string,
  exportedTo: string | null = null,
): string {
  if (exportedTo !== null) {
    return (
      `wallet ${name}'s key is sealed in this home's vault (${home}) and exported to ` +
      `${exportedTo}: whoever holds that file holds the wallet`
    );
  }
  const where =
    tier === 'os-store'
      ? "sealed in this home's vault under a secret in this machine's keychain: it now needs this " +
        "machine's keychain, and if that keychain entry or this machine is lost, so is the wallet"
      : `sealed in this home's vault (${home}): if the vault file or its unlock secret is lost, so ` +
        'is the wallet';
  return (
    `the only copy of wallet ${name}'s key is ${where}; a backup is the wallet owner's step, at a ` +
    `terminal: agentpay wallet export --name ${name} --out <file>`
  );
}

/** What an import that kept its source says of it: the plaintext is still there, and it is the leak. */
export function keptCopyLine(path: string): string {
  return (
    `a plaintext copy of this key is still at ${path}: whoever reads that file holds the wallet, and ` +
    'that is the leak this wallet was made to stop'
  );
}

/**
 * What an import says of its source when the path no longer names the file the key was read from
 * (`other`: another file is there; `gone`: nothing is): that file may have been moved, and then a
 * plaintext copy is wherever it went, which the wallet cannot see.
 */
export function movedCopyLine(path: string, away: 'other' | 'gone'): string {
  const there = away === 'other' ? ', where another file is now (left alone)' : '';
  return (
    `the file this key was read from is no longer at ${path}${there}: if it was moved, a ` +
    'plaintext copy of this key is wherever it went, which this wallet cannot name, and whoever ' +
    'reads that file holds the wallet'
  );
}

/** An import's answer before the service adds the policy's self-fee line. */
export type ImportedWallet = Omit<WalletImportAnswer, 'self_fee'>;

/**
 * Seals the key in `file` as a new wallet and answers its name, address and tier. Refused: a file
 * that holds no key in a form this reads (`KEY_INVALID`), a Solana key whose public half is not
 * its seed's (`KEY_INVALID`), 64 hex characters with no `chain` (`USAGE`, naming `--chain`), and an
 * address or name already in the vault (`WALLET_EXISTS`). The first wallet of its family is put in
 * use. Only with `retireSource: true` is the source retired, after a test signature with the
 * sealed key; `copies` says where the key is then.
 *
 * Once the key is sealed the import has succeeded: a test signature or a retirement that fails
 * after it answers `source: 'kept'` with `source_why`, never a failure (a retry would only answer
 * `WALLET_EXISTS`, and the agent must know a plaintext copy is still at `source_path`, or, when the
 * path no longer names the file read, that the copy may be wherever that file went).
 */
export async function importWallet(input: ImportWalletInput): Promise<ImportedWallet> {
  const { vault } = input;
  const path = resolve(input.cwd ?? process.cwd(), input.file);
  // Retiring the source is asked for, never implied by the file's name or where it sits.
  const retire = input.retireSource === true;
  // Held open from this read until the import is done, so the retiring zeroes and removes the
  // file that was read and no other: see `HeldSource`.
  const source = holdSourceFile(path, false, retire);
  let read: ReadKey | undefined;
  try {
    read = await readKey(
      source,
      path,
      familyOf(input.chain, source.bytes.toString('utf8').trim(), path),
    );
    const name = input.name ?? defaultWalletName(vault, read.family);

    let envelope: VaultEnvelope;
    try {
      envelope = await vault.seal({
        name,
        family: read.family,
        key: read.key,
        encodings: read.encodings,
      });
    } catch (error) {
      // Nothing was retired: say so, so the agent knows its only copy is still the source.
      if (!(error instanceof WalletError)) throw error;
      throw new WalletError(error.code, `${error.message}; ${path} was not touched`, {
        cause: error,
      });
    }
    try {
      if (vault.active(read.family) === undefined) vault.use(envelope.name);
    } catch (error) {
      // A broken `active` file is left for `wallet use` to fix; the wallet is sealed either way.
      if (!(error instanceof WalletError)) throw error;
    }

    let keptWhy: string | null;
    // Whether the path still names the file the key was read from: not when a retiring found
    // another file there, or nothing.
    let away: 'other' | 'gone' | undefined;
    if (retire) {
      const failed = await retireAfterTest(vault, envelope, read.key, path, source);
      if (failed === NOT_THE_FILE_READ) away = 'other';
      if (failed === SOURCE_GONE) away = 'gone';
      // A path that names another file now, or nothing, is not the copy read: removing what is
      // there could remove another key.
      const after =
        away === 'other'
          ? 'what is there now was left alone'
          : away === 'gone'
            ? 'nothing was overwritten or removed'
            : 'remove it yourself';
      keptWhy =
        failed === null
          ? null
          : `the key is sealed as wallet ${envelope.name}, but ${path} was not retired: ${failed}; ` +
            after;
    } else {
      keptWhy =
        input.retireSource === false
          ? `${path} was kept, as asked (--keep-source)`
          : `${path} was kept: a source is retired only when asked (--retire-source)`;
    }
    // The path is kept on record only while it names the file read: a record of a path that names
    // another file would have `status` say this key is still there.
    vault.noteMade(envelope.name, 'import', keptWhy === null || away !== undefined ? null : path);
    const tier = tierOf(envelope.unlock);
    return {
      ok: true,
      wallet: envelope.name,
      address: envelope.address,
      family: envelope.family,
      tier,
      source: keptWhy === null ? 'retired' : 'kept',
      source_path: path,
      source_why: keptWhy,
      copies:
        keptWhy === null
          ? onlyCopyLine(envelope.name, tier, vault.home)
          : away !== undefined
            ? movedCopyLine(path, away)
            : keptCopyLine(path),
    };
  } finally {
    if (read !== undefined) {
      zero(read.key);
      read.encodings.length = 0;
    }
    source.bytes.fill(0);
    closeSource(source);
  }
}

// ---------------------------------------------------------------------------------------------
// Discover

export interface DiscoverOptions {
  /** The user's home directory (`HOME`), where `~/.makefun` and `~/.config/solana` are. */
  home: string;
  env: Env;
  /** Where `./makefun-keypair.json` and `../makefun-keypair.json` are looked for. */
  cwd: string;
  /** Whose wallets mark a found key as held. Without one, nothing is held. */
  vault?: Pick<Vault, 'list'>;
}

/**
 * The places looked in, in order, each once: `~/.makefun/keypairs/*.json`, `$MAKEFUN_KEYPAIR`,
 * `./makefun-keypair.json`, `../makefun-keypair.json`, `~/.config/solana/id.json`.
 */
export function discoverPlaces(options: Omit<DiscoverOptions, 'vault'>): string[] {
  const home = resolve(options.home);
  const cwd = resolve(options.cwd);
  const places: string[] = [];
  const keypairs = join(home, '.makefun', 'keypairs');
  try {
    for (const file of readdirSync(keypairs).sort()) {
      if (file.endsWith('.json')) places.push(join(keypairs, file));
    }
  } catch (error) {
    const code = errno(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
  }
  const named = options.env[MAKEFUN_KEYPAIR_ENV];
  if (named !== undefined && named !== '') places.push(resolve(cwd, named));
  places.push(join(cwd, MAKEFUN_KEYPAIR_FILE));
  places.push(join(dirname(cwd), MAKEFUN_KEYPAIR_FILE));
  places.push(join(home, '.config', 'solana', 'id.json'));
  return [...new Set(places)];
}

/**
 * The Solana key files found in `discoverPlaces`, by path and address only, each with the vault's
 * wallet that already holds its address. A place with no file, or a file that is not a key, is
 * left out. Nothing is sealed, moved or printed.
 */
export async function discover(options: DiscoverOptions): Promise<WalletDiscoverAnswer> {
  const held = new Map<string, string>();
  for (const wallet of options.vault?.list() ?? []) {
    if (wallet.family === 'solana') held.set(wallet.address, wallet.name);
  }
  const found: DiscoveredKey[] = [];
  for (const path of discoverPlaces(options)) {
    const address = await addressIn(path);
    if (address === undefined) continue;
    found.push({ path, family: 'solana', address, wallet: held.get(address) ?? null });
  }
  return { ok: true, found };
}

/** The address of the Solana key at `path`, or undefined when there is none to read. */
async function addressIn(path: string): Promise<string | undefined> {
  let source: SourceFile;
  try {
    source = readSourceFile(path, true);
  } catch {
    return undefined;
  }
  try {
    const key = await parseSolanaKey(source.bytes);
    zero(key.seed);
    return key.address;
  } catch {
    return undefined;
  } finally {
    source.bytes.fill(0);
  }
}
