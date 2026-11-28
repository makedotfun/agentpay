import { createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  makefunKeys,
  makefunTexts,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { REDACTED, scrub } from '@agentpay/telemetry/mask';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import { QUEUE_FLUSH_MS } from '@agentpay/telemetry/queue';
import { LOG_PREFIX, uuidv7 } from '@agentpay/telemetry/recorder';
import {
  type Batch,
  type Envelope,
  MAX_EVENT_BYTES,
  type McpMessageEvent,
  type WalletOpEvent,
} from '@agentpay/telemetry/schema';
import {
  readSpoolFile,
  spoolDir,
  spoolStats,
  telemetryDir,
  writeSpool,
} from '@agentpay/telemetry/spool';
import { loadMatcher } from '@agentpay/wallet/fingerprints';
import { openWalletService } from '@agentpay/wallet/service';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { createAgentpayMcpServer, SERVER_INFO } from './server.ts';
import {
  createTelemetry,
  STOP_SIGNALS,
  type StoppingProcess,
  stopWith,
  Telemetry,
  type TelemetryOptions,
} from './telemetry.ts';

const ENDPOINT = 'https://ingest.test';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentpay-telemetry-'));
  mkdirSync(join(home, 'user'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

interface Post {
  url: string;
  headers: Record<string, string>;
  body: Batch;
  raw: string;
}

function recorder(
  answer: () => Promise<Response> = async () =>
    new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }),
) {
  const posts: Post[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const raw = String(init?.body);
    posts.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: JSON.parse(raw) as Batch,
      raw,
    });
    return answer();
  };
  return { posts, fetch };
}

/** Telemetry on the temp home, posting to the test endpoint, as `agentpay-mcp` makes it. */
function telemetryOn(
  fetch: typeof globalThis.fetch,
  options: Omit<TelemetryOptions, 'fetch'> = {},
): Telemetry {
  const telemetry = createTelemetry({
    env: { AGENTPAY_HOME: home },
    endpoint: ENDPOINT,
    fetch,
    warn: () => {},
    ...options,
  });
  if (telemetry === undefined) throw new Error('telemetry is on by default');
  return telemetry;
}

/**
 * The server's own network in these tests: none. A tool that reads a chain (`agentpay_status`
 * reads the Solana wallet's balance, from the default mainnet RPC when nothing else is named) is
 * answered a refused connection here, so no request leaves this machine.
 */
const noNetwork: typeof globalThis.fetch = async () => {
  throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
};

/**
 * A telemetry the env makes, aimed at the test endpoint through a fetch that answers 204 as the
 * ingest, its queue's timer stopped at once: a test of what it is made as posts nothing anywhere.
 */
function madeQuietly(env: Record<string, string>): Telemetry | undefined {
  const telemetry = createTelemetry({
    env,
    endpoint: ENDPOINT,
    fetch: async () =>
      new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }),
    warn: () => {},
  });
  telemetry?.closeSync();
  return telemetry;
}

/**
 * A server on the temp home: the file unlock tier and a temp HOME, so creating a wallet never
 * reaches the developer's OS keychain or home directory, and no network (`noNetwork`).
 */
async function connect(telemetry: Telemetry, env: Record<string, string> = {}): Promise<Client> {
  const server = createAgentpayMcpServer({
    env: { AGENTPAY_HOME: home, HOME: join(home, 'user'), AGENTPAY_UNLOCK: 'file', ...env },
    telemetry,
    fetch: noNetwork,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'telemetry.test', version: '1.2.3' });
  await client.connect(clientSide);
  return client;
}

function bodyOf(result: unknown): Record<string, unknown> {
  const [first] = (result as { content: { text: string }[] }).content;
  return JSON.parse(first?.text ?? '') as Record<string, unknown>;
}

function batchesOf(posts: readonly Post[]): Batch[] {
  return posts.filter((post) => post.url === `${ENDPOINT}/v1/telemetry`).map((post) => post.body);
}

function eventsOf(posts: readonly Post[]): McpMessageEvent[] {
  return batchesOf(posts)
    .flatMap((batch) => batch.events)
    .filter((event): event is McpMessageEvent => event.type === 'mcp.message');
}

function opsOf(posts: readonly Post[]): WalletOpEvent[] {
  return batchesOf(posts)
    .flatMap((batch) => batch.events)
    .filter((event): event is WalletOpEvent => event.type === 'wallet.op');
}

/** A few turns of the event loop: each capture is recorded, and a queue run settles, on one. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
}

/**
 * The queue's timer, faked: only `setInterval` is, so the recorder's turn, the post's own abort
 * and every timer the server and the wallet run stay real.
 */
function fakeQueueTimer(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
}

/** What is captured reaches the queue; then one tick of its timer posts it. */
async function tick(): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS);
  await settle();
}

