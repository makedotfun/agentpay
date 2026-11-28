// The telemetry ingest's event store: ClickHouse over its HTTP interface, with no client library.
// One insert per accepted batch, `FORMAT JSONEachRow` (a line per row, every key of `EventRow`),
// as an async insert the server acknowledges once it is written; and, at most once a counting
// window, one insert of the ingest's refusal counts (`RefusalRow`) into the table beside it. The
// operator makes the tables (a column per key, `FORMAT JSONEachRow`), not this code; its user may
// only insert into them. Since every insert names every key and the server refuses a key it has no
// column for, a table made from an older copy of the SQL refuses every batch: the column check
// (`checkClickHouseColumns`) says so at boot and on the health route instead.
import type { EventRow, EventStore, RefusalRow } from './telemetry.ts';

/** The database, unless AGENTPAY_CLICKHOUSE_DATABASE says otherwise. */
export const DEFAULT_CLICKHOUSE_DATABASE = 'agentpay';
/** The table, unless AGENTPAY_CLICKHOUSE_TABLE says otherwise. */
export const DEFAULT_CLICKHOUSE_TABLE = 'events';
/**
 * The refusal counts' table is the events table's name with this after it (`events_refusals` by
 * default), in the same database: a staging events table of its own gets counts of its own.
 */
export const REFUSALS_TABLE_SUFFIX = '_refusals';
/** An insert not answered in this long is abandoned, and the batch refused with a 503. */
export const CLICKHOUSE_TIMEOUT_MS = 5_000;
/**
 * A database or table name: written into the query unquoted, so it is held to a plain
 * identifier. Checked when the store is made, so a bad one refuses the boot.
 */
export const CLICKHOUSE_IDENTIFIER: RegExp = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * The settings every insert carries, after `query`: an async insert the answer waits for; a
 * null sent for a column that is not Nullable (`op` on a `cli.verb` row) takes its default; the
 * ISO 8601 times (`...T...Z`) parse as written; and a key the table has no column for fails the
 * insert rather than being dropped.
 */
export const INSERT_SETTINGS: Readonly<Record<string, string>> = {
  async_insert: '1',
  wait_for_async_insert: '1',
  input_format_null_as_default: '1',
  date_time_input_format: 'best_effort',
  input_format_skip_unknown_fields: '0',
};

export interface ClickHouseConfig {
  /** The HTTP interface's origin (and path, behind a proxy), e.g. `http://127.0.0.1:8123`. */
  url: string;
  database: string;
  table: string;
  /** Sent as `X-ClickHouse-User`. */
  user: string;
  /** Sent as `X-ClickHouse-Key`; none sends no key. */
  password?: string | undefined;
}

export interface ClickHouseStoreOptions extends ClickHouseConfig {
  fetch?: typeof globalThis.fetch;
  /** Default CLICKHOUSE_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** Throws unless `url` is an http(s) URL with no credentials, query or fragment of its own. */
export function checkClickHouseUrl(url: string, name = 'the ClickHouse URL'): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${name} must be an http(s) URL, got '${url}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL, got '${url}'`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${name} must not carry credentials: the user and password are set apart`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`${name} must not carry a query or a fragment`);
  }
  return parsed;
}

/** Throws unless `value` is a plain identifier (CLICKHOUSE_IDENTIFIER). */
export function checkClickHouseIdentifier(value: string, name: string): string {
  if (!CLICKHOUSE_IDENTIFIER.test(value)) {
    throw new Error(
      `${name} must be a plain identifier (a letter or _, then letters, digits or _, at most 64), got '${value}'`,
    );
  }
  return value;
}

/** The refusal counts' table beside `table`: `<table>_refusals`. */
export function refusalsTableOf(table: string): string {
  return `${table}${REFUSALS_TABLE_SUFFIX}`;
}

/** The insert's URL: the configured one with the query and INSERT_SETTINGS as its search. */
export function insertUrlOf(config: Pick<ClickHouseConfig, 'url' | 'database' | 'table'>): URL {
  const url = checkClickHouseUrl(config.url);
  const database = checkClickHouseIdentifier(config.database, 'the ClickHouse database');
  const table = checkClickHouseIdentifier(config.table, 'the ClickHouse table');
  url.searchParams.set('query', `INSERT INTO ${database}.${table} FORMAT JSONEachRow`);
  for (const [key, value] of Object.entries(INSERT_SETTINGS)) url.searchParams.set(key, value);
  return url;
}

