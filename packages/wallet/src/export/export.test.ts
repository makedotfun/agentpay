import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ExportConfirm, WalletError } from '../api.ts';
import { exportWallet } from '../export.ts';
import { importWallet } from '../import.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-export-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

let homes = 0;
/** A vault in a fresh `AGENTPAY_HOME` on the file tier: never the OS store. */
async function freshVault(): Promise<Vault> {
  const home = join(root, `agentpay-${homes++}`);
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  return Vault.load({ home, unlock, userHome });
}

/** A terminal that types `typed` back, recording each prompt; or no terminal at all. */
function terminal(typed: string | null): ExportConfirm & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    interactive: typed !== null,
    prompts,
    ask: async (prompt) => {
      prompts.push(prompt);
      return typed ?? '';
    },
  };
}

/** Every text form of a 32-byte key, for the leak checks. */
function keyTexts(key: Uint8Array): string[] {
  const buffer = Buffer.from(key);
  return [
    buffer.toString('hex'),
    buffer.toString('hex').toUpperCase(),
    buffer.toString('base64'),
    `[${Array.from(buffer).join(',')}`,
  ];
}

function expectNoKey(text: string, key: Uint8Array): void {
  for (const form of keyTexts(key)) expect(text).not.toContain(form);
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

/** The 32-byte public key of an Ed25519 seed, through node only. */
function publicKeyOf(seed: Uint8Array): Uint8Array {
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

describe('wallet export refuses', () => {
  it('without a terminal: a usage refusal, and nothing written', async () => {
    const vault = await freshVault();
    const key = randomBytes(32);
    await vault.seal({ name: 'solana', family: 'solana', key });
    const out = join(root, 'out');
    mkdirSync(out);
    const confirm = terminal(null);
    const error = await caught(() =>
      exportWallet({ vault, name: 'solana', out: join(out, 'key.json'), confirm }),
    );
    expect(error.code).toBe('USAGE');
    expect(error.rule).toBe('usage');
    expect(error.message).toContain('interactive terminal');
    expect(confirm.prompts).toEqual([]);
    expect(readdirSync(out)).toEqual([]);
    expectNoKey(error.message, key);
  });

  it('over an existing file, and leaves it as it was', async () => {
    const vault = await freshVault();
    const sealed = await vault.seal({ name: 'solana', family: 'solana', key: randomBytes(32) });
    const out = join(root, 'taken.json');
    writeFileSync(out, 'not yours\n', { mode: 0o600 });
    const error = await caught(() =>
      exportWallet({ vault, name: 'solana', out, confirm: terminal(sealed.address) }),
    );
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain('never writes over one');
    expect(readFileSync(out, 'utf8')).toBe('not yours\n');
  });

  it('inside a git repository', async () => {
    const vault = await freshVault();
    const sealed = await vault.seal({ name: 'solana', family: 'solana', key: randomBytes(32) });
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'backup'));
    const error = await caught(() =>
      exportWallet({
        vault,
        name: 'solana',
        out: join(repo, 'backup', 'key.json'),
        confirm: terminal(sealed.address),
      }),
    );
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain(`inside the git worktree ${repo}`);
    expect(readdirSync(join(repo, 'backup'))).toEqual([]);
  });

  it('when the address typed is not the wallet’s, and when the wallet is not there', async () => {
    const vault = await freshVault();
    const key = randomBytes(32);
    await vault.seal({ name: 'solana', family: 'solana', key });
    const out = join(root, 'key.json');
    const confirm = terminal('yes');
    const error = await caught(() => exportWallet({ vault, name: 'solana', out, confirm }));
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain('nothing was written');
    expect(confirm.prompts).toHaveLength(1);
    expect(readdirSync(root)).not.toContain('key.json');
    expectNoKey(`${error.message} ${confirm.prompts.join(' ')}`, key);

    const missing = await caught(() =>
      exportWallet({ vault, name: 'nobody', out, confirm: terminal('x') }),
    );
    expect(missing.code).toBe('NO_WALLET');
  });
});

describe('wallet export writes the key, deliberately', () => {
  it('a Solana wallet: a 0600 solana-keygen file that imports to the same address', async () => {
    const vault = await freshVault();
    const seed = randomBytes(32);
    const sealed = await vault.seal({ name: 'solana', family: 'solana', key: seed });
    const out = join(root, 'backup.json');
    const answer = await exportWallet({
      vault,
      name: sealed.address,
      out: 'backup.json',
      cwd: root,
      confirm: terminal(` ${sealed.address}\n`),
    });
    expect(answer).toEqual({ ok: true, address: sealed.address, path: out });
    expectNoKey(JSON.stringify(answer), seed);

    expect(statSync(out).mode & 0o777).toBe(0o600);
    const bytes = JSON.parse(readFileSync(out, 'utf8')) as number[];
    expect(bytes).toHaveLength(64);
    expect(Buffer.from(bytes.slice(0, 32)).equals(seed)).toBe(true);
    expect(Buffer.from(bytes.slice(32)).equals(Buffer.from(publicKeyOf(seed)))).toBe(true);

    const other = await freshVault();
    const imported = await importWallet({ vault: other, file: out, retireSource: false });
    expect(imported.address).toBe(sealed.address);
    expect(Buffer.from((await other.open(imported.wallet)).key).equals(seed)).toBe(true);
    expect(vault.copiesOf('solana')?.exports).toEqual([{ at: expect.any(String), path: out }]);
  }, 60_000);

  it('an EVM wallet: 0x hex that imports to the same address, the address typed in any case', async () => {
    const vault = await freshVault();
    const key = randomBytes(32);
    const sealed = await vault.seal({ name: 'evm', family: 'evm', key });
    expect(sealed.address).toBe(privateKeyToAccount(bytesToHex(key)).address);
    const out = join(root, 'evm.key');
    const answer = await exportWallet({
      vault,
      name: 'evm',
      out,
      confirm: terminal(sealed.address.toLowerCase()),
    });
    expect(answer).toEqual({ ok: true, address: sealed.address, path: out });
    expect(readFileSync(out, 'utf8')).toBe(`0x${key.toString('hex')}\n`);
    expect(statSync(out).mode & 0o777).toBe(0o600);

    const other = await freshVault();
    const imported = await importWallet({
      vault: other,
      file: out,
      chain: 'eip155:8453',
      retireSource: false,
    });
    expect(imported.address).toBe(sealed.address);
  }, 60_000);
});
