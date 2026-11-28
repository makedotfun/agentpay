import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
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
import { bytesToHex, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UnlockSource } from '../api.ts';
import { vaultPath } from '../envelope.ts';
import { importWallet } from '../import.ts';
import { type LegacyKeyIssue, Vault, type VaultUnlock } from '../vault.ts';

function memoryUnlock(secret: Uint8Array): VaultUnlock {
  const source: UnlockSource = { kind: 'file', where: 'memory', secret: async () => secret };
  return { forSeal: async () => source, forOpen: () => source };
}

/** The one `.key` a load could not seal: the vault still loads, and names it. */
function onlyIssue(vault: Vault): LegacyKeyIssue {
  expect(vault.legacyUnread).toHaveLength(1);
  return vault.legacyUnread[0] as LegacyKeyIssue;
}

let root: string;
let home: string;
let wallets: string;
let unlock: VaultUnlock;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-migrate-'));
  home = join(root, 'home');
  wallets = join(home, 'wallets');
  mkdirSync(wallets, { recursive: true, mode: 0o700 });
  unlock = memoryUnlock(randomBytes(32));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A `<name>.key` as the MCP server's earlier `Wallets.create` wrote it: hex and a newline, 0600. */
function writeKey(name: string, key: Uint8Array, mode = 0o600): string {
  const path = join(wallets, `${name}.key`);
  writeFileSync(path, `${bytesToHex(key)}\n`, { mode });
  return path;
}

