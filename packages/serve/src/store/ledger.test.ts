import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ADDR, CHANNEL_DEFAULTS, type ChannelConfig, ZERO_ADDRESS } from '@agentpay/core';
import Database from 'better-sqlite3';
import { type Hex, keccak256, toHex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LEDGER_FILE,
  type Ledger,
  type OrphanDetails,
  openLedger,
  type ReservedPayment,
  type ReserveResult,
} from './ledger.ts';

const H1 = keccak256(toHex('intent-1'));
const H2 = keccak256(toHex('intent-2'));
const TX: Hex = `0x${'ab'.repeat(32)}`;

let dataDir: string;
let ledger: Ledger;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-ledger-'));
  ledger = openLedger({ dataDir });
});

afterEach(() => {
  ledger.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('ledger file', () => {
  it('lives at <dataDir>/agentpay.sqlite in WAL mode', () => {
    expect(ledger.path).toBe(join(dataDir, LEDGER_FILE));
    const probe = new Database(ledger.path, { readonly: true });
    expect(probe.pragma('journal_mode', { simple: true })).toBe('wal');
    probe.close();
  });

  it('creates a missing dataDir', () => {
    const nested = openLedger({ dataDir: join(dataDir, 'a', 'b') });
    expect(nested.reserve('pay_nested_0000000', H1)).toEqual({ kind: 'new', attempt: 1 });
    nested.close();
  });

  it('refuses a status outside the CHECK list', () => {
    const raw = new Database(ledger.path);
    expect(() =>
      raw
        .prepare(
          "INSERT INTO payments (payment_id, intent_hash, status, created_at, updated_at) VALUES ('x', 'y', 'granted', 0, 0)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
    raw.close();
  });
});

describe('reserve', () => {
  it('gives new, then dup-reserved with Retry-After while the first is in flight', () => {
    expect(ledger.reserve('pay_0000000000000001', H1, 'agentpay-swap')).toEqual({
      kind: 'new',
      attempt: 1,
    });
    expect(ledger.reserve('pay_0000000000000001', H1)).toEqual({
      kind: 'dup-reserved',
      retryAfter: 2,
    });
    const custom = openLedger({ dataDir, retryAfterSecs: 7 });
    expect(custom.reserve('pay_0000000000000001', H1)).toEqual({
      kind: 'dup-reserved',
      retryAfter: 7,
    });
    custom.close();
  });

  it('replays the cached receipt as dup-settled, and keeps it through settled-unserved', () => {
    ledger.reserve('pay_0000000000000002', H1, 'agentpay-swap');
    ledger.markSettled('pay_0000000000000002', {
      attempt: 1,
      txHash: TX,
      receipt: {
        paymentId: 'pay_0000000000000002',
        status: 'settled',
        txHash: TX,
        blockNumber: 53_746_401n,
      },
      responseDigest: 'sha256:abc',
    });
    const dup = ledger.reserve('pay_0000000000000002', H1);
    expect(dup.kind).toBe('dup-settled');
    const payment = (dup as Extract<ReserveResult, { kind: 'dup-settled' }>).payment;
    expect(payment).toMatchObject({
      status: 'settled',
      scheme: 'agentpay-swap',
      txHash: TX,
      responseDigest: 'sha256:abc',
      receipt: {
        paymentId: 'pay_0000000000000002',
        status: 'settled',
        txHash: TX,
        blockNumber: '53746401',
      },
    });

    // the handler threw after the charge: a retry is served again, never settled again
    ledger.markUnserved('pay_0000000000000002', { attempt: 1 });
    const retry = ledger.reserve('pay_0000000000000002', H1);
    expect(retry).toMatchObject({
      kind: 'dup-settled',
      payment: { status: 'settled-unserved', txHash: TX },
    });
    ledger.markSettled('pay_0000000000000002', { attempt: 1, receipt: payment.receipt });
    expect(ledger.getPayment('pay_0000000000000002')).toMatchObject({
      status: 'settled',
      txHash: TX,
    });
  });

  it('answers conflict to a different intentHash on a reserved or settled id', () => {
    ledger.reserve('pay_0000000000000003', H1);
    expect(ledger.reserve('pay_0000000000000003', H2)).toEqual({
      kind: 'conflict',
      intentHash: H1,
    });
    ledger.markSettled('pay_0000000000000003', { attempt: 1, txHash: TX, receipt: {} });
    expect(ledger.reserve('pay_0000000000000003', H2)).toEqual({
      kind: 'conflict',
      intentHash: H1,
    });
    expect(
      ledger.reserve('pay_0000000000000003', H1.toUpperCase().replace('0X', '0x') as Hex).kind,
    ).toBe('dup-settled');
  });

  it('lets a failed id be reserved again, once, even for a re-signed intent', () => {
    ledger.reserve('pay_0000000000000004', H1);
    ledger.markFailed('pay_0000000000000004', { attempt: 1, txHash: TX });
    expect(ledger.getPayment('pay_0000000000000004')).toMatchObject({
      status: 'failed',
      txHash: TX,
    });
    expect(ledger.reserve('pay_0000000000000004', H1)).toEqual({
      kind: 'retry-after-failed',
      attempt: 2,
    });
    expect(ledger.reserve('pay_0000000000000004', H1)).toEqual({
      kind: 'dup-reserved',
      retryAfter: 2,
    });
    expect(ledger.getPayment('pay_0000000000000004')).toMatchObject({
      status: 'reserved',
      txHash: null,
    });

    // N2: past validTo the SDK re-signs with the same id, so the intent hash moves on
    ledger.markFailed('pay_0000000000000004', { attempt: 2 });
    expect(ledger.reserve('pay_0000000000000004', H2)).toEqual({
      kind: 'retry-after-failed',
      attempt: 3,
    });
    expect(ledger.getPayment('pay_0000000000000004')?.intentHash).toBe(H2);
    expect(ledger.reserve('pay_0000000000000004', H1)).toEqual({
      kind: 'conflict',
      intentHash: H2,
    });
  });

  it('refuses transitions the state machine does not allow', () => {
    expect(() => ledger.markSettled('pay_unknown_00000000', { attempt: 1, receipt: {} })).toThrow(
      /no payment/,
    );
    ledger.reserve('pay_0000000000000005', H1);
    expect(() => ledger.markUnserved('pay_0000000000000005', { attempt: 1 })).toThrow(
      /is reserved, cannot become/,
    );
    ledger.markSettled('pay_0000000000000005', { attempt: 1, receipt: {} });
    expect(() => ledger.markFailed('pay_0000000000000005', { attempt: 1 })).toThrow(
      /is settled, cannot become failed/,
    );
    expect(() => ledger.markSettled('pay_0000000000000005', { attempt: 1, receipt: {} })).toThrow(
      /is settled/,
    );
  });

  it('survives a restart', () => {
    ledger.reserve('pay_0000000000000006', H1, 'exact');
    ledger.reserve('pay_0000000000000007', H1, 'agentpay-swap');
    ledger.markSettled('pay_0000000000000007', {
      attempt: 1,
      txHash: TX,
      receipt: { received: 10_000_000n },
    });
    ledger.close();

    ledger = openLedger({ dataDir });
    expect(ledger.reserve('pay_0000000000000006', H1)).toEqual({
      kind: 'dup-reserved',
      retryAfter: 2,
    });
    expect(ledger.reserve('pay_0000000000000007', H1)).toMatchObject({
      kind: 'dup-settled',
      payment: { scheme: 'agentpay-swap', txHash: TX, receipt: { received: '10000000' } },
    });
  });

  it('gives exactly one new to 50 concurrent reserves of one id from 50 connections', async () => {
    const contenders = 50;
    const barrier = new SharedArrayBuffer(4);
    const results = await Promise.all(
      Array.from(
        { length: contenders },
        () =>
          new Promise<ReserveResult>((resolve, reject) => {
            const worker = new Worker(new URL('./ledger-contender.ts', import.meta.url), {
              workerData: {
                dataDir,
                paymentId: 'pay_concurrent_000001',
                intentHash: H1,
                barrier,
                contenders,
              },
            });
            worker.once('message', (m: { result?: ReserveResult; error?: string }) =>
              m.result ? resolve(m.result) : reject(new Error(m.error)),
            );
            worker.once('error', reject);
          }),
      ),
    );
    const kinds = results.map((r) => r.kind);
    expect(kinds.filter((k) => k === 'new')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'dup-reserved')).toHaveLength(contenders - 1);
    expect(results.find((r) => r.kind === 'new')).toEqual({ kind: 'new', attempt: 1 });
  }, 60_000);
});

// A settle can outlive its reservation: reconcile fails a stale row, a retry reserves the id
// again, and only then does the first settle come back to write its outcome.
describe('transitions bound to their attempt', () => {
  const ID = 'pay_attempt_00000001';

  /** Reserves ID, fails that attempt the way reconcile does, and lets a retry reserve it again. */
  function retried(intent: Hex = H2): { first: number; retry: number } {
    const first = ledger.reserve(ID, H1, 'exact');
    if (first.kind !== 'new') throw new Error(`reserve gave ${first.kind}`);
    expect(ledger.markFailed(ID, { attempt: first.attempt })).toEqual({ kind: 'applied' });
    const retry = ledger.reserve(ID, intent, 'exact');
    if (retry.kind !== 'retry-after-failed') throw new Error(`reserve gave ${retry.kind}`);
    return { first: first.attempt, retry: retry.attempt };
  }

  it('numbers each reservation of an id, and keeps the number on the row', () => {
    expect(retried()).toEqual({ first: 1, retry: 2 });
    expect(ledger.getPayment(ID)).toMatchObject({ status: 'reserved', attempt: 2 });
    ledger.markFailed(ID, { attempt: 2 });
    expect(ledger.getPayment(ID)).toMatchObject({ status: 'failed', attempt: 2 });
    expect(ledger.reserve(ID, H1)).toEqual({ kind: 'retry-after-failed', attempt: 3 });
    expect(ledger.reserve('pay_attempt_other_001', H1)).toEqual({ kind: 'new', attempt: 1 });
  });

  it("refuses an old attempt's markSettled as stale and leaves the new reservation as it is", () => {
    const { first, retry } = retried();
    const reservedAgain = ledger.getPayment(ID);
    expect(
      ledger.markSettled(ID, { attempt: first, txHash: TX, receipt: { settledBy: 'first' } }),
    ).toEqual({ kind: 'stale', attempt: retry });
    expect(ledger.getPayment(ID)).toEqual(reservedAgain);
    expect(reservedAgain).toMatchObject({
      status: 'reserved',
      intentHash: H2,
      txHash: null,
      receipt: null,
      attempt: retry,
    });

    // The retry's own outcome still lands.
    expect(ledger.markSettled(ID, { attempt: retry, receipt: { settledBy: 'retry' } })).toEqual({
      kind: 'applied',
    });
    expect(ledger.getPayment(ID)).toMatchObject({
      status: 'settled',
      txHash: null,
      receipt: { settledBy: 'retry' },
      attempt: retry,
    });
  });

  it("refuses an old attempt's markFailed and markUnserved as stale", () => {
    const { first, retry } = retried();
    const reservedAgain = ledger.getPayment(ID);
    expect(ledger.markFailed(ID, { attempt: first, txHash: TX })).toEqual({
      kind: 'stale',
      attempt: retry,
    });
    expect(ledger.getPayment(ID)).toEqual(reservedAgain);
    // A dup of the retry still waits on it: the old attempt did not free the id.
    expect(ledger.reserve(ID, H2).kind).toBe('dup-reserved');

    ledger.markSettled(ID, { attempt: retry, txHash: TX, receipt: {} });
    const settled = ledger.getPayment(ID);
    expect(ledger.markUnserved(ID, { attempt: first })).toEqual({ kind: 'stale', attempt: retry });
    expect(ledger.getPayment(ID)).toEqual(settled);
    expect(ledger.markUnserved(ID, { attempt: retry })).toEqual({ kind: 'applied' });
    expect(ledger.getPayment(ID)?.status).toBe('settled-unserved');
  });

  it("answers stale ahead of the status check, whatever the later attempt's status", () => {
    const { first, retry } = retried();
    ledger.markFailed(ID, { attempt: retry });
    // Failed again: the first attempt's markFailed would be allowed by status, not by attempt.
    expect(ledger.markFailed(ID, { attempt: first })).toEqual({ kind: 'stale', attempt: retry });
    expect(ledger.markSettled(ID, { attempt: first, receipt: {} })).toEqual({
      kind: 'stale',
      attempt: retry,
    });
    expect(ledger.getPayment(ID)).toMatchObject({ status: 'failed', attempt: retry });
  });

  it('applies the matching attempt and still refuses a transition its status does not allow', () => {
    const reserved = ledger.reserve(ID, H1, 'exact');
    expect(reserved).toEqual({ kind: 'new', attempt: 1 });
    expect(ledger.markSettled(ID, { attempt: 1, txHash: TX, receipt: {} })).toEqual({
      kind: 'applied',
    });
    // The same attempt's outcome written twice (reconcile and the flow overlapping) still throws.
    expect(() => ledger.markFailed(ID, { attempt: 1 })).toThrow(/is settled, cannot become failed/);
    expect(() => ledger.markSettled(ID, { attempt: 1, receipt: {} })).toThrow(/is settled/);
    expect(() => ledger.markSettled('pay_attempt_unknown01', { attempt: 1, receipt: {} })).toThrow(
      /no payment/,
    );
  });

  // retire: 'applies a transition that names no attempt to the attempt holding the id' — every
  // transition now names its attempt; an attempt the row has not reached is refused instead.
  it('refuses an attempt the id has not reached as stale', () => {
    const { retry } = retried();
    const reservedAgain = ledger.getPayment(ID);
    expect(ledger.markSettled(ID, { attempt: retry + 1, receipt: {} })).toEqual({
      kind: 'stale',
      attempt: retry,
    });
    expect(ledger.markFailed(ID, { attempt: retry + 1 })).toEqual({
      kind: 'stale',
      attempt: retry,
    });
    expect(ledger.getPayment(ID)).toEqual(reservedAgain);
  });

  it('adds the attempt column to a ledger file that predates it, every row at attempt 1', () => {
    ledger.close();
    const legacyDir = join(dataDir, 'legacy-attempt');
    const legacy = openLedger({ dataDir: legacyDir });
    legacy.close();
    const raw = new Database(join(legacyDir, LEDGER_FILE));
    raw.exec('ALTER TABLE payments DROP COLUMN attempt');
    raw
      .prepare(
        `INSERT INTO payments (payment_id, intent_hash, scheme, status, created_at, updated_at)
         VALUES (?, ?, 'exact', 'reserved', 5, 5)`,
      )
      .run(ID, H1);
    raw.close();

    ledger = openLedger({ dataDir: legacyDir });
    expect(ledger.getPayment(ID)).toMatchObject({ status: 'reserved', attempt: 1 });
    expect(ledger.markFailed(ID, { attempt: 1 })).toEqual({ kind: 'applied' });
    expect(ledger.reserve(ID, H2, 'exact')).toEqual({ kind: 'retry-after-failed', attempt: 2 });
    expect(ledger.markSettled(ID, { attempt: 1, receipt: {} })).toEqual({
      kind: 'stale',
      attempt: 2,
    });
  });
});

describe('orphan settlements', () => {
  const ID = 'pay_orphan_000000001';
  const PAYER = '0x00000000000000000000000000000000000000aa';
  const ORPHAN: OrphanDetails = {
    scheme: 'exact',
    amount: '10000',
    routeKey: 'GET /paid',
    payer: PAYER,
    intentHash: H1,
  };

  /** Reserves ID under H1, fails that attempt the way reconcile does, and reserves it again. */
  function retried(): { first: number; retry: number } {
    const first = ledger.reserve(ID, H1, 'exact');
    if (first.kind !== 'new') throw new Error(`reserve gave ${first.kind}`);
    ledger.markFailed(ID, { attempt: first.attempt });
    const retry = ledger.reserve(ID, H2, 'exact');
    if (retry.kind !== 'retry-after-failed') throw new Error(`reserve gave ${retry.kind}`);
    return { first: first.attempt, retry: retry.attempt };
  }

  it("keeps a stale attempt's charge as one unclaimed orphan, beside the retry's row", () => {
    ledger.close();
    let clock = 1_000;
    ledger = openLedger({ dataDir, now: () => clock });
    const { first, retry } = retried();
    const reservedAgain = ledger.getPayment(ID);
    clock = 2_000;
    const settlement = { attempt: first, txHash: TX, receipt: { tx: 'first' }, orphan: ORPHAN };
    expect(ledger.markSettled(ID, settlement)).toEqual({ kind: 'stale', attempt: retry });
    // The same stale outcome written twice still records one charge.
    expect(ledger.markSettled(ID, settlement)).toEqual({ kind: 'stale', attempt: retry });

    expect(ledger.getPayment(ID)).toEqual(reservedAgain);
    expect(ledger.orphansOf(ID)).toEqual([
      {
        paymentId: ID,
        attempt: first,
        txHash: TX,
        scheme: 'exact',
        amount: '10000',
        routeKey: 'GET /paid',
        payer: PAYER,
        intentHash: H1,
        receipt: { tx: 'first' },
        createdAt: 2_000,
        claimedAt: null,
      },
    ]);
    expect(ledger.orphansOf('pay_orphan_unknown01')).toEqual([]);
  });

  it('records no orphan for an applied settle, or a stale one that names none', () => {
    const { first, retry } = retried();
    expect(ledger.markSettled(ID, { attempt: first, receipt: {} })).toEqual({
      kind: 'stale',
      attempt: retry,
    });
    expect(
      ledger.markSettled(ID, { attempt: retry, txHash: TX, receipt: {}, orphan: ORPHAN }),
    ).toEqual({ kind: 'applied' });
    expect(ledger.orphansOf(ID)).toEqual([]);
  });

  it('keeps a voucher charge with no tx', () => {
    const { first } = retried();
    ledger.markSettled(ID, {
      attempt: first,
      receipt: {},
      orphan: { ...ORPHAN, scheme: 'batch-settlement', payer: null },
    });
    expect(ledger.orphansOf(ID)).toMatchObject([
      { attempt: first, txHash: null, scheme: 'batch-settlement', payer: null },
    ]);
  });

  it('lets one claim redeem it, and an unclaim owe it again', () => {
    ledger.close();
    let clock = 1_000;
    ledger = openLedger({ dataDir, now: () => clock });
    const { first } = retried();
    ledger.markSettled(ID, { attempt: first, txHash: TX, receipt: {}, orphan: ORPHAN });

    clock = 3_000;
    expect(ledger.claimOrphan(ID, first)).toBe(true);
    expect(ledger.claimOrphan(ID, first)).toBe(false);
    expect(ledger.orphansOf(ID)[0]?.claimedAt).toBe(3_000);
    expect(ledger.claimOrphan(ID, first + 1)).toBe(false);

    ledger.unclaimOrphan(ID, first);
    expect(ledger.orphansOf(ID)[0]?.claimedAt).toBeNull();
    clock = 4_000;
    expect(ledger.claimOrphan(ID, first)).toBe(true);
    expect(ledger.orphansOf(ID)[0]?.claimedAt).toBe(4_000);
  });

  it('adds the orphan table to a ledger file that predates it', () => {
    ledger.close();
    const legacyDir = join(dataDir, 'legacy-orphans');
    openLedger({ dataDir: legacyDir }).close();
    const raw = new Database(join(legacyDir, LEDGER_FILE));
    raw.exec('DROP TABLE orphan_settlements');
    raw.close();

    ledger = openLedger({ dataDir: legacyDir });
    const { first } = retried();
    ledger.markSettled(ID, { attempt: first, txHash: TX, receipt: {}, orphan: ORPHAN });
    expect(ledger.orphansOf(ID)).toMatchObject([{ attempt: first, txHash: TX, claimedAt: null }]);
  });
});

describe('listReserved', () => {
  const exactPayment: ReservedPayment = {
    accepted: {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '10000',
      asset: ADDR.USDC,
      payTo: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    },
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: { from: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', value: 10_000n },
    },
  };
  let clock: number;

  beforeEach(() => {
    ledger.close();
    clock = 1_000_000;
    ledger = openLedger({ dataDir, now: () => clock });
  });

  it('lists the reserved rows reserved before the cutoff, oldest first, by scheme', () => {
    ledger.reserve('pay_old_swap_0000001', H1, 'agentpay-swap');
    clock += 1_000;
    ledger.reserve('pay_old_exact_000001', H1, 'exact');
    ledger.reserve('pay_old_settled_0001', H1, 'exact');
    ledger.markSettled('pay_old_settled_0001', { attempt: 1, receipt: {} });
    ledger.reserve('pay_old_failed_00001', H1, 'exact');
    ledger.markFailed('pay_old_failed_00001', { attempt: 1 });
    clock += 1_000;
    ledger.reserve('pay_new_exact_000001', H1, 'exact');

    const ids = (rows: { paymentId: string }[]) => rows.map((r) => r.paymentId);
    expect(ids(ledger.listReserved({ olderThanMs: clock }))).toEqual([
      'pay_old_swap_0000001',
      'pay_old_exact_000001',
    ]);
    expect(ids(ledger.listReserved({ olderThanMs: clock + 1 }))).toEqual([
      'pay_old_swap_0000001',
      'pay_old_exact_000001',
      'pay_new_exact_000001',
    ]);
    expect(ids(ledger.listReserved({ olderThanMs: clock, scheme: 'exact' }))).toEqual([
      'pay_old_exact_000001',
    ]);
    expect(ledger.listReserved({ olderThanMs: 1_000_000 })).toEqual([]);
    expect(ledger.listReserved({ olderThanMs: clock, scheme: 'agentpay-swap' })[0]).toMatchObject({
      paymentId: 'pay_old_swap_0000001',
      status: 'reserved',
      updatedAt: 1_000_000,
    });
  });

  it('ages a row from its latest reservation, not its first', () => {
    ledger.reserve('pay_rereserved_00001', H1, 'exact');
    ledger.markFailed('pay_rereserved_00001', { attempt: 1 });
    clock += 5_000;
    ledger.reserve('pay_rereserved_00001', H2, 'exact');
    expect(ledger.listReserved({ olderThanMs: clock })).toEqual([]);
    expect(ledger.listReserved({ olderThanMs: clock + 1 })).toMatchObject([
      { paymentId: 'pay_rereserved_00001', createdAt: 1_000_000, updatedAt: clock },
    ]);
  });

  it('keeps the payment of the current reservation, in wire form', () => {
    ledger.reserve('pay_with_payment_001', H1, 'exact', exactPayment);
    const wire = {
      accepted: exactPayment.accepted,
      payload: {
        signature: exactPayment.payload.signature,
        authorization: { from: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', value: '10000' },
      },
    };
    expect(ledger.getPayment('pay_with_payment_001')?.payment).toEqual(wire);
    expect(ledger.listReserved({ olderThanMs: clock + 1 })[0]?.payment).toEqual(wire);

    ledger.markFailed('pay_with_payment_001', { attempt: 1 });
    ledger.reserve('pay_with_payment_001', H2, 'exact');
    expect(ledger.getPayment('pay_with_payment_001')?.payment).toBeNull();
    ledger.reserve('pay_without_payment1', H1);
    expect(ledger.getPayment('pay_without_payment1')?.payment).toBeNull();
  });

  it('adds the payment column to a ledger file that predates it', () => {
    ledger.close();
    const legacyDir = join(dataDir, 'legacy');
    const legacy = openLedger({ dataDir: legacyDir });
    legacy.close();
    const raw = new Database(join(legacyDir, LEDGER_FILE));
    raw.exec('ALTER TABLE payments DROP COLUMN payment_json');
    raw
      .prepare(
        `INSERT INTO payments (payment_id, intent_hash, scheme, status, created_at, updated_at)
         VALUES ('pay_legacy_00000001', ?, 'exact', 'reserved', 5, 5)`,
      )
      .run(H1);
    raw.close();

    ledger = openLedger({ dataDir: legacyDir, now: () => clock });
    expect(ledger.listReserved({ olderThanMs: 6 })).toMatchObject([
      { paymentId: 'pay_legacy_00000001', scheme: 'exact', payment: null },
    ]);
    ledger.reserve('pay_after_upgrade_01', H1, 'exact', exactPayment);
    expect(ledger.getPayment('pay_after_upgrade_01')?.payment).toMatchObject({
      accepted: { scheme: 'exact' },
    });
  });
});

describe('channels and relays', () => {
  const config: ChannelConfig = {
    payer: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
    payerAuthorizer: ZERO_ADDRESS,
    receiver: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    receiverAuthorizer: '0x70997970C51812Dc3A010c7D01B50E20D17Dc79C',
    token: ADDR.USDC,
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
    salt: `0x${'00'.repeat(31)}01`,
  };
  const channelId: Hex = `0x${'cd'.repeat(32)}`;

  it('upserts a channel and reads it back typed', () => {
    ledger.channelUpsert({
      channelId,
      config,
      deposited: 1_000_000n,
      claimed: 0n,
      settled: 0n,
      lastVoucher: null,
      status: 'open',
    });
    const voucher = {
      channelId,
      maxClaimableAmount: '20000',
      signature: `0x${'11'.repeat(65)}` as Hex,
    };
    ledger.channelUpsert({
      channelId,
      config,
      deposited: 1_000_000n,
      claimed: 20_000n,
      settled: 20_000n,
      lastVoucher: voucher,
      status: 'withdrawing',
    });
    expect(ledger.getChannel(channelId)).toEqual({
      channelId,
      config,
      deposited: 1_000_000n,
      claimed: 20_000n,
      settled: 20_000n,
      lastVoucher: voucher,
      status: 'withdrawing',
    });
    expect(ledger.listChannels('open')).toEqual([]);
    expect(ledger.listChannels()).toHaveLength(1);
  });

  it('refuses a channel whose payerAuthorizer is not address(0)', () => {
    expect(() =>
      ledger.channelUpsert({
        channelId,
        config: { ...config, payerAuthorizer: config.receiver as typeof ZERO_ADDRESS },
        deposited: 0n,
        claimed: 0n,
        settled: 0n,
        lastVoucher: null,
        status: 'open',
      }),
    ).toThrow();
    expect(ledger.getChannel(channelId)).toBeUndefined();
  });

  it('records each relay of a payment', () => {
    ledger.relayUpsert({
      txHash: TX,
      paymentId: 'pay_0000000000000008',
      nonce: 3,
      gasUsed: null,
      status: 'pending',
    });
    ledger.relayUpsert({
      txHash: TX,
      paymentId: 'pay_0000000000000008',
      nonce: 3,
      gasUsed: 254_266n,
      status: 'mined',
    });
    expect(ledger.relaysOf('pay_0000000000000008')).toEqual([
      {
        txHash: TX,
        paymentId: 'pay_0000000000000008',
        nonce: 3,
        gasUsed: 254_266n,
        status: 'mined',
      },
    ]);
  });
});
