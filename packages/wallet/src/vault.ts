import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ChainFamily } from '@agentpay/solana/contract';
import { base58Encode } from '@agentpay/solana/keys';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type UnlockSource, type WalletEntry, WalletError } from './api.ts';
import {
  FINGERPRINT_BYTES,
  formatEnvelope,
  IV_BYTES,
  isWalletName,
  KDF,
  KEY_BYTES,
  KEY_TYPE_OF,
  parseEnvelope,
  SALT_BYTES,
  SCRYPT_OPTIONS,
  TAG_BYTES,
  type UnlockKind,
  type VaultEnvelope,
  vaultPath,
  walletNameOf,
  walletsDir,
} from './envelope.ts';

/**
 * The vault: one sealed key per wallet under `<AGENTPAY_HOME>/wallets/` (the format is
 * `envelope.ts`'s). `Vault.load` opens the directory, sealing any `<name>.key` an earlier version
 * left there. The `.key` is kept: `KEY_COPIES_FILE` records it as
 * a plaintext copy, `status` says so, and only the owner's `wallet retire-source` removes it; a
 * load that finds it recorded does not read it again. A `.key` that cannot be sealed is reported in
 * `legacyUnread` and the rest of the vault loads. `AGENTPAY_KEY_FILE` and `AGENTPAY_PRIVATE_KEY`
 * are not the vault's.
 *
 * Reading (`list`, `get`, `active`) never unlocks. `open` asks only the unlock source the vault
 * file names. Every vault file and the directory must be owner-only (0600 and 0700), and a vault
 * is never sealed into a home inside a git worktree (a `.git` at the user's home directory itself
 * does not count).
 *
 * `retire` rotates a wallet out in favour of a successor (`SUCCESSORS_FILE` records which): the
 * retired wallet stays sealed, and `successorOf` names the one destination it still signs for.
 */

/** The wallet in use per family, under the wallets directory: `active` stays the EVM one. */
export const ACTIVE_FILE: Readonly<Record<ChainFamily, string>> = {
  evm: 'active',
  solana: 'active.solana',
};

/** A key file an earlier version wrote: `<name>.key`, 32 bytes of hex, 0600. */
export const LEGACY_KEY_SUFFIX = '.key';
const LEGACY_KEY_TEXT = /^(?:0x)?([0-9a-fA-F]{64})$/;

/**
 * `<AGENTPAY_HOME>/key-copies.json`: where else each wallet's key is, for `status`.
 * It holds paths and times only, never key material.
 */
export const KEY_COPIES_FILE = 'key-copies.json';

/** One wallet's record in `KEY_COPIES_FILE`. */
export interface KeyCopies {
  /**
   * How the key came in: `new` (`wallet new`, no other copy ever existed), `import`, `migrated`
   * (a `<name>.key` an earlier version wrote, sealed and kept), or null when only an export was
   * recorded.
   */
  made: 'new' | 'import' | 'migrated' | null;
  /**
   * The plaintext file still holding the key: the source an import kept, or the migrated
   * `<name>.key`; null once `wallet retire-source` removed it (or when there never was one).
   */
  kept_source: string | null;
  /** Each `wallet export` of it, oldest first. */
  exports: Array<{ at: string; path: string }>;
}

function isKeyCopies(value: unknown): value is KeyCopies {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v.made === null || v.made === 'new' || v.made === 'import' || v.made === 'migrated') &&
    (v.kept_source === null || typeof v.kept_source === 'string') &&
    Array.isArray(v.exports) &&
    v.exports.every(
      (e: unknown) =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as Record<string, unknown>).at === 'string' &&
        typeof (e as Record<string, unknown>).path === 'string',
    )
  );
}

/**
 * `<AGENTPAY_HOME>/wallets/successors.json`: the wallet each retired wallet was rotated out in
 * favour of (`Vault.retire`), the one destination it still signs for. Names, addresses and times
 * only, owner-only like the vault files beside it.
 */
export const SUCCESSORS_FILE = 'successors.json';

/** A retired wallet's successor, as `SUCCESSORS_FILE` records it. */
export interface Successor {
  /** The successor's wallet name. */
  name: string;
  /** Its address, as its vault file holds it. */
  address: string;
  /** ISO time the rotation was recorded: the retired wallet's `retired`. */
  at: string;
}

function isSuccessor(value: unknown): value is Successor {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.name === 'string' &&
    isWalletName(v.name) &&
    typeof v.address === 'string' &&
    typeof v.at === 'string' &&
    Object.keys(v).length === 3
  );
}

/**
 * A `<name>.key` an earlier version left that this load could not seal: it is
 * kept as it is, and `status` names it with why. Never key material.
 */
export interface LegacyKeyIssue {
  /** The wallet name its file name gives. */
  wallet: string;
  /** The `.key` file's absolute path. */
  path: string;
  why: string;
}

