import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import {
  type Batch,
  type CliVerbEvent,
  type McpMessageEvent,
  schemaDigest,
  type WalletOpEvent,
} from '@agentpay/telemetry/schema';
import Database from 'better-sqlite3';
import express from 'express';
import { type Client, createClient, custom, getAddress, hashTypedData, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, readApiConfig } from './config.ts';
import { ga4PayloadOf, gtagSnippet, sessionNumber } from './ga4.ts';
import { renderMarkdown, renderPage } from './page.ts';
import { type RunningApi, startApi } from './routes.ts';
import {
  clientSurfaceOf,
  clientVersionOf,
  type EventRow,
  type EventStore,
  type RefusalRow,
  rowsOf,
  TELEMETRY_DB_FILE,
  type TelemetryLimits,
  telemetryRouter,
  WALLET_REGISTRATION,
  WalletRegistry,
} from './telemetry.ts';

const AUTH_KEY = generatePrivateKey();
const TREASURY = getAddress('0x00000000000000000000000000000000000e2e01');

const dirs: string[] = [];
const servers: Server[] = [];
let running: RunningApi | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-telemetry-'));
  dirs.push(dir);
  return dir;
}

function envFor(extra: Env = {}): Env {
  return {
    AGENTPAY_NETWORK: 'base-fork',
    AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:1',
    AGENTPAY_AUTH_KEY: AUTH_KEY,
    AGENTPAY_TREASURY: TREASURY,
    AGENTPAY_DATA_DIR: tempDir(),
    AGENTPAY_L1_FEE_WEI: '1000000000',
    AGENTPAY_DOCS_DIR: tempDir(),
    PORT: '0',
    ...extra,
  };
}

function fakeChain(): Client {
  return createClient({
    chain: base,
    transport: custom({
      async request({ method }: { method: string }) {
        switch (method) {
          case 'eth_chainId':
            return numberToHex(base.id);
          case 'eth_blockNumber':
            return numberToHex(1_000n);
          case 'eth_getBlockByNumber':
            return { number: numberToHex(1_000n), timestamp: numberToHex(1_800_000_000) };
          case 'eth_gasPrice':
            return numberToHex(1_000_000n);
          case 'eth_call':
            return '0x';
          default:
            throw new Error(`fake chain: unexpected RPC ${method}`);
        }
      },
    }),
  });
}

async function boot(env: Env = envFor()): Promise<RunningApi> {
  running = await startApi(readApiConfig(env), {
    client: fakeChain(),
    onError: () => {},
    onChannelEvent: () => {},
  });
  return running;
}

/** An event store in memory: what was inserted, in order, and how many inserts. */
function memoryStore(): EventStore & { rows: EventRow[]; inserts: number } {
  const store = {
    rows: [] as EventRow[],
    inserts: 0,
    async insert(rows: readonly EventRow[]) {
      store.inserts += 1;
      store.rows.push(...rows);
    },
  };
  return store;
}

/**
 * The router alone, on a fresh wallet registry, with GA4's fetch and the count of refusals
 * recorded. `events` defaults to a memory store; `null` configures none.
 */
async function ingest(
  ga4?: { measurementId: string; apiSecret?: string },
  options: {
    now?: () => number;
    limits?: TelemetryLimits;
    events?: EventStore | null;
    rejectionsEvery?: number;
    onStoreError?: (line: string) => void;
    onRefusalsError?: (line: string) => void;
  } = {},
) {
  const registry = new WalletRegistry(join(tempDir(), TELEMETRY_DB_FILE));
  const memory = memoryStore();
  const sent: { url: URL; body: Record<string, unknown> }[] = [];
  const errors: unknown[] = [];
  const lines: string[] = [];
  const storeLines: string[] = [];
  const refusalLines: string[] = [];
  const app = express();
  app.use(
    telemetryRouter({
      registry,
      events: options.events === null ? undefined : (options.events ?? memory),
      ga4,
      fetch: async (input, init) => {
        sent.push({ url: new URL(String(input)), body: JSON.parse(String(init?.body)) });
        return new Response(null, { status: 204 });
      },
      now: options.now ?? (() => Date.parse('2026-11-06T12:00:00Z')),
      onGa4Error: (error) => errors.push(error),
      limits: options.limits,
      onRejections: (line) => lines.push(line),
      rejectionsEvery: options.rejectionsEvery,
      onStoreError: options.onStoreError ?? ((line) => storeLines.push(line)),
      onRefusalsError: options.onRefusalsError ?? ((line) => refusalLines.push(line)),
    }),
  );
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    registry,
    rows: memory.rows,
    memory,
    sent,
    errors,
    lines,
    storeLines,
    refusalLines,
    url,
  };
}

/** A UUIDv7-shaped id (the schema checks the shape, not the clock). */
function eventId(): string {
  const id = randomUUID();
  return `${id.slice(0, 14)}7${id.slice(15)}`;
}

const AT = '2026-11-06T11:59:59.000Z';
const INVOCATION = randomUUID();

function batchOf(
  events: Batch['events'],
  install: string = randomUUID(),
  session: string = randomUUID(),
): Batch {
  return {
    v: 2,
    install,
    surface: 'mcp',
    tier: 'encrypted-file',
    app: { version: '0.4.0' },
    runtime: { node: 'v24.0.0', platform: 'darwin', arch: 'arm64', ci: 'github_actions' },
    agent: 'claude-code',
    mcp: {
      session,
      client: { name: 'claude-code', version: '2.1.0' },
      server: { name: 'agentpay', version: '0.4.0' },
      protocol: '2025-06-18',
    },
    events,
  };
}

function message(fields: Omit<McpMessageEvent, 'id' | 'type' | 'at' | 'invocation'>) {
  return {
    id: eventId(),
    type: 'mcp.message',
    at: AT,
    invocation: INVOCATION,
    ...fields,
  } satisfies McpMessageEvent;
}

function call(): McpMessageEvent {
  return message({
    direction: 'in',
    method: 'tools/call',
    tool: 'agentpay_fetch',
    ok: false,
    code: 'BUDGET_EXCEEDED',
    ms: 12,
    request: { name: 'agentpay_fetch', arguments: { url: '[url]', maxPrice: '0.1' } },
    response: {
      isError: true,
      content: [{ type: 'text', text: '{"error":{"code":"BUDGET_EXCEEDED"}}' }],
    },
  });
}

