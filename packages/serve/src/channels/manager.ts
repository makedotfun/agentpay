import { CHANNEL_DEFAULTS } from '@agentpay/core';
import type { FacilitatorClient } from '@x402/core/server';
import type { Network } from '@x402/core/types';
import type { BatchSettlementVoucherClaim } from '@x402/evm';
import type { Channel, ChannelStorage } from '@x402/evm/batch-settlement/server';
import type { Address, Hex } from 'viem';
import type { ChannelChain } from './chain.ts';
import { type Operations, operations } from './operations.ts';
import { type SettleOutcome, SettleWatchdog, type WatchdogEvent } from './watchdog.ts';
import { type WatcherEvent, WithdrawWatcher } from './withdraw-watcher.ts';

// serve's channel manager, in place of @x402/evm's BatchSettlementChannelManager (whose clock is
// Date.now(), whose auto-settle trusts the pendingSettle flag x402 issue #3730 leaves false, and
// whose refund signs at a cached refundNonce). One tick, in order:
//  1. claims owed to the withdraw watcher (a payer started an exit; x402 issue #3464);
//  2. every claimIntervalSecs, claimWithSignature (signed by AUTH) for every stored channel whose
//     charged cumulative is above its claimed total, using the channel's latest voucher — the
//     only one that counts (finding 3.3.4 of Cantina's security review of x402BatchSettlement,
//     2026-05-05);
//  3. the settle watchdog: settle() every settleIntervalSecs, or at once for claimed funds no
//     cadence accounts for.
// Claims, settles and refunds share one lane, so none interleaves with another. The clock is
// injectable: the e2e hands it the fork's block time, warps, and calls tick().

export type ChannelEvent =
  | WatchdogEvent
  | WatcherEvent
  | { type: 'claimed'; channelIds: Hex[]; amount: bigint; transaction: Hex }
  | { type: 'claim-failed'; channelIds: Hex[]; detail: string }
  | { type: 'refund-blocked'; channelId: Hex; detail: string }
  | { type: 'tick-failed'; detail: string };

export interface ChannelManagerOptions {
  facilitator: Pick<FacilitatorClient, 'settle'>;
  /** The batch-settlement server scheme's storage: facilitator.batchSettlement.getStorage(). */
  storage: ChannelStorage;
  chain: ChannelChain;
  receiver: Address;
  /** Default USDC. */
  token?: Address;
  network?: Network;
  /** Default CHANNEL_DEFAULTS.claimIntervalSecs (900). */
  claimIntervalSecs?: number;
  /** Default CHANNEL_DEFAULTS.settleIntervalSecs (3600). */
  settleIntervalSecs?: number;
  /** How often start()'s timer ticks. Default 60. */
  tickSecs?: number;
  /** Vouchers per claimWithSignature. Default 50. */
  maxClaimsPerBatch?: number;
  /** Unix seconds. Default the wall clock; the e2e passes the fork's block time. */
  now?: () => number | Promise<number>;
  onEvent?: (event: ChannelEvent) => void;
}

export interface ClaimReport {
  /** Channels claimed by this call. */
  claimed: Hex[];
  /** Channels whose claim failed; the next claim retries them. */
  failed: Hex[];
  amount: bigint;
  transactions: Hex[];
}

export interface TickReport {
  /** The clock's reading for this tick, unix seconds. */
  at: number;
  /** The interval claim, when it was due. */
  claim?: ClaimReport;
  settle: SettleOutcome;
}

export interface BlockedEntry {
  /** 'settle' for the receiver's settle(), else the channel whose refund cannot succeed. */
  subject: 'settle' | Hex;
  detail: string;
}

/** How often start()'s timer ticks by default: a claim falls due on the tick after its interval ends. */
export const TICK_SECS = 60;
const MAX_CLAIMS_PER_BATCH = 50;

function claimOf(channel: Channel): BatchSettlementVoucherClaim {
  return {
    voucher: { channel: channel.channelConfig, maxClaimableAmount: channel.signedMaxClaimable },
    signature: channel.signature as Hex,
    totalClaimed: channel.chargedCumulativeAmount,
  };
}

function unclaimed(channel: Channel): bigint {
  const delta = BigInt(channel.chargedCumulativeAmount) - BigInt(channel.totalClaimed);
  return delta > 0n ? delta : 0n;
}

function idOf(channel: Channel): Hex {
  return channel.channelId.toLowerCase() as Hex;
}

