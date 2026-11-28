import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { RULES, TEXT_EFFECTS, type TextEffect } from '@agentpay/solana/contract';
import type { HoldRule, X402OriginPin } from '@agentpay/solana/gate';
import { z } from 'zod';
import { WalletError } from './api.ts';
import { pinX402Origin } from './policy.ts';

/**
 * `@agentpay/wallet/approvals`: the owner's approvals, by intent. Nothing on the
 * signing path prompts. An exit 5 records what it held, `<AGENTPAY_HOME>/approvals/<id>.json`, and
 * answers its `approval_id`; the owner approves or denies it later, out of band (`agentpay
 * approvals approve <id>`). An approval attaches to the intent, never to the bytes: a later sign
 * whose own held intent has the same kind, rule, rail, counterparty (with an x402 origin, the same
 * `payTo` and fee payer; with a text, the same effect), mint, wallet and chain, asking at most the
 * approved ceiling before the approval expires, passes that one held rule. Every other rule and the
 * caps still apply, and a use is spent when the signature is made.
 *
 * - The same intent held twice (the same ceiling too) while it waits, or after a deny, answers the
 *   same id. An approval that expired or was spent, or one asked for more than its ceiling, leaves
 *   the next hold a new id.
 * - A record's id is a function of its intent and ceiling (`intentId`), and a new record is made
 *   by an exclusive create: two signs holding the same new intent at once write the same file, and
 *   both answer its id.
 * - Approving an x402 origin also pins `{ origin, network, pay_to, fee_payer }` in the policy's
 *   `x402.origins`; a later quote from that origin with another payee or fee payer is held again
 *   (the signing operation withholds the pin from the gate for it), under a new id.
 * - Uses are counted lock-free: each use of a grant is a file `<id>.<grant>.<n>.use` made by an
 *   exclusive create, so two signs racing for the last use cannot both have it.
 *
 * `rails_needs_owner` is no intent: it is lifted by the rails setting its `why` names, never here.
 */

export const APPROVALS_DIR = 'approvals';
/** How long an approval lasts by default. */
export const APPROVAL_TTL_MS: number = 15 * 60_000;

/** What an approval is of: a transaction (`sign-transaction`) or a text (`sign-message`). */
export type ApprovalKind = 'transaction' | 'text';

/** The intent a hold derives, in code units: what an approval is looked up and recorded by. */
export interface ApprovalIntent {
  kind: ApprovalKind;
  rule: HoldRule;
  /** The rail named before the hold (a rails id), or null. */
  rail: string | null;
  /**
   * The fee payer, the x402 origin, the unlisted destination's owner, the unlisted program, the
   * text's target (the payout it points at, else the site), or, for `mint_needs_owner`, the
   * uncapped mint itself.
   */
  counterparty: string;
  /** With an x402 origin: the quote's `payTo`. */
  pay_to?: string;
  /** With an x402 origin: the transaction's fee payer. */
  fee_payer?: string;
  /** With a text: its effect. */
  effect?: TextEffect;
  mint: string | null;
  /** Base units of `mint` asked, or null when the intent asks no amount. */
  ceiling: bigint | null;
  /** The wallet's address. */
  wallet: string;
  /** CAIP-2. */
  chain: string;
}

/** An owner's approval of a record, as its file holds it. */
export interface ApprovalGrant {
  /** Names this grant's use files; a new approval of the record starts a new count. */
  grant: string;
  /** Base units of the record's mint, a decimal string, or null when the intent asks no amount. */
  ceiling: string | null;
  uses: number;
  approved_at: string;
  expires_at: string;
  /** The x402 pin the approval wrote to the policy. */
  pinned?: X402OriginPin;
}

/** `<AGENTPAY_HOME>/approvals/<id>.json`. Amounts are decimal strings of base units. */
export interface ApprovalRecord {
  v: 1;
  id: string;
  kind: ApprovalKind;
  rule: HoldRule;
  rail: string | null;
  counterparty: string;
  pay_to?: string;
  fee_payer?: string;
  effect?: TextEffect;
  mint: string | null;
  /** The amount asked, base units, or null. */
  ceiling: string | null;
  wallet: string;
  chain: string;
  created_at: string;
  /** The hold's `why`, for the owner. */
  why: string;
  status: 'held' | 'approved' | 'denied';
  approval?: ApprovalGrant;
  denied_at?: string;
}

/** What a record is now: waiting, usable, denied, or an approval past its time or its uses. */
export type ApprovalState = 'held' | 'approved' | 'denied' | 'expired' | 'spent';

/** A record as `list()` shows it. */
export interface ApprovalEntry extends ApprovalRecord {
  state: ApprovalState;
  /** Uses left of the approval, or null when it is not approved. */
  uses_left: number | null;
}

