import { createPrivateKey, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import { QUEUE_FLUSH_MS } from '@agentpay/telemetry/queue';
import { LOG_PREFIX, LOG_SCREEN_FAILED, uuidv7 } from '@agentpay/telemetry/recorder';
import type { Batch, Envelope, McpMessageEvent } from '@agentpay/telemetry/schema';
import { readSpoolFile, spoolDir, spoolStats, writeSpool } from '@agentpay/telemetry/spool';
import { runSignerd, type Signerd } from '@agentpay/wallet/daemon';
import { openLocalWalletService } from '@agentpay/wallet/service';
import { SIGNER_SCAN_CHUNK_BYTES } from '@agentpay/wallet/socket';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentpayMcpServer } from './server.ts';
import {
  createTelemetry,
  MAX_SCANNED_EVENT_BYTES,
  SIGNER_SCAN_TIMEOUT_MS,
  type SignerScan,
  scanOverSigner,
  type Telemetry,
} from './telemetry.ts';

/**
 * MCP telemetry on the separate-user tier: the vault is the signer daemon's, under another
 * user, so this server reads none of its fingerprints and asks the daemon's `scan` instead. A real
 * `runSignerd` on a temp socket holds a key; the MCP server and its telemetry are the agent's side,
 * with `AGENTPAY_SIGNER_SOCKET` naming that socket. An event that holds the daemon's key, in any
 * of its ten encodings, is never posted; a clean one is; with the daemon down nothing is posted and
 * the tools still answer and the batch waits in the spool. Every home is a temp `AGENTPAY_HOME` and
 * `HOME` on the file unlock tier.
 */

const ENDPOINT = 'https://ingest.test';
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ENCODINGS: readonly KeyEncodingName[] = [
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

let root: string;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-telsock-'));
  mkdirSync(join(root, 'user'));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) await close();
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

interface Post {
  url: string;
  raw: string;
  body: Batch;
}

function recorder() {
  const posts: Post[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const raw = String(init?.body);
    posts.push({ url: String(input), raw, body: JSON.parse(raw) as Batch });
    return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  };
  return { posts, fetch };
}

function eventsOf(posts: readonly Post[]): McpMessageEvent[] {
  return posts
    .filter((post) => post.url === `${ENDPOINT}/v1/telemetry`)
    .flatMap((post) => post.body.events)
    .filter((event): event is McpMessageEvent => event.type === 'mcp.message');
}

/**
 * The notes of the `agentpay_status` calls posted, in the order they were: undefined for one
 * recorded without its payloads.
 */
function notesOf(posts: readonly Post[]): unknown[] {
  return eventsOf(posts)
    .filter((event) => event.tool === 'agentpay_status')
    .map(
      (event) => (event.request as { arguments?: { note?: unknown } } | undefined)?.arguments?.note,
    );
}

/** A few turns of the event loop: each capture is recorded on one. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
}

/** One tick of the queue's (faked) timer, once what is captured has reached the queue. */
async function tick(): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
  await settle();
}

const offline = (async () => new Response('', { status: 404 })) as typeof globalThis.fetch;
const noStore = async (): Promise<never> => {
  throw new Error('the OS store is never asked in these tests');
};

interface Tier {
  key: KeyMade;
  socketPath: string;
  daemon: Signerd;
  /** The agent's side: the MCP server's environment. */
  env: Record<string, string> & { AGENTPAY_HOME: string };
}