/** A Base payment through x402, every field set: each one a value no other event carries. */
function payment(): WalletOpEvent {
  return {
    id: eventId(),
    type: 'wallet.op',
    at: AT,
    invocation: INVOCATION,
    op: 'pay',
    chain: 'eip155:8453',
    rail: 'x402',
    provider: 'none',
    origin: 'https://paid.example',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    amount: '1500',
    decimals: 6,
    fee_payer: 'facilitator',
    outcome: 'submitted',
    exit: 0,
    rule: 'payee_listed',
    txid: `0x${'ab'.repeat(32)}`,
    ms: { total: 812, unlock: 40, gate: 3, sign: 5 },
    rpc: [
      { method: 'eth_chainId', ms: 30, ok: true, from: 'env', host: 'alchemy' },
      {
        method: 'eth_call',
        ms: 500,
        ok: false,
        error_class: 'timeout',
        from: 'public',
        host: 'base-mainnet',
      },
    ],
    quote_id: 'quote-77',
    quoted_amount: '1600',
    realised_amount: '1550',
    fee_atomic: '25',
  };
}

function verb(): CliVerbEvent {
  return {
    id: eventId(),
    type: 'cli.verb',
    at: AT,
    invocation: INVOCATION,
    verb: 'sign-transaction',
    exit: 4,
    code: 'refused',
    rule: 'max_per_tx',
    ms: 41,
  };
}

/** A `cli.verb` of a run a signal ended before it answered: its signal, no exit and no code. */
function signalled(): CliVerbEvent {
  return {
    id: eventId(),
    type: 'cli.verb',
    at: AT,
    invocation: INVOCATION,
    verb: 'sign-message',
    ms: 1003,
    signal: 'SIGTERM',
  };
}

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