export interface ApproveOptions {
  /** Base units of the record's mint (default the amount asked); only for an intent with one. */
  ceiling?: bigint;
  /** Milliseconds, default {@link APPROVAL_TTL_MS}. */
  ttl?: number;
  /** Default 1. */
  uses?: number;
}

export interface ApprovalsOptions {
  /** `AGENTPAY_HOME`. */
  home: string;
  /** Default the wall clock. */
  now?: () => Date;
}

const ID = /^ap_[0-9a-f]{16}$/;
const GRANT = /^[0-9a-f]{16}$/;
const DECIMAL = /^(0|[1-9]\d*)$/;
const HOLD_RULES = (Object.keys(RULES) as (keyof typeof RULES)[]).filter(
  (rule): rule is HoldRule => RULES[rule] === 5,
) as [HoldRule, ...HoldRule[]];

const pinSchema = z.strictObject({
  origin: z.string(),
  network: z.string(),
  pay_to: z.string(),
  fee_payer: z.string(),
});
const iso = z.string().refine((text) => !Number.isNaN(Date.parse(text)), 'expected a time');
const units = z.string().regex(DECIMAL);

const RecordSchema: z.ZodType<ApprovalRecord> = z.strictObject({
  v: z.literal(1),
  id: z.string().regex(ID),
  kind: z.enum(['transaction', 'text']),
  rule: z.enum(HOLD_RULES),
  rail: z.string().nullable(),
  counterparty: z.string().min(1),
  pay_to: z.string().optional(),
  fee_payer: z.string().optional(),
  effect: z.enum(TEXT_EFFECTS).optional(),
  mint: z.string().nullable(),
  ceiling: units.nullable(),
  wallet: z.string().min(1),
  chain: z.string().min(1),
  created_at: iso,
  why: z.string(),
  status: z.enum(['held', 'approved', 'denied']),
  approval: z
    .strictObject({
      grant: z.string().regex(GRANT),
      ceiling: units.nullable(),
      uses: z.number().int().positive(),
      approved_at: iso,
      expires_at: iso,
      pinned: pinSchema.optional(),
    })
    .optional(),
  denied_at: iso.optional(),
});

/** How many records one intent may have had before a hold gives up finding it a new id. */
const MAX_GENERATIONS = 10_000;

/**
 * The `n`th id of an intent at its ceiling: `ap_` and 16 hex characters of a SHA-256 over the
 * kind, rule, rail, counterparty, payee, fee payer, effect, mint, ceiling, wallet and chain. The
 * same intent held at once by two signs is the same file.
 */
export function intentId(intent: ApprovalIntent, n: number = 0): string {
  const fields = [
    'agentpay-approval-v1',
    intent.kind,
    intent.rule,
    intent.rail,
    intent.counterparty,
    intent.pay_to ?? null,
    intent.fee_payer ?? null,
    intent.effect ?? null,
    intent.mint,
    unitsText(intent.ceiling),
    intent.wallet,
    intent.chain,
    n,
  ];
  return `ap_${createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 16)}`;
}

/** The fields two intents must share to be the same intent (the ceiling aside). */
function sameIntent(record: ApprovalRecord, intent: ApprovalIntent): boolean {
  return (
    record.kind === intent.kind &&
    record.rule === intent.rule &&
    record.rail === intent.rail &&
    record.counterparty === intent.counterparty &&
    record.pay_to === intent.pay_to &&
    record.fee_payer === intent.fee_payer &&
    record.effect === intent.effect &&
    record.mint === intent.mint &&
    record.wallet === intent.wallet &&
    record.chain === intent.chain
  );
}

function unitsText(amount: bigint | null): string | null {
  return amount === null ? null : amount.toString();
}

/** The approvals under one `AGENTPAY_HOME`. */
export class Approvals {
  readonly dir: string;
  private readonly home: string;
  private readonly now: () => Date;

