import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { type HijackBound, hijackBoundOf, type Tier } from '@agentpay/solana/contract';
import { withFileLock } from '@agentpay/telemetry/file-lock';
import { type UnlockSource, type UnlockSourceInfo, WalletError } from './api.ts';
import type { UnlockKind } from './envelope.ts';
import { waitOutside } from './sync-wait.ts';
import {
  type KeyringOp,
  moduleUrl,
  napiKeyringUrl,
  runKeyringChild,
} from './unlock/keyring-child.ts';
import { gitWorktreeOf, type VaultUnlock } from './vault.ts';

/**
 * Where a vault's unlock secret comes from (the same OS user; the OS store when it
 * answers, else the encrypted file). Nothing here ever prompts: `wallet new` works with no TTY.
 *
 * At seal the first that applies is used: `AGENTPAY_PASSPHRASE_FD`, `AGENTPAY_PASSPHRASE_FILE`,
 * the OS store (`@napi-rs/keyring`, when it answers inside `OS_STORE_TIMEOUT_MS`), else
 * `<AGENTPAY_HOME>/unlock`. `AGENTPAY_UNLOCK=os-store|file` forces one. The vault file records
 * which kind it was sealed with and an open asks that kind only: a missing secret is `LOCKED`
 * naming it, never a new one.
 *
 * The first secret of a home is written under `<home>/unlock.lock` (opened `wx`,
 * removed after), on the store and the file alike, and a process that finds a secret there uses
 * it, so two first seals never end under two secrets. Every call into `@napi-rs/keyring` runs in a
 * child process killed at the timeout (`unlock/keyring-child.ts`), so a store that blocks the
 * thread falls through to the file in `OS_STORE_TIMEOUT_MS`.
 *
 * The OS store's entry is named by a random id kept in the home
 * (`<home>/keychain-id`, written once under the same lock as the first secret), never by the home's
 * path, so a home that is moved or restored on the same machine still opens.
 */

/** The variables this reads, by role. */
export const UNLOCK_ENV = {
  /** A file descriptor (3 or above) to read the passphrase from, to its end. */
  FD: 'AGENTPAY_PASSPHRASE_FD',
  /** A 0600 file outside any git worktree holding the passphrase. */
  FILE: 'AGENTPAY_PASSPHRASE_FILE',
  /** `os-store` or `file`: the one source to seal under. */
  FORCE: 'AGENTPAY_UNLOCK',
} as const;

/** The operator's own plaintext key, tier `plain-file`; never a vault's. */
export const ENV_KEY = {
  FILE: 'AGENTPAY_KEY_FILE',
  INLINE: 'AGENTPAY_PRIVATE_KEY',
} as const;

/** `<AGENTPAY_HOME>/unlock`: the file tier's secret. */
export const UNLOCK_FILE = 'unlock';
/** `<AGENTPAY_HOME>/unlock.lock`: held while a home's first secret is written. */
export const UNLOCK_LOCK = 'unlock.lock';
/** The OS store's service name. */
export const KEYRING_SERVICE = 'agentpay';
/**
 * `<AGENTPAY_HOME>/keychain-id`: the account the home's OS store entry is under,
 * `agentpay-` and 32 hex characters, made once and never rewritten. Not a secret.
 */
export const KEYCHAIN_ID_FILE = 'keychain-id';
const KEYCHAIN_ID_TEXT = /^agentpay-[0-9a-f]{32}$/;
/** How long one call into the OS store has (its child is killed then) before it counts as not answering. */
export const OS_STORE_TIMEOUT_MS = 2_000;
/** The random secret the OS store and the unlock file hold. */
export const SECRET_BYTES = 32;
/** How long a first write waits for another process's lock before it is `LOCKED`. */
export const LOCK_WAIT_MS = 10_000;
/**
 * A lock judged by its age (one naming no pid, another host's, or text naming nobody) older than
 * this is a holder's that died; no holder keeps it past its store's timeout. A lock naming a pid of
 * this host is judged by that pid alone.
 */
export const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 20;

export type Env = Readonly<Record<string, string | undefined>>;

/** The part of `@napi-rs/keyring` this uses: its promise-based entry. */
export interface KeyringEntry {
  setPassword(password: string, signal?: AbortSignal | null): Promise<void>;
  getPassword(signal?: AbortSignal | null): Promise<string | null>;
}

