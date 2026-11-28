import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodingsOf } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  discover,
  discoverPlaces,
  importWallet,
  MAKEFUN_KEYPAIR_ENV,
  MAKEFUN_KEYPAIR_FILE,
} from '../import.ts';
import { unlockSources } from '../unlock.ts';
import { addressOf, Vault } from '../vault.ts';

/** A fresh key, its address and every text it can appear in (for the leak check). */
function freshKey(): { keygenJson: string; base58Seed: string; address: string; texts: string[] } {
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const encodings = encodingsOf(seed, new Uint8Array(spki.subarray(spki.length - 32)));
  const text = (name: string) => encodings.find((e) => e.name === name)?.text ?? '';
  return {
    keygenJson: text('json-keypair'),
    base58Seed: text('base58-seed'),
    address: addressOf('solana', seed),
    texts: encodings.map((e) => e.text),
  };
}

function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-discover-'));
  home = join(root, 'user');
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('discover', () => {
  it('lists every place by path and address, marks what the vault holds, and no key byte', async () => {
    const keypairs = join(home, '.makefun', 'keypairs');
    const kit = join(root, 'work', 'kit');
    const a = freshKey();
    const b = freshKey();
    const named = freshKey();
    const here = freshKey();
    const parent = freshKey();
    const cli = freshKey();
    const files = {
      a: write(join(keypairs, 'a.json'), a.keygenJson),
      b: write(join(keypairs, 'b.json'), `${b.keygenJson}\n`),
      named: write(join(root, 'elsewhere', 'named.key'), named.base58Seed),
      here: write(join(kit, MAKEFUN_KEYPAIR_FILE), here.keygenJson),
      parent: write(join(root, 'work', MAKEFUN_KEYPAIR_FILE), parent.keygenJson),
      cli: write(join(home, '.config', 'solana', 'id.json'), cli.keygenJson),
    };
    // Not keys, or not in a place looked at: never listed.
    write(join(keypairs, 'notes.json'), '{"not": "a key"}');
    write(join(keypairs, 'c.txt'), freshKey().keygenJson);
    write(join(keypairs, 'empty.json'), '');

    const agentHome = join(root, 'agentpay');
    const unlock = unlockSources({
      home: agentHome,
      env: { AGENTPAY_UNLOCK: 'file' },
      keyring: async () => {
        throw new Error('the OS store is never asked in these tests');
      },
    });
    const vault = await Vault.load({ home: agentHome, unlock, userHome: home });
    await importWallet({ vault, file: files.cli, name: 'cli', retireSource: false });

    const env = { [MAKEFUN_KEYPAIR_ENV]: files.named, HOME: home };
    const answer = await discover({ home, env, cwd: kit, vault });
    expect(answer).toEqual({
      ok: true,
      found: [
        { path: files.a, family: 'solana', address: a.address, wallet: null },
        { path: files.b, family: 'solana', address: b.address, wallet: null },
        { path: files.named, family: 'solana', address: named.address, wallet: null },
        { path: files.here, family: 'solana', address: here.address, wallet: null },
        { path: files.parent, family: 'solana', address: parent.address, wallet: null },
        { path: files.cli, family: 'solana', address: cli.address, wallet: 'cli' },
      ],
    });
    const line = JSON.stringify(answer);
    for (const key of [a, b, named, here, parent, cli]) {
      for (const text of key.texts) expect(line).not.toContain(text);
    }
  }, 30_000);

  it('finds nothing in an empty home, and looks in each place once', async () => {
    const cwd = join(root, 'kit');
    mkdirSync(cwd);
    expect(await discover({ home, env: {}, cwd })).toEqual({ ok: true, found: [] });

    const file = write(join(cwd, MAKEFUN_KEYPAIR_FILE), freshKey().keygenJson);
    const env = { [MAKEFUN_KEYPAIR_ENV]: MAKEFUN_KEYPAIR_FILE };
    expect(discoverPlaces({ home, env, cwd })).toEqual([
      file,
      join(root, MAKEFUN_KEYPAIR_FILE),
      join(home, '.config', 'solana', 'id.json'),
    ]);
    const answer = await discover({ home, env, cwd });
    expect(answer.found.map((f) => f.path)).toEqual([file]);
    expect(answer.found[0]?.wallet).toBeNull();
  });
});
