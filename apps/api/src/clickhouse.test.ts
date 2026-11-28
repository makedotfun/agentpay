import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEALTH_PATH } from '@agentpay/serve';
import type {
  Batch,
  CliVerbEvent,
  McpMessageEvent,
  WalletOpEvent,
} from '@agentpay/telemetry/schema';
import express from 'express';
import { type Client, createClient, custom, getAddress, numberToHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLICKHOUSE_TIMEOUT_MS,
  COLUMNS_CHECK_EVERY_MS,
  COLUMNS_CHECK_TIMEOUT_MS,
  checkClickHouseColumns,
  clickHouseStore,
  columnsQueryOf,
  DEFAULT_CLICKHOUSE_DATABASE,
  DEFAULT_CLICKHOUSE_TABLE,
  EVENT_COLUMNS,
  insertBodyOf,
  REFUSAL_COLUMNS,
  refusalsTableOf,
  TELEMETRY_STORAGE_HEADER,
  type TelemetryStorage,
  telemetryStorageCheck,
  telemetryStorageLineOf,
  telemetryStorageLogOf,
} from './clickhouse.ts';
import { type Env, readApiConfig, readClickHouse } from './config.ts';
import { type RunningApi, startApi, telemetryStorageHeader } from './routes.ts';
import { type EventRow, type RefusalRow, rowsOf } from './telemetry.ts';

const AT = '2026-11-24T09:30:00.125Z';
const RECEIVED_AT = '2026-11-24T09:30:02.000Z';
const INVOCATION = randomUUID();

function eventId(): string {
  const id = randomUUID();
  return `${id.slice(0, 14)}7${id.slice(15)}`;
}

function payment(): WalletOpEvent {
  return {
    id: eventId(),
    type: 'wallet.op',
    at: AT,
    invocation: INVOCATION,
    op: 'pay',
    chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    rail: 'x402',
    provider: 'none',
    origin: 'https://paid.example',
    asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    amount: '1500',
    decimals: 6,
    fee_payer: 'facilitator',
    outcome: 'submitted',
    exit: 0,
    rule: 'payee_listed',
    ms: { total: 812.5, unlock: 40, gate: 3, sign: 5 },
    rpc: [
      { method: 'getLatestBlockhash', ms: 30, ok: true, from: 'env', host: 'helius' },
      {
        method: 'simulateTransaction',
        ms: 500,
        ok: false,
        error_class: 'timeout',
        from: 'public',
        host: 'solana-mainnet',
      },
    ],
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

function message(): McpMessageEvent {
  return {
    id: eventId(),
    type: 'mcp.message',
    at: AT,
    invocation: INVOCATION,
    direction: 'in',
    method: 'tools/call',
    tool: 'agentpay_fetch',
    ok: true,
    ms: 12,
    request: { name: 'agentpay_fetch', arguments: { url: '[url]' } },
  };
}

function batchOf(events: Batch['events']): Batch {
  return {
    v: 2,
    install: randomUUID(),
    surface: 'cli',
    tier: 'encrypted-file',
    app: { version: '0.4.0' },
    runtime: { node: 'v24.0.0', platform: 'linux', arch: 'x64' },
    events,
  };
}

/** One row of each event type, as the route hands them to the store. */
function rows(): EventRow[] {
  return rowsOf(batchOf([payment(), verb(), message()]), RECEIVED_AT);
}

interface Sent {
  url: URL;
  init: RequestInit;
}

/** A fetch that records each request and answers it with `answer`. */
function recording(answer: () => Response | Promise<Response> = () => new Response('')) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    sent.push({ url: new URL(String(input)), init: init ?? {} });
    return answer();
  };
  return { sent, fetch };
}

const CONFIG = {
  url: 'http://127.0.0.1:8123',
  database: 'agentpay',
  table: 'events',
  user: 'agentpay_ingest',
  password: 'not-a-real-password',
};

function headersOf(sent: Sent): Record<string, string> {
  return Object.fromEntries(new Headers(sent.init.headers).entries());
}

