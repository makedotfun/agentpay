import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type UnlockSource, WalletError } from '../api.ts';
import { parseEnvelope, type UnlockKind, vaultPath } from '../envelope.ts';
import { addressOf, gitWorktreeOf, Vault, type VaultUnlock } from '../vault.ts';

/** An unlock source held in memory, counting how often it is asked. */
function memoryUnlock(secret: Uint8Array, kind: UnlockKind = 'file') {
  let asked = 0;
  const source: UnlockSource = {
    kind,
    where: `memory (${kind})`,
    async secret() {
      asked++;
      return secret;
    },
  };
  const unlock: VaultUnlock = {
    forSeal: async () => source,
    forOpen: () => source,
  };
  return { unlock, asked: () => asked };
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

async function code(task: () => unknown): Promise<string> {
  return (await caught(task)).code;
}

const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Signs with the seed and verifies with the address's public key bytes, through node only. */
function seedSigns(seed: Uint8Array, publicKeyRaw: Uint8Array): boolean {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKeyRaw]);
  const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  const message = Buffer.from('agentpay vault test');
  return verify(null, message, publicKey, sign(null, message, privateKey));
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function fromBase58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(BASE58.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of text) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-vault-'));
  home = join(root, 'home');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('seal and open', () => {
  it('seals a Solana seed and opens it to the same key, owner-only, with no key byte on disk', async () => {
    const secret = randomBytes(32);
    const { unlock } = memoryUnlock(secret);
    const vault = await Vault.load({ home, unlock });
    const seed = randomBytes(32);
    const sealed = await vault.seal({ name: 'solana', family: 'solana', key: seed });

    expect(sealed).toMatchObject({ name: 'solana', family: 'solana', key_type: 'ed25519-seed' });
    expect(sealed.unlock).toBe('file');
    expect(seedSigns(seed, fromBase58(sealed.address))).toBe(true);

    const path = vaultPath(home, 'solana');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, 'wallets')).mode & 0o777).toBe(0o700);
    const text = readFileSync(path, 'utf8');
    expect(parseEnvelope(text, path)).toEqual(sealed);
    for (const form of [seed.toString('hex'), seed.toString('base64')]) {
      expect(text).not.toContain(form);
    }
    expect(readdirSync(join(home, 'wallets'))).toEqual(['solana.vault.json']);

    const reloaded = await Vault.load({ home, unlock });
    const opened = await reloaded.open('solana');
    expect(Buffer.from(opened.key).equals(seed)).toBe(true);
    expect(opened.envelope).toEqual(sealed);
  });

  it('seals an EVM key to its checksum address and opens it by that address', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    const sealed = await vault.seal({ name: 'evm', family: 'evm', key });
    expect(sealed.address).toBe(privateKeyToAccount(bytesToHex(key)).address);
    expect(sealed.key_type).toBe('secp256k1');
    const opened = await vault.open(sealed.address.toLowerCase());
    expect(Buffer.from(opened.key).equals(key)).toBe(true);
  });

  it('fingerprints the encodings it is given under a fresh key, never the encodings themselves', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    const hex = key.toString('hex');
    const sealed = await vault.seal({
      name: 'w',
      family: 'evm',
      key,
      encodings: [hex, hex, `0x${hex}`],
    });
    expect(sealed.fingerprints).toHaveLength(2);
    expect(readFileSync(vaultPath(home, 'w'), 'utf8')).not.toContain(hex);
  });

  it('fails authentication under another secret: LOCKED, and the key is not returned', async () => {
    const sealer = memoryUnlock(randomBytes(32));
    await (await Vault.load({ home, unlock: sealer.unlock })).seal({
      name: 'w',
      family: 'solana',
      key: randomBytes(32),
    });
    const other = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock: other.unlock });
    const error = await caught(() => vault.open('w'));
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain('memory (file)');
  });

  it('asks the source the vault names, and only to open', async () => {
    const sources: UnlockKind[] = [];
    const secret = randomBytes(32);
    const unlock: VaultUnlock = {
      forSeal: async () => ({
        kind: 'os-store',
        where: 'store',
        secret: async () => secret,
        reread: async () => secret,
      }),
      forOpen: (kind) => {
        sources.push(kind);
        return { kind, where: kind, secret: async () => secret };
      },
    };
    const vault = await Vault.load({ home, unlock });
    await vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) });
    vault.list();
    vault.get('w');
    expect(sources).toEqual([]);
    await vault.open('w');
    expect(sources).toEqual(['os-store']);
  });

  it('refuses a taken name and an address already in the vault', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    await vault.seal({ name: 'a', family: 'solana', key });
    expect(await code(() => vault.seal({ name: 'a', family: 'evm', key: randomBytes(32) }))).toBe(
      'WALLET_EXISTS',
    );
    expect(await code(() => vault.seal({ name: 'b', family: 'solana', key }))).toBe(
      'WALLET_EXISTS',
    );
    expect(readdirSync(join(home, 'wallets'))).toEqual(['a.vault.json']);
  });

  it('refuses a key that is not one', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    expect(
      await code(() => vault.seal({ name: 'z', family: 'evm', key: new Uint8Array(32) })),
    ).toBe('KEY_INVALID');
    expect(
      await code(() => vault.seal({ name: 'z', family: 'solana', key: randomBytes(31) })),
    ).toBe('KEY_INVALID');
  });
});

