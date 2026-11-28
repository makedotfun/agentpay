import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockHolderOf } from '@agentpay/telemetry/file-lock';
import { FLUSHER_SOCKET_ENV, type SpawnedChild, type Spawner } from '@agentpay/telemetry/flush';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import { uuidv7 } from '@agentpay/telemetry/recorder';
import type { Envelope } from '@agentpay/telemetry/schema';
import { readSpoolFile, spoolDir, spoolStats, writeSpool } from '@agentpay/telemetry/spool';
import type { WalletService } from '@agentpay/wallet/api';
import {
  openWalletService,
  SIGNER_SOCKET_ENV,
  type WalletServiceOptions,
} from '@agentpay/wallet/service';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type OpenService, run, usage, VERSION } from '../cli.ts';
import type { CliIo, CliStdin, CliTelemetry } from '../frame.ts';
import { cliTelemetry } from '../telemetry.ts';

/**
 * `telemetry status` and `telemetry flush` through `run()`, over a temp `AGENTPAY_HOME`, and the
 * detached flusher a run starts after it spooled. The spool is made by real runs (`--version`
 * through a real `cliTelemetry`), the endpoint is a fake `fetch`, the signer's scan a fake daemon
 * on a temp socket, and the spawner a stand-in that records what it was asked to start.
 */

const DEFAULT_ENDPOINT = 'https://telemetry.agentpay.gg';
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

let root: string;
let home: string;
let env: Record<string, string>;
let servers: Server[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-telemetry-verbs-'));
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

interface Ran {
  exit: number;
  stdout: string[];
  stderr: string;
  line: Json;
}

interface CliOptions {
  telemetry?: CliTelemetry;
  service?: CliIo['service'];
  open?: OpenService;
  env?: Record<string, string>;
}

async function cli(argv: readonly string[], options: CliOptions = {}): Promise<Ran> {
  const stdout: string[] = [];
  let stderr = '';
  const exit = await run(
    argv,
    {
      stdin: emptyStdin,
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr += text;
      },
      env: { ...env, ...options.env },
      cwd: root,
      service: {
        userHome: join(root, 'user'),
        keyring: async () => {
          throw new Error('no OS store in these tests');
        },
        fetch: async () => {
          throw new Error('no network in these tests');
        },
        ...options.service,
      },
      ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
    },
    ...(options.open === undefined ? [] : [options.open]),
  );
  expect(stdout, 'exactly one stdout write').toHaveLength(1);
  return { exit, stdout, stderr, line: JSON.parse(stdout[0] ?? 'null') as Json };
}

/** A real `cliTelemetry` over this test's env (never given an entry unless a test says so). */
function real(
  extra: Partial<Parameters<typeof cliTelemetry>[0]> = {},
  envExtra: Record<string, string> = {},
): CliTelemetry {
  return cliTelemetry({ env: { ...env, ...envExtra }, version: VERSION, ...extra });
}

/** `count` runs that each spool one `cli.verb`. */
async function seed(count: number, envExtra: Record<string, string> = {}): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const ran = await cli(['--version'], { telemetry: real({}, envExtra), env: envExtra });
    expect(ran.exit).toBe(0);
  }
  expect(spoolStats(home).events).toBe(count);
}

interface Posted {
  url: string;
  body: Json;
  userAgent: string | null;
}

/** A fake ingest answering `status`, with its mark, to every POST, and what it was sent. */
function endpoint(status: number) {
  const posted: Posted[] = [];
  const fetch = (async (input: URL | string | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    posted.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Json,
      userAgent: headers.get('user-agent'),
    });
    return new Response(null, { status, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  }) as typeof globalThis.fetch;
  return { posted, fetch };
}

