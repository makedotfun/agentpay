import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FailureAnswerSchema, type ScanAnswer, ScanAnswerSchema } from '@agentpay/solana/contract';
import { type MakefunKeys, makefunKeys, textBytes } from '@agentpay/solana/fixtures-makefun';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Outcome, WalletService } from '../api.ts';
import { runSignerd, type Signerd } from '../daemon.ts';
import { policyPath } from '../policy.ts';
import { SCAN_CHUNK_OVERLAP, SCAN_MAX_FILE_BYTES } from '../scan.ts';
import { openLocalWalletService } from '../service.ts';
import {
  SIGNER_REQUEST_MAX_BYTES,
  SIGNER_SCAN_CHUNK_BYTES,
  socketWalletService,
} from '../socket.ts';
import {
  STAND_IN_ORIGIN,
  STAND_IN_WELL_KNOWN,
  standInPolicy,
  standInRails,
  standInTexts,
} from '../test-support/makefun-stand-in.ts';

/**
 * `scan` through the signer daemon's socket on the separate-user tier: the files
 * are the agent's user's, which the signer's user cannot read. Here the daemon runs inside an
 * async context marked as the signer's side, and every file call it makes under the agent's
 * directory is refused with EACCES, as the other user's home would be; the client, outside that
 * context, reads them. The client walks and reads; the daemon matches only the chunks' bytes.
 * Every home is a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier.
 */

const side = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  return {
    /** Set to 'signer' around the daemon's start: its connections run inside it. */
    als: new AsyncLocalStorage<'signer'>(),
    /** The agent's directory: what the signer's side may not read. */
    agentDir: '',
    /** File calls the signer's side made under it (each refused). */
    refused: [] as string[],
    /** File calls the signer's side made anywhere (its vault reads among them). */
    signerCalls: 0,
  };
});

/** The path a file call names, when its first argument is one. */
function pathArg(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return fileURLToPath(value);
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return undefined;
}

/** The refusal a call on the signer's side gets under the agent's directory, or undefined. */
function deniedFor(name: string, arg: unknown): NodeJS.ErrnoException | undefined {
  if (side.als.getStore() !== 'signer') return undefined;
  side.signerCalls++;
  const path = pathArg(arg);
  if (path === undefined || side.agentDir === '') return undefined;
  const full = resolve(path);
  if (full !== side.agentDir && !full.startsWith(`${side.agentDir}${sep}`)) return undefined;
  side.refused.push(name);
  return Object.assign(new Error(`EACCES: permission denied, ${name}`), {
    code: 'EACCES',
    errno: -13,
    syscall: name,
    path,
  });
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped: Record<string, unknown> = {};
  for (const name of [
    'open',
    'lstat',
    'stat',
    'readdir',
    'readFile',
    'opendir',
    'access',
    'realpath',
  ] as const) {
    const fn = real[name] as (...args: unknown[]) => Promise<unknown>;
    wrapped[name] = (...args: unknown[]) => {
      const denied = deniedFor(name, args[0]);
      return denied === undefined ? fn(...args) : Promise.reject(denied);
    };
  }
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const wrapped: Record<string, unknown> = {};
  for (const name of [
    'openSync',
    'readFileSync',
    'readdirSync',
    'lstatSync',
    'statSync',
    'accessSync',
    'realpathSync',
    'opendirSync',
    'createReadStream',
  ] as const) {
    const fn = real[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      const denied = deniedFor(name, args[0]);
      if (denied !== undefined) throw denied;
      return fn(...args);
    };
  }
  wrapped.existsSync = (path: unknown) =>
    deniedFor('existsSync', path) === undefined ? real.existsSync(path as string) : false;
  for (const name of [
    'open',
    'readFile',
    'readdir',
    'lstat',
    'stat',
    'access',
    'opendir',
  ] as const) {
    const fn = real[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      const denied = deniedFor(name, args[0]);
      if (denied === undefined) return fn(...args);
      const callback = args.at(-1) as (error: Error) => void;
      process.nextTick(() => callback(denied));
      return undefined;
    };
  }
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await standInRails(keys)).file;
});

let root: string;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-scansock-'));
  mkdirSync(join(root, 'user'));
  side.agentDir = join(root, 'agent');
  mkdirSync(side.agentDir);
  side.refused = [];
  side.signerCalls = 0;
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  side.agentDir = '';
  rmSync(root, { recursive: true, force: true });
});

interface KeyMade {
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
  return { address: base58Encode(publicKey), encodings };
}

/** Every request line the client sent and every answer line the daemon sent, through a tap. */
interface Tap {
  path: string;
  requests: string[];
  answers: string[];
  /** A request held until the promise settles (the scan's chunks, in the signature case). */
  gate?: (line: string) => Promise<void> | undefined;
}