/** An envelope's text with `retired` left out: equal for two files that seal the same key alike. */
function sealedText(envelope: VaultEnvelope): string {
  const { retired: _retired, ...rest } = envelope;
  return formatEnvelope(rest);
}

/** Where the vault gets the unlock secret: the source to seal under, and the one to open each kind with. */
export interface VaultUnlock {
  /** The source a new vault is sealed under (the unlock step's order). */
  forSeal(): Promise<UnlockSource>;
  /** The source a vault sealed under `kind` is opened with: that source only. */
  forOpen(kind: UnlockKind): UnlockSource;
}

export interface VaultOptions {
  /** `AGENTPAY_HOME`. */
  home: string;
  unlock: VaultUnlock;
  now?: () => Date;
  /** The user's home directory, whose own `.git` does not lock the vault out. Default `os.homedir()`. */
  userHome?: string;
}

export interface SealInput {
  name: string;
  family: ChainFamily;
  /** The 32 secret key bytes: the Ed25519 seed, or the secp256k1 private key. Not kept. */
  key: Uint8Array;
  /**
   * The key's text encodings, fingerprinted under a fresh `fingerprint_key` so a scan can find
   * the key without unlocking (the import step names them). Never stored as given.
   */
  encodings?: readonly string[];
}

/** An opened wallet: its envelope and its key. The caller zeroes `key` when done with it. */
export interface OpenedWallet {
  envelope: VaultEnvelope;
  key: Uint8Array;
}

export interface GitWorktreeOptions {
  /**
   * Skip a `.git` at exactly the user's home directory (dotfiles kept in `~/.git`), still walking
   * on above it; any repository below the home directory still counts. The vault's home check sets
   * it, so a dotfiles user keeps the default `~/.agentpay`; a key file to retire does not.
   */
  ignoreUserHomeRepo?: boolean;
  /** The user's home directory. Default `os.homedir()`. */
  userHome?: string;
}

/**
 * The innermost directory at or above `path` that holds a `.git` (a repository or a worktree's
 * `.git` file), or undefined. `path` need not exist yet.
 */
export function gitWorktreeOf(path: string, options: GitWorktreeOptions = {}): string | undefined {
  const skip = options.ignoreUserHomeRepo === true ? resolve(options.userHome ?? homedir()) : null;
  let dir = resolve(path);
  for (;;) {
    if (dir !== skip && existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The address of a family's key: base58 of the Ed25519 public key, or the EVM checksum address. */
export function addressOf(family: ChainFamily, key: Uint8Array): string {
  if (key.length !== KEY_BYTES) {
    throw new WalletError('KEY_INVALID', `a ${family} key is ${KEY_BYTES} bytes`);
  }
  if (family === 'evm') {
    try {
      return privateKeyToAccount(bytesToHex(key)).address;
    } catch {
      throw new WalletError('KEY_INVALID', 'not a valid secp256k1 private key');
    }
  }
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, key]);
  try {
    const publicKey = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    return base58Encode(spki.subarray(spki.length - 32));
  } finally {
    der.fill(0);
  }
}

/** DER PKCS#8 header of a raw 32-byte Ed25519 seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function deriveKey(secret: Uint8Array, salt: Uint8Array): Promise<Buffer> {
  return new Promise((done, fail) => {
    scrypt(secret, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) =>
      error === null ? done(key) : fail(error),
    );
  });
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** A regular file group and other cannot reach; `what` names it in the refusal. */
function checkOwnerOnlyFile(path: string, stat: Stats, what: string): void {
  if (!stat.isFile()) {
    throw new WalletError('VAULT_UNSAFE', `${what} ${path} is not a regular file`);
  }
  const mode = stat.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new WalletError(
      'VAULT_UNSAFE',
      `${what} ${path} is mode 0${mode.toString(8)}: group or other can reach it; run chmod 600 ${path}`,
    );
  }
}

function sameAddress(family: ChainFamily, a: string, b: string): boolean {
  return family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `writeTemp`'s names: `.<pid>.<12 hex>.tmp`. */
const TEMP_NAME = /^\.([1-9]\d{0,9})\.[0-9a-f]{12}\.tmp$/;
/** A temp file younger than this may still be about to be linked. */
export const STALE_TEMP_MS = 60_000;

/** True when a process with this pid is running (one we may not signal still counts). */
export function pidRunning(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) !== 'ESRCH';
  }
}

