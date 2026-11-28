import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ChannelConfig,
  ChannelConfigSchema,
  fromWire,
  type Scheme,
  toWire,
  type Voucher,
} from '@agentpay/core';
import Database from 'better-sqlite3';
import type { Address, Hex } from 'viem';

// The payee's durable ledger (safety rule 4): a payment id is reserved atomically before any
// settle or grant, so one payment is charged and granted once however often it is replayed.
// better-sqlite3 is synchronous; every write is one transaction, and reserve() takes the write
// lock up front (BEGIN IMMEDIATE) so concurrent processes on one file serialize on it.
// Each reservation of an id is an attempt, numbered from 1; a transition names the attempt it
// resolves and applies only while that attempt holds the row (compare-and-set), so a slow settle
// of a failed attempt never writes over the retry that reserved the id after it. When that slow
// settle charged the payer anyway, the charge is kept as an orphan settlement: the payer is owed
// what it paid for, and redeems it once (claimOrphan) by presenting the same payment again.

export const LEDGER_FILE = 'agentpay.sqlite';

export type PaymentStatus = 'reserved' | 'settled' | 'settled-unserved' | 'failed';

/**
 * A settle's transaction id as its chain writes it: a Base tx hash (`0x` and 64 hex digits), or a
 * Solana transaction's signature (base58). Stored as the text the settle answered.
 */
export type SettleTx = Hex | string;

/** Who paid a settle, as its chain writes an address: a Base `0x` address, or a base58 one. */
export type SettlePayer = Address | string;

/**
 * The signed payment a reservation is for, as the payee received it: an x402 PaymentPayload's
 * accepted requirements and scheme payload (a PaymentPayload itself fits). Kept so reconcile can
 * resolve a row a crash left `reserved` from the chain alone.
 */
export interface ReservedPayment {
  accepted: { scheme: string; network: string; amount: string; asset: string; payTo: string };
  payload: Record<string, unknown>;
}

export interface PaymentRow {
  paymentId: string;
  intentHash: Hex;
  scheme: Scheme | null;
  status: PaymentStatus;
  txHash: SettleTx | null;
  /** The settlement receipt in its wire form (bigints as decimal strings); null until settled. */
  receipt: unknown;
  responseDigest: string | null;
  /** The payment of the current reservation, when the reserver passed it. */
  payment: ReservedPayment | null;
  /** The current reservation: 1 for the first, one more on each retry after a failure. */
  attempt: number;
  /** Unix ms. */
  createdAt: number;
  /** Unix ms: the last transition; for a `reserved` row, when it was (re)reserved. */
  updatedAt: number;
}

export type ReserveResult =
  /** First sight of this id: settle, then markSettled or markFailed with this attempt. */
  | { kind: 'new'; attempt: number }
  /** Another request holds this id and has not settled yet: answer 409 with Retry-After. */
  | { kind: 'dup-reserved'; retryAfter: number }
  /** Already settled: serve again from the cached receipt, never settle twice. */
  | { kind: 'dup-settled'; payment: PaymentRow }
  /** The id is taken by a different intent: PAYMENT_ID_CONFLICT. */
  | { kind: 'conflict'; intentHash: Hex }
  /** The id's last attempt failed; it is reserved again for this one (a re-signed intent may differ). */
  | { kind: 'retry-after-failed'; attempt: number };

export type TransitionResult =
  /** The row took the new status. */
  | { kind: 'applied' }
  /** Reserved again since the caller's attempt (it failed, a retry took it): left to that one. */
  | { kind: 'stale'; attempt: number };

/**
 * A settle that charged the payer after its attempt lost the id to a retry (markSettled answered
 * `stale`): the payments row is the retry's, so the charge is kept here until it is redeemed.
 */
export interface OrphanSettlement {
  paymentId: string;
  /** The attempt whose settle charged the payer. */
  attempt: number;
  /** The charge's transaction; null for a batch-settlement voucher, charged without one. */
  txHash: SettleTx | null;
  scheme: Scheme;
  /** What the payer was charged, in the asset's units (decimal string). */
  amount: string;
  /** What the charge bought: a paid route's `METHOD /path`, or `POST /agentpay/v1/pay`. */
  routeKey: string;
  payer: SettlePayer | null;
  /** The digest that attempt was reserved under: a redemption presents the same payment. */
  intentHash: Hex;
  /** The settlement receipt in its wire form, as markSettled was given it. */
  receipt: unknown;
  /** Unix ms. */
  createdAt: number;
  /** Unix ms of the redemption; null while the payer is still owed. */
  claimedAt: number | null;
}