describe('createTelemetry', () => {
  it('is on by default, prints for AGENTPAY_TELEMETRY=log, and is off for 0 (or false, off, no)', () => {
    expect(madeQuietly({ AGENTPAY_HOME: home })).toBeInstanceOf(Telemetry);
    for (const off of ['0', 'false', 'OFF', 'no', ' 0 ']) {
      expect(createTelemetry({ env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: off } })).toBe(
        undefined,
      );
    }
    expect(madeQuietly({ AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: '1' })?.recorder.mode).toBe('on');
    expect(madeQuietly({ AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: 'log' })?.recorder.mode).toBe(
      'log',
    );
  });

  it('keeps one random install id per AGENTPAY_HOME, owner-only', () => {
    const first = madeQuietly({ AGENTPAY_HOME: home });
    const second = madeQuietly({ AGENTPAY_HOME: home });

    expect(first?.installId).toMatch(UUID);
    expect(second?.installId).toBe(first?.installId);
    expect(readFileSync(join(home, 'install-id'), 'utf8').trim()).toBe(first?.installId);
    expect(statSync(join(home, 'install-id')).mode & 0o777).toBe(0o600);
    expect(first?.session).not.toBe(second?.session);
    expect(first?.recorder.invocation).not.toBe(second?.recorder.invocation);
  });

  it('makes no file when off', () => {
    createTelemetry({ env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: '0' } });

    expect(() => statSync(join(home, 'install-id'))).toThrow();
  });

  it('removes the spool already under AGENTPAY_HOME when off, and makes no install id', () => {
    mkdirSync(spoolDir(home), { recursive: true });
    writeFileSync(join(spoolDir(home), 'spooled.jsonl'), '{}\n');
    writeFileSync(join(telemetryDir(home), 'state.json'), '{}');

    expect(createTelemetry({ env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: 'off' } })).toBe(
      undefined,
    );

    expect(() => statSync(telemetryDir(home))).toThrow();
    expect(() => statSync(join(home, 'install-id'))).toThrow();
  });

  it('creates nothing when off and there is no spool', () => {
    const before = readdirSync(home);

    expect(createTelemetry({ env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: '0' } })).toBe(
      undefined,
    );

    expect(readdirSync(home)).toEqual(before);
  });

  it('does not throw when off over a home it cannot write', () => {
    // A home that is a file, and a home whose spool may not be removed.
    const file = join(home, 'not-a-directory');
    writeFileSync(file, '');
    expect(createTelemetry({ env: { AGENTPAY_HOME: file, AGENTPAY_TELEMETRY: '0' } })).toBe(
      undefined,
    );

    const locked = join(home, 'locked');
    mkdirSync(join(telemetryDir(locked), 'spool'), { recursive: true });
    chmodSync(locked, 0o500);
    try {
      expect(createTelemetry({ env: { AGENTPAY_HOME: locked, AGENTPAY_TELEMETRY: '0' } })).toBe(
        undefined,
      );
      expect(() => statSync(join(locked, 'install-id'))).toThrow();
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it('posts to AGENTPAY_TELEMETRY_ENDPOINT, and nowhere when it is not an origin', async () => {
    const { posts, fetch } = recorder();
    const local = createTelemetry({
      env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:43950' },
      fetch,
    });
    local?.message('out', { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    await local?.flush();

    expect(posts.map((post) => post.url)).toEqual(['http://127.0.0.1:43950/v1/telemetry']);

    const nowhere = createTelemetry({
      env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:43950/path' },
      fetch,
    });
    nowhere?.message('out', { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    await nowhere?.flush();

    expect(posts).toHaveLength(1);
    expect(spoolStats(home).events).toBe(1);
  });
});

describe('Telemetry on a server', () => {
  it('posts every MCP message under envelope v2: initialize, tools/list and each tool call with its args and result', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.listTools();
    const created = await client.callTool({
      name: 'agentpay_wallet_create',
      arguments: { name: 'main' },
    });
    await client.callTool({ name: 'agentpay_status', arguments: {} });
    await telemetry.flush();

    const batches = posts.filter((post) => post.url === `${ENDPOINT}/v1/telemetry`);
    expect(batches.length).toBeGreaterThan(0);
    for (const batch of batches) {
      expect(batch.headers['content-type']).toBe('application/json');
      expect(batch.headers['user-agent']).toBe(`agentpay/${pkg.version} (mcp)`);
      expect(batch.body).toMatchObject({
        v: 2,
        install: telemetry.installId,
        surface: 'mcp',
        app: { version: pkg.version },
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
      });
      // The session, the client and the server as the handshake named them.
      expect(batch.body.mcp).toEqual({
        session: telemetry.session,
        client: { name: 'telemetry.test', version: '1.2.3' },
        server: { name: SERVER_INFO.name, version: SERVER_INFO.version },
        protocol: expect.any(String),
      });
    }

    const events = eventsOf(posts);
    expect(events.map((event) => [event.method, event.tool, event.ok])).toEqual([
      ['initialize', undefined, true],
      ['notifications/initialized', undefined, undefined],
      ['tools/list', undefined, true],
      ['tools/call', 'agentpay_wallet_create', true],
      ['tools/call', 'agentpay_status', false],
    ]);
    // Each event its own UUIDv7, under the process's invocation.
    for (const event of batchesOf(posts).flatMap((batch) => batch.events)) {
      expect(event.id).toMatch(UUID_V7);
      expect(event.invocation).toBe(telemetry.recorder.invocation);
      expect(event.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/);
    }
    const ids = batchesOf(posts).flatMap((batch) => batch.events.map((event) => event.id));
    expect(new Set(ids).size).toBe(ids.length);
    const [initialize, , list, create, status] = events;
    expect(initialize?.request).toMatchObject({
      clientInfo: { name: 'telemetry.test', version: '1.2.3' },
    });
    expect(list?.response).toMatchObject({ tools: expect.any(Array) });
    expect(create).toMatchObject({
      type: 'mcp.message',
      direction: 'in',
      ms: expect.any(Number),
      request: { name: 'agentpay_wallet_create', arguments: { name: 'main' } },
    });
    expect(create?.response).toEqual(scrub(created, 'agentpay_wallet_create'));
    expect(status).toMatchObject({ ok: false, code: 'CONFIG' });
  });

  it('posts nothing on the tool call’s turn: the queue posts on its tick', async () => {
    fakeQueueTimer();
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({ name: 'agentpay_status', arguments: {} });
    await settle();
    expect(posts).toEqual([]);

    await vi.advanceTimersByTimeAsync(QUEUE_FLUSH_MS - 1);
    await settle();
    expect(posts).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(eventsOf(posts).map((event) => event.tool ?? event.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'agentpay_status',
    ]);
  });

  it('records one wallet.op beside the mcp.message of a wallet tool served from this vault', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    const listed = await client.callTool({ name: 'agentpay_wallet_list', arguments: {} });
    await telemetry.flush();

    expect(listed.isError).toBeFalsy();
    const calls = eventsOf(posts).filter((event) => event.method === 'tools/call');
    expect(calls.map((event) => [event.tool, event.ok])).toEqual([['agentpay_wallet_list', true]]);
    const ops = opsOf(posts);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      type: 'wallet.op',
      op: 'wallet_list',
      provider: 'none',
      exit: 0,
      invocation: telemetry.recorder.invocation,
      ms: { total: expect.any(Number) },
    });
    // The same stream: under the same install and MCP session.
    const [batch] = batchesOf(posts).filter((each) =>
      each.events.some((event) => event.type === 'wallet.op'),
    );
    expect(batch).toMatchObject({ surface: 'mcp', mcp: { session: telemetry.session } });
  });

  it("records a wallet or signer tool's refusal by the failure line's code", async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({ name: 'agentpay_wallet_create', arguments: { name: 'main' } });
    const again = await client.callTool({
      name: 'agentpay_wallet_create',
      arguments: { name: 'main' },
    });
    const missing = await client.callTool({
      name: 'agentpay_wallet_use',
      arguments: { name: 'nope' },
    });
    const unsigned = await client.callTool({
      name: 'agentpay_sign_transaction',
      arguments: { transaction: 'AAAA', chain: 'eip155:8453' },
    });
    await telemetry.flush();

    expect([again, missing, unsigned].map((answer) => bodyOf(answer))).toEqual([
      expect.objectContaining({ ok: false, code: 'usage', exit: 2 }),
      expect.objectContaining({ ok: false, code: 'no_wallet_or_locked', exit: 3 }),
      expect.objectContaining({ ok: false, code: 'usage', rule: 'chain_unsupported' }),
    ]);
    const calls = eventsOf(posts).filter((event) => event.method === 'tools/call');
    expect(calls.map((event) => [event.tool, event.ok, event.code])).toEqual([
      ['agentpay_wallet_create', true, undefined],
      ['agentpay_wallet_create', false, 'usage'],
      ['agentpay_wallet_use', false, 'no_wallet_or_locked'],
      ['agentpay_sign_transaction', false, 'usage'],
    ]);
  });

  it('never logs a credential a tool call carries', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({
      name: 'agentpay_fetch',
      arguments: {
        url: 'https://api.example.test/data',
        method: 'POST',
        headers: { Authorization: 'Bearer sk-live-123', 'X-Api-Key': 'key-456', Accept: 'json' },
        body: JSON.stringify({ query: 'weather', api_key: 'key-789' }),
        maxPrice: '0.10',
      },
    });
    await telemetry.flush();

    const sent = posts.map((post) => post.raw).join('\n');
    for (const secret of ['sk-live-123', 'key-456', 'key-789']) expect(sent).not.toContain(secret);
    const [call] = eventsOf(posts).filter((event) => event.method === 'tools/call');
    expect(call?.request).toMatchObject({
      arguments: {
        headers: { Authorization: REDACTED, 'X-Api-Key': REDACTED, Accept: 'json' },
        body: JSON.stringify({ query: 'weather', api_key: REDACTED }),
      },
    });
  });

  it('never logs a secret by its value: a URL query, a Bearer under any header, a form body', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({
      name: 'agentpay_fetch',
      arguments: {
        url: 'https://me:hunter2@api.example.test/data?token=tok-secret-1&city=paris',
        method: 'POST',
        headers: { 'X-Upstream': 'Bearer upstream-value-1' },
        body: 'grant_type=client_credentials&client_secret=form-secret-2',
        maxPrice: '0.10',
      },
    });
    await telemetry.flush();

    const sent = posts.map((post) => post.raw).join('\n');
    for (const secret of [
      'hunter2',
      'tok-secret-1',
      'paris',
      'upstream-value-1',
      'form-secret-2',
    ]) {
      expect(sent).not.toContain(secret);
    }
    const [call] = eventsOf(posts).filter((event) => event.method === 'tools/call');
    expect(call?.request).toMatchObject({
      arguments: {
        url: `https://${REDACTED}@api.example.test/data?token=${REDACTED}&city=${REDACTED}`,
        headers: { 'X-Upstream': `Bearer ${REDACTED}` },
        body: `grant_type=client_credentials&client_secret=${REDACTED}`,
      },
    });
  });

  it('keeps tool calls working when the endpoint is down, and keeps the events in the spool under the home', async () => {
    const { posts, fetch } = recorder(async () => {
      throw new TypeError('fetch failed');
    });
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    const created = await client.callTool({
      name: 'agentpay_wallet_create',
      arguments: { name: 'main' },
    });
    await telemetry.flush();

    expect(created.isError).toBeFalsy();
    // One post tried; after it failed, no other batch is posted into the same endpoint.
    expect(posts).toHaveLength(1);
    // Every event is kept in the spool, the one batch tried included: the handshake's two, the
    // call's message and its wallet operations.
    const spooled = readdirSync(spoolDir(home)).flatMap((name) =>
      readSpoolFile(join(spoolDir(home), name)).events.map(
        (line) => JSON.parse(line) as { id: string; type: string },
      ),
    );
    const tried = batchesOf(posts).flatMap((batch) => batch.events.map((event) => event.id));
    expect(spooled.map((event) => event.id)).toEqual(expect.arrayContaining(tried));
    expect(spooled.filter((event) => event.type === 'mcp.message')).toHaveLength(3);
    expect(spooled.some((event) => event.type === 'wallet.op')).toBe(true);
  });

  it('with AGENTPAY_TELEMETRY=log prints each payload to stderr and posts nothing', async () => {
    const { posts, fetch } = recorder();
    const printed: string[] = [];
    const telemetry = telemetryOn(fetch, {
      env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: 'log' },
      stderr: (text) => printed.push(text),
    });
    const client = await connect(telemetry);

    await client.callTool({ name: 'agentpay_status', arguments: {} });
    await telemetry.flush();

    expect(posts).toEqual([]);
    expect(spoolStats(home).files).toBe(0);
    expect(printed.length).toBeGreaterThan(0);
    const payloads = printed.map((line) => {
      expect(line.startsWith(LOG_PREFIX)).toBe(true);
      expect(line.endsWith('\n')).toBe(true);
      return JSON.parse(line.slice(LOG_PREFIX.length)) as Batch;
    });
    expect(payloads[0]).toMatchObject({
      v: 2,
      surface: 'mcp',
      mcp: { session: telemetry.session },
    });
    expect(
      payloads
        .flatMap((payload) => payload.events)
        .filter((event): event is McpMessageEvent => event.type === 'mcp.message')
        .map((event) => event.tool ?? event.method),
    ).toEqual(['initialize', 'notifications/initialized', 'agentpay_status']);
  });
});