/** The channels of `channelIds` a claim left owing nothing. */
function cleared(channelIds: Hex[], report: ClaimReport): Hex[] {
  return channelIds.filter((id) => !report.failed.includes(id.toLowerCase() as Hex));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class ChannelManager {
  readonly storage: ChannelStorage;
  readonly chain: ChannelChain;
  readonly operations: Operations;
  readonly watchdog: SettleWatchdog;
  readonly watcher: WithdrawWatcher;
  readonly claimIntervalSecs: number;
  readonly settleIntervalSecs: number;
  private readonly tickSecs: number;
  private readonly maxClaimsPerBatch: number;
  private readonly clock: () => number | Promise<number>;
  private readonly onEvent: (event: ChannelEvent) => void;
  private readonly blockedChannels = new Map<Hex, string>();
  private lane: Promise<unknown> = Promise.resolve();
  private lastClaimAt: number | undefined;
  private lastSettleAt: number | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: ChannelManagerOptions) {
    this.storage = options.storage;
    this.chain = options.chain;
    this.claimIntervalSecs = options.claimIntervalSecs ?? CHANNEL_DEFAULTS.claimIntervalSecs;
    this.settleIntervalSecs = options.settleIntervalSecs ?? CHANNEL_DEFAULTS.settleIntervalSecs;
    this.tickSecs = options.tickSecs ?? TICK_SECS;
    this.maxClaimsPerBatch = options.maxClaimsPerBatch ?? MAX_CLAIMS_PER_BATCH;
    this.clock = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent ?? (() => {});
    this.operations = operations({
      facilitator: options.facilitator,
      receiver: options.receiver,
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.network === undefined ? {} : { network: options.network }),
    });
    this.watchdog = new SettleWatchdog({
      operations: this.operations,
      chain: this.chain,
      onEvent: this.onEvent,
    });
    this.watcher = new WithdrawWatcher({
      chain: this.chain,
      storage: this.storage,
      claim: async (channelIds) => cleared(channelIds, await this.claim(channelIds)),
      onEvent: this.onEvent,
    });
  }

  /** Runs `fn` once everything queued before it has finished: one chain write at a time. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lane.then(fn);
    this.lane = run.catch(() => undefined);
    return run;
  }

  async now(): Promise<number> {
    return this.clock();
  }

  /** Subscribes the withdraw watcher, ticks now and every tickSecs. */
  start(): void {
    if (this.timer !== undefined) return;
    this.watcher.start();
    const tick = (): void => {
      this.tick().catch((error: unknown) =>
        this.onEvent({
          type: 'tick-failed',
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    };
    this.timer = setInterval(tick, this.tickSecs * 1000);
    this.timer.unref();
    tick();
  }

  /** Stops the timer and the watcher; resolves once the lane is idle. */
  async stop(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.watcher.stop();
    await this.exclusive(async () => {});
  }

  tick(): Promise<TickReport> {
    return this.exclusive(async () => {
      const at = await this.now();
      await this.watcher.flush(async (channelIds) =>
        cleared(channelIds, await this.claimLocked(channelIds)),
      );
      let claim: ClaimReport | undefined;
      if (this.lastClaimAt === undefined || at - this.lastClaimAt >= this.claimIntervalSecs) {
        claim = await this.claimLocked();
        this.lastClaimAt = at;
      }
      const due =
        this.lastSettleAt === undefined || at - this.lastSettleAt >= this.settleIntervalSecs;
      const settle = await this.watchdog.check(due ? 'interval' : 'tick');
      // A failed settle is retried on the next tick; a claim that failed waits for the next interval.
      if ((due && settle.status !== 'failed') || settle.status === 'settled')
        this.lastSettleAt = at;
      return claim === undefined ? { at, settle } : { at, claim, settle };
    });
  }

  /** Claims the latest voucher of `channelIds` (default every stored channel) that is owed one. */
  claim(channelIds?: Hex[]): Promise<ClaimReport> {
    return this.exclusive(() => this.claimLocked(channelIds));
  }

  /** The refund route: marks a channel whose refund USDC's blacklist reverts (Cantina 3.2.1). */
  blockChannel(channelId: Hex, detail: string): void {
    const id = channelId.toLowerCase() as Hex;
    if (this.blockedChannels.has(id)) return;
    this.blockedChannels.set(id, detail);
    this.onEvent({ type: 'refund-blocked', channelId: id, detail });
  }

  channelBlocked(channelId: Hex): string | undefined {
    return this.blockedChannels.get(channelId.toLowerCase() as Hex);
  }

  /** Everything the manager stopped retrying, and why. */
  blocked(): BlockedEntry[] {
    const entries: BlockedEntry[] = [...this.blockedChannels].map(([subject, detail]) => ({
      subject,
      detail,
    }));
    const settle = this.watchdog.blocked;
    return settle === undefined ? entries : [{ subject: 'settle', detail: settle }, ...entries];
  }

  private async claimLocked(channelIds?: Hex[]): Promise<ClaimReport> {
    const channels =
      channelIds === undefined
        ? await this.storage.list()
        : (await Promise.all(channelIds.map((id) => this.storage.get(id)))).filter(
            (c): c is Channel => c !== undefined,
          );
    const owed = channels.filter((c) => unclaimed(c) > 0n);
    const report: ClaimReport = { claimed: [], failed: [], amount: 0n, transactions: [] };
    for (const batch of chunks(owed, this.maxClaimsPerBatch)) {
      if (await this.submitClaims(batch, report)) continue;
      // One bad voucher (a channel the payer already emptied) must not hold up the rest.
      if (batch.length > 1) for (const channel of batch) await this.submitClaims([channel], report);
    }
    return report;
  }

  /** One claimWithSignature; true when it landed. A failure of a lone channel is recorded. */
  private async submitClaims(batch: Channel[], report: ClaimReport): Promise<boolean> {
    const result = await this.operations.claim(batch.map(claimOf));
    const ids = batch.map(idOf);
    if (!result.ok) {
      if (batch.length === 1) {
        report.failed.push(...ids);
        this.onEvent({
          type: 'claim-failed',
          channelIds: ids,
          detail: `${result.reason}: ${result.message}`,
        });
      }
      return false;
    }
    let amount = 0n;
    for (const channel of batch) {
      amount += unclaimed(channel);
      const claimed = BigInt(channel.chargedCumulativeAmount);
      await this.storage.updateChannel(channel.channelId, (current) =>
        current === undefined || claimed <= BigInt(current.totalClaimed)
          ? current
          : { ...current, totalClaimed: claimed.toString() },
      );
    }
    this.watchdog.noteClaimed(amount);
    report.claimed.push(...ids);
    report.amount += amount;
    report.transactions.push(result.transaction);
    this.onEvent({ type: 'claimed', channelIds: ids, amount, transaction: result.transaction });
    return true;
  }
}
