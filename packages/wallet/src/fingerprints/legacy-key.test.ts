import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58Encode } from '@agentpay/solana/keys';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { loadMatcher } from '../fingerprints.ts';

/**
 * A `<name>.key` an earlier agentpay left in the wallets directory is a key this home loads (the
 * vault seals it when it next opens), so the matcher telemetry and `scan` search by holds it from
 * the first read, sealed or not: in every shape a 32-byte EVM key is written. Keys are made fresh
 * and never printed.
 */

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentpay-legacy-key-'));
  mkdirSync(join(home, 'wallets'), { mode: 0o700 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Writes `<name>.key` as an earlier version wrote it, answering the key's bytes. */
function legacyKey(name: string, prefix = ''): Buffer {
  const key = randomBytes(32);
  writeFileSync(join(home, 'wallets', `${name}.key`), `${prefix}${key.toString('hex')}\n`, {
    mode: 0o600,
  });
  return key;
}

describe('loadMatcher and a legacy <name>.key', () => {
  it('finds the key of a .key no vault has sealed yet, in each shape it is written in', () => {
    const key = legacyKey('main', '0x');
    const address = privateKeyToAccount(`0x${key.toString('hex')}`).address;
    const matcher = loadMatcher(home);
    expect(matcher.wallets).toBe(1);
    const shapes = [
      `0x${key.toString('hex')}`,
      key.toString('hex').toUpperCase(),
      base58Encode(key),
      key.toString('base64'),
      JSON.stringify([...key]),
    ];
    for (const shape of shapes) {
      const spans = matcher.find(`a txid of ${shape} here`);
      expect(spans, 'one hit for each shape').toHaveLength(1);
      expect(spans[0]).toMatchObject({ wallet: address, name: 'main', family: 'evm' });
    }
    expect(matcher.findInValue([...key])).toMatchObject({ wallet: address, name: 'main' });
    // Another key is not this one.
    expect(matcher.find(`0x${randomBytes(32).toString('hex')}`)).toEqual([]);
  });

  it('passes over a .key that holds no key, and a name that is no wallet name', () => {
    writeFileSync(join(home, 'wallets', 'notes.key'), 'not a key\n', { mode: 0o600 });
    const key = randomBytes(32);
    writeFileSync(join(home, 'wallets', '.hidden.key'), key.toString('hex'), { mode: 0o600 });
    const matcher = loadMatcher(home);
    expect(matcher.wallets).toBe(0);
    expect(matcher.find(key.toString('hex'))).toEqual([]);
  });

  it('is VAULT_INVALID for a .key it cannot read: a matcher that skipped it would call its key clean', () => {
    legacyKey('main');
    chmodSync(join(home, 'wallets', 'main.key'), 0o000);
    try {
      expect(() => loadMatcher(home)).toThrow(WalletError);
    } finally {
      chmodSync(join(home, 'wallets', 'main.key'), 0o600);
    }
  });
});