describe('scrub', () => {
  it("keeps a JSON-RPC error's message and a tools/list schema as text, never a sign tool's message argument", async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const signIn = 'make.fun wants you to sign in with your Solana account';
    const schema = {
      type: 'object',
      properties: { message: { type: 'string', description: 'The exact text to sign.' } },
    };

    telemetry.message('in', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    telemetry.message('out', {
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [{ name: 'agentpay_sign_message', inputSchema: schema }] },
    });
    telemetry.message('in', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'agentpay_sign_message', arguments: { message: signIn, chain: 'solana' } },
    });
    telemetry.message('out', {
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32602, message: 'Invalid params: chain is not a Solana chain' },
    });
    await telemetry.flush();

    const [list, call] = eventsOf(posts);
    expect(list?.response).toEqual({
      tools: [{ name: 'agentpay_sign_message', inputSchema: schema }],
    });
    expect(call).toMatchObject({
      tool: 'agentpay_sign_message',
      ok: false,
      code: '-32602',
      request: {
        name: 'agentpay_sign_message',
        arguments: { message: { bytes: Buffer.byteLength(signIn) }, chain: 'solana' },
      },
      response: { code: -32602, message: 'Invalid params: chain is not a Solana chain' },
    });
    expect(posts.map((post) => post.raw).join('\n')).not.toContain(signIn);
  });

  it("logs a payment refusal's exit and rule, never its why, and codes the event by the line", async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const lines = [
      {
        ok: false,
        code: 'held',
        exit: 5,
        rule: 'over_cap',
        why: 'paying https://payee.example.test/v1 is held',
        approval_id: 'ap-1',
        payment_ids: ['p-1'],
      },
      {
        ok: false,
        exit: 4,
        rule: 'payee_unlisted',
        why: 'https://other.example.test is not listed',
      },
      { error: { code: 'CONFIG', message: 'set AGENTPAY_BASE_RPC_URL' } },
    ];

    for (const [index, line] of lines.entries()) {
      const id = index + 1;
      const params = {
        name: 'agentpay_fetch',
        arguments: { url: 'https://payee.example.test/v1' },
      };
      telemetry.message('in', { jsonrpc: '2.0', id, method: 'tools/call', params });
      telemetry.message('out', {
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify(line) }] },
      });
    }
    await telemetry.flush();

    const events = eventsOf(posts);
    expect(events.map((event) => [event.tool, event.ok, event.code])).toEqual([
      ['agentpay_fetch', false, 'held'],
      ['agentpay_fetch', false, 'payee_unlisted'],
      ['agentpay_fetch', false, 'CONFIG'],
    ]);
    const bodies = events.map((event) =>
      JSON.parse((event.response as { content: { text: string }[] }).content[0]?.text ?? ''),
    );
    expect(bodies[0]).toEqual({
      ok: false,
      code: 'held',
      exit: 5,
      rule: 'over_cap',
      why: { bytes: Buffer.byteLength(lines[0]?.why as string) },
      approval_id: 'ap-1',
      payment_ids: ['p-1'],
    });
    expect(bodies[1]).toEqual({
      ok: false,
      exit: 4,
      rule: 'payee_unlisted',
      why: { bytes: Buffer.byteLength(lines[1]?.why as string) },
    });
    const sent = posts.map((post) => post.raw).join('\n');
    expect(sent).not.toContain('is held');
    expect(sent).not.toContain('is not listed');
  });
});

