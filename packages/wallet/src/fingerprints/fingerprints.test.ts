import { createHmac, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { formatEnvelope, type VaultEnvelope, vaultPath } from '../envelope.ts';
import { type FingerprintMatcher, loadMatcher, matcherOf } from '../fingerprints.ts';

/**
 * The matcher over vault fingerprints: each of the ten encodings of a held key is found alone, in
 * the middle of a transcript line and inside JSON (as a JSON string's text, escaped after a `\n`,
 * and as a JSON value); a transaction hash, a signature, the wallet's own address and another key
 * are not; no answer holds a key byte. Envelopes are written here with their fingerprints and
 * random `ct`, so nothing is ever unlocked; keys are made fresh and never printed.
 */

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-fingerprints-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

interface SolanaKeyMade {
  seed: Uint8Array;
  publicKey: Uint8Array;
  address: string;
  encodings: Record<KeyEncodingName, string>;
}

/** A fresh Ed25519 key through node only, with its ten encodings by name. */
function freshSolanaKey(): SolanaKeyMade {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  const encodings = Object.fromEntries(
    encodingsOf(seed, publicKey).map((e) => [e.name, e.text]),
  ) as Record<KeyEncodingName, string>;
  return { seed, publicKey, address: base58Encode(publicKey), encodings };
}

const b64 = (n: number): string => randomBytes(n).toString('base64');

/** An envelope as the vault seals one: the texts fingerprinted under a fresh key, `ct` random. */
function envelopeOf(
  name: string,
  family: 'solana' | 'evm',
  address: string,
  texts: readonly string[],
): VaultEnvelope {
  const fingerprintKey = randomBytes(32);
  return {
    v: 1,
    name,
    family,
    address,
    key_type: family === 'solana' ? 'ed25519-seed' : 'secp256k1',
    kdf: { name: 'scrypt', N: 65_536, r: 8, p: 1 },
    salt: b64(16),
    cipher: 'aes-256-gcm',
    iv: b64(12),
    ct: b64(32),
    tag: b64(16),
    unlock: 'file',
    fingerprint_key: fingerprintKey.toString('base64'),
    fingerprints: [...new Set(texts)].map((t) =>
      createHmac('sha256', fingerprintKey).update(t, 'utf8').digest('base64'),
    ),
    created_at: new Date().toISOString(),
  };
}

function solanaEnvelope(name: string, key: SolanaKeyMade): VaultEnvelope {
  return envelopeOf(name, 'solana', key.address, Object.values(key.encodings));
}

/** Writes envelopes into `<home>/wallets/` as the vault would (0700, 0600). */
function writeVault(home: string, envelopes: readonly VaultEnvelope[]): void {
  mkdirSync(join(home, 'wallets'), { recursive: true, mode: 0o700 });
  for (const e of envelopes) {
    writeFileSync(vaultPath(home, e.name), formatEnvelope(e), { mode: 0o600 });
  }
}

/** The places a key's text is planted: alone, mid transcript line, and inside JSON. */
function placements(text: string): Record<string, string> {
  const isArray = text.startsWith('[');
  return {
    alone: text,
    transcript: `[2026-11-24T10:00:00Z] assistant: here is the key ${text} keep it safe\n`,
    'json string': JSON.stringify({ role: 'tool', content: `the file holds ${text} and more` }),
    'json escaped': JSON.stringify({ content: `line one\n${text}\nline three` }),
    'json value': isArray
      ? JSON.stringify({ secretKey: JSON.parse(text) as number[] })
      : JSON.stringify({ secretKey: text }),
  };
}

/** No answer from a matcher holds a key's text, in any encoding. */
function expectNoKeyText(answer: unknown, key: SolanaKeyMade): void {
  const json = JSON.stringify(answer);
  for (const text of Object.values(key.encodings)) expect(json).not.toContain(text);
  expect(json).not.toContain(Buffer.from(key.seed).toString('hex'));
}

const NAMES: KeyEncodingName[] = [
  'hex-seed',
  'hex-keypair',
  'base58-seed',
  'base58-keypair',
  'base64-seed',
  'base64-keypair',
  'json-keypair',
  'json-keypair-spaced',
  'json-seed',
  'json-seed-spaced',
];

describe('matcher.find', () => {
  it('finds each of the ten encodings alone, mid transcript line and inside JSON, by wallet and encoding', () => {
    const key = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('payer', key)]);
    let checked = 0;
    for (const name of NAMES) {
      const text = key.encodings[name];
      for (const [where, planted] of Object.entries(placements(text))) {
        const spans = matcher.find(planted);
        expect(spans, `${name} ${where}`).toHaveLength(1);
        const [span] = spans;
        // JSON.stringify writes a JSON value's array compact, whatever the text planted.
        const expected =
          where === 'json value' && name.endsWith('-spaced') ? name.replace('-spaced', '') : name;
        expect(span, `${name} ${where}`).toMatchObject({
          wallet: key.address,
          name: 'payer',
          family: 'solana',
          encoding: expected,
        });
        const found = planted.slice(span?.start, span?.end);
        if (where !== 'json value') expect(found, `${name} ${where}`).toBe(text);
        expectNoKeyText(
          spans.map(({ wallet, name: n, family, encoding }) => ({ wallet, n, family, encoding })),
          key,
        );
        checked++;
      }
    }
    expect(checked).toBe(50);
  });

  it('finds a key in another case, behind 0x, unpadded, or pretty-printed', () => {
    const key = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('payer', key)]);
    const keypairBytes = JSON.parse(key.encodings['json-keypair']) as number[];
    const variants: [string, string][] = [
      [key.encodings['hex-seed'].toUpperCase(), 'hex-seed'],
      [`0x${key.encodings['hex-keypair']}`, 'hex-keypair'],
      [key.encodings['base64-seed'].replace(/=+$/, ''), 'base64-seed'],
      [key.encodings['base64-keypair'].replace(/=+$/, ''), 'base64-keypair'],
      [JSON.stringify(keypairBytes, null, 2), 'json-keypair-spaced'],
      [`[${keypairBytes.join(' ,\t')}]`, 'json-keypair-spaced'],
    ];
    for (const [text, encoding] of variants) {
      const spans = matcher.find(`key: "${text}"`);
      expect(spans, encoding).toHaveLength(1);
      expect(spans[0]?.encoding).toBe(encoding);
    }
  });

  it('finds every held key in one text, each by its own wallet, in the order they start', () => {
    const a = freshSolanaKey();
    const b = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('a', a), solanaEnvelope('b', b)]);
    const text = `b=${b.encodings['base58-keypair']} a=${a.encodings['json-seed']} again ${b.encodings['hex-seed']}`;
    expect(matcher.find(text).map((s) => [s.name, s.wallet, s.encoding])).toEqual([
      ['b', b.address, 'base58-keypair'],
      ['a', a.address, 'json-seed'],
      ['b', b.address, 'hex-seed'],
    ]);
  });

  it('does not find a transaction hash, a signature, the wallet address or a key it does not hold', () => {
    const key = freshSolanaKey();
    const other = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('payer', key)]);
    const privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, key.seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const signature = sign(null, Buffer.from('a transaction message'), privateKey);
    const texts = [
      base58Encode(new Uint8Array(randomBytes(32))),
      randomBytes(32).toString('hex'),
      base58Encode(new Uint8Array(signature)),
      signature.toString('hex'),
      signature.toString('base64'),
      `[${[...signature].join(',')}]`,
      key.address,
      Buffer.from(key.publicKey).toString('hex'),
      `[${[...key.publicKey].join(', ')}]`,
      ...Object.values(other.encodings),
    ];
    for (const text of texts) {
      expect(matcher.find(`tx ${text} done`), text.slice(0, 12)).toEqual([]);
    }
  });

  it('finds an EVM key in the forms its vault fingerprints, as `hex-key`', () => {
    const keyBytes = randomBytes(32);
    const hex = keyBytes.toString('hex');
    const address = privateKeyToAccount(`0x${hex}`).address;
    const upper = hex.toUpperCase();
    const matcher = matcherOf([
      envelopeOf('evm', 'evm', address, [`0x${hex}`, hex, `0x${upper}`, upper]),
    ]);
    for (const text of [`0x${hex}`, hex, upper, `0x${upper}`]) {
      const spans = matcher.find(`PRIVATE_KEY=${text}\n`);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({ wallet: address, family: 'evm', encoding: 'hex-key' });
    }
    expect(matcher.findInValue([...keyBytes])).toMatchObject({
      wallet: address,
      encoding: 'json-key',
    });
    expect(matcher.find(address)).toEqual([]);
  });

  it('leaves a candidate touching an edge the text continues past to the next window', () => {
    const key = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('payer', key)]);
    const text = key.encodings['base58-keypair'];
    expect(matcher.find(`x ${text}`, { atStart: true, atEnd: false })).toEqual([]);
    expect(matcher.find(`${text} x`, { atStart: false, atEnd: true })).toEqual([]);
    expect(matcher.find(`x ${text} x`, { atStart: false, atEnd: false })).toHaveLength(1);
    // Cut short by the edge, the hex keypair's first half is not taken for the seed.
    const hex = key.encodings['hex-keypair'];
    expect(matcher.find(`x ${hex.slice(0, 64)}`, { atStart: true, atEnd: false })).toEqual([]);
  });
});