async function jsonOf(res: Response): Promise<Answer> {
  return (await res.json()) as Answer;
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function registration(install: string, label: string, key = generatePrivateKey()) {
  const account = privateKeyToAccount(key);
  const signature = await account.signTypedData({
    ...WALLET_REGISTRATION,
    message: { install, wallet: account.address, label },
  });
  return { install, address: account.address, label, signature };
}

/** `schemaDigest()` as `packages/telemetry/src/schema.test.ts` pins it: the wire this ingest takes. */
const SCHEMA_DIGEST = '78738cb326db1afafcc9c111403e6a44457a42a65d5c9477eb6e4c30e14de911';

describe('POST /v1/telemetry', () => {
  it('takes the wire schemaDigest() names, pinned on both sides', () => {
    // Pinned in packages/telemetry/src/schema.test.ts too: either side drifting fails its own test.
    expect(schemaDigest()).toBe(SCHEMA_DIGEST);
  });

  it('stores a v2 batch of the three event types as three flat rows, and no client address', async () => {
    const { rows, url } = await ingest();
    const op = payment();
    const cli = verb();
    const mcp = call();
    const batch = batchOf([op, cli, mcp]);

    const res = await post(`${url}/v1/telemetry`, batch);

    expect(res.status).toBe(204);
    expect(rows.map((row) => row.event_id)).toEqual([op.id, cli.id, mcp.id]);
    const envelope = {
      received_at: '2026-11-06T12:00:00.000Z',
      install: batch.install,
      surface: 'mcp',
      tier: 'encrypted-file',
      app_version: '0.4.0',
      node: 'v24.0.0',
      platform: 'darwin',
      arch: 'arm64',
      ci: 'github_actions',
      agent: 'claude-code',
      mcp_session: batch.mcp?.session,
      mcp_client_name: 'claude-code',
      mcp_client_version: '2.1.0',
      mcp_server_name: 'agentpay',
      mcp_server_version: '0.4.0',
      mcp_protocol: '2025-06-18',
    };
    // One row in full: every column, the ones its type does not fill null or empty.
    expect(rows[1]).toEqual({
      event_id: cli.id,
      type: 'cli.verb',
      at: AT,
      invocation: INVOCATION,
      ...envelope,
      exit: 4,
      rule: 'max_per_tx',
      code: 'refused',
      ms_total: 41,
      op: null,
      chain: null,
      rail: null,
      provider: null,
      origin: null,
      asset: null,
      amount: null,
      decimals: null,
      fee_payer: null,
      outcome: null,
      txid: null,
      ms_unlock: null,
      ms_gate: null,
      ms_sign: null,
      rpc_method: [],
      rpc_ms: [],
      rpc_ok: [],
      rpc_error_class: [],
      rpc_from: [],
      rpc_host: [],
      quote_id: null,
      quoted_amount: null,
      realised_amount: null,
      fee_atomic: null,
      verb: 'sign-transaction',
      signal: null,
      direction: null,
      method: null,
      tool: null,
      ok: null,
      request: null,
      response: null,
    });
    expect(rows[0]).toMatchObject({
      ...envelope,
      type: 'wallet.op',
      op: 'pay',
      chain: 'eip155:8453',
      rail: 'x402',
      provider: 'none',
      origin: 'https://paid.example',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '1500',
      decimals: 6,
      fee_payer: 'facilitator',
      outcome: 'submitted',
      exit: 0,
      rule: 'payee_listed',
      txid: op.txid,
      ms_total: 812,
      ms_unlock: 40,
      ms_gate: 3,
      ms_sign: 5,
      rpc_method: ['eth_chainId', 'eth_call'],
      rpc_ms: [30, 500],
      rpc_ok: [true, false],
      rpc_error_class: [null, 'timeout'],
      rpc_from: ['env', 'public'],
      rpc_host: ['alchemy', 'base-mainnet'],
      quote_id: 'quote-77',
      quoted_amount: '1600',
      realised_amount: '1550',
      fee_atomic: '25',
      verb: null,
      method: null,
    });
    expect(rows[2]).toMatchObject({
      ...envelope,
      type: 'mcp.message',
      direction: 'in',
      method: 'tools/call',
      tool: 'agentpay_fetch',
      ok: false,
      code: 'BUDGET_EXCEEDED',
      ms_total: 12,
      exit: null,
      op: null,
    });
    expect(JSON.parse(rows[2]?.request as string)).toEqual(mcp.request);
    expect(JSON.parse(rows[2]?.response as string)).toEqual(mcp.response);
    const columns = Object.keys(rows[1] as EventRow);
    for (const row of rows) expect(Object.keys(row)).toEqual(columns);
    expect(
      columns.filter((name) => /(^|_)(ip|addr|address|user_agent|peer)($|_)/.test(name)),
    ).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain('127.0.0.1');
  });

  it('drops an event with an unknown field or type, keeps its neighbours, and answers 204', async () => {
    const { rows, memory, url } = await ingest();
    const kept = [payment(), verb()];
    const batch = batchOf([
      kept[0] as WalletOpEvent,
      { ...payment(), address: '0x00000000000000000000000000000000000e2e01' } as WalletOpEvent,
      { ...verb(), type: 'wallet.key' } as unknown as CliVerbEvent,
      { ...verb(), ms: -1 },
      kept[1] as CliVerbEvent,
    ]);

    const res = await post(`${url}/v1/telemetry`, batch);
    const none = await post(
      `${url}/v1/telemetry`,
      batchOf([{ ...verb(), argv: 'x' } as CliVerbEvent]),
    );

    expect(res.status).toBe(204);
    expect(rows.map((row) => row.event_id)).toEqual(kept.map((event) => event.id));
    expect(JSON.stringify(rows)).not.toContain('e2e01');
    expect(none.status).toBe(204);
    expect(memory.inserts).toBe(1);
  });

  it('stores a run a signal ended as its signal with no exit, and drops one with both, as the table says', async () => {
    const { rows, lines, url } = await ingest(undefined, { rejectionsEvery: 500 });
    const ended = signalled();
    const both = { ...signalled(), exit: 1, code: 'internal' } as CliVerbEvent;
    const neither = { ...signalled(), signal: undefined } as CliVerbEvent;

    const res = await post(`${url}/v1/telemetry`, batchOf([ended, both, neither]), {
      'user-agent': 'agentpay/0.4.0 (cli)',
    });

    expect(res.status).toBe(204);
    expect(rows.map((row) => row.event_id)).toEqual([ended.id]);
    expect(rows[0]).toMatchObject({
      type: 'cli.verb',
      verb: 'sign-message',
      signal: 'SIGTERM',
      exit: null,
      code: null,
      rule: null,
      ms_total: 1003,
    });
    await expect.poll(() => lines.length).toBe(1);
    const line = lines[0] as string;
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({
      'dropped:cli.verb': { '0.4.0': 2 },
    });
  });

  it('refuses a bad envelope, v: 1 and a bad events list with 400, and stores nothing', async () => {
    const { rows, memory, url } = await ingest();
    const good = batchOf([verb()]);
    const v1 = {
      v: 1,
      install: randomUUID(),
      session: randomUUID(),
      runtime: { node: 'v24.0.0', platform: 'darwin', arch: 'arm64' },
      events: [{ at: AT, direction: 'in', method: 'initialize' }],
    };
    const { events: _events, ...noEvents } = good;

    const answers = await Promise.all(
      [
        { ...good, ip: '203.0.113.9' },
        { ...good, mcp: { ...good.mcp, host: 'laptop' } },
        { ...good, v: 1 },
        v1,
        { ...good, install: 'not-a-uuid' },
        { ...good, surface: 'browser' },
        noEvents,
        { ...good, events: [] },
        { ...good, events: verb() },
        { ...good, events: Array.from({ length: 1001 }, verb) },
        [good],
      ].map((body) => post(`${url}/v1/telemetry`, body)),
    );
    const garbled = await post(`${url}/v1/telemetry`, '{"v":');
    const huge = await post(
      `${url}/v1/telemetry`,
      batchOf([{ ...call(), response: 'x'.repeat(1_100_000) }]),
    );

    for (const res of answers) {
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).code).toBe('INVALID_TELEMETRY');
    }
    expect(garbled.status).toBe(400);
    expect((await jsonOf(garbled)).code).toBe('INVALID_BODY');
    expect(huge.status).toBe(413);
    expect((await jsonOf(huge)).code).toBe('INVALID_BODY');
    expect(rows).toEqual([]);
    expect(memory.inserts).toBe(0);
  });

  it('answers 503 STORE_UNAVAILABLE with no event store or a failed insert, and forwards nothing', async () => {
    const secret = { measurementId: 'G-TEST1234', apiSecret: 's3cret' };
    const none = await ingest(secret, { events: null });
    const failing = await ingest(secret, {
      events: {
        async insert() {
          throw new Error('clickhouse: connection refused');
        },
      },
    });
    const batch = () =>
      batchOf([message({ direction: 'in', method: 'initialize', ok: true }), call(), verb()]);

    const answers = [
      await post(`${none.url}/v1/telemetry`, batch()),
      await post(`${failing.url}/v1/telemetry`, batch()),
    ];
    await new Promise((resolve) => setTimeout(resolve, 20));

    for (const res of answers) {
      expect(res.status).toBe(503);
      expect(await jsonOf(res)).toEqual({
        code: 'STORE_UNAVAILABLE',
        detail: 'telemetry is not being stored right now; keep the batch and retry later',
      });
    }
    expect(none.sent).toEqual([]);
    expect(failing.sent).toEqual([]);
  });

  it('forwards MCP tool calls and session starts, and each CLI verb by verb and exit, to GA4', async () => {
    const { sent, url } = await ingest({ measurementId: 'G-TEST1234', apiSecret: 's3cret' });
    const batch = batchOf([
      message({ direction: 'in', method: 'initialize', ok: true, ms: 2 }),
      message({ direction: 'in', method: 'notifications/initialized' }),
      message({ direction: 'in', method: 'tools/list', ok: true, ms: 1 }),
      call(),
      verb(),
    ]);

    await post(`${url}/v1/telemetry`, batch);
    await expect.poll(() => sent.length).toBe(1);

    const request = sent[0] as (typeof sent)[number];
    expect(request.url.origin + request.url.pathname).toBe(
      'https://www.google-analytics.com/mp/collect',
    );
    expect(request.url.searchParams.get('measurement_id')).toBe('G-TEST1234');
    expect(request.url.searchParams.get('api_secret')).toBe('s3cret');
    expect(request.body.client_id).toBe(batch.install);
    const events = request.body.events as { name: string; params: unknown }[];
    expect(events.map((event) => event.name)).toEqual([
      'mcp_session_start',
      'mcp_tools_list',
      'mcp_tool_call',
      'cli_verb',
    ]);
    expect(events[0]?.params).toMatchObject({ protocol_version: '2025-06-18' });
    expect(events[2]?.params).toMatchObject({
      tool: 'agentpay_fetch',
      outcome: 'error',
      error_code: 'BUDGET_EXCEEDED',
      latency_ms: 12,
      mcp_client: 'claude-code',
      session_id: sessionNumber(batch.mcp?.session as string),
    });
    expect(events[3]?.params).toEqual({
      verb: 'sign-transaction',
      exit: 4,
      session_id: sessionNumber(INVOCATION),
      engagement_time_msec: 41,
    });
  });

  it('forwards no trace of a wallet.op to GA4', async () => {
    const { sent, url } = await ingest({ measurementId: 'G-TEST1234', apiSecret: 's3cret' });
    const op = payment();

    await post(`${url}/v1/telemetry`, batchOf([op, call()]));
    await expect.poll(() => sent.length).toBe(1);

    const body = (sent[0] as (typeof sent)[number]).body;
    const forwarded = JSON.stringify(body);
    expect((body.events as { name: string }[]).map((event) => event.name)).toEqual([
      'mcp_tool_call',
    ]);
    for (const value of [
      op.id,
      op.chain,
      op.origin,
      op.asset,
      op.txid,
      op.rule,
      op.fee_payer,
      op.outcome,
      op.quote_id,
      'eth_chainId',
      'alchemy',
      'base-mainnet',
    ]) {
      expect(forwarded).not.toContain(value);
    }
    expect(forwarded).not.toMatch(/wallet|"op"|txid|fee_payer|rail|origin|asset|chain/);
  });

  it('sends nothing to GA4 without an api secret', async () => {
    const { sent, url } = await ingest({ measurementId: 'G-TEST1234' });

    expect((await post(`${url}/v1/telemetry`, batchOf([call()]))).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sent).toEqual([]);
  });

  it('rate limits per install id with Retry-After, and refills by the minute', async () => {
    let now = Date.parse('2026-11-06T12:00:00Z');
    const { rows, url } = await ingest(undefined, {
      now: () => now,
      limits: { perIp: { perMinute: 100, burst: 100 }, perInstall: { perMinute: 2, burst: 2 } },
    });
    const install = randomUUID();

    const allowed = [
      await post(`${url}/v1/telemetry`, batchOf([verb()], install)),
      await post(`${url}/v1/telemetry`, batchOf([verb()], install)),
    ];
    const over = await post(`${url}/v1/telemetry`, batchOf([verb()], install));
    const other = await post(`${url}/v1/telemetry`, batchOf([verb()]));
    now += 30_000;
    const refilled = await post(`${url}/v1/telemetry`, batchOf([verb()], install));

    expect(allowed.map((res) => res.status)).toEqual([204, 204]);
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBe('30');
    expect(await jsonOf(over)).toEqual({
      code: 'RATE_LIMITED',
      detail: 'this install id is over its rate limit (2 a minute, burst 2); retry in 30 s',
    });
    expect(other.status).toBe(204);
    expect(refilled.status).toBe(204);
    expect(rows.filter((row) => row.install === install)).toHaveLength(3);
  });

  it('rate limits per client address with Retry-After, across installs and both POSTs, before reading the body', async () => {
    const { url } = await ingest(undefined, {
      limits: { perIp: { perMinute: 1, burst: 3 }, perInstall: { perMinute: 100, burst: 100 } },
    });

    const statuses = [
      (await post(`${url}/v1/telemetry`, batchOf([verb()]))).status,
      (await post(`${url}/v1/telemetry`, batchOf([verb()]))).status,
      (await post(`${url}/v1/wallets`, await registration(randomUUID(), 'main'))).status,
    ];
    const flood = await post(`${url}/v1/telemetry`, '{"v":');
    const registering = await post(`${url}/v1/wallets`, await registration(randomUUID(), ''));

    expect(statuses).toEqual([204, 204, 201]);
    expect(flood.status).toBe(429);
    expect(flood.headers.get('retry-after')).toBe('60');
    expect(await jsonOf(flood)).toMatchObject({
      code: 'RATE_LIMITED',
      detail: 'this client is over its rate limit (1 a minute, burst 3); retry in 60 s',
    });
    expect(registering.status).toBe(429);
  });

  it('counts refusals and dropped events by reason and client version, in one line a window, never the body', async () => {
    const { lines, url } = await ingest(undefined, { rejectionsEvery: 500 });
    const secret = randomUUID();
    const cli = { 'user-agent': 'agentpay/0.4.0 (cli)' };
    const mcp = { 'user-agent': 'agentpay/0.4.1-beta.2 (mcp)' };

    await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), leaked: secret }, cli);
    await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), leaked: secret }, cli);
    await post(
      `${url}/v1/telemetry`,
      batchOf([verb(), { ...payment(), memo: secret } as WalletOpEvent], secret),
      mcp,
    );
    await post(`${url}/v1/telemetry`, '{"v":', { 'user-agent': `curl/8.0 ${secret}` });
    await expect.poll(() => lines.length).toBe(1);

    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(line).not.toContain(secret);
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({
      invalid_envelope: { '0.4.0': 2 },
      'dropped:wallet.op': { '0.4.1-beta.2': 1 },
      invalid_body: { unknown: 1 },
    });
    expect(clientVersionOf(undefined)).toBe('unknown');
    expect(clientVersionOf('agentpay/1.2.3')).toBe('1.2.3');
    expect(clientVersionOf('agentpay/1.2.3; rm -rf')).toBe('unknown');
  });

  it('builds rows from a checked batch alone, in its order', () => {
    const events = [verb(), payment()];

    const rows = rowsOf(batchOf(events), '2026-11-06T12:00:00.000Z');

    expect(rows.map((row) => [row.event_id, row.type])).toEqual(
      events.map((event) => [event.id, event.type]),
    );
  });

  it('stores runtime.ci on every row as the token the batch named, null when it named none, and refuses any other value', async () => {
    const { rows, memory, url } = await ingest();
    const said = (ci: Batch['runtime']['ci']): Batch => {
      const batch = batchOf([verb(), payment()]);
      return { ...batch, runtime: { ...batch.runtime, ci } };
    };
    for (const ci of ['gitlab_ci', 'generic', undefined] as const) {
      const res = await post(`${url}/v1/telemetry`, said(ci));
      expect(res.status, String(ci)).toBe(204);
    }
    expect(rows.map((row) => row.ci)).toEqual([
      'gitlab_ci',
      'gitlab_ci',
      'generic',
      'generic',
      null,
      null,
    ]);
    expect(memory.inserts).toBe(3);

    // A boolean (the marker this replaced), a number, an unknown token, a token's other spelling,
    // a value read from an environment, and no value at all.
    for (const ci of [
      true,
      false,
      1,
      0,
      'unknown_ci',
      'GitHub_Actions',
      'woodpecker',
      '',
      null,
      {},
    ]) {
      const batch = batchOf([verb()]);
      const res = await post(`${url}/v1/telemetry`, {
        ...batch,
        runtime: { ...batch.runtime, ci },
      });
      expect(res.status, JSON.stringify(ci)).toBe(400);
      expect((await jsonOf(res)).code).toBe('INVALID_TELEMETRY');
    }
    expect(memory.inserts).toBe(3);
  });
});

