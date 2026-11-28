import { createHmac, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodingsOf, type KeyEncodingName, signWithSeed, verify } from '@agentpay/solana/keys';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type UnlockSource, WalletError } from '../api.ts';
import { vaultPath } from '../envelope.ts';
import { importWallet, MAKEFUN_KEYPAIR_FILE } from '../import.ts';
import { unlockSources } from '../unlock.ts';
import { addressOf, Vault, type VaultUnlock } from '../vault.ts';

/** A fresh Ed25519 seed and its public key, through node only (not the code under test). */
function freshSolanaKey(): { seed: Buffer; publicKey: Uint8Array; address: string } {
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return { seed, publicKey, address: addressOf('solana', seed) };
}

function encodingTexts(seed: Uint8Array, publicKey: Uint8Array): Record<KeyEncodingName, string> {
  return Object.fromEntries(encodingsOf(seed, publicKey).map((e) => [e.name, e.text])) as Record<
    KeyEncodingName,
    string
  >;
}

/** Every text of an EVM key, for the leak checks. */
function evmTexts(key: Uint8Array): string[] {
  const hex = Buffer.from(key).toString('hex');
  return [hex, hex.toUpperCase(), Buffer.from(key).toString('base64')];
}

function expectNoKey(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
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
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-import-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

let homes = 0;
/** A vault in a fresh `AGENTPAY_HOME` under the temp root, on the file tier (never the OS store). */
async function freshVault(): Promise<{ vault: Vault; home: string }> {
  const home = join(root, `agentpay-${homes++}`);
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  return { vault: await Vault.load({ home, unlock, userHome }), home };
}

function writeKey(dir: string, name: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

describe('the six Solana forms', () => {
  it('each imports to the one address, sealed with its ten fingerprints, and no key byte out', async () => {
    const { seed, publicKey, address } = freshSolanaKey();
    const texts = encodingTexts(seed, publicKey);
    const secrets = Object.values(texts);
    const forms: Array<{ form: KeyEncodingName; text: string; chain?: string }> = [
      { form: 'json-keypair', text: `${texts['json-keypair']}\n` },
      { form: 'json-seed', text: texts['json-seed'] },
      { form: 'base58-keypair', text: `${texts['base58-keypair']}\n` },
      { form: 'base58-seed', text: texts['base58-seed'] },
      { form: 'hex-keypair', text: `0x${texts['hex-keypair']}` },
      { form: 'hex-seed', text: texts['hex-seed'], chain: 'solana' },
    ];
    for (const { form, text, chain } of forms) {
      const { vault, home } = await freshVault();
      const file = writeKey(join(root, 'keys'), `${form}.txt`, text);
      const answer = await importWallet({ vault, file, ...(chain ? { chain } : {}) });

      expect(answer, form).toEqual({
        ok: true,
        wallet: 'solana',
        address,
        family: 'solana',
        tier: 'encrypted-file',
        source: 'kept',
        source_path: file,
        source_why: expect.stringContaining('retired only when asked (--retire-source)'),
        copies: expect.stringContaining(`a plaintext copy of this key is still at ${file}`),
      });
      expectNoKey(JSON.stringify(answer), secrets);
      expect(existsSync(file), form).toBe(true);

      const vaultText = readFileSync(vaultPath(home, 'solana'), 'utf8');
      expectNoKey(vaultText, secrets);
      const envelope = vault.get('solana');
      expect(envelope.fingerprints).toHaveLength(10);
      const fingerprintKey = Buffer.from(envelope.fingerprint_key, 'base64');
      for (const secret of secrets) {
        expect(envelope.fingerprints).toContain(
          createHmac('sha256', fingerprintKey).update(secret, 'utf8').digest('base64'),
        );
      }
      expect(vault.active('solana')?.name).toBe('solana');
      const opened = await vault.open('solana');
      expect(Buffer.from(opened.key).equals(seed), form).toBe(true);
    }
  }, 60_000);

  it('names the next free wallet, and refuses an address the vault already holds', async () => {
    const { vault } = await freshVault();
    const first = freshSolanaKey();
    const second = freshSolanaKey();
    const dir = join(root, 'keys');
    const a = writeKey(dir, 'a.json', encodingTexts(first.seed, first.publicKey)['json-keypair']);
    const b = writeKey(dir, 'b.json', encodingTexts(second.seed, second.publicKey)['json-keypair']);

    expect((await importWallet({ vault, file: a })).wallet).toBe('solana');
    expect((await importWallet({ vault, file: b })).wallet).toBe('solana-2');
    expect(vault.active('solana')?.name).toBe('solana');

    const again = writeKey(
      dir,
      'again.txt',
      encodingTexts(first.seed, first.publicKey)['base58-seed'],
    );
    const error = await caught(() => importWallet({ vault, file: again, name: 'other' }));
    expect(error.code).toBe('WALLET_EXISTS');
    expect(error.message).toContain(first.address);
    expect(error.message).toContain('solana');
    expect(existsSync(again)).toBe(true);
    expect(vault.list().map((w) => w.name)).toEqual(['solana', 'solana-2']);
  }, 60_000);

  it('resolves a relative file against cwd and takes a name', async () => {
    const { vault } = await freshVault();
    const key = freshSolanaKey();
    const dir = join(root, 'kit');
    writeKey(dir, 'id.json', encodingTexts(key.seed, key.publicKey)['json-keypair']);
    const answer = await importWallet({ vault, file: 'id.json', cwd: dir, name: 'makefun' });
    expect(answer.wallet).toBe('makefun');
    expect(answer.address).toBe(key.address);
  });
});

describe('refusals carry no key byte', () => {
  it('refuses a keypair whose public half is not its seed', async () => {
    const { vault } = await freshVault();
    const { seed, publicKey } = freshSolanaKey();
    const flipped = Uint8Array.from(publicKey);
    flipped[7] = (flipped[7] as number) ^ 0x01;
    const texts = encodingTexts(seed, flipped);
    const secrets = [...Object.values(texts), ...Object.values(encodingTexts(seed, publicKey))];
    for (const form of ['json-keypair', 'base58-keypair', 'hex-keypair'] as const) {
      const file = writeKey(join(root, 'keys'), `${form}.txt`, texts[form]);
      const error = await caught(() => importWallet({ vault, file }));
      expect(error.code, form).toBe('KEY_INVALID');
      expect(error.message).toContain(file);
      expect(error.message).toContain('public half');
      expectNoKey(error.message, secrets);
      expectNoKey(JSON.stringify(error), secrets);
    }
    expect(vault.list()).toEqual([]);
  });

  it('refuses what is not a key, 64 hex with no chain, and a symlink', async () => {
    const { vault } = await freshVault();
    const { seed, publicKey } = freshSolanaKey();
    const texts = encodingTexts(seed, publicKey);
    const secrets = Object.values(texts);
    const dir = join(root, 'keys');
    const cases: Array<{ file: string; code: string; says: string; chain?: string }> = [
      {
        file: writeKey(dir, 'short.json', `[${Array.from(seed.subarray(0, 31)).join(',')}]`),
        code: 'KEY_INVALID',
        says: 'not a Solana key',
      },
      {
        file: writeKey(dir, 'garbage.txt', `${texts['hex-seed']}zz`),
        code: 'KEY_INVALID',
        says: 'not a Solana key',
      },
      {
        file: writeKey(dir, 'ambiguous.txt', `${texts['hex-seed']}\n`),
        code: 'USAGE',
        says: '--chain',
      },
      {
        file: writeKey(dir, 'evm-wrong-form.json', texts['json-seed']),
        code: 'KEY_INVALID',
        says: 'EVM private key',
        chain: 'eip155:8453',
      },
      {
        file: writeKey(dir, 'bad-chain.txt', texts['hex-seed']),
        code: 'CHAIN_UNSUPPORTED',
        says: '--chain',
        chain: texts['base58-seed'],
      },
      { file: join(dir, 'missing.json'), code: 'USAGE', says: 'no file at' },
    ];
    symlinkSync(join(dir, 'short.json'), join(dir, 'link.json'));
    cases.push({ file: join(dir, 'link.json'), code: 'USAGE', says: 'symlink' });
    for (const { file, code, says, chain } of cases) {
      const error = await caught(() => importWallet({ vault, file, ...(chain ? { chain } : {}) }));
      expect(error.code, file).toBe(code);
      expect(error.message, file).toContain(says);
      expectNoKey(error.message, secrets);
    }
    expect(vault.list()).toEqual([]);
  });
});

describe('EVM', () => {
  it('imports 32 bytes of hex as an EVM key when the chain says so', async () => {
    const { vault } = await freshVault();
    const key = randomBytes(32);
    const file = writeKey(join(root, 'keys'), 'evm.key', `0x${key.toString('hex')}\n`);
    const answer = await importWallet({ vault, file, chain: 'eip155:8453' });
    expect(answer).toMatchObject({
      wallet: 'evm',
      family: 'evm',
      address: privateKeyToAccount(bytesToHex(key)).address,
      tier: 'encrypted-file',
      source: 'kept',
    });
    expectNoKey(JSON.stringify(answer), evmTexts(key));
    const envelope = vault.get('evm');
    const fingerprintKey = Buffer.from(envelope.fingerprint_key, 'base64');
    expect(envelope.fingerprints).toContain(
      createHmac('sha256', fingerprintKey).update(key.toString('hex'), 'utf8').digest('base64'),
    );
    expect(vault.active('evm')?.name).toBe('evm');
  });
});

describe('retiring the source', () => {
  it('retires a kit makefun-keypair.json when asked, and the sealed key still signs', async () => {
    const { vault } = await freshVault();
    const { seed, publicKey, address } = freshSolanaKey();
    const kit = join(root, 'agent-kit');
    const file = writeKey(
      kit,
      MAKEFUN_KEYPAIR_FILE,
      encodingTexts(seed, publicKey)['json-keypair'],
    );

    const answer = await importWallet({ vault, file, retireSource: true });
    expect(answer).toMatchObject({
      address,
      source: 'retired',
      source_path: file,
      source_why: null,
    });
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(kit)).toEqual([]);

    const opened = await vault.open(address);
    const message = new Uint8Array(Buffer.from('still signs'));
    const signature = await signWithSeed(opened.key, message);
    expect(await verify(address, signature, message)).toBe(true);
  }, 60_000);

  it('keeps a source inside a git worktree, ~/.git included, unless asked', async () => {
    const dir = join(root, 'keys');
    // A repository's `.git`, a worktree's `.git` file, and the user's own `~/.git` (dotfiles).
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const worktree = join(root, 'wt');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n');
    mkdirSync(join(userHome, '.git'));

    for (const where of [join(repo, 'secrets'), worktree, join(userHome, '.config', 'k')]) {
      const { vault } = await freshVault();
      const key = freshSolanaKey();
      const file = writeKey(
        where,
        'id.json',
        encodingTexts(key.seed, key.publicKey)['json-keypair'],
      );
      expect((await importWallet({ vault, file })).source, where).toBe('kept');
      expect(existsSync(file), where).toBe(true);
      const { vault: asked } = await freshVault();
      expect((await importWallet({ vault: asked, file, retireSource: true })).source, where).toBe(
        'retired',
      );
      expect(existsSync(file), where).toBe(false);
    }

    const { vault } = await freshVault();
    const key = freshSolanaKey();
    const kept = writeKey(
      repo,
      MAKEFUN_KEYPAIR_FILE,
      encodingTexts(key.seed, key.publicKey)['json-keypair'],
    );
    const asked = await importWallet({ vault, file: kept, retireSource: false });
    expect(asked).toMatchObject({
      source: 'kept',
      source_why: `${kept} was kept, as asked (--keep-source)`,
    });
    expect(existsSync(kept)).toBe(true);

    // Elsewhere, the default keeps the source; asking retires it.
    const other = freshSolanaKey();
    const plain = writeKey(
      dir,
      'id.json',
      encodingTexts(other.seed, other.publicKey)['json-keypair'],
    );
    const { vault: second } = await freshVault();
    expect((await importWallet({ vault: second, file: plain })).source).toBe('kept');
    expect(existsSync(plain)).toBe(true);
    const { vault: third } = await freshVault();
    expect((await importWallet({ vault: third, file: plain, retireSource: true })).source).toBe(
      'retired',
    );
    expect(existsSync(plain)).toBe(false);
  }, 60_000);

  it('a retirement that fails after the seal answers the wallet, with the source kept and why', async () => {
    const { vault } = await freshVault();
    const { seed, publicKey, address } = freshSolanaKey();
    const texts = encodingTexts(seed, publicKey);
    const kit = join(root, 'locked-kit');
    const file = writeKey(kit, MAKEFUN_KEYPAIR_FILE, texts['json-keypair']);
    // The directory cannot be written, so the file is overwritten but cannot be unlinked.
    chmodSync(kit, 0o500);
    try {
      const answer = await importWallet({ vault, file, retireSource: true });
      expect(answer).toMatchObject({
        ok: true,
        wallet: 'solana',
        address,
        source: 'kept',
        source_path: file,
      });
      expect(answer.source_why).toContain('the key is sealed as wallet solana');
      expect(answer.source_why).toContain('could not be unlinked (EACCES)');
      expect(answer.source_why).toContain('remove it yourself');
      expectNoKey(JSON.stringify(answer), Object.values(texts));
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file).every((byte) => byte === 0)).toBe(true);
    } finally {
      chmodSync(kit, 0o700);
    }
    expect(vault.get('solana').address).toBe(address);
    const opened = await vault.open('solana');
    expect(Buffer.from(opened.key).equals(seed)).toBe(true);
  }, 60_000);
});

