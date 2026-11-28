import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bytesToHex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Env,
  KEYCHAIN_ID_FILE,
  KEYRING_SERVICE,
  type KeyringEntry,
  type KeyringModule,
  type UnlockOptions,
  unlockSources,
} from '../unlock.ts';
import { Vault } from '../vault.ts';

/**
 * The OS store's entry is named by an id kept in the wallet home, never by the
 * home's path, so a home moved (or restored elsewhere) on the same machine still opens. Each test
 * seals a wallet, renames the temp home, and opens the wallet from where it is now: on the file
 * tier, and on two keychain stand-ins (one held in this process, one behind the keychain child).
 * No test reaches the real OS store.
 */

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-moved-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A keychain held in memory, standing in for `@napi-rs/keyring`; its map outlives any home. */
function memoryKeyring(): { load: () => Promise<KeyringModule>; store: Map<string, string> } {
  const store = new Map<string, string>();
  class AsyncEntry implements KeyringEntry {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}/${account}`;
    }
    async setPassword(password: string): Promise<void> {
      store.set(this.key, password);
    }
    async getPassword(): Promise<string | null> {
      return store.get(this.key) ?? null;
    }
  }
  const module: KeyringModule = { AsyncEntry };
  return { load: async () => module, store };
}

/** A keychain stand-in the keychain child imports: entries in the JSON file `store`. */
function fileKeyringModule(store: string): string {
  const path = join(root, 'file-keyring.mjs');
  writeFileSync(
    path,
    [
      "import { readFileSync, renameSync, writeFileSync } from 'node:fs';",
      "const file = new URL(import.meta.url).searchParams.get('file');",
      'const all = () => {',
      "  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }",
      '};',
      'export class AsyncEntry {',
      "  constructor(service, account) { this.key = service + '/' + account; }",
      '  async getPassword() { return all()[this.key] ?? null; }',
      '  async setPassword(value) {',
      "    const temp = file + '.' + process.pid + '.tmp';",
      '    writeFileSync(temp, JSON.stringify({ ...all(), [this.key]: value }));',
      '    renameSync(temp, file);',
      '  }',
      '}',
    ].join('\n'),
  );
  const url = pathToFileURL(path);
  url.searchParams.set('file', store);
  return url.href;
}

type Stand = Omit<UnlockOptions, 'home' | 'env'>;

/** Seals a fresh key in `before`, renames it to `after`, and answers what opens there. */
async function sealThenMove(env: Env, stand: Stand) {
  const before = join(root, 'before', 'agentpay');
  const after = join(root, 'after', 'agentpay');
  mkdirSync(join(root, 'after'));
  const key = randomBytes(32);
  const vault = await Vault.load({
    home: before,
    unlock: unlockSources({ home: before, env, ...stand }),
  });
  const sealed = await vault.seal({ name: 'w', family: 'solana', key });
  renameSync(before, after);

  const moved = await Vault.load({
    home: after,
    unlock: unlockSources({ home: after, env, ...stand }),
  });
  const opened = await moved.open('w');
  return { before, after, key, sealed, opened };
}

describe('a moved home still opens its wallets', () => {
  it('on the file tier', async () => {
    const { key, sealed, opened } = await sealThenMove({ AGENTPAY_UNLOCK: 'file' }, {});
    expect(sealed.unlock).toBe('file');
    expect(Buffer.from(opened.key).equals(key)).toBe(true);
  });

  it('on a keychain stand-in: the entry is named by the id kept in the home, not its path', async () => {
    const keyring = memoryKeyring();
    const { before, after, key, sealed, opened } = await sealThenMove(
      {},
      { keyring: keyring.load },
    );
    expect(sealed.unlock).toBe('os-store');
    expect(Buffer.from(opened.key).equals(key)).toBe(true);
    const id = readFileSync(join(after, KEYCHAIN_ID_FILE), 'utf8').trim();
    expect(id).toMatch(/^agentpay-[0-9a-f]{32}$/);
    expect([...keyring.store.keys()]).toEqual([`${KEYRING_SERVICE}/${id}`]);
    for (const entry of keyring.store.keys()) {
      expect(entry).not.toContain(before);
      expect(entry).not.toContain(after);
    }
  });

  it('on a keychain stand-in behind the keychain child', async () => {
    const store = join(root, 'keychain.json');
    const { after, key, sealed, opened } = await sealThenMove(
      {},
      { keyringModule: fileKeyringModule(store) },
    );
    expect(sealed.unlock).toBe('os-store');
    expect(Buffer.from(opened.key).equals(key)).toBe(true);
    const id = readFileSync(join(after, KEYCHAIN_ID_FILE), 'utf8').trim();
    expect(Object.keys(JSON.parse(readFileSync(store, 'utf8')))).toEqual([
      `${KEYRING_SERVICE}/${id}`,
    ]);
  }, 30_000);

  it('a legacy .key sealed on the keychain: the moved home opens, the kept .key recorded where it is now', async () => {
    const keyring = memoryKeyring();
    const before = join(root, 'before', 'agentpay');
    const after = join(root, 'after', 'agentpay');
    mkdirSync(join(before, 'wallets'), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, 'after'));
    const key = randomBytes(32);
    writeFileSync(join(before, 'wallets', 'old.key'), `${bytesToHex(key)}\n`, { mode: 0o600 });
    const first = await Vault.load({
      home: before,
      unlock: unlockSources({ home: before, env: {}, keyring: keyring.load }),
    });
    expect(first.migrated).toEqual(['old']);
    expect(first.get('old').unlock).toBe('os-store');
    renameSync(before, after);

    const moved = await Vault.load({
      home: after,
      unlock: unlockSources({ home: after, env: {}, keyring: keyring.load }),
    });
    expect(moved.legacyUnread).toEqual([]);
    expect(Buffer.from((await moved.open('old')).key).equals(key)).toBe(true);
    expect(moved.copiesOf('old')?.kept_source).toBe(join(after, 'wallets', 'old.key'));
    // One entry, the one the first load made: the move made no second secret.
    expect(keyring.store.size).toBe(1);
  });
});