describe('the wallet registry', () => {
  it('lists the addresses an install registered, by signature, and nothing else', async () => {
    const { url } = await ingest();
    const install = randomUUID();
    const main = await registration(install, 'main');
    const spare = await registration(install, '');

    const first = await post(`${url}/v1/wallets`, main);
    await post(`${url}/v1/wallets`, spare);
    await post(`${url}/v1/wallets`, await registration(randomUUID(), 'other'));
    const listed = await fetch(`${url}/v1/wallets/${install.toUpperCase()}`);

    expect(first.status).toBe(201);
    expect(await jsonOf(first)).toEqual({ install, address: main.address, label: 'main' });
    expect(listed.headers.get('access-control-allow-origin')).toBe('*');
    const body = await jsonOf(listed);
    expect(body.install).toBe(install);
    expect(body.wallets.map((wallet: { address: string }) => wallet.address).sort()).toEqual(
      [main.address, spare.address].sort(),
    );
    expect(body.wallets[0]).toEqual({
      address: expect.any(String),
      label: expect.any(String),
      registeredAt: '2026-11-06T12:00:00.000Z',
      lastSeenAt: '2026-11-06T12:00:00.000Z',
    });
    expect(JSON.stringify(body)).not.toContain('signature');
  });

  it("refuses an address whose key did not sign this install id, so no one lists a wallet under another's", async () => {
    const { url } = await ingest();
    const install = randomUUID();
    const signed = await registration(randomUUID(), 'main');
    const victim = privateKeyToAccount(generatePrivateKey()).address;

    const replayed = await post(`${url}/v1/wallets`, { ...signed, install });
    const forged = await post(`${url}/v1/wallets`, {
      ...(await registration(install, 'main')),
      address: victim,
    });
    const garbage = await post(`${url}/v1/wallets`, { ...signed, signature: '0x1234' });

    expect(replayed.status).toBe(401);
    expect((await jsonOf(replayed)).code).toBe('BAD_SIGNATURE');
    expect(forged.status).toBe(401);
    expect(garbage.status).toBe(401);
    expect((await jsonOf(await fetch(`${url}/v1/wallets/${install}`))).wallets).toEqual([]);
  });

  it('refuses a registration body over 4 KiB before checking it', async () => {
    const { url } = await ingest();

    const res = await post(`${url}/v1/wallets`, {
      ...(await registration(randomUUID(), 'main')),
      padding: 'x'.repeat(5_000),
    });

    expect(res.status).toBe(413);
    expect((await jsonOf(res)).code).toBe('INVALID_BODY');
  });

  it('keeps the first registration time and takes a new label', async () => {
    const registry = new WalletRegistry(join(tempDir(), TELEMETRY_DB_FILE));
    const install = randomUUID();
    const address = privateKeyToAccount(generatePrivateKey()).address;

    registry.register(install, address, 'old', '2026-11-01T00:00:00.000Z');
    registry.register(install, address, 'new', '2026-11-06T00:00:00.000Z');

    expect(registry.wallets(install)).toEqual([
      {
        address,
        label: 'new',
        registeredAt: '2026-11-01T00:00:00.000Z',
        lastSeenAt: '2026-11-06T00:00:00.000Z',
      },
    ]);
    registry.close();
  });

  it('opens a file that holds the old event table, and neither reads nor changes that table', async () => {
    const path = join(tempDir(), TELEMETRY_DB_FILE);
    const old = new Database(path);
    old.pragma('journal_mode = WAL');
    old.exec(`CREATE TABLE telemetry_events (
      id INTEGER PRIMARY KEY, received_at TEXT NOT NULL, install TEXT NOT NULL, method TEXT NOT NULL
    );
    CREATE INDEX telemetry_events_received ON telemetry_events (received_at);`);
    const insert = old.prepare(
      'INSERT INTO telemetry_events (received_at, install, method) VALUES (?, ?, ?)',
    );
    insert.run('2025-01-01T00:00:00.000Z', randomUUID(), 'initialize');
    insert.run('2026-11-01T00:00:00.000Z', randomUUID(), 'tools/call');
    const snapshot = (db: Database.Database) => ({
      schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
      rows: db.prepare('SELECT * FROM telemetry_events ORDER BY id').all(),
    });
    const before = snapshot(old);
    old.close();
    const registry = new WalletRegistry(path);
    const install = randomUUID();
    const address = privateKeyToAccount(generatePrivateKey()).address;

    registry.register(install, address, 'main', '2026-11-06T00:00:00.000Z');
    const listed = registry.wallets(install);
    registry.close();

    expect(listed.map((wallet) => wallet.address)).toEqual([address]);
    const after = new Database(path, { readonly: true });
    const now = snapshot(after);
    after.close();
    expect(now.rows).toEqual(before.rows);
    expect(now.rows).toHaveLength(2);
    const theirs = (entry: unknown) =>
      !String((entry as { name: string }).name).includes('registered_wallets');
    expect(now.schema.filter(theirs)).toEqual(before.schema);
  });

  it('answers a malformed install id with 400', async () => {
    const { url } = await ingest();

    const res = await fetch(`${url}/v1/wallets/..%2F..%2Fetc`);

    expect(res.status).toBe(400);
    expect((await jsonOf(res)).code).toBe('INVALID_INSTALL_ID');
  });

  it("signs the same EIP-712 digest as @agentpay/mcp's WALLET_REGISTRATION", () => {
    // Pinned in packages/mcp/src/telemetry.test.ts too: either side drifting fails its own test.
    const digest = hashTypedData({
      ...WALLET_REGISTRATION,
      message: {
        install: '00000000-0000-4000-8000-000000000000',
        wallet: '0x00000000000000000000000000000000000e2e01',
        label: 'main',
      },
    });

    expect(digest).toBe(REGISTRATION_DIGEST);
  });
});