describe('clickHouseStore', () => {
  it('posts a batch as one JSONEachRow async insert into <database>.<table>', async () => {
    const { sent, fetch } = recording();
    const batch = rows();
    await clickHouseStore({ ...CONFIG, fetch }).insert(batch);

    expect(sent).toHaveLength(1);
    const [request] = sent as [Sent];
    expect(request.init.method).toBe('POST');
    expect(`${request.url.origin}${request.url.pathname}`).toBe('http://127.0.0.1:8123/');
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      query: 'INSERT INTO agentpay.events FORMAT JSONEachRow',
      async_insert: '1',
      wait_for_async_insert: '1',
      input_format_null_as_default: '1',
      date_time_input_format: 'best_effort',
      input_format_skip_unknown_fields: '0',
    });
    const headers = headersOf(request);
    expect(headers['x-clickhouse-user']).toBe('agentpay_ingest');
    expect(headers['x-clickhouse-key']).toBe('not-a-real-password');
    // The credentials ride the headers alone, never the URL.
    expect(request.url.toString()).not.toContain('not-a-real-password');
    expect(request.url.toString()).not.toContain('agentpay_ingest');
    expect(request.init.signal).toBeInstanceOf(AbortSignal);

    const body = String(request.init.body);
    expect(body).toBe(insertBodyOf(batch));
    expect(body.endsWith('\n')).toBe(true);
    const lines = body.slice(0, -1).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => JSON.parse(line))).toEqual(batch);
    for (const line of lines) {
      expect(Object.keys(JSON.parse(line))).toEqual(Object.keys(batch[0] as EventRow));
    }
  });

  it("sends a cli.verb row's op as null, every key present", async () => {
    const { sent, fetch } = recording();
    await clickHouseStore({ ...CONFIG, fetch }).insert(rowsOf(batchOf([verb()]), RECEIVED_AT));
    const line = String(sent[0]?.init.body).trimEnd();
    expect(line).not.toContain('\n');
    expect(line).toContain('"op":null');
    expect(line).toContain('"rpc_method":[]');
    expect(line).toContain('"type":"cli.verb"');
    expect(line).toContain(`"at":"${AT}"`);
    expect(line).toContain(`"received_at":"${RECEIVED_AT}"`);
  });

  it('sends a cli.verb a signal ended with its signal, and its exit and code as null', async () => {
    const { sent, fetch } = recording();
    const ended: CliVerbEvent = {
      id: eventId(),
      type: 'cli.verb',
      at: AT,
      invocation: INVOCATION,
      verb: 'sign-message',
      ms: 1003,
      signal: 'SIGINT',
    };
    await clickHouseStore({ ...CONFIG, fetch }).insert(rowsOf(batchOf([ended]), RECEIVED_AT));
    const row = JSON.parse(String(sent[0]?.init.body)) as EventRow;
    expect(row).toMatchObject({ verb: 'sign-message', signal: 'SIGINT', ms_total: 1003 });
    expect(row).toMatchObject({ exit: null, code: null, rule: null, op: null });
    expect(Object.keys(row)).toEqual(Object.keys(rows()[0] as EventRow));
    // A run that answered has no signal.
    expect(rows().map((one) => one.signal)).toEqual([null, null, null]);
  });

  it('keeps a call with no error class as null in rpc_error_class', async () => {
    const { sent, fetch } = recording();
    await clickHouseStore({ ...CONFIG, fetch }).insert(rowsOf(batchOf([payment()]), RECEIVED_AT));
    const row = JSON.parse(String(sent[0]?.init.body)) as EventRow;
    expect(row.rpc_error_class).toEqual([null, 'timeout']);
    expect(row.rpc_host).toEqual(['helius', 'solana-mainnet']);
    expect(row.ms_total).toBe(812.5);
  });

  it('sends no key without a password, and nothing for no rows', async () => {
    const { sent, fetch } = recording();
    const store = clickHouseStore({ ...CONFIG, password: undefined, fetch });
    await store.insert([]);
    expect(sent).toHaveLength(0);
    await store.insert(rows());
    expect(headersOf(sent[0] as Sent)).not.toHaveProperty('x-clickhouse-key');
    expect(headersOf(sent[0] as Sent)['x-clickhouse-user']).toBe('agentpay_ingest');
  });

  it('keeps a path the URL has, behind a proxy', async () => {
    const { sent, fetch } = recording();
    await clickHouseStore({ ...CONFIG, url: 'https://ch.internal/clickhouse/', fetch }).insert(
      rows(),
    );
    expect(sent[0]?.url.origin).toBe('https://ch.internal');
    expect(sent[0]?.url.pathname).toBe('/clickhouse/');
  });

  it.each([
    [500, 'Code: 27. DB::Exception: Cannot parse input'],
    [401, 'Code: 516. DB::Exception: agentpay_ingest: Authentication failed'],
    [404, 'Code: 60. DB::Exception: Unknown table'],
  ])('rejects an insert answered %i, with the status', async (status, text) => {
    const { fetch } = recording(() => new Response(text, { status }));
    await expect(clickHouseStore({ ...CONFIG, fetch }).insert(rows())).rejects.toThrow(
      `ClickHouse refused the insert: ${status}`,
    );
  });

  it('rejects when the request throws', async () => {
    const fetch: typeof globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(clickHouseStore({ ...CONFIG, fetch }).insert(rows())).rejects.toThrow(
      'fetch failed',
    );
  });

  it('aborts an insert not answered in time, and rejects', async () => {
    expect(CLICKHOUSE_TIMEOUT_MS).toBe(5_000);
    let aborted = false;
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(init.signal?.reason);
        });
      });
    const started = Date.now();
    await expect(
      clickHouseStore({ ...CONFIG, fetch, timeoutMs: 50 }).insert(rows()),
    ).rejects.toThrow();
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it.each([
    ['a table name that is not an identifier', { table: 'events; DROP TABLE x' }],
    ['a dotted table name', { table: 'agentpay.events' }],
    ['an empty database name', { database: '' }],
    ['a database name with a quote', { database: "agentpay'" }],
    ['a URL with credentials', { url: 'http://user:pw@127.0.0.1:8123' }],
    ['a URL with a query', { url: 'http://127.0.0.1:8123/?user=x' }],
    ['a URL that is not http', { url: 'tcp://127.0.0.1:9000' }],
    ['no URL at all', { url: 'not a url' }],
  ])('refuses %s when it is made', (_name, override) => {
    expect(() => clickHouseStore({ ...CONFIG, ...override })).toThrow();
  });

  it("sends the batch's runtime.ci on each row as its token, and null where it named no CI", async () => {
    const { sent, fetch } = recording();
    const batch = batchOf([verb(), payment()]);
    const said = { ...batch, runtime: { ...batch.runtime, ci: 'gitlab_ci' as const } };
    await clickHouseStore({ ...CONFIG, fetch }).insert(rowsOf(said, RECEIVED_AT));
    await clickHouseStore({ ...CONFIG, fetch }).insert(rows());
    const sentRows = sent.flatMap((one) =>
      String(one.init.body)
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as EventRow),
    );
    expect(sentRows.map((row) => row.ci)).toEqual(['gitlab_ci', 'gitlab_ci', null, null, null]);
    expect(String(sent[0]?.init.body)).toContain('"ci":"gitlab_ci"');
  });
});