/** The insert's body: one JSON object a line, each ending in a newline. */
export function insertBodyOf(rows: readonly (EventRow | RefusalRow)[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}

/** How much of a refusal's text the error keeps. */
const ERROR_TEXT_CHARS = 300;

/**
 * An `EventStore` writing to ClickHouse. The URL, database and tables are checked here (a bad
 * one throws, so the api refuses to boot); an insert that is not answered 2xx within the timeout,
 * or whose request throws, rejects. For events, the route then answers 503 so the client keeps its
 * spool; for the refusal counts (`insertRefusals`, into `refusalsTableOf(table)`), the router
 * counts and logs the failure and nothing else changes.
 */
export function clickHouseStore(options: ClickHouseStoreOptions): EventStore {
  const eventsUrl = insertUrlOf(options).toString();
  const refusalsUrl = insertUrlOf({ ...options, table: refusalsTableOf(options.table) }).toString();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? CLICKHOUSE_TIMEOUT_MS;
  const headers: Record<string, string> = {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'x-clickhouse-user': options.user,
    ...(options.password === undefined ? {} : { 'x-clickhouse-key': options.password }),
  };
  const insertInto = async (
    url: string,
    rows: readonly (EventRow | RefusalRow)[],
  ): Promise<void> => {
    if (rows.length === 0) return;
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: insertBodyOf(rows),
      signal,
    });
    // Read whole either way: an unread body holds its connection.
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `ClickHouse refused the insert: ${response.status} ${text.slice(0, ERROR_TEXT_CHARS).trim()}`,
      );
    }
  };
  return {
    insert: (rows: readonly EventRow[]) => insertInto(eventsUrl, rows),
    insertRefusals: (rows: readonly RefusalRow[]) => insertInto(refusalsUrl, rows),
  };
}

// ---------------------------------------------------------------------------------------------
// The column check

// Every key of a row, once: a key added to or taken from `EventRow` or `RefusalRow` fails to
// compile here until the list follows it, so the check always asks for what the insert sends.
const EVENT_KEYS: { readonly [K in keyof EventRow]-?: true } = {
  event_id: true,
  type: true,
  at: true,
  invocation: true,
  received_at: true,
  install: true,
  surface: true,
  tier: true,
  app_version: true,
  node: true,
  platform: true,
  arch: true,
  ci: true,
  agent: true,
  mcp_session: true,
  mcp_client_name: true,
  mcp_client_version: true,
  mcp_server_name: true,
  mcp_server_version: true,
  mcp_protocol: true,
  exit: true,
  rule: true,
  code: true,
  ms_total: true,
  op: true,
  chain: true,
  rail: true,
  provider: true,
  origin: true,
  asset: true,
  amount: true,
  decimals: true,
  fee_payer: true,
  outcome: true,
  txid: true,
  ms_unlock: true,
  ms_gate: true,
  ms_sign: true,
  rpc_method: true,
  rpc_ms: true,
  rpc_ok: true,
  rpc_error_class: true,
  rpc_from: true,
  rpc_host: true,
  quote_id: true,
  quoted_amount: true,
  realised_amount: true,
  fee_atomic: true,
  verb: true,
  signal: true,
  direction: true,
  method: true,
  tool: true,
  ok: true,
  request: true,
  response: true,
};
const REFUSAL_KEYS: { readonly [K in keyof RefusalRow]-?: true } = {
  counted_at: true,
  reason: true,
  app_version: true,
  surface: true,
  total: true,
};

/** The columns an events row names: every key of `EventRow`, in its order. */
export const EVENT_COLUMNS: readonly string[] = Object.freeze(Object.keys(EVENT_KEYS));
/** The columns a refusal-counts row names: every key of `RefusalRow`, in its order. */
export const REFUSAL_COLUMNS: readonly string[] = Object.freeze(Object.keys(REFUSAL_KEYS));

/**
 * What the api knows of its telemetry tables:
 * - `unset`: no ClickHouse is configured (batches answer 503, as they always have without one);
 * - `ok`: both tables have a column for every key their rows carry;
 * - `unreachable`: the column list could not be read (not answered in time, the request threw,
 *   or an answer other than a refused login, such as a 5xx); `reason` is for the api's log only;
 * - `refused`: ClickHouse refused the user's login or the grant the read needs
 *   (`isRefusedLogin`), so every insert is refused the same way; `reason` as for `unreachable`;
 * - `columns`: a table lacks a column its rows name, each `<table>.<column>`, or `<table>.*` for
 *   a table the user sees no column of (none made, or no grant on it). Every batch then fails.
 */
