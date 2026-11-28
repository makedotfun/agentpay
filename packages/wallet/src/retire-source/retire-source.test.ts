import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import {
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
import { join } from 'node:path';
import type { FailureAnswer } from '@agentpay/solana/contract';
import { base58Encode, encodingsOf, signWithSeed, verify } from '@agentpay/solana/keys';
import { bytesToHex, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ExportConfirm, WalletError } from '../api.ts';
import { importWallet } from '../import.ts';
import { retireSource } from '../retire-source.ts';
import { openWalletService } from '../service.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';

/**
 * `wallet retire-source`: the owner's removal of the plaintext copy the vault
 * keeps on record, a migrated `<name>.key` or an import's kept source. It needs a terminal and the
 * address typed back, proves the sealed wallet holds the key before it touches the file, and
 * answers where the key is then. Every home is a temp one on the file tier; keys are made here.
 */

let root: string;
let home: string;
let wallets: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-retire-source-'));
  home = join(root, 'agentpay');
  wallets = join(home, 'wallets');
  mkdirSync(join(root, 'user'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function load(): Promise<Vault> {
  return Vault.load({
    home,
    unlock: unlockSources({ home, env: { AGENTPAY_UNLOCK: 'file' } }),
    userHome: join(root, 'user'),
  });
}

/** A terminal whose owner types `typed`; `asked` holds the prompts it was shown. */
function terminal(typed: string): ExportConfirm & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    interactive: true,
    ask: async (prompt) => {
      asked.push(prompt);
      return typed;
    },
  };
}

const noTerminal: ExportConfirm = {
  interactive: false,
  ask: async () => {
    throw new Error('no terminal to ask');
  },
};

async function caught(task: () => unknown): Promise<WalletError> {
  try {
    await task();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected a WalletError');
}

/** A `<name>.key` as an earlier agentpay wrote it: hex and a newline, 0600. */
function legacyKey(name: string): { path: string; key: Buffer; text: string } {
  mkdirSync(wallets, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const path = join(wallets, `${name}.key`);
  const text = `${bytesToHex(key)}\n`;
  writeFileSync(path, text, { mode: 0o600 });
  return { path, key, text };
}

describe('retiring a migrated <name>.key', () => {
  it('needs a terminal and the address typed back; then removes the .key, and the wallet still signs', async () => {
    const legacy = legacyKey('payer');
    const vault = await load();
    const address = vault.get('payer').address;

    const without = await caught(() => retireSource({ vault, name: 'payer', confirm: noTerminal }));
    expect(without.code).toBe('USAGE');
    expect(without.message).toContain('interactive terminal');
    expect(readFileSync(legacy.path, 'utf8')).toBe(legacy.text);

    const wrong = terminal('0x0000000000000000000000000000000000000000');
    const mistyped = await caught(() => retireSource({ vault, name: 'payer', confirm: wrong }));
    expect(mistyped.code).toBe('USAGE');
    expect(mistyped.message).toContain('nothing was removed');
    expect(readFileSync(legacy.path, 'utf8')).toBe(legacy.text);

    const owner = terminal(address.toLowerCase());
    const answer = await retireSource({ vault, name: 'payer', confirm: owner });
    expect(answer).toEqual({
      ok: true,
      wallet: 'payer',
      address,
      retired: legacy.path,
      copies: expect.stringContaining("the only copy of wallet payer's key is sealed"),
    });
    expect(owner.asked[0]).toContain(`removes ${legacy.path}`);
    expect(owner.asked[0]).toContain(`Type its address (${address})`);
    expect(existsSync(legacy.path)).toBe(false);
    expect(vault.copiesOf('payer')).toEqual({ made: 'migrated', kept_source: null, exports: [] });
    expect(JSON.stringify(answer)).not.toContain(legacy.key.toString('hex'));

    // A later load finds nothing to seal or report, and the wallet signs.
    const later = await load();
    expect(later.migrated).toEqual([]);
    expect(later.legacyUnread).toEqual([]);
    const opened = await later.open('payer');
    expect(Buffer.from(opened.key).equals(legacy.key)).toBe(true);
    const account = privateKeyToAccount(bytesToHex(opened.key));
    const signature = await account.signMessage({ message: 'after retire-source' });
    expect(
      await verifyMessage({ address: account.address, message: 'after retire-source', signature }),
    ).toBe(true);
    expect(account.address).toBe(address);
  }, 60_000);

  it('leaves a file that no longer holds the wallet key untouched', async () => {
    const legacy = legacyKey('payer');
    const vault = await load();
    const address = vault.get('payer').address;
    const other = `${bytesToHex(randomBytes(32))}\n`;
    writeFileSync(legacy.path, other, { mode: 0o600 });

    const error = await caught(() =>
      retireSource({ vault, name: 'payer', confirm: terminal(address) }),
    );
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain('holds another key');
    expect(error.message).toContain('it was not touched');
    expect(readFileSync(legacy.path, 'utf8')).toBe(other);
    expect(vault.copiesOf('payer')?.kept_source).toBe(legacy.path);
  }, 60_000);
});

/**
 * Runs `act` once, between `wallet retire-source` reading the file and retiring it: the first time
 * it opens the sealed wallet for its test signature, as another process (a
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

describe('the file is retired only through the descriptor it was read by', () => {
  it('a key file made at the path after the read is left byte for byte, and the refusal says so', async () => {
    const legacy = legacyKey('payer');
    const vault = await load();
    const address = vault.get('payer').address;
    const readIno = statSync(legacy.path).ino;
    const other = `${bytesToHex(randomBytes(32))}\n`;
    // No second name keeps the file read: once removed, a file system that reuses inode numbers
    // at once could give its number to the new file, unless the retiring still holds it open.
    betweenReadAndRetire(vault, () => {
      unlinkSync(legacy.path);
      writeFileSync(legacy.path, other, { mode: 0o600 });
    });

    const error = await caught(() =>
      retireSource({ vault, name: 'payer', confirm: terminal(address) }),
    );

    expect(error.code).toBe('VAULT_INVALID');
    expect(error.message).toBe(
      `${legacy.path} was not retired: it is no longer the file that was read`,
    );
    expect(readFileSync(legacy.path, 'utf8')).toBe(other);
    expect(statSync(legacy.path).ino).not.toBe(readIno);
    expect(error.message).not.toContain(legacy.key.toString('hex'));
  }, 60_000);

  it('an ordinary retire-source zeroes its file and removes it', async () => {
    const legacy = legacyKey('payer');
    const vault = await load();
    const address = vault.get('payer').address;
    // A second name for the same file, made beforehand, shows what the retiring wrote into it.
    const second = join(root, 'second-name.key');
    linkSync(legacy.path, second);

    const answer = await retireSource({ vault, name: 'payer', confirm: terminal(address) });

    expect(answer).toMatchObject({ ok: true, wallet: 'payer', retired: legacy.path });
    expect(existsSync(legacy.path)).toBe(false);
    const left = readFileSync(second);
    expect(left.length).toBe(Buffer.byteLength(legacy.text));
    expect(left.every((byte) => byte === 0)).toBe(true);
    expect(vault.copiesOf('payer')?.kept_source).toBeNull();
  }, 60_000);
});

describe('retiring an import’s kept source', () => {
  it('removes the plaintext an import kept; with none on record there is nothing to retire', async () => {
    const vault = await load();
    const seed = randomBytes(32);
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
    const address = base58Encode(publicKey);
    const file = join(root, 'id.json');
    const json = encodingsOf(seed, publicKey).find((e) => e.name === 'json-keypair')?.text ?? '';
    writeFileSync(file, json, { mode: 0o600 });

    const imported = await importWallet({ vault, file });
    expect(imported.source).toBe('kept');

    const answer = await retireSource({ vault, name: address, confirm: terminal(address) });
    expect(answer).toMatchObject({ wallet: imported.wallet, address, retired: file });
    expect(existsSync(file)).toBe(false);
    const opened = await vault.open(address);
    const message = new Uint8Array(Buffer.from('still signs'));
    expect(await verify(address, await signWithSeed(opened.key, message), message)).toBe(true);

    const again = await caught(() =>
      retireSource({ vault, name: address, confirm: terminal(address) }),
    );
    expect(again.code).toBe('USAGE');
    expect(again.message).toContain('nothing to retire');
  }, 60_000);

  it('a plaintext copy gone meanwhile: nothing is removed, and the record says so', async () => {
    const legacy = legacyKey('payer');
    const vault = await load();
    rmSync(legacy.path);
    const error = await caught(() =>
      retireSource({ vault, name: 'payer', confirm: terminal(vault.get('payer').address) }),
    );
    expect(error.message).toContain('is no longer there');
    expect(vault.copiesOf('payer')?.kept_source).toBeNull();
  }, 60_000);
});

describe('through the service', () => {
  it('walletRetireSource with no terminal is the usage failure line, the file kept', async () => {
    const legacy = legacyKey('payer');
    const service = openWalletService({
      env: { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' },
      envOwner: 'caller',
      userHome: join(root, 'user'),
      fetch: async () => new Response('', { status: 404 }),
      cwd: root,
      stderr: () => {},
    });
    const answer = (await service.walletRetireSource({
      name: 'payer',
      confirm: noTerminal,
    })) as FailureAnswer;
    expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
    expect(existsSync(legacy.path)).toBe(true);

    const listed = await service.walletList();
    if (!listed.ok) throw new Error(listed.why);
    const address = listed.wallets[0]?.address ?? '';
    const retired = await service.walletRetireSource({ name: 'payer', confirm: terminal(address) });
    expect(retired).toMatchObject({ ok: true, wallet: 'payer', retired: legacy.path });
    expect(existsSync(legacy.path)).toBe(false);
  }, 60_000);
});