/** A socket in front of the daemon's that forwards each connection and records both ways. */
async function tapOf(upstream: string, path: string): Promise<Tap> {
  const tap: Tap = { path, requests: [], answers: [] };
  const open = new Set<Socket>();
  const server: Server = createServer((conn) => {
    open.add(conn);
    const up = connect(upstream);
    open.add(up);
    let inbound = Buffer.alloc(0);
    let sent = false;
    let answer = '';
    conn.on('data', (chunk: Buffer) => {
      inbound = Buffer.concat([inbound, chunk]);
      const newline = inbound.indexOf(0x0a);
      if (sent || newline === -1) return;
      sent = true;
      const line = inbound.subarray(0, newline).toString('utf8');
      tap.requests.push(line);
      const forward = () => up.write(inbound);
      const held = tap.gate?.(line);
      if (held === undefined) forward();
      else void held.then(forward);
    });
    up.on('data', (chunk: Buffer) => {
      const had = answer.includes('\n');
      answer += chunk.toString('utf8');
      // Recorded before the client has it, so it is there once the client's call returns.
      if (!had && answer.includes('\n')) tap.answers.push(answer.slice(0, answer.indexOf('\n')));
      conn.write(chunk);
    });
    up.on('close', () => conn.end());
    conn.on('close', () => up.destroy());
    conn.on('error', () => {});
    up.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(path, done));
  closers.push(
    () =>
      new Promise<void>((done) => {
        for (const socket of open) socket.destroy();
        server.close(() => done());
      }),
  );
  return tap;
}

interface Setup {
  signerHome: string;
  agentDir: string;
  key: KeyMade;
  /** The signer's own user, in its own process (it can read the agent's files only in tests). */
  owner: WalletService;
  /** The agent's side: only the socket, through the tap. */
  client: WalletService;
  daemon: Signerd;
  tap: Tap;
}

async function setup(): Promise<Setup> {
  const signerHome = join(root, 'signer');
  const userHome = join(root, 'user');
  const agentDir = side.agentDir;
  const socketPath = join(root, 's.sock');
  const fetch = (async (input: Request | string | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    // Make.fun's rails from a local Make.fun server the signer's policy lists as its stand-in.
    return url === STAND_IN_WELL_KNOWN
      ? new Response(railsFile)
      : new Response('', { status: 404 });
  }) as typeof globalThis.fetch;
  const signerEnv = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
  const noStore = async (): Promise<never> => {
    throw new Error('the OS store is never asked in these tests');
  };
  const owner = openLocalWalletService({
    env: { ...signerEnv, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    cwd: agentDir,
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  const key = freshKey();
  const source = join(root, 'payer-source.json');
  writeFileSync(source, key.encodings['json-keypair'], { mode: 0o600 });
  const imported = await owner.walletImport({ file: source, name: 'payer', retireSource: false });
  if (!imported.ok) throw new Error(imported.why);
  rmSync(source);
  writeFileSync(policyPath(signerHome), JSON.stringify(standInPolicy()), { mode: 0o600 });

  const daemon = await side.als.run('signer', () =>
    runSignerd({
      home: signerHome,
      socketPath,
      env: signerEnv,
      fetch,
      now: () => new Date(NOW),
      userHome,
      keyring: noStore,
      stderr: () => {},
    }),
  );
  closers.push(() => daemon.close());
  const tap = await tapOf(socketPath, join(root, 't.sock'));
  const client = socketWalletService({ socketPath: tap.path, cwd: agentDir });
  return { signerHome, agentDir, key, owner, client, daemon, tap };
}

function answered(outcome: Outcome<ScanAnswer>): ScanAnswer {
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return ScanAnswerSchema.parse(outcome);
}

function expectNoKeyText(text: string, key: KeyMade): void {
  for (const encoding of Object.values(key.encodings)) expect(text).not.toContain(encoding);
}

interface ChunkRequest {
  bytes: Buffer;
  atStart: boolean;
  atEnd: boolean;
}

/** The scan requests that carried bytes (the first, empty one asks only how many wallets). */
function chunksOf(tap: Tap): ChunkRequest[] {
  return tap.requests
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    .filter((request) => request.method === 'scan' && request.params.bytes !== '')
    .map((request) => ({
      bytes: Buffer.from(String(request.params.bytes), 'base64'),
      atStart: request.params.atStart === true,
      atEnd: request.params.atEnd === true,
    }));
}

/** A file whose key starts `offset` bytes in, padded so the file spans more than one chunk. */
function edgeFile(path: string, offset: number, text: string): void {
  writeFileSync(
    path,
    `${'x '.repeat(Math.floor(offset / 2))}${offset % 2 === 1 ? ' ' : ''}${text} ${'y '.repeat(5000)}`,
  );
}

describe('scan through the signer socket', () => {
  it("finds a key across a chunk edge once, in files only the agent's side can read", async () => {
    const s = await setup();
    const dir = join(s.agentDir, 'bundle');
    mkdirSync(dir);
    const text = s.key.encodings['base58-keypair'];
    const edge = SIGNER_SCAN_CHUNK_BYTES;
    // Straddling the first chunk's edge, ending on it, starting on it, and just past it.
    const offsets = [edge - 40, edge - text.length, edge, edge + 3];
    for (const offset of offsets) edgeFile(join(dir, `edge-${offset}.log`), offset, text);
    writeFileSync(join(dir, 'start.txt'), `${s.key.encodings['hex-keypair']}\n${'z'.repeat(5000)}`);
    writeFileSync(
      join(dir, 'end.txt'),
      `${'z '.repeat(5000)}${s.key.encodings['json-seed-spaced']}`,
    );
    writeFileSync(join(dir, 'readme.md'), 'nothing here\n');

    const answer = answered(await s.client.scan({ paths: ['bundle'] }));
    expect(answer.hits.map((h) => [h.file.slice(dir.length + 1), h.wallet, h.encoding])).toEqual([
      ...offsets
        .map((offset) => `edge-${offset}.log`)
        .sort()
        .map((name) => [name, s.key.address, 'base58-keypair']),
      ['end.txt', s.key.address, 'json-seed-spaced'],
      ['start.txt', s.key.address, 'hex-keypair'],
    ]);
    // The same answer the scan gives in process, where the files can be read.
    expect(answer).toEqual(answered(await s.owner.scan({ paths: [dir] })));
    expectNoKeyText(JSON.stringify(answer), s.key);

    // The daemon served every chunk from the signer's side and named no file under the agent's.
    expect(side.signerCalls).toBeGreaterThan(0);
    expect(side.refused).toEqual([]);
    // Each edge file crossed in two chunks; the key was matched in the second only.
    expect(chunksOf(s.tap).length).toBeGreaterThanOrEqual(offsets.length * 2);

    // The simulation is real: the signer's side cannot read the files, so a scan by path there
    // (what the daemon did before) is refused, never clean.
    await expect(
      side.als.run('signer', () => readFile(join(dir, 'start.txt'))),
    ).rejects.toMatchObject({ code: 'EACCES' });
    const byPath = FailureAnswerSchema.parse(
      await side.als.run('signer', () => s.owner.scan({ paths: [dir] })),
    );
    expect(byPath).toMatchObject({ exit: 2, rule: 'usage' });
    expect(byPath.why).toContain('EACCES');
  }, 60_000);

  it('answers clean over a tree that holds no held key', async () => {
    const s = await setup();
    const dir = join(s.agentDir, 'clean');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(join(dir, 'address.txt'), `${s.key.address}\n`);
    writeFileSync(join(dir, 'nested', 'other.json'), JSON.stringify(freshKey().encodings));
    writeFileSync(join(dir, 'empty.txt'), '');
    edgeFile(join(dir, 'long.log'), SIGNER_SCAN_CHUNK_BYTES, s.key.address);
    expect(answered(await s.client.scan({ paths: ['clean'] }))).toEqual({
      ok: true,
      clean: true,
      hits: [],
    });
    expect(side.refused).toEqual([]);
  }, 60_000);

  it('refuses a file over the cap, a link and a missing path on the client, as in process', async () => {
    const s = await setup();
    const dir = join(s.agentDir, 'bundle');
    mkdirSync(dir);
    writeFileSync(join(dir, 'key.txt'), s.key.encodings['hex-seed']);
    const large = join(s.agentDir, 'large');
    mkdirSync(large);
    writeFileSync(join(large, 'core.bin'), '');
    truncateSync(join(large, 'core.bin'), SCAN_MAX_FILE_BYTES + 1);
    symlinkSync(join(dir, 'key.txt'), join(s.agentDir, 'key-link.txt'));
    const missing = base58Encode(new Uint8Array(randomBytes(64)));

    const cases: Array<[string[], string]> = [
      [[join(large, 'core.bin')], `${join(large, 'core.bin')} is ${SCAN_MAX_FILE_BYTES + 1} bytes`],
      [['large'], `${join(large, 'core.bin')} is ${SCAN_MAX_FILE_BYTES + 1} bytes`],
      [['bundle', 'key-link.txt'], 'path 2 of the 2 given is a symbolic link'],
      [['bundle', missing], 'nothing is at path 2 of the 2 given'],
      [[], 'scan takes one or more paths'],
    ];
    for (const [paths, why] of cases) {
      s.tap.requests.length = 0;
      const remote = FailureAnswerSchema.parse(await s.client.scan({ paths }));
      expect(remote, paths.join(' ')).toEqual(
        FailureAnswerSchema.parse(await s.owner.scan({ paths })),
      );
      expect(remote).toMatchObject({ exit: 2, rule: 'usage' });
      expect(remote.why).toContain(why);
      expect(remote.why).not.toContain(missing);
      // Refused before a byte was sent.
      expect(chunksOf(s.tap)).toEqual([]);
    }
  }, 60_000);

  it('sends only chunks under the request cap and answers no key byte, offset or content', async () => {
    const s = await setup();
    const canary = 'canary-0f3a9-not-a-key';
    const content = `${`${canary} `.repeat(70_000)}${s.key.encodings['base64-keypair']}\n${canary}`;
    writeFileSync(join(s.agentDir, 'transcript.log'), content);
    const answer = answered(await s.client.scan({ paths: ['transcript.log'] }));
    expect(answer.hits).toEqual([
      {
        file: join(s.agentDir, 'transcript.log'),
        wallet: s.key.address,
        encoding: 'base64-keypair',
      },
    ]);

    const chunks = chunksOf(s.tap);
    expect(chunks.length).toBeGreaterThan(2);
    for (const line of s.tap.requests) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(SIGNER_REQUEST_MAX_BYTES);
      expect(line).not.toContain(s.agentDir);
      const request = JSON.parse(line) as { method: string; params: object };
      expect(request.method).toBe('scan');
      expect(Object.keys(request.params).sort()).toEqual(['atEnd', 'atStart', 'bytes']);
    }
    for (const chunk of chunks) {
      expect(chunk.bytes.length).toBeLessThanOrEqual(SIGNER_SCAN_CHUNK_BYTES + SCAN_CHUNK_OVERLAP);
      expect(content.includes(chunk.bytes.toString('latin1'))).toBe(true);
    }
    expect(chunks[0]?.atStart).toBe(true);
    expect(chunks.at(-1)?.atEnd).toBe(true);

    expect(s.tap.answers).toHaveLength(s.tap.requests.length);
    for (const line of s.tap.answers) {
      const parsed = JSON.parse(line) as { ok: boolean; wallets: number; hits: object[] };
      expect(Object.keys(parsed).sort()).toEqual(['hits', 'ok', 'wallets']);
      expect(parsed).toMatchObject({ ok: true, wallets: 1 });
      for (const hit of parsed.hits)
        expect(Object.keys(hit).sort()).toEqual(['encoding', 'wallet']);
      expect(line).not.toContain(canary);
      expectNoKeyText(line, s.key);
    }
    // Only the chunks that held the key say so (the overlap carried into the last chunk holds it
    // too); the file is named once.
    const holding = chunks.map((chunk) =>
      chunk.bytes.toString('latin1').includes(s.key.encodings['base64-keypair']),
    );
    expect(holding.filter(Boolean).length).toBeGreaterThan(0);
    expect(s.tap.answers.slice(1).map((line) => line.includes('base64-keypair'))).toEqual(holding);
    expectNoKeyText(JSON.stringify(answer), s.key);
    expect(JSON.stringify(answer)).not.toContain(canary);
  }, 60_000);

  it('signs while a scan is in flight: a scan never holds the signing turn', async () => {
    const s = await setup();
    const file = join(s.agentDir, 'big.log');
    edgeFile(file, 3 * SIGNER_SCAN_CHUNK_BYTES + 10, s.key.encodings['hex-seed']);

    // Hold the scan's second chunk at the socket until the signature is answered.
    let release = () => {};
    const released = new Promise<void>((done) => {
      release = done;
    });
    let paused = () => {};
    const pausedAt = new Promise<void>((done) => {
      paused = done;
    });
    let seen = 0;
    s.tap.gate = (line) => {
      const request = JSON.parse(line) as { method: string; params: { bytes?: string } };
      if (request.method !== 'scan' || request.params.bytes === '') return undefined;
      seen++;
      if (seen !== 2) return undefined;
      paused();
      return released;
    };
    let scanDone = false;
    const scanning = s.client.scan({ paths: [file] }).then((outcome) => {
      scanDone = true;
      return outcome;
    });
    await pausedAt;

    const texts = standInTexts({
      wallet: s.key.address,
      other: keys.other.address,
      payout: keys.payout.address,
      issuedAt: ISSUED,
    });
    const signed = await s.client.signMessage({
      bytes: textBytes(texts.entryV1),
      chain: 'solana',
      origin: STAND_IN_ORIGIN,
    });
    expect(signed.ok, JSON.stringify(signed)).toBe(true);
    expect(scanDone).toBe(false);

    release();
    const answer = answered(await scanning);
    expect(answer.hits).toEqual([{ file, wallet: s.key.address, encoding: 'hex-seed' }]);
    expect(chunksOf(s.tap).length).toBeGreaterThanOrEqual(4);
  }, 60_000);
});
