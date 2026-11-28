import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { openWalletService } from '../service.ts';
import { sourceHook } from '../test-support/source-hook.ts';
import {
  type Env,
  envKeyOf,
  KEYCHAIN_ID_FILE,
  KEYRING_SERVICE,
  type KeyringEntry,
  type KeyringModule,
  OS_STORE_TIMEOUT_MS,
  tierLine,
  tierOf,
  UNLOCK_FILE,
  UNLOCK_LOCK,
  type UnlockOptions,
  unlockSourceOf,
  unlockSources,
} from '../unlock.ts';
import { Vault } from '../vault.ts';

/**
 * A keyring module in memory, standing in for `@napi-rs/keyring`: no test reaches the real store.
 * `hang` makes every call wait until aborted; `fail` makes every call throw it.
 */
function fakeKeyring(behaviour: { hang?: boolean; fail?: Error } = {}) {
  const store = new Map<string, string>();
  const calls: string[] = [];
  const wait = (signal?: AbortSignal | null) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  class AsyncEntry implements KeyringEntry {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}/${account}`;
    }
    async setPassword(password: string, signal?: AbortSignal | null): Promise<void> {
      calls.push(`set ${this.key}`);
      if (behaviour.fail !== undefined) throw behaviour.fail;
      if (behaviour.hang === true) return wait(signal);
      store.set(this.key, password);
    }
    async getPassword(signal?: AbortSignal | null): Promise<string | null> {
      calls.push(`get ${this.key}`);
      if (behaviour.fail !== undefined) throw behaviour.fail;
      if (behaviour.hang === true) return wait(signal);
      return store.get(this.key) ?? null;
    }
  }
  const module: KeyringModule = { AsyncEntry };
  return { load: async () => module, store, calls };
}

function eperm(): Error {
  return Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
}

async function caught(task: () => unknown): Promise<WalletError> {
  try {
    await task();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected a WalletError');
}

let root: string;
let home: string;

/** The OS store entry this home's secret is under: service agentpay, the id kept in the home. */
function entryOf(dir: string = home): string {
  return `${KEYRING_SERVICE}/${readFileSync(join(dir, KEYCHAIN_ID_FILE), 'utf8').trim()}`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-unlock-'));
  home = join(root, 'home');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function options(env: Env, keyring: UnlockOptions['keyring'], timeoutMs = 2_000): UnlockOptions {
  return { home, env, keyring, timeoutMs };
}

describe('the order at seal', () => {
  it('takes the OS store when it answers: 32 random bytes under service agentpay, set and read back', async () => {
    const keyring = fakeKeyring();
    const source = await unlockSources(options({}, keyring.load)).forSeal();
    expect(source.kind).toBe('os-store');
    const secret = await source.secret({ create: true });
    expect(secret).toHaveLength(32);
    // The entry is named by the id kept in the home, never by the home's path.
    const entry = entryOf();
    expect(entry).toMatch(/^agentpay\/agentpay-[0-9a-f]{32}$/);
    expect(entry).not.toContain(home);
    expect([...keyring.store.keys()]).toEqual([entry]);
    expect(Buffer.from(keyring.store.get(entry) ?? '', 'base64')).toEqual(Buffer.from(secret));
    expect(keyring.calls).toEqual([`get ${entry}`, `set ${entry}`, `get ${entry}`]);
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(false);

    // A second seal reuses the stored secret, never a new one.
    const again = await unlockSources(options({}, keyring.load)).forSeal();
    expect(Buffer.from(await again.secret({ create: true }))).toEqual(Buffer.from(secret));
  });

  it('falls to the unlock file when the module is absent, EPERM, or the store times out', async () => {
    const absent = async (): Promise<KeyringModule> => {
      throw Object.assign(new Error("Cannot find package '@napi-rs/keyring'"), {
        code: 'ERR_MODULE_NOT_FOUND',
      });
    };
    for (const load of [
      absent,
      fakeKeyring({ fail: eperm() }).load,
      fakeKeyring({ hang: true }).load,
    ]) {
      rmSync(home, { recursive: true, force: true });
      const started = Date.now();
      const source = await unlockSources(options({}, load, 100)).forSeal();
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(source.kind).toBe('file');
      expect(source.where).toBe(join(home, UNLOCK_FILE));
      expect(await source.secret({ create: true })).toHaveLength(32);
      // The id made for a store that did not answer is not left behind.
      expect(existsSync(join(home, KEYCHAIN_ID_FILE))).toBe(false);
    }
  });

  it('is forced to the file by AGENTPAY_UNLOCK=file, never asking the store', async () => {
    const keyring = fakeKeyring();
    const source = await unlockSources(
      options({ AGENTPAY_UNLOCK: 'file' }, keyring.load),
    ).forSeal();
    expect(source.kind).toBe('file');
    expect(keyring.calls).toEqual([]);
  });

  it('is forced to the store by AGENTPAY_UNLOCK=os-store: one that does not answer is LOCKED, not the file', async () => {
    const error = await caught(() =>
      unlockSources(
        options({ AGENTPAY_UNLOCK: 'os-store' }, fakeKeyring({ fail: eperm() }).load),
      ).forSeal(),
    );
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain('AGENTPAY_UNLOCK=os-store');
    expect(error.message).toContain('EPERM');
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(false);

    expect(
      (
        await caught(() =>
          unlockSources(options({ AGENTPAY_UNLOCK: 'keychain' }, undefined)).forSeal(),
        )
      ).code,
    ).toBe('CONFIG');
  });

  it('takes AGENTPAY_PASSPHRASE_FD before AGENTPAY_PASSPHRASE_FILE before the store', async () => {
    mkdirSync(root, { recursive: true });
    const fdFile = join(root, 'fd-pass');
    writeFileSync(fdFile, 'from the descriptor\n', { mode: 0o600 });
    const passFile = join(root, 'pass');
    writeFileSync(passFile, 'from the file\r\n', { mode: 0o600 });
    const keyring = fakeKeyring();

    const fd = openSync(fdFile, 'r');
    try {
      const env = { AGENTPAY_PASSPHRASE_FD: String(fd), AGENTPAY_PASSPHRASE_FILE: passFile };
      const source = await unlockSources(options(env, keyring.load)).forSeal();
      expect(source).toMatchObject({ kind: 'passphrase', where: `fd ${fd}` });
      expect(Buffer.from(await source.secret({ create: true })).toString()).toBe(
        'from the descriptor',
      );
    } finally {
      closeSync(fd);
    }

    const source = await unlockSources(
      options({ AGENTPAY_PASSPHRASE_FILE: passFile }, keyring.load),
    ).forSeal();
    expect(source).toMatchObject({ kind: 'passphrase', where: passFile });
    expect(Buffer.from(await source.secret({ create: true })).toString()).toBe('from the file');
    expect(keyring.calls).toEqual([]);
  });

  it('refuses a passphrase file group can read, or one inside a git worktree', async () => {
    const loose = join(root, 'loose');
    writeFileSync(loose, 'pass\n', { mode: 0o640 });
    const error = await caught(() =>
      unlockSources(options({ AGENTPAY_PASSPHRASE_FILE: loose }, undefined)).forSeal(),
    );
    expect(error.code).toBe('CONFIG');
    expect(error.message).toContain('chmod 600');

    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const inRepo = join(repo, 'pass');
    writeFileSync(inRepo, 'pass\n', { mode: 0o600 });
    const inside = await caught(() =>
      unlockSources(options({ AGENTPAY_PASSPHRASE_FILE: inRepo }, undefined)).forSeal(),
    );
    expect(inside.code).toBe('CONFIG');
    expect(inside.message).toContain('git worktree');

    expect(
      (
        await caught(() =>
          unlockSources(options({ AGENTPAY_PASSPHRASE_FD: '0' }, undefined)).forSeal(),
        )
      ).code,
    ).toBe('CONFIG');
  });
});

describe('the unlock file', () => {
  it('is made on first use, 0600, and never rewritten', async () => {
    const file = unlockSources(options({ AGENTPAY_UNLOCK: 'file' }, undefined));
    const first = await (await file.forSeal()).secret({ create: true });
    const path = join(home, UNLOCK_FILE);
    const stat = statSync(path);
    expect(stat.mode & 0o777).toBe(0o600);
    const text = readFileSync(path, 'utf8');
    expect(Buffer.from(text.trim(), 'base64')).toEqual(Buffer.from(first));

    const second = await (await file.forSeal()).secret({ create: true });
    expect(Buffer.from(second)).toEqual(Buffer.from(first));
    expect(await file.forOpen('file').secret({ create: false })).toEqual(first);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(statSync(path).ino).toBe(stat.ino);
    expect(statSync(path).mtimeMs).toBe(stat.mtimeMs);
  });

  it('is LOCKED at open when it is gone, and no new one is made', async () => {
    const error = await caught(() =>
      unlockSources(options({}, undefined)).forOpen('file').secret({ create: false }),
    );
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain(join(home, UNLOCK_FILE));
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(false);
  });

  it('is refused when group can read it', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, UNLOCK_FILE), `${randomBytes(32).toString('base64')}\n`, {
      mode: 0o644,
    });
    const error = await caught(() =>
      unlockSources(options({}, undefined)).forOpen('file').secret({ create: false }),
    );
    expect(error.code).toBe('VAULT_UNSAFE');
  });
});

describe('opening asks the source the vault names, only', () => {
  it('seals under the store and opens with it; a store that times out at open is LOCKED naming it', async () => {
    const keyring = fakeKeyring();
    const env: Env = {};
    const vault = await Vault.load({ home, unlock: unlockSources(options(env, keyring.load)) });
    const seed = randomBytes(32);
    const sealed = await vault.seal({ name: 'w', family: 'solana', key: seed });
    expect(sealed.unlock).toBe('os-store');
    expect(tierOf(sealed.unlock)).toBe('os-store');

    const opened = await vault.open('w');
    expect(Buffer.from(opened.key)).toEqual(seed);

    const silent = await Vault.load({
      home,
      unlock: unlockSources(options(env, fakeKeyring({ hang: true }).load, 100)),
    });
    const error = await caught(() => silent.open('w'));
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain(`service ${KEYRING_SERVICE}`);
    expect(error.message).toContain('no answer within 100 ms');
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(false);

    // An empty store is LOCKED too, and gets no new secret.
    const empty = fakeKeyring();
    const blank = await Vault.load({ home, unlock: unlockSources(options(env, empty.load)) });
    expect((await caught(() => blank.open('w'))).code).toBe('LOCKED');
    expect(empty.store.size).toBe(0);
  });

  it('seals under the file when the store times out, and opens from the file', async () => {
    const vault = await Vault.load({
      home,
      unlock: unlockSources(options({}, fakeKeyring({ hang: true }).load, 100)),
    });
    const key = randomBytes(32);
    const sealed = await vault.seal({ name: 'w', family: 'evm', key });
    expect(sealed.unlock).toBe('file');
    const later = await Vault.load({
      home,
      unlock: unlockSources(options({}, fakeKeyring().load)),
    });
    expect(Buffer.from((await later.open('w')).key)).toEqual(key);
  });

  it('opens a passphrase vault only with the passphrase', async () => {
    const pass = join(root, 'pass');
    mkdirSync(root, { recursive: true });
    writeFileSync(pass, 'correct horse\n', { mode: 0o600 });
    const env = { AGENTPAY_PASSPHRASE_FILE: pass };
    const vault = await Vault.load({ home, unlock: unlockSources(options(env, undefined)) });
    await vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) });
    expect(vault.get('w').unlock).toBe('passphrase');

    const without = await Vault.load({
      home,
      unlock: unlockSources(options({}, fakeKeyring().load)),
    });
    const error = await caught(() => without.open('w'));
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain('AGENTPAY_PASSPHRASE_FILE');

    writeFileSync(pass, 'wrong horse\n', { mode: 0o600 });
    expect((await caught(() => vault.open('w'))).code).toBe('LOCKED');
  });
});

describe('tiers and sources', () => {
  it('names the tier of each source, every one bounded by the balance', () => {
    expect(tierOf('os-store')).toBe('os-store');
    expect(tierOf('file')).toBe('encrypted-file');
    expect(tierOf('passphrase')).toBe('encrypted-file');
    expect(tierOf('env-key')).toBe('plain-file');
    expect(tierOf({ kind: 'file' })).toBe('encrypted-file');
    for (const kind of ['os-store', 'file', 'passphrase', 'env-key'] as const) {
      expect(tierLine(kind).hijack_bound).toBe('balance');
    }
  });

  it('names where each source is, by path for the files, never the secret', () => {
    const keyFile = join(root, 'payer.key');
    expect(unlockSourceOf('file', { home, env: {} })).toEqual({
      kind: 'file',
      where: join(home, UNLOCK_FILE),
    });
    expect(
      unlockSourceOf('passphrase', { home, env: { AGENTPAY_PASSPHRASE_FILE: keyFile } }),
    ).toEqual({
      kind: 'passphrase',
      where: keyFile,
    });
    expect(unlockSourceOf('passphrase', { home, env: { AGENTPAY_PASSPHRASE_FD: '7' } }).where).toBe(
      'fd 7',
    );
    expect(unlockSourceOf('os-store', { home, env: {} }).where).toContain(KEYRING_SERVICE);
    expect(unlockSourceOf('env-key', { home, env: { AGENTPAY_KEY_FILE: keyFile } })).toEqual({
      kind: 'env-key',
      where: keyFile,
    });
    expect(
      unlockSourceOf('env-key', { home, env: { AGENTPAY_PRIVATE_KEY: `0x${'ab'.repeat(32)}` } }),
    ).toEqual({ kind: 'env-key', where: 'AGENTPAY_PRIVATE_KEY' });
    expect(envKeyOf({ AGENTPAY_KEY_FILE: keyFile, AGENTPAY_PRIVATE_KEY: 'x' })).toBe(
      'AGENTPAY_KEY_FILE',
    );
    expect(envKeyOf({ AGENTPAY_KEY_FILE: '' })).toBeUndefined();
  });
});

// ——— the first secret against a second process, and the keychain in a child ———

/**
 * A stand-in for `@napi-rs/keyring` the keychain child imports: entries in the JSON file its URL's
 * `file` names, each call slowed by `delay` ms so two first seals overlap. Never the real store.
 */
function fileKeyringModule(store: string, delay: number): string {
  const path = join(root, 'file-keyring.mjs');
  writeFileSync(
    path,
    [
      "import { readFileSync, renameSync, writeFileSync } from 'node:fs';",
      'const query = new URL(import.meta.url).searchParams;',
      "const file = query.get('file');",
      "const delay = Number(query.get('delay'));",
      'const sleep = (ms) => new Promise((done) => setTimeout(done, ms));',
      'const all = () => {',
      "  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }",
      '};',
      'export class AsyncEntry {',
      "  constructor(service, account) { this.key = service + '/' + account; }",
      '  async getPassword() { await sleep(delay); return all()[this.key] ?? null; }',
      '  async setPassword(value) {',
      '    await sleep(delay);',
      '    const next = { ...all(), [this.key]: value };',
      "    const temp = file + '.' + process.pid + '.tmp';",
      '    writeFileSync(temp, JSON.stringify(next));',
      '    renameSync(temp, file);',
      '  }',
      '}',
    ].join('\n'),
  );
  const url = pathToFileURL(path);
  url.searchParams.set('file', store);
  url.searchParams.set('delay', String(delay));
  return url.href;
}

/** A keyring module whose constructor blocks the thread for good, as issue 156's does. */
function blockingKeyringModule(): string {
  const path = join(root, 'blocking-keyring.mjs');
  writeFileSync(
    path,
    [
      'export class AsyncEntry {',
      '  constructor() {',
      '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
      '  }',
      '}',
    ].join('\n'),
  );
  return path;
}

/**
 * A script that loads a vault over `home` and seals one fresh Solana wallet, once the clock passes
 * `start`; it prints the wallet's address and unlock kind, never the key.
 */
function sealScript(): string {
  const path = join(root, 'seal-one.mjs');
  const unlockUrl = new URL('../unlock.ts', import.meta.url).href;
  const vaultUrl = new URL('../vault.ts', import.meta.url).href;
  writeFileSync(
    path,
    [
      "import { randomBytes } from 'node:crypto';",
      `const { unlockSources } = await import(${JSON.stringify(unlockUrl)});`,
      `const { Vault } = await import(${JSON.stringify(vaultUrl)});`,
      'const [home, name, start, env, keyringModule] = process.argv.slice(2);',
      'while (Date.now() < Number(start)) await new Promise((done) => setTimeout(done, 1));',
      'const unlock = unlockSources({',
      '  home,',
      '  env: JSON.parse(env),',
      "  ...(keyringModule === '' ? {} : { keyringModule }),",
      '});',
      'const vault = await Vault.load({ home, unlock });',
      'const key = randomBytes(32);',
      "const sealed = await vault.seal({ name, family: 'solana', key });",
      'key.fill(0);',
      "process.stdout.write(JSON.stringify({ address: sealed.address, unlock: sealed.unlock }) + '\\n');",
    ].join('\n'),
  );
  return path;
}

/** Runs `sealScript` in `count` processes started together; answers each one's line. */
async function sealTogether(
  names: readonly string[],
  env: Env,
  keyringModule: string,
): Promise<Array<{ address: string; unlock: string }>> {
  const script = sealScript();
  const hook = sourceHook(root);
  const start = String(Date.now() + 1_500);
  const runs = names.map(
    (name) =>
      new Promise<{ address: string; unlock: string }>((done, fail) => {
        const child = spawn(
          process.execPath,
          ['--import', hook, script, home, name, start, JSON.stringify(env), keyringModule],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString();
        });
        child.on('close', (code) => {
          if (code === 0) done(JSON.parse(out.trim()) as { address: string; unlock: string });
          else fail(new Error(`sealing ${name} exited ${code}: ${err}`));
        });
      }),
  );
  return Promise.all(runs);
}

describe('the first unlock secret, against a second process', () => {
  it('two processes sealing first under one home on the keychain: both wallets open', async () => {
    const store = join(root, 'keychain.json');
    const keyringModule = fileKeyringModule(store, 150);
    const sealed = await sealTogether(['first', 'second'], {}, keyringModule);
    expect(sealed.map((s) => s.unlock)).toEqual(['os-store', 'os-store']);
    // One secret in the store, for this home.
    expect(Object.keys(JSON.parse(readFileSync(store, 'utf8')))).toEqual([entryOf()]);

    const vault = await Vault.load({
      home,
      unlock: unlockSources({ home, env: {}, keyringModule }),
    });
    for (const [i, name] of ['first', 'second'].entries()) {
      const opened = await vault.open(name);
      expect(opened.envelope.address).toBe(sealed[i]?.address);
      opened.key.fill(0);
    }
    expect(existsSync(join(home, UNLOCK_LOCK))).toBe(false);
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(false);
  }, 60_000);

  it('two processes sealing first under one home on the unlock file: both wallets open', async () => {
    const env = { AGENTPAY_UNLOCK: 'file' };
    const sealed = await sealTogether(['first', 'second', 'third'], env, '');
    expect(new Set(sealed.map((s) => s.unlock))).toEqual(new Set(['file']));
    const vault = await Vault.load({ home, unlock: unlockSources({ home, env }) });
    for (const name of ['first', 'second', 'third']) {
      expect((await vault.open(name)).envelope.name).toBe(name);
    }
    expect(readdirSync(home).sort()).toEqual([UNLOCK_FILE, 'wallets']);
  }, 60_000);

  it('removes a lock a dead process left, and writes the first secret', async () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(home, UNLOCK_LOCK), `${dead}\n`, { mode: 0o600 });
    const source = unlockSources({ home, env: { AGENTPAY_UNLOCK: 'file' } });
    const started = Date.now();
    expect(await (await source.forSeal()).secret({ create: true })).toHaveLength(32);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(existsSync(join(home, UNLOCK_LOCK))).toBe(false);
  });
});

describe('the keychain behind a child process', () => {
  it('a keychain module that blocks the thread: the wallet answers on the file tier inside 3 s', async () => {
    const userHome = join(root, 'user');
    mkdirSync(userHome);
    const service = openWalletService({
      env: { AGENTPAY_HOME: home, HOME: userHome },
      envOwner: 'caller',
      userHome,
      keyringModule: blockingKeyringModule(),
      fetch: async () => {
        throw new Error('no network in these tests');
      },
      cwd: root,
      stderr: () => {},
    });
    const started = Date.now();
    const made = await service.walletNew({ chain: 'solana' });
    const took = Date.now() - started;
    expect(made).toMatchObject({ ok: true, wallet: 'solana', tier: 'encrypted-file' });
    expect(took).toBeGreaterThanOrEqual(OS_STORE_TIMEOUT_MS - 100);
    expect(took).toBeLessThan(3_000);
    expect(existsSync(join(home, UNLOCK_FILE))).toBe(true);
  }, 20_000);

  it('seals and opens through the child, and an open whose store blocks is LOCKED in time', async () => {
    const keyringModule = fileKeyringModule(join(root, 'keychain.json'), 0);
    const vault = await Vault.load({
      home,
      unlock: unlockSources({ home, env: {}, keyringModule }),
    });
    const seed = randomBytes(32);
    const sealed = await vault.seal({ name: 'w', family: 'solana', key: seed });
    expect(sealed.unlock).toBe('os-store');
    expect(Buffer.from((await vault.open('w')).key)).toEqual(seed);

    const blocked = await Vault.load({
      home,
      unlock: unlockSources({
        home,
        env: {},
        keyringModule: blockingKeyringModule(),
        timeoutMs: 300,
      }),
    });
    const started = Date.now();
    const error = await caught(() => blocked.open('w'));
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain('no answer within 300 ms');
  }, 30_000);

  it('a module that is not there: the file tier, and the store named as not available', async () => {
    const missing = join(root, 'no-such-keyring.mjs');
    const source = await unlockSources({ home, env: {}, keyringModule: missing }).forSeal();
    expect(source.kind).toBe('file');
    const forced = await caught(() =>
      unlockSources({
        home,
        env: { AGENTPAY_UNLOCK: 'os-store' },
        keyringModule: missing,
      }).forSeal(),
    );
    expect(forced.code).toBe('LOCKED');
    expect(forced.message).toContain('not available');
  }, 20_000);

  it('a passphrase descriptor read at seal still opens the wallet after it', async () => {
    mkdirSync(root, { recursive: true });
    const passFile = join(root, 'fd-pass');
    writeFileSync(passFile, 'from the descriptor\n', { mode: 0o600 });
    const fd = openSync(passFile, 'r');
    try {
      const unlock = unlockSources({ home, env: { AGENTPAY_PASSPHRASE_FD: String(fd) } });
      const vault = await Vault.load({ home, unlock });
      const key = randomBytes(32);
      expect((await vault.seal({ name: 'w', family: 'evm', key })).unlock).toBe('passphrase');
      expect(Buffer.from((await vault.open('w')).key)).toEqual(key);
    } finally {
      closeSync(fd);
    }
  });
});