export interface KeyringModule {
  AsyncEntry: new (service: string, username: string) => KeyringEntry;
}

export interface UnlockOptions {
  /** `AGENTPAY_HOME`. */
  home: string;
  env: Env;
  /**
   * An OS store held in this process, for tests that stand one in memory (never the real store):
   * set, it is asked directly and no child is started. Production leaves it unset.
   */
  keyring?: () => Promise<KeyringModule>;
  /**
   * The module the keychain child imports, as a path or a `file:` URL. Default `@napi-rs/keyring`
   * (an optional dependency; absent means the store does not answer). Tests point it at a
   * stand-in, never the real store.
   */
  keyringModule?: string;
  /** Default `OS_STORE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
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

/** A passphrase's bytes: one trailing newline (LF or CRLF) dropped, nothing else touched. */
function passphraseBytes(raw: Buffer): Uint8Array {
  let end = raw.length;
  if (end > 0 && raw[end - 1] === 0x0a) {
    end--;
    if (end > 0 && raw[end - 1] === 0x0d) end--;
  }
  const bytes = new Uint8Array(raw.subarray(0, end));
  raw.fill(0);
  return bytes;
}

// ——— the first-write lock ———

/**
 * Runs `task` holding `<home>/unlock.lock` (`@agentpay/telemetry/file-lock`: made `wx`,
 * owner-only, naming this pid and host, removed after while it is still this one). A lock naming a pid of this host is held
 * for as long as that pid runs, however old; a gone pid's is broken at once; `LOCK_STALE_MS` judges
 * only a lock naming no pid, another host's, or text naming nobody. A lock that names a lone pid is
 * an earlier release's and is read as this host's. A wait of `waitMs` (`LOCK_WAIT_MS`; only a
 * shorter one is taken, which a test passes) is `LOCKED` naming the lock file and the pid and host
 * it names.
 */
export async function withFirstWriteLock<T>(
  home: string,
  task: () => Promise<T>,
  waitMs: number = LOCK_WAIT_MS,
): Promise<T> {
  if (!Number.isInteger(waitMs) || waitMs <= 0 || waitMs > LOCK_WAIT_MS) {
    throw new RangeError(
      `waitMs ${waitMs} is no whole number of milliseconds from 1 to ${LOCK_WAIT_MS}`,
    );
  }
  const dir = resolve(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, UNLOCK_LOCK);
  return withFileLock(
    path,
    {
      staleMs: LOCK_STALE_MS,
      barePid: true,
      waitMs,
      pollMs: LOCK_POLL_MS,
      refuse: ({ words }) =>
        new WalletError(
          'LOCKED',
          `the lock on this home's first unlock secret, ${path}, has been held for over ` +
            `${waitMs} ms ${words}`,
        ),
    },
    task,
  );
}

// ——— the sources ———

/**
 * `AGENTPAY_PASSPHRASE_FD`, else `AGENTPAY_PASSPHRASE_FILE`. The descriptor is read once, to its
 * end, and kept for the life of the source (it cannot be read twice); the file is read each time
 * it is asked. Passphrases are never made: with neither set, an open is `LOCKED` naming both.
 */
export function passphraseSource(env: Env): UnlockSource {
  const fdText = nonEmpty(env[UNLOCK_ENV.FD]);
  const file = nonEmpty(env[UNLOCK_ENV.FILE]);
  let fromFd: Uint8Array | undefined;
  const where =
    fdText !== undefined
      ? `fd ${fdText}`
      : file !== undefined
        ? resolve(file)
        : `${UNLOCK_ENV.FD} or ${UNLOCK_ENV.FILE}`;
  const read = async (): Promise<Uint8Array> => {
    if (fdText !== undefined) {
      fromFd ??= readPassphraseFd(fdText);
      return fromFd;
    }
    if (file !== undefined) return readPassphraseFile(resolve(file));
    throw new WalletError(
      'LOCKED',
      `this wallet was sealed with a passphrase: set ${UNLOCK_ENV.FD} or ${UNLOCK_ENV.FILE}`,
    );
  };
  return { kind: 'passphrase', where, secret: read, reread: read };
}

function readPassphraseFd(text: string): Uint8Array {
  if (!/^\d{1,9}$/.test(text) || Number(text) < 3) {
    throw new WalletError(
      'CONFIG',
      `${UNLOCK_ENV.FD} must be a file descriptor of 3 or above, not ${JSON.stringify(text)}`,
    );
  }
  let raw: Buffer;
  try {
    // A pipe whose writer holds it open blocks this read until it closes, maybe never: a wait on
    // another process, which a signal must still be able to end (`waitOutside`).
    raw = waitOutside(() => readFileSync(Number(text)));
  } catch (error) {
    throw new WalletError(
      'LOCKED',
      `${UNLOCK_ENV.FD} ${text} could not be read: ${(error as Error).message}`,
    );
  }
  const bytes = passphraseBytes(raw);
  if (bytes.length === 0) {
    throw new WalletError('LOCKED', `${UNLOCK_ENV.FD} ${text} gave an empty passphrase`);
  }
  return bytes;
}

function readPassphraseFile(path: string): Uint8Array {
  const stat = lstatOrUndefined(path);
  if (stat === undefined) {
    throw new WalletError('LOCKED', `${UNLOCK_ENV.FILE} ${path} does not exist`);
  }
  if (!stat.isFile()) {
    throw new WalletError('CONFIG', `${UNLOCK_ENV.FILE} ${path} is not a regular file`);
  }
  const mode = stat.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new WalletError(
      'CONFIG',
      `${UNLOCK_ENV.FILE} ${path} is mode 0${mode.toString(8)}: group or other can reach it; ` +
        `run chmod 600 ${path}`,
    );
  }
  const worktree = gitWorktreeOf(path);
  if (worktree !== undefined) {
    throw new WalletError(
      'CONFIG',
      `${UNLOCK_ENV.FILE} ${path} is inside the git worktree ${worktree}; move it out`,
    );
  }
  const bytes = passphraseBytes(readFileSync(path));
  if (bytes.length === 0) {
    throw new WalletError('LOCKED', `${UNLOCK_ENV.FILE} ${path} is empty`);
  }
  return bytes;
}