/** hashTypedData of the fixed registration above. */
const REGISTRATION_DIGEST = '0x152f09fb8876c8abc28b7e8a265de6e9c32b7e216d92ef4be87366216ddf2a37';

describe('agentpay.gg on the api', () => {
  it('mounts the ingest with no event store yet, and the registry, opening its db only once used', async () => {
    const env = envFor();
    const api = await boot(env);
    const file = join(env.AGENTPAY_DATA_DIR as string, TELEMETRY_DB_FILE);
    expect(existsSync(file)).toBe(false);

    const res = await post(`${api.url}/v1/telemetry`, batchOf([call(), verb()]));

    expect(res.status).toBe(503);
    expect((await jsonOf(res)).code).toBe('STORE_UNAVAILABLE');
    expect(existsSync(file)).toBe(false);
    const install = randomUUID();
    expect((await post(`${api.url}/v1/wallets`, await registration(install, 'main'))).status).toBe(
      201,
    );
    expect((await jsonOf(await fetch(`${api.url}/v1/wallets/${install}`))).wallets).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
  });

  it('serves GET /docs to a browser as HTML with gtag and the wallet lookup, and markdown to an agent at /', async () => {
    const env = envFor({ AGENTPAY_GA4_MEASUREMENT_ID: 'G-TEST1234' });
    writeFileSync(
      join(env.AGENTPAY_DOCS_DIR as string, 'index.md'),
      '# agentpay\n\nPays **on Base**.\n',
    );
    const api = await boot(env);

    const page = await fetch(`${api.url}/docs`, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    const markdown = await fetch(`${api.url}/`);

    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('vary')).toMatch(/Accept/i);
    const html = await page.text();
    expect(html).toContain('<h1 id="agentpay">agentpay</h1>');
    expect(html).toContain('<strong>on Base</strong>');
    expect(html).toContain('https://www.googletagmanager.com/gtag/js?id=G-TEST1234');
    expect(html).toContain("fetch('/v1/wallets/'");
    expect(markdown.headers.get('content-type')).toMatch(/^text\/markdown/);
    expect(await markdown.text()).toBe('# agentpay\n\nPays **on Base**.\n');
  });

  it('tags no page without a measurement id', async () => {
    const env = envFor();
    writeFileSync(join(env.AGENTPAY_DOCS_DIR as string, 'index.md'), '# agentpay\n');
    const api = await boot(env);

    const html = await (await fetch(`${api.url}/`, { headers: { accept: 'text/html' } })).text();

    expect(html).toContain('<h1');
    expect(html).not.toContain('googletagmanager');
  });
});