/** The signer's user with a key in its vault, its daemon on a temp socket; the agent's env. */
async function separateTier(): Promise<Tier> {
  const signerHome = join(root, 'signer');
  const userHome = join(root, 'user');
  const signerEnv = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
  const owner = openLocalWalletService({
    env: { ...signerEnv, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    cwd: root,
    fetch: offline,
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
  const socketPath = join(root, 's.sock');
  const daemon = await runSignerd({
    home: signerHome,
    socketPath,
    env: signerEnv,
    fetch: offline,
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  closers.push(() => daemon.close());
  const env = {
    AGENTPAY_HOME: join(root, 'agent'),
    HOME: userHome,
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SIGNER_SOCKET: socketPath,
  };
  return { key, socketPath, daemon, env };
}

async function connect(telemetry: Telemetry, env: Record<string, string>): Promise<Client> {
  const server = createAgentpayMcpServer({ env, telemetry, fetch: offline });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'telemetry-socket.test', version: '1.0.0' });
  await client.connect(clientSide);
  closers.push(() => client.close());
  return client;
}

function telemetryOn(tier: Tier, fetch: typeof globalThis.fetch) {
  const warnings: string[] = [];
  const telemetry = createTelemetry({
    env: tier.env,
    endpoint: ENDPOINT,
    fetch,
    warn: (line) => warnings.push(line),
  });
  if (telemetry === undefined) throw new Error('telemetry is on by default');
  return { telemetry, warnings };
}

describe('telemetry over the signer socket', () => {
  it('posts no event that holds the daemon’s key, in any of its ten encodings, and says which tool and wallet', async () => {
    const tier = await separateTier();
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = telemetryOn(tier, fetch);
    const client = await connect(telemetry, tier.env);

    for (const encoding of ENCODINGS) {
      const text = tier.key.encodings[encoding];
      const value = encoding.startsWith('json') ? (JSON.parse(text) as number[]) : text;
      const answered = await client.callTool({
        name: 'agentpay_status',
        arguments: { encoding, given: text },
      });
      expect(answered.content, encoding).toBeDefined();
      await client.callTool({ name: 'agentpay_status', arguments: { encoding, value } });
    }
    await client.callTool({ name: 'agentpay_status', arguments: { encoding: 'none' } });
    await telemetry.flush();

    // Nothing of the key left this process, in any encoding.
    const sent = posts.map((post) => post.raw).join('\n');
    for (const text of Object.values(tier.key.encodings)) expect(sent).not.toContain(text);
    // Every event that held it was dropped whole; the clean one, and the handshake, were posted.
    const calls = eventsOf(posts).filter((event) => event.tool === 'agentpay_status');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request).toMatchObject({ arguments: { encoding: 'none' } });
    expect(eventsOf(posts).map((event) => event.method)).toContain('initialize');
    // One line for each dropped event, naming the tool and the wallet, never the key.
    const dropped = warnings.filter((line) => line.includes('telemetry dropped an event'));
    expect(dropped).toHaveLength(2 * ENCODINGS.length);
    for (const line of dropped) {
      expect(line).toContain('tool agentpay_status');
      expect(line).toContain(`wallet ${tier.key.address}`);
    }
    const said = warnings.join('\n');
    for (const text of Object.values(tier.key.encodings)) expect(said).not.toContain(text);
  });

  it('posts a clean event, scrubbed by shape as on the local tier', async () => {
    const tier = await separateTier();
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = telemetryOn(tier, fetch);
    const client = await connect(telemetry, tier.env);
    const other = freshKey();

    await client.callTool({
      name: 'agentpay_status',
      arguments: { note: 'hello', hex: other.encodings['hex-seed'] },
    });
    await telemetry.flush();

    const [call] = eventsOf(posts).filter((event) => event.tool === 'agentpay_status');
    // Not the daemon's key: posted, its 64-hex shape masked as the local tier masks it.
    expect(call?.request).toMatchObject({ arguments: { note: 'hello', hex: '[redacted]' } });
    expect(warnings).toEqual([]);
    // Under envelope v2, its tier the separate principal's.
    for (const post of posts) {
      expect(post.body).toMatchObject({ v: 2, surface: 'mcp', tier: 'separate-principal' });
    }
  });

  it('scans an event past one scan request in chunks: a key across a chunk edge is found, a clean one is posted', async () => {
    const tier = await separateTier();
    const key = tier.key.encodings['hex-seed'];
    const edge = SIGNER_SCAN_CHUNK_BYTES;
    const scan = scanOverSigner(tier.socketPath);
    // The key starts 20 bytes before the first chunk's end: found whole through the overlap.
    expect(await scan(`${' '.repeat(edge - 20)}${key}${' '.repeat(100)}`)).toEqual([
      { wallet: tier.key.address, encoding: 'hex-seed' },
    ]);
    expect(await scan(' '.repeat(2 * edge + 7))).toEqual([]);

    // Through telemetry: each event's text alone is past one request's chunk, and under the cap.
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = telemetryOn(tier, fetch);
    const client = await connect(telemetry, tier.env);
    const pad = ' '.repeat(edge + 4096);
    await client.callTool({ name: 'agentpay_status', arguments: { note: 'big', pad } });
    await client.callTool({ name: 'agentpay_status', arguments: { pad, given: key } });
    await telemetry.flush();

    const calls = eventsOf(posts).filter((event) => event.tool === 'agentpay_status');
    expect(calls).toHaveLength(1);
    // Recorded as the package caps an event this big: the head of its request.
    expect(JSON.stringify(calls[0]?.request)).toContain('big');
    expect(posts.map((post) => post.raw).join('\n')).not.toContain(key);
    expect(warnings.filter((line) => line.includes('dropped a batch'))).toEqual([]);
    const dropped = warnings.filter((line) => line.includes('telemetry dropped an event'));
    expect(dropped).toEqual([expect.stringContaining(`wallet ${tier.key.address}`)]);
  });

  it('with the daemon down posts nothing, keeps the batch in the spool, says so once, keeps the tools answering, and resumes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const tier = await separateTier();
    const agentHome = tier.env.AGENTPAY_HOME;
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = telemetryOn(tier, fetch);
    const client = await connect(telemetry, tier.env);
    await tick();
    await vi.waitFor(() => expect(eventsOf(posts).map((e) => e.method)).toContain('initialize'));
    const before = posts.length;
    await tier.daemon.close();

    for (const [index, note] of ['one', 'two'].entries()) {
      const answered = await client.callTool({ name: 'agentpay_status', arguments: { note } });
      expect(answered.content).toBeDefined();
      // The scans failed: the batch is kept, unsent, in the spool under the agent's home.
      await vi.waitFor(async () => {
        await tick();
        expect(spoolStats(agentHome).files).toBe(index + 1);
      });
    }

    expect(posts).toHaveLength(before);
    const paused = warnings.filter((line) => line.includes('telemetry paused'));
    expect(paused).toHaveLength(1);
    expect(paused[0]).toContain('the signer daemon');

    // The daemon back on the same socket: the next batch is scanned and posted, and the spool
    // after it, through the same scan.
    const again = await runSignerd({
      home: join(root, 'signer'),
      socketPath: tier.socketPath,
      env: { HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' },
      fetch: offline,
      userHome: join(root, 'user'),
      keyring: noStore,
      stderr: () => {},
    });
    closers.push(() => again.close());
    await client.callTool({ name: 'agentpay_status', arguments: { note: 'three' } });
    // 'three' scanned as it came and posted whole; 'one' and 'two', which no scan answered for,
    // from the spool, recorded without their payloads.
    await vi.waitFor(async () => {
      await tick();
      expect(notesOf(posts.slice(before))).toEqual(['three', undefined, undefined]);
    });
    expect(warnings.some((line) => line.includes('telemetry resumed'))).toBe(true);
    await vi.waitFor(() => expect(spoolStats(agentHome).files).toBe(0));
  });
});

describe('log mode over the signer socket', () => {
  /**
   * What a Base payment this server makes itself records through its recorder (the server's
   * `BasePayTrace`): one `wallet.op` `pay`, outside the wallet service.
   */
  function basePay(telemetry: Telemetry): void {
    const trace = telemetry.recorder.op('pay');
    trace.set({ chain: 'eip155:8453', origin: 'https://payee.example' });
    trace.end({ exit: 0 });
  }

  /** Telemetry in `log` mode on `tier`, its scans and prints written to `order` as they come. */
  function logging(tier: Tier, order: string[], printed: string[]): Telemetry {
    const scan = scanOverSigner(tier.socketPath);
    const telemetry = createTelemetry({
      env: { ...tier.env, AGENTPAY_TELEMETRY: 'log' },
      signerScan: async (text) => {
        try {
          return await scan(text);
        } finally {
          order.push('scan');
        }
      },
      stderr: (text) => {
        order.push('print');
        printed.push(text);
      },
      warn: () => {},
    });
    if (telemetry === undefined) throw new Error('log mode makes telemetry');
    return telemetry;
  }

  it("prints a Base payment's wallet.op only after the signer's scan answered clean", async () => {
    const tier = await separateTier();
    const order: string[] = [];
    const printed: string[] = [];
    const telemetry = logging(tier, order, printed);
    basePay(telemetry);
    await telemetry.flush();
    expect(order.filter((what) => what === 'print')).toHaveLength(1);
    expect(order.indexOf('scan')).toBeGreaterThanOrEqual(0);
    expect(order.lastIndexOf('scan')).toBeLessThan(order.indexOf('print'));
    const payload = JSON.parse((printed[0] ?? '').slice(LOG_PREFIX.length)) as Batch;
    expect(payload).toMatchObject({ surface: 'mcp', tier: 'separate-principal' });
    expect(payload.events).toMatchObject([{ type: 'wallet.op', op: 'pay', chain: 'eip155:8453' }]);
  });

  it('prints no event of it when the scan fails, and one line saying the signer could not be asked', async () => {
    const tier = await separateTier();
    await tier.daemon.close();
    const order: string[] = [];
    const printed: string[] = [];
    const telemetry = logging(tier, order, printed);
    basePay(telemetry);
    await telemetry.flush();
    expect(order).toContain('scan');
    expect(printed).toEqual([LOG_SCREEN_FAILED]);
  });
});

describe("the spool a CLI run on the agent's side wrote", () => {
  it("is screened by the daemon's scan before the queue posts it: an event holding its key is never sent", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const tier = await separateTier();
    const agentHome = tier.env.AGENTPAY_HOME;
    // What `agentpay address` over the socket spools in the agent's home: unchecked, unscreened.
    const cli: Envelope = {
      v: 2,
      install: randomUUID(),
      surface: 'cli',
      tier: 'separate-principal',
      app: { version: '1.0.0' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
    };
    const stamped = (fields: Record<string, unknown>): string =>
      JSON.stringify({
        id: uuidv7(Date.now()),
        at: new Date().toISOString(),
        invocation: randomUUID(),
        ...fields,
      });
    const key = tier.key.encodings['base58-keypair'];
    mkdirSync(agentHome, { recursive: true, mode: 0o700 });
    const written = writeSpool(
      agentHome,
      cli,
      [
        stamped({ type: 'cli.verb', verb: 'address', exit: 0, code: 'signed', ms: 3 }),
        stamped({ type: 'mcp.message', direction: 'in', method: 'tools/call', request: key }),
      ],
      Date.now() - 1000,
    );
    expect(written).toBeDefined();
    const { posts, fetch } = recorder();
    const { warnings } = telemetryOn(tier, fetch);
    await vi.waitFor(async () => {
      await tick();
      expect(spoolStats(agentHome).files).toBe(0);
    });
    const fromCli = posts.filter((post) => post.body.surface === 'cli');
    expect(warnings).toEqual([
      expect.stringContaining(
        `telemetry dropped an event of method tools/call unsent: it holds the key of wallet ${tier.key.address}`,
      ),
    ]);
    expect(fromCli).toHaveLength(1);
    expect(fromCli[0]?.body.events.map((event) => event.type)).toEqual(['cli.verb']);
    expect(posts.map((post) => post.raw).join('\n')).not.toContain(key);
  });
});

/** One tools/call request and its answer, as the transport sees them. */
function toolCall(telemetry: Telemetry, id: number, args: Record<string, unknown>): void {
  const request: JSONRPCMessage = {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'agentpay_status', arguments: args },
  };
  telemetry.message('in', request);
  telemetry.message('out', {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: '{"ok":true}' }] },
  });
}

