import type { Hex } from 'viem';
import { blacklistCause, type ChannelChain } from './chain.ts';
import { ERR_NOTHING_TO_SETTLE, type Operations } from './operations.ts';

// The settle watchdog (x402 #3730, reproduced on a Base fork): after refundWithSignature the
// library's ChannelManager leaves pendingSettle false and never auto-settles what the refund's
// claim moved into the contract. So nothing here trusts an in-memory flag: every check reads
// receivers(receiver, USDC) from chain and settles whatever is claimed but unsettled.
//
// When it settles:
//  - 'refund':   after every refund, whenever anything is pending;
//  - 'interval': when the manager's settle interval is due, whenever anything is pending;
//  - 'tick':     on every other tick, only when more is pending than the manager's own claims
//                since the last settle — funds no cadence knows about (a refund's claim whose
//                settle failed, a claim from before a restart). The manager's own claims wait
//                for the interval, so settles stay one per settleIntervalSecs.
// A settle that USDC's blacklist reverts (finding 3.2.1 of Cantina's security review of
// x402BatchSettlement, 2026-05-05) can never succeed: the watchdog marks itself blocked, reports
// it once and stops sending.

export type SettleTrigger = 'refund' | 'interval' | 'tick';

export type SettleOutcome =
  | { status: 'idle' }
  | { status: 'deferred'; pending: bigint }
  | { status: 'settled'; pending: bigint; amount: bigint; transaction: Hex }
  | { status: 'failed'; detail: string }
  | { status: 'blocked'; detail: string };

export type WatchdogEvent =
  | { type: 'settled'; trigger: SettleTrigger; amount: bigint; transaction: Hex }
  | { type: 'settle-failed'; trigger: SettleTrigger; detail: string }
  | { type: 'settle-blocked'; detail: string };

export interface SettleWatchdogOptions {
  operations: Pick<Operations, 'settle' | 'receiver' | 'token'>;
  chain: Pick<ChannelChain, 'pendingSettle' | 'isBlacklisted'>;
  onEvent?: (event: WatchdogEvent) => void;
}

export class SettleWatchdog {
  private readonly ops: SettleWatchdogOptions['operations'];
  private readonly chain: SettleWatchdogOptions['chain'];
  private readonly onEvent: (event: WatchdogEvent) => void;
  /** What the manager's own claims added since the last settle. */
  private tracked = 0n;
  private blockedBy: string | undefined;

  constructor(options: SettleWatchdogOptions) {
    this.ops = options.operations;
    this.chain = options.chain;
    this.onEvent = options.onEvent ?? (() => {});
  }

  /** Why settling is blocked for good (Cantina 3.2.1), if it is. */
  get blocked(): string | undefined {
    return this.blockedBy;
  }

  /** The manager claimed `amount` on its own cadence; the next 'interval' check settles it. */
  noteClaimed(amount: bigint): void {
    this.tracked += amount;
  }

  async check(trigger: SettleTrigger): Promise<SettleOutcome> {
    if (this.blockedBy !== undefined) return { status: 'blocked', detail: this.blockedBy };
    let pending: bigint;
    try {
      pending = await this.chain.pendingSettle(this.ops.receiver, this.ops.token);
    } catch (error) {
      return this.failed(
        trigger,
        `receivers(): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (pending === 0n) {
      this.tracked = 0n;
      return { status: 'idle' };
    }
    if (trigger === 'tick' && pending <= this.tracked) return { status: 'deferred', pending };

    const result = await this.ops.settle();
    if (result.ok) {
      this.tracked = 0n;
      this.onEvent({
        type: 'settled',
        trigger,
        amount: result.amount,
        transaction: result.transaction,
      });
      return {
        status: 'settled',
        pending,
        amount: result.amount,
        transaction: result.transaction,
      };
    }
    // Settled by someone else between the read and the send.
    if (result.reason === ERR_NOTHING_TO_SETTLE) {
      this.tracked = 0n;
      return { status: 'idle' };
    }
    const cause = await blacklistCause(
      this.chain,
      this.ops.token,
      [this.ops.receiver],
      result.message,
    );
    if (cause !== undefined) {
      this.blockedBy = `settle(${this.ops.receiver}) can never succeed: ${cause}`;
      this.onEvent({ type: 'settle-blocked', detail: this.blockedBy });
      return { status: 'blocked', detail: this.blockedBy };
    }
    return this.failed(trigger, `${result.reason}: ${result.message}`);
  }

  /** An ordinary failure: the next check retries. */
  private failed(trigger: SettleTrigger, detail: string): SettleOutcome {
    this.onEvent({ type: 'settle-failed', trigger, detail });
    return { status: 'failed', detail };
  }
}
