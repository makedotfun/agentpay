import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AgentpayError, ErrorCode } from '@agentpay/core';
import {
  type HeldLock,
  type LockRule,
  refusalOf,
  tryFileLock,
} from '@agentpay/telemetry/file-lock';
import { formatUnits } from 'viem';
import { WalletError } from './api.ts';
import { waitOutside } from './sync-wait.ts';

export const DAY_MS = 86_400_000;

/**
 * A ledger lock this old is a hung or dead holder's, when its holder cannot be asked: it names no
 * pid yet, or another host's or another pid namespace's. Holding it is one read and one write. A
 * lock naming a process of this host is judged by whether that process runs (`LEDGER_LOCK_RULE`).
 */
const LOCK_STALE_MS = 10_000;
/**
 * How long a take waits for the ledger lock before it is refused, naming the lock and its holder.
 * Under 10 s: a caller that gives a signature 10 s must read this refusal, which says what holds
 * the lock and what to remove, and not only its own timeout. So the wait no longer outlasts
 * `LOCK_STALE_MS`: a lock judged by its age that is under 2 s old when a wait begins is refused
 * once, and is broken at the next try.
 */
export const LEDGER_LOCK_WAIT_MS = 8_000;
const LOCK_POLL_MS = 5;
const NAP = new Int32Array(new SharedArrayBuffer(4));

/** Where a transaction this wallet pays the fee of can still land, until its blockhash expires. */
export interface Landing {
  /** The fee payer's signature: the transaction id. */
  signature: string;
  /** The last block height at which its blockhash is valid. */
  lastValidBlockHeight: bigint;
}

/**
 * A self-paid transaction still counted, with what decides whether it can still land and where the
 * owner's node must show it never did: its signer's finalized history from `slot`, read on its own
 * chain.
 */
export interface Lapsing extends Landing {
  paymentId: string;
  /** The wallet that signed it: the transaction lands in that address's history or nowhere. */
  signer: string;
  /** The finalized slot read before it was signed: it can land only in a later one. */
  slot: bigint;
}

/**
 * Where a signed Solana transaction is looked for once its blockhash lapses: what frees a
 * sponsored one, whose id is another key's signature the wallet never sees.
 */
export interface SpendLapse {
  /** The chain it was signed for (CAIP-2). */
  chain: string;
  /** The wallet that signed it: the transaction lands in that address's history or nowhere. */
  signer: string;
  /** The message's recent blockhash. */
  blockhash: string;
  /** The finalized slot read before it was signed: it can land only in a later one. */
  slot: bigint;
  /**
   * The block height at `processed` read before it was signed: any blockhash it carries was
   * produced at or before it, so it cannot land after `signedHeight + 150`. A spend recorded
   * without it (by an older wallet) is never offered for release: it counts its 24 h.
   */
  signedHeight?: bigint;
}

/** A sponsored transaction still counted, with where to look for it. */
export interface SponsoredLapsing extends SpendLapse {
  paymentId: string;
  /** Unix milliseconds it was counted at. */
  at: number;
  signedHeight: bigint;
}

/** What one signed transaction counts against the day. */
export interface TransactionSpend {
  /** USDC units out. */
  amount: bigint;
  /** USDC units: this one's per-call cap, null for none. Default: the window's. */
  perCall?: bigint | null;
  /** Lamports this wallet pays itself (its fee as the fee payer), against the self-fee day cap. */
  lamports?: bigint;
  /**
   * The payment goes to an x402 origin the policy does not list: `amount` counts against the
   * unlisted allowance's day (`unlistedPerDay`) as well as the caps.
   */
  unlisted?: boolean;
  /**
   * Lamports this wallet pays beyond network fees (rent it funds, a System transfer a program
   * takes), against the daily SOL cap (`solPerDayLamports`).
   */
  solLamports?: bigint;
  /**
   * Base units out of mints other than the chain's USDC, each against its own mint's caps
   * (`mintCaps`); never against the USDC caps. A mint with no cap is refused.
   */
  tokens?: readonly MintSpend[];
  /**
   * A Solana transaction's blockhash, signer, chain and signing slot. Recorded
   * with the spend; with no signature marked by `selfPaid`, it is a sponsored spend `sponsoredLapsing`
   * offers once it may have lapsed; marked, a self-paid one `lapsed` offers on its chain only.
   * Absent, the spend counts its 24 h, marked by `selfPaid` or not, since no chain is named to
   * read it on.
   */
  lapse?: SpendLapse;
}

/** Base units of one mint other than the chain's USDC. */
export interface MintSpend {
  mint: string;
  amount: bigint;
}

/** One mint's caps in its base units: a transaction's, and any rolling 24 h's. */
export interface MintCaps {
  perCall: bigint;
  perDay: bigint;
}

interface Entry {
  paymentId: string;
  amount: bigint;
  /** Unix milliseconds. */
  at: number;
  /** Unix seconds from which it no longer counts, if sooner than 24 h after `at`. */
  until?: number;
}

interface Spend extends Entry {
  signature?: string;
  lastValidBlockHeight?: bigint;
  lapse?: SpendLapse;
  /** Its message was found on chain: it is never offered for release again. */
  landed?: true;
}

