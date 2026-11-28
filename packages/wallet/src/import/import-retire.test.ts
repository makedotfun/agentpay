import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { base58Encode, encodingsOf, signWithSeed, verify } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importWallet, MAKEFUN_KEYPAIR_FILE } from '../import.ts';
import {
  type Env,
  type KeyringEntry,
  type KeyringModule,
  type UnlockOptions,
  unlockSources,
} from '../unlock.ts';
import { Vault } from '../vault.ts';

/**
 * Retiring an import's source is always asked for (`retireSource: true`), never
 * implied by the file's name or where it sits. A `makefun-keypair.json` inside a git repository
 * is the case the old default retired: here it is kept unless asked, and the answer says where the
 * key's copies are. Every key is made here; the keychain is a stand-in held in memory.
 */

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-import-retire-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A keychain held in memory, standing in for `@napi-rs/keyring`. */
function memoryKeyring(): () => Promise<KeyringModule> {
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
  return async () => module;
}

let homes = 0;
async function freshVault(env: Env, keyring: UnlockOptions['keyring']): Promise<Vault> {
  const home = join(root, `agentpay-${homes++}`);
  return Vault.load({ home, unlock: unlockSources({ home, env, keyring }), userHome });
}

/** A fresh Solana key as the Make.fun kit writes it, and its encodings; written nowhere. */
function freshKitKey(): { address: string; secrets: string[]; text: string } {
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  const encodings = encodingsOf(seed, publicKey);
  return {
    address: base58Encode(publicKey),
    secrets: encodings.map((e) => e.text),
    text: encodings.find((e) => e.name === 'json-keypair')?.text ?? '',
  };
}

/** A fresh Solana key as the Make.fun kit writes it, inside a git repository; and its encodings. */
function kitKeyInRepo(): { file: string; address: string; secrets: string[]; text: string } {
  const key = freshKitKey();
  const repo = join(root, `repo-${homes}`);
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'agent'));
  const file = join(repo, 'agent', MAKEFUN_KEYPAIR_FILE);
  writeFileSync(file, key.text, { mode: 0o600 });
  return { file, ...key };
}

describe('a makefun-keypair.json inside a git repository', () => {
  it('is kept without the flag, and the answer says the plaintext is still there and is the leak', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();

    const answer = await importWallet({ vault, file: kit.file });

    expect(answer).toMatchObject({
      ok: true,
      address: kit.address,
      source: 'kept',
      source_path: kit.file,
    });
    expect(answer.source_why).toContain('retired only when asked (--retire-source)');
    expect(answer.copies).toContain(`a plaintext copy of this key is still at ${kit.file}`);
    expect(answer.copies).toContain('the leak this wallet was made to stop');
    expect(readFileSync(kit.file, 'utf8')).toBe(kit.text);
    expect(vault.copiesOf(answer.wallet)?.kept_source).toBe(kit.file);
    for (const secret of kit.secrets) expect(JSON.stringify(answer)).not.toContain(secret);
  }, 60_000);

  it('is kept with retireSource false, as asked', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();
    const answer = await importWallet({ vault, file: kit.file, retireSource: false });
    expect(answer.source).toBe('kept');
    expect(existsSync(kit.file)).toBe(true);
  }, 60_000);

  it('is retired with the flag; on the keychain tier the answer says the only copy needs this keychain', async () => {
    const vault = await freshVault({}, memoryKeyring());
    const kit = kitKeyInRepo();

    const answer = await importWallet({ vault, file: kit.file, retireSource: true });

    expect(answer).toMatchObject({
      address: kit.address,
      tier: 'os-store',
      source: 'retired',
      source_why: null,
    });
    expect(answer.copies).toContain("it now needs this machine's keychain");
    expect(answer.copies).toContain("a backup is the wallet owner's step, at a terminal");
    expect(answer.copies).toContain(`agentpay wallet export --name ${answer.wallet}`);
    expect(existsSync(kit.file)).toBe(false);
    expect(vault.copiesOf(answer.wallet)?.kept_source).toBeNull();
    // The sealed key still signs.
    const opened = await vault.open(answer.wallet);
    const message = new Uint8Array(Buffer.from('still signs'));
    expect(await verify(kit.address, await signWithSeed(opened.key, message), message)).toBe(true);
    for (const secret of kit.secrets) expect(JSON.stringify(answer)).not.toContain(secret);
  }, 60_000);

  it('is retired with the flag on the file tier, naming the vault and its unlock secret', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();
    const answer = await importWallet({ vault, file: kit.file, retireSource: true });
    expect(answer.source).toBe('retired');
    expect(answer.copies).toContain(`sealed in this home's vault (${vault.home})`);
    expect(answer.copies).toContain('its unlock secret');
    expect(answer.copies).not.toContain('keychain');
  }, 60_000);
});

