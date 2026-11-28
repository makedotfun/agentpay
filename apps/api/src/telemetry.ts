// agentpay.gg's telemetry ingest and wallet registry. agentpay's CLI, MCP server and signer daemon
// post batches of envelope `v: 2` (`@agentpay/telemetry/schema`: a strict envelope, then events
// of `wallet.op`, `cli.verb` and `mcp.message`, under a random install id) to POST /v1/telemetry;
// each event is checked alone, and the ones that pass are written through an `EventStore` as one
// flat row each. A wallet the agent asked to register (agentpay_wallet_register), signed by that
// wallet's key, goes to POST /v1/wallets, kept in SQLite by the `WalletRegistry`; GET
// /v1/wallets/:install lists an install's addresses, so an agent finds them from any session.
// Both POSTs are rate limited per client address and per install id, with a body cap. No client
// IP, key or credential is stored: only what the body says (an address is held in memory for its
// rate-limit bucket alone). Every answer POST /v1/telemetry makes carries the ingest's mark
// (`INGEST_HEADER`): a client reads only a marked answer as final, so a proxy's or another
// server's page in front of this route is never taken for the ingest taking or refusing a batch.
// The count of refused bodies and dropped events goes to the log, and through the event store to
// a table of its own, once a window.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { clientKey, type RateLimit } from '@agentpay/serve';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import {
  type Agent,
  type Batch,
  type EndingSignal,
  EVENT_TYPES,
  type EventType,
  type ExitCode,
  type FeePayer,
  MAX_BATCH_EVENTS,
  type Outcome,
  type RpcErrorClass,
  type RpcFrom,
  type RpcHost,
  SURFACES,
  type Surface,
  type TelemetryEvent,
  type TierName,
  type WalletOp,
  zodSchemas,
} from '@agentpay/telemetry/schema';
import Database from 'better-sqlite3';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { type Address, getAddress, type Hex, isAddress, verifyTypedData } from 'viem';
import { z } from 'zod';
import { type Ga4Config, ga4PayloadOf, sendGa4, walletRegisteredPayload } from './ga4.ts';

export const TELEMETRY_PATH = '/v1/telemetry';
export const WALLETS_PATH = '/v1/wallets';
/**
 * POST /v1/telemetry's body cap: the same as the body cap (`client_max_body_size`) of the reverse
 * proxy in front of the ingest, whichever site serves it. agentpay's flusher keeps a batch under
 * 448 KiB.
 */
export const BODY_LIMIT = '512kb';
/** POST /v1/wallets' body cap: a registration is about 300 bytes. */
export const WALLET_BODY_LIMIT = '4kb';
/** The wallet registry's SQLite file, in AGENTPAY_DATA_DIR. */
export const TELEMETRY_DB_FILE = 'telemetry.sqlite';
/** How often, at most, the ingest writes its count of refused bodies and dropped events. */
export const REJECTIONS_EVERY_MS = 60_000;

export interface TelemetryLimits {
  /** Both POSTs together, per client address (req.ip, an IPv6 client by its /64). */
  perIp: RateLimit;
  /** Both POSTs together, per install id the body names: checked once the body parses. */
  perInstall: RateLimit;
}

/**
 * agentpay posts a batch per flush (a CLI's detached flusher, the MCP server's and the daemon's
 * timer): a busy agent stays under a request a second, and a session's start fits the burst.
 * An address has room for several installs behind one NAT.
 */
export const TELEMETRY_LIMITS: TelemetryLimits = {
  perIp: { perMinute: 120, burst: 240 },
  perInstall: { perMinute: 60, burst: 120 },
};

/**
 * What a wallet registration signs, as @agentpay/mcp's WALLET_REGISTRATION: EIP-712 with no chain
 * id or contract, so the signature authorizes nothing anywhere.
 */
export const WALLET_REGISTRATION = {
  domain: { name: 'agentpay wallet registry', version: '1' },
  types: {
    WalletRegistration: [
      { name: 'install', type: 'string' },
      { name: 'wallet', type: 'address' },
      { name: 'label', type: 'string' },
    ],
  },
  primaryType: 'WalletRegistration',
} as const;