/**
 * `<home>/unlock`: 32 random bytes as one base64 line, 0600, made on first use under the home's
 * lock, never rewritten.
 */
export function unlockFileSource(home: string): UnlockSource {
  const dir = resolve(home);
  const path = join(dir, UNLOCK_FILE);
  const secret = async ({ create }: { create: boolean }): Promise<Uint8Array> => {
    const existing = readUnlockFile(path);
    if (existing !== undefined) return existing;
    if (!create) {
      throw new WalletError(
        'LOCKED',
        `${path} does not exist: it held the secret this wallet was sealed with`,
      );
    }
    return withFirstWriteLock(dir, async () => {
      // Made by another process while this one waited: that one is the secret.
      const made = readUnlockFile(path);
      if (made !== undefined) return made;
      return writeUnlockFile(dir, path);
    });
  };
  return {
    kind: 'file',
    where: path,
    secret,
    reread: () => secret({ create: false }),
  };
}

/** Writes a fresh secret to `path` (temp file, synced, linked: never over one). */
function writeUnlockFile(dir: string, path: string): Uint8Array {
  const fresh = randomBytes(SECRET_BYTES);
  const temp = join(dir, `.${UNLOCK_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, `${fresh.toString('base64')}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, path);
  } catch (error) {
    fresh.fill(0);
    if (errno(error) !== 'EEXIST') throw error;
    // A process that took no lock (an older version) made it meanwhile: that one is the secret.
    const made = readUnlockFile(path);
    if (made === undefined) throw error;
    return made;
  } finally {
    unlinkSync(temp);
  }
  const bytes = new Uint8Array(fresh);
  fresh.fill(0);
  return bytes;
}

function readUnlockFile(path: string): Uint8Array | undefined {
  const stat = lstatOrUndefined(path);
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw new WalletError('VAULT_UNSAFE', `${path} is not a regular file`);
  const mode = stat.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new WalletError(
      'VAULT_UNSAFE',
      `${path} is mode 0${mode.toString(8)}: group or other can reach it; run chmod 600 ${path}`,
    );
  }
  const text = readFileSync(path, 'utf8').trim();
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== SECRET_BYTES || bytes.toString('base64') !== text) {
    bytes.fill(0);
    throw new WalletError('LOCKED', `${path} does not hold a ${SECRET_BYTES}-byte base64 secret`);
  }
  const out = new Uint8Array(bytes);
  bytes.fill(0);
  return out;
}