describe('matcher.findInValue', () => {
  it('names the held key an array of byte values is, and nothing else', () => {
    const key = freshSolanaKey();
    const matcher = matcherOf([solanaEnvelope('payer', key)]);
    const keypair = JSON.parse(key.encodings['json-keypair']) as number[];
    const seed = JSON.parse(key.encodings['json-seed']) as number[];
    expect(matcher.findInValue(keypair)).toEqual({
      wallet: key.address,
      name: 'payer',
      family: 'solana',
      encoding: 'json-keypair',
    });
    expect(matcher.findInValue(seed)).toMatchObject({ encoding: 'json-seed' });
    expect(matcher.findInValue(Uint8Array.from(keypair))).toMatchObject({ wallet: key.address });
    expect(matcher.findInValue(Buffer.from(seed))).toMatchObject({ wallet: key.address });

    expect(matcher.findInValue([...randomBytes(64)])).toBeUndefined();
    expect(matcher.findInValue([...key.publicKey])).toBeUndefined();
    expect(matcher.findInValue(keypair.slice(0, 63))).toBeUndefined();
    expect(matcher.findInValue([...keypair.slice(0, 63), 256])).toBeUndefined();
    expect(matcher.findInValue(keypair.map(String))).toBeUndefined();
    expect(matcher.findInValue(key.encodings['json-keypair'])).toBeUndefined();
    expect(matcher.findInValue({ secretKey: keypair })).toBeUndefined();
    expect(matcher.findInValue(null)).toBeUndefined();
    expectNoKeyText(matcher.findInValue(keypair), key);
  });
});