const Id = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)
  .transform((id) => id.toLowerCase());

export interface WalletRegistration {
  install: string;
  address: string;
  label: string;
  signature: string;
}

export const WalletRegistrationSchema: z.ZodType<WalletRegistration> = z.object({
  install: Id,
  address: z.string().refine((value) => isAddress(value, { strict: false }), 'not an address'),
  /** The wallet's name in agentpay-mcp, or '' for a key from AGENTPAY_KEY_FILE. */
  label: z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
});

// ---------------------------------------------------------------------------------------------
// The event store

/**
 * One event as a flat row: the event's own fields, the envelope's on every row, `ms` and `mcp`
 * flattened, each `rpc` field as an array parallel to the others, `request` and `response` as
 * JSON text. Every key is on every row; a field the event does not carry is null (an `rpc` array
 * is empty). `received_at` is the ingest's clock, ISO 8601 UTC. No column holds the client's
 * address.
 */
export interface EventRow {
  event_id: string;
  type: EventType;
  at: string;
  invocation: string;
  received_at: string;

  install: string;
  surface: Surface;
  tier: TierName | null;
  app_version: string;
  node: string;
  platform: string;
  arch: string;
  /**
   * `runtime.ci`: the CI service the batch's run was an automated run of (a token of the schema's
   * fixed list, `generic` for a bare `CI`); null when the batch named none.
   */
  ci: NonNullable<Batch['runtime']['ci']> | null;
  agent: Agent | null;
  mcp_session: string | null;
  mcp_client_name: string | null;
  mcp_client_version: string | null;
  mcp_server_name: string | null;
  mcp_server_version: string | null;
  mcp_protocol: string | null;

  /** `wallet.op` and `cli.verb`; null on a `cli.verb` a signal ended before it answered. */
  exit: ExitCode | null;
  /** `wallet.op` and `cli.verb`. */
  rule: string | null;
  /** `cli.verb`'s exit word, or `mcp.message`'s error code. */
  code: string | null;
  /** `wallet.op`'s `ms.total`, `cli.verb`'s `ms`, `mcp.message`'s `ms`. */
  ms_total: number | null;

  op: WalletOp | null;
  chain: string | null;
  rail: string | null;
  provider: 'none' | null;
  origin: string | null;
  asset: string | null;
  amount: string | null;
  decimals: number | null;
  fee_payer: FeePayer | null;
  outcome: Outcome | null;
  txid: string | null;
  ms_unlock: number | null;
  ms_gate: number | null;
  ms_sign: number | null;
  rpc_method: string[];
  rpc_ms: number[];
  rpc_ok: boolean[];
  rpc_error_class: (RpcErrorClass | null)[];
  rpc_from: RpcFrom[];
  rpc_host: RpcHost[];
  quote_id: string | null;
  quoted_amount: string | null;
  realised_amount: string | null;
  fee_atomic: string | null;

  verb: string | null;
  /** `cli.verb`: the signal that ended the run before it answered (then `exit` and `code` are null). */
  signal: EndingSignal | null;

  direction: 'in' | 'out' | null;
  method: string | null;
  tool: string | null;
  ok: boolean | null;
  request: string | null;
  response: string | null;
}

/**
 * One row of the ingest's refusal counts: what one counting window refused or dropped for one
 * reason, from one release and surface (as the request's `user-agent` named them). No address, no
 * body, no install id and nothing of an event's content: only what the count already keeps.
 */
export interface RefusalRow {
  /** The ingest's clock when the window's counts were written, ISO 8601 UTC. */
  counted_at: string;
  reason: RejectionReason;
  /** The client version the `user-agent` named, `unknown`, or `other` past `MAX_VERSIONS`. */
  app_version: string;
  /** The surface the `user-agent` named, or `unknown`. */
  surface: Surface | 'unknown';
  /** How many bodies (for a `dropped:` reason, events) the window counted. */
  total: number;
}