/** The OS store did not answer: an absent module, `EPERM`, a timeout, or any other refusal. */
class StoreSilent extends Error {}

/**
 * One call into the OS store under `account`: the entry's secret (null when it holds none);
 * throws `StoreSilent`.
 */
type AskStore = (op: KeyringOp, account: string) => Promise<Uint8Array | null>;

/**
 * The home's keychain id, from `path`; undefined when there is none. One that is not a regular file
 * holding an id is `LOCKED`, naming the file.
 */
function readKeychainId(path: string): string | undefined {
  const stat = lstatOrUndefined(path);
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw new WalletError('LOCKED', `${path} is not a regular file`);
  const text = readFileSync(path, 'utf8').trim();
  if (!KEYCHAIN_ID_TEXT.test(text)) {
    throw new WalletError(
      'LOCKED',
      `${path} does not hold a keychain id: it names the OS store entry this home's wallets are sealed under`,
    );
  }
  return text;
}

/** Writes a fresh keychain id to `path` (temp file, synced, linked: never over one) and answers it. */
function writeKeychainId(dir: string, path: string): string {
  const id = `agentpay-${randomBytes(16).toString('hex')}`;
  const temp = join(
    dir,
    `.${KEYCHAIN_ID_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, `${id}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, path);
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
    // Made meanwhile by a process that took no lock: that one names the entry.
    const made = readKeychainId(path);
    if (made === undefined) throw error;
    return made;
  } finally {
    unlinkSync(temp);
  }
  return id;
}

/**
 * The OS store: 32 random bytes (base64) under service `agentpay`, one entry per home, its account
 * the id in `<home>/keychain-id`, so a moved or restored home still finds it. With
 * `create`, under the home's lock, a missing id is made and a missing entry is made, set and read
 * back (an id made by a call whose store did not answer is removed again); without it, a missing
 * id or entry, or a store that does not answer inside the timeout, is `LOCKED` naming the store.
 */
export function osStoreSource(options: UnlockOptions): UnlockSource {
  const home = resolve(options.home);
  const idPath = join(home, KEYCHAIN_ID_FILE);
  const timeoutMs = options.timeoutMs ?? OS_STORE_TIMEOUT_MS;
  const whereOf = (account: string): string =>
    `the OS store (service ${KEYRING_SERVICE}, account ${account})`;
  const ask: AskStore =
    options.keyring !== undefined
      ? inProcessStore(options.keyring, timeoutMs)
      : childStore(options.keyringModule, timeoutMs);
  const asked = async (op: KeyringOp, account: string): Promise<Uint8Array | null> => {
    try {
      return await ask(op, account);
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError(
        'LOCKED',
        `${whereOf(account)} did not answer: ${(error as Error).message}`,
      );
    }
  };
  const held = (found: Uint8Array | null, account: string): Uint8Array => {
    if (found === null) {
      throw new WalletError(
        'LOCKED',
        `${whereOf(account)} holds no secret: it held the one this wallet was sealed with`,
      );
    }
    return found;
  };
  const secret = async ({ create }: { create: boolean }): Promise<Uint8Array> => {
    if (create) {
      return withFirstWriteLock(home, async () => {
        const existing = readKeychainId(idPath);
        const account = existing ?? writeKeychainId(home, idPath);
        try {
          return held(await asked('ensure', account), account);
        } catch (error) {
          // Nothing was sealed under an id this call made: the home keeps no trace of a store that
          // did not answer.
          if (existing === undefined) {
            try {
              unlinkSync(idPath);
            } catch {
              // Left: a later first seal reuses it.
            }
          }
          throw error;
        }
      });
    }
    const account = readKeychainId(idPath);
    if (account === undefined) {
      throw new WalletError(
        'LOCKED',
        `${idPath} does not exist: it named the OS store entry (service ${KEYRING_SERVICE}) this ` +
          'wallet was sealed under',
      );
    }
    return held(await asked('get', account), account);
  };
  return {
    kind: 'os-store',
    get where(): string {
      let account: string | undefined;
      try {
        account = readKeychainId(idPath);
      } catch {
        account = undefined;
      }
      return account === undefined
        ? `the OS store (service ${KEYRING_SERVICE}, the account named in ${idPath})`
        : whereOf(account);
    },
    secret,
    reread: () => secret({ create: false }),
  };
}