/** Writes `text` to a fresh owner-only temp file beside `path`, synced, and returns its name. */
function writeTemp(path: string, text: string): string {
  const temp = join(dirname(path), `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return temp;
}

/** The text forms of an EVM key a `.key` file held, for its fingerprints. */
function evmKeyEncodings(hex: string): string[] {
  const lower = hex.toLowerCase();
  const upper = hex.toUpperCase();
  return [`0x${lower}`, lower, `0x${upper}`, upper];
}

export class Vault {
  readonly home: string;
  /** `<home>/wallets`. */
  readonly dir: string;
  /** The wallets whose `<name>.key` this load sealed into the vault. */
  readonly migrated: readonly string[];
  /** The `<name>.key` files this load could not seal, each kept, with why. */
  readonly legacyUnread: readonly LegacyKeyIssue[];
  private readonly unlock: VaultUnlock;
  private readonly now: () => Date;
  private readonly userHome: string | undefined;

  private constructor(options: VaultOptions, migrated: string[], unread: LegacyKeyIssue[]) {
    this.home = resolve(options.home);
    this.dir = walletsDir(this.home);
    this.unlock = options.unlock;
    this.now = options.now ?? (() => new Date());
    this.userHome = options.userHome;
    this.migrated = migrated;
    this.legacyUnread = unread;
  }

  /**
   * Opens the wallets directory. It first removes the temp files of seals cut short between
   * writing and linking, then seals each `<name>.key` in it into `<name>.vault.json`:
   * read under the owner-only rule, sealed, and the vault file read back from disk and
   * opened with a freshly read secret; then the `.key` is recorded as a plaintext copy kept, never
   * removed. A `.key` beside a vault file that opens to the same key (a migration cut short, or a
   * home moved since) is recorded the same way. A `.key` already recorded where it is is not read
   * again. One that cannot be read or sealed is kept, named in `legacyUnread`, and the rest loads.
   */
  static async load(options: VaultOptions): Promise<Vault> {
    const migrated: string[] = [];
    const unread: LegacyKeyIssue[] = [];
    const vault = new Vault(options, migrated, unread);
    vault.removeStaleTemps();
    await vault.migrate(migrated, unread);
    return vault;
  }

  /** Every wallet in the vault, by name, without unlocking. */
  list(): WalletEntry[] {
    const envelopes = this.envelopes();
    const inUse = {
      evm: this.activeName('evm'),
      solana: this.activeName('solana'),
    };
    return envelopes.map((e) => ({
      name: e.name,
      family: e.family,
      address: e.address,
      unlock: e.unlock,
      created_at: e.created_at,
      retired: e.retired ?? null,
      in_use: inUse[e.family] === e.name,
    }));
  }

  /** A wallet by its name or its address, without unlocking; none is `NO_WALLET`. */
  get(nameOrAddress: string): VaultEnvelope {
    if (isWalletName(nameOrAddress)) {
      const byName = this.read(nameOrAddress);
      if (byName !== undefined) return byName;
    }
    const byAddress = this.envelopes().find((e) => sameAddress(e.family, e.address, nameOrAddress));
    if (byAddress !== undefined) return byAddress;
    throw new WalletError(
      'NO_WALLET',
      `no wallet in ${this.dir} has the name or address given: agentpay wallet list shows them`,
    );
  }

  /** The family's wallet in use, or undefined when none is. */
  active(family: ChainFamily): VaultEnvelope | undefined {
    const name = this.activeName(family);
    if (name === undefined) return undefined;
    const file = join(this.dir, ACTIVE_FILE[family]);
    const envelope = this.read(name);
    if (envelope === undefined) {
      throw new WalletError(
        'NO_WALLET',
        `${file} names wallet ${name}, which is not in the vault; run agentpay wallet use <name>`,
      );
    }
    if (envelope.family !== family) {
      throw new WalletError(
        'VAULT_INVALID',
        `${file} names wallet ${name}, which is a ${envelope.family} wallet, not ${family}`,
      );
    }
    return envelope;
  }

  /** Puts a wallet (by name or address) in use for its family, here and in later sessions. */
  use(nameOrAddress: string): VaultEnvelope {
    const envelope = this.get(nameOrAddress);
    if (envelope.retired !== undefined) {
      throw new WalletError(
        'USAGE',
        `wallet ${envelope.name} was retired at ${envelope.retired} and cannot be put in use`,
      );
    }
    const file = join(this.dir, ACTIVE_FILE[envelope.family]);
    renameSync(writeTemp(file, `${envelope.name}\n`), file);
    return envelope;
  }

  /**
   * Retires a wallet in favour of its successor (the rotate step): from then on it signs nothing
   * but a transfer to that successor. Both are found by name or address; the successor must be
   * another wallet of the same family that is not retired. Answers the retired envelope.
   *
   * The successor is recorded in `SUCCESSORS_FILE` first, then the wallet's vault file is replaced
   * by one with `retired` set and every other field as it was, so the key stays sealed for late
   * claims. The replacement is read back before it is renamed over the file holding the key:
   * it must parse and seal the same key under the same salt, nonce and unlock
   * source, and the file it replaces must still be the one read. A record left by a retire cut
   * short (the record written, the file not yet replaced) is not in force and is written again.
   *
   * Retiring a wallet already retired in favour of the same successor answers it as it is; in
   * favour of another is `USAGE`.
   */
  retire(nameOrAddress: string, successorNameOrAddress: string): VaultEnvelope {
    const wallet = this.get(nameOrAddress);
    const successor = this.get(successorNameOrAddress);
    if (successor.name === wallet.name) {
      throw new WalletError('USAGE', `wallet ${wallet.name} cannot be its own successor`);
    }
    if (successor.family !== wallet.family) {
      throw new WalletError(
        'USAGE',
        `wallet ${successor.name} is a ${successor.family} wallet and cannot take over the ` +
          `${wallet.family} wallet ${wallet.name}`,
      );
    }
    if (successor.retired !== undefined) {
      throw new WalletError(
        'USAGE',
        `wallet ${successor.name} was retired at ${successor.retired} and cannot take over ${wallet.name}`,
      );
    }
    if (wallet.retired !== undefined) {
      const recorded = this.successorOf(wallet.name);
      if (recorded?.name === successor.name) return wallet;
      throw new WalletError(
        'USAGE',
        `wallet ${wallet.name} was already retired at ${wallet.retired}` +
          (recorded === undefined ? '' : `, in favour of ${recorded.name} (${recorded.address})`),
      );
    }
    const at = this.now().toISOString();
    this.writeSuccessor(wallet.name, { name: successor.name, address: successor.address, at });
    const retired: VaultEnvelope = { ...wallet, retired: at };
    this.replaceEnvelope(wallet, retired);
    return retired;
  }

  /**
   * The successor a retired wallet (by name or address) was rotated out in favour of, without
   * unlocking; undefined for a wallet that is not retired, or one retired before rotation
   * recorded a successor. A record that does not parse is `VAULT_INVALID`.
   */
  successorOf(nameOrAddress: string): Successor | undefined {
    const wallet = this.get(nameOrAddress);
    if (wallet.retired === undefined) return undefined;
    return this.readSuccessors()[wallet.name];
  }

  /** `<home>/wallets/successors.json`. */
  get successorsPath(): string {
    return join(this.dir, SUCCESSORS_FILE);
  }

  private readSuccessors(): Record<string, Successor> {
    const path = this.successorsPath;
    if (!this.checkDir()) return {};
    const stat = lstatOrUndefined(path);
    if (stat === undefined) return {};
    checkOwnerOnlyFile(path, stat, 'successor record');
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new WalletError('VAULT_INVALID', `${path} is not JSON`);
    }
    const record =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { v?: unknown; wallets?: unknown })
        : {};
    const wallets = record.wallets;
    if (record.v !== 1 || typeof wallets !== 'object' || wallets === null) {
      throw new WalletError('VAULT_INVALID', `${path} is not a v1 record of successors`);
    }
    const out: Record<string, Successor> = {};
    for (const [name, value] of Object.entries(wallets)) {
      if (!isWalletName(name) || !isSuccessor(value)) {
        throw new WalletError(
          'VAULT_INVALID',
          `${path} holds a record for ${JSON.stringify(name)} it cannot read`,
        );
      }
      out[name] = value;
    }
    return out;
  }

  /** Records `name`'s successor (temp file, renamed into place), keeping every other record. */
  private writeSuccessor(name: string, successor: Successor): void {
    this.ensureDir();
    const all = this.readSuccessors();
    all[name] = successor;
    const path = this.successorsPath;
    renameSync(writeTemp(path, `${JSON.stringify({ v: 1, wallets: all }, null, 2)}\n`), path);
  }

  /**
   * Replaces `before`'s vault file by `after`'s, which must seal the same key alike (only
   * `retired` may differ): written to a temp file, read back from disk and compared, the file in
   * place checked to still be `before`, then renamed over it. Any disagreement leaves the file as
   * it was and is `VAULT_INVALID`.
   */
  private replaceEnvelope(before: VaultEnvelope, after: VaultEnvelope): void {
    const path = vaultPath(this.home, before.name);
    const sealed = sealedText(before);
    if (after.name !== before.name || sealedText(after) !== sealed) {
      throw new WalletError(
        'VAULT_INVALID',
        `wallet ${before.name} would be rewritten with another key; ${path} was left as it was`,
      );
    }
    const temp = writeTemp(path, formatEnvelope(after));
    try {
      const stat = lstatOrUndefined(temp);
      if (stat === undefined) {
        throw new WalletError('VAULT_INVALID', `${temp} was gone before it was read back`);
      }
      checkOwnerOnlyFile(temp, stat, 'vault file');
      const back = parseEnvelope(readFileSync(temp, 'utf8'), temp);
      if (sealedText(back) !== sealed || back.retired !== after.retired) {
        throw new WalletError(
          'VAULT_INVALID',
          `the rewrite of wallet ${before.name} did not read back as written; ${path} was left as it was`,
        );
      }
      const current = this.read(before.name);
      if (current === undefined || formatEnvelope(current) !== formatEnvelope(before)) {
        throw new WalletError(
          'VAULT_INVALID',
          `${path} changed while wallet ${before.name} was being rewritten; it was left as it was`,
        );
      }
      renameSync(temp, path);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // A temp file left behind is a stale temp the next load removes; the refusal stands.
      }
      throw error;
    }
    const final = this.read(before.name);
    if (final === undefined || sealedText(final) !== sealed || final.retired !== after.retired) {
      throw new WalletError(
        'VAULT_INVALID',
        `${path} does not read back as wallet ${before.name} rewritten: check it with agentpay wallet list`,
      );
    }
  }

  /**
   * Seals a key as a new wallet: refused in a home inside a git worktree (`CONFIG`), for a name or
   * an address already in the vault (`WALLET_EXISTS`), or for a name that is not a `WALLET_NAME`.
   * The file is written owner-only under a temp name and linked into place, so a name taken
   * meanwhile is refused, never overwritten.
   *
   * Then it is read back: the file from disk, opened with the unlock secret
   * read again from its source, must give this key. If it does not, the file is removed and the
   * key sealed once more under the secret just read, and read back again; a second failure
   * removes that file too and throws, saying no wallet was made. The key is never answered as a
   * wallet that cannot be opened, and the caller still holds it (nothing here destroys it).
   */
  async seal(input: SealInput): Promise<VaultEnvelope> {
    const path = vaultPath(this.home, input.name);
    const worktree = gitWorktreeOf(this.home, {
      ignoreUserHomeRepo: true,
      userHome: this.userHome,
    });
    if (worktree !== undefined) {
      throw new WalletError(
        'CONFIG',
        `AGENTPAY_HOME ${this.home} is inside the git worktree ${worktree}: a vault is never ` +
          'sealed where it could be committed; set AGENTPAY_HOME outside it',
      );
    }
    const address = addressOf(input.family, input.key);
    this.ensureDir();
    if (lstatOrUndefined(path) !== undefined) {
      throw new WalletError(
        'WALLET_EXISTS',
        `a wallet named ${input.name} is already in ${this.dir}`,
      );
    }
    const holder = this.envelopes().find((e) => sameAddress(e.family, e.address, address));
    if (holder !== undefined) {
      throw new WalletError(
        'WALLET_EXISTS',
        `the vault already holds ${address}, as wallet ${holder.name}`,
      );
    }

    const source = await this.unlock.forSeal();
    const first = await this.writeSealed(
      input,
      address,
      source.kind,
      await source.secret({ create: true }),
    );
    const back = await this.readBack(input, source);
    if (back.ok) return first.envelope;
    this.removeWritten(path, first.ino);
    if (back.secret === undefined) {
      throw new WalletError(
        'LOCKED',
        `no wallet was made: wallet ${input.name} was sealed but could not be read back, because ` +
          `${back.why}; ${path} was removed and the key is still only in memory`,
      );
    }
    const second = await this.writeSealed(input, address, source.kind, back.secret);
    const again = await this.readBack(input, source);
    if (again.ok) return second.envelope;
    this.removeWritten(path, second.ino);
    throw new WalletError(
      again.secret === undefined ? 'LOCKED' : 'VAULT_INVALID',
      `no wallet was made: wallet ${input.name} was sealed twice and neither read back from ` +
        `${path} (${back.why}; then ${again.why}); it was removed and the key is still only in memory`,
    );
  }

  /**
   * Writes `input.key` sealed under `secret` to its vault file (temp, synced, linked: never over
   * a file) and answers the envelope and the file's inode.
   */
  private async writeSealed(
    input: SealInput,
    address: string,
    kind: UnlockKind,
    secret: Uint8Array,
  ): Promise<{ envelope: VaultEnvelope; ino: number }> {
    const path = vaultPath(this.home, input.name);
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const aesKey = await deriveKey(secret, salt);
    let ct: Buffer;
    let tag: Buffer;
    try {
      const cipher = createCipheriv('aes-256-gcm', aesKey, iv, { authTagLength: TAG_BYTES });
      ct = Buffer.concat([cipher.update(input.key), cipher.final()]);
      tag = cipher.getAuthTag();
    } finally {
      aesKey.fill(0);
    }
    const fingerprintKey = randomBytes(FINGERPRINT_BYTES);
    const envelope: VaultEnvelope = {
      v: 1,
      name: input.name,
      family: input.family,
      address,
      key_type: KEY_TYPE_OF[input.family],
      kdf: { ...KDF },
      salt: salt.toString('base64'),
      cipher: 'aes-256-gcm',
      iv: iv.toString('base64'),
      ct: ct.toString('base64'),
      tag: tag.toString('base64'),
      unlock: kind,
      fingerprint_key: fingerprintKey.toString('base64'),
      fingerprints: [...new Set(input.encodings ?? [])].map((text) =>
        createHmac('sha256', fingerprintKey).update(text, 'utf8').digest('base64'),
      ),
      created_at: this.now().toISOString(),
    };
    const temp = writeTemp(path, formatEnvelope(envelope));
    let ino: number;
    try {
      ino = lstatSync(temp).ino;
      linkSync(temp, path);
    } catch (error) {
      if (errno(error) === 'EEXIST') {
        throw new WalletError(
          'WALLET_EXISTS',
          `a wallet named ${input.name} is already in ${this.dir}`,
        );
      }
      throw error;
    } finally {
      unlinkSync(temp);
    }
    return { envelope, ino };
  }

  /**
   * Reads the sealed wallet back: the secret again from `source` (`reread`, else `forOpen` of its
   * kind), then the file from disk, opened and compared with `input.key`. Answers why not, with the
   * secret when one was read.
   */
  private async readBack(
    input: SealInput,
    source: UnlockSource,
  ): Promise<{ ok: true } | { ok: false; why: string; secret?: Uint8Array }> {
    const path = vaultPath(this.home, input.name);
    let secret: Uint8Array;
    try {
      secret =
        source.reread !== undefined
          ? await source.reread()
          : await this.unlock.forOpen(source.kind).secret({ create: false });
    } catch (error) {
      const why = error instanceof WalletError ? error.message : 'it could not be read';
      return { ok: false, why: `the secret from ${source.where} could not be read again: ${why}` };
    }
    let envelope: VaultEnvelope | undefined;
    try {
      envelope = this.read(input.name);
    } catch (error) {
      const why = error instanceof WalletError ? error.message : `${path} could not be read`;
      return { ok: false, why, secret };
    }
    if (envelope === undefined) return { ok: false, why: `${path} is gone`, secret };
    let opened: Uint8Array;
    try {
      opened = await this.decrypt(envelope, secret, source.where);
    } catch (error) {
      const why = error instanceof WalletError ? error.message : `${path} could not be opened`;
      return { ok: false, why, secret };
    }
    try {
      if (opened.length === input.key.length && timingSafeEqual(opened, input.key)) {
        return { ok: true };
      }
      return { ok: false, why: `${path} opens to another key`, secret };
    } finally {
      opened.fill(0);
    }
  }

  /** Unlinks the vault file a seal wrote, when the path still names that file. */
  private removeWritten(path: string, ino: number): void {
    if (lstatOrUndefined(path)?.ino !== ino) return;
    try {
      unlinkSync(path);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }

  /**
   * A wallet's key, by name or address, from the unlock source its vault file names and no
   * other. A missing secret, or one that does not authenticate the file, is `LOCKED`.
   */
  async open(nameOrAddress: string): Promise<OpenedWallet> {
    const envelope = this.get(nameOrAddress);
    return { envelope, key: await this.openEnvelope(envelope) };
  }

  private async openEnvelope(envelope: VaultEnvelope): Promise<Uint8Array> {
    const source = this.unlock.forOpen(envelope.unlock);
    return this.decrypt(envelope, await source.secret({ create: false }), source.where);
  }

  /** The key `envelope` seals under `secret`; `where` names the secret's source in a refusal. */
  private async decrypt(
    envelope: VaultEnvelope,
    secret: Uint8Array,
    where: string,
  ): Promise<Uint8Array> {
    const aesKey = await deriveKey(secret, Buffer.from(envelope.salt, 'base64'));
    let key: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', aesKey, Buffer.from(envelope.iv, 'base64'), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      key = Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64')), decipher.final()]);
    } catch {
      throw new WalletError(
        'LOCKED',
        `the secret from ${where} does not open wallet ${envelope.name}`,
      );
    } finally {
      aesKey.fill(0);
    }
    const out = new Uint8Array(key);
    key.fill(0);
    let address: string;
    try {
      address = addressOf(envelope.family, out);
    } catch (error) {
      out.fill(0);
      throw error;
    }
    if (!sameAddress(envelope.family, address, envelope.address)) {
      out.fill(0);
      throw new WalletError(
        'VAULT_INVALID',
        `wallet ${envelope.name} opens to a key that is not its address ${envelope.address}`,
      );
    }
    return out;
  }

  // ——— the directory ———

  /** Makes the directory (0700) and refuses one group or other can reach. */
  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.checkDir();
  }

  /** False when there is no directory; a directory group or other can reach is `VAULT_UNSAFE`. */
  private checkDir(): boolean {
    const stat = lstatOrUndefined(this.dir);
    if (stat === undefined) return false;
    if (!stat.isDirectory()) {
      throw new WalletError('VAULT_UNSAFE', `${this.dir} is not a directory`);
    }
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new WalletError(
        'VAULT_UNSAFE',
        `${this.dir} is mode 0${mode.toString(8)}: group or other can reach it; run chmod 700 ${this.dir}`,
      );
    }
    return true;
  }

  private fileNames(): string[] {
    if (!this.checkDir()) return [];
    return readdirSync(this.dir).sort();
  }

  /**
   * Removes what a seal or a `use` cut short between writing and linking left behind: a
   * `.<pid>.<rand>.tmp` that is a regular owner-only file of this user, older than
   * `STALE_TEMP_MS`, whose pid is not running. Nothing else is touched.
   */
  private removeStaleTemps(): void {
    // File times are the wall clock's, whatever `now` the vault stamps wallets with.
    const now = Date.now();
    const uid = process.getuid?.();
    for (const file of this.fileNames()) {
      const match = TEMP_NAME.exec(file);
      if (match?.[1] === undefined) continue;
      const path = join(this.dir, file);
      const stat = lstatOrUndefined(path);
      if (
        stat === undefined ||
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        (uid !== undefined && stat.uid !== uid) ||
        now - stat.mtimeMs < STALE_TEMP_MS ||
        pidRunning(Number(match[1]))
      ) {
        continue;
      }
      try {
        unlinkSync(path);
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
      }
    }
  }

  /**
   * Every vault file, parsed and checked, by name; one that is not is an error naming it, never
   * skipped.
   */
  private envelopes(): VaultEnvelope[] {
    return this.fileNames()
      .flatMap((file) => {
        const name = walletNameOf(file);
        const envelope = name === undefined ? undefined : this.read(name);
        return envelope === undefined ? [] : [envelope];
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** The vault file of `name`, or undefined when there is none. */
  private read(name: string): VaultEnvelope | undefined {
    if (!this.checkDir()) return undefined;
    const path = vaultPath(this.home, name);
    const stat = lstatOrUndefined(path);
    if (stat === undefined) return undefined;
    checkOwnerOnlyFile(path, stat, 'vault file');
    const envelope = parseEnvelope(readFileSync(path, 'utf8'), path);
    if (envelope.name !== name) {
      throw new WalletError('VAULT_INVALID', `${path} holds wallet ${envelope.name}, not ${name}`);
    }
    return envelope;
  }

  private activeName(family: ChainFamily): string | undefined {
    if (!this.checkDir()) return undefined;
    const file = join(this.dir, ACTIVE_FILE[family]);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw error;
    }
    const name = text.trim();
    if (name === '') return undefined;
    if (!isWalletName(name)) {
      throw new WalletError('VAULT_INVALID', `${file} does not hold a wallet name`);
    }
    return name;
  }

  // ——— migration ———

  private async migrate(migrated: string[], unread: LegacyKeyIssue[]): Promise<void> {
    for (const file of this.fileNames()) {
      if (!file.endsWith(LEGACY_KEY_SUFFIX)) continue;
      const name = file.slice(0, -LEGACY_KEY_SUFFIX.length);
      if (!isWalletName(name)) continue;
      const keyPath = join(this.dir, file);
      try {
        if (this.keptAlready(name, keyPath)) continue;
        if (await this.migrateOne(name, keyPath)) migrated.push(name);
      } catch (error) {
        unread.push({ wallet: name, path: keyPath, why: legacyWhy(error, keyPath) });
      }
    }
  }

  /** True when `keyPath` is already recorded as wallet `name`'s kept plaintext and the vault file is there. */
  private keptAlready(name: string, keyPath: string): boolean {
    let copies: KeyCopies | undefined;
    try {
      copies = this.copiesOf(name);
    } catch {
      // A record that does not parse: the `.key` is proved against the vault file again.
      return false;
    }
    return copies?.kept_source === keyPath && this.read(name) !== undefined;
  }

  /**
   * Seals one `<name>.key`; false when another process finished it first. The `.key` is recorded
   * as kept only once the vault file, read from disk and opened with a freshly read secret, gives
   * its key; it is never removed here.
   */
  private async migrateOne(name: string, keyPath: string): Promise<boolean> {
    const key = this.readLegacyKey(keyPath);
    if (key === undefined) return false;
    try {
      const hex = Buffer.from(key).toString('hex');
      if (this.read(name) === undefined) {
        try {
          await this.seal({ name, family: 'evm', key, encodings: evmKeyEncodings(hex) });
        } catch (error) {
          if (!(error instanceof WalletError)) throw error;
          if (error.code !== 'WALLET_EXISTS' || this.read(name) === undefined) {
            throw new WalletError(
              error.code,
              `${keyPath} was not sealed and is kept: ${error.message}`,
              { cause: error },
            );
          }
        }
      }
      // The file on disk now, whoever wrote it: never the envelope a seal held in memory.
      const envelope = this.read(name);
      if (envelope === undefined) {
        throw new WalletError(
          'VAULT_INVALID',
          `${vaultPath(this.home, name)} is gone; ${keyPath} was not sealed and is kept`,
        );
      }
      const opened = await this.openEnvelope(envelope);
      try {
        if (opened.length !== key.length || !timingSafeEqual(opened, key)) {
          throw new WalletError(
            'VAULT_INVALID',
            `${keyPath} and ${vaultPath(this.home, name)} hold different keys; ${keyPath} was not ` +
              `sealed: move it out of ${this.dir}`,
          );
        }
      } finally {
        opened.fill(0);
      }
      this.noteKept(name, keyPath);
      return true;
    } finally {
      key.fill(0);
    }
  }

  // ——— where else a key is ———

  /** `<home>/key-copies.json`. */
  get copiesPath(): string {
    return join(this.home, KEY_COPIES_FILE);
  }

  /**
   * What is known of a wallet's other copies, or undefined when nothing was recorded (a wallet
   * sealed before this record existed). A record that does not parse is `VAULT_INVALID`.
   */
  copiesOf(name: string): KeyCopies | undefined {
    return this.readCopies()[name];
  }

  /** Records how a wallet's key came in; false when the record could not be written. */
  noteMade(name: string, made: NonNullable<KeyCopies['made']>, keptSource: string | null): boolean {
    return this.updateCopies(name, () => ({ made, kept_source: keptSource, exports: [] }));
  }

  /**
   * Records a migrated `<name>.key` at `path` as a plaintext copy kept, keeping any exports on
   * record; false when the record could not be written.
   */
  noteKept(name: string, path: string): boolean {
    return this.updateCopies(name, (current) => ({
      made: current?.made ?? 'migrated',
      kept_source: path,
      exports: current?.exports ?? [],
    }));
  }

  /**
   * Records that the plaintext copy of a wallet's key is gone (`wallet retire-source`), keeping
   * the rest; false when the record could not be written.
   */
  noteSourceRetired(name: string): boolean {
    return this.updateCopies(name, (current) => ({
      made: current?.made ?? null,
      kept_source: null,
      exports: current?.exports ?? [],
    }));
  }

  /** Records an export of a wallet's key to `path`; false when the record could not be written. */
  noteExport(name: string, path: string): boolean {
    return this.updateCopies(name, (current) => ({
      made: current?.made ?? null,
      kept_source: current?.kept_source ?? null,
      exports: [...(current?.exports ?? []), { at: this.now().toISOString(), path }],
    }));
  }

  private readCopies(): Record<string, KeyCopies> {
    const path = this.copiesPath;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return {};
      throw new WalletError(
        'VAULT_INVALID',
        `${path} could not be read (${errno(error) ?? 'error'})`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new WalletError('VAULT_INVALID', `${path} is not JSON`);
    }
    const record =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { v?: unknown; wallets?: unknown })
        : {};
    const wallets = record.wallets;
    if (record.v !== 1 || typeof wallets !== 'object' || wallets === null) {
      throw new WalletError('VAULT_INVALID', `${path} is not a v1 record of key copies`);
    }
    const out: Record<string, KeyCopies> = {};
    for (const [name, value] of Object.entries(wallets)) {
      if (!isWalletName(name) || !isKeyCopies(value)) {
        throw new WalletError(
          'VAULT_INVALID',
          `${path} holds a record for ${JSON.stringify(name)} it cannot read`,
        );
      }
      out[name] = value;
    }
    return out;
  }

  /** Rewrites one wallet's record (temp file, renamed into place); never throws. */
  private updateCopies(
    name: string,
    change: (current: KeyCopies | undefined) => KeyCopies,
  ): boolean {
    try {
      const all = this.readCopies();
      all[name] = change(all[name]);
      const path = this.copiesPath;
      renameSync(writeTemp(path, `${JSON.stringify({ v: 1, wallets: all }, null, 2)}\n`), path);
      return true;
    } catch {
      return false;
    }
  }

  /** A `.key` file's bytes, read under the owner-only rule; undefined when it is gone. */
  private readLegacyKey(path: string): Uint8Array | undefined {
    const stat = lstatOrUndefined(path);
    if (stat === undefined) return undefined;
    checkOwnerOnlyFile(path, stat, 'key file');
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw error;
    }
    const match = LEGACY_KEY_TEXT.exec(text.trim());
    if (match?.[1] === undefined) {
      throw new WalletError('KEY_INVALID', `${path} does not hold a 32-byte hex private key`);
    }
    const bytes = Buffer.from(match[1], 'hex');
    const key = new Uint8Array(bytes);
    bytes.fill(0);
    return key;
  }
}

/** Why a `.key` could not be sealed, for `legacyUnread`: a `WalletError`'s words, else the errno. */
function legacyWhy(error: unknown, keyPath: string): string {
  if (error instanceof WalletError) return error.message;
  const code = errno(error);
  return `${keyPath} could not be read${code === undefined ? '' : ` (${code})`}; it is kept`;
}