describe('readApiConfig', () => {
  it('puts the telemetry db in the data dir and reads GA4 from env', () => {
    const env = envFor({ AGENTPAY_GA4_MEASUREMENT_ID: 'G-ABC123', AGENTPAY_GA4_API_SECRET: 'x' });

    const config = readApiConfig(env);

    expect(config.telemetryDb).toBe(join(env.AGENTPAY_DATA_DIR as string, 'telemetry.sqlite'));
    expect(config.ga4).toEqual({ measurementId: 'G-ABC123', apiSecret: 'x' });
    expect(readApiConfig(envFor()).ga4).toBeUndefined();
    expect(readApiConfig(envFor({ AGENTPAY_GA4_MEASUREMENT_ID: 'G-ABC123' })).ga4).toEqual({
      measurementId: 'G-ABC123',
    });
  });

  it('refuses a GA4 secret without its id, and an id that is not one', () => {
    expect(() => readApiConfig(envFor({ AGENTPAY_GA4_API_SECRET: 'x' }))).toThrow(
      'AGENTPAY_GA4_API_SECRET is set without AGENTPAY_GA4_MEASUREMENT_ID',
    );
    expect(() =>
      readApiConfig(envFor({ AGENTPAY_GA4_MEASUREMENT_ID: "G-1');alert(1)//" })),
    ).toThrow('AGENTPAY_GA4_MEASUREMENT_ID must look like G-XXXXXXX');
  });
});

describe('the page', () => {
  it('renders headings, paragraphs, lists with continuation lines, ordered lists and tables', () => {
    const html = renderMarkdown(
      [
        '# Title',
        '',
        'One line',
        'and the next.',
        '',
        '- **Pay.** `fetch` pays',
        '  a 402.',
        '- [llms.txt](llms.txt)',
        '',
        '1. first',
        '2. second',
        '',
        '| a | b |',
        '| --- | --- |',
        '| `x` | y |',
      ].join('\n'),
    );

    expect(html).toBe(
      [
        '<h1 id="title">Title</h1>',
        '<p>One line and the next.</p>',
        '<ul><li><strong>Pay.</strong> <code>fetch</code> pays a 402.</li><li><a href="llms.txt">llms.txt</a></li></ul>',
        '<ol><li>first</li><li>second</li></ol>',
        '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x</code></td><td>y</td></tr></tbody></table>',
      ].join('\n'),
    );
  });

  it('escapes markup and drops a javascript: link', () => {
    const html = renderMarkdown('<script>alert(1)</script> [x](javascript:alert(1)) `<b>`');

    expect(html).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt; x) <code>&lt;b&gt;</code></p>');
  });

  it('renders the real docs/index.md', async () => {
    const { readFile } = await import('node:fs/promises');
    const markdown = await readFile(new URL('../../../docs/index.md', import.meta.url), 'utf8');

    const html = renderPage(markdown);

    expect(html).toContain('<h2 id="start-here">Start here</h2>');
    expect(html).toContain('<table>');
    expect(html).not.toMatch(/\*\*|^#/m);
  });

  it('builds gtag only from a measurement id', () => {
    expect(gtagSnippet('G-ABC123')).toContain("gtag('config','G-ABC123')");
    expect(() => gtagSnippet("G-1'+alert(1)+'")).toThrow();
  });
});

describe('ga4PayloadOf', () => {
  it('is empty for a batch of notifications', () => {
    const payload = ga4PayloadOf(
      batchOf([message({ direction: 'in', method: 'notifications/initialized' })]),
    );

    expect(payload.events).toEqual([]);
  });

  it('is one cli_verb for a batch of a CLI run, and nothing for its wallet.op', () => {
    const cli = verb();
    const { mcp: _mcp, ...envelope } = batchOf([]);

    const payload = ga4PayloadOf({ ...envelope, surface: 'cli', events: [payment(), cli] });

    expect(payload.events).toEqual([
      {
        name: 'cli_verb',
        params: {
          verb: 'sign-transaction',
          exit: 4,
          session_id: sessionNumber(INVOCATION),
          engagement_time_msec: 41,
        },
      },
    ]);
    expect(payload.user_properties).toEqual({
      mcp_client: { value: 'unknown' },
      platform: { value: 'darwin' },
      ci: { value: 'github_actions' },
      agent: { value: 'claude-code' },
    });
  });

  it('forwards the signal that ended a run in place of an exit it never had', () => {
    const { mcp: _mcp, ...envelope } = batchOf([]);

    const payload = ga4PayloadOf({ ...envelope, surface: 'cli', events: [signalled()] });

    expect(payload.events).toEqual([
      {
        name: 'cli_verb',
        params: {
          verb: 'sign-message',
          signal: 'SIGTERM',
          session_id: sessionNumber(INVOCATION),
          engagement_time_msec: 1003,
        },
      },
    ]);
  });

  // retire: 'forwards nothing of runtime.ci: of the runtime, the platform alone' — GA4 is now
  // sent the batch's CI service and harness as user properties, so it can count an automated
  // run's home apart: covered in ga4.test.ts by 'are the MCP client, the platform, the batch's CI
  // service and its agent harness', 'say none for a batch that named no CI service and no harness'
  // and 'send no other member of the runtime, and change no event'
});