interface Ledger {
  /** USDC units. */
  spends: Spend[];
  /** Self-paid lamports, under the id of the spend they came with. */
  lamports: Entry[];
  /** USDC units paid to x402 origins the policy does not list, under the id of their spend. */
  unlisted: Entry[];
  /** Lamports paid beyond network fees, under the id of their spend. */
  sol: Entry[];
  /** Base units of mints other than the chain's USDC, under the id of their spend. */
  tokens: MintEntry[];
  /**
   * The highest finalized block height a release read, by chain: a node that
   * answers a lower one is behind, or another chain, and frees nothing.
   */
  heights: Record<string, bigint>;
}

interface MintEntry extends Entry {
  mint: string;
}

interface EntryFile {
  paymentId: string;
  amount: string;
  at: number;
  until?: number;
}

/** A spend's `lapse` as the file holds it; a reader that frees no sponsored spend ignores it. */
interface LapseFile {
  chain: string;
  signer: string;
  blockhash: string;
  slot: string;
  /** Absent in a spend written before spends recorded their signing height. */
  signedHeight?: string;
}

/**
 * The ledger as the file holds it. Every member a reader of this release knows is named here (and
 * in `FILE_MEMBERS`). A file holding a member it does not know, at its top, on a spend, on an
 * entry or in a spend's `lapse`, or a format `v` above 1, was written by a newer wallet whose
 * limits this one cannot count: rewriting it without that member would hand out budget. It is
 * refused (`NewerLedger`, `LEDGER_UNREADABLE`) for every use and never rewritten.
 */
interface SpendFile {
  v: 1;
  /**
   * A spend written before spends had an `until` has none, and counts its whole 24 h. One written
   * before sponsored spends were released has no `lapse` and no `landed`, and is never offered as
   * sponsored.
   */
  spends: (EntryFile & {
    signature?: string;
    lastValidBlockHeight?: string;
    lapse?: LapseFile;
    landed?: true;
  })[];
  /** Absent before the self-fee counter, and while it holds nothing. */
  lamports?: EntryFile[];
  /** Absent before the unlisted-origin counter, and while it holds nothing. */
  unlisted?: EntryFile[];
  /** Absent before the daily SOL counter, and while it holds nothing. */
  sol?: EntryFile[];
  /** Absent before the per-mint counters, and while they hold nothing. */
  tokens?: (EntryFile & { mint: string })[];
  /** Absent before releases recorded finalized heights, and until a release read one. */
  heights?: Record<string, string>;
}

export interface SpendWindowOptions {
  /** USDC units; null for no per-payment limit (nobody wrote one). */
  perCall: bigint | null;
  /** USDC units, over any rolling 24 h; null for no daily limit. */
  perDay: bigint | null;
  /**
   * Lamports this wallet may pay itself in fees over any rolling 24 h; null for no daily limit
   * (the owner wrote no `self_fee_lamports_per_day`). Default 0.
   */
  selfFeeLamportsPerDay?: bigint | null;
  /**
   * USDC units x402 origins the policy does not list may take over any rolling 24 h
   * (`x402.unlisted_per_day_usdc`, as the gate's policy holds it). Default 0.
   */
  unlistedPerDay?: bigint;
  /**
   * Lamports this wallet may pay beyond network fees over any rolling 24 h
   * (`solana.sol_per_day_lamports`). Default 0.
   */
  solPerDayLamports?: bigint;
  /**
   * Caps on mints other than the chain's USDC, by mint (`solana.mint_caps.<chain>`). Default none,
   * so any such mint is refused.
   */
  mintCaps?: Readonly<Record<string, MintCaps>>;
  /** Where spends outlive the process; absent keeps them in memory. */
  file?: string;
  /** Unix milliseconds. */
  now?: () => number;
  /**
   * How a payment over the USDC limits is told: who set them, in which file, then
   * {@link usdcOverText}. Absent, the numbers alone.
   */
  limits?: (over: UsdcOver) => string;
  /**
   * How long a take waits for the ledger lock before it is refused, in whole milliseconds above 0
   * and at most `LEDGER_LOCK_WAIT_MS`, the default. Only shorter: a test proves the refusal and the
   * stale-break inside the wait without waiting the whole deadline. No policy field, environment
   * variable or flag sets it.
   */
  lockWaitMs?: number;
}

/**
 * A USDC payment over a window's limits: the amount, and every limit it is over, so
 * one answer names them all and the owner raises each in one go. A limit nobody set is null, and
 * a payment is never over it.
 */
export interface UsdcOver {
  /** USDC units asked. */
  amount: bigint;
  /** The per-payment limit, and whether the amount is above it. */
  perCall: bigint | null;
  overCall: boolean;
  /** What is left of the daily limit, that limit, and whether the amount is above what is left. */
  left: bigint | null;
  perDay: bigint | null;
  overDay: boolean;
  /** When room for it frees, as a tail (`; room for it frees by …`); empty when it never does. */
  room: string;
}

/**
 * The amount and every USDC limit it is over, with their numbers: `this wallet would send $101.71,
 * above the per-payment limit $25 and above the $100 left of the daily limit $100`. The one text
 * every USDC limit refusal ends with; no command, no JSON, no variable.
 */
export function usdcOverText(over: UsdcOver): string {
  const above: string[] = [];
  if (over.overCall && over.perCall !== null) {
    above.push(`above the per-payment limit ${usd(over.perCall)}`);
  }
  if (over.overDay && over.left !== null && over.perDay !== null) {
    above.push(`above the ${usd(over.left)} left of the daily limit ${usd(over.perDay)}`);
  }
  return `this wallet would send ${usd(over.amount)}, ${above.join(' and ')}${over.room}`;
}