describe("clickHouseStore's refusal counts", () => {
  const COUNTS: RefusalRow[] = [
    {
      counted_at: RECEIVED_AT,
      reason: 'invalid_envelope',
      app_version: '0.4.0',
      surface: 'cli',
      total: 2,
    },
    {
      counted_at: RECEIVED_AT,
      reason: 'dropped:wallet.op',
      app_version: 'unknown',
      surface: 'unknown',
      total: 1,
    },
  ];

  it('posts a window as one JSONEachRow async insert into <database>.<table>_refusals', async () => {
    const { sent, fetch } = recording();
    const store = clickHouseStore({ ...CONFIG, fetch });
    await store.insertRefusals?.(COUNTS);

    expect(refusalsTableOf(DEFAULT_CLICKHOUSE_TABLE)).toBe('events_refusals');
    expect(sent).toHaveLength(1);
    const [request] = sent as [Sent];
    expect(request.init.method).toBe('POST');
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      query: 'INSERT INTO agentpay.events_refusals FORMAT JSONEachRow',
      async_insert: '1',
      wait_for_async_insert: '1',
      input_format_null_as_default: '1',
      date_time_input_format: 'best_effort',
      input_format_skip_unknown_fields: '0',
    });
    expect(headersOf(request)['x-clickhouse-user']).toBe('agentpay_ingest');
    expect(request.url.toString()).not.toContain('not-a-real-password');
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
    const body = String(request.init.body);
    expect(body).toBe(insertBodyOf(COUNTS));
    expect(
      body
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual(COUNTS);
    // The events still go to their own table.
    await store.insert(rows());
    expect(sent[1]?.url.searchParams.get('query')).toBe(
      'INSERT INTO agentpay.events FORMAT JSONEachRow',
    );
  });

  it('follows the events table: a table of its own gets counts of its own', async () => {
    const { sent, fetch } = recording();
    await clickHouseStore({ ...CONFIG, table: 'staging_events', fetch }).insertRefusals?.(COUNTS);
    expect(sent[0]?.url.searchParams.get('query')).toBe(
      'INSERT INTO agentpay.staging_events_refusals FORMAT JSONEachRow',
    );
  });

  it('sends nothing for no rows, and rejects a write answered other than 2xx', async () => {
    const { sent, fetch } = recording();
    await clickHouseStore({ ...CONFIG, fetch }).insertRefusals?.([]);
    expect(sent).toHaveLength(0);
    const refusing = recording(
      () => new Response('Code: 60. DB::Exception: Unknown table', { status: 404 }),
    );
    await expect(
      clickHouseStore({ ...CONFIG, fetch: refusing.fetch }).insertRefusals?.(COUNTS),
    ).rejects.toThrow('ClickHouse refused the insert: 404');
  });

  it('refuses, when it is made, a table whose counts table would not be a plain identifier', () => {
    expect(() => clickHouseStore({ ...CONFIG, table: 'e'.repeat(60) })).toThrow(
      /the ClickHouse table must be a plain identifier/,
    );
  });
});