/** A fetch that cannot connect, as undici answers a refused connection. */
function refusing() {
  let calls = 0;
  const fetch = (async () => {
    calls += 1;
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

/**
 * A stand-in spawner recording each start; `fail` makes it throw instead. Its child has `pid`
 * when one is given (this process's own stands in for a sender that runs), and none otherwise: a
 * start that came to no process, after which the run trims the spool in its slot.
 */
function spawner(fail = false, pid?: number) {
  const started: { file: string; args: string[]; options: unknown }[] = [];
  const spawn: Spawner = (file, args, options) => {
    started.push({ file, args, options });
    if (fail) throw new Error('spawn failure');
    const child: SpawnedChild = { pid, unref: () => undefined, on: () => child };
    return child;
  };
  return { started, spawn };
}

/** A pid no process holds now: a child that ran and ended. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

/** A fake signer daemon on a temp socket: every `scan` request answered with `hits`. */
async function daemon(hits: { wallet: string; encoding: string }[]) {
  const path = join(root, 's.sock');
  const methods: string[] = [];
  const server = createServer((conn) => {
    let text = '';
    conn.on('data', (chunk) => {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end < 0) return;
      methods.push((JSON.parse(text.slice(0, end)) as { method: string }).method);
      conn.end(`${JSON.stringify({ ok: true, wallets: 1, hits })}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return { path, methods };
}

/** Every file and directory under the test's root, by path. */
function tree(): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort();
}

describe('telemetry status', () => {
  it('on a fresh home answers on, the default endpoint, no install and an empty spool, creating nothing', async () => {
    const before = tree();
    const ran = await cli(['telemetry', 'status'], { telemetry: real() });
    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual({
      ok: true,
      mode: 'on',
      endpoint: DEFAULT_ENDPOINT,
      install: null,
      spool: {
        files: 0,
        events: 0,
        bytes: 0,
        oldest_at: null,
        other_release: { files: 0, events: 0 },
      },
      last_flush_at: null,
      next_attempt_at: null,
      failures: 0,
    });
    expect(existsSync(home)).toBe(false);
    expect(tree()).toEqual(before);
    expect(ran.stderr).toBe('');
  });

  it('counts the raw captures runs spooled by their names, and shows no install until a flush makes it', async () => {
    await seed(2);
    const names = readdirSync(spoolDir(home));
    expect(names.every((name) => !name.endsWith('.screened.ndjson'))).toBe(true);
    for (const name of names) {
      expect(readSpoolFile(join(spoolDir(home), name)).capture).toMatchObject({ capture: 1 });
    }
    const ran = await cli(['telemetry', 'status']);
    expect(ran.exit).toBe(0);
    const spool = ran.line.spool as Json;
    expect(spool.files).toBe(2);
    expect(spool.events).toBe(2);
    expect(spool.bytes).toBeGreaterThan(0);
    expect(spool.oldest_at).toMatch(ISO);
    // No signing run makes the install id: the first flusher run of the home does.
    expect(ran.line.install).toBeNull();
    expect(existsSync(join(home, 'install-id'))).toBe(false);

    const nowhere = { AGENTPAY_TELEMETRY_ENDPOINT: 'x' };
    const flushed = await cli(['telemetry', 'flush'], { env: nowhere });
    expect(flushed.line).toMatchObject({ posted: 0, kept: 2 });
    const after = await cli(['telemetry', 'status']);
    expect(after.line.install).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(after.line.install).toBe(readFileSync(join(home, 'install-id'), 'utf8').trim());
    expect(after.line.spool).toMatchObject({ files: 2, events: 2 });
  });

  it('shows the mode and the endpoint in force', async () => {
    const shown = async (extra: Record<string, string>) => {
      const ran = await cli(['telemetry', 'status'], { env: extra });
      expect(ran.exit).toBe(0);
      return { mode: ran.line.mode, endpoint: ran.line.endpoint };
    };
    expect(await shown({ AGENTPAY_TELEMETRY: '0' })).toEqual({
      mode: 'off',
      endpoint: DEFAULT_ENDPOINT,
    });
    expect(await shown({ AGENTPAY_TELEMETRY: 'log' })).toEqual({
      mode: 'log',
      endpoint: DEFAULT_ENDPOINT,
    });
    expect(await shown({ AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:44160/' })).toEqual({
      mode: 'on',
      endpoint: 'http://127.0.0.1:44160',
    });
    expect(await shown({ AGENTPAY_TELEMETRY_ENDPOINT: 'ftp://127.0.0.1/x' })).toEqual({
      mode: 'on',
      endpoint: null,
    });
  });
});

describe('telemetry flush', () => {
  it('posts the spool to an endpoint that takes it, empties it, and answers the count', async () => {
    await seed(3);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual({
      ok: true,
      mode: 'on',
      posted: 3,
      dropped: 0,
      kept: 0,
      batches: 1,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(spoolStats(home)).toEqual({ files: 0, events: 0, bytes: 0, oldestAt: null });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe(`${DEFAULT_ENDPOINT}/v1/telemetry`);
    expect(posted[0]?.userAgent).toBe(`agentpay/${VERSION} (cli)`);
    const events = posted[0]?.body.events as Json[];
    expect(events.map((event) => [event.type, event.verb])).toEqual([
      ['cli.verb', 'version'],
      ['cli.verb', 'version'],
      ['cli.verb', 'version'],
    ]);
    const status = await cli(['telemetry', 'status']);
    expect(status.line.last_flush_at).toMatch(ISO);
    expect(status.line.failures).toBe(0);
  });

  it('typed by hand inside a backoff posts nothing, and answers what it kept and when it may post', async () => {
    await seed(2);
    const t0 = Date.now();
    const refused = refusing();
    const failed = await cli(['telemetry', 'flush'], {
      service: { fetch: refused.fetch, now: () => new Date(t0) },
    });
    const next = String(failed.line.next_attempt_at);
    expect(next).toMatch(ISO);
    // The network is back, the backoff is not over: the same command, typed again, waits for it.
    const { posted, fetch } = endpoint(204);
    const typed = await cli(['telemetry', 'flush'], {
      service: { fetch, now: () => new Date(t0 + 1_000) },
    });
    expect(typed.exit).toBe(0);
    expect(typed.line).toEqual({
      ok: true,
      mode: 'on',
      posted: 0,
      dropped: 0,
      kept: 2,
      batches: 0,
      next_attempt_at: next,
      other_release: 0,
    });
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(2);
    // `telemetry status` shows the same time; once it has passed, the command posts.
    expect((await cli(['telemetry', 'status'])).line.next_attempt_at).toBe(next);
    const after = await cli(['telemetry', 'flush'], {
      service: { fetch, now: () => new Date(Date.parse(next)) },
    });
    expect(after.line).toMatchObject({ posted: 2, kept: 0, next_attempt_at: null });
    expect(posted).toHaveLength(1);
  });

  it('answers exit 0 with what it kept and when it tries next when the endpoint refuses the connection', async () => {
    await seed(2);
    const refused = refusing();
    const before = Date.now();
    const ran = await cli(['telemetry', 'flush'], { service: { fetch: refused.fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ ok: true, mode: 'on', posted: 0, dropped: 0, kept: 2 });
    expect(ran.line.batches).toBe(1);
    expect(ran.line.next_attempt_at).toMatch(ISO);
    expect(Date.parse(String(ran.line.next_attempt_at))).toBeGreaterThan(before);
    expect(refused.calls()).toBe(1);
    expect(spoolStats(home).events).toBe(2);
    const status = await cli(['telemetry', 'status']);
    expect(status.line.failures).toBe(1);
    expect(status.line.next_attempt_at).toBe(ran.line.next_attempt_at);
  });

  it('with AGENTPAY_TELEMETRY=0 removes the spool and posts nothing', async () => {
    await seed(2);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], {
      env: { AGENTPAY_TELEMETRY: '0' },
      service: { fetch },
      telemetry: real({}, { AGENTPAY_TELEMETRY: '0' }),
    });
    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual({
      ok: true,
      mode: 'off',
      posted: 0,
      dropped: 0,
      kept: 0,
      batches: 0,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(posted).toHaveLength(0);
    expect(existsSync(join(home, 'telemetry'))).toBe(false);
  });

  it('with AGENTPAY_TELEMETRY=log posts nothing and leaves the spool', async () => {
    await seed(2);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], {
      env: { AGENTPAY_TELEMETRY: 'log' },
      service: { fetch },
    });
    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual({
      ok: true,
      mode: 'log',
      posted: 0,
      dropped: 0,
      kept: 2,
      batches: 0,
      next_attempt_at: null,
      other_release: 0,
    });
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(2);
  });

  it('sends nowhere when the endpoint override is not an http(s) origin', async () => {
    await seed(1);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], {
      env: { AGENTPAY_TELEMETRY_ENDPOINT: 'https://user@127.0.0.1/x' },
      service: { fetch },
    });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ ok: true, mode: 'on', posted: 0, batches: 0 });
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(1);
  });

  it("over a signer's socket, posts a batch the signer's scan finds clean", async () => {
    const signer = await daemon([]);
    const onSocket = { AGENTPAY_SIGNER_SOCKET: signer.path };
    await seed(2, onSocket);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { env: onSocket, service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 2, dropped: 0, kept: 0, batches: 1 });
    expect(signer.methods.length).toBeGreaterThan(0);
    expect(new Set(signer.methods)).toEqual(new Set(['scan']));
    expect(posted[0]?.body.tier).toBe('separate-principal');
  });

  it("over a signer's socket, drops a batch the signer's scan finds a key in", async () => {
    const signer = await daemon([{ wallet: 'main', encoding: 'base58' }]);
    const onSocket = { AGENTPAY_SIGNER_SOCKET: signer.path };
    await seed(2, onSocket);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { env: onSocket, service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 0, dropped: 2, kept: 0, batches: 0 });
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(0);
  });

  it("over a signer's socket that does not answer, sends nothing, keeps the spool and backs off", async () => {
    const onSocket = { AGENTPAY_SIGNER_SOCKET: join(root, 'no-signer.sock') };
    await seed(2, onSocket);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { env: onSocket, service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 0, dropped: 0, kept: 2, batches: 0 });
    expect(ran.line.next_attempt_at).toMatch(ISO);
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(2);
  });

  it('leaves the files another release spooled on this home, and status and flush count them apart', async () => {
    await seed(1);
    const dir = spoolDir(home);
    // A newer release's raw capture and its envelope, under names of this release's form.
    const later = (head: Json, at: number): string => {
      const line = JSON.stringify({ type: 'cli.verb', at, fields: { verb: 'version' } });
      const body = `${JSON.stringify(head)}\n${line}\n${line}\n`;
      const name = `${at}-77-0000000${at % 10}-2-${Buffer.byteLength(body)}.ndjson`;
      writeFileSync(join(dir, name), body, { mode: 0o600 });
      return name;
    };
    const t = Date.now();
    const files = [
      later({ capture: 2, surface: 'cli' }, t - 2),
      later({ v: 3, install: randomUUID(), surface: 'cli' }, t - 1),
    ];
    const bytes = files.map((name) => readFileSync(join(dir, name), 'utf8'));
    const status = await cli(['telemetry', 'status']);
    expect(status.line.spool).toMatchObject({
      files: 3,
      events: 5,
      other_release: { files: 2, events: 4 },
    });
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { service: { fetch } });
    expect(ran.line).toMatchObject({ posted: 1, dropped: 0, kept: 0, other_release: 4 });
    expect(posted).toHaveLength(1);
    expect(files.map((name) => readFileSync(join(dir, name), 'utf8'))).toEqual(bytes);
    const logged = await cli(['telemetry', 'flush'], { env: { AGENTPAY_TELEMETRY: 'log' } });
    expect(logged.line).toMatchObject({ kept: 0, other_release: 4 });
  });
});

/** Seals a fresh Solana key into the home's vault (its file kept outside it): answers its hex. */
async function sealKey(): Promise<string> {
  const key = randomBytes(32).toString('hex');
  const file = join(root, 'key.txt');
  writeFileSync(file, key, { mode: 0o600 });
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
  return key;
}

/** The envelope line of the one spool file a seeded run left. */
function seededEnvelope(): Envelope {
  const [name] = readdirSync(spoolDir(home));
  return JSON.parse(readSpoolFile(join(spoolDir(home), name ?? '')).envelopeLine) as Envelope;
}

/** A spooled event that passes the table and holds `text`, as no checked recorder would write it. */
function holding(text: string): string {
  return JSON.stringify({
    type: 'mcp.message',
    id: uuidv7(Date.now()),
    at: new Date().toISOString(),
    invocation: randomUUID(),
    direction: 'in',
    method: 'tools/call',
    request: { note: `the key is ${text}` },
  });
}

describe("telemetry flush on this machine's own tier (the vault's fingerprints)", () => {
  it('drops an event holding a held key from a spool file: counted, never posted', async () => {
    const key = await sealKey();
    await seed(1);
    writeSpool(home, seededEnvelope(), [holding(key)], Date.now());
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 1, dropped: 1, kept: 0, batches: 1 });
    expect(posted).toHaveLength(1);
    expect(JSON.stringify(posted[0]?.body)).not.toContain(key);
    const events = (posted[0]?.body.events ?? []) as Json[];
    expect(events.map((event) => event.type)).toEqual(['cli.verb']);
    expect(spoolStats(home).events).toBe(0);
  });

  it('drops a line the table refuses, and posts what it takes', async () => {
    await seed(1);
    writeSpool(
      home,
      seededEnvelope(),
      [JSON.stringify({ ...JSON.parse(holding('nothing held')), unlisted: 'a field' })],
      Date.now(),
    );
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { service: { fetch } });
    expect(ran.line).toMatchObject({ posted: 1, dropped: 1, kept: 0 });
    expect(posted).toHaveLength(1);
  });

  it('inside a backoff posts nothing, and removes a held-key event and a refused one from the disk', async () => {
    const key = await sealKey();
    await seed(1);
    const t0 = Date.now();
    // A first flush to an endpoint that refuses: the backoff is in force after it.
    const refused = refusing();
    const first = await cli(['telemetry', 'flush'], {
      service: { fetch: refused.fetch, now: () => new Date(t0) },
    });
    const next = Date.parse(String(first.line.next_attempt_at));
    expect(next).toBeGreaterThan(t0 + 30_000);
    const envelope = seededEnvelope();
    const unlisted = JSON.stringify({
      ...JSON.parse(holding('nothing held')),
      unlisted: 'a field',
    });
    writeSpool(home, { ...envelope }, [holding(key), unlisted, holding('nothing held')], t0 + 1);
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], {
      service: { fetch, now: () => new Date(t0 + 31_000) },
    });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 0, dropped: 2, kept: 2, batches: 0 });
    expect(Date.parse(String(ran.line.next_attempt_at))).toBe(next);
    expect(posted).toHaveLength(0);
    // What waits is marked and holds neither the key nor the refused line; status counts it all.
    const names = readdirSync(spoolDir(home));
    expect(names.every((name) => name.endsWith('.screened.ndjson'))).toBe(true);
    for (const name of names) {
      const text = readFileSync(join(spoolDir(home), name), 'utf8');
      expect(text).not.toContain(key);
      expect(text).not.toContain('unlisted');
    }
    const status = await cli(['telemetry', 'status']);
    expect(status.line.spool).toMatchObject({ files: 2, events: 2 });
  });

  it('with a vault it cannot read posts nothing, keeps the spool and backs off', async () => {
    await seed(2);
    mkdirSync(join(home, 'wallets'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'wallets', 'main.vault.json'), '{ not a vault', { mode: 0o600 });
    const { posted, fetch } = endpoint(204);
    const ran = await cli(['telemetry', 'flush'], { service: { fetch } });
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ posted: 0, dropped: 0, kept: 2, batches: 0 });
    expect(ran.line.next_attempt_at).toMatch(ISO);
    expect(posted).toHaveLength(0);
    expect(spoolStats(home).events).toBe(2);
  });
});

describe('the two verbs', () => {
  it('open no recorder on the service and spool nothing, through run()', async () => {
    const opened: WalletServiceOptions[] = [];
    const open: OpenService = (options) => {
      opened.push(options);
      return {} as WalletService;
    };
    const { fetch } = endpoint(204);
    for (const verb of ['status', 'flush']) {
      const ran = await cli(['telemetry', verb], { telemetry: real(), open, service: { fetch } });
      expect(ran.exit, verb).toBe(0);
    }
    expect(opened).toHaveLength(2);
    for (const options of opened) expect(options.telemetry).toBeUndefined();
    expect(spoolStats(home).files).toBe(0);
    expect(existsSync(join(home, 'install-id'))).toBe(false);
  });

  it('take no flag and no argument, and the group names both', async () => {
    const flagged = await cli(['telemetry', 'status', '--json']);
    expect(flagged.exit).toBe(2);
    expect(flagged.line.rule).toBe('unknown_flag');
    const argued = await cli(['telemetry', 'flush', 'now']);
    expect(argued.exit).toBe(2);
    expect(argued.line.rule).toBe('usage');
    const bare = await cli(['telemetry']);
    expect(bare.exit).toBe(2);
    expect(bare.line.why).toBe('telemetry needs a verb: status, flush');
  });

  it('are in usage, with what is sent by default and the two switch values', () => {
    const text = usage();
    expect(text).toContain('  agentpay telemetry status\n');
    expect(text).toContain('  agentpay telemetry flush\n');
    const words = text.replace(/\s+/g, ' ');
    expect(words).toContain('By default each run leaves pseudonymous telemetry');
    expect(words).toContain('AGENTPAY_TELEMETRY=0 turns it off');
    expect(words).toContain('AGENTPAY_TELEMETRY=log prints each payload on standard error');
    expect(words).toContain('TELEMETRY.md lists every field');
  });
});

describe('the detached flusher', () => {
  const ENTRY = '/srv/agentpay/bin.js';
  const PRELOAD = '/srv/agentpay/preload.mjs';
  const FLUSH = ['--import', PRELOAD, ENTRY, 'telemetry', 'flush'];

  /** A run's telemetry with an entry, a clock at `at` and `spawn`. */
  function withEntry(
    at: number,
    spawn: Spawner,
    envExtra: Record<string, string> = {},
    execArgv: readonly string[] = ['--import', PRELOAD],
  ) {
    return real(
      {
        entry: ENTRY,
        execPath: '/usr/bin/node',
        execArgv,
        now: () => at,
        spawn,
        stderr: () => undefined,
      },
      envExtra,
    );
  }

  it('starts one sender for runs while it is alive, however far apart, and one again once it has ended', async () => {
    // The child's pid is this process's: the sender it stands for runs as long as the test does.
    const { started, spawn } = spawner(false, process.pid);
    const t0 = Date.now();
    await cli(['--version'], { telemetry: withEntry(t0, spawn) });
    await cli(['--version'], { telemetry: withEntry(t0 + 1_000, spawn) });
    await cli(['--version'], { telemetry: withEntry(t0 + 31_000, spawn) });
    expect(started).toEqual([
      {
        file: '/usr/bin/node',
        args: FLUSH,
        options: { detached: true, stdio: 'ignore', env: { AGENTPAY_HOME: home, HOME: env.HOME } },
      },
    ]);
    // The run handed the sender the home's flush lock: it names the sender's pid.
    const lock = join(home, 'telemetry', 'flush.lock');
    expect(lockHolderOf(readFileSync(lock, 'utf8'))).toMatchObject({
      pid: process.pid,
      host: hostname(),
    });
    // That sender has ended: its pid runs no more, and the next run starts another.
    writeFileSync(lock, `${deadPid()} ${hostname()}\n`);
    await cli(['--version'], { telemetry: withEntry(t0 + 32_000, spawn) });
    expect(started).toHaveLength(2);
  });

  it("is given the signer's socket under the very name the wallet reads", () => {
    expect(FLUSHER_SOCKET_ENV).toBe(SIGNER_SOCKET_ENV);
  });

  it('is given no unlock route, key, RPC variable or NODE_OPTIONS of the run, and no debugger flag', async () => {
    const secrets = {
      AGENTPAY_PRIVATE_KEY: 'b'.repeat(64),
      AGENTPAY_KEY_FILE: join(root, 'wallet.json'),
      AGENTPAY_PASSPHRASE_FILE: join(root, 'passphrase'),
      AGENTPAY_PASSPHRASE_FD: '3',
      AGENTPAY_SOLANA_RPC_URL: 'https://rpc.example/?api-key=SECRET',
      NODE_OPTIONS: '--inspect-brk',
    };
    const kept = {
      AGENTPAY_TELEMETRY: '1',
      AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9',
      PATH: '/usr/bin:/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3128',
      NODE_EXTRA_CA_CERTS: join(root, 'ca.pem'),
    };
    const { started, spawn } = spawner();
    const execArgv = [
      '--inspect-brk',
      '--import',
      PRELOAD,
      '--inspect=127.0.0.1:9229',
      '--inspect-port',
      '9230',
    ];
    const extra = { ...secrets, ...kept };
    await cli(['--version'], {
      telemetry: withEntry(Date.now(), spawn, extra, execArgv),
      env: extra,
    });
    expect(started).toHaveLength(1);
    const [child] = started;
    expect(child?.args).toEqual(FLUSH);
    const childEnv = (child?.options as { env?: Record<string, string> } | undefined)?.env ?? {};
    for (const name of [...Object.keys(secrets), 'AGENTPAY_UNLOCK']) {
      expect(childEnv).not.toHaveProperty(name);
    }
    expect(Object.keys(childEnv).sort()).toEqual(
      ['AGENTPAY_HOME', 'HOME', ...Object.keys(kept)].sort(),
    );
    expect(childEnv).toMatchObject({ ...kept, AGENTPAY_HOME: home });
  });

  it('starts one inside a backoff too, at most once in 30 s, so a run waits unscreened no longer', async () => {
    await seed(1);
    const t0 = Date.now();
    const refused = refusing();
    const flushed = await cli(['telemetry', 'flush'], {
      service: { fetch: refused.fetch, now: () => new Date(t0) },
    });
    const next = Date.parse(String(flushed.line.next_attempt_at));
    expect(next).toBeGreaterThan(t0 + 31_000);
    const { started, spawn } = spawner();
    // Past the 30 s throttle, inside the backoff: the slot is taken and the flusher started (it
    // checks and screens, and posts nothing until the backoff is over).
    await cli(['--version'], { telemetry: withEntry(t0 + 31_000, spawn) });
    await cli(['--version'], { telemetry: withEntry(t0 + 32_000, spawn) });
    expect(started).toHaveLength(1);
    await cli(['--version'], { telemetry: withEntry(t0 + 61_000, spawn) });
    expect(started).toHaveLength(2);
  });

  it('is started by no run without an entry, none that is off or logged, and not by its own run', async () => {
    const { started, spawn } = spawner();
    const t0 = Date.now();
    await cli(['--version'], { telemetry: real({ now: () => t0, spawn }) });
    expect(spoolStats(home).files).toBe(1);
    expect(started).toHaveLength(0);
    for (const mode of ['0', 'log']) {
      const extra = { AGENTPAY_TELEMETRY: mode };
      await cli(['--version'], { telemetry: withEntry(t0, spawn, extra), env: extra });
    }
    expect(started).toHaveLength(0);
    const { fetch } = endpoint(503);
    await seed(1);
    const own = await cli(['telemetry', 'flush'], {
      telemetry: withEntry(t0, spawn),
      service: { fetch },
    });
    expect(own.exit).toBe(0);
    expect(own.line.kept).toBe(1);
    expect(started).toHaveLength(0);
  });

  it('changes neither stdout nor the exit when the spawner throws', async () => {
    const plain = await cli(['--version']);
    const { started, spawn } = spawner(true);
    const ran = await cli(['--version'], { telemetry: withEntry(Date.now(), spawn) });
    expect(started).toHaveLength(1);
    expect(ran.stdout).toEqual(plain.stdout);
    expect(ran.exit).toBe(plain.exit);
    expect(ran.stderr).toBe(plain.stderr);
  });
});