/** BUDGET_EXCEEDED for a USDC payment over the window's limits, with its numbers (`over`). */
export class UsdcLimitsError extends AgentpayError {
  readonly over: UsdcOver;
  constructor(over: UsdcOver, detail: string) {
    super(ErrorCode.BUDGET_EXCEEDED, detail);
    this.name = 'UsdcLimitsError';
    this.over = over;
  }
}

/**
 * The one budget for Base and Solana, across calls, processes and restarts: each payment's amount
 * counts once (by payment id), escrow never does. A second counter holds the lamports the wallet
 * pays itself in fees, and a third the USDC paid to x402 origins the policy does not list, which
 * count against the caps and against their own day as well. Two more count what a cap names and
 * nothing else: the lamports the wallet pays beyond network fees, against the daily SOL
 * cap, and each mint other than the chain's USDC against its own caps, never the USDC ones.
 * A limit nobody set (null) refuses nothing, and the window still counts every
 * spend against it, so a limit written later counts what was already spent that day.
 * Every change re-reads and rewrites the file holding `<file>.lock`, so
 * everything on the same ledger shares one window: `reserve` checks and counts in one step none of
 * them can interleave with, where `check` alone only reads.
 */
export class SpendWindow {
  readonly perCall: bigint | null;
  readonly perDay: bigint | null;
  readonly selfFeeLamportsPerDay: bigint | null;
  readonly unlistedPerDay: bigint;
  readonly solPerDayLamports: bigint;
  readonly mintCaps: Readonly<Record<string, MintCaps>>;
  /** How long a take waits for the ledger lock before it is refused (`lockWaitMs`). */
  readonly lockWaitMs: number;
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly limits: (over: UsdcOver) => string;
  private memory: Ledger = emptyLedger();

  constructor(options: SpendWindowOptions) {
    this.perCall = options.perCall;
    this.perDay = options.perDay;
    this.selfFeeLamportsPerDay =
      options.selfFeeLamportsPerDay === undefined ? 0n : options.selfFeeLamportsPerDay;
    this.unlistedPerDay = options.unlistedPerDay ?? 0n;
    this.solPerDayLamports = options.solPerDayLamports ?? 0n;
    this.mintCaps = options.mintCaps ?? {};
    const wait = options.lockWaitMs ?? LEDGER_LOCK_WAIT_MS;
    if (!Number.isInteger(wait) || wait <= 0 || wait > LEDGER_LOCK_WAIT_MS) {
      throw new RangeError(
        `lockWaitMs ${wait} is no whole number of milliseconds from 1 to ${LEDGER_LOCK_WAIT_MS}`,
      );
    }
    this.lockWaitMs = wait;
    this.file = options.file;
    this.now = options.now ?? Date.now;
    this.limits = options.limits ?? usdcOverText;
  }

  /** USDC units left of the rolling 24 h, or null with no daily limit. */
  left(): bigint | null {
    return limitLeft(this.recent().spends, this.perDay);
  }

  /** Lamports left of the rolling 24 h's self-fee cap, or null with no such cap. */
  lamportsLeft(): bigint | null {
    return limitLeft(this.recent().lamports, this.selfFeeLamportsPerDay);
  }

  /** USDC units left of the rolling 24 h's unlisted x402 allowance. */
  unlistedLeft(): bigint {
    return leftOf(this.recent().unlisted, this.unlistedPerDay);
  }

  /** Lamports left of the rolling 24 h's cap on SOL paid beyond network fees. */
  solLeft(): bigint {
    return leftOf(this.recent().sol, this.solPerDayLamports);
  }

  /** Base units of `mint` left of its rolling 24 h cap; 0 for a mint with no cap. */
  mintLeft(mint: string): bigint {
    const caps = this.capsOf(mint);
    return caps === undefined ? 0n : leftOf(mintEntries(this.recent(), mint), caps.perDay);
  }

  /**
   * When room for `amount` USDC units frees as what is counted ages out of its 24 h, or null when
   * it fits now, never fits (above the daily budget itself) or there is no daily limit. A sponsored
   * spend found never landed frees room sooner.
   */
  roomAt(amount: bigint): Date | null {
    if (this.perDay === null) return null;
    const spends = this.recent().spends;
    if (amount <= leftOf(spends, this.perDay)) return null;
    const at = roomAt(spends, this.perDay, amount);
    return at === null ? null : new Date(at);
  }

  has(paymentId: string): boolean {
    return holds(this.recent(), paymentId);
  }

  /**
   * Throws BUDGET_EXCEEDED for a payment above the per-call cap or what the day has left, each
   * where it is set.
   */
  check(amount: bigint, perCall: bigint | null = this.perCall): void {
    this.refuse(amount, perCall, this.recent().spends);
  }

  /**
   * Counts a payment before it is signed, if the budget allows it (else BUDGET_EXCEEDED, nothing
   * counted). False for a payment id already counted, which is left as it was.
   */
  reserve(paymentId: string, amount: bigint, perCall: bigint | null = this.perCall): boolean {
    return this.reserveTransaction(paymentId, { amount, perCall });
  }