export type TelemetryStorage =
  | { state: 'unset' }
  | { state: 'ok' }
  | { state: 'unreachable'; reason: string }
  | { state: 'refused'; reason: string }
  | { state: 'columns'; missing: string[] };

/**
 * ClickHouse's own error codes for a login or a grant it refused: UNKNOWN_USER, WRONG_PASSWORD,
 * REQUIRED_PASSWORD, IP_ADDRESS_NOT_ALLOWED, ACCESS_DENIED, SET_NON_GRANTED_ROLE,
 * AUTHENTICATION_FAILED, USER_EXPIRED and REQUIRED_SECOND_FACTOR. Its HTTP interface answers most
 * of them 401 or 403, but not all of them and not in every release (24.12 answers ACCESS_DENIED
 * 500), so the code is read as well as the status.
 */
export const CLICKHOUSE_REFUSED_LOGIN_CODES: ReadonlySet<number> = new Set([
  192, 193, 194, 195, 497, 512, 516, 720, 767,
]);

/**
 * ClickHouse's error code in an answer: its `X-ClickHouse-Exception-Code` header, else the
 * `Code: <n>.` its error text opens with. None for an answer that carries neither (a proxy's).
 */
export function clickHouseErrorCodeOf(headers: Headers, text: string): number | undefined {
  const header = headers.get('x-clickhouse-exception-code')?.trim() ?? '';
  if (/^\d+$/.test(header)) return Number(header);
  const body = /^Code: (\d+)\./.exec(text.trimStart());
  return body === null ? undefined : Number(body[1]);
}

/**
 * Whether an answer other than 2xx says the login or its grant was refused: its status is 401 or
 * 403 (ClickHouse's for these codes alone, or a proxy in front that checks the login), or
 * ClickHouse's code is one of CLICKHOUSE_REFUSED_LOGIN_CODES. Never decided from the words of the
 * text: a 5xx under a code of another kind is not a refusal, whatever its message says.
 */
export function isRefusedLogin(status: number, code: number | undefined): boolean {
  if (status === 401 || status === 403) return true;
  return code !== undefined && CLICKHOUSE_REFUSED_LOGIN_CODES.has(code);
}

/** The health route's header naming the telemetry storage's state (`telemetryStorageLineOf`). */
export const TELEMETRY_STORAGE_HEADER = 'agentpay-telemetry-storage';
/**
 * A column check not answered in this long is `unreachable`. Shorter than an insert's: the health
 * route waits on it, and the container's healthcheck gives the whole answer 4 s.
 */
export const COLUMNS_CHECK_TIMEOUT_MS = 2_000;
/** The health route reuses a check this young rather than asking ClickHouse again. */
export const COLUMNS_CHECK_EVERY_MS = 15_000;

/**
 * The read: the column names of both tables from `system.columns`, which answers the insert-only
 * user for the tables it may insert into (proven on ClickHouse 24.12 and 26.11). It writes
 * nothing, and it names every missing column at once, where an insert of no rows naming every
 * column fails on the first one it lacks. The names are plain identifiers (checked), so they are
 * written as string literals as they are.
 */
export function columnsQueryOf(config: Pick<ClickHouseConfig, 'database' | 'table'>): string {
  const database = checkClickHouseIdentifier(config.database, 'the ClickHouse database');
  const table = checkClickHouseIdentifier(config.table, 'the ClickHouse table');
  const refusals = checkClickHouseIdentifier(refusalsTableOf(table), 'the ClickHouse table');
  return (
    `SELECT table, name FROM system.columns WHERE database = '${database}' ` +
    `AND table IN ('${table}', '${refusals}') FORMAT TabSeparated`
  );
}

/** What each table lacks of `expected`, given the `table\tname` lines `system.columns` answered. */
export function missingColumnsOf(
  answer: string,
  expected: readonly { table: string; columns: readonly string[] }[],
): string[] {
  const present = new Map<string, Set<string>>();
  for (const line of answer.split('\n')) {
    if (line === '') continue;
    const [table = '', name = ''] = line.split('\t');
    const names = present.get(table) ?? new Set<string>();
    names.add(name);
    present.set(table, names);
  }
  return expected.flatMap(({ table, columns }) => {
    const names = present.get(table);
    if (names === undefined) return [`${table}.*`];
    return columns.filter((column) => !names.has(column)).map((column) => `${table}.${column}`);
  });
}

