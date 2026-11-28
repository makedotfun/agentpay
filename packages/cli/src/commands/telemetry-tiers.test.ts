import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58Encode } from '@agentpay/solana/keys';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import { createRecorder } from '@agentpay/telemetry/recorder';
import type { TierName } from '@agentpay/telemetry/schema';
import { spoolDir, spoolSink, spoolStats } from '@agentpay/telemetry/spool';
import { keepEnvKeyFingerprints, openWalletService } from '@agentpay/wallet/service';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, VERSION } from '../cli.ts';
import type { CliStdin } from '../frame.ts';
import { cliTelemetry } from '../telemetry.ts';

/**
 * `agentpay telemetry flush` screens each spool file by the file's OWN tier, never by where the
 * flusher runs: every file is searched for this home's vault keys, and a file written over a
 * signer's socket is searched by the signer's scan too. A file whose search cannot be made (no
 * socket, the daemon gone) waits in the spool; the other files of the same claim are posted.
 */

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

let root: string;
let home: string;
let env: Record<string, string>;
let servers: Server[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-telemetry-tiers-'));
  home = join(root, 'agentpay');
  mkdirSync(join(root, 'user'));
  env = { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' };
  servers = [];
});

afterEach(async () => {
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  rmSync(root, { recursive: true, force: true });
});

const emptyStdin: CliStdin = {
  isTTY: false,
  async *[Symbol.asyncIterator]() {},
};

type Json = Record<string, unknown>;

/** `agentpay telemetry flush` through `run()`, posting to a fake endpoint that takes every batch. */
async function flush(
  extra: Record<string, string> = {},
): Promise<{ line: Json; bodies: string[] }> {
  const bodies: string[] = [];
  const fetch = (async (_input: URL | string | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  }) as typeof globalThis.fetch;
  const stdout: string[] = [];
  const exit = await run(['telemetry', 'flush'], {
    stdin: emptyStdin,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: () => undefined,
    env: { ...env, ...extra },
    cwd: root,
    service: {
      userHome: join(root, 'user'),
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch,
    },
  });
  expect(exit).toBe(0);
  expect(stdout).toHaveLength(1);
  return { line: JSON.parse(stdout[0] ?? 'null') as Json, bodies };
}

/** Seals a fresh Solana key into the home's vault (its file kept outside it): answers its seed. */
async function sealKey(): Promise<Buffer> {
  const seed = randomBytes(32);
  const file = join(root, 'key.txt');
  writeFileSync(file, seed.toString('hex'), { mode: 0o600 });
  const service = openWalletService({
    env: { ...env },
    envOwner: 'caller',
    cwd: root,
    userHome: join(root, 'user'),
    stderr: () => {},
    keyring: async () => {
      throw new Error('no OS store in these tests');
    },
  });
  const answer = await service.walletImport({ file, chain: 'solana', name: 'main' });
  expect(answer).toMatchObject({ ok: true });
  return seed;
}

/** A `txid` the table admits that carries `seed` (its 64 bytes begin with it), in base58. */
function txidHolding(seed: Buffer): string {
  return base58Encode(Buffer.concat([seed, randomBytes(32)]));
}

/** A txid no key is in: 64 random bytes in base58. */
function cleanTxid(): string {
  return base58Encode(randomBytes(64));
}

/**
 * One raw capture, as a CLI run on `tier` spools it after its answer line: a `wallet.op` whose
 * caller-chosen `txid` is `txid`, and its `cli.verb`.
 */
function spoolCapture(tier: TierName, txid: string, chain = SOLANA): void {
  const recorder = createRecorder({
    mode: 'on',
    deferred: true,
    install: 'unread',
    surface: 'cli',
    version: VERSION,
    env: {},
    sink: spoolSink({ home, makeHome: true }),
    tier,
  });
  const trace = recorder.op('sign_transaction');
  trace.set({ chain, txid });
  trace.end({ exit: 0 });
  recorder.verb({ verb: 'sign-transaction', exit: 0, code: 'signed', ms: 3 });
  recorder.closeSync();
}

/**
 * A fake signer daemon on a temp socket: a `scan` of bytes holding one of `held` answers a hit,
 * anything else none.
 */
