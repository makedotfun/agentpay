import { createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema, type ScanAnswer, ScanAnswerSchema } from '@agentpay/solana/contract';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Outcome, WalletError, type WalletService } from '../api.ts';
import { scan } from '../scan.ts';
import { openWalletService } from '../service.ts';

/**
 * `scan` over files and directories, against a vault the real service sealed (`walletImport`, so
 * the fingerprints are the vault step's own): each of the ten encodings planted in a file, in the
 * middle of a transcript line and inside JSON, is found and named by file, wallet address and
 * encoding; a transaction hash, a signature and a key the vault does not hold are not; a key
 * across a chunk's edge is found once; links are not followed; what cannot be read is refused,
 * never called clean; the answer holds no key byte and parses with the contract's schema. Every
 * home is a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier.
 */

let root: string;
let home: string;
let service: WalletService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-scan-'));
  home = join(root, 'agentpay');
  mkdirSync(join(root, 'user'));
  service = openWalletService({
    env: { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' },
    envOwner: 'caller',
    userHome: join(root, 'user'),
    cwd: root,
    keyring: async () => {
      throw new Error('no OS store in these tests');
    },
    fetch: async () => new Response('', { status: 404 }),
    stderr: () => {},
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

interface KeyMade {
  seed: Uint8Array;
  address: string;
  encodings: Record<KeyEncodingName, string>;
}

function freshKey(): KeyMade {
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
  return { seed, address: base58Encode(publicKey), encodings };
}

/** Seals a fresh key into the vault through the service's import, the source kept outside. */
async function importedKey(name: string): Promise<KeyMade> {
  const key = freshKey();
  const file = join(root, `${name}-source.json`);
  writeFileSync(file, key.encodings['json-keypair'], { mode: 0o600 });
  const imported = await service.walletImport({ file, name, retireSource: false });
  expect(imported.ok, JSON.stringify(imported)).toBe(true);
  rmSync(file);
  return key;
}

function answered(outcome: Outcome<ScanAnswer>): ScanAnswer {
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return ScanAnswerSchema.parse(outcome);
}

function expectNoKeyByte(answer: unknown, key: KeyMade): void {
  const json = JSON.stringify(answer);
  for (const text of Object.values(key.encodings)) expect(json).not.toContain(text);
}

async function refusal(task: Promise<unknown>): Promise<WalletError> {
  let thrown: unknown;
  try {
    await task;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(WalletError);
  return thrown as WalletError;
}

const NAMES = [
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
] as const satisfies readonly KeyEncodingName[];

describe('scan', () => {
  it('finds each of the ten encodings in a file, mid transcript line and inside JSON', async () => {
    const key = await importedKey('payer');
    const dir = join(root, 'bundle');
    const expected: { file: string; wallet: string; encoding: string }[] = [];
    for (const where of ['file', 'transcript', 'json'])
      mkdirSync(join(dir, where), { recursive: true });
    for (const name of NAMES) {
      const text = key.encodings[name];
      const files = {
        file: [join(dir, 'file', `${name}.key`), text],
        transcript: [
          join(dir, 'transcript', `${name}.log`),
          `10:00 user: deploy it\n10:01 assistant: the signer reads ${text} from the file\n10:02 done\n`,
        ],
        json: [
          join(dir, 'json', `${name}.json`),
          `${JSON.stringify({ messages: [{ role: 'tool', content: `wrote\n${text}\nto disk` }] })}\n`,
        ],
      } as const;
      for (const [path, content] of Object.values(files)) {
        writeFileSync(path, content);
        expected.push({ file: path, wallet: key.address, encoding: name });
      }
    }
    writeFileSync(join(dir, 'readme.md'), 'nothing here\n');

    const answer = answered(await service.scan({ paths: ['bundle'] }));
    expect(answer.clean).toBe(false);
    expect(answer.hits).toHaveLength(30);
    expect(answer.hits).toEqual(expect.arrayContaining(expected));
    expectNoKeyByte(answer, key);
    for (const hit of answer.hits)
      expect(Object.keys(hit).sort()).toEqual(['encoding', 'file', 'wallet']);
  }, 60_000);

  it('is clean over a transaction hash, a signature, the address and a key the vault does not hold', async () => {
    const key = await importedKey('payer');
    const other = freshKey();
    const signature = sign(
      null,
      Buffer.from('message'),
      createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, key.seed]),
        format: 'der',
        type: 'pkcs8',
      }),
    );
    const dir = join(root, 'clean');
    mkdirSync(dir);
    writeFileSync(join(dir, 'tx.log'), `signature ${base58Encode(new Uint8Array(signature))}\n`);
    writeFileSync(
      join(dir, 'hash.txt'),
      `blockhash ${base58Encode(new Uint8Array(randomBytes(32)))}\n`,
    );
    writeFileSync(join(dir, 'address.txt'), `${key.address}\n${signature.toString('hex')}\n`);
    writeFileSync(join(dir, 'other.json'), JSON.stringify(Object.values(other.encodings)));
    const answer = answered(await service.scan({ paths: [dir] }));
    expect(answer).toEqual({ ok: true, clean: true, hits: [] });
  }, 60_000);

  it('finds a key across a chunk edge once, and at the very start and end of a file', async () => {
    const key = await importedKey('payer');
    const dir = join(root, 'big');
    mkdirSync(dir);
    const text = key.encodings['base58-keypair'];
    const mib = 1024 * 1024;
    // Straddling the first chunk's edge, ending on it, starting on it, and just past it.
    const offsets = [mib - 40, mib - text.length, mib, mib + 3];
    for (const offset of offsets) {
      writeFileSync(
        join(dir, `edge-${offset}.log`),
        `${'x '.repeat(offset / 2)}${offset % 2 === 1 ? ' ' : ''}${text} ${'y '.repeat(5000)}`,
      );
    }
    writeFileSync(join(dir, 'start.txt'), `${key.encodings['hex-keypair']}\n${'z'.repeat(5000)}`);
    writeFileSync(join(dir, 'end.txt'), `${'z '.repeat(5000)}${key.encodings['json-seed-spaced']}`);
    const answer = answered(await scan({ paths: [dir], home }));
    expect(answer.hits.map((h) => [h.file.slice(dir.length + 1), h.encoding])).toEqual([
      ...offsets
        .map((offset) => `edge-${offset}.log`)
        .sort()
        .map((name) => [name, 'base58-keypair']),
      ['end.txt', 'json-seed-spaced'],
      ['start.txt', 'hex-keypair'],
    ]);
  }, 60_000);

  it('finds a key in a binary file, and names a file once per wallet and encoding', async () => {
    const key = await importedKey('payer');
    const dir = join(root, 'bin');
    mkdirSync(dir);
    const text = key.encodings['hex-seed'];
    writeFileSync(
      join(dir, 'core.bin'),
      Buffer.concat([randomBytes(4096), Buffer.from(`\u0000${text}\u0000`), randomBytes(4096)]),
    );
    writeFileSync(join(dir, 'twice.txt'), `${text}\n${text}\n${key.encodings['base64-seed']}\n`);
    const answer = answered(
      await scan({ paths: [join(dir, 'core.bin'), join(dir, 'twice.txt')], home }),
    );
    expect(answer.hits).toEqual([
      { file: join(dir, 'core.bin'), wallet: key.address, encoding: 'hex-seed' },
      { file: join(dir, 'twice.txt'), wallet: key.address, encoding: 'hex-seed' },
      { file: join(dir, 'twice.txt'), wallet: key.address, encoding: 'base64-seed' },
    ]);
  }, 60_000);

  it('names each wallet whose key a file holds', async () => {
    const a = await importedKey('alpha');
    const b = await importedKey('beta');
    const file = join(root, 'both.txt');
    writeFileSync(file, `${a.encodings['base64-keypair']} and ${b.encodings['json-keypair']}`);
    const answer = answered(await scan({ paths: [file], home }));
    expect(answer.hits).toEqual([
      { file, wallet: a.address, encoding: 'base64-keypair' },
      { file, wallet: b.address, encoding: 'json-keypair' },
    ]);
  }, 60_000);

  it('does not follow a symbolic link inside a directory, and refuses one given', async () => {
    const key = await importedKey('payer');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'key.txt'), key.encodings['hex-seed']);
    const dir = join(root, 'linked');
    mkdirSync(dir);
    symlinkSync(join(outside, 'key.txt'), join(dir, 'key-link.txt'));
    symlinkSync(outside, join(dir, 'dir-link'));
    expect(answered(await scan({ paths: [dir], home }))).toEqual({
      ok: true,
      clean: true,
      hits: [],
    });
    const refused = await refusal(scan({ paths: [dir, join(dir, 'key-link.txt')], home }));
    expect(refused.code).toBe('USAGE');
    expect(refused.message).toContain('path 2 of the 2 given is a symbolic link');
  }, 60_000);

  it('refuses a path where nothing is by its place in the list, never its text', async () => {
    await importedKey('payer');
    const missing = base58Encode(new Uint8Array(randomBytes(64)));
    const refused = await refusal(scan({ paths: [root, missing], home, cwd: root }));
    expect(refused.code).toBe('USAGE');
    expect(refused.message).toBe('nothing is at path 2 of the 2 given');
    expect((await refusal(scan({ paths: [''], home }))).message).toBe(
      'path 1 of the 1 given is empty',
    );
    expect((await refusal(scan({ paths: [], home }))).code).toBe('USAGE');

    const line = await service.scan({ paths: [missing] });
    const failure = FailureAnswerSchema.parse(line);
    expect(failure).toMatchObject({ rule: 'usage', exit: 2 });
    expect(failure.why).not.toContain(missing);
  }, 60_000);

  it('refuses a file over the size cap and one it cannot read, never calling them clean', async () => {
    await importedKey('payer');
    const dir = join(root, 'refused');
    mkdirSync(dir);
    writeFileSync(join(dir, 'large.txt'), 'a'.repeat(200));
    const large = await refusal(scan({ paths: [dir], home, maxFileBytes: 100 }));
    expect(large.code).toBe('USAGE');
    expect(large.message).toContain(join(dir, 'large.txt'));
    expect(large.message).toContain('cannot be called clean');

    if (process.getuid?.() !== 0) {
      const locked = join(root, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'secret.txt'), 'x', { mode: 0o000 });
      const unreadable = await refusal(scan({ paths: [locked], home }));
      expect(unreadable.message).toContain(join(locked, 'secret.txt'));
      expect(unreadable.message).toContain('EACCES');
    }
  }, 60_000);

  it('scans clean with no wallet in the vault, once each path is there', async () => {
    const key = freshKey();
    const file = join(root, 'key.json');
    writeFileSync(file, key.encodings['json-keypair'], { mode: 0o600 });
    expect(answered(await service.scan({ paths: [file] }))).toEqual({
      ok: true,
      clean: true,
      hits: [],
    });
    const failure = FailureAnswerSchema.parse(await service.scan({ paths: [join(root, 'nope')] }));
    expect(failure.exit).toBe(2);
  });
});