/** The store behind a `node` child per call, killed at the timeout. */
function childStore(module: string | undefined, timeoutMs: number): AskStore {
  return async (op, account) => {
    let url: string;
    try {
      url = module === undefined ? napiKeyringUrl() : moduleUrl(module);
    } catch (error) {
      throw new StoreSilent(`@napi-rs/keyring is not available (${(error as Error).message})`);
    }
    const answer = await runKeyringChild(
      { module: url, service: KEYRING_SERVICE, account, op, bytes: SECRET_BYTES },
      timeoutMs,
    );
    if (answer.ok) return answer.value === null ? null : decodeStored(answer.value);
    if (answer.stage === 'load') {
      throw new StoreSilent(`@napi-rs/keyring is not available (${answer.why})`);
    }
    throw new StoreSilent(`${answer.code === undefined ? '' : `${answer.code}: `}${answer.why}`);
  };
}

/** A store module held in this process (tests): its promises raced against the timeout. */
function inProcessStore(load: () => Promise<KeyringModule>, timeoutMs: number): AskStore {
  return async (op, account) => {
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, fail) => {
      timer = setTimeout(() => {
        abort.abort();
        fail(new StoreSilent(`no answer within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    const work = (async () => {
      let keyring: KeyringModule;
      try {
        keyring = await load();
      } catch (error) {
        throw new StoreSilent(`@napi-rs/keyring is not available (${(error as Error).message})`);
      }
      try {
        const entry = new keyring.AsyncEntry(KEYRING_SERVICE, account);
        const existing = await entry.getPassword(abort.signal);
        if (existing !== null) return decodeStored(existing);
        if (op === 'get') return null;
        const fresh = randomBytes(SECRET_BYTES);
        try {
          await entry.setPassword(fresh.toString('base64'), abort.signal);
          const back = await entry.getPassword(abort.signal);
          const read = back === null ? undefined : decodeStored(back);
          if (read === undefined || !timingSafeEqual(read, fresh)) {
            throw new StoreSilent('the secret it was given did not read back');
          }
          return read;
        } finally {
          fresh.fill(0);
        }
      } catch (error) {
        if (error instanceof StoreSilent) throw error;
        const code = errno(error);
        throw new StoreSilent(
          `${code === undefined ? '' : `${code}: `}${(error as Error).message}`,
        );
      }
    })();
    // A late rejection, after the timeout has answered, must not go unhandled.
    work.catch(() => {});
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function decodeStored(text: string): Uint8Array {
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== SECRET_BYTES || bytes.toString('base64') !== text) {
    bytes.fill(0);
    throw new StoreSilent(`its ${KEYRING_SERVICE} entry is not a ${SECRET_BYTES}-byte secret`);
  }
  const out = new Uint8Array(bytes);
  bytes.fill(0);
  return out;
}

/**
 * A source whose secret is already in hand (the one probed at seal), so the seal asks it once;
 * `reread` still asks the source itself, past what is held.
 */
function settled(source: UnlockSource, held: Uint8Array): UnlockSource {
  return {
    kind: source.kind,
    where: source.where,
    secret: async () => held,
    reread: () => (source.reread ?? (() => source.secret({ create: false })))(),
  };
}

// ——— the order ———

/**
 * The vault's unlock. `forSeal` walks the order, or takes the source `AGENTPAY_UNLOCK` forces
 * (one that does not answer is `LOCKED`; any other value is `CONFIG`). `forOpen` is the one
 * source of a kind, whatever `AGENTPAY_UNLOCK` says. The passphrase source is one for the life of
 * the unlock, so a descriptor read at seal still opens the wallet after it.
 */
export function unlockSources(options: UnlockOptions): VaultUnlock {
  let passphrase: UnlockSource | undefined;
  const passphraseOnce = (): UnlockSource => {
    passphrase ??= passphraseSource(options.env);
    return passphrase;
  };
  return {
    forOpen(kind: UnlockKind): UnlockSource {
      switch (kind) {
        case 'passphrase':
          return passphraseOnce();
        case 'os-store':
          return osStoreSource(options);
        case 'file':
          return unlockFileSource(options.home);
      }
    },
    async forSeal(): Promise<UnlockSource> {
      const env = options.env;
      const forced = nonEmpty(env[UNLOCK_ENV.FORCE]);
      if (forced !== undefined && forced !== 'os-store' && forced !== 'file') {
        throw new WalletError(
          'CONFIG',
          `${UNLOCK_ENV.FORCE} must be os-store or file, not ${JSON.stringify(forced)}`,
        );
      }
      if (forced === 'file') return unlockFileSource(options.home);
      if (
        forced === undefined &&
        (nonEmpty(env[UNLOCK_ENV.FD]) !== undefined || nonEmpty(env[UNLOCK_ENV.FILE]) !== undefined)
      ) {
        const source = passphraseOnce();
        return settled(source, await source.secret({ create: true }));
      }
      const store = osStoreSource(options);
      try {
        return settled(store, await store.secret({ create: true }));
      } catch (error) {
        if (!(error instanceof WalletError && error.code === 'LOCKED')) throw error;
        if (forced === 'os-store') {
          throw new WalletError('LOCKED', `${UNLOCK_ENV.FORCE}=os-store, but ${error.message}`);
        }
        return unlockFileSource(options.home);
      }
    },
  };
}

// ——— tiers ———

/** A key's source, for its tier: a vault's unlock kind, or the operator's env key. */
export type KeySource = UnlockKind | 'env-key';

/**
 * The tier a key's source answers as: `os-store` for the OS store, `encrypted-file` for the unlock
 * file or a passphrase (a descriptor or a file), `plain-file` for `AGENTPAY_KEY_FILE` and
 * `AGENTPAY_PRIVATE_KEY`.
 */
export function tierOf(source: KeySource | { kind: KeySource }): Tier {
  const kind = typeof source === 'string' ? source : source.kind;
  switch (kind) {
    case 'os-store':
      return 'os-store';
    case 'file':
    case 'passphrase':
      return 'encrypted-file';
    case 'env-key':
      return 'plain-file';
  }
}

/** `tier` and `hijack_bound` as every answer prints them: `balance` on all three tiers. */
export function tierLine(source: KeySource | { kind: KeySource }): {
  tier: Tier;
  hijack_bound: HijackBound;
} {
  const tier = tierOf(source);
  return { tier, hijack_bound: hijackBoundOf(tier) };
}

/**
 * The env key that is set, if any: `AGENTPAY_KEY_FILE` first, then `AGENTPAY_PRIVATE_KEY` (the
 * order the MCP server reads them in).
 */
export function envKeyOf(env: Env): (typeof ENV_KEY)[keyof typeof ENV_KEY] | undefined {
  if (nonEmpty(env[ENV_KEY.FILE]) !== undefined) return ENV_KEY.FILE;
  if (nonEmpty(env[ENV_KEY.INLINE]) !== undefined) return ENV_KEY.INLINE;
  return undefined;
}

/**
 * What `status` prints of a key's source: its kind and where it is, never the secret. The unlock
 * file, the passphrase file and `AGENTPAY_KEY_FILE` are named by absolute path, so a bundler can
 * read the file and mask its value; `AGENTPAY_PRIVATE_KEY` by the variable's name.
 */
export function unlockSourceOf(
  source: KeySource,
  options: { home: string; env: Env },
): UnlockSourceInfo {
  switch (source) {
    case 'file':
      return { kind: 'file', where: join(resolve(options.home), UNLOCK_FILE) };
    case 'passphrase':
      return { kind: 'passphrase', where: passphraseSource(options.env).where };
    case 'os-store':
      return { kind: 'os-store', where: osStoreSource(options).where };
    case 'env-key': {
      const file = nonEmpty(options.env[ENV_KEY.FILE]);
      return { kind: 'env-key', where: file !== undefined ? resolve(file) : ENV_KEY.INLINE };
    }
  }
}