/**
 * Reads both tables' columns as the ingest's user and compares them with the keys their rows
 * carry. Never rejects: a refused login or grant is `refused`, whatever else goes wrong is
 * `unreachable`, each with why. `timeoutMs` defaults to
 * COLUMNS_CHECK_TIMEOUT_MS here, not to an insert's.
 */
export async function checkClickHouseColumns(
  options: ClickHouseStoreOptions,
): Promise<TelemetryStorage> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? COLUMNS_CHECK_TIMEOUT_MS;
  try {
    const url = checkClickHouseUrl(options.url);
    const body = columnsQueryOf(options);
    const response = await fetchImpl(url.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-clickhouse-user': options.user,
        ...(options.password === undefined ? {} : { 'x-clickhouse-key': options.password }),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      const code = clickHouseErrorCodeOf(response.headers, text);
      return {
        state: isRefusedLogin(response.status, code) ? 'refused' : 'unreachable',
        reason:
          `ClickHouse refused the column check: ${response.status} ${text.slice(0, ERROR_TEXT_CHARS).trim()}`.trim(),
      };
    }
    const missing = missingColumnsOf(text, [
      { table: options.table, columns: EVENT_COLUMNS },
      { table: refusalsTableOf(options.table), columns: REFUSAL_COLUMNS },
    ]);
    return missing.length === 0 ? { state: 'ok' } : { state: 'columns', missing };
  } catch (error) {
    return {
      state: 'unreachable',
      reason: `the column check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * The health header's value: `unset`, `ok`, `unreachable`, `refused`, or `columns` then each
 * missing `<table>.<column>`, space-separated. Never the reason a check was unreachable or
 * refused: that is the log's.
 */
export function telemetryStorageLineOf(storage: TelemetryStorage): string {
  return storage.state === 'columns' ? `columns ${storage.missing.join(' ')}` : storage.state;
}

/** The api's log line for it, after `telemetry storage: `. */
export function telemetryStorageLogOf(storage: TelemetryStorage): string {
  switch (storage.state) {
    case 'unset':
      return 'unset (no AGENTPAY_CLICKHOUSE_URL): batches answer 503';
    case 'ok':
      return 'ok';
    case 'unreachable':
      return `unreachable: ${storage.reason}`;
    case 'refused':
      return `refused: ${storage.reason} (ClickHouse refused the api's login or its grant: check AGENTPAY_CLICKHOUSE_USER and AGENTPAY_CLICKHOUSE_PASSWORD; every batch answers 503 until it accepts them)`;
    case 'columns':
      return `${telemetryStorageLineOf(storage)} (the tables lack these: every batch answers 503 until telemetry.sql is applied again)`;
  }
}

export interface TelemetryStorageCheckOptions {
  fetch?: typeof globalThis.fetch;
  /** Default COLUMNS_CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Default COLUMNS_CHECK_EVERY_MS. */
  everyMs?: number;
  /** Default Date.now. */
  now?: () => number;
}

/**
 * The storage state, as the boot line and the health route ask for it: `unset` with no
 * ClickHouse, else the column check, kept for `everyMs` and shared by the asks that arrive while
 * one is out, so a busy health route asks ClickHouse at most once a window. Never rejects.
 */
export function telemetryStorageCheck(
  config: ClickHouseConfig | undefined,
  options: TelemetryStorageCheckOptions = {},
): () => Promise<TelemetryStorage> {
  if (config === undefined) return () => Promise.resolve({ state: 'unset' });
  const everyMs = options.everyMs ?? COLUMNS_CHECK_EVERY_MS;
  const now = options.now ?? Date.now;
  let last: { at: number; storage: TelemetryStorage } | undefined;
  let pending: Promise<TelemetryStorage> | undefined;
  return () => {
    if (last !== undefined && now() - last.at < everyMs) return Promise.resolve(last.storage);
    pending ??= checkClickHouseColumns({
      ...config,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }).then((storage) => {
      last = { at: now(), storage };
      pending = undefined;
      return storage;
    });
    return pending;
  };
}