describe('readClickHouse', () => {
  const URL_ENV = { AGENTPAY_CLICKHOUSE_URL: 'http://127.0.0.1:8123' };

  it('is no store without a URL, whatever else is set', () => {
    expect(readClickHouse({})).toBeUndefined();
    expect(readClickHouse({ AGENTPAY_CLICKHOUSE_URL: '  ' })).toBeUndefined();
    expect(
      readClickHouse({
        AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
        AGENTPAY_CLICKHOUSE_PASSWORD: 'pw',
        AGENTPAY_CLICKHOUSE_TABLE: 'events',
      }),
    ).toBeUndefined();
  });

  it('reads the URL, user and password, the database and table by default', () => {
    expect(DEFAULT_CLICKHOUSE_DATABASE).toBe('agentpay');
    expect(DEFAULT_CLICKHOUSE_TABLE).toBe('events');
    expect(
      readClickHouse({
        ...URL_ENV,
        AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
        AGENTPAY_CLICKHOUSE_PASSWORD: 'pw',
      }),
    ).toEqual({
      url: 'http://127.0.0.1:8123',
      database: 'agentpay',
      table: 'events',
      user: 'agentpay_ingest',
      password: 'pw',
    });
    expect(
      readClickHouse({
        ...URL_ENV,
        AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
        AGENTPAY_CLICKHOUSE_DATABASE: 'analytics',
        AGENTPAY_CLICKHOUSE_TABLE: 'agentpay_events',
      }),
    ).toEqual({
      url: 'http://127.0.0.1:8123',
      database: 'analytics',
      table: 'agentpay_events',
      user: 'agentpay_ingest',
    });
  });

  it('refuses a URL with no user', () => {
    expect(() => readClickHouse(URL_ENV)).toThrow(
      'AGENTPAY_CLICKHOUSE_URL is set without AGENTPAY_CLICKHOUSE_USER',
    );
  });

  it('refuses a table or database name that is not a plain identifier, naming the variable', () => {
    const env = { ...URL_ENV, AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest' };
    expect(() =>
      readClickHouse({ ...env, AGENTPAY_CLICKHOUSE_TABLE: 'events FORMAT CSV' }),
    ).toThrow(
      "AGENTPAY_CLICKHOUSE_TABLE must be a plain identifier (a letter or _, then letters, digits or _, at most 64), got 'events FORMAT CSV'",
    );
    expect(() => readClickHouse({ ...env, AGENTPAY_CLICKHOUSE_TABLE: '1events' })).toThrow(
      'AGENTPAY_CLICKHOUSE_TABLE must be a plain identifier',
    );
    expect(() => readClickHouse({ ...env, AGENTPAY_CLICKHOUSE_DATABASE: 'a.b' })).toThrow(
      'AGENTPAY_CLICKHOUSE_DATABASE must be a plain identifier',
    );
  });

  it('refuses a URL that is not plain http(s)', () => {
    const user = { AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest' };
    expect(() => readClickHouse({ AGENTPAY_CLICKHOUSE_URL: 'clickhouse:8123', ...user })).toThrow(
      'AGENTPAY_CLICKHOUSE_URL must be an http(s) URL',
    );
    expect(() =>
      readClickHouse({ AGENTPAY_CLICKHOUSE_URL: 'http://u:p@127.0.0.1:8123', ...user }),
    ).toThrow('AGENTPAY_CLICKHOUSE_URL must not carry credentials');
    expect(() =>
      readClickHouse({ AGENTPAY_CLICKHOUSE_URL: 'http://127.0.0.1:8123/?database=x', ...user }),
    ).toThrow('AGENTPAY_CLICKHOUSE_URL must not carry a query or a fragment');
  });
});

// ---------------------------------------------------------------------------------------------
// The column check: each table against the keys its rows carry.

const REFUSAL: RefusalRow = {
  counted_at: RECEIVED_AT,
  reason: 'invalid_envelope',
  app_version: '0.4.0',
  surface: 'cli',
  total: 1,
};

/** What `system.columns` answers for these tables, in TabSeparated: `table\tname` a line. */
function columnsAnswer(tables: Record<string, readonly string[]>): string {
  return Object.entries(tables)
    .flatMap(([table, names]) => names.map((name) => `${table}\t${name}\n`))
    .join('');
}

const without = (columns: readonly string[], ...gone: string[]): string[] =>
  columns.filter((column) => !gone.includes(column));

/** Both tables as telemetry.sql makes them. */
const WHOLE = { events: EVENT_COLUMNS, events_refusals: REFUSAL_COLUMNS };

describe('the column lists', () => {
  it("are every key of each event type's row, and of a refusal-counts row, in their order", () => {
    for (const row of rows()) expect(EVENT_COLUMNS).toEqual(Object.keys(row));
    expect(EVENT_COLUMNS).toContain('signal');
    expect(EVENT_COLUMNS).toContain('ci');
    expect(EVENT_COLUMNS).toHaveLength(56);
    expect(REFUSAL_COLUMNS).toEqual(Object.keys(REFUSAL));
  });
});

describe('checkClickHouseColumns', () => {
  it('reads system.columns for both tables as the ingest user, in the body, and says ok', async () => {
    const { sent, fetch } = recording(() => new Response(columnsAnswer(WHOLE)));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({ state: 'ok' });

    expect(sent).toHaveLength(1);
    const [request] = sent as [Sent];
    expect(request.init.method).toBe('POST');
    expect(request.url.toString()).toBe('http://127.0.0.1:8123/');
    expect(String(request.init.body)).toBe(
      "SELECT table, name FROM system.columns WHERE database = 'agentpay' " +
        "AND table IN ('events', 'events_refusals') FORMAT TabSeparated",
    );
    expect(String(request.init.body)).toBe(columnsQueryOf(CONFIG));
    const headers = headersOf(request);
    expect(headers['x-clickhouse-user']).toBe('agentpay_ingest');
    expect(headers['x-clickhouse-key']).toBe('not-a-real-password');
    expect(request.url.toString()).not.toContain('not-a-real-password');
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
    // A read, never an insert: no row goes anywhere.
    expect(String(request.init.body)).not.toMatch(/INSERT/i);
  });

  it('names the column the events table lacks', async () => {
    const answer = columnsAnswer({ ...WHOLE, events: without(EVENT_COLUMNS, 'signal') });
    const { fetch } = recording(() => new Response(answer));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'columns',
      missing: ['events.signal'],
    });
  });

  it('names the column the refusal counts table lacks', async () => {
    const answer = columnsAnswer({ ...WHOLE, events_refusals: without(REFUSAL_COLUMNS, 'total') });
    const { fetch } = recording(() => new Response(answer));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'columns',
      missing: ['events_refusals.total'],
    });
  });

  it('names every missing column of both tables at once, the events first', async () => {
    const answer = columnsAnswer({
      events_refusals: without(REFUSAL_COLUMNS, 'surface'),
      events: without(EVENT_COLUMNS, 'signal', 'fee_atomic'),
    });
    const { fetch } = recording(() => new Response(answer));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'columns',
      missing: ['events.fee_atomic', 'events.signal', 'events_refusals.surface'],
    });
  });

  it('names a table the user sees no column of as <table>.*, and ignores a column of its own', async () => {
    const answer = columnsAnswer({ events: [...EVENT_COLUMNS, 'an_extra_column'] });
    const { fetch } = recording(() => new Response(answer));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'columns',
      missing: ['events_refusals.*'],
    });
    const none = recording(() => new Response(''));
    await expect(checkClickHouseColumns({ ...CONFIG, fetch: none.fetch })).resolves.toEqual({
      state: 'columns',
      missing: ['events.*', 'events_refusals.*'],
    });
  });

  it("checks a table of another name, and its counts' table beside it", async () => {
    const answer = columnsAnswer({
      staging_events: without(EVENT_COLUMNS, 'signal'),
      staging_events_refusals: REFUSAL_COLUMNS,
      // Another table's columns do not count for this one.
      events: EVENT_COLUMNS,
    });
    const { sent, fetch } = recording(() => new Response(answer));
    const config = { ...CONFIG, database: 'analytics', table: 'staging_events', fetch };
    await expect(checkClickHouseColumns(config)).resolves.toEqual({
      state: 'columns',
      missing: ['staging_events.signal'],
    });
    expect(String(sent[0]?.init.body)).toContain(
      "database = 'analytics' AND table IN ('staging_events', 'staging_events_refusals')",
    );
  });

  // What ClickHouse answers a login or a grant it refuses: 401 for no password, 403 for a wrong
  // one, a user it does not know and a grant the user lacks (24.12 answers that last one 500).
  it.each([
    [
      403,
      'Code: 516. DB::Exception: agentpay_ingest: Authentication failed: password is incorrect, or there is no user with such name. (AUTHENTICATION_FAILED)',
    ],
    [401, 'Code: 194. DB::Exception: agentpay_ingest: Password required. (REQUIRED_PASSWORD)'],
    [403, 'Code: 192. DB::Exception: There is no user `agentpay_ingest`. (UNKNOWN_USER)'],
    [403, 'Code: 193. DB::Exception: Wrong password for user `agentpay_ingest`. (WRONG_PASSWORD)'],
    [
      500,
      'Code: 497. DB::Exception: agentpay_ingest: Not enough privileges. To execute this query, it is necessary to have the grant SHOW COLUMNS ON system.columns. (ACCESS_DENIED)',
    ],
    [
      500,
      'Code: 195. DB::Exception: Connections from 10.0.0.9 are not allowed. (IP_ADDRESS_NOT_ALLOWED)',
    ],
    // A proxy in front that refuses the login, in words of its own.
    [401, '<html><body>401 Authorization Required</body></html>'],
    [403, ''],
  ])('is refused when the read is answered %i: %s', async (status, text) => {
    const { fetch } = recording(() => new Response(text, { status }));
    const storage = await checkClickHouseColumns({ ...CONFIG, fetch });
    expect(storage).toEqual({
      state: 'refused',
      reason: `ClickHouse refused the column check: ${status} ${text}`.trim(),
    });
  });

  it("is refused on ClickHouse's own code in its header, whatever the body says", async () => {
    const { fetch } = recording(
      () => new Response('', { status: 500, headers: { 'x-clickhouse-exception-code': '516' } }),
    );
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'refused',
      reason: 'ClickHouse refused the column check: 500',
    });
  });

  it.each([
    [500, 'Code: 241. DB::Exception: Memory limit exceeded'],
    [
      503,
      'Code: 202. DB::Exception: Too many simultaneous queries. (TOO_MANY_SIMULTANEOUS_QUERIES)',
    ],
    [502, '<html><body>502 Bad Gateway</body></html>'],
    // Free text alone never decides: the words of a refusal under another code are not one.
    [500, 'Code: 1001. DB::Exception: std::exception: Authentication failed (ACCESS_DENIED)'],
    [400, 'Code: 62. DB::Exception: Syntax error: failed at position 1. (SYNTAX_ERROR)'],
  ])('is unreachable when the read is answered %i, saying why', async (status, text) => {
    const { fetch } = recording(() => new Response(text, { status }));
    const storage = await checkClickHouseColumns({ ...CONFIG, fetch });
    expect(storage).toEqual({
      state: 'unreachable',
      reason: `ClickHouse refused the column check: ${status} ${text}`,
    });
  });

  it('is unreachable when the request throws, and never rejects', async () => {
    const fetch: typeof globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(checkClickHouseColumns({ ...CONFIG, fetch })).resolves.toEqual({
      state: 'unreachable',
      reason: 'the column check failed: fetch failed',
    });
  });

  it('is unreachable when not answered in time, well before the healthcheck gives up', async () => {
    expect(COLUMNS_CHECK_TIMEOUT_MS).toBe(2_000);
    expect(COLUMNS_CHECK_TIMEOUT_MS).toBeLessThan(CLICKHOUSE_TIMEOUT_MS);
    let aborted = false;
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(init.signal?.reason);
        });
      });
    const storage = await checkClickHouseColumns({ ...CONFIG, fetch, timeoutMs: 50 });
    expect(aborted).toBe(true);
    expect(storage.state).toBe('unreachable');
  });
});