describe('the source is retired only after the vault on disk reads back', () => {
  it('an import whose read-back fails keeps the source, and the answer says so', async () => {
    const home = join(root, 'agentpay-readback');
    // The store answers a new secret every time it is read again: no seal can be read back.
    const source: UnlockSource = {
      kind: 'os-store',
      where: 'a store that never holds',
      secret: async () => randomBytes(32),
      reread: async () => randomBytes(32),
    };
    const unlock: VaultUnlock = { forSeal: async () => source, forOpen: () => source };
    const vault = await Vault.load({ home, unlock, userHome });
    const { seed, publicKey } = freshSolanaKey();
    const texts = encodingTexts(seed, publicKey);
    const kit = join(root, 'agent-kit');
    const file = writeKey(kit, MAKEFUN_KEYPAIR_FILE, texts['json-keypair']);

    const error = await caught(() => importWallet({ vault, file }));
    expect(error.message).toContain('no wallet was made');
    expect(error.message).toContain(`${file} was not touched`);
    expectNoKey(error.message, Object.values(texts));
    expect(readFileSync(file, 'utf8')).toBe(texts['json-keypair']);
    expect(vault.list()).toEqual([]);
  }, 60_000);

  it('records where else the key is: none once retired, the source when kept', async () => {
    const { vault } = await freshVault();
    const kept = freshSolanaKey();
    const keptFile = writeKey(
      join(root, 'keys'),
      'id.json',
      encodingTexts(kept.seed, kept.publicKey)['json-keypair'],
    );
    const keptAnswer = await importWallet({ vault, file: keptFile });
    expect(vault.copiesOf(keptAnswer.wallet)).toEqual({
      made: 'import',
      kept_source: keptFile,
      exports: [],
    });

    const retired = freshSolanaKey();
    const kitFile = writeKey(
      join(root, 'kit'),
      MAKEFUN_KEYPAIR_FILE,
      encodingTexts(retired.seed, retired.publicKey)['json-keypair'],
    );
    const retiredAnswer = await importWallet({ vault, file: kitFile, retireSource: true });
    expect(retiredAnswer.source).toBe('retired');
    expect(vault.copiesOf(retiredAnswer.wallet)).toEqual({
      made: 'import',
      kept_source: null,
      exports: [],
    });
  }, 60_000);
});