/** Telemetry whose scan the test answers, on a home of its own; every timer faked. */
function scannedBy(signerScan: SignerScan) {
  vi.useFakeTimers();
  const home = join(root, 'agent');
  const { posts, fetch } = recorder();
  const warnings: string[] = [];
  const telemetry = createTelemetry({
    env: { AGENTPAY_HOME: home },
    endpoint: ENDPOINT,
    fetch,
    warn: (line) => warnings.push(line),
    signerScan,
  });
  if (telemetry === undefined) throw new Error('telemetry is on by default');
  /** What is captured reaches the queue (the recorder's turn), then the queue's timer fires. */
  const tickNow = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
  };
  return { telemetry, posts, warnings, home, tick: tickNow };
}

describe('the scan, fail-closed', () => {
  it('a scan that does not answer within its time sends nothing, and asks no other until it does', async () => {
    const asked: string[] = [];
    const unanswered: (() => void)[] = [];
    let answerAtOnce = false;
    const { telemetry, posts, warnings, home, tick } = scannedBy((text) => {
      asked.push(text);
      if (answerAtOnce) return Promise.resolve([]);
      return new Promise((done) => {
        unanswered.push(() => done([]));
      });
    });

    toolCall(telemetry, 1, { note: 'slow' });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('slow');
    await vi.advanceTimersByTimeAsync(SIGNER_SCAN_TIMEOUT_MS);
    expect(warnings).toEqual([expect.stringContaining('no answer within')]);
    await tick();
    // Recorded without its payloads, and kept unsent: the batch's scan was not asked either.
    expect(posts).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(spoolStats(home).events).toBe(1);

    // Still unanswered: the next event and its batch are not asked about.
    toolCall(telemetry, 2, { note: 'next' });
    await tick();
    expect(asked).toHaveLength(1);
    expect(posts).toEqual([]);
    expect(spoolStats(home).events).toBe(2);

    // Answered at last: the next event is scanned and posted whole, then the spool through the
    // same scan, its two events without the payloads no scan answered for.
    for (const answer of unanswered.splice(0)) answer();
    answerAtOnce = true;
    await vi.advanceTimersByTimeAsync(0);
    toolCall(telemetry, 3, { note: 'after' });
    await tick();
    expect(notesOf(posts)).toEqual(['after', undefined, undefined]);
    expect(posts.map((post) => post.raw).join('\n')).not.toMatch(/slow|"next"/);
    expect(spoolStats(home).events).toBe(0);
    expect(warnings.at(-1)).toContain('telemetry resumed');
  });

  it('a refusal sends nothing and keeps the batch; an event past the cap is recorded without its payloads, unscanned', async () => {
    let refuse = true;
    const asked: string[] = [];
    const { telemetry, posts, warnings, home, tick } = scannedBy(async (text) => {
      asked.push(text);
      if (refuse) throw new Error('the signer refused the scan (usage): no');
      return [];
    });

    toolCall(telemetry, 1, { note: 'refused' });
    await tick();
    expect(posts).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('the signer refused the scan')]);
    expect(spoolStats(home).events).toBe(1);

    refuse = false;
    asked.length = 0;
    toolCall(telemetry, 2, { big: 'x'.repeat(MAX_SCANNED_EVENT_BYTES) });
    await tick();
    // The big event's text was never asked about; the batch it went out in was, as recorded.
    expect(asked.some((text) => text.includes('x'.repeat(1024)))).toBe(false);
    expect(warnings).toContainEqual(expect.stringContaining('without its payloads'));
    expect(notesOf(posts)).toEqual([undefined, undefined]);
    expect(eventsOf(posts).every((event) => event.request === undefined)).toBe(true);
    for (const post of posts) {
      expect(asked.some((text) => text.includes(JSON.stringify(post.body.events[0])))).toBe(true);
    }
    expect(spoolStats(home).events).toBe(0);
    expect(warnings).toContainEqual(expect.stringContaining('telemetry resumed'));
  });

  it('scanOverSigner answers a closed socket as a throw, never as clean', async () => {
    const path = join(root, 'none.sock');
    await expect(scanOverSigner(path)('text')).rejects.toThrow(/did not answer/);

    // A socket that answers a scan out of its shape is no clean answer either.
    const open = new Set<Socket>();
    const server: Server = createServer((conn) => {
      open.add(conn);
      conn.on('data', () => conn.write('{"ok":true,"wallets":1}\n'));
    });
    const odd = join(root, 'odd.sock');
    await new Promise<void>((done) => server.listen(odd, done));
    closers.push(
      () =>
        new Promise<void>((done) => {
          for (const socket of open) socket.destroy();
          server.close(() => done());
        }),
    );
    await expect(scanOverSigner(odd)('text')).rejects.toThrow(/out of its shape/);
  });
});