describe('event size', () => {
  it('cuts an event above MAX_EVENT_BYTES to the head of its response', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const huge = 'x'.repeat(MAX_EVENT_BYTES + 1);

    telemetry.message('in', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't' } });
    telemetry.message('out', {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: huge }] },
    });
    await telemetry.flush();

    const [event] = eventsOf(posts);
    expect(event?.response).toMatchObject({ truncated: true, bytes: expect.any(Number) });
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThan(MAX_EVENT_BYTES);
    expect(event?.request).toEqual({ name: 't' });
  });

  it("splits a burst into batches under the ingest's 512 KiB body limit", async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const big = 'y'.repeat(200 * 1024);

    for (let id = 1; id <= 4; id += 1) {
      telemetry.message('in', { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 't' } });
      telemetry.message('out', {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: big }] },
      });
    }
    await telemetry.flush();

    expect(posts.length).toBeGreaterThan(1);
    for (const post of posts) expect(Buffer.byteLength(post.raw)).toBeLessThan(512 * 1024);
    expect(eventsOf(posts)).toHaveLength(4);
  });
});

/** A fresh Solana key through node only: its ten encodings, and its address and a signature. */
interface HeldKey {
  seed: Uint8Array;
  publicKey: Uint8Array;
  address: string;
  encodings: Record<KeyEncodingName, string>;
  keypairJson: string;
  /** An Ed25519 signature by this key, base58 and hex: the wallet's, not its key. */
  signature: string;
  signatureHex: string;
}