  /**
   * Counts a transaction before it is signed: its USDC out, the lamports it pays itself and, for
   * an unlisted x402 origin, its USDC against that allowance too, the lamports it pays beyond
   * network fees against the daily SOL cap, and each other mint's base units against that mint's
   * caps, all or none (BUDGET_EXCEEDED, nothing counted; a daily cap's refusal says by when room
   * for it frees). False for an id already counted, left as it was: identical message bytes, under
   * one id, count once. It counts for 24 h, landed or not, unless it is released. Its `lapse`, when
   * given, is recorded with it.
   */
  reserveTransaction(paymentId: string, spend: TransactionSpend): boolean {
    const lamports = spend.lamports ?? 0n;
    const unlisted = spend.unlisted === true;
    const sol = spend.solLamports ?? 0n;
    const tokens = mintTotals(spend.tokens ?? []);
    return this.locked(() => {
      const ledger = this.recent();
      if (holds(ledger, paymentId)) return false;
      this.refuse(
        spend.amount,
        spend.perCall === undefined ? this.perCall : spend.perCall,
        ledger.spends,
      );
      this.refuseLamports(lamports, ledger.lamports);
      this.refuseSol(sol, ledger.sol);
      if (unlisted) this.refuseUnlisted(spend.amount, ledger.unlisted);
      for (const [mint, amount] of tokens) this.refuseMint(mint, amount, ledger);
      const at = this.now();
      const lapse = spend.lapse === undefined ? {} : { lapse: { ...spend.lapse } };
      ledger.spends.push({ paymentId, amount: spend.amount, at, ...lapse });
      if (lamports > 0n) ledger.lamports.push({ paymentId, amount: lamports, at });
      if (unlisted && spend.amount > 0n) {
        ledger.unlisted.push({ paymentId, amount: spend.amount, at });
      }
      if (sol > 0n) ledger.sol.push({ paymentId, amount: sol, at });
      for (const [mint, amount] of tokens) {
        if (amount > 0n) ledger.tokens.push({ paymentId, mint, amount, at });
      }
      this.save(ledger);
      return true;
    });
  }

  /**
   * Marks a counted transaction this wallet is the fee payer of with its signature and the last
   * block height its blockhash is valid at, so `lapsed` can offer it for release on the chain its
   * `lapse` names. False when the id no longer counts. A transaction another key pays the fee of is
   * never marked: its 24 h stands.
   */
  selfPaid(paymentId: string, landing: Landing): boolean {
    return this.locked(() => {
      const ledger = this.recent();
      const spend = ledger.spends.find((each) => each.paymentId === paymentId);
      if (spend === undefined) return false;
      spend.signature = landing.signature;
      spend.lastValidBlockHeight = landing.lastValidBlockHeight;
      this.save(ledger);
      return true;
    });
  }

  /**
   * The marked transactions signed on `chain` and still counted whose blockhash is no longer valid
   * at `blockHeight`, a finalized height read on `chain`. A spend recorded for
   * another chain is never offered, since another chain's height says nothing about where it can
   * land and its node finds none of its signatures; one recorded with no chain (no `lapse`) is
   * never offered either: it counts its 24 h. Each one offered whose signature the chain does not
   * find, and whose message the owner's node's finalized history of its signer from its slot on
   * proves never landed, can never land: `release` it. Read the block height before the signature
   * statuses, so a transaction found missing was already past landing.
   */
  lapsed(chain: string, blockHeight: bigint): Lapsing[] {
    const lapsing: Lapsing[] = [];
    for (const spend of this.recent().spends) {
      const { signature, lastValidBlockHeight, lapse } = spend;
      if (signature === undefined || lastValidBlockHeight === undefined) continue;
      if (lapse === undefined || lapse.chain !== chain) continue;
      if (blockHeight > lastValidBlockHeight) {
        lapsing.push({
          paymentId: spend.paymentId,
          signature,
          lastValidBlockHeight,
          signer: lapse.signer,
          slot: lapse.slot,
        });
      }
    }
    return lapsing;
  }

  /**
   * The sponsored transactions still counted, oldest first, at most `limit`. A
   * sponsored one is a spend recorded with its `lapse` and no signature: another key paid its fee,
   * so its id is a signature this wallet never sees. One found landed is never offered again, and
   * neither is a spend written with no `lapse`, nor one whose lapse has no `signedHeight` (both
   * from an older wallet): those count their 24 h. Each one whose bound the
   * finalized height passed, whose blockhash no longer lands and whose message the signer's history
   * from its slot on does not hold can never land: `release` it. One found there: `landed`. Each
   * one is read only on the chain its `lapse` names, so a spend is never offered
   * without one.
   */
  sponsoredLapsing(limit: number): SponsoredLapsing[] {
    return this.recent()
      .spends.filter((spend) => spend.signature === undefined && spend.landed !== true)
      .flatMap((spend) => {
        const lapse = spend.lapse;
        if (lapse === undefined || lapse.signedHeight === undefined) return [];
        return [
          {
            paymentId: spend.paymentId,
            at: spend.at,
            ...lapse,
            signedHeight: lapse.signedHeight,
          },
        ];
      })
      .sort((a, b) => a.at - b.at)
      .slice(0, Math.max(0, limit));
  }

  /**
   * Marks a counted spend as found on chain, so `sponsoredLapsing` never offers it again: it
   * counts its whole 24 h. False when the id no longer counts.
   */
  landed(paymentId: string): boolean {
    return this.locked(() => {
      const ledger = this.recent();
      const spend = ledger.spends.find((each) => each.paymentId === paymentId);
      if (spend === undefined) return false;
      spend.landed = true;
      this.save(ledger);
      return true;
    });
  }

  /**
   * Records `height`, a finalized block height read on `chain`, and answers whether
   * a release may trust it: false when a higher one was read before (the node is behind, or serves
   * another chain), and nothing is freed on it then.
   */
  finalizedHeightSeen(chain: string, height: bigint): boolean {
    return this.locked(() => {
      const ledger = this.load();
      const seen = ledger.heights[chain];
      if (seen !== undefined && height < seen) return false;
      if (seen === height) return true;
      ledger.heights[chain] = height;
      this.save(ledger);
      return true;
    });
  }