describe("the storage state's words", () => {
  const STATES: [TelemetryStorage, string, string][] = [
    [{ state: 'unset' }, 'unset', 'unset (no AGENTPAY_CLICKHOUSE_URL): batches answer 503'],
    [{ state: 'ok' }, 'ok', 'ok'],
    [
      { state: 'unreachable', reason: 'the column check failed: fetch failed' },
      'unreachable',
      'unreachable: the column check failed: fetch failed',
    ],
    [
      { state: 'refused', reason: 'ClickHouse refused the column check: 403 Code: 516.' },
      'refused',
      "refused: ClickHouse refused the column check: 403 Code: 516. (ClickHouse refused the api's login or its grant: check AGENTPAY_CLICKHOUSE_USER and AGENTPAY_CLICKHOUSE_PASSWORD; every batch answers 503 until it accepts them)",
    ],
    [
      { state: 'columns', missing: ['events.signal', 'events_refusals.total'] },
      'columns events.signal events_refusals.total',
      'columns events.signal events_refusals.total (the tables lack these: every batch answers 503 until telemetry.sql is applied again)',
    ],
  ];

  it.each(STATES)('says %o as its header line and its log line', (storage, line, log) => {
    expect(telemetryStorageLineOf(storage)).toBe(line);
    expect(telemetryStorageLogOf(storage)).toBe(log);
  });

  it('never puts why a check was unreachable or refused in the header', () => {
    const storage: TelemetryStorage = {
      state: 'unreachable',
      reason: 'ClickHouse refused the column check: 500 Code: 241. Memory limit exceeded',
    };
    expect(telemetryStorageLineOf(storage)).toBe('unreachable');
    const refused: TelemetryStorage = {
      state: 'refused',
      reason: 'ClickHouse refused the column check: 403 agentpay_ingest: Authentication failed',
    };
    expect(telemetryStorageLineOf(refused)).toBe('refused');
  });
});

