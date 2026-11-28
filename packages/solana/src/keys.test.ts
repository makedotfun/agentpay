import { createPublicKey, generateKeyPairSync, verify as nodeVerify } from 'node:crypto';
import { getBase58Decoder } from '@solana/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  base58Decode,
  base58Encode,
  encodingsOf,
  parseSolanaKey,
  SolanaKeyError,
  type SolanaKeyFormat,
  signWithSeed,
  verify,
  zero,
} from './keys.ts';

/** A fresh Ed25519 key from node:crypto: its seed, public key and the address node derives. */
function freshKey(): { seed: Uint8Array; publicKey: Uint8Array; address: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  const seed = new Uint8Array(Buffer.from(jwk.d as string, 'base64url'));
  const publicKey = new Uint8Array(Buffer.from(jwk.x as string, 'base64url'));
  return { seed, publicKey, address: getBase58Decoder().decode(publicKey) };
}

function keypairOf(seed: Uint8Array, publicKey: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(publicKey, 32);
  return bytes;
}

/** The six import forms, as a key file would hold them. */
function sixForms(seed: Uint8Array, publicKey: Uint8Array): [SolanaKeyFormat, string][] {
  const keypair = keypairOf(seed, publicKey);
  const b58 = getBase58Decoder();
  return [
    ['keygen-json', `${JSON.stringify(Array.from(keypair))}\n`],
    ['seed-json', JSON.stringify(Array.from(seed))],
    ['base58-keypair', b58.decode(keypair)],
    ['base58-seed', `  ${b58.decode(seed)}\n`],
    ['hex-keypair', Buffer.from(keypair).toString('hex')],
    ['hex-seed', Buffer.from(seed).toString('hex').toUpperCase()],
  ];
}

describe('parseSolanaKey', () => {
  it('reads the six import forms to one address, the one node:crypto derives', async () => {
    const key = freshKey();
    const forms = sixForms(key.seed, key.publicKey);
    for (const [format, text] of forms) {
      for (const input of [text, new TextEncoder().encode(text)]) {
        const parsed = await parseSolanaKey(input);
        expect(parsed.format).toBe(format);
        expect(parsed.address).toBe(key.address);
        expect(Buffer.from(parsed.seed).equals(Buffer.from(key.seed))).toBe(true);
        expect(Buffer.from(parsed.publicKey).equals(Buffer.from(key.publicKey))).toBe(true);
        zero(parsed.seed);
        expect(parsed.seed.every((b) => b === 0)).toBe(true);
      }
    }
  });

  it('refuses a keypair whose public half has a flipped bit, in every keypair form', async () => {
    const key = freshKey();
    const flipped = key.publicKey.slice();
    flipped[7] = (flipped[7] as number) ^ 0x10;
    const forms = sixForms(key.seed, flipped).filter(([format]) =>
      ['keygen-json', 'base58-keypair', 'hex-keypair'].includes(format),
    );
    expect(forms).toHaveLength(3);
    for (const [, text] of forms) {
      const error = await parseSolanaKey(text).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SolanaKeyError);
      expect((error as SolanaKeyError).reason).toBe('public_mismatch');
    }
  });

  it('refuses what is not a key', async () => {
    const key = freshKey();
    const b58 = getBase58Decoder();
    const notKeys = [
      '',
      'hello',
      '[1,2,3]',
      JSON.stringify([...Array.from(key.seed).slice(0, 31), 256]),
      JSON.stringify([...Array.from(key.seed).slice(0, 31), 1.5]),
      `${JSON.stringify(Array.from(key.seed))},`,
      Buffer.from(key.seed).toString('hex').slice(2),
      b58.decode(key.seed.subarray(0, 31)),
      Buffer.from(key.seed).toString('base64'),
      new Uint8Array([0xff, 0xfe, 0x00]),
    ];
    for (const input of notKeys) {
      const error = await parseSolanaKey(input).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SolanaKeyError);
      expect((error as SolanaKeyError).reason).toBe('unreadable');
    }
  });
});

describe('signWithSeed and verify', () => {
  it('signs with the seed; the signature verifies here and with node:crypto', async () => {
    const key = freshKey();
    const message = new TextEncoder().encode('agentpay signs these exact bytes');
    const signature = await signWithSeed(key.seed, message);
    expect(signature).toHaveLength(64);
    expect(await verify(key.address, signature, message)).toBe(true);

    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.publicKey]);
    const nodeKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    expect(nodeVerify(null, message, nodeKey, signature)).toBe(true);

    const other = freshKey();
    const tampered = message.slice();
    tampered[0] = (tampered[0] as number) ^ 1;
    expect(await verify(key.address, signature, tampered)).toBe(false);
    expect(await verify(other.address, signature, message)).toBe(false);
    expect(await verify('not an address', signature, message)).toBe(false);
    expect(await verify(key.address, signature.subarray(0, 63), message)).toBe(false);
  });
});