/** What markSettled records of a stale attempt's charge, beside the settlement's tx and receipt. */
export type OrphanDetails = Pick<
  OrphanSettlement,
  'scheme' | 'amount' | 'routeKey' | 'payer' | 'intentHash'
>;

export type ChannelStatus = 'open' | 'withdrawing' | 'closed';

export interface ChannelRow {
  channelId: Hex;
  config: ChannelConfig;
  deposited: bigint;
  claimed: bigint;
  settled: bigint;
  lastVoucher: Voucher | null;
  status: ChannelStatus;
}

export type RelayStatus = 'pending' | 'mined' | 'reverted' | 'dropped';

export interface RelayRow {
  txHash: Hex;
  paymentId: string;
  nonce: number;
  gasUsed: bigint | null;
  status: RelayStatus;
}

export interface LedgerOptions {
  /** The ledger lives at `<dataDir>/agentpay.sqlite`; the directory is created if missing. */
  dataDir: string;
  /** Seconds a `dup-reserved` caller is told to wait. Default 2. */
  retryAfterSecs?: number;
  /** How long a writer waits on another connection's lock before SQLITE_BUSY. Default 5000. */
  busyTimeoutMs?: number;
  /** Clock for created_at / updated_at (unix ms). */
  now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payments (
  payment_id      TEXT PRIMARY KEY,
  intent_hash     TEXT NOT NULL,
  scheme          TEXT CHECK (scheme IS NULL OR scheme IN ('exact','batch-settlement','agentpay-swap')),
  status          TEXT NOT NULL CHECK (status IN ('reserved','settled','settled-unserved','failed')),
  tx_hash         TEXT,
  receipt_json    TEXT,
  response_digest TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  payment_json    TEXT,
  attempt         INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE TABLE IF NOT EXISTS channels (
  channel_id        TEXT PRIMARY KEY,
  config_json       TEXT NOT NULL,
  deposited         TEXT NOT NULL,
  claimed           TEXT NOT NULL,
  settled           TEXT NOT NULL,
  last_voucher_json TEXT,
  status            TEXT NOT NULL CHECK (status IN ('open','withdrawing','closed'))
) STRICT;
CREATE TABLE IF NOT EXISTS relays (
  tx_hash    TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  nonce      INTEGER NOT NULL,
  gas_used   TEXT,
  status     TEXT NOT NULL CHECK (status IN ('pending','mined','reverted','dropped'))
) STRICT;
CREATE INDEX IF NOT EXISTS relays_payment_id ON relays (payment_id);
CREATE TABLE IF NOT EXISTS orphan_settlements (
  payment_id   TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  tx_hash      TEXT,
  scheme       TEXT NOT NULL CHECK (scheme IN ('exact','batch-settlement','agentpay-swap')),
  amount       TEXT NOT NULL,
  route_key    TEXT NOT NULL,
  payer        TEXT,
  intent_hash  TEXT NOT NULL,
  receipt_json TEXT,
  created_at   INTEGER NOT NULL,
  claimed_at   INTEGER,
  PRIMARY KEY (payment_id, attempt)
) STRICT;
`;

/** Columns added after a table first shipped: ALTERed into a ledger file that predates them. */
const ADDED_COLUMNS = [
  { table: 'payments', column: 'payment_json', type: 'TEXT' },
  { table: 'payments', column: 'attempt', type: 'INTEGER NOT NULL DEFAULT 1' },
] as const;

interface PaymentRecord {
  payment_id: string;
  intent_hash: string;
  scheme: string | null;
  status: string;
  tx_hash: string | null;
  receipt_json: string | null;
  response_digest: string | null;
  created_at: number;
  updated_at: number;
  payment_json: string | null;
  attempt: number;
}

interface ChannelRecord {
  channel_id: string;
  config_json: string;
  deposited: string;
  claimed: string;
  settled: string;
  last_voucher_json: string | null;
  status: string;
}

interface RelayRecord {
  tx_hash: string;
  payment_id: string;
  nonce: number;
  gas_used: string | null;
  status: string;
}

interface OrphanRecord {
  payment_id: string;
  attempt: number;
  tx_hash: string | null;
  scheme: string;
  amount: string;
  route_key: string;
  payer: string | null;
  intent_hash: string;
  receipt_json: string | null;
  created_at: number;
  claimed_at: number | null;
}

/** JSON with every bigint as a decimal string: the Wire<T> form of any value. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

function paymentOf(r: PaymentRecord): PaymentRow {
  return {
    paymentId: r.payment_id,
    intentHash: r.intent_hash as Hex,
    scheme: r.scheme as Scheme | null,
    status: r.status as PaymentStatus,
    txHash: r.tx_hash,
    receipt: r.receipt_json === null ? null : JSON.parse(r.receipt_json),
    responseDigest: r.response_digest,
    payment: r.payment_json === null ? null : (JSON.parse(r.payment_json) as ReservedPayment),
    attempt: r.attempt,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function channelOf(r: ChannelRecord): ChannelRow {
  return {
    channelId: r.channel_id as Hex,
    config: fromWire(ChannelConfigSchema, JSON.parse(r.config_json)),
    deposited: BigInt(r.deposited),
    claimed: BigInt(r.claimed),
    settled: BigInt(r.settled),
    lastVoucher: r.last_voucher_json === null ? null : (JSON.parse(r.last_voucher_json) as Voucher),
    status: r.status as ChannelStatus,
  };
}

function relayOf(r: RelayRecord): RelayRow {
  return {
    txHash: r.tx_hash as Hex,
    paymentId: r.payment_id,
    nonce: r.nonce,
    gasUsed: r.gas_used === null ? null : BigInt(r.gas_used),
    status: r.status as RelayStatus,
  };
}

function orphanOf(r: OrphanRecord): OrphanSettlement {
  return {
    paymentId: r.payment_id,
    attempt: r.attempt,
    txHash: r.tx_hash,
    scheme: r.scheme as Scheme,
    amount: r.amount,
    routeKey: r.route_key,
    payer: r.payer,
    intentHash: r.intent_hash as Hex,
    receipt: r.receipt_json === null ? null : JSON.parse(r.receipt_json),
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
  };
}

export class Ledger {
  readonly path: string;
  private readonly db: Database.Database;
  private readonly retryAfterSecs: number;
  private readonly now: () => number;

  constructor(options: LedgerOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.path = join(options.dataDir, LEDGER_FILE);
    this.retryAfterSecs = options.retryAfterSecs ?? 2;
    this.now = options.now ?? Date.now;
    this.db = new Database(this.path, { timeout: options.busyTimeoutMs ?? 5_000 });
    this.db.pragma('journal_mode = WAL');
    // A settled payment must survive a power cut, not only a crash: fsync every commit.
    this.db.pragma('synchronous = FULL');
    this.db.exec(SCHEMA);
    for (const { table, column, type } of ADDED_COLUMNS) {
      const columns = this.db.pragma(`table_info(${table})`) as { name: string }[];
      if (!columns.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
  }

  /**
   * Claims `paymentId` for `intentHash` in one BEGIN IMMEDIATE transaction. Exactly one caller
   * ever gets `new` (or `retry-after-failed`) for an id until it is marked failed again, with the
   * attempt its transitions name. `payment` is stored with the reservation (replacing a failed
   * attempt's) for reconcile.
   */
  reserve(
    paymentId: string,
    intentHash: Hex,
    scheme?: Scheme,
    payment?: ReservedPayment,
  ): ReserveResult {
    const paymentJson =
      payment === undefined
        ? null
        : toJson({ accepted: payment.accepted, payload: payment.payload });
    const run = this.db.transaction((): ReserveResult => {
      const row = this.db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(paymentId) as
        | PaymentRecord
        | undefined;
      const at = this.now();
      if (row === undefined) {
        this.db
          .prepare(
            `INSERT INTO payments (payment_id, intent_hash, scheme, status, created_at, updated_at,
               payment_json) VALUES (?, ?, ?, 'reserved', ?, ?, ?)`,
          )
          .run(paymentId, intentHash, scheme ?? null, at, at, paymentJson);
        return { kind: 'new', attempt: 1 };
      }
      if (row.status === 'failed') {
        const attempt = row.attempt + 1;
        this.db
          .prepare(
            `UPDATE payments SET intent_hash = ?, scheme = ?, status = 'reserved', tx_hash = NULL,
             receipt_json = NULL, response_digest = NULL, payment_json = ?, updated_at = ?,
             attempt = ? WHERE payment_id = ?`,
          )
          .run(intentHash, scheme ?? row.scheme, paymentJson, at, attempt, paymentId);
        return { kind: 'retry-after-failed', attempt };
      }
      if (row.intent_hash.toLowerCase() !== intentHash.toLowerCase()) {
        return { kind: 'conflict', intentHash: row.intent_hash as Hex };
      }
      if (row.status === 'reserved')
        return { kind: 'dup-reserved', retryAfter: this.retryAfterSecs };
      return { kind: 'dup-settled', payment: paymentOf(row) };
    });
    return run.immediate();
  }

  // Each transition below applies to `attempt` (reserve's, or a row's `attempt`) and answers
  // `stale` once a later attempt holds the id. A row in a status the transition does not leave
  // throws, as does no row.

  /**
   * reserved (or settled-unserved, served again) → settled, with the receipt replayed to
   * duplicates. A settle that charged the payer and finds the id `stale` passes `orphan`: the
   * charge goes into orphan_settlements in the same transaction, owed to the payer (orphansOf).
   */
  markSettled(
    paymentId: string,
    settlement: {
      attempt: number;
      txHash?: SettleTx;
      receipt: unknown;
      responseDigest?: string;
      orphan?: OrphanDetails;
    },
  ): TransitionResult {
    const { orphan } = settlement;
    return this.transition(
      paymentId,
      settlement.attempt,
      ['reserved', 'settled-unserved'],
      'settled',
      {
        tx_hash: settlement.txHash,
        receipt_json: toJson(settlement.receipt),
        response_digest: settlement.responseDigest,
      },
      orphan &&
        (() => {
          this.db
            .prepare(
              `INSERT INTO orphan_settlements (payment_id, attempt, tx_hash, scheme, amount,
                 route_key, payer, intent_hash, receipt_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (payment_id, attempt) DO NOTHING`,
            )
            .run(
              paymentId,
              settlement.attempt,
              settlement.txHash ?? null,
              orphan.scheme,
              orphan.amount,
              orphan.routeKey,
              orphan.payer,
              orphan.intentHash,
              toJson(settlement.receipt),
              this.now(),
            );
        }),
    );
  }

  /** settled → settled-unserved: the handler threw after the charge; a retry serves without settling. */
  markUnserved(paymentId: string, served: { attempt: number }): TransitionResult {
    return this.transition(paymentId, served.attempt, ['settled'], 'settled-unserved', {});
  }

  /** reserved → failed: nothing was charged; the id may be reserved again. */
  markFailed(paymentId: string, failure: { attempt: number; txHash?: Hex }): TransitionResult {
    return this.transition(paymentId, failure.attempt, ['reserved'], 'failed', {
      tx_hash: failure.txHash,
    });
  }

  /** The id's orphan settlements (see markSettled), oldest attempt first. */
  orphansOf(paymentId: string): OrphanSettlement[] {
    const rows = this.db
      .prepare('SELECT * FROM orphan_settlements WHERE payment_id = ? ORDER BY attempt')
      .all(paymentId) as OrphanRecord[];
    return rows.map(orphanOf);
  }

  /**
   * Redeems an orphan settlement: true for the one call that finds it unclaimed (one UPDATE, a
   * compare-and-set on claimed_at), false once it is claimed.
   */
  claimOrphan(paymentId: string, attempt: number): boolean {
    const { changes } = this.db
      .prepare(
        `UPDATE orphan_settlements SET claimed_at = ?
         WHERE payment_id = ? AND attempt = ? AND claimed_at IS NULL`,
      )
      .run(this.now(), paymentId, attempt);
    return changes === 1;
  }

  /** Undoes claimOrphan when the redemption was not served after all: the payer is owed again. */
  unclaimOrphan(paymentId: string, attempt: number): void {
    this.db
      .prepare(
        'UPDATE orphan_settlements SET claimed_at = NULL WHERE payment_id = ? AND attempt = ?',
      )
      .run(paymentId, attempt);
  }

  getPayment(paymentId: string): PaymentRow | undefined {
    const row = this.db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(paymentId) as
      | PaymentRecord
      | undefined;
    return row && paymentOf(row);
  }

  /**
   * The `reserved` rows (re)reserved before `olderThanMs` (unix ms), oldest first, optionally of
   * one scheme: the reservations a crash may have stranded, for reconcile to resolve.
   */
  listReserved(filter: { olderThanMs: number; scheme?: Scheme }): PaymentRow[] {
    const rows = (
      filter.scheme === undefined
        ? this.db
            .prepare(
              `SELECT * FROM payments WHERE status = 'reserved' AND updated_at < ?
               ORDER BY updated_at, payment_id`,
            )
            .all(filter.olderThanMs)
        : this.db
            .prepare(
              `SELECT * FROM payments WHERE status = 'reserved' AND updated_at < ? AND scheme = ?
               ORDER BY updated_at, payment_id`,
            )
            .all(filter.olderThanMs, filter.scheme)
    ) as PaymentRecord[];
    return rows.map(paymentOf);
  }

  /** Inserts or replaces a channel's state. The config must pass ChannelConfigSchema (payerAuthorizer = 0). */
  channelUpsert(channel: ChannelRow): void {
    this.db
      .prepare(
        `INSERT INTO channels (channel_id, config_json, deposited, claimed, settled, last_voucher_json, status)
         VALUES (@channel_id, @config_json, @deposited, @claimed, @settled, @last_voucher_json, @status)
         ON CONFLICT (channel_id) DO UPDATE SET config_json = excluded.config_json,
           deposited = excluded.deposited, claimed = excluded.claimed, settled = excluded.settled,
           last_voucher_json = excluded.last_voucher_json, status = excluded.status`,
      )
      .run({
        channel_id: channel.channelId.toLowerCase(),
        config_json: JSON.stringify(toWire(ChannelConfigSchema, channel.config)),
        deposited: channel.deposited.toString(),
        claimed: channel.claimed.toString(),
        settled: channel.settled.toString(),
        last_voucher_json:
          channel.lastVoucher === null ? null : JSON.stringify(channel.lastVoucher),
        status: channel.status,
      });
  }

  getChannel(channelId: Hex): ChannelRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM channels WHERE channel_id = ?')
      .get(channelId.toLowerCase()) as ChannelRecord | undefined;
    return row && channelOf(row);
  }

  listChannels(status?: ChannelStatus): ChannelRow[] {
    const rows = (
      status === undefined
        ? this.db.prepare('SELECT * FROM channels ORDER BY channel_id').all()
        : this.db.prepare('SELECT * FROM channels WHERE status = ? ORDER BY channel_id').all(status)
    ) as ChannelRecord[];
    return rows.map(channelOf);
  }

  /** Inserts or updates one broadcast transaction of a payment. */
  relayUpsert(relay: RelayRow): void {
    this.db
      .prepare(
        `INSERT INTO relays (tx_hash, payment_id, nonce, gas_used, status) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tx_hash) DO UPDATE SET payment_id = excluded.payment_id, nonce = excluded.nonce,
           gas_used = excluded.gas_used, status = excluded.status`,
      )
      .run(
        relay.txHash.toLowerCase(),
        relay.paymentId,
        relay.nonce,
        relay.gasUsed === null ? null : relay.gasUsed.toString(),
        relay.status,
      );
  }

  relaysOf(paymentId: string): RelayRow[] {
    const rows = this.db
      .prepare('SELECT * FROM relays WHERE payment_id = ? ORDER BY nonce')
      .all(paymentId) as RelayRecord[];
    return rows.map(relayOf);
  }

  close(): void {
    this.db.close();
  }

  private transition(
    paymentId: string,
    attempt: number,
    from: readonly PaymentStatus[],
    to: PaymentStatus,
    set: {
      tx_hash?: string | undefined;
      receipt_json?: string;
      response_digest?: string | undefined;
    },
    /** Written in the transaction that answers `stale`. */
    onStale?: () => void,
  ): TransitionResult {
    // Only the columns given change: a settled-unserved row served again keeps its tx_hash.
    const values = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
    const run = this.db.transaction((): TransitionResult => {
      const row = this.db
        .prepare('SELECT status, attempt FROM payments WHERE payment_id = ?')
        .get(paymentId) as { status: PaymentStatus; attempt: number } | undefined;
      if (row === undefined) throw new Error(`ledger: no payment ${paymentId}`);
      // Under the write lock, so no other attempt can take the row between this check and the write.
      if (row.attempt !== attempt) {
        onStale?.();
        return { kind: 'stale', attempt: row.attempt };
      }
      if (!from.includes(row.status)) {
        throw new Error(`ledger: payment ${paymentId} is ${row.status}, cannot become ${to}`);
      }
      const columns = Object.keys(values).map((c) => `, ${c} = @${c}`);
      this.db
        .prepare(
          `UPDATE payments SET status = @status, updated_at = @updated_at${columns.join('')}
           WHERE payment_id = @payment_id`,
        )
        .run({ ...values, status: to, updated_at: this.now(), payment_id: paymentId });
      return { kind: 'applied' };
    });
    return run.immediate();
  }
}

/** Opens (creating if needed) the ledger at `<dataDir>/agentpay.sqlite` in WAL mode. */
export function openLedger(options: LedgerOptions): Ledger {
  return new Ledger(options);
}
