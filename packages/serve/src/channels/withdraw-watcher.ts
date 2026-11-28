import type { ChannelStorage } from '@x402/evm/batch-settlement/server';
import type { Hex } from 'viem';
import type { ChannelChain, WithdrawInitiated } from './chain.ts';

// The withdraw watcher (x402 #3464): a payer's initiateWithdraw starts a withdrawDelay clock, and
// once finalizeWithdraw runs, every voucher the receiver has not claimed is worthless. So on each
// WithdrawInitiated for one of this receiver's channels the watcher
//  - stamps withdrawRequestedAt on the stored channel, so guardBatchSettlement refuses every later
//    voucher on it (finding 3.3.4 of Cantina's security review of x402BatchSettlement,
//    2026-05-05: no voucher counts once the exit has started), and
//  - claims the channel's latest voucher at once, without waiting for the claim interval.
// A claim that fails stays queued; the manager's next tick retries it before anything else.

export type WatcherEvent =
  | { type: 'withdraw-initiated'; channelId: Hex; amount: bigint; finalizeAfter: number }
  | { type: 'watch-failed'; detail: string };

export interface WithdrawWatcherOptions {
  chain: Pick<ChannelChain, 'watchWithdrawals'>;
  storage: Pick<ChannelStorage, 'get' | 'updateChannel'>;
  /** Claims these channels' latest vouchers; resolves to the ones left with nothing to claim. */
  claim: (channelIds: Hex[]) => Promise<Hex[]>;
  onEvent?: (event: WatcherEvent) => void;
}

export class WithdrawWatcher {
  private readonly options: WithdrawWatcherOptions;
  private readonly onEvent: (event: WatcherEvent) => void;
  private readonly queue = new Set<Hex>();
  private unwatch: (() => void) | undefined;

  constructor(options: WithdrawWatcherOptions) {
    this.options = options;
    this.onEvent = options.onEvent ?? (() => {});
  }

  /** Channels with a withdrawal seen and a claim still owed. */
  get pending(): Hex[] {
    return [...this.queue];
  }

  start(): void {
    if (this.unwatch !== undefined) return;
    const failed = (error: unknown): void =>
      this.onEvent({
        type: 'watch-failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    this.unwatch = this.options.chain.watchWithdrawals((event) => {
      this.handle(event).catch(failed);
    }, failed);
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  async handle(event: WithdrawInitiated): Promise<void> {
    const channelId = event.channelId.toLowerCase() as Hex;
    const stored = await this.options.storage.get(channelId);
    if (stored === undefined) return;
    const initiatedAt = event.finalizeAfter - stored.channelConfig.withdrawDelay;
    await this.options.storage.updateChannel(channelId, (current) =>
      current === undefined || current.withdrawRequestedAt > 0
        ? current
        : { ...current, withdrawRequestedAt: initiatedAt },
    );
    this.onEvent({
      type: 'withdraw-initiated',
      channelId,
      amount: event.amount,
      finalizeAfter: event.finalizeAfter,
    });
    this.queue.add(channelId);
    await this.flush();
  }

  /**
   * Claims every queued channel; a channel whose claim failed stays queued. `claim` overrides the
   * option for a caller already holding the manager's lane (its tick).
   */
  async flush(claim: WithdrawWatcherOptions['claim'] = this.options.claim): Promise<void> {
    if (this.queue.size === 0) return;
    for (const channelId of await claim([...this.queue])) {
      this.queue.delete(channelId.toLowerCase() as Hex);
    }
  }
}