describe('encodingsOf', () => {
  it('gives the ten encodings, each of which reads back to the key where it is an import form', async () => {
    const key = freshKey();
    const encodings = encodingsOf(key.seed, key.publicKey);
    expect(encodings.map((e) => e.name)).toEqual([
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
    ]);
    expect(new Set(encodings.map((e) => e.text)).size).toBe(10);
    const byName = new Map(encodings.map((e) => [e.name, e.text]));
    expect(byName.get('json-keypair-spaced')).toMatch(/^\[\d+, \d+/);
    expect(Buffer.from(byName.get('base64-keypair') as string, 'base64')).toEqual(
      Buffer.from(keypairOf(key.seed, key.publicKey)),
    );
    for (const encoding of encodings) {
      if (encoding.name.startsWith('base64')) continue;
      const parsed = await parseSolanaKey(encoding.text);
      expect(parsed.address).toBe(key.address);
      zero(parsed.seed);
    }
  });
});

describe('no key byte in an error or a log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never puts the seed in an error, its stack or a log line', async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]): void => {
      logged.push(args.map(String).join(' '));
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
      vi.spyOn(console, method).mockImplementation(capture);
    }
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    });

    const key = freshKey();
    const flipped = key.publicKey.slice();
    flipped[0] = (flipped[0] as number) ^ 1;
    const secrets = encodingsOf(key.seed, key.publicKey).map((e) => e.text);
    // The seed's bytes as they would appear quoted in an error, a run of them in any form.
    secrets.push(Array.from(key.seed.subarray(0, 8)).join(','));
    secrets.push(Buffer.from(key.seed.subarray(0, 8)).toString('hex'));

    const bad = [
      ...sixForms(key.seed, flipped)
        .filter(([format]) => format.endsWith('keypair') || format === 'keygen-json')
        .map(([, text]) => text),
      `${JSON.stringify(Array.from(key.seed))}x`,
      `[${Array.from(key.seed).join(',')},999]`,
      `${Buffer.from(key.seed).toString('hex')}zz`,
      `${getBase58Decoder().decode(key.seed)}0OIl`,
      getBase58Decoder().decode(new Uint8Array([...key.seed, 7])),
    ];
    const errors: unknown[] = [];
    for (const text of bad) errors.push(await parseSolanaKey(text).catch((e: unknown) => e));
    errors.push(await signWithSeed(key.seed.subarray(0, 31), new Uint8Array(1)).catch((e) => e));
    errors.push(
      (() => {
        try {
          return encodingsOf(key.seed.subarray(0, 31), key.publicKey);
        } catch (e) {
          return e;
        }
      })(),
    );

    expect(errors).toHaveLength(bad.length + 2);
    for (const error of errors) {
      expect(error).toBeInstanceOf(SolanaKeyError);
      const e = error as SolanaKeyError;
      expect(e.cause).toBeUndefined();
      const shown = [e.message, e.stack ?? '', String(e), JSON.stringify(e)].join('\n');
      for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
    }
    const allLogs = logged.join('\n');
    for (const secret of secrets) expect(allLogs.includes(secret)).toBe(false);
  });
});

describe('base58Encode and base58Decode', () => {
  it("write and read what kit's codec does, leading zero bytes as leading 1s", () => {
    const { publicKey, address } = freshKey();
    expect(base58Encode(publicKey)).toBe(address);
    expect(base58Decode(address)).toEqual(publicKey);
    const zeros = Uint8Array.of(0, 0, 1, 255);
    expect(base58Encode(zeros)).toBe(getBase58Decoder().decode(zeros));
    expect(base58Encode(zeros).startsWith('11')).toBe(true);
    expect(base58Decode(base58Encode(zeros))).toEqual(zeros);
    expect(base58Encode(new Uint8Array())).toBe('');
    expect(base58Decode('')).toEqual(new Uint8Array());
  });

  it('refuses text that is not base58 without quoting it', () => {
    const { seed } = freshKey();
    const secret = base58Encode(seed);
    for (const text of [`${secret}0`, `${secret}O`, ` ${secret}`, `${secret}l`]) {
      let thrown: unknown;
      try {
        base58Decode(text);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RangeError);
      expect(String(thrown)).not.toContain(secret);
    }
  });
});