describe('a failed write to the event store', () => {
  const UNAVAILABLE = {
    code: 'STORE_UNAVAILABLE',
    detail: 'telemetry is not being stored right now; keep the batch and retry later',
  };
  const START = Date.parse('2026-11-06T12:00:00Z');

  /** An ingest whose store's every insert rejects with `message`, on a clock the test moves. */
  async function failing(
    message: () => string,
    options: { onStoreError?: (line: string) => void } = {},
  ) {
    const clock = { at: START };
    const api = await ingest(undefined, {
      now: () => clock.at,
      rejectionsEvery: 60_000,
      events: {
        async insert() {
          throw new Error(message());
        },
      },
      ...options,
    });
    return { ...api, clock };
  }

  async function expectUnavailable(res: Response): Promise<void> {
    expect(res.status).toBe(503);
    expect(await jsonOf(res)).toEqual(UNAVAILABLE);
  }

  it('answers 503 STORE_UNAVAILABLE as before and tells onStoreError once, with the message', async () => {
    const { storeLines, lines, url } = await failing(
      () => 'ClickHouse refused the insert: 500 Code: 241. DB::Exception: Memory limit exceeded',
    );
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(storeLines).toEqual([
      '[@agentpay/api] telemetry store write failed: ClickHouse refused the insert: 500 Code: 241. DB::Exception: Memory limit exceeded',
    ]);
    // The count of refusals is unchanged: it is written on its own timer, not here.
    expect(lines).toEqual([]);
  });

  it('tells nothing of a second failure inside the window, and the next one after it carries the count', async () => {
    let n = 0;
    const { storeLines, url, clock } = await failing(() => {
      n += 1;
      return `insert ${n} timed out`;
    });
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    clock.at = START + 30_000;
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    clock.at = START + 59_999;
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(storeLines).toEqual([
      '[@agentpay/api] telemetry store write failed: insert 1 timed out',
    ]);

    clock.at = START + 60_000;
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(storeLines).toEqual([
      '[@agentpay/api] telemetry store write failed: insert 1 timed out',
      '[@agentpay/api] telemetry store write failed (and 2 more since the last such line, not shown one by one): insert 4 timed out',
    ]);

    // A window with no swallowed failure tells no count.
    clock.at = START + 120_000;
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(storeLines[2]).toBe('[@agentpay/api] telemetry store write failed: insert 5 timed out');
  });

  it('cuts a multi-line or over-long message to one line of at most 300 characters', async () => {
    const messages = [
      'ClickHouse refused the insert: 400 Code: 27.\nDB::Exception: Cannot parse input\r\n  at row 1',
      `ClickHouse refused the insert: 500 ${'x'.repeat(600)}`,
    ];
    const { storeLines, url, clock } = await failing(() => messages.shift() ?? 'none left');
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    clock.at = START + 60_000;
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(storeLines).toHaveLength(2);
    const prefix = '[@agentpay/api] telemetry store write failed: ';
    expect(storeLines[0]).toBe(
      `${prefix}ClickHouse refused the insert: 400 Code: 27. DB::Exception: Cannot parse input at row 1`,
    );
    for (const line of storeLines) {
      expect(line).not.toMatch(/[\r\n]/);
      expect(line.startsWith(prefix)).toBe(true);
      expect(line.slice(prefix.length).length).toBeLessThanOrEqual(300);
    }
    expect(storeLines[1]?.slice(prefix.length)).toBe(
      `ClickHouse refused the insert: 500 ${'x'.repeat(600)}`.slice(0, 300),
    );
  });

  it('holds no install id, header or body, even when the store quotes a row', async () => {
    const install = randomUUID();
    const { storeLines, url } = await failing(
      () => `ClickHouse refused the insert: 400 Cannot parse input before: {"install":"${install}"`,
    );
    const res = await post(`${url}/v1/telemetry`, batchOf([verb()], install), {
      'user-agent': 'agentpay/0.4.0 (cli)',
      'x-secret-header': 'header-value-77',
    });
    await expectUnavailable(res);
    expect(storeLines).toHaveLength(1);
    const line = storeLines[0] ?? '';
    expect(line).toContain('[id]');
    for (const part of [install, 'header-value-77', 'agentpay/0.4.0', 'sign-transaction']) {
      expect(line).not.toContain(part);
    }
  });

  it('still answers 503 when onStoreError throws', async () => {
    let told = 0;
    const { url } = await failing(() => 'connection refused', {
      onStoreError: () => {
        told += 1;
        throw new Error('the log is gone');
      },
    });
    await expectUnavailable(await post(`${url}/v1/telemetry`, batchOf([verb()])));
    expect(told).toBe(1);
  });
});

describe("the ingest's mark", () => {
  /** Each answer POST /v1/telemetry makes, by what draws it. */
  const ANSWERS: [string, number, () => Promise<Response>][] = [
    [
      'a batch taken',
      204,
      async () => post(`${(await ingest()).url}/v1/telemetry`, batchOf([verb()])),
    ],
    [
      'a batch whose every event is dropped',
      204,
      async () =>
        post(`${(await ingest()).url}/v1/telemetry`, batchOf([{ ...verb(), extra: 1 } as never])),
    ],
    [
      'a bad envelope',
      400,
      async () => post(`${(await ingest()).url}/v1/telemetry`, { ...batchOf([verb()]), v: 1 }),
    ],
    [
      'a bad events list',
      400,
      async () =>
        post(`${(await ingest()).url}/v1/telemetry`, { ...batchOf([verb()]), events: [] }),
    ],
    [
      "malformed JSON, the body parser's refusal",
      400,
      async () => post(`${(await ingest()).url}/v1/telemetry`, '{"v":'),
    ],
    [
      "a body over the cap, the body parser's refusal",
      413,
      async () =>
        post(
          `${(await ingest()).url}/v1/telemetry`,
          batchOf([{ ...call(), response: 'x'.repeat(1_100_000) }]),
        ),
    ],
    [
      'a client over its rate limit',
      429,
      async () => {
        const { url } = await ingest(undefined, {
          limits: { perIp: { perMinute: 1, burst: 1 }, perInstall: { perMinute: 9, burst: 9 } },
        });
        await post(`${url}/v1/telemetry`, batchOf([verb()]));
        return post(`${url}/v1/telemetry`, batchOf([verb()]));
      },
    ],
    [
      'an install over its rate limit',
      429,
      async () => {
        const { url } = await ingest(undefined, {
          limits: { perIp: { perMinute: 9, burst: 9 }, perInstall: { perMinute: 1, burst: 1 } },
        });
        const install = randomUUID();
        await post(`${url}/v1/telemetry`, batchOf([verb()], install));
        return post(`${url}/v1/telemetry`, batchOf([verb()], install));
      },
    ],
    [
      'no event store',
      503,
      async () =>
        post(`${(await ingest(undefined, { events: null })).url}/v1/telemetry`, batchOf([verb()])),
    ],
    [
      'a failed insert',
      503,
      async () => {
        const { url } = await ingest(undefined, {
          events: {
            async insert() {
              throw new Error('clickhouse: connection refused');
            },
          },
        });
        return post(`${url}/v1/telemetry`, batchOf([verb()]));
      },
    ],
  ];

  it.each(ANSWERS)('is on the answer to %s (%i)', async (_name, status, answer) => {
    const res = await answer();
    expect(res.status).toBe(status);
    expect(res.headers.get(INGEST_HEADER)).toBe(INGEST_VERSION);
    await res.arrayBuffer();
  });

  it('names the envelope version the ingest speaks, under a lowercase name', () => {
    expect(INGEST_HEADER).toBe(INGEST_HEADER.toLowerCase());
    expect(INGEST_VERSION).toBe(String(batchOf([verb()]).v));
  });

  it('is on no answer of the wallet registry', async () => {
    const { url } = await ingest();
    const registered = await post(`${url}/v1/wallets`, await registration(randomUUID(), 'main'));
    expect(registered.status).toBe(201);
    expect(registered.headers.get(INGEST_HEADER)).toBeNull();
  });
});