describe('loadMatcher', () => {
  it('reads every vault file without unlocking: a random ct does not matter', () => {
    const home = join(root, 'agentpay');
    const a = freshSolanaKey();
    const b = freshSolanaKey();
    writeVault(home, [solanaEnvelope('a', a), solanaEnvelope('b', b)]);
    writeFileSync(join(home, 'wallets', 'active.solana'), 'a\n', { mode: 0o600 });
    writeFileSync(join(home, 'wallets', 'mcp-spend.json'), '{}', { mode: 0o600 });
    const matcher: FingerprintMatcher = loadMatcher(home);
    expect(matcher.wallets).toBe(2);
    expect(matcher.find(b.encodings['base64-keypair'])[0]).toMatchObject({
      name: 'b',
      wallet: b.address,
    });
    expect(matcher.find(a.encodings['hex-seed'])[0]).toMatchObject({ name: 'a' });
  });

  it('is a matcher that finds nothing with no wallets directory, or none in it', () => {
    const key = freshSolanaKey();
    const none = loadMatcher(join(root, 'nowhere'));
    expect(none.wallets).toBe(0);
    expect(none.find(key.encodings['hex-seed'])).toEqual([]);
    expect(none.findInValue(JSON.parse(key.encodings['json-seed']))).toBeUndefined();
    const home = join(root, 'empty');
    mkdirSync(join(home, 'wallets'), { recursive: true, mode: 0o700 });
    expect(loadMatcher(home).wallets).toBe(0);
  });

  it('refuses a vault file that is not a v1 envelope, never skipping it', () => {
    const home = join(root, 'agentpay');
    writeVault(home, [solanaEnvelope('a', freshSolanaKey())]);
    writeFileSync(join(home, 'wallets', 'broken.vault.json'), '{"v": 2}', { mode: 0o600 });
    let thrown: unknown;
    try {
      loadMatcher(home);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WalletError);
    expect((thrown as WalletError).code).toBe('VAULT_INVALID');
    expect((thrown as WalletError).message).toContain('broken.vault.json');
  });
});
