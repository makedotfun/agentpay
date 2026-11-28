import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodingsOf } from '@agentpay/solana/keys';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KeyCopiesLine, Outcome, StatusAnswer, WalletService } from '../api.ts';
import { openWalletService } from '../service.ts';

/**
 * `status` says, per wallet, where its key is: sealed here; a plaintext copy kept
 * at a place (a migrated `<name>.key`, or an import's source), named with the owner's terminal verb
 * that retires it; an export on record; or none. A `<name>.key` that could not be sealed is named
 * for its wallet, and the rest of the vault answers. File tier, temp homes, no network.
 */

let root: string;
let home: string;
let service: WalletService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-status-copies-'));
  home = join(root, 'agentpay');
  mkdirSync(join(root, 'user'));
  service = openWalletService({
    env: { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' },
    envOwner: 'caller',
    userHome: join(root, 'user'),
    fetch: async () => {
      throw new Error('no network in these tests');
    },
    cwd: root,
    stderr: () => {},
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function ok<T>(outcome: Outcome<T>): T {
  if ((outcome as { ok: boolean }).ok !== true) {
    throw new Error(`expected an ok answer, got ${JSON.stringify(outcome)}`);
  }
  return outcome as T;
}

function line(answer: StatusAnswer, wallet: string): KeyCopiesLine {
  const found = answer.key_copies.find((c) => c.wallet === wallet);
  if (found === undefined) throw new Error(`no key_copies line for ${wallet}`);
  return found;
}

describe('status says where each wallet key is', () => {
  it('a migrated .key: sealed and a plaintext copy kept, the retire verb the owner’s; a bad one named', async () => {
    const wallets = join(home, 'wallets');
    mkdirSync(wallets, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const keyPath = join(wallets, 'payer.key');
    writeFileSync(keyPath, `${bytesToHex(key)}\n`, { mode: 0o600 });
    writeFileSync(join(wallets, 'active'), 'payer\n', { mode: 0o600 });
    const badPath = join(wallets, 'broken.key');
    writeFileSync(badPath, 'garbled\n', { mode: 0o600 });

    const answer = ok(await service.status());

    const payer = line(answer, 'payer');
    expect(payer).toEqual({
      wallet: 'payer',
      address: privateKeyToAccount(bytesToHex(key)).address,
      sealed: join(wallets, 'payer.vault.json'),
      plaintext: keyPath,
      exported: null,
      unread: null,
      says: expect.stringContaining(`a plaintext copy of this key is still at ${keyPath}`),
    });
    expect(payer.says).toContain("the wallet's owner retires it at a terminal");
    expect(payer.says).toContain('agentpay wallet retire-source --name payer');
    const evm = answer.wallets.find((w) => w.family === 'evm');
    expect(evm?.backup).toContain(`a plaintext copy of this key is still at ${keyPath}`);

    const broken = line(answer, 'broken');
    expect(broken).toMatchObject({ address: null, sealed: null, plaintext: badPath });
    expect(broken.unread).toContain('does not hold a 32-byte hex private key');
    expect(broken.says).toContain('could not be sealed and is kept');
    expect(JSON.stringify(answer)).not.toContain(key.toString('hex'));
  }, 60_000);

  it('a new wallet: sealed, no other copy; an export on record once made', async () => {
    const made = ok(await service.walletNew({ chain: 'solana' }));
    const before = line(ok(await service.status()), 'solana');
    expect(before).toMatchObject({ plaintext: null, exported: null, unread: null });
    expect(before.sealed).toBe(join(home, 'wallets', 'solana.vault.json'));
    expect(before.says).toContain('no other copy of this key exists');
    expect(before.says).toContain("the wallet's owner makes one at a terminal");

    const out = join(root, 'backup.json');
    ok(
      await service.walletExport({
        name: 'solana',
        out,
        confirm: { interactive: true, ask: async () => made.address },
      }),
    );
    const after = line(ok(await service.status()), 'solana');
    expect(after.exported).toEqual({ path: out, at: expect.any(String), present: true });
    expect(after.says).toContain(`exported to ${out}`);
  }, 60_000);

  it('an import that kept its source: the plaintext copy at its place, every wallet listed', async () => {
    ok(await service.walletNew({ chain: 'solana' }));
    const seed = randomBytes(32);
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
    const file = join(root, 'id.json');
    writeFileSync(
      file,
      encodingsOf(seed, publicKey).find((e) => e.name === 'json-keypair')?.text ?? '',
      { mode: 0o600 },
    );
    const imported = ok(await service.walletImport({ file, name: 'imported' }));
    expect(imported.source).toBe('kept');

    const answer = ok(await service.status());
    expect(answer.key_copies.map((c) => c.wallet)).toEqual(['imported', 'solana']);
    expect(line(answer, 'imported')).toMatchObject({ plaintext: file, unread: null });
    expect(line(answer, 'imported').says).toContain('(kept at import)');
    expect(line(answer, 'solana').plaintext).toBeNull();
  }, 60_000);
});