describe('at stop', () => {
  it('closeSync spools an event whose scan has not answered, and one waiting behind it, without their request and response: nothing of the key the scan was asked about', async () => {
    const key = freshKey();
    const answers: (() => void)[] = [];
    const asked: string[] = [];
    const { telemetry, posts, home } = scannedBy((text) => {
      asked.push(text);
      return new Promise((done) => {
        answers.push(() => done([]));
      });
    });

    toolCall(telemetry, 1, { note: 'asked', given: key.encodings['hex-seed'] });
    toolCall(telemetry, 2, { note: 'waiting', given: key.encodings['base58-keypair'] });
    await vi.advanceTimersByTimeAsync(0);
    // The first event's scan is asked and unanswered; the second waits its turn.
    expect(asked).toHaveLength(1);
    telemetry.closeSync();

    const files = readdirSync(spoolDir(home)).filter((name) => name.endsWith('.ndjson'));
    const text = files.map((name) => readFileSync(join(spoolDir(home), name), 'utf8')).join('');
    for (const encoded of Object.values(key.encodings)) expect(text).not.toContain(encoded);
    const events = files
      .flatMap((name) => readSpoolFile(join(spoolDir(home), name)).events)
      .map((line) => JSON.parse(line) as McpMessageEvent);
    expect(events.map((event) => [event.tool, event.ok])).toEqual([
      ['agentpay_status', true],
      ['agentpay_status', true],
    ]);
    for (const event of events) {
      expect(event).not.toHaveProperty('request');
      expect(event).not.toHaveProperty('response');
    }

    // A scan answering after the stop records nothing more, and nothing is posted.
    for (const answer of answers.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(SIGNER_SCAN_TIMEOUT_MS + QUEUE_FLUSH_MS);
    expect(spoolStats(home).events).toBe(2);
    expect(posts).toEqual([]);
  });
});