  constructor(options: ApprovalsOptions) {
    this.home = options.home;
    this.dir = join(options.home, APPROVALS_DIR);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Records a held intent and answers its record: the one already waiting (or denied) for the same
   * intent and amount, else a new one.
   */
  hold(intent: ApprovalIntent, why: string): ApprovalRecord {
    const ceiling = unitsText(intent.ceiling);
    const waiting = (r: ApprovalRecord) =>
      sameIntent(r, intent) &&
      r.ceiling === ceiling &&
      (r.status === 'held' || r.status === 'denied');
    const same = this.records().find(waiting);
    if (same !== undefined) return same;
    // The intent's ids in turn: one taken by an approval of it that is spent or expired, or by a
    // file that does not read, leaves the next.
    for (let n = 0; n < MAX_GENERATIONS; n++) {
      const id = intentId(intent, n);
      const found = this.read(id);
      if (found !== undefined) {
        if (waiting(found)) return found;
        continue;
      }
      const record: ApprovalRecord = {
        v: 1,
        id,
        kind: intent.kind,
        rule: intent.rule,
        rail: intent.rail,
        counterparty: intent.counterparty,
        ...(intent.pay_to === undefined ? {} : { pay_to: intent.pay_to }),
        ...(intent.fee_payer === undefined ? {} : { fee_payer: intent.fee_payer }),
        ...(intent.effect === undefined ? {} : { effect: intent.effect }),
        mint: intent.mint,
        ceiling,
        wallet: intent.wallet,
        chain: intent.chain,
        created_at: this.now().toISOString(),
        why,
        status: 'held',
      };
      if (this.create(record)) return record;
      // Another sign made it first: its record is this intent's.
      const made = this.read(id);
      if (made !== undefined && waiting(made)) return made;
    }
    throw new WalletError(
      'LEDGER_UNREADABLE',
      `approvals ${this.dir}: ${MAX_GENERATIONS} records of one intent, none of them waiting`,
    );
  }

  /**
   * The approval a held intent may pass by: approved for the same intent, its ceiling at or above
   * the amount asked, not expired, a use left. Undefined when there is none.
   */
  usable(intent: ApprovalIntent): ApprovalRecord | undefined {
    const now = this.now().getTime();
    return this.records().find((r) => {
      const grant = r.approval;
      if (r.status !== 'approved' || grant === undefined || !sameIntent(r, intent)) return false;
      if (Date.parse(grant.expires_at) <= now) return false;
      if (intent.ceiling !== null) {
        if (grant.ceiling === null || intent.ceiling > BigInt(grant.ceiling)) return false;
      }
      return this.usesLeft(r.id, grant) > 0;
    });
  }

  /**
   * Spends one use of `id`'s approval, when the signature it let through is made. False when its
   * uses are gone (another sign took the last), when it expired, or when it is not approved.
   */
  spend(id: string): boolean {
    const record = this.read(id);
    const grant = record?.approval;
    if (record?.status !== 'approved' || grant === undefined) return false;
    if (Date.parse(grant.expires_at) <= this.now().getTime()) return false;
    for (let n = 1; n <= grant.uses; n++) {
      let fd: number;
      try {
        fd = openSync(this.useFile(id, grant.grant, n), 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw this.unwritable(error);
      }
      try {
        writeSync(fd, `${this.now().toISOString()}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    }
    return false;
  }

  /**
   * The owner approves `id`: for `ttl` (default 15 minutes), `uses` signatures (default 1), each
   * asking at most `ceiling` (default the amount the hold asked). Approving an x402 origin also
   * pins it in the policy with the payee and fee payer the hold named. Approving again replaces
   * the approval and its count. An unknown id, or options that do not fit, are `USAGE`.
   */
  approve(id: string, options: ApproveOptions = {}): ApprovalEntry {
    const record = this.mustRead(id);
    const ttl = options.ttl ?? APPROVAL_TTL_MS;
    const uses = options.uses ?? 1;
    if (!Number.isSafeInteger(ttl) || ttl <= 0) {
      throw new WalletError('USAGE', 'the ttl must be a positive whole number of milliseconds');
    }
    if (!Number.isSafeInteger(uses) || uses < 1) {
      throw new WalletError('USAGE', 'uses must be a whole number of at least 1');
    }
    if (options.ceiling !== undefined && record.ceiling === null) {
      throw new WalletError('USAGE', 'this approval asks no amount, so it takes no ceiling');
    }
    if (options.ceiling !== undefined && options.ceiling < 0n) {
      throw new WalletError('USAGE', 'the ceiling must not be negative');
    }
    let pinned: X402OriginPin | undefined;
    if (record.rule === 'x402_origin_unlisted') {
      if (record.pay_to === undefined || record.fee_payer === undefined) {
        throw new WalletError('USAGE', 'this approval names no payee and fee payer to pin');
      }
      pinned = {
        origin: record.counterparty,
        network: record.chain,
        pay_to: record.pay_to,
        fee_payer: record.fee_payer,
      };
      pinX402Origin(this.home, pinned);
    }
    const at = this.now();
    const approved: ApprovalRecord = {
      ...record,
      status: 'approved',
      approval: {
        grant: randomBytes(8).toString('hex'),
        ceiling: options.ceiling === undefined ? record.ceiling : options.ceiling.toString(),
        uses,
        approved_at: at.toISOString(),
        expires_at: new Date(at.getTime() + ttl).toISOString(),
        ...(pinned === undefined ? {} : { pinned }),
      },
    };
    delete approved.denied_at;
    this.write(approved);
    return this.entryOf(approved);
  }

  /** The owner denies `id`: it never passes, and the same intent held again answers it. */
  deny(id: string): ApprovalEntry {
    const record = this.mustRead(id);
    const denied: ApprovalRecord = {
      ...record,
      status: 'denied',
      denied_at: this.now().toISOString(),
    };
    delete denied.approval;
    this.write(denied);
    return this.entryOf(denied);
  }

  /** Every record, oldest first, with what it is now and the uses left. */
  list(): ApprovalEntry[] {
    return this.records()
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .map((record) => this.entryOf(record));
  }

  /**
   * The x402 pins approvals wrote on `chain`, whatever has happened to the approvals since: a
   * quote from one of their origins with other keys than the policy pins is held again.
   */
  pins(chain: string): X402OriginPin[] {
    return this.records().flatMap((r) =>
      r.approval?.pinned !== undefined && r.approval.pinned.network === chain
        ? [r.approval.pinned]
        : [],
    );
  }

  private entryOf(record: ApprovalRecord): ApprovalEntry {
    const grant = record.approval;
    if (record.status !== 'approved' || grant === undefined) {
      return { ...record, state: record.status, uses_left: null };
    }
    const left = this.usesLeft(record.id, grant);
    const expired = Date.parse(grant.expires_at) <= this.now().getTime();
    return {
      ...record,
      state: left === 0 ? 'spent' : expired ? 'expired' : 'approved',
      uses_left: left,
    };
  }

  private usesLeft(id: string, grant: ApprovalGrant): number {
    const prefix = `${id}.${grant.grant}.`;
    const used = this.names().filter((name) => name.startsWith(prefix) && name.endsWith('.use'));
    return Math.max(0, grant.uses - used.length);
  }

  private useFile(id: string, grant: string, n: number): string {
    return join(this.dir, `${id}.${grant}.${n}.use`);
  }

  private names(): string[] {
    try {
      return readdirSync(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new WalletError(
        'LEDGER_UNREADABLE',
        `approvals ${this.dir}: ${(error as Error).message}`,
      );
    }
  }

  /** Every record that reads; one that does not is skipped, so it never grants anything. */
  private records(): ApprovalRecord[] {
    return this.names()
      .filter((name) => name.endsWith('.json') && ID.test(name.slice(0, -'.json'.length)))
      .flatMap((name) => {
        const record = this.read(name.slice(0, -'.json'.length));
        return record === undefined ? [] : [record];
      });
  }

  private read(id: string): ApprovalRecord | undefined {
    if (!ID.test(id)) return undefined;
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8'));
    } catch {
      return undefined;
    }
    const parsed = RecordSchema.safeParse(json);
    return parsed.success && parsed.data.id === id ? parsed.data : undefined;
  }

  private mustRead(id: string): ApprovalRecord {
    const record = this.read(id);
    if (record === undefined) {
      throw new WalletError(
        'USAGE',
        `that id is no approval in ${this.dir}: agentpay approvals list names the ids`,
      );
    }
    return record;
  }

  /**
   * Makes `<id>.json` only when there is none (a link of a fully written file, mode 0600): false
   * when another writer made it first.
   */
  private create(record: ApprovalRecord): boolean {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, `${record.id}.json`);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      linkSync(tmp, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw this.unwritable(error);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // Never written.
      }
    }
  }

  /** Replaces `<id>.json` in one rename (mode 0600, the directory 0700). */
  private write(record: ApprovalRecord): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, `${record.id}.json`);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // Renamed already, or never written.
      }
      throw this.unwritable(error);
    }
  }

  private unwritable(error: unknown): WalletError {
    return new WalletError(
      'LEDGER_UNREADABLE',
      `approvals ${this.dir}: ${(error as Error).message}`,
    );
  }
}

/**
 * Records a held intent and answers its id, for a signing operation's exit 5; undefined when the
 * approvals directory cannot be read or written (the hold is still answered, with no id).
 */
export function recordHold(
  approvals: Pick<Approvals, 'hold'>,
  intent: ApprovalIntent,
  why: string,
): string | undefined {
  try {
    return approvals.hold(intent, why).id;
  } catch (error) {
    if (error instanceof WalletError) return undefined;
    throw error;
  }
}

/**
 * A hold's `why` with its approval id: the approval is the wallet owner's, given
 * in a terminal; nothing here tells the caller to give it.
 */
export function withApprovalId(why: string, id: string): string {
  return `${why} (approval ${id}: the wallet's owner alone can grant it, in a terminal)`;
}