async function signer(held: readonly string[] = []) {
  const path = join(root, `s-${servers.length}.sock`);
  const scanned: string[] = [];
  const server = createServer((conn) => {
    let text = '';
    conn.on('data', (chunk) => {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end < 0) return;
      const asked = JSON.parse(text.slice(0, end)) as { params?: { bytes?: string } };
      const bytes = Buffer.from(asked.params?.bytes ?? '', 'base64').toString('latin1');
      scanned.push(bytes);
      const hits = held.some((key) => bytes.includes(key))
        ? [{ wallet: 'signer-main', encoding: 'base58-keypair' }]
        : [];
      conn.end(`${JSON.stringify({ ok: true, wallets: 1, hits })}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return { path, scanned };
}

describe("a flush screens each file by the file's own tier", () => {
  it("searches a local run's capture for this home's keys though the flusher names a signer socket", async () => {
    const seed = await sealKey();
    const leaked = txidHolding(seed);
    const clean = cleanTxid();
    spoolCapture('encrypted-file', leaked);
    spoolCapture('encrypted-file', clean);
    const daemon = await signer();
    const { line, bodies } = await flush({ AGENTPAY_SIGNER_SOCKET: daemon.path });
    expect(bodies.join('\n')).not.toContain(leaked);
    // The clean file of the same claim is posted, its txid and both verbs with it.
    expect(bodies.join('\n')).toContain(clean);
    expect(line).toMatchObject({ posted: 3, dropped: 1, kept: 0 });
    expect(spoolStats(home).events).toBe(0);
  });

  it('keeps a file written over a socket while no socket answers, and posts it once one does', async () => {
    spoolCapture('separate-principal', cleanTxid());
    // No socket named and a home named: the flusher has no signer to ask.
    const alone = await flush();
    expect(alone.bodies).toEqual([]);
    expect(alone.line).toMatchObject({ posted: 0, dropped: 0, kept: 2 });
    expect(spoolStats(home).events).toBe(2);
    // Kept as it was written: unmarked, for a flusher that can ask the signer.
    expect(readdirSync(spoolDir(home)).some((name) => name.includes('.screened.'))).toBe(false);

    const daemon = await signer();
    const answered = await flush({ AGENTPAY_SIGNER_SOCKET: daemon.path });
    expect(daemon.scanned.length).toBeGreaterThan(0);
    expect(answered.bodies).toHaveLength(1);
    expect(answered.line).toMatchObject({ posted: 2, dropped: 0, kept: 0 });
    expect(JSON.parse(answered.bodies[0] ?? '{}').tier).toBe('separate-principal');
    expect(spoolStats(home).events).toBe(0);
  });

  it("keeps the socket's file and posts the local one of the same claim when the daemon is gone", async () => {
    const local = cleanTxid();
    const remote = cleanTxid();
    spoolCapture('encrypted-file', local);
    spoolCapture('separate-principal', remote);
    const gone = join(root, 'gone.sock');
    const { line, bodies } = await flush({ AGENTPAY_SIGNER_SOCKET: gone });
    expect(existsSync(gone)).toBe(false);
    expect(bodies.join('\n')).toContain(local);
    expect(bodies.join('\n')).not.toContain(remote);
    expect(line).toMatchObject({ posted: 2, dropped: 0, kept: 2 });
  });

  it("drops the event that holds the signer's key in a file written over its socket", async () => {
    const signerKey = cleanTxid();
    spoolCapture('separate-principal', signerKey);
    const daemon = await signer([signerKey]);
    const { line, bodies } = await flush({ AGENTPAY_SIGNER_SOCKET: daemon.path });
    expect(bodies.join('\n')).not.toContain(signerKey);
    expect(line).toMatchObject({ posted: 1, dropped: 1, kept: 0 });
  });

  it("drops the event that holds this home's key in a file written over a socket", async () => {
    const seed = await sealKey();
    const leaked = txidHolding(seed);
    spoolCapture('separate-principal', leaked);
    const daemon = await signer();
    const { line, bodies } = await flush({ AGENTPAY_SIGNER_SOCKET: daemon.path });
    expect(bodies.join('\n')).not.toContain(leaked);
    expect(line).toMatchObject({ posted: 1, dropped: 1, kept: 0 });
  });
});

describe("a flush and the operator's env key (tier plain-file), which it is never given", () => {
  const BASE = 'eip155:8453';
  const hex = randomBytes(32).toString('hex');
  const withKey = (): Record<string, string> => ({ AGENTPAY_PRIVATE_KEY: hex });

  it('keeps a plain-file capture while the home holds no record of the key, and posts it once one is there', async () => {
    const clean = `0x${'ab'.repeat(32)}`;
    spoolCapture('plain-file', `0x${hex}`, BASE);
    spoolCapture('plain-file', clean, BASE);
    spoolCapture('encrypted-file', cleanTxid());
    const first = await flush();
    expect(first.bodies.join('\n')).not.toContain(hex);
    expect(first.bodies.join('\n')).not.toContain(clean);
    expect(first.line).toMatchObject({ posted: 2, dropped: 0, kept: 4 });
    // What a run on the key leaves for the sender: the key's fingerprints, never the key.
    expect(keepEnvKeyFingerprints(home, withKey())).toBe(true);
    const second = await flush();
    expect(second.bodies.join('\n')).not.toContain(hex);
    expect(second.bodies.join('\n')).toContain(clean);
    expect(second.line).toMatchObject({ posted: 3, dropped: 1, kept: 0 });
  });

  it('is left its record by a run on the key before the run writes its capture', async () => {
    const stdout: string[] = [];
    const exit = await run(['address', '--chain', BASE], {
      stdin: emptyStdin,
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: () => undefined,
      env: { ...env, ...withKey() },
      cwd: root,
      service: {
        userHome: join(root, 'user'),
        keyring: async () => {
          throw new Error('no OS store in these tests');
        },
        fetch: async () => {
          throw new Error('no network in these tests');
        },
      },
      telemetry: cliTelemetry({ env: { ...env, ...withKey() }, version: VERSION }),
    });
    expect(exit).toBe(0);
    expect(JSON.parse(stdout[0] ?? '{}')).toMatchObject({ tier: 'plain-file' });
    const records = readdirSync(join(home, 'wallets')).filter((name) =>
      name.startsWith('env-key.'),
    );
    expect(records).toHaveLength(1);
    expect(spoolStats(home).events).toBeGreaterThan(0);
    // A leak of the key in a later capture of the same home is searched for by the flusher.
    spoolCapture('plain-file', `0x${hex}`, BASE);
    const { bodies, line } = await flush();
    expect(bodies.join('\n')).not.toContain(hex);
    expect(line).toMatchObject({ kept: 0 });
    expect(Number(line.dropped)).toBeGreaterThan(0);
  });
});