  /**
   * Uncounts a payment that can never settle: a reservation never signed, a self-paid transaction
   * `lapsed` offers that the chain does not hold, or a sponsored one `sponsoredLapsing` offers that
   * provably never landed. Its lamports, its unlisted allowance, its SOL beyond fees and its other
   * mints go with it.
   */
  release(paymentId: string): void {
    this.locked(() => {
      const ledger = this.recent();
      const kept: Ledger = {
        heights: ledger.heights,
        spends: ledger.spends.filter((spend) => spend.paymentId !== paymentId),
        lamports: ledger.lamports.filter((entry) => entry.paymentId !== paymentId),
        unlisted: ledger.unlisted.filter((entry) => entry.paymentId !== paymentId),
        sol: ledger.sol.filter((entry) => entry.paymentId !== paymentId),
        tokens: ledger.tokens.filter((entry) => entry.paymentId !== paymentId),
      };
      if (
        kept.spends.length !== ledger.spends.length ||
        kept.lamports.length !== ledger.lamports.length ||
        kept.unlisted.length !== ledger.unlisted.length ||
        kept.sol.length !== ledger.sol.length ||
        kept.tokens.length !== ledger.tokens.length
      ) {
        this.save(kept);
      }
    });
  }

  /**
   * Counts a signed payment; a payment id already counted is not counted again, and is left as it
   * was. With `until` (unix seconds: from then on what it counts can no longer settle), it counts
   * only until then, if that is sooner than its 24 h end; one already passed counts nothing.
   */
  record(paymentId: string, amount: bigint, until?: number): void {
    this.locked(() => {
      const ledger = this.recent();
      if (holds(ledger, paymentId)) return;
      const at = this.now();
      const spend: Spend = { paymentId, amount, at, ...(until === undefined ? {} : { until }) };
      if (!counts(spend, at)) return;
      ledger.spends.push(spend);
      this.save(ledger);
    });
  }

  /**
   * One refusal naming every USDC limit the amount is over, with its numbers; a limit
   * nobody set (null) is never one of them.
   */
  private refuse(amount: bigint, perCall: bigint | null, spends: Entry[]): void {
    const left = limitLeft(spends, this.perDay);
    const overCall = perCall !== null && amount > perCall;
    const overDay = left !== null && amount > left;
    if (!overCall && !overDay) return;
    const over: UsdcOver = {
      amount,
      perCall,
      overCall,
      left,
      perDay: this.perDay,
      overDay,
      room: overDay && this.perDay !== null ? roomText(spends, this.perDay, amount) : '',
    };
    throw new UsdcLimitsError(over, this.limits(over));
  }