/**
 * Runs `act` once, in the import's window between reading the source and retiring it: the first
 * time the import opens the sealed wallet for its test signature, as another process (a
 * `solana-keygen new --force -o <path>`) could act at that moment.
 */
function betweenReadAndRetire(vault: Vault, act: () => void): void {
  const open = vault.open.bind(vault);
  let done = false;
  vault.open = (async (nameOrAddress: string) => {
    if (!done) {
      done = true;
      act();
    }
    return open(nameOrAddress);
  }) as Vault['open'];
}

describe('the source is retired only through the descriptor it was read by', () => {
  it('a key file made at the path after the source was removed is left byte for byte, and the answer says so', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();
    const readIno = statSync(kit.file).ino;
    const other = freshKitKey();
    // No second name keeps the file read: once removed, a file system that reuses inode numbers
    // at once could give its number to the new file, unless the import still holds it open.
    betweenReadAndRetire(vault, () => {
      unlinkSync(kit.file);
      writeFileSync(kit.file, other.text, { mode: 0o600 });
    });

    const answer = await importWallet({ vault, file: kit.file, retireSource: true });

    expect(answer).toMatchObject({ address: kit.address, source: 'kept', source_path: kit.file });
    expect(answer.source_why).toBe(
      `the key is sealed as wallet ${answer.wallet}, but ${kit.file} was not retired: it is no ` +
        'longer the file that was read; what is there now was left alone',
    );
    expect(answer.copies).toBe(
      `the file this key was read from is no longer at ${kit.file}, where another file is now ` +
        '(left alone): if it was moved, a plaintext copy of this key is wherever it went, which ' +
        'this wallet cannot name, and whoever reads that file holds the wallet',
    );
    expect(vault.copiesOf(answer.wallet)?.kept_source).toBeNull();
    expect(readFileSync(kit.file, 'utf8')).toBe(other.text);
    expect(statSync(kit.file).ino).not.toBe(readIno);
    for (const secret of [...kit.secrets, ...other.secrets]) {
      expect(JSON.stringify(answer)).not.toContain(secret);
    }
  }, 60_000);

  it('a source moved away in between is reported gone, and the file read is not touched', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();
    const moved = join(root, 'moved.json');
    betweenReadAndRetire(vault, () => {
      linkSync(kit.file, moved);
      unlinkSync(kit.file);
    });

    const answer = await importWallet({ vault, file: kit.file, retireSource: true });

    expect(answer).toMatchObject({ address: kit.address, source: 'kept', source_path: kit.file });
    expect(answer.source_why).toBe(
      `the key is sealed as wallet ${answer.wallet}, but ${kit.file} was not retired: nothing is ` +
        'there any more; nothing was overwritten or removed',
    );
    expect(answer.copies).toBe(
      `the file this key was read from is no longer at ${kit.file}: if it was moved, a plaintext ` +
        'copy of this key is wherever it went, which this wallet cannot name, and whoever reads ' +
        'that file holds the wallet',
    );
    expect(vault.copiesOf(answer.wallet)?.kept_source).toBeNull();
    expect(existsSync(kit.file)).toBe(false);
    expect(readFileSync(moved, 'utf8')).toBe(kit.text);
  }, 60_000);

  it('an ordinary import asked to retire its source zeroes that file and removes it', async () => {
    const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
    const kit = kitKeyInRepo();
    // A second name for the same file, made beforehand, shows what the retiring wrote into it.
    const second = join(root, 'second-name.json');
    linkSync(kit.file, second);

    const answer = await importWallet({ vault, file: kit.file, retireSource: true });

    expect(answer).toMatchObject({ address: kit.address, source: 'retired', source_why: null });
    expect(existsSync(kit.file)).toBe(false);
    expect(existsSync(dirname(kit.file))).toBe(true);
    const left = readFileSync(second);
    expect(left.length).toBe(Buffer.byteLength(kit.text));
    expect(left.every((byte) => byte === 0)).toBe(true);
    const opened = await vault.open(answer.wallet);
    const message = new Uint8Array(Buffer.from('still signs'));
    expect(await verify(kit.address, await signWithSeed(opened.key, message), message)).toBe(true);
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)(
    'a source it may read but not write is imported, kept, and the answer says why',
    async () => {
      const vault = await freshVault({ AGENTPAY_UNLOCK: 'file' }, undefined);
      const kit = kitKeyInRepo();
      chmodSync(kit.file, 0o400);

      const answer = await importWallet({ vault, file: kit.file, retireSource: true });

      expect(answer).toMatchObject({ address: kit.address, source: 'kept' });
      expect(answer.source_why).toBe(
        `the key is sealed as wallet ${answer.wallet}, but ${kit.file} was not retired: it could ` +
          'not be opened for writing (EACCES); remove it yourself',
      );
      expect(readFileSync(kit.file, 'utf8')).toBe(kit.text);
    },
    60_000,
  );
});