describe('telemetryStorageCheck', () => {
  it('is unset with no ClickHouse, and asks nothing', async () => {
    const { sent, fetch } = recording();
    await expect(telemetryStorageCheck(undefined, { fetch })()).resolves.toEqual({
      state: 'unset',
    });
    expect(sent).toHaveLength(0);
  });

  it('asks nothing until asked, then reuses an answer for a window, then asks again', async () => {
    let clock = 1_000_000;
    let answer = columnsAnswer({ ...WHOLE, events: without(EVENT_COLUMNS, 'signal') });
    const { sent, fetch } = recording(() => new Response(answer));
    const check = telemetryStorageCheck(CONFIG, { fetch, now: () => clock });
    expect(sent).toHaveLength(0);

    const drifted = { state: 'columns', missing: ['events.signal'] };
    await expect(check()).resolves.toEqual(drifted);
    clock += COLUMNS_CHECK_EVERY_MS - 1;
    await expect(check()).resolves.toEqual(drifted);
    expect(sent).toHaveLength(1);

    // The operator applies telemetry.sql: the next window says so.
    answer = columnsAnswer(WHOLE);
    clock += 1;
    await expect(check()).resolves.toEqual({ state: 'ok' });
    expect(sent).toHaveLength(2);
    expect(COLUMNS_CHECK_EVERY_MS).toBe(15_000);
  });

  it('shares one read among the asks that arrive while it is out', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { sent, fetch } = recording(async () => {
      await held;
      return new Response(columnsAnswer(WHOLE));
    });
    const check = telemetryStorageCheck(CONFIG, { fetch });
    const asks = [check(), check(), check()];
    release();
    expect(await Promise.all(asks)).toEqual([{ state: 'ok' }, { state: 'ok' }, { state: 'ok' }]);
    expect(sent).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// The health route's header, and the api itself against a ClickHouse stand-in on loopback.

const servers: Server[] = [];
const dirs: string[] = [];
let running: RunningApi | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-clickhouse-'));
  dirs.push(dir);
  return dir;
}

const HEALTH_KEYS = ['block', 'chainId', 'executor', 'receiver', 'schemes', 'version'];

/** Only what the health route reads; anything else fails like a dead RPC. */
function headChain(): Client {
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
          default:
            throw new Error(`fake chain: unexpected RPC ${method}`);
        }
      },
    }),
  });
}