  /** The self-paid fee against its daily allowance, where the owner set one. */
  private refuseLamports(lamports: bigint, entries: Entry[]): void {
    const allowance = this.selfFeeLamportsPerDay;
    if (allowance === null) return;
    const left = leftOf(entries, allowance);
    if (lamports > left) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${lamports} lamports of fees are above the ${left} left of the daily self-paid fee ` +
          `budget ${allowance} lamports (self_fee_lamports_per_day)` +
          roomText(entries, allowance, lamports),
      );
    }
  }

  private refuseUnlisted(amount: bigint, entries: Entry[]): void {
    const left = leftOf(entries, this.unlistedPerDay);
    if (amount > left) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${usd(amount)} to an x402 origin the policy does not list is above the ${usd(left)} left ` +
          `of the daily unlisted allowance ${usd(this.unlistedPerDay)} (x402.unlisted_per_day_usdc)` +
          roomText(entries, this.unlistedPerDay, amount),
      );
    }
  }

  private refuseSol(lamports: bigint, entries: Entry[]): void {
    const left = leftOf(entries, this.solPerDayLamports);
    if (lamports > left) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${lamports} lamports paid beyond network fees are above the ${left} left of the daily ` +
          `SOL budget ${this.solPerDayLamports} lamports (sol_per_day_lamports)` +
          roomText(entries, this.solPerDayLamports, lamports),
      );
    }
  }

  private refuseMint(mint: string, amount: bigint, ledger: Ledger): void {
    const caps = this.capsOf(mint);
    if (caps === undefined) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${amount} base units of ${mint} count against no cap: the policy's mint_caps names none ` +
          'for it',
      );
    }
    if (amount > caps.perCall) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${amount} base units of ${mint} are above its per-transaction cap ${caps.perCall} ` +
          '(mint_caps)',
      );
    }
    const entries = mintEntries(ledger, mint);
    const left = leftOf(entries, caps.perDay);
    if (amount > left) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${amount} base units of ${mint} are above the ${left} left of its daily cap ` +
          `${caps.perDay} (mint_caps)${roomText(entries, caps.perDay, amount)}`,
      );
    }
  }

  private capsOf(mint: string): MintCaps | undefined {
    return Object.hasOwn(this.mintCaps, mint) ? this.mintCaps[mint] : undefined;
  }

  private locked<T>(task: () => T): T {
    return this.file === undefined ? task() : withLock(this.file, this.lockWaitMs, task);
  }

  private recent(): Ledger {
    const now = this.now();
    const ledger = this.load();
    return {
      heights: ledger.heights,
      spends: ledger.spends.filter((spend) => counts(spend, now)),
      lamports: ledger.lamports.filter((entry) => counts(entry, now)),
      unlisted: ledger.unlisted.filter((entry) => counts(entry, now)),
      sol: ledger.sol.filter((entry) => counts(entry, now)),
      tokens: ledger.tokens.filter((entry) => counts(entry, now)),
    };
  }

  private load(): Ledger {
    if (this.file === undefined) {
      return {
        heights: { ...this.memory.heights },
        spends: this.memory.spends.map((spend) => ({ ...spend })),
        lamports: [...this.memory.lamports],
        unlisted: [...this.memory.unlisted],
        sol: [...this.memory.sol],
        tokens: [...this.memory.tokens],
      };
    }
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyLedger();
      }
      throw new WalletError(
        'LEDGER_UNREADABLE',
        `budget ledger ${this.file}: ${(error as Error).message}`,
      );
    }
    try {
      return parse(text);
    } catch (error) {
      if (error instanceof NewerLedger) {
        throw new WalletError(
          'LEDGER_UNREADABLE',
          `budget ledger ${this.file} is unreadable to this agentpay: a newer agentpay wrote it ` +
            `(${error.message}), whose limits this one cannot count; nothing is paid against it, ` +
            'and it is left as it is, until this agentpay is updated',
        );
      }
      // Starting over would hand out a fresh daily budget: refuse instead.
      throw new WalletError(
        'LEDGER_UNREADABLE',
        `budget ledger ${this.file} is unreadable (${(error as Error).message}); nothing is paid ` +
          'until it is repaired or removed',
      );
    }
  }

  private save(ledger: Ledger): void {
    if (this.file === undefined) {
      this.memory = ledger;
      return;
    }
    const body: SpendFile = {
      v: 1,
      spends: ledger.spends.map(({ amount, lastValidBlockHeight, lapse, ...spend }) => ({
        ...spend,
        amount: amount.toString(),
        ...(lastValidBlockHeight === undefined
          ? {}
          : { lastValidBlockHeight: lastValidBlockHeight.toString() }),
        ...(lapse === undefined ? {} : { lapse: lapseFileOf(lapse) }),
      })),
      ...(ledger.lamports.length === 0 ? {} : { lamports: ledger.lamports.map(entryFileOf) }),
      ...(ledger.unlisted.length === 0 ? {} : { unlisted: ledger.unlisted.map(entryFileOf) }),
      ...(ledger.sol.length === 0 ? {} : { sol: ledger.sol.map(entryFileOf) }),
      ...(ledger.tokens.length === 0
        ? {}
        : { tokens: ledger.tokens.map((entry) => ({ ...entryFileOf(entry), mint: entry.mint })) }),
      ...(Object.keys(ledger.heights).length === 0
        ? {}
        : {
            heights: Object.fromEntries(
              Object.entries(ledger.heights).map(([chain, height]) => [chain, height.toString()]),
            ),
          }),
    };
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** USDC units as dollars, for messages and tool output. */
export function usd(units: bigint): string {
  return `$${formatUnits(units, 6)}`;
}

function leftOf(entries: Entry[], perDay: bigint): bigint {
  const spent = entries.reduce((sum, entry) => sum + entry.amount, 0n);
  return spent >= perDay ? 0n : perDay - spent;
}

/** What is left of a daily limit, or null where there is none. */
function limitLeft(entries: Entry[], perDay: bigint | null): bigint | null {
  return perDay === null ? null : leftOf(entries, perDay);
}

function holds(ledger: Ledger, paymentId: string): boolean {
  return (
    ledger.spends.some((spend) => spend.paymentId === paymentId) ||
    ledger.lamports.some((entry) => entry.paymentId === paymentId)
  );
}

/** Whether `entry` counts at unix ms `now`: for 24 h after its `at`, and before its `until`. */
function counts(entry: Entry, now: number): boolean {
  return entry.at > now - DAY_MS && (entry.until === undefined || entry.until * 1000 > now);
}

/** The members a reader of this release knows, by where they sit in the file. */
const FILE_MEMBERS = {
  top: new Set(['v', 'spends', 'lamports', 'unlisted', 'sol', 'tokens', 'heights']),
  spend: new Set([
    'paymentId',
    'amount',
    'at',
    'until',
    'signature',
    'lastValidBlockHeight',
    'lapse',
    'landed',
  ]),
  entry: new Set(['paymentId', 'amount', 'at', 'until']),
  token: new Set(['paymentId', 'amount', 'at', 'until', 'mint']),
  lapse: new Set(['chain', 'signer', 'blockhash', 'slot', 'signedHeight']),
} as const;

/** A ledger a newer wallet wrote: its message says what in it this reader does not know. */
class NewerLedger extends Error {}

/** Throws `NewerLedger` when `value`, an object, holds a member `known` does not name. */
function onlyKnown(value: unknown, known: ReadonlySet<string>, where: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const unknown = Object.keys(value).find((member) => !known.has(member));
  if (unknown !== undefined) {
    throw new NewerLedger(
      `it holds ${JSON.stringify(unknown)} ${where}, which this one does not know`,
    );
  }
}

/**
 * Refuses a file a newer wallet wrote, before anything of it is read: a format above this one's,
 * or a member this reader does not know anywhere a member is read (`FILE_MEMBERS`).
 */
function refuseNewer(parsed: unknown): void {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const file = parsed as Record<string, unknown>;
  if (typeof file.v === 'number' && Number.isSafeInteger(file.v) && file.v > 1) {
    throw new NewerLedger(`it is format ${file.v}; this one reads format 1`);
  }
  onlyKnown(file, FILE_MEMBERS.top, 'at its top');
  if (Array.isArray(file.spends)) {
    for (const spend of file.spends) {
      onlyKnown(spend, FILE_MEMBERS.spend, 'on a spend');
      if (spend !== null && typeof spend === 'object') {
        onlyKnown((spend as { lapse?: unknown }).lapse, FILE_MEMBERS.lapse, "in a spend's lapse");
      }
    }
  }
  for (const list of ['lamports', 'unlisted', 'sol', 'tokens'] as const) {
    const entries = file[list];
    if (!Array.isArray(entries)) continue;
    const known = list === 'tokens' ? FILE_MEMBERS.token : FILE_MEMBERS.entry;
    for (const entry of entries) onlyKnown(entry, known, `on an entry of ${list}`);
  }
}

/**
 * The ledger's text; anything it cannot read throws, since dropping an entry hands out budget, and
 * a file a newer wallet wrote throws `NewerLedger`, since rewriting it without what this reader
 * does not know would too.
 */
function parse(text: string): Ledger {
  const raw: unknown = JSON.parse(text);
  refuseNewer(raw);
  const parsed = raw as SpendFile;
  if (parsed.v !== 1 || !Array.isArray(parsed.spends)) throw new Error('unknown format');
  if (parsed.lamports !== undefined && !Array.isArray(parsed.lamports)) {
    throw new Error('lamports is no list');
  }
  if (parsed.unlisted !== undefined && !Array.isArray(parsed.unlisted)) {
    throw new Error('unlisted is no list');
  }
  if (parsed.sol !== undefined && !Array.isArray(parsed.sol)) throw new Error('sol is no list');
  if (parsed.tokens !== undefined && !Array.isArray(parsed.tokens)) {
    throw new Error('tokens is no list');
  }
  return {
    heights: heightsOf(parsed.heights),
    spends: parsed.spends.map((spend) => ({
      ...entryOf(spend),
      ...(spend.signature === undefined ? {} : { signature: signatureOf(spend.signature) }),
      ...(spend.lastValidBlockHeight === undefined
        ? {}
        : { lastValidBlockHeight: heightOf(spend.lastValidBlockHeight) }),
      ...lapseOf(spend.lapse),
      ...(spend.landed === true ? { landed: true as const } : {}),
    })),
    lamports: (parsed.lamports ?? []).map(entryOf),
    unlisted: (parsed.unlisted ?? []).map(entryOf),
    sol: (parsed.sol ?? []).map(entryOf),
    tokens: (parsed.tokens ?? []).map((entry) => ({ ...entryOf(entry), mint: mintOf(entry.mint) })),
  };
}

function emptyLedger(): Ledger {
  return { heights: {}, spends: [], lamports: [], unlisted: [], sol: [], tokens: [] };
}

/**
 * The finalized heights a release read, as read back. One that does not read is left out: it only
 * forgets a height, and a lower one read next is then trusted no more than a first read is.
 */
function heightsOf(value: unknown): Record<string, bigint> {
  if (value === null || typeof value !== 'object') return {};
  const out: Record<string, bigint> = {};
  for (const [chain, height] of Object.entries(value as Record<string, unknown>)) {
    if (typeof height === 'string' && /^\d+$/.test(height)) out[chain] = BigInt(height);
  }
  return out;
}

/** A spend's `lapse` as the file holds it. */
function lapseFileOf(lapse: SpendLapse): LapseFile {
  const { signedHeight, ...rest } = lapse;
  return {
    ...rest,
    slot: lapse.slot.toString(),
    ...(signedHeight === undefined ? {} : { signedHeight: signedHeight.toString() }),
  };
}

/** The ledger's entries of one mint other than the chain's USDC. */
function mintEntries(ledger: Ledger, mint: string): Entry[] {
  return ledger.tokens.filter((entry) => entry.mint === mint);
}

/** A spend's base units per mint, summed: one transaction may move a mint in several legs. */
function mintTotals(tokens: readonly MintSpend[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const { mint, amount } of tokens) totals.set(mint, (totals.get(mint) ?? 0n) + amount);
  return totals;
}

function mintOf(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`mint ${JSON.stringify(value)} is no mint`);
  }
  return value;
}