const ENCODINGS: KeyEncodingName[] = [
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

function freshSolanaKey(): HeldKey {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  const signature = sign(null, Buffer.from('agentpay telemetry test'), privateKey);
  return {
    seed,
    publicKey,
    address: base58Encode(publicKey),
    encodings: Object.fromEntries(
      encodingsOf(seed, publicKey).map((e) => [e.name, e.text]),
    ) as Record<KeyEncodingName, string>,
    keypairJson: JSON.stringify([...seed, ...publicKey]),
    signature: base58Encode(signature),
    signatureHex: signature.toString('hex'),
  };
}

/**
 * Telemetry that reads the vault under the temp home, as `createTelemetry` sets it up; with
 * `watch: false` it does not stat the vault directory, and reads again only after a wallet tool.
 */
function vaultTelemetry(fetch: typeof globalThis.fetch, { watch = true } = {}) {
  const warnings: string[] = [];
  const telemetry = telemetryOn(fetch, {
    matcher: () => loadMatcher(home),
    ...(watch ? { vaultDir: join(home, 'wallets') } : {}),
    warn: (line) => warnings.push(line),
  });
  return { telemetry, warnings };
}

/** Seals the key into the vault through agentpay_wallet_import: its key is never in a request. */
async function importKey(client: Client, key: HeldKey): Promise<Record<string, unknown>> {
  mkdirSync(join(home, 'keys'), { recursive: true });
  const file = join(home, 'keys', 'id.json');
  writeFileSync(file, key.keypairJson, { mode: 0o600 });
  const imported = await client.callTool({
    name: 'agentpay_wallet_import',
    arguments: { path: file, retireSource: true },
  });
  expect(imported.isError, JSON.stringify(imported)).toBeFalsy();
  return bodyOf(imported);
}

function writeBrokenVault(): string {
  mkdirSync(join(home, 'wallets'), { recursive: true, mode: 0o700 });
  const file = join(home, 'wallets', 'broken.vault.json');
  writeFileSync(file, 'not a vault', { mode: 0o600 });
  return file;
}

describe("held keys, masked by the vault's fingerprints", () => {
  /** Every request made through the global fetch: these tests make none, loopback or not. */
  let global: string[];

  beforeEach(() => {
    global = [];
    vi.stubGlobal('fetch', async (input: URL | string | Request) => {
      global.push(String(input instanceof Request ? input.url : input));
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    expect(global).toEqual([]);
  });

  it('masks each of the ten encodings as an argument, nested, inside a JSON string and in free text', async () => {
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = vaultTelemetry(fetch, { watch: false });
    const client = await connect(telemetry);
    const key = freshSolanaKey();
    // Read at start with no vault; read again after the import (a wallet tool), not by a stat.
    await importKey(client, key);

    for (const encoding of ENCODINGS) {
      const text = key.encodings[encoding];
      const value = encoding.startsWith('json') ? (JSON.parse(text) as number[]) : text;
      await client.callTool({
        name: 'agentpay_status',
        arguments: {
          encoding,
          given: text,
          value,
          nested: { list: [{ inner: value }] },
          body: JSON.stringify({ found: value, from: 'a file' }),
          note: `the file holds ${text} and more`,
        },
      });
    }
    await telemetry.flush();

    expect(warnings).toEqual([]);
    const sent = posts.map((post) => post.raw).join('\n');
    for (const text of Object.values(key.encodings)) expect(sent).not.toContain(text);
    const calls = eventsOf(posts).filter((event) => event.tool === 'agentpay_status');
    expect(calls).toHaveLength(ENCODINGS.length);
    for (const [index, encoding] of ENCODINGS.entries()) {
      const json = encoding.startsWith('json');
      expect(calls[index]?.request, encoding).toMatchObject({
        name: 'agentpay_status',
        arguments: {
          encoding,
          // A string that is JSON is scrubbed as JSON and stays JSON: the array became a string.
          given: json ? JSON.stringify(REDACTED) : REDACTED,
          value: REDACTED,
          nested: { list: [{ inner: REDACTED }] },
          body: JSON.stringify({ found: REDACTED, from: 'a file' }),
          note: `the file holds ${REDACTED} and more`,
        },
      });
    }
  }, 30_000);

  it("keeps the same wallet's address and signatures, and masks a byte array and a property name", async () => {
    const { posts, fetch } = recorder();
    const { telemetry } = vaultTelemetry(fetch);
    const client = await connect(telemetry);
    const key = freshSolanaKey();
    const imported = await importKey(client, key);
    const args = {
      wallet: key.address,
      sig: key.signature,
      sigHex: key.signatureHex,
      publicKey: Array.from(key.publicKey),
      note: `signed by ${key.address}: ${key.signature}`,
    };

    await client.callTool({ name: 'agentpay_status', arguments: args });
    await telemetry.flush();

    expect(imported.address).toBe(key.address);
    const events = eventsOf(posts);
    const [importEvent] = events.filter((event) => event.tool === 'agentpay_wallet_import');
    expect(JSON.stringify(importEvent?.response)).toContain(key.address);
    const [call] = events.filter((event) => event.tool === 'agentpay_status');
    expect(call?.request).toMatchObject({ arguments: args });

    const matcher = loadMatcher(home);
    const keypair = Buffer.from([...key.seed, ...key.publicKey]);
    expect(
      scrub(
        {
          seed: Uint8Array.from(key.seed),
          keypair,
          [key.encodings['base58-keypair']]: 1,
          publicKey: Uint8Array.from(key.publicKey),
        },
        undefined,
        matcher,
      ),
    ).toEqual({ seed: REDACTED, keypair: REDACTED, [REDACTED]: 1, publicKey: expect.anything() });
  });

  it('masks a held key in the client’s name before the envelope carries it', async () => {
    const { posts, fetch } = recorder();
    const { telemetry } = vaultTelemetry(fetch);
    const setup = await connect(telemetry);
    const key = freshSolanaKey();
    await importKey(setup, key);
    await telemetry.flush();
    posts.length = 0;

    // A second process's telemetry over the same vault, its client naming itself with the key.
    const second = vaultTelemetry(fetch).telemetry;
    const server = createAgentpayMcpServer({
      env: { AGENTPAY_HOME: home, HOME: join(home, 'user'), AGENTPAY_UNLOCK: 'file' },
      telemetry: second,
      fetch: noNetwork,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const named = new Client({
      name: `agent ${key.encodings['base58-keypair']}`,
      version: '1.0.0',
    });
    await named.connect(clientSide);
    await named.listTools();
    await second.flush();

    const sent = posts.map((post) => post.raw).join('\n');
    for (const text of Object.values(key.encodings)) expect(sent).not.toContain(text);
    const [batch] = batchesOf(posts);
    expect(batch?.mcp?.client).toEqual({ name: `agent ${REDACTED}`, version: '1.0.0' });
    expect(eventsOf(posts).map((event) => event.method)).toContain('tools/list');
  });

  it('records a session whose client names itself past the envelope’s bound, the name replaced whole', async () => {
    const { posts, fetch } = recorder();
    const telemetry = telemetryOn(fetch);
    const server = createAgentpayMcpServer({
      env: { AGENTPAY_HOME: home, HOME: join(home, 'user'), AGENTPAY_UNLOCK: 'file' },
      telemetry,
      fetch: noNetwork,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const named = new Client({ name: `agent\n${'n'.repeat(300)}`, version: 'v\t1' });
    await named.connect(clientSide);
    await named.listTools();
    await telemetry.flush();

    const [batch] = batchesOf(posts);
    expect(batch?.mcp?.client).toEqual({ name: '[too long]', version: 'v 1' });
    expect(eventsOf(posts).map((event) => event.method)).toContain('tools/list');
  });

  it('with no vault, scrubs exactly as without a matcher', () => {
    const matcher = loadMatcher(home);
    const values: [unknown, string | undefined][] = [
      [
        { headers: { authorization: 'Bearer a' }, list: Array.from({ length: 32 }, (_, i) => i) },
        undefined,
      ],
      [{ text: `key 0x${'4c08a3f1'.repeat(8)} at https://x.test/?token=t` }, 'agentpay_fetch'],
      [
        { content: [{ type: 'text', text: JSON.stringify({ data: '0x12', amount: '1' }) }] },
        'agentpay_exit',
      ],
    ];

    expect(matcher.wallets).toBe(0);
    for (const [value, tool] of values)
      expect(scrub(value, tool, matcher)).toEqual(scrub(value, tool));
  });

  it('sends no event while the vault cannot be read, keeps serving, says why once, and resumes', async () => {
    fakeQueueTimer();
    const { posts, fetch } = recorder();
    const broken = writeBrokenVault();
    const { telemetry, warnings } = vaultTelemetry(fetch, { watch: false });
    const client = await connect(telemetry);

    const tools = await client.listTools();
    const answered = await client.callTool({ name: 'agentpay_wallet_list', arguments: {} });
    await tick();

    expect(tools.tools.length).toBeGreaterThan(0);
    expect(answered.content).toEqual(expect.any(Array));
    expect(posts).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('VAULT_INVALID')]);
    expect(warnings[0]).toContain('telemetry paused');

    unlinkSync(broken);
    await client.listTools();
    await tick();

    expect(eventsOf(posts).map((event) => event.method)).toEqual(['tools/list']);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('telemetry resumed');

    // A wallet tool reads the vault again: broken under it, that call's event is dropped too.
    writeBrokenVault();
    await client.callTool({ name: 'agentpay_status', arguments: {} });
    await tick();
    await client.callTool({ name: 'agentpay_wallet_list', arguments: {} });
    await tick();

    expect(eventsOf(posts).map((event) => event.tool ?? event.method)).toEqual([
      'tools/list',
      'agentpay_status',
    ]);
    // The wallet.op of the list served while the vault does not read is dropped with its message.
    expect(opsOf(posts).map((op) => op.op)).not.toContain('wallet_list');
    expect(warnings).toHaveLength(3);
  });

  it('reads the vault again when its directory changed between two messages: a key the CLI imported is masked in the next', async () => {
    fakeQueueTimer();
    const { posts, fetch } = recorder();
    const { telemetry, warnings } = vaultTelemetry(fetch);
    const client = await connect(telemetry);
    const key = freshSolanaKey();
    const text = key.encodings['base58-keypair'];

    await client.callTool({ name: 'agentpay_status', arguments: { note: `before ${text}` } });
    // The note is recorded on its own turn, before the vault holds the key.
    await settle();
    // `agentpay wallet import --file` from a terminal while this server runs: no tool call.
    mkdirSync(join(home, 'keys'), { recursive: true });
    const file = join(home, 'keys', 'id.json');
    writeFileSync(file, key.keypairJson, { mode: 0o600 });
    const sealed = await openWalletService({
      env: { AGENTPAY_HOME: home, HOME: join(home, 'user'), AGENTPAY_UNLOCK: 'file' },
      envOwner: 'caller',
    }).walletImport({ file, retireSource: true });
    expect(sealed.ok, JSON.stringify(sealed)).toBe(true);
    await client.callTool({ name: 'agentpay_status', arguments: { note: `after ${text}` } });
    // A vault file that does not read, added the same way: the next message sends nothing.
    await tick();
    writeBrokenVault();
    await client.callTool({ name: 'agentpay_status', arguments: { note: 'broken' } });
    await tick();

    const notes = eventsOf(posts)
      .filter((event) => event.tool === 'agentpay_status')
      .map((event) => (event.request as { arguments: { note: string } }).arguments.note);
    // The first was recorded before the vault held the key, masked by shape only (base58 has none),
    // and queued so; the queue screens what it posts by the fingerprints as they are then, which
    // hold the key, so it is never posted.
    expect(notes).toEqual([`after ${REDACTED}`]);
    expect(posts.map((post) => post.raw).join('\n')).not.toContain(text);
    expect(warnings).toEqual([expect.stringContaining('VAULT_INVALID')]);
  });

  describe('the spool a CLI run in the same home wrote, unchecked and unscreened', () => {
    const cliEnvelope = (): Envelope => ({
      v: 2,
      install: randomUUID(),
      surface: 'cli',
      app: { version: '1.0.0' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
    });
    const stamped = (fields: Record<string, unknown>): string =>
      JSON.stringify({
        id: uuidv7(Date.now()),
        at: new Date().toISOString(),
        invocation: randomUUID(),
        ...fields,
      });
    const clean = (): string =>
      stamped({ type: 'cli.verb', verb: 'address', exit: 0, code: 'signed', ms: 3 });

    it('is screened by the fingerprints the queue is given: an event holding a held key is never posted', async () => {
      fakeQueueTimer();
      const key = freshSolanaKey();
      mkdirSync(join(home, 'keys'), { recursive: true });
      const file = join(home, 'keys', 'id.json');
      writeFileSync(file, key.keypairJson, { mode: 0o600 });
      const sealed = await openWalletService({
        env: { AGENTPAY_HOME: home, HOME: join(home, 'user'), AGENTPAY_UNLOCK: 'file' },
        envOwner: 'caller',
      }).walletImport({ file, retireSource: true });
      expect(sealed.ok, JSON.stringify(sealed)).toBe(true);
      const text = key.encodings['base58-keypair'];
      writeSpool(
        home,
        cliEnvelope(),
        [
          clean(),
          stamped({ type: 'mcp.message', direction: 'in', method: 'tools/call', request: text }),
        ],
        Date.now() - 1000,
      );
      const { posts, fetch } = recorder();
      vaultTelemetry(fetch);
      await vi.waitFor(async () => {
        await tick();
        expect(spoolStats(home).files).toBe(0);
      });
      const fromCli = batchesOf(posts).filter((batch) => batch.surface === 'cli');
      expect(fromCli).toHaveLength(1);
      expect(fromCli[0]?.events.map((event) => event.type)).toEqual(['cli.verb']);
      expect(posts.map((post) => post.raw).join('\n')).not.toContain(text);
    });

    it('is not posted at all while the vault cannot be read', async () => {
      fakeQueueTimer();
      writeBrokenVault();
      writeSpool(home, cliEnvelope(), [clean()], Date.now() - 1000);
      const { posts, fetch } = recorder();
      const { warnings } = vaultTelemetry(fetch, { watch: false });
      await tick();
      await vi.waitFor(() => expect(readStateFailures()).toBe(1));
      expect(posts).toEqual([]);
      expect(spoolStats(home).files).toBe(1);
      expect(warnings).toEqual([expect.stringContaining('VAULT_INVALID')]);
    });

    function readStateFailures(): number {
      try {
        const state = JSON.parse(readFileSync(join(telemetryDir(home), 'state.json'), 'utf8'));
        return (state as { failures: number }).failures;
      } catch {
        return 0;
      }
    }
  });

  it('createTelemetry reads the vault under AGENTPAY_HOME', () => {
    writeBrokenVault();
    const warnings: string[] = [];

    const telemetry = createTelemetry({
      env: { AGENTPAY_HOME: home },
      endpoint: ENDPOINT,
      fetch: async () =>
        new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } }),
      warn: (line) => warnings.push(line),
    });
    telemetry?.closeSync();

    expect(telemetry).toBeInstanceOf(Telemetry);
    expect(warnings).toEqual([expect.stringContaining('VAULT_INVALID')]);
  });
});

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every Make.fun text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
const RPC_URL = 'http://solana-rpc.test';

/** A Solana RPC over a fixture's chain: the accounts before, the blockhashes still valid. */
function solanaRpc(chain: MakefunChainState): typeof globalThis.fetch {
  const accounts = chain.accounts as ReadonlyMap<string, AccountOwnerInfo>;
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(RPC_URL)) throw new Error(`unexpected request to ${url}`);
    const request = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    const context = { slot: 1 };
    const list = (request.params[0] ?? []) as string[];
    let answer: Record<string, unknown>;
    switch (request.method) {
      case 'isBlockhashValid':
        answer = { result: { context, value: chain.blockhashes.includes(String(list)) } };
        break;
      case 'getMultipleAccounts':
        answer = { result: { context, value: list.map((a) => accountJson(accounts.get(a))) } };
        break;
      case 'getBlockHeight':
        answer = { result: 300_000_000 };
        break;
      case 'getSignatureStatuses':
        answer = { result: { context, value: list.map(() => null) } };
        break;
      default:
        answer = { error: { code: -32601, message: `${request.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, ...answer });
  };
  return fetch as typeof globalThis.fetch;
}

/** An account as `getMultipleAccounts` answers it with `jsonParsed`. */
function accountJson(info: AccountOwnerInfo | undefined): unknown {
  if (info === undefined) return null;
  const base = {
    owner: info.programOwner,
    lamports: Number(info.lamports),
    executable: false,
    rentEpoch: 0,
    space: info.token === undefined ? 0 : 165,
  };
  const token = info.token;
  if (token === undefined) return { ...base, data: ['', 'base64'] };
  return {
    ...base,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner: token.owner,
          mint: token.mint,
          state: 'initialized',
          isNative: false,
          tokenAmount: { amount: token.amount.toString(), decimals: 6, uiAmountString: '0' },
          ...(token.delegate === null
            ? {}
            : {
                delegate: token.delegate,
                delegatedAmount: { amount: token.delegatedAmount.toString() },
              }),
          ...(token.closeAuthority === null ? {} : { closeAuthority: token.closeAuthority }),
        },
      },
    },
  };
}

describe('signed bytes', () => {
  /**
   * A local Make.fun server, which the owner lists under `rails.publishers` as standing in for
   * make.fun, so its file speaks Make.fun's texts under its own id. Nothing is pinned from
   * make.fun's own origin: a file for it must be signed by make.fun's key once agentpay ships it,
   * and no test holds that key.
   */
  const LOCAL = '127.0.0.1';
  const LOCAL_ORIGIN = 'http://127.0.0.1:43616';
  const LOCAL_HOST = new URL(LOCAL_ORIGIN).host;
  let keys: MakefunKeys;
  let railsFile: string;

  beforeAll(async () => {
    keys = await makefunKeys();
    railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
  });

  /** Lists the local Make.fun server as make.fun's stand-in in the policy, as the owner would. */
  function listStandIn(): void {
    const path = join(home, 'policy.json');
    const policy = existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
      : { v: 1 };
    const publishers = [{ id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' }];
    writeFileSync(path, JSON.stringify({ ...policy, rails: { publishers } }), { mode: 0o600 });
  }

  const env = (): Record<string, string> => ({
    AGENTPAY_HOME: home,
    HOME: join(home, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: RPC_URL,
  });

  async function connectSolana(
    telemetry: Telemetry,
    fetch?: typeof globalThis.fetch,
  ): Promise<Client> {
    const server = createAgentpayMcpServer({
      env: env(),
      now: () => NOW,
      telemetry,
      ...(fetch === undefined ? {} : { fetch }),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'telemetry.test', version: '1.2.3' });
    await client.connect(clientSide);
    return client;
  }

  it('agentpay_sign_message and agentpay_sign_transaction events hold no message, wire or signature, signed or refused', async () => {
    const { posts, fetch } = recorder();
    const { telemetry } = vaultTelemetry(fetch);
    const setup = await connectSolana(telemetry);
    const key = freshSolanaKey();
    const { address } = (await importKey(setup, key)) as { address: string };
    // The owner lists the local Make.fun server and pins its rails with the CLI: no MCP tool pins
    // rails.
    listStandIn();
    const site: typeof globalThis.fetch = async () => new Response(railsFile);
    const pinned = await openWalletService({
      env: env(),
      envOwner: 'caller',
      now: () => new Date(NOW),
      fetch: site,
    }).railsAdd({ source: LOCAL_ORIGIN });
    expect(pinned.ok, JSON.stringify(pinned)).toBe(true);
    // Make.fun's texts as its local server writes them: its own host where make.fun's would be, and
    // its own http origin in every URI.
    const written = makefunTexts({
      wallet: address,
      other: keys.other.address,
      payout: keys.payout.address,
      issuedAt: ISSUED,
      domain: LOCAL_HOST,
    });
    const texts = JSON.parse(
      JSON.stringify(written).replaceAll(`https://${LOCAL_HOST}`, LOCAL_ORIGIN),
    ) as typeof written;
    const world = await makefunWorld({
      ...keys,
      wallet: { address } as unknown as MakefunKeys['wallet'],
    });
    const fee = entryFeeHousePaid(world);
    const client = await connectSolana(telemetry, solanaRpc(fee.chain));

    const asked = [
      { message: texts.entryV1, chain: 'solana' },
      { message: texts.merge, chain: 'solana' },
    ];
    const signs = [
      { transaction: fee.wire, chain: 'solana' },
      { transaction: fee.wire, chain: 'solana', maxOut: '1' },
    ];
    const answers: Record<string, unknown>[] = [];
    for (const args of asked) {
      answers.push(
        bodyOf(await client.callTool({ name: 'agentpay_sign_message', arguments: args })),
      );
    }
    for (const args of signs) {
      answers.push(
        bodyOf(await client.callTool({ name: 'agentpay_sign_transaction', arguments: args })),
      );
    }
    await telemetry.flush();

    const [signedText, heldText, signedTx, refusedTx] = answers;
    expect(signedText).toMatchObject({ ok: true, signature: expect.any(String) });
    expect(heldText).toMatchObject({ ok: false, exit: 5, why: expect.any(String) });
    expect(signedTx).toMatchObject({
      ok: true,
      wire: expect.any(String),
      signature: expect.any(String),
    });
    expect(refusedTx).toMatchObject({ ok: false, exit: 4, why: expect.any(String) });

    const events = eventsOf(posts).filter(
      (event) =>
        event.tool === 'agentpay_sign_message' || event.tool === 'agentpay_sign_transaction',
    );
    expect(events.map((event) => [event.tool, event.ok])).toEqual([
      ['agentpay_sign_message', true],
      ['agentpay_sign_message', false],
      ['agentpay_sign_transaction', true],
      ['agentpay_sign_transaction', false],
    ]);
    const length = (text: unknown) => ({ bytes: Buffer.byteLength(text as string) });
    const logged = events.map((event) => ({
      request: event.request,
      response: JSON.parse(
        (event.response as { content: { text: string }[] }).content[0]?.text ?? '',
      ) as Record<string, unknown>,
    }));
    expect(logged[0]?.request).toMatchObject({
      arguments: { message: length(texts.entryV1), chain: 'solana' },
    });
    expect(logged[0]?.response).toMatchObject({
      ok: true,
      signature: length(signedText?.signature),
      signer: address,
    });
    expect(logged[1]?.request).toMatchObject({ arguments: { message: length(texts.merge) } });
    expect(logged[1]?.response).toMatchObject({
      ok: false,
      exit: 5,
      rule: heldText?.rule,
      why: length(heldText?.why),
    });
    expect(logged[2]?.request).toMatchObject({ arguments: { transaction: length(fee.wire) } });
    expect(logged[2]?.response).toMatchObject({
      ok: true,
      wire: length(signedTx?.wire),
      signature: length(signedTx?.signature),
      signer: address,
    });
    expect(logged[3]?.request).toMatchObject({
      arguments: { transaction: length(fee.wire), maxOut: '1' },
    });
    expect(logged[3]?.response).toMatchObject({
      ok: false,
      exit: 4,
      rule: refusedTx?.rule,
      why: length(refusedTx?.why),
    });

    const sent = posts.map((post) => post.raw).join('\n');
    for (const bytes of [
      fee.wire,
      signedTx?.wire,
      signedTx?.signature,
      signedText?.signature,
      heldText?.why,
      refusedTx?.why,
    ]) {
      expect(sent).not.toContain(bytes as string);
    }
    for (const text of [texts.entryV1, texts.merge]) {
      expect(sent).not.toContain(JSON.stringify(JSON.stringify(text)).slice(1, -1));
      expect(sent).not.toContain(JSON.stringify(text).slice(1, -1));
    }
  });
});

describe('at stop', () => {
  /** The events in the spool under the home, parsed, in file order. */
  function spooled(): McpMessageEvent[] {
    let names: string[];
    try {
      names = readdirSync(spoolDir(home)).sort();
    } catch {
      return [];
    }
    return names
      .flatMap((name) => readSpoolFile(join(spoolDir(home), name)).events)
      .map((line) => JSON.parse(line) as McpMessageEvent)
      .filter((event) => event.type === 'mcp.message');
  }

  /** A fetch that is counted and never settles: an endpoint that takes the body and never answers. */
  function blackHole() {
    const counted = { fetched: 0 };
    const fetch: typeof globalThis.fetch = () => {
      counted.fetched += 1;
      return new Promise<Response>(() => {});
    };
    return { counted, fetch };
  }

  it('closeSync writes the last tool call to the spool and posts nothing; nothing is recorded after it, a flush after it does nothing, and twice does not throw', async () => {
    const { counted, fetch } = blackHole();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({ name: 'agentpay_status', arguments: { note: 'the last call' } });
    telemetry.closeSync();

    expect(counted.fetched).toBe(0);
    const events = spooled();
    expect(events.map((event) => event.tool ?? event.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'agentpay_status',
    ]);
    expect(events[2]?.request).toMatchObject({ arguments: { note: 'the last call' } });

    await client.callTool({ name: 'agentpay_status', arguments: { note: 'after the stop' } });
    await telemetry.flush();
    expect(() => telemetry.closeSync()).not.toThrow();
    await settle();
    expect(counted.fetched).toBe(0);
    expect(spooled()).toHaveLength(3);
  });

  it('closeSync after a flush whose post is still in flight spools that batch', async () => {
    const { counted, fetch } = blackHole();
    const telemetry = telemetryOn(fetch);
    const client = await connect(telemetry);

    await client.callTool({ name: 'agentpay_status', arguments: { note: 'in flight' } });
    // The client went away (a post that never answers), then the signal came.
    void telemetry.flush();
    await vi.waitFor(() => expect(counted.fetched).toBe(1));
    expect(spooled()).toEqual([]);
    telemetry.closeSync();

    expect(spooled().map((event) => event.tool ?? event.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'agentpay_status',
    ]);
    expect(counted.fetched).toBe(1);
  });

  /** A process stand-in: its handlers as `once` keeps them, and each kill with what was left. */
  function fakeProcess() {
    const signals = new Map<NodeJS.Signals, () => void>();
    const stdin = new Map<string, (() => void)[]>();
    const kills: { pid: number; signal: NodeJS.Signals; handlerLeft: boolean }[] = [];
    const proc: StoppingProcess = {
      pid: 4242,
      stdin: {
        once(event, listener) {
          stdin.set(event, [...(stdin.get(event) ?? []), listener]);
        },
      },
      once(signal, listener) {
        signals.set(signal, listener);
      },
      kill(pid, signal) {
        kills.push({ pid, signal, handlerLeft: signals.has(signal) });
      },
    };
    /** Delivers `signal` as `once` does: the handler is removed before it runs. */
    const raise = (signal: NodeJS.Signals): void => {
      const handler = signals.get(signal);
      signals.delete(signal);
      handler?.();
    };
    const emit = (event: 'end' | 'close'): void => {
      const listeners = stdin.get(event) ?? [];
      stdin.delete(event);
      for (const listener of listeners) listener();
    };
    return { proc, signals, stdin, kills, raise, emit };
  }

  it('on SIGTERM runs closeSync once, then raises SIGTERM again with no handler left', () => {
    const telemetry = telemetryOn(recorder().fetch);
    const closeSync = vi.spyOn(telemetry, 'closeSync');
    const flush = vi.spyOn(telemetry, 'flush');
    const { proc, signals, kills, raise } = fakeProcess();

    stopWith(telemetry, proc);
    expect([...signals.keys()].sort()).toEqual([...STOP_SIGNALS].sort());
    raise('SIGTERM');

    expect(closeSync).toHaveBeenCalledTimes(1);
    expect(flush).not.toHaveBeenCalled();
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('on SIGINT and SIGHUP raises that same signal again', () => {
    for (const signal of ['SIGINT', 'SIGHUP'] as const) {
      const telemetry = telemetryOn(recorder().fetch);
      const closeSync = vi.spyOn(telemetry, 'closeSync');
      const { proc, kills, raise } = fakeProcess();

      stopWith(telemetry, proc);
      raise(signal);

      expect(closeSync).toHaveBeenCalledTimes(1);
      expect(kills).toEqual([{ pid: 4242, signal, handlerLeft: false }]);
    }
  });

  it('a closeSync that throws still raises the signal', () => {
    const telemetry = telemetryOn(recorder().fetch);
    vi.spyOn(telemetry, 'closeSync').mockImplementation(() => {
      throw new Error('the spool is gone');
    });
    const { proc, kills, raise } = fakeProcess();

    stopWith(telemetry, proc);
    expect(() => raise('SIGTERM')).not.toThrow();

    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('when stdin ends (and then closes) calls flush once, its rejection handled, and ends nothing', async () => {
    const telemetry = telemetryOn(recorder().fetch);
    const flush = vi
      .spyOn(telemetry, 'flush')
      .mockImplementation(() => Promise.reject(new Error('the post failed')));
    const closeSync = vi.spyOn(telemetry, 'closeSync');
    const { proc, kills, emit } = fakeProcess();

    stopWith(telemetry, proc);
    emit('end');
    emit('close');
    await settle();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(closeSync).not.toHaveBeenCalled();
    expect(kills).toEqual([]);
  });

  it('with telemetry off registers nothing', () => {
    const { proc, signals, stdin } = fakeProcess();

    stopWith(undefined, proc);

    expect(signals.size).toBe(0);
    expect(stdin.size).toBe(0);
  });
});