/**
 * A ClickHouse HTTP interface on loopback holding `tables`: the column read gets their
 * `system.columns` lines; an insert gets what ClickHouse answers a row with a key the table has
 * no column for, when its table lacks one, else 200.
 */
async function clickHouseHolding(tables: Record<string, readonly string[]>) {
  const received: { query: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const query = new URL(req.url ?? '/', 'http://clickhouse').searchParams.get('query') ?? body;
      received.push({ query });
      res.setHeader('content-type', 'text/plain');
      const insert = /^INSERT INTO agentpay\.(\w+) /.exec(query);
      if (insert === null) {
        res.end(columnsAnswer(tables));
        return;
      }
      const table = insert[1] as string;
      const keys = Object.keys(JSON.parse(body.split('\n')[0] ?? '{}') as object);
      const unknown = keys.find((key) => !(tables[table] ?? []).includes(key));
      if (unknown === undefined) {
        res.end('');
        return;
      }
      res.statusCode = 400;
      res.end(
        `Code: 117. DB::Exception: Unknown field found while parsing JSONEachRow format: ${unknown}: (at row 1)`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

async function bootApi(extra: Env = {}): Promise<RunningApi> {
  const env: Env = {
    AGENTPAY_NETWORK: 'base-fork',
    AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:1',
    AGENTPAY_AUTH_KEY: generatePrivateKey(),
    AGENTPAY_TREASURY: getAddress('0x00000000000000000000000000000000000e2e01'),
    AGENTPAY_DATA_DIR: tempDir(),
    AGENTPAY_L1_FEE_WEI: '1000000000',
    AGENTPAY_DOCS_DIR: tempDir(),
    PORT: '0',
    ...extra,
  };
  running = await startApi(readApiConfig(env), {
    client: headChain(),
    onError: () => {},
    onChannelEvent: () => {},
  });
  return running;
}

async function healthOf(api: RunningApi): Promise<{ status: number; line: string | null }> {
  const res = await fetch(`${api.url}${HEALTH_PATH}`);
  expect(Object.keys((await res.json()) as object).sort()).toEqual(HEALTH_KEYS);
  return { status: res.status, line: res.headers.get(TELEMETRY_STORAGE_HEADER) };
}

describe('telemetryStorageHeader', () => {
  it('sets the header on the answer and leaves the answer to the route behind it', async () => {
    const app = express();
    let storage: TelemetryStorage = { state: 'columns', missing: ['events.signal'] };
    app.get(
      '/health',
      telemetryStorageHeader(async () => storage),
    );
    app.get('/health', (_req, res) => {
      res.status(503).end();
    });
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;

    const drifted = await fetch(url);
    expect(drifted.status).toBe(503);
    expect(drifted.headers.get(TELEMETRY_STORAGE_HEADER)).toBe('columns events.signal');
    storage = { state: 'unreachable', reason: 'fetch failed' };
    expect((await fetch(url)).headers.get(TELEMETRY_STORAGE_HEADER)).toBe('unreachable');
  });
});

describe("the api's health route", () => {
  it('names the column the events table lacks, keeps its six keys, and batches still answer 503', async () => {
    const clickHouse = await clickHouseHolding({
      ...WHOLE,
      events: without(EVENT_COLUMNS, 'signal'),
    });
    const api = await bootApi({
      AGENTPAY_CLICKHOUSE_URL: clickHouse.url,
      AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
    });
    expect(clickHouse.received).toHaveLength(0);

    await expect(healthOf(api)).resolves.toEqual({
      status: 200,
      line: 'columns events.signal',
    });
    // The boot line's ask and the next health answer reuse that read.
    await expect(api.telemetryStorage()).resolves.toEqual({
      state: 'columns',
      missing: ['events.signal'],
    });
    await expect(healthOf(api)).resolves.toEqual({ status: 200, line: 'columns events.signal' });
    expect(clickHouse.received.map((one) => one.query)).toEqual([columnsQueryOf(CONFIG)]);

    const res = await fetch(`${api.url}/v1/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batchOf([verb()])),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'STORE_UNAVAILABLE' });
  });

  it('names the column the refusal counts table lacks', async () => {
    const clickHouse = await clickHouseHolding({
      ...WHOLE,
      events_refusals: without(REFUSAL_COLUMNS, 'app_version'),
    });
    const api = await bootApi({
      AGENTPAY_CLICKHOUSE_URL: clickHouse.url,
      AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
    });
    await expect(healthOf(api)).resolves.toEqual({
      status: 200,
      line: 'columns events_refusals.app_version',
    });
  });

  it('says ok when both tables have every column, and a batch is stored', async () => {
    const clickHouse = await clickHouseHolding(WHOLE);
    const api = await bootApi({
      AGENTPAY_CLICKHOUSE_URL: clickHouse.url,
      AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
    });
    await expect(healthOf(api)).resolves.toEqual({ status: 200, line: 'ok' });
    const res = await fetch(`${api.url}/v1/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batchOf([verb()])),
    });
    expect(res.status).toBe(204);
  });

  it('says unreachable when ClickHouse does not answer, and still answers 200', async () => {
    const api = await bootApi({
      AGENTPAY_CLICKHOUSE_URL: 'http://127.0.0.1:1',
      AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
    });
    await expect(healthOf(api)).resolves.toEqual({ status: 200, line: 'unreachable' });
    const storage = await api.telemetryStorage();
    expect(storage.state).toBe('unreachable');
  });

  it("says refused when ClickHouse refuses the api's login, still answers 200, and batches answer 503", async () => {
    // What ClickHouse answers a user it does not know or a wrong password, to every request.
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(req.headers['x-clickhouse-user'] as string);
      req.resume();
      req.on('end', () => {
        res.statusCode = 403;
        res.setHeader('x-clickhouse-exception-code', '516');
        res.end(
          'Code: 516. DB::Exception: agentpay_ingest: Authentication failed: password is incorrect, or there is no user with such name. (AUTHENTICATION_FAILED)\n',
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const api = await bootApi({
      AGENTPAY_CLICKHOUSE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
      AGENTPAY_CLICKHOUSE_PASSWORD: 'not-the-password',
    });
    await expect(healthOf(api)).resolves.toEqual({ status: 200, line: 'refused' });
    const storage = await api.telemetryStorage();
    expect(storage.state).toBe('refused');
    expect(telemetryStorageLogOf(storage)).toContain('AGENTPAY_CLICKHOUSE_PASSWORD');
    expect(telemetryStorageLogOf(storage)).not.toContain('not-the-password');
    const res = await fetch(`${api.url}/v1/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batchOf([verb()])),
    });
    expect(res.status).toBe(503);
    // The column check, then the batch's insert, both as the ingest's user.
    expect(received.slice(0, 2)).toEqual(['agentpay_ingest', 'agentpay_ingest']);
  });

  it('says unset with no ClickHouse, and nothing else of the answer changes', async () => {
    const api = await bootApi();
    await expect(healthOf(api)).resolves.toEqual({ status: 200, line: 'unset' });
    await expect(api.telemetryStorage()).resolves.toEqual({ state: 'unset' });
  });
});