function entryFileOf(entry: Entry): EntryFile {
  return { ...entry, amount: entry.amount.toString() };
}

function entryOf(entry: EntryFile): Entry {
  return {
    paymentId: String(entry.paymentId),
    amount: BigInt(entry.amount),
    at: unixTime(entry.at, 'at'),
    ...(entry.until === undefined ? {} : { until: unixTime(entry.until, 'until') }),
  };
}

/** A time the ledger holds: anything else would drop its entry, handing out budget. */
function unixTime(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${field} ${JSON.stringify(value)} is no unix time`);
  }
  return value;
}

function signatureOf(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`signature ${JSON.stringify(value)} is no signature`);
  }
  return value;
}

/**
 * A spend's `lapse` as read back, or nothing. One that does not read is left out, not refused:
 * without it the spend only counts its whole 24 h, which hands out no budget.
 */
function lapseOf(value: unknown): { lapse?: SpendLapse } {
  if (value === null || typeof value !== 'object') return {};
  const { chain, signer, blockhash, slot, signedHeight } = value as Partial<
    Record<keyof LapseFile, unknown>
  >;
  const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
  const digits = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);
  if (!text(chain) || !text(signer) || !text(blockhash)) return {};
  if (!digits(slot)) return {};
  // Without a readable signing height the spend is never offered for release: it counts its 24 h.
  const height = digits(signedHeight) ? { signedHeight: BigInt(signedHeight) } : {};
  return { lapse: { chain, signer, blockhash, slot: BigInt(slot), ...height } };
}

/**
 * Unix ms by which `entries` will have stopped counting enough for `amount` to fit under
 * `perDay`, or null when it never fits.
 */
function roomAt(entries: readonly Entry[], perDay: bigint, amount: bigint): number | null {
  if (amount > perDay) return null;
  let spent = entries.reduce((sum, entry) => sum + entry.amount, 0n);
  const ends = entries
    .map((entry) => ({
      end: Math.min(entry.at + DAY_MS, entry.until === undefined ? Infinity : entry.until * 1000),
      amount: entry.amount,
    }))
    .sort((a, b) => a.end - b.end);
  for (const { end, amount: freed } of ends) {
    spent -= freed;
    if (spent + amount <= perDay) return end;
  }
  return null;
}

/** When room for `amount` frees, as a refusal's tail; empty when it never does. */
function roomText(entries: readonly Entry[], perDay: bigint, amount: bigint): string {
  const at = roomAt(entries, perDay, amount);
  return roomTail(at === null ? null : new Date(at));
}

/** A refusal's tail saying when room frees (`roomAt`'s answer); empty for null. */
export function roomTail(at: Date | null): string {
  return at === null
    ? ''
    : `; room for it frees by ${at.toISOString()} as what is counted ages out of its 24 h, or ` +
        'sooner if a counted transaction provably never landed';
}

/**
 * `amount` against `window`'s USDC limits now: every limit it is over, or null when it
 * fits them (a limit nobody set never refuses).
 */
export function usdcOverOf(
  window: Pick<SpendWindow, 'perCall' | 'perDay' | 'left' | 'roomAt'>,
  amount: bigint,
): UsdcOver | null {
  const left = window.left();
  const overCall = window.perCall !== null && amount > window.perCall;
  const overDay = left !== null && amount > left;
  if (!overCall && !overDay) return null;
  return {
    amount,
    perCall: window.perCall,
    overCall,
    left,
    perDay: window.perDay,
    overDay,
    room: overDay ? roomTail(window.roomAt(amount)) : '',
  };
}

function heightOf(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`lastValidBlockHeight ${JSON.stringify(value)} is no block height`);
  }
  return BigInt(value);
}

/**
 * Runs `task` holding `<file>.lock` (`@agentpay/telemetry/file-lock`: made by an exclusive create,
 * naming its holder's pid, host, start and pid namespace). Waiting blocks: the ledger's callers
 * are synchronous and a holder only reads and writes. A wait that lasts `waitMs` is refused.
 */
function withLock<T>(file: string, waitMs: number, task: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const held = acquire(lock, waitMs);
  try {
    return task();
  } finally {
    held.release();
  }
}

/**
 * Who a ledger lock names judges it (`@agentpay/telemetry/file-lock`): a process of this host by
 * whether it runs, held however old while it does and stale at once when it is gone (its pid runs
 * no process, or one started after it, or is this process's own in a lock this process does not
 * hold: a wallet restarted in a container with its old pid never waits on itself); age
 * (`LOCK_STALE_MS`) only a lock naming no pid yet, another host's or another pid namespace's, or
 * text naming nobody. Where no start can be read, a dead holder's pid that another process took
 * since keeps the lock held until that process ends, which the wait's refusal names (`heldError`).
 */
const LEDGER_LOCK_RULE: LockRule = { staleMs: LOCK_STALE_MS };

/**
 * The lock, waited for while another process holds it. The whole wait, from the first try that
 * finds it held to the one that takes it, is one synchronous wait on that process, run through
 * `waitOutside` so that a signal can still end this process while it lasts. One bracket around
 * the whole wait, never one per nap: a signal that came between two naps, with the listeners
 * back, would be dropped unheard when the next nap took them off again. A wait that has lasted
 * `waitMs` (`LEDGER_LOCK_WAIT_MS` unless a test shortened it) is refused, naming the lock file and
 * the holder it names (`heldError`).
 */
function acquire(lock: string, waitMs: number): HeldLock {
  const taken = attempt(lock);
  if (taken !== undefined) return taken;
  const started = Date.now();
  return waitOutside(() => {
    for (;;) {
      Atomics.wait(NAP, 0, 0, LOCK_POLL_MS);
      const held = attempt(lock);
      if (held !== undefined) return held;
      if (Date.now() - started >= waitMs) throw heldError(lock, waitMs);
    }
  });
}

/** One try at the lock (`tryFileLock`, a stale one broken first): held, or undefined while held. */
function attempt(lock: string): HeldLock | undefined {
  try {
    return tryFileLock(lock, LEDGER_LOCK_RULE);
  } catch (error) {
    throw new WalletError(
      'LEDGER_UNREADABLE',
      `budget ledger lock ${lock}: ${(error as Error).message}`,
    );
  }
}

/**
 * The refusal of a wait that ran out: the lock file and the pid and host it names, read as it is
 * now (`refusalOf`), so the owner can see what that pid is, and remove the file when it is no
 * agentpay.
 */
function heldError(lock: string, waitMs: number): WalletError {
  const { words } = refusalOf(lock, { ...LEDGER_LOCK_RULE, waitMs });
  return new WalletError(
    'LEDGER_UNREADABLE',
    `budget ledger lock ${lock} has been held for over ${waitMs} ms ${words}`,
  );
}