describe('migrating <name>.key files', () => {
  it('seals each .key in place, proves it, and keeps the .key on record', async () => {
    const a = randomBytes(32);
    const b = randomBytes(32);
    const aPath = writeKey('alice', a);
    const bPath = writeKey('bob', b);
    const aText = readFileSync(aPath, 'utf8');
    writeFileSync(join(wallets, 'active'), 'bob\n', { mode: 0o600 });

    const vault = await Vault.load({ home, unlock });
    expect(vault.migrated).toEqual(['alice', 'bob']);
    expect(vault.legacyUnread).toEqual([]);
    expect(readFileSync(aPath, 'utf8')).toBe(aText);
    expect(readdirSync(wallets).sort()).toEqual([
      'active',
      'alice.key',
      'alice.vault.json',
      'bob.key',
      'bob.vault.json',
    ]);
    expect(vault.copiesOf('alice')).toEqual({ made: 'migrated', kept_source: aPath, exports: [] });
    expect(vault.copiesOf('bob')).toEqual({ made: 'migrated', kept_source: bPath, exports: [] });
    expect(statSync(vaultPath(home, 'alice')).mode & 0o777).toBe(0o600);

    const alice = await vault.open('alice');
    expect(Buffer.from(alice.key).equals(a)).toBe(true);
    expect(alice.envelope).toMatchObject({
      family: 'evm',
      key_type: 'secp256k1',
      address: privateKeyToAccount(bytesToHex(a)).address,
    });
    expect(alice.envelope.fingerprints.length).toBeGreaterThan(0);
    expect(readFileSync(vaultPath(home, 'alice'), 'utf8')).not.toContain(a.toString('hex'));
    // The EVM wallet in use stays in use.
    expect(vault.active('evm')?.name).toBe('bob');
  });

  it('does nothing on a second open, and never reads the kept .key again', async () => {
    const keyPath = writeKey('w', randomBytes(32));
    await Vault.load({ home, unlock });
    const before = readFileSync(vaultPath(home, 'w'), 'utf8');
    const mtime = statSync(vaultPath(home, 'w')).mtimeMs;
    // A file no one can read: a load that read it again would report it.
    chmodSync(keyPath, 0o000);

    const again = await Vault.load({ home, unlock });
    expect(again.migrated).toEqual([]);
    expect(again.legacyUnread).toEqual([]);
    expect(readFileSync(vaultPath(home, 'w'), 'utf8')).toBe(before);
    expect(statSync(vaultPath(home, 'w')).mtimeMs).toBe(mtime);
    expect(readdirSync(wallets).sort()).toEqual(['w.key', 'w.vault.json']);
    chmodSync(keyPath, 0o600);
  });

  it('finishes a migration cut short: the vault written, the .key still there', async () => {
    const key = randomBytes(32);
    const sealed = await (await Vault.load({ home, unlock })).seal({
      name: 'w',
      family: 'evm',
      key,
    });
    const before = readFileSync(vaultPath(home, 'w'), 'utf8');
    const keyPath = writeKey('w', key);

    const vault = await Vault.load({ home, unlock });
    expect(vault.migrated).toEqual(['w']);
    expect(existsSync(keyPath)).toBe(true);
    expect(vault.copiesOf('w')?.kept_source).toBe(keyPath);
    expect(readFileSync(vaultPath(home, 'w'), 'utf8')).toBe(before);
    expect(vault.get('w').address).toBe(sealed.address);
  });

  it('keeps a .key whose vault holds another key, and says so', async () => {
    await (await Vault.load({ home, unlock })).seal({
      name: 'w',
      family: 'evm',
      key: randomBytes(32),
    });
    const keyPath = writeKey('w', randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    const issue = onlyIssue(vault);
    expect(issue).toMatchObject({ wallet: 'w', path: keyPath });
    expect(issue.why).toContain('hold different keys');
    expect(existsSync(keyPath)).toBe(true);
    expect(vault.copiesOf('w')).toBeUndefined();
  });

  it('reads a .key under the owner-only rule: a group-readable one is reported and kept', async () => {
    const keyPath = writeKey('w', randomBytes(32), 0o640);
    const vault = await Vault.load({ home, unlock });
    expect(onlyIssue(vault)).toMatchObject({ wallet: 'w', path: keyPath });
    expect(onlyIssue(vault).why).toContain('chmod 600');
    expect(existsSync(keyPath)).toBe(true);
    expect(existsSync(vaultPath(home, 'w'))).toBe(false);
  });

  it('reports a .key that holds no key, without echoing what it holds', async () => {
    writeFileSync(join(wallets, 'w.key'), 'not-a-key-but-secret-looking\n', { mode: 0o600 });
    const vault = await Vault.load({ home, unlock });
    expect(onlyIssue(vault).why).toContain('does not hold a 32-byte hex private key');
    expect(onlyIssue(vault).why).not.toContain('secret-looking');
  });

  it('does not seal a .key into a home inside a git worktree, and says so', async () => {
    mkdirSync(join(root, '.git'));
    const keyPath = writeKey('w', randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    expect(onlyIssue(vault).why).toContain('git worktree');
    expect(existsSync(keyPath)).toBe(true);
    expect(existsSync(vaultPath(home, 'w'))).toBe(false);
    // Only the legacy file is reported per wallet: sealing a new wallet, or an import, there is
    // still refused for the whole vault.
    await expect(
      vault.seal({ name: 'fresh', family: 'evm', key: randomBytes(32) }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    const source = join(root, 'elsewhere.key');
    writeFileSync(source, `${bytesToHex(randomBytes(32))}\n`, { mode: 0o600 });
    await expect(importWallet({ vault, file: source, chain: 'eip155:8453' })).rejects.toMatchObject(
      { code: 'CONFIG' },
    );
    expect(existsSync(source)).toBe(true);
  });

  it('a bad .key beside a good one: the good one seals and signs, the bad one is reported', async () => {
    const good = randomBytes(32);
    const goodPath = writeKey('good', good);
    const badPath = join(wallets, 'bad.key');
    writeFileSync(badPath, 'garbled\n', { mode: 0o600 });

    const vault = await Vault.load({ home, unlock });
    expect(vault.migrated).toEqual(['good']);
    expect(onlyIssue(vault)).toMatchObject({ wallet: 'bad', path: badPath });
    expect(existsSync(badPath)).toBe(true);
    expect(existsSync(goodPath)).toBe(true);
    expect(vault.list().map((w) => w.name)).toEqual(['good']);
    const opened = await vault.open('good');
    expect(Buffer.from(opened.key).equals(good)).toBe(true);
  });

  it('a legacy .key survives the first load, and the wallet still signs after it', async () => {
    const key = randomBytes(32);
    const keyPath = writeKey('payer', key);
    const text = readFileSync(keyPath, 'utf8');
    const address = privateKeyToAccount(bytesToHex(key)).address;

    for (const load of ['first', 'second']) {
      const vault = await Vault.load({ home, unlock });
      expect(readFileSync(keyPath, 'utf8'), load).toBe(text);
      expect(statSync(keyPath).mode & 0o777, load).toBe(0o600);
      const opened = await vault.open('payer');
      const account = privateKeyToAccount(bytesToHex(opened.key));
      const message = `still signs after the ${load} load`;
      const signature = await account.signMessage({ message });
      expect(await verifyMessage({ address, message, signature }), load).toBe(true);
    }
  });

  it('leaves files that are not wallet keys alone', async () => {
    writeFileSync(join(wallets, 'mcp-spend.json'), '{}\n', { mode: 0o600 });
    writeFileSync(join(wallets, '..key'), 'x', { mode: 0o600 });
    const vault = await Vault.load({ home, unlock });
    expect(vault.migrated).toEqual([]);
    expect(readdirSync(wallets).sort()).toEqual(['..key', 'mcp-spend.json']);
  });
});

describe('a .key is recorded as sealed only after the vault on disk reads back', () => {
  /** A file-tier unlock that corrupts `w.vault.json` on disk on its first `times` read-backs. */
  function corrupting(times: number): { unlock: VaultUnlock; corrupted: () => number } {
    const secret = randomBytes(32);
    let corrupted = 0;
    const source: UnlockSource = {
      kind: 'file',
      where: 'memory',
      secret: async () => secret,
      reread: async () => {
        const path = vaultPath(home, 'w');
        if (corrupted < times && existsSync(path)) {
          corrupted++;
          const envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
          const ct = Buffer.from(envelope.ct ?? '', 'base64');
          ct[0] = (ct[0] ?? 0) ^ 0xff;
          // Same file, rewritten in place: as a disk or another writer would leave it.
          writeFileSync(path, `${JSON.stringify({ ...envelope, ct: ct.toString('base64') })}\n`);
        }
        return secret;
      },
    };
    return {
      unlock: { forSeal: async () => source, forOpen: () => source },
      corrupted: () => corrupted,
    };
  }

  it('keeps the .key when the written file is corrupted between write and read-back', async () => {
    const key = randomBytes(32);
    const keyPath = writeKey('w', key);
    const before = readFileSync(keyPath, 'utf8');
    const { unlock: bad, corrupted } = corrupting(2);

    const vault = await Vault.load({ home, unlock: bad });
    expect(corrupted()).toBe(2);
    const { why } = onlyIssue(vault);
    expect(why).toContain('no wallet was made');
    expect(why).toContain(`${keyPath} was not sealed and is kept`);
    expect(why).not.toContain(key.toString('hex'));
    expect(readFileSync(keyPath, 'utf8')).toBe(before);
    expect(readdirSync(wallets)).toEqual(['w.key']);
  });

  it('seals again once when only the first read-back fails, and keeps the .key on record', async () => {
    const key = randomBytes(32);
    const keyPath = writeKey('w', key);
    const { unlock: once, corrupted } = corrupting(1);
    const vault = await Vault.load({ home, unlock: once });
    expect(corrupted()).toBe(1);
    expect(vault.migrated).toEqual(['w']);
    expect(existsSync(keyPath)).toBe(true);
    expect(Buffer.from((await vault.open('w')).key).equals(key)).toBe(true);
    expect(vault.copiesOf('w')).toEqual({ made: 'migrated', kept_source: keyPath, exports: [] });
  });
});
