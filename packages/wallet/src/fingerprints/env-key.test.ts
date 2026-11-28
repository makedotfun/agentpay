import { randomBytes } from 'node:crypto';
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
import { base58Encode } from '@agentpay/solana/keys';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { loadMatcher } from '../fingerprints.ts';
import { envKeyFingerprints, keepEnvKeyFingerprints } from '../service.ts';

/**
 * The operator's own key (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`, tier `plain-file`) is a
 * key this home's processes sign with, so it is searched for like a vault's: a process that holds
 * it asks the wallet service for its fingerprints (never the key), and a run leaves them in the
 * home for the detached sender, which is never given the key. Keys are made fresh and never
 * printed.
 */

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentpay-env-key-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A fresh EVM key: its bytes, its hex and its address. */
function freshKey(): { key: Buffer; hex: string; address: string } {
  const key = randomBytes(32);
  const hex = key.toString('hex');
  return { key, hex, address: privateKeyToAccount(`0x${hex}`).address };
}

/** Each shape a 32-byte key is written in that the matcher reads. */
function shapesOf(key: Buffer): string[] {
  const hex = key.toString('hex');
  return [
    hex,
    `0x${hex}`,
    hex.toUpperCase(),
    base58Encode(key),
    key.toString('base64'),
    JSON.stringify([...key]),
  ];
}

describe("the env key's fingerprints, in a process that holds the key", () => {
  it('find the key in every shape, from AGENTPAY_PRIVATE_KEY and from AGENTPAY_KEY_FILE', () => {
    const inline = freshKey();
    const filed = freshKey();
    const file = join(home, 'operator.key');
    writeFileSync(file, `0x${filed.hex}\n`, { mode: 0o600 });
    for (const [env, made] of [
      [{ AGENTPAY_PRIVATE_KEY: inline.hex }, inline],
      [{ AGENTPAY_KEY_FILE: file }, filed],
    ] as const) {
      const prints = envKeyFingerprints(env);
      expect(prints).toBeDefined();
      // Nothing of the key is in what the service hands out.
      expect(JSON.stringify(prints)).not.toContain(made.hex);
      const matcher = loadMatcher(home, prints === undefined ? [] : [prints]);
      expect(matcher.envKeys).toBe(1);
      for (const shape of shapesOf(made.key)) {
        const spans = matcher.find(`txid ${shape} end`);
        expect(spans, 'one hit for each shape').toHaveLength(1);
        expect(spans[0]).toMatchObject({ wallet: made.address, family: 'evm' });
      }
      expect(matcher.find(`0x${freshKey().hex}`)).toEqual([]);
    }
  });

  it('are none with no env key, and CONFIG for one that is not a key, never naming it', () => {
    expect(envKeyFingerprints({})).toBeUndefined();
    const error = (() => {
      try {
        envKeyFingerprints({ AGENTPAY_PRIVATE_KEY: 'not a key' });
      } catch (thrown) {
        return thrown;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('CONFIG');
    expect(String((error as Error).message)).not.toContain('not a key');
  });
});

describe("the env key's record, for the sender that never holds the key", () => {
  it('is left beside the vault, 0600, holding no key byte, and read by every later matcher', () => {
    const made = freshKey();
    const env = { AGENTPAY_PRIVATE_KEY: made.hex };
    expect(loadMatcher(home).envKeys).toBe(0);
    expect(keepEnvKeyFingerprints(home, env)).toBe(true);
    const dir = join(home, 'wallets');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^env-key\.[0-9a-f]{32}\.json$/);
    const path = join(dir, names[0] ?? '');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = readFileSync(path, 'utf8');
    for (const shape of shapesOf(made.key)) expect(text).not.toContain(shape);
    expect(text).not.toContain(made.hex.toUpperCase());
    // The sender's matcher, given no key: it finds the env key all the same.
    const matcher = loadMatcher(home);
    expect(matcher.envKeys).toBe(1);
    expect(matcher.find(`0x${made.hex}`)[0]).toMatchObject({ wallet: made.address });
  });

  it('is written once per key: present, a later run writes nothing; another key gets its own', () => {
    const made = freshKey();
    const env = { AGENTPAY_PRIVATE_KEY: made.hex };
    keepEnvKeyFingerprints(home, env);
    const dir = join(home, 'wallets');
    const [name] = readdirSync(dir);
    const before = readFileSync(join(dir, name ?? ''), 'utf8');
    expect(keepEnvKeyFingerprints(home, env)).toBe(true);
    expect(readdirSync(dir)).toEqual([name]);
    expect(readFileSync(join(dir, name ?? ''), 'utf8')).toBe(before);
    const next = freshKey();
    keepEnvKeyFingerprints(home, { AGENTPAY_PRIVATE_KEY: next.hex });
    expect(readdirSync(dir)).toHaveLength(2);
    const matcher = loadMatcher(home);
    expect(matcher.envKeys).toBe(2);
    expect(matcher.find(`0x${next.hex}`)).toHaveLength(1);
    expect(matcher.find(`0x${made.hex}`)).toHaveLength(1);
  });

  it('leaves nothing, and answers false, with no env key or one that cannot be read; never throws', () => {
    expect(keepEnvKeyFingerprints(home, {})).toBe(false);
    expect(keepEnvKeyFingerprints(home, { AGENTPAY_PRIVATE_KEY: 'zz' })).toBe(false);
    expect(
      keepEnvKeyFingerprints(join(home, 'missing', 'deeper'), { AGENTPAY_PRIVATE_KEY: 'zz' }),
    ).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  it('is VAULT_INVALID when it does not read as a record: a matcher that skipped it would call its key clean', () => {
    mkdirSync(join(home, 'wallets'), { mode: 0o700 });
    writeFileSync(join(home, 'wallets', `env-key.${'0'.repeat(32)}.json`), '{ torn', {
      mode: 0o600,
    });
    expect(() => loadMatcher(home)).toThrow(WalletError);
  });
});