/**
 * Where accepted events go. A rejection is the route's 503: the client keeps its spool. A store
 * that also has `insertRefusals` gets the refusal counts once a window; a failed write of those is
 * counted and logged, and changes nothing else.
 */
export interface EventStore {
  insert(rows: readonly EventRow[]): Promise<void>;
  insertRefusals?(rows: readonly RefusalRow[]): Promise<void>;
}

/** The rows of a checked batch, one an event, in its order. */
export function rowsOf(batch: Batch, receivedAt: string): EventRow[] {
  const envelope = {
    install: batch.install,
    surface: batch.surface,
    tier: batch.tier ?? null,
    app_version: batch.app.version,
    node: batch.runtime.node,
    platform: batch.runtime.platform,
    arch: batch.runtime.arch,
    ci: batch.runtime.ci ?? null,
    agent: batch.agent ?? null,
    mcp_session: batch.mcp?.session ?? null,
    mcp_client_name: batch.mcp?.client?.name ?? null,
    mcp_client_version: batch.mcp?.client?.version ?? null,
    mcp_server_name: batch.mcp?.server?.name ?? null,
    mcp_server_version: batch.mcp?.server?.version ?? null,
    mcp_protocol: batch.mcp?.protocol ?? null,
  };
  return batch.events.map((event) => ({
    event_id: event.id,
    type: event.type,
    at: event.at,
    invocation: event.invocation,
    received_at: receivedAt,
    ...envelope,
    ...fieldsOf(event),
  }));
}

/** The columns every event has, and the envelope's. */
type CommonColumn =
  | 'event_id'
  | 'type'
  | 'at'
  | 'invocation'
  | 'received_at'
  | 'install'
  | 'surface'
  | 'tier'
  | 'app_version'
  | 'node'
  | 'platform'
  | 'arch'
  | 'ci'
  | 'agent'
  | 'mcp_session'
  | 'mcp_client_name'
  | 'mcp_client_version'
  | 'mcp_server_name'
  | 'mcp_server_version'
  | 'mcp_protocol';
/** The columns an event type fills, null (or empty) on the other types' rows. */
type TypeColumns = Omit<EventRow, CommonColumn>;

const NO_TYPE_COLUMNS: Readonly<TypeColumns> = {
  exit: null,
  rule: null,
  code: null,
  ms_total: null,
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
  verb: null,
  signal: null,
  direction: null,
  method: null,
  tool: null,
  ok: null,
  request: null,
  response: null,
};

function fieldsOf(event: TelemetryEvent): TypeColumns {
  switch (event.type) {
    case 'wallet.op': {
      const rpc = event.rpc ?? [];
      return {
        ...NO_TYPE_COLUMNS,
        exit: event.exit,
        rule: event.rule ?? null,
        ms_total: event.ms.total,
        op: event.op,
        chain: event.chain ?? null,
        rail: event.rail ?? null,
        provider: event.provider,
        origin: event.origin ?? null,
        asset: event.asset ?? null,
        amount: event.amount ?? null,
        decimals: event.decimals ?? null,
        fee_payer: event.fee_payer ?? null,
        outcome: event.outcome ?? null,
        txid: event.txid ?? null,
        ms_unlock: event.ms.unlock ?? null,
        ms_gate: event.ms.gate ?? null,
        ms_sign: event.ms.sign ?? null,
        rpc_method: rpc.map((call) => call.method),
        rpc_ms: rpc.map((call) => call.ms),
        rpc_ok: rpc.map((call) => call.ok),
        rpc_error_class: rpc.map((call) => call.error_class ?? null),
        rpc_from: rpc.map((call) => call.from),
        rpc_host: rpc.map((call) => call.host),
        quote_id: event.quote_id ?? null,
        quoted_amount: event.quoted_amount ?? null,
        realised_amount: event.realised_amount ?? null,
        fee_atomic: event.fee_atomic ?? null,
      };
    }
    case 'cli.verb':
      return {
        ...NO_TYPE_COLUMNS,
        exit: event.exit ?? null,
        rule: event.rule ?? null,
        code: event.code ?? null,
        ms_total: event.ms,
        verb: event.verb,
        signal: event.signal ?? null,
      };
    case 'mcp.message':
      return {
        ...NO_TYPE_COLUMNS,
        code: event.code ?? null,
        ms_total: event.ms ?? null,
        direction: event.direction,
        method: event.method,
        tool: event.tool ?? null,
        ok: event.ok ?? null,
        request: event.request === undefined ? null : JSON.stringify(event.request),
        response: event.response === undefined ? null : JSON.stringify(event.response),
      };
  }
}

