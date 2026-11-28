import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WalletError } from './api.ts';
import {
  formatEnvelope,
  KDF,
  parseEnvelope,
  type VaultEnvelope,
  VaultEnvelopeSchema,
  vaultPath,
  walletNameOf,
} from './envelope.ts';

const SOLANA_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const EVM_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const b64 = (length: number): string => randomBytes(length).toString('base64');

/** An envelope with fresh random bytes in every binary field; no key is ever sealed here. */
function envelope(overrides: Partial<VaultEnvelope> = {}): VaultEnvelope {
  return {
    v: 1,
    name: 'solana',
    family: 'solana',
    address: SOLANA_ADDRESS,
    key_type: 'ed25519-seed',
    kdf: { ...KDF },
    salt: b64(16),
    cipher: 'aes-256-gcm',
    iv: b64(12),
    ct: b64(32),
    tag: b64(16),
    unlock: 'file',
    fingerprint_key: b64(32),
    fingerprints: [b64(32), b64(32)],
    created_at: '2026-11-23T12:00:00.000Z',
    ...overrides,
  };
}

/** The refusal `parseEnvelope` throws for this JSON value. */
function refusal(json: unknown): WalletError {
  try {
    parseEnvelope(JSON.stringify(json), 'wallets/solana.vault.json');
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('VAULT_INVALID');
    return error as WalletError;
  }
  throw new Error('expected a refusal');
}

describe('vault envelope', () => {
  it('parses a Solana and an EVM envelope and formats them back to the same object', () => {
    const solana = envelope();
    const evm = envelope({
      name: 'evm',
      family: 'evm',
      address: EVM_ADDRESS,
      key_type: 'secp256k1',
      unlock: 'os-store',
      retired: '2026-11-24T00:00:00Z',
    });
    for (const each of [solana, evm]) {
      const text = formatEnvelope(each);
      expect(text.endsWith('}\n')).toBe(true);
      expect(parseEnvelope(text, 'here')).toEqual(each);
    }
  });

  it('refuses an unknown v', () => {
    expect(refusal({ ...envelope(), v: 2 }).message).toMatch(/v: expected 1/);
    expect(refusal({ ...envelope(), v: undefined }).message).toMatch(/v/);
  });

  it('refuses a missing tag, and a tag of the wrong length', () => {
    const { tag: _tag, ...untagged } = envelope();
    expect(refusal(untagged).message).toMatch(/tag/);
    expect(refusal({ ...envelope(), tag: b64(8) }).message).toMatch(/tag: expected 16 bytes/);
  });

  it('refuses a family and key type that disagree', () => {
    expect(refusal(envelope({ key_type: 'secp256k1' })).message).toMatch(/key_type/);
    expect(
      refusal(envelope({ family: 'evm', address: EVM_ADDRESS, key_type: 'ed25519-seed' })).message,
    ).toMatch(/key_type/);
  });

  it("refuses an address that is not the family's", () => {
    expect(refusal(envelope({ address: EVM_ADDRESS })).message).toMatch(/address/);
    expect(
      refusal(envelope({ family: 'evm', key_type: 'secp256k1', address: SOLANA_ADDRESS })).message,
    ).toMatch(/address/);
  });

  it('refuses other scrypt parameters, another cipher and short binary fields', () => {
    refusal({ ...envelope(), kdf: { ...KDF, N: 16_384 } });
    refusal({ ...envelope(), cipher: 'aes-128-gcm' });
    refusal(envelope({ iv: b64(16) }));
    refusal(envelope({ ct: b64(31) }));
    refusal(envelope({ salt: b64(8) }));
    refusal(envelope({ ct: 'not base64!' }));
    refusal(envelope({ fingerprints: [b64(20)] }));
  });

  it('refuses an unknown field, an unknown unlock source and a bad time', () => {
    refusal({ ...envelope(), key: b64(32) });
    refusal({ ...envelope(), unlock: 'keychain' });
    refusal(envelope({ created_at: 'yesterday' }));
  });

  it('refuses text that is not JSON, naming the file', () => {
    expect(() => parseEnvelope('{"v":1', 'wallets/x.vault.json')).toThrow(
      /wallets\/x\.vault\.json is not JSON/,
    );
  });

  it('never formats an envelope the schema refuses', () => {
    expect(() => formatEnvelope(envelope({ key_type: 'secp256k1' }))).toThrow();
    expect(VaultEnvelopeSchema.safeParse(envelope()).success).toBe(true);
  });
});

describe('vault paths', () => {
  it('puts one file per wallet under wallets/', () => {
    expect(vaultPath('/home/a', 'solana-2')).toBe(
      join('/home/a', 'wallets', 'solana-2.vault.json'),
    );
    expect(walletNameOf('solana-2.vault.json')).toBe('solana-2');
    expect(walletNameOf('solana.key')).toBeUndefined();
    expect(walletNameOf('.vault.json')).toBeUndefined();
  });

  it('refuses names that could leave the directory', () => {
    for (const name of ['', '../x', 'a/b', '.hidden', 'x'.repeat(65), 'a b']) {
      expect(() => vaultPath('/home/a', name)).toThrow(
        expect.objectContaining({ code: 'WALLET_NAME_INVALID' }),
      );
    }
  });
});