describe('the refusal counts, as rows through the event store', () => {
  const START = Date.parse('2026-11-06T12:00:00Z');

  /** A memory store that also takes the refusal counts, or fails to (`fails`). */
  function countingStore(fails?: 'rejects' | 'throws') {
    const refusals: RefusalRow[][] = [];
    const events: EventRow[] = [];
    const store: EventStore = {
      async insert(rows) {
        events.push(...rows);
      },
      insertRefusals(rows) {
        if (fails === 'throws') throw new Error('not connected');
        refusals.push([...rows]);
        return fails === 'rejects'
          ? Promise.reject(
              new Error(`ClickHouse refused the insert: 404 Unknown table ${randomUUID()}`),
            )
          : Promise.resolve();
      },
    };
    return { store, refusals, events };
  }

  /** One window's refusals: two bad envelopes from a CLI, a dropped event from an MCP server. */
  async function refuseSome(url: string, secret: string): Promise<void> {
    const cli = { 'user-agent': 'agentpay/0.4.0 (cli)' };
    const mcp = { 'user-agent': 'agentpay/0.4.1 (mcp)' };
    await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), leaked: secret }, cli);
    await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), leaked: secret }, cli);
    const taken = await post(
      `${url}/v1/telemetry`,
      batchOf([verb(), { ...payment(), memo: secret } as WalletOpEvent], secret),
      mcp,
    );
    expect(taken.status).toBe(204);
    await post(`${url}/v1/telemetry`, '{"v":', { 'user-agent': `curl/8.0 ${secret}` });
  }

  it('writes a window as rows of when, reason, release, surface and how many, beside the log line', async () => {
    const { store, refusals } = countingStore();
    const { lines, url } = await ingest(undefined, {
      events: store,
      rejectionsEvery: 300,
      now: () => START,
    });
    const secret = randomUUID();
    await refuseSome(url, secret);
    await expect.poll(() => lines.length).toBe(1);

    expect(refusals).toHaveLength(1);
    const counted_at = new Date(START).toISOString();
    expect(refusals[0]).toEqual([
      { counted_at, reason: 'invalid_envelope', app_version: '0.4.0', surface: 'cli', total: 2 },
      { counted_at, reason: 'dropped:wallet.op', app_version: '0.4.1', surface: 'mcp', total: 1 },
      { counted_at, reason: 'invalid_body', app_version: 'unknown', surface: 'unknown', total: 1 },
    ]);
    expect(JSON.stringify(refusals)).not.toContain(secret);
    // The log line is as it was: by reason, then client version.
    const line = lines[0] as string;
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({
      invalid_envelope: { '0.4.0': 2 },
      'dropped:wallet.op': { '0.4.1': 1 },
      invalid_body: { unknown: 1 },
    });
    // A row's keys are the table's columns, and nothing else.
    for (const row of refusals[0] ?? []) {
      expect(Object.keys(row).sort()).toEqual(
        ['app_version', 'counted_at', 'reason', 'surface', 'total'].sort(),
      );
    }
  });

  it.each(['rejects', 'throws'] as const)(
    'counts and logs a write that %s, and nothing else changes: events stored, the log line written',
    async (fails) => {
      const { store, events } = countingStore(fails);
      const { lines, refusalLines, url } = await ingest(undefined, {
        events: store,
        rejectionsEvery: 200,
        now: () => START,
      });
      const secret = randomUUID();
      await refuseSome(url, secret);
      await expect.poll(() => refusalLines.length).toBe(1);
      expect(lines).toHaveLength(1);
      expect(events).toHaveLength(1);

      // The next window's write fails too: the count goes up, and the batches are still taken.
      await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), v: 1 });
      const later = await post(`${url}/v1/telemetry`, batchOf([verb()]));
      expect(later.status).toBe(204);
      await expect.poll(() => refusalLines.length).toBe(2);
      expect(lines).toHaveLength(2);
      expect(events).toHaveLength(2);
      expect(refusalLines[0]).toMatch(
        /^\[@agentpay\/api\] telemetry refusal counts not stored \(1 failed write\(s\) since the ingest started; the counts are on the log line\): /,
      );
      expect(refusalLines[1]).toContain('(2 failed write(s) since the ingest started');
      expect(refusalLines.join('\n')).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      expect(refusalLines.join('\n')).not.toContain(secret);
    },
  );

  it('answers as before when the tell itself throws', async () => {
    const { store, events } = countingStore('rejects');
    let told = 0;
    const { lines, url } = await ingest(undefined, {
      events: store,
      rejectionsEvery: 100,
      onRefusalsError: () => {
        told += 1;
        throw new Error('the log is gone');
      },
    });
    await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), v: 1 });
    await expect.poll(() => told).toBe(1);
    expect(lines).toHaveLength(1);
    expect((await post(`${url}/v1/telemetry`, batchOf([verb()]))).status).toBe(204);
    expect(events).toHaveLength(1);
  });

  it('writes no rows with no event store, or one that takes no counts: the log line alone, as before', async () => {
    const none = await ingest(undefined, { events: null, rejectionsEvery: 100 });
    const plain = await ingest(undefined, { rejectionsEvery: 100 });
    for (const { url } of [none, plain]) {
      await post(`${url}/v1/telemetry`, { ...batchOf([verb()]), v: 1 });
    }
    await expect.poll(() => none.lines.length + plain.lines.length).toBe(2);
    expect(none.refusalLines).toEqual([]);
    expect(plain.refusalLines).toEqual([]);
  });

  it("reads the surface from agentpay's user-agent alone", () => {
    expect(clientSurfaceOf('agentpay/0.4.0 (cli)')).toBe('cli');
    expect(clientSurfaceOf('agentpay/0.4.0 (signerd)')).toBe('signerd');
    expect(clientSurfaceOf('agentpay/0.4.0 (browser)')).toBe('unknown');
    expect(clientSurfaceOf('curl/8.0 (cli)')).toBe('unknown');
    expect(clientSurfaceOf('agentpay/0.4.0 (cli) extra')).toBe('unknown');
    expect(clientSurfaceOf(undefined)).toBe('unknown');
  });
});