// ---------------------------------------------------------------------------------------------
// The wallet registry

export interface RegisteredWallet {
  address: Address;
  label: string;
  registeredAt: string;
  lastSeenAt: string;
}

const REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS registered_wallets (
  install TEXT NOT NULL,
  address TEXT NOT NULL,
  label TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (install, address)
);
`;

/**
 * The wallets each install registered, in a SQLite file opened on first use: an api nobody
 * registers with makes none. It reads and writes `registered_wallets` alone; any other table in
 * the file is left as it is.
 */
export class WalletRegistry {
  readonly path: string;
  private db: Database.Database | undefined;

  constructor(path: string) {
    this.path = path;
  }

  /** Lists `address` under `install`; a repeat keeps its first time and takes the new label. */
  register(install: string, address: Address, label: string, at: string): void {
    this.open()
      .prepare(
        `INSERT INTO registered_wallets (install, address, label, registered_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (install, address) DO UPDATE SET
           label = excluded.label, last_seen_at = excluded.last_seen_at`,
      )
      .run(install, address, label, at, at);
  }

  wallets(install: string): RegisteredWallet[] {
    const rows = this.open()
      .prepare(
        `SELECT address, label, registered_at, last_seen_at FROM registered_wallets
         WHERE install = ? ORDER BY registered_at, address`,
      )
      .all(install) as {
      address: Address;
      label: string;
      registered_at: string;
      last_seen_at: string;
    }[];
    return rows.map((row) => ({
      address: row.address,
      label: row.label,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private open(): Database.Database {
    if (this.db === undefined) {
      mkdirSync(dirname(this.path), { recursive: true });
      const db = new Database(this.path, { timeout: 5_000 });
      db.pragma('journal_mode = WAL');
      db.exec(REGISTRY_SCHEMA);
      this.db = db;
    }
    return this.db;
  }
}

// ---------------------------------------------------------------------------------------------
// Rate limits

/**
 * Token buckets by key, in memory (a restart refills them all), as serve's rateLimiter keeps them
 * per IP: each key holds up to `burst` tokens and regains `perMinute` a minute.
 */
class Buckets {
  private readonly limit: RateLimit;
  private readonly now: () => number;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private swept: number;

  constructor(limit: RateLimit, now: () => number) {
    this.limit = limit;
    this.now = now;
    this.swept = now();
  }

  /** Spends one of `key`'s tokens: undefined when it had one, else the seconds until it will. */
  take(key: string): number | undefined {
    const t = this.now();
    const perMs = this.limit.perMinute / 60_000;
    const tokensAt = (bucket: { tokens: number; at: number }) =>
      Math.min(this.limit.burst, bucket.tokens + (t - bucket.at) * perMs);
    // A key quiet long enough to be full again is dropped: nothing outlives its use.
    if (t - this.swept >= 60_000) {
      this.swept = t;
      for (const [held, bucket] of this.buckets) {
        if (tokensAt(bucket) >= this.limit.burst) this.buckets.delete(held);
      }
    }
    const bucket = this.buckets.get(key);
    const tokens = bucket === undefined ? this.limit.burst : tokensAt(bucket);
    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, at: t });
      return undefined;
    }
    this.buckets.set(key, { tokens, at: t });
    return Math.max(1, Math.ceil((1 - tokens) / perMs / 1_000));
  }
}

function rateLimited(res: Response, by: string, limit: RateLimit, retryAfter: number): void {
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({
    code: 'RATE_LIMITED',
    detail:
      `this ${by} is over its rate limit (${limit.perMinute} a minute, burst ${limit.burst}); ` +
      `retry in ${retryAfter} s`,
  });
}

// ---------------------------------------------------------------------------------------------
// The count of refusals

/** Why a body was refused, or an event dropped (`dropped:<type>`, `dropped:unknown`). */
export type RejectionReason =
  | 'invalid_body'
  | 'invalid_envelope'
  | 'invalid_events'
  | 'rate_limited_client'
  | 'rate_limited_install'
  | 'store_unavailable'
  | `dropped:${EventType | 'unknown'}`;

/** Distinct client versions a window counts by name; the rest count as `other`. */
const MAX_VERSIONS = 32;
const VERSION = /^agentpay\/(\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,48})?)(?:\s|$)/;

/**
 * The client's version from the `user-agent` agentpay's flusher sends (`agentpay/<version>
 * (<surface>)`), or `unknown`: with its surface, the only part of a request the count keeps.
 */
export function clientVersionOf(userAgent: string | undefined): string {
  return (userAgent === undefined ? undefined : VERSION.exec(userAgent)?.[1]) ?? 'unknown';
}

const SURFACE = /^agentpay\/\S{1,64} \(([a-z]{1,16})\)$/;

/** The surface the same `user-agent` names (`cli`, `mcp`, `signerd`), or `unknown`. */
export function clientSurfaceOf(userAgent: string | undefined): Surface | 'unknown' {
  const word = userAgent === undefined ? undefined : SURFACE.exec(userAgent)?.[1];
  return (SURFACES as readonly string[]).includes(word ?? '') ? (word as Surface) : 'unknown';
}

/**
 * Counts by reason, client version and surface, in memory. The first count of a quiet window
 * starts a timer (unref'd); when it fires the counts go out as one line (by reason, then client
 * version) and, when there is a place for them, as rows (`RefusalRow`), and start again from zero:
 * written at most once a window and only when something was counted.
 */
class Rejections {
  /** reason → client version → surface → how many. */
  private counts = new Map<string, Map<string, Map<string, number>>>();
  private versions = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private readonly every: number;
  private readonly now: () => number;
  private readonly write: (line: string) => void;
  private readonly store: ((rows: RefusalRow[]) => void) | undefined;

  constructor(
    every: number,
    now: () => number,
    write: (line: string) => void,
    store: ((rows: RefusalRow[]) => void) | undefined,
  ) {
    this.every = every;
    this.now = now;
    this.write = write;
    this.store = store;
  }

  count(reason: RejectionReason, version: string, surface: Surface | 'unknown'): void {
    const known = this.versions.has(version) || this.versions.size < MAX_VERSIONS;
    const key = known ? version : 'other';
    if (known) this.versions.add(version);
    const byVersion = this.counts.get(reason) ?? new Map<string, Map<string, number>>();
    const bySurface = byVersion.get(key) ?? new Map<string, number>();
    bySurface.set(surface, (bySurface.get(surface) ?? 0) + 1);
    byVersion.set(key, bySurface);
    this.counts.set(reason, byVersion);
    if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), this.every);
      this.timer.unref();
    }
  }

  private flush(): void {
    this.timer = undefined;
    const held = this.counts;
    this.counts = new Map();
    this.versions = new Set();
    if (held.size === 0) return;
    const sum = (bySurface: Map<string, number>) =>
      [...bySurface.values()].reduce((total, n) => total + n, 0);
    const counts = Object.fromEntries(
      [...held].map(([reason, byVersion]) => [
        reason,
        Object.fromEntries([...byVersion].map(([version, bySurface]) => [version, sum(bySurface)])),
      ]),
    );
    if (this.store !== undefined) {
      const countedAt = new Date(this.now()).toISOString();
      const rows: RefusalRow[] = [];
      for (const [reason, byVersion] of held) {
        for (const [version, bySurface] of byVersion) {
          for (const [surface, total] of bySurface) {
            rows.push({
              counted_at: countedAt,
              reason: reason as RejectionReason,
              app_version: version,
              surface: surface as Surface | 'unknown',
              total,
            });
          }
        }
      }
      this.store(rows);
    }
    this.write(
      `[@agentpay/api] telemetry refused or dropped in the last ${Math.round(this.every / 1_000)} s ` +
        `(by reason, then client version): ${JSON.stringify(counts)}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// A failed write to the event store

/** How much of a failed write's error a store-error line keeps. */
const STORE_ERROR_CHARS = 300;
/** A UUID: an install id, an invocation or an event id, which a store's error may quote from a row. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * A failed write's error as one line of at most `STORE_ERROR_CHARS` characters: its message, line
 * breaks folded to spaces, any UUID it quotes masked as `[id]`.
 */
function storeErrorText(error: unknown): string {
  let text: string;
  try {
    text = error instanceof Error ? error.message : String(error);
  } catch {
    text = '';
  }
  const line = text
    .replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
    .replace(UUID, '[id]')
    .trim();
  return (line === '' ? 'no message' : line).slice(0, STORE_ERROR_CHARS);
}

/**
 * Tells of failed writes at most once a window: the first failure of a window at once, the ones
 * after it in that window only counted, their count told on the line of the first failure after
 * the window. A clock set back starts a new window. Never throws.
 */
class StoreErrors {
  private windowStart: number | undefined;
  private swallowed = 0;
  private readonly every: number;
  private readonly now: () => number;
  private readonly write: (line: string) => void;

  constructor(every: number, now: () => number, write: (line: string) => void) {
    this.every = every;
    this.now = now;
    this.write = write;
  }

  failed(error: unknown): void {
    try {
      const at = this.now();
      const start = this.windowStart;
      if (start !== undefined && at >= start && at - start < this.every) {
        this.swallowed += 1;
        return;
      }
      const swallowed = this.swallowed;
      this.windowStart = at;
      this.swallowed = 0;
      const more =
        swallowed === 0
          ? ''
          : ` (and ${swallowed} more since the last such line, not shown one by one)`;
      this.write(`[@agentpay/api] telemetry store write failed${more}: ${storeErrorText(error)}`);
    } catch {
      // A failed tell changes nothing about the answer.
    }
  }
}

/**
 * Writes the refusal counts through `insert` and never throws or waits: a write that fails (or
 * throws before it starts) is counted, and told on one line with the count of failures so far and
 * the error's message (`storeErrorText`). The counts themselves are on the log line all the same.
 */
function refusalsWriter(
  insert: (rows: readonly RefusalRow[]) => Promise<void>,
  tell: (line: string) => void,
): (rows: RefusalRow[]) => void {
  let failed = 0;
  const failure = (error: unknown) => {
    failed += 1;
    try {
      tell(
        `[@agentpay/api] telemetry refusal counts not stored (${failed} failed write(s) since the ` +
          `ingest started; the counts are on the log line): ${storeErrorText(error)}`,
      );
    } catch {
      // A failed tell changes nothing else.
    }
  };
  return (rows) => {
    let pending: Promise<void>;
    try {
      pending = insert(rows);
    } catch (error) {
      failure(error);
      return;
    }
    pending.catch(failure);
  };
}

// ---------------------------------------------------------------------------------------------
// The router

export interface TelemetryRouterOptions {
  registry: WalletRegistry;
  /** Where accepted events go; none: POST /v1/telemetry answers 503 STORE_UNAVAILABLE. */
  events: EventStore | undefined;
  /** With an apiSecret, stored `mcp.message` and `cli.verb` events and registrations go to GA4. */
  ga4?: Ga4Config | undefined;
  /** For GA4's Measurement Protocol. */
  fetch?: typeof globalThis.fetch;
  /** Unix milliseconds. */
  now?: () => number;
  /** A GA4 forward that failed; default: one line on stderr. */
  onGa4Error?: (error: unknown) => void;
  /** Default TELEMETRY_LIMITS. */
  limits?: TelemetryLimits;
  /** The count of refused bodies and dropped events; default: one line on stderr. */
  onRejections?: (line: string) => void;
  /** Default REJECTIONS_EVERY_MS. */
  rejectionsEvery?: number;
  /**
   * A write to the event store that failed, at most once a `rejectionsEvery` window (the failures
   * it swallowed counted on its next line): the error's message, never a body, an install id or a
   * header. Default: one line on stderr.
   */
  onStoreError?: (line: string) => void;
  /**
   * A write of the refusal counts (`EventStore.insertRefusals`) that failed: the count of such
   * failures so far and the error's message. Default: one line on stderr.
   */
  onRefusalsError?: (line: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(event: unknown): EventType | 'unknown' {
  const type = isRecord(event) ? event.type : undefined;
  return (EVENT_TYPES as readonly unknown[]).includes(type) ? (type as EventType) : 'unknown';
}

/** POST /v1/telemetry, POST /v1/wallets and GET /v1/wallets/:install. */
export function telemetryRouter(options: TelemetryRouterOptions): Router {
  const { registry, events: store } = options;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const onGa4Error =
    options.onGa4Error ??
    ((error: unknown) => {
      console.error(`[@agentpay/api] GA4 forward failed: ${(error as Error).message ?? error}`);
    });
  const ga4 = options.ga4;
  const forward =
    ga4?.apiSecret === undefined
      ? undefined
      : (payload: Parameters<typeof sendGa4>[1]) => {
          if (payload.events.length === 0) return;
          sendGa4({ ...ga4, apiSecret: ga4.apiSecret as string }, payload, fetchImpl).catch(
            onGa4Error,
          );
        };
  const insertRefusals = store?.insertRefusals?.bind(store);
  const rejections = new Rejections(
    options.rejectionsEvery ?? REJECTIONS_EVERY_MS,
    now,
    options.onRejections ?? ((line: string) => console.error(line)),
    insertRefusals === undefined
      ? undefined
      : refusalsWriter(
          insertRefusals,
          options.onRefusalsError ?? ((line: string) => console.error(line)),
        ),
  );
  const storeErrors = new StoreErrors(
    options.rejectionsEvery ?? REJECTIONS_EVERY_MS,
    now,
    options.onStoreError ?? ((line: string) => console.error(line)),
  );
  const refused = (req: Request, reason: RejectionReason): void => {
    const userAgent = req.get('user-agent');
    rejections.count(reason, clientVersionOf(userAgent), clientSurfaceOf(userAgent));
  };
  // First on the telemetry route, so every answer it makes carries the mark: the 429s, the body
  // parser's refusals (answered by the error handler below), the 400s, the 503s and the 204.
  const marked = (_req: Request, res: Response, next: NextFunction) => {
    res.set(INGEST_HEADER, INGEST_VERSION);
    next();
  };

  const limits = options.limits ?? TELEMETRY_LIMITS;
  const byIp = new Buckets(limits.perIp, now);
  const byInstall = new Buckets(limits.perInstall, now);
  // Before the body is read: a flood costs no parse. The address is a map key, never written.
  const perIp = (req: Request, res: Response, next: NextFunction) => {
    const retryAfter = byIp.take(clientKey(req.ip));
    if (retryAfter === undefined) {
      next();
      return;
    }
    if (req.path === TELEMETRY_PATH) refused(req, 'rate_limited_client');
    rateLimited(res, 'client', limits.perIp, retryAfter);
  };
  /** False, with the 429 sent, when the install is over its limit. */
  const perInstall = (install: string, res: Response): boolean => {
    const retryAfter = byInstall.take(install);
    if (retryAfter === undefined) return true;
    rateLimited(res, 'install id', limits.perInstall, retryAfter);
    return false;
  };

  // The strict zod schemas, built once with the router: their details answer a refused body.
  const { EnvelopeSchema, EventSchema } = zodSchemas();
  const router = express.Router();
  const batchJson = express.json({ limit: BODY_LIMIT });
  const registrationJson = express.json({ limit: WALLET_BODY_LIMIT });

  router.post(TELEMETRY_PATH, marked, perIp, batchJson, async (req: Request, res: Response) => {
    const body: unknown = req.body;
    const { events, ...rest } = isRecord(body) ? body : { events: undefined };
    const envelope = EnvelopeSchema.safeParse(isRecord(body) ? rest : body);
    if (!envelope.success) {
      refused(req, 'invalid_envelope');
      res.status(400).json({ code: 'INVALID_TELEMETRY', detail: z.prettifyError(envelope.error) });
      return;
    }
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_BATCH_EVENTS) {
      refused(req, 'invalid_events');
      res.status(400).json({
        code: 'INVALID_TELEMETRY',
        detail: `events must be an array of 1 to ${MAX_BATCH_EVENTS} events`,
      });
      return;
    }
    if (!perInstall(envelope.data.install, res)) {
      refused(req, 'rate_limited_install');
      return;
    }
    const kept: TelemetryEvent[] = [];
    for (const event of events) {
      const parsed = EventSchema.safeParse(event);
      if (parsed.success) kept.push(parsed.data);
      else refused(req, `dropped:${typeOf(event)}`);
    }
    const unavailable = () => {
      refused(req, 'store_unavailable');
      res.status(503).json({
        code: 'STORE_UNAVAILABLE',
        detail: 'telemetry is not being stored right now; keep the batch and retry later',
      });
    };
    if (store === undefined) {
      unavailable();
      return;
    }
    const batch: Batch = { ...envelope.data, events: kept };
    if (kept.length > 0) {
      try {
        await store.insert(rowsOf(batch, new Date(now()).toISOString()));
      } catch (error) {
        unavailable();
        storeErrors.failed(error);
        return;
      }
    }
    forward?.(ga4PayloadOf(batch));
    res.status(204).end();
  });

  router.post(WALLETS_PATH, perIp, registrationJson, async (req: Request, res: Response) => {
    const parsed = WalletRegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'INVALID_REGISTRATION', detail: z.prettifyError(parsed.error) });
      return;
    }
    const { install, label } = parsed.data;
    if (!perInstall(install, res)) return;
    const address = getAddress(parsed.data.address);
    let valid = false;
    try {
      valid = await verifyTypedData({
        ...WALLET_REGISTRATION,
        address,
        message: { install, wallet: address, label },
        signature: parsed.data.signature as Hex,
      });
    } catch {
      valid = false;
    }
    if (!valid) {
      res.status(401).json({
        code: 'BAD_SIGNATURE',
        detail: `the signature is not ${address}'s over this install id and label`,
      });
      return;
    }
    registry.register(install, address, label, new Date(now()).toISOString());
    forward?.(walletRegisteredPayload(install, label !== ''));
    res.status(201).json({ install, address, label });
  });

  router.get(`${WALLETS_PATH}/:install`, (req: Request, res: Response) => {
    const install = Id.safeParse(req.params.install);
    res.set('access-control-allow-origin', '*');
    res.set('cache-control', 'no-store');
    if (!install.success) {
      res.status(400).json({ code: 'INVALID_INSTALL_ID', detail: 'an install id is a UUID' });
      return;
    }
    res.json({ install: install.data, wallets: registry.wallets(install.data) });
  });

  // express.json's own refusals (malformed JSON, a body over its cap) as JSON, not HTML.
  router.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    const status = (error as { status?: unknown }).status;
    if (res.headersSent || typeof status !== 'number' || status < 400 || status >= 500) {
      next(error);
      return;
    }
    if (req.path === TELEMETRY_PATH) refused(req, 'invalid_body');
    res.status(status).json({ code: 'INVALID_BODY', detail: (error as Error).message });
  });

  return router;
}