describe('the directory', () => {
  it('refuses a group-readable vault file, and a directory group can reach', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    await vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) });
    const path = vaultPath(home, 'w');

    chmodSync(path, 0o640);
    expect(await code(() => vault.get('w'))).toBe('VAULT_UNSAFE');
    expect(await code(() => vault.open('w'))).toBe('VAULT_UNSAFE');
    expect(await code(() => vault.list())).toBe('VAULT_UNSAFE');
    chmodSync(path, 0o600);
    expect(vault.get('w').name).toBe('w');

    chmodSync(join(home, 'wallets'), 0o750);
    expect(await code(() => vault.list())).toBe('VAULT_UNSAFE');
    expect(await code(() => Vault.load({ home, unlock }))).toBe('VAULT_UNSAFE');
  });

  it('refuses a vault file that is a symlink', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    await vault.seal({ name: 'real', family: 'solana', key: randomBytes(32) });
    symlinkSync(vaultPath(home, 'real'), vaultPath(home, 'link'));
    expect(await code(() => vault.get('link'))).toBe('VAULT_UNSAFE');
  });

  it('names a vault file that does not parse, never skipping it', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    await vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) });
    writeFileSync(vaultPath(home, 'bad'), '{"v": 2}\n', { mode: 0o600 });
    const error = await caught(() => vault.list());
    expect(error.code).toBe('VAULT_INVALID');
    expect(error.message).toContain('bad.vault.json');
  });

  it('keeps names inside the directory', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    for (const name of ['../escape', 'a/b', '.hidden', '', 'x'.repeat(65), '-dash']) {
      expect(await code(() => vault.seal({ name, family: 'solana', key: randomBytes(32) }))).toBe(
        'WALLET_NAME_INVALID',
      );
    }
    writeFileSync(join(root, 'outside.vault.json'), '{}', { mode: 0o600 });
    expect(await code(() => vault.get('../outside'))).toBe('NO_WALLET');
    expect(await code(() => vault.use('../outside'))).toBe('NO_WALLET');
    expect(readdirSync(root)).toEqual(['outside.vault.json']);
  });

  it('refuses to seal into a home inside a git worktree, and reads an empty one there', async () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const inside = join(repo, 'run', 'home');
    expect(gitWorktreeOf(inside)).toBe(repo);
    const { unlock, asked } = memoryUnlock(randomBytes(32));

    const vault = await Vault.load({ home: inside, unlock });
    expect(vault.list()).toEqual([]);
    mkdirSync(join(inside, 'wallets'), { recursive: true, mode: 0o700 });
    expect((await Vault.load({ home: inside, unlock })).list()).toEqual([]);

    const error = await caught(() =>
      vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) }),
    );
    expect(error.code).toBe('CONFIG');
    expect(error.message).toContain(repo);
    expect(asked()).toBe(0);
    expect(readdirSync(join(inside, 'wallets'))).toEqual([]);

    // A worktree's `.git` is a file.
    const worktree = join(root, 'wt');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n');
    expect(gitWorktreeOf(join(worktree, 'deep', 'er'))).toBe(worktree);
    expect(gitWorktreeOf(home)).toBeUndefined();
  });

  it("seals under a home whose user's home directory is a dotfiles repo, never under a repo below it", async () => {
    const userHome = join(root, 'user');
    mkdirSync(join(userHome, '.git'), { recursive: true });
    const agentHome = join(userHome, '.agentpay');
    const { unlock } = memoryUnlock(randomBytes(32));

    // Only the vault's check skips `~/.git`; by default (a key file to retire) it counts.
    expect(gitWorktreeOf(agentHome)).toBe(userHome);
    expect(gitWorktreeOf(agentHome, { ignoreUserHomeRepo: true, userHome })).toBeUndefined();
    const vault = await Vault.load({ home: agentHome, unlock, userHome });
    expect((await vault.seal({ name: 'w', family: 'solana', key: randomBytes(32) })).name).toBe(
      'w',
    );

    const dotRepo = join(userHome, 'projects', 'bot');
    mkdirSync(join(dotRepo, '.git'), { recursive: true });
    const inside = join(dotRepo, 'agentpay');
    expect(gitWorktreeOf(inside, { ignoreUserHomeRepo: true, userHome })).toBe(dotRepo);
    const below = await Vault.load({ home: inside, unlock, userHome });
    const error = await caught(() =>
      below.seal({ name: 'w', family: 'solana', key: randomBytes(32) }),
    );
    expect(error.code).toBe('CONFIG');
    expect(error.message).toContain(dotRepo);
    expect(error.message).toContain('AGENTPAY_HOME');

    // A repository above the user's home directory still counts.
    const outer = join(root, 'outer');
    const nestedHome = join(outer, 'home');
    mkdirSync(join(outer, '.git'), { recursive: true });
    mkdirSync(join(nestedHome, '.git'), { recursive: true });
    expect(
      gitWorktreeOf(join(nestedHome, '.agentpay'), {
        ignoreUserHomeRepo: true,
        userHome: nestedHome,
      }),
    ).toBe(outer);
  });

  it('removes only stale, owner-only seal temps whose process is gone', async () => {
    const dir = join(home, 'wallets');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const old = new Date(Date.now() - 5 * 60_000);
    const temp = (pid: number, mode = 0o600, stale = true) => {
      const name = `.${pid}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(join(dir, name), '{}\n', { mode });
      chmodSync(join(dir, name), mode);
      if (stale) utimesSync(join(dir, name), old, old);
      return name;
    };
    const removed = temp(dead);
    const kept = [
      temp(dead, 0o600, false),
      temp(process.pid),
      temp(dead, 0o644),
      `.${dead}.nothex.tmp`,
      'notes.txt',
    ];
    for (const name of kept.slice(3)) {
      writeFileSync(join(dir, name), 'x', { mode: 0o600 });
      utimesSync(join(dir, name), old, old);
    }

    const { unlock } = memoryUnlock(randomBytes(32));
    await Vault.load({ home, unlock });
    const left = readdirSync(dir);
    expect(left).not.toContain(removed);
    expect(left.sort()).toEqual([...kept].sort());
  });
});

describe('list, get, active, use', () => {
  it('lists without unlocking and keeps the wallet in use per family', async () => {
    const { unlock, asked } = memoryUnlock(randomBytes(32));
    let tick = 0;
    const now = () => new Date(Date.UTC(2026, 10, 23, 12, 0, tick++));
    const vault = await Vault.load({ home, unlock, now });
    const sol = await vault.seal({ name: 'solana', family: 'solana', key: randomBytes(32) });
    const sol2 = await vault.seal({ name: 'solana-2', family: 'solana', key: randomBytes(32) });
    const evm = await vault.seal({ name: 'evm', family: 'evm', key: randomBytes(32) });
    const seals = asked();

    expect(vault.active('solana')).toBeUndefined();
    expect(vault.active('evm')).toBeUndefined();
    vault.use('solana-2');
    vault.use(evm.address);
    expect(readFileSync(join(home, 'wallets', 'active.solana'), 'utf8')).toBe('solana-2\n');
    expect(readFileSync(join(home, 'wallets', 'active'), 'utf8')).toBe('evm\n');
    expect(statSync(join(home, 'wallets', 'active.solana')).mode & 0o777).toBe(0o600);
    expect(vault.active('solana')?.address).toBe(sol2.address);
    expect(vault.active('evm')?.address).toBe(evm.address);

    expect(vault.list()).toEqual([
      {
        name: 'evm',
        family: 'evm',
        address: evm.address,
        unlock: 'file',
        created_at: '2026-11-23T12:00:02.000Z',
        retired: null,
        in_use: true,
      },
      {
        name: 'solana',
        family: 'solana',
        address: sol.address,
        unlock: 'file',
        created_at: '2026-11-23T12:00:00.000Z',
        retired: null,
        in_use: false,
      },
      {
        name: 'solana-2',
        family: 'solana',
        address: sol2.address,
        unlock: 'file',
        created_at: '2026-11-23T12:00:01.000Z',
        retired: null,
        in_use: true,
      },
    ]);
    expect(vault.get(sol.address).name).toBe('solana');
    expect(vault.get('evm').address).toBe(evm.address);
    expect(asked()).toBe(seals);
    expect(readdirSync(join(home, 'wallets')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('answers NO_WALLET for a name or address it does not hold, or an active file naming none', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    expect(vault.list()).toEqual([]);
    expect(await code(() => vault.get('nobody'))).toBe('NO_WALLET');
    await vault.seal({ name: 'solana', family: 'solana', key: randomBytes(32) });
    writeFileSync(join(home, 'wallets', 'active.solana'), 'gone\n', { mode: 0o600 });
    expect(await code(() => vault.active('solana'))).toBe('NO_WALLET');
    writeFileSync(join(home, 'wallets', 'active'), 'solana\n', { mode: 0o600 });
    expect(await code(() => vault.active('evm'))).toBe('VAULT_INVALID');
  });

  it('refuses to put a retired wallet in use', async () => {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock });
    await vault.seal({ name: 'old', family: 'solana', key: randomBytes(32) });
    const path = vaultPath(home, 'old');
    const envelope = parseEnvelope(readFileSync(path, 'utf8'), path);
    writeFileSync(
      path,
      `${JSON.stringify({ ...envelope, retired: '2026-11-23T13:00:00.000Z' })}\n`,
    );
    expect(vault.list()[0]?.retired).toBe('2026-11-23T13:00:00.000Z');
    expect(await code(() => vault.use('old'))).toBe('USAGE');
  });

  it('derives the address a family names for a key', () => {
    const key = randomBytes(32);
    expect(addressOf('evm', key)).toBe(privateKeyToAccount(bytesToHex(key)).address);
    expect(seedSigns(key, fromBase58(addressOf('solana', key)))).toBe(true);
  });
});

describe('a seal is read back before it answers', () => {
  /** A source that sealed under `sealed` and answers each later read from `reads`, in turn. */
  function shifting(sealed: Uint8Array, reads: Array<Uint8Array | Error>) {
    let asked = 0;
    const next = async (): Promise<Uint8Array> => {
      const value = reads[Math.min(asked++, reads.length - 1)];
      if (value instanceof Error) throw value;
      if (value === undefined) throw new Error('no read');
      return value;
    };
    const store: UnlockSource = {
      kind: 'os-store',
      where: 'a store that changed',
      secret: async () => sealed,
      reread: next,
    };
    const unlock: VaultUnlock = {
      forSeal: async () => store,
      forOpen: (kind) => ({ kind, where: 'a store that changed', secret: next }),
    };
    return { unlock, reads: () => asked };
  }

  it('a store that answers another secret on the read-back: sealed again under that one, and it opens', async () => {
    const atSeal = randomBytes(32);
    const held = randomBytes(32);
    const { unlock } = shifting(atSeal, [held]);
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    const sealed = await vault.seal({ name: 'w', family: 'solana', key });
    expect(readdirSync(join(home, 'wallets'))).toEqual(['w.vault.json']);
    const path = vaultPath(home, 'w');
    expect(parseEnvelope(readFileSync(path, 'utf8'), path)).toEqual(sealed);
    expect(Buffer.from((await vault.open('w')).key).equals(key)).toBe(true);

    // Sealed under the secret the store holds, not the one it answered first.
    const first = memoryUnlock(atSeal, 'os-store');
    const old = await Vault.load({ home, unlock: first.unlock });
    expect(await code(() => old.open('w'))).toBe('LOCKED');
  });

  it('a seal that never reads back makes no wallet: the file is removed, and no key text is said', async () => {
    const { unlock, reads } = shifting(randomBytes(32), [randomBytes(32), randomBytes(32)]);
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    const error = await caught(() => vault.seal({ name: 'w', family: 'solana', key }));
    expect(error.code).toBe('VAULT_INVALID');
    expect(error.message).toContain('no wallet was made');
    expect(error.message).toContain('the key is still only in memory');
    for (const form of [key.toString('hex'), key.toString('base64')]) {
      expect(error.message).not.toContain(form);
    }
    expect(reads()).toBe(2);
    expect(readdirSync(join(home, 'wallets'))).toEqual([]);
    expect(vault.list()).toEqual([]);
  });

  it('a secret that cannot be read again makes no wallet, and says why', async () => {
    const gone = new WalletError('LOCKED', 'the OS store did not answer: no answer within 2000 ms');
    const { unlock } = shifting(randomBytes(32), [gone]);
    const vault = await Vault.load({ home, unlock });
    const error = await caught(() =>
      vault.seal({ name: 'w', family: 'evm', key: randomBytes(32) }),
    );
    expect(error.code).toBe('LOCKED');
    expect(error.message).toContain('no wallet was made');
    expect(error.message).toContain('no answer within 2000 ms');
    expect(readdirSync(join(home, 'wallets'))).toEqual([]);
  });

  it('reads the file from disk, not the envelope it wrote', async () => {
    const secret = randomBytes(32);
    let corrupt = true;
    const source: UnlockSource = {
      kind: 'file',
      where: 'memory',
      secret: async () => secret,
      reread: async () => {
        // Between write and read-back, the file on disk loses its tag, once.
        const path = vaultPath(home, 'w');
        if (corrupt) {
          corrupt = false;
          const envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
          const tag = Buffer.alloc(16).toString('base64');
          writeFileSync(path, JSON.stringify({ ...envelope, tag }));
        }
        return secret;
      },
    };
    const unlock: VaultUnlock = { forSeal: async () => source, forOpen: () => source };
    const vault = await Vault.load({ home, unlock });
    const key = randomBytes(32);
    await vault.seal({ name: 'w', family: 'solana', key });
    expect(corrupt).toBe(false);
    expect(Buffer.from((await vault.open('w')).key).equals(key)).toBe(true);
  });
});

describe('retire and successorOf (the rotate step)', () => {
  const AT = '2026-11-24T08:00:00.000Z';

  async function twoWallets() {
    const { unlock } = memoryUnlock(randomBytes(32));
    const vault = await Vault.load({ home, unlock, now: () => new Date(AT) });
    const oldKey = randomBytes(32);
    const old = await vault.seal({ name: 'old', family: 'solana', key: oldKey });
    const next = await vault.seal({ name: 'next', family: 'solana', key: randomBytes(32) });
    return { vault, old, oldKey, next };
  }

  it('keeps the key sealed exactly as it was, sets retired, and records the successor', async () => {
    const { vault, old, oldKey, next } = await twoWallets();
    const path = vaultPath(home, 'old');
    const before = parseEnvelope(readFileSync(path, 'utf8'), path);

    const retired = vault.retire(old.address, 'next');

    expect(retired).toEqual({ ...before, retired: AT });
    expect(parseEnvelope(readFileSync(path, 'utf8'), path)).toEqual({ ...before, retired: AT });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(Buffer.from((await vault.open('old')).key).equals(oldKey)).toBe(true);
    expect(vault.successorOf('old')).toEqual({ name: 'next', address: next.address, at: AT });
    expect(vault.successorOf(old.address)?.name).toBe('next');
    expect(vault.successorOf('next')).toBeUndefined();
    expect(statSync(vault.successorsPath).mode & 0o777).toBe(0o600);
    expect(vault.list().map((w) => [w.name, w.retired])).toEqual([
      ['next', null],
      ['old', AT],
    ]);
    expect(await code(() => vault.use('old'))).toBe('USAGE');
    expect(readdirSync(join(home, 'wallets')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('answers a retire again in favour of the same successor as it is, and refuses another', async () => {
    const { vault } = await twoWallets();
    await vault.seal({ name: 'third', family: 'solana', key: randomBytes(32) });
    const first = vault.retire('old', 'next');

    expect(vault.retire('old', 'next')).toEqual(first);
    const other = await caught(() => vault.retire('old', 'third'));
    expect(other.code).toBe('USAGE');
    expect(other.message).toContain('in favour of next');
    expect(vault.successorOf('old')?.name).toBe('next');
  });

  it('refuses itself, a wallet of the other family and a retired wallet as successor, changing nothing', async () => {
    const { vault } = await twoWallets();
    await vault.seal({ name: 'evm', family: 'evm', key: randomBytes(32) });
    await vault.seal({ name: 'gone', family: 'solana', key: randomBytes(32) });
    vault.retire('gone', 'next');

    expect(await code(() => vault.retire('old', 'old'))).toBe('USAGE');
    expect(await code(() => vault.retire('old', 'evm'))).toBe('USAGE');
    expect(await code(() => vault.retire('old', 'gone'))).toBe('USAGE');
    expect(await code(() => vault.retire('old', 'nobody'))).toBe('NO_WALLET');
    expect(vault.get('old').retired).toBeUndefined();
    expect(vault.successorOf('old')).toBeUndefined();
  });

  it('holds a record left by a retire cut short not in force, and writes it again', async () => {
    const { vault, next } = await twoWallets();
    await vault.seal({ name: 'third', family: 'solana', key: randomBytes(32) });
    writeFileSync(
      vault.successorsPath,
      JSON.stringify({ v: 1, wallets: { old: { name: 'third', address: next.address, at: AT } } }),
      { mode: 0o600 },
    );

    expect(vault.successorOf('old')).toBeUndefined();
    vault.retire('old', 'next');
    expect(vault.successorOf('old')).toEqual({ name: 'next', address: next.address, at: AT });
  });

  it('names a successor record it cannot read or that group can reach, never guessing', async () => {
    const { vault } = await twoWallets();
    vault.retire('old', 'next');

    writeFileSync(vault.successorsPath, '{"v":1,"wallets":{"old":{"name":"next"}}}', {
      mode: 0o600,
    });
    expect(await code(() => vault.successorOf('old'))).toBe('VAULT_INVALID');
    writeFileSync(vault.successorsPath, 'not json', { mode: 0o600 });
    expect(await code(() => vault.successorOf('old'))).toBe('VAULT_INVALID');
    chmodSync(vault.successorsPath, 0o644);
    expect(await code(() => vault.successorOf('old'))).toBe('VAULT_UNSAFE');
  });
});
