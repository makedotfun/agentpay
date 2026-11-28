import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ADDR,
  batchSettlementDomain,
  CHANNEL_DEFAULTS,
  type ChannelConfig,
  ZERO_ADDRESS,
} from '@agentpay/core';
import type { PaymentPayload, SettleResponse } from '@x402/core/types';
import { voucherTypes } from '@x402/evm';
import { batchSettlementABI, computeChannelId } from '@x402/evm/batch-settlement';
import { type Channel, InMemoryChannelStorage } from '@x402/evm/batch-settlement/server';
import express from 'express';
import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  type Hex,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RECEIVER, testAccount } from '../relayer/test-chain.ts';
import { NETWORK } from '../server/facilitator.ts';
import {
  BATCH_SETTLEMENT_EVENTS,
  type ChannelChain,
  channelChain,
  type OnchainChannel,
  revertNameOf,
  type WithdrawInitiated,
} from './chain.ts';
import { type ChannelEvent, ChannelManager, type ChannelManagerOptions } from './manager.ts';
import { ERR_NOTHING_TO_SETTLE } from './operations.ts';
import {
  type ChannelRefundRequest,
  parseRefundRequest,
  REFUND_PATH,
  type RefundOptions,
  refundChannel,
  refundRoutes,
} from './refund.ts';

const payer = testAccount('channel-payer');
const stranger = testAccount('channel-stranger');
const AUTH = testAccount('channel-auth').address;
const T0 = 1_800_000_000;
const BLACKLISTED = 'FiatToken: Blacklistable: account is blacklisted';

// core's ChannelConfig (payerAuthorizer is address(0), safety rule 6): the refund request needs
// it, and it still fits x402's, whose payerAuthorizer is any address.
function configOf(salt: number): ChannelConfig {
  return {
    payer: payer.address,
    payerAuthorizer: ZERO_ADDRESS,
    receiver: RECEIVER,
    receiverAuthorizer: AUTH,
    token: ADDR.USDC,
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
    salt: toHex(salt, { size: 32 }),
  };
}

const idOf = (config: ChannelConfig): Hex => computeChannelId(config, NETWORK).toLowerCase() as Hex;

const signVoucher = (channelId: Hex, maxClaimableAmount: bigint, signer = payer): Promise<Hex> =>
  signer.signTypedData({
    domain: batchSettlementDomain(),
    types: voucherTypes,
    primaryType: 'Voucher',
    message: { channelId, maxClaimableAmount },
  });

/** x402BatchSettlement and USDC as far as the manager reads them. */
class FakeChain implements ChannelChain {
  readonly channels = new Map<Hex, OnchainChannel>();
  readonly blacklist = new Set<string>();
  pending = 0n;
  reads: string[] = [];
  private listener: ((event: WithdrawInitiated) => void) | undefined;

  open(channelId: Hex, balance: bigint, totalClaimed = 0n, refundNonce = 0n): void {
    this.channels.set(channelId, {
      balance,
      totalClaimed,
      withdrawal: { amount: 0n, initiatedAt: 0 },
      refundNonce,
    });
  }

  of(channelId: Hex): OnchainChannel {
    const channel = this.channels.get(channelId.toLowerCase() as Hex);
    if (channel === undefined) throw new Error(`no channel ${channelId}`);
    return channel;
  }

  /** claimWithSignature's effect: a claim at or below totalClaimed is a no-op. */
  claim(channelId: Hex, total: bigint): void {
    const channel = this.of(channelId);
    if (total > channel.balance) throw new Error('ClaimExceedsBalance');
    if (total <= channel.totalClaimed) return;
    this.pending += total - channel.totalClaimed;
    channel.totalClaimed = total;
  }

  async channel(channelId: Hex): Promise<OnchainChannel> {
    this.reads.push(`channel:${channelId}`);
    const { balance, totalClaimed, withdrawal, refundNonce } = this.of(channelId);
    return { balance, totalClaimed, withdrawal: { ...withdrawal }, refundNonce };
  }

  async pendingSettle(): Promise<bigint> {
    this.reads.push('pendingSettle');
    return this.pending;
  }

  async isBlacklisted(_token: Address, account: Address): Promise<boolean> {
    return this.blacklist.has(account.toLowerCase());
  }

  watchWithdrawals(onWithdraw: (event: WithdrawInitiated) => void): () => void {
    this.listener = onWithdraw;
    return () => {
      this.listener = undefined;
    };
  }

  /** A payer's initiateWithdraw: the event as the subscription delivers it. */
  initiateWithdraw(channelId: Hex, at: number): WithdrawInitiated {
    const channel = this.of(channelId);
    const amount = channel.balance - channel.totalClaimed;
    channel.withdrawal = { amount, initiatedAt: at };
    const event = { channelId, amount, finalizeAfter: at + CHANNEL_DEFAULTS.withdrawDelay };
    this.listener?.(event);
    return event;
  }
}

type Failure = (
  payload: Record<string, unknown>,
) => SettleResponse | undefined | Promise<SettleResponse | undefined>;

/** The in-process facilitator's settle(), applying claim/settle/refund to the fake chain. */
function fakeFacilitator(chain: FakeChain) {
  const calls: Record<string, unknown>[] = [];
  let failure: Failure | undefined;
  let sent = 0;
  const fail = (errorReason: string, errorMessage: string): SettleResponse => ({
    success: false,
    errorReason,
    errorMessage,
    transaction: '',
    network: NETWORK,
  });
  const settle = vi.fn(async (paymentPayload: PaymentPayload): Promise<SettleResponse> => {
    const p = paymentPayload.payload;
    calls.push(p);
    const failed = await failure?.(p);
    if (failed !== undefined) return failed;
    const transaction = keccak256(toHex(`tx-${++sent}`));
    const claimAll = (claims: unknown): void => {
      for (const c of claims as { voucher: { channel: ChannelConfig }; totalClaimed: string }[]) {
        chain.claim(idOf(c.voucher.channel), BigInt(c.totalClaimed));
      }
    };
    if (p.type === 'claim') {
      try {
        claimAll(p.claims);
      } catch (error) {
        return fail('invalid_batch_settlement_evm_claim_simulation_failed', String(error));
      }
      return { success: true, transaction, network: NETWORK };
    }
    if (p.type === 'settle') {
      if (chain.pending === 0n) return fail(ERR_NOTHING_TO_SETTLE, 'nothing to settle');
      const amount = chain.pending;
      chain.pending = 0n;
      return { success: true, transaction, network: NETWORK, amount: amount.toString() };
    }
    if (p.type === 'refund') {
      const id = idOf(p.channelConfig as ChannelConfig);
      const channel = chain.of(id);
      if (BigInt(p.refundNonce as string) !== channel.refundNonce) {
        return fail(
          'invalid_batch_settlement_evm_refund_simulation_failed',
          'The contract function "multicall" reverted with the following signature:\n0x164f1afe\n',
        );
      }
      claimAll(p.claims);
      const available = channel.balance - channel.totalClaimed;
      let refunded = BigInt(p.amount as string);
      if (refunded > available) refunded = available;
      channel.balance -= refunded;
      channel.refundNonce += 1n;
      return {
        success: true,
        transaction,
        network: NETWORK,
        amount: refunded.toString(),
      };
    }
    return fail('unexpected', String(p.type));
  });
  return {
    client: { settle },
    calls,
    types: (): string[] => calls.map((c) => String(c.type)),
    failWith(next: Failure | undefined): void {
      failure = next;
    },
  };
}

async function storeChannel(
  storage: InMemoryChannelStorage,
  config: ChannelConfig,
  charged: bigint,
  fields: Partial<Channel> = {},
): Promise<Channel> {
  const channelId = idOf(config);
  const record: Channel = {
    channelId,
    channelConfig: config,
    chargedCumulativeAmount: charged.toString(),
    signedMaxClaimable: charged.toString(),
    signature: await signVoucher(channelId, charged),
    balance: '1000000',
    totalClaimed: '0',
    withdrawRequestedAt: 0,
    refundNonce: 0,
    lastRequestTimestamp: Date.now(),
    ...fields,
  };
  await storage.updateChannel(channelId, () => record);
  return record;
}

function setup(overrides: Partial<ChannelManagerOptions> = {}) {
  const chain = new FakeChain();
  const facilitator = fakeFacilitator(chain);
  const storage = new InMemoryChannelStorage();
  const events: ChannelEvent[] = [];
  const clock = { now: T0 };
  const manager = new ChannelManager({
    facilitator: facilitator.client,
    storage,
    chain,
    receiver: RECEIVER,
    now: () => clock.now,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return { chain, facilitator, storage, events, clock, manager };
}

const eoaSigner: RefundOptions['signer'] = {
  getCode: vi.fn(async () => undefined),
  readContract: vi.fn(),
};

async function refundRequest(
  config: ChannelConfig,
  charged: bigint,
  refundNonce: bigint,
  signer = payer,
): Promise<ChannelRefundRequest> {
  const channelId = idOf(config);
  return {
    type: 'refund',
    channelConfig: config,
    voucher: {
      channelId,
      maxClaimableAmount: charged.toString(),
      signature: await signVoucher(channelId, charged, signer),
    },
    refundNonce,
  };
}

describe('ChannelManager tick', () => {
  it('claims every claimIntervalSecs and settles every settleIntervalSecs, claim before settle', async () => {
    const { chain, facilitator, storage, clock, manager } = setup();
    const config = configOf(1);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);

    const first = await manager.tick();
    expect(facilitator.types()).toEqual(['claim', 'settle']);
    expect(first.claim?.claimed).toEqual([id]);
    expect(first.settle).toMatchObject({ status: 'settled', amount: 300n });
    expect((await storage.get(id))?.totalClaimed).toBe('300');

    const charge = async (to: bigint): Promise<void> => {
      await storeChannel(storage, config, to, {
        totalClaimed: (await storage.get(id))?.totalClaimed,
      });
    };
    await charge(500n);
    clock.now = T0 + 899;
    expect((await manager.tick()).claim).toBeUndefined();
    expect(facilitator.types()).toEqual(['claim', 'settle']);

    clock.now = T0 + 900;
    const second = await manager.tick();
    expect(second.claim?.amount).toBe(200n);
    // Claimed on the cadence: the watchdog leaves it for the settle interval.
    expect(second.settle).toEqual({ status: 'deferred', pending: 200n });
    expect(facilitator.types()).toEqual(['claim', 'settle', 'claim']);

    await charge(800n);
    clock.now = T0 + 3_600;
    const hour = await manager.tick();
    expect(facilitator.types()).toEqual(['claim', 'settle', 'claim', 'claim', 'settle']);
    expect(hour.settle).toMatchObject({ status: 'settled', amount: 500n });
    expect(chain.pending).toBe(0n);
    expect(chain.of(id).totalClaimed).toBe(800n);
  });

  it('claims with each channel’s latest voucher only, and skips a channel already claimed', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const owed = configOf(2);
    const done = configOf(3);
    chain.open(idOf(owed), 1_000_000n);
    chain.open(idOf(done), 1_000_000n, 400n);
    const latest = await storeChannel(storage, owed, 700n, { signedMaxClaimable: '900' });
    await storeChannel(storage, done, 400n, { totalClaimed: '400' });

    await manager.claim();
    expect(facilitator.calls).toEqual([
      {
        type: 'claim',
        claims: [
          {
            voucher: { channel: owed, maxClaimableAmount: '900' },
            signature: latest.signature,
            totalClaimed: '700',
          },
        ],
      },
    ]);
  });

  it('claims channel by channel when a batch fails, so one bad voucher holds up no other', async () => {
    const { chain, facilitator, storage, events, manager } = setup();
    const good = configOf(4);
    const emptied = configOf(5);
    chain.open(idOf(good), 1_000_000n);
    chain.open(idOf(emptied), 100n);
    await storeChannel(storage, good, 300n);
    await storeChannel(storage, emptied, 300n);

    const report = await manager.claim();
    expect(facilitator.calls.map((c) => (c.claims as unknown[]).length)).toEqual([2, 1, 1]);
    expect(report.claimed).toEqual([idOf(good)]);
    expect(report.failed).toEqual([idOf(emptied)]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'claim-failed', channelIds: [idOf(emptied)] }),
    );
  });

  it('settles at once, on the next tick, funds the manager did not claim (restart, failed refund settle)', async () => {
    const { chain, facilitator, clock, manager } = setup();
    await manager.tick();
    expect(facilitator.types()).toEqual([]);
    chain.pending = 700n;
    clock.now = T0 + 60;
    const tick = await manager.tick();
    expect(tick.settle).toMatchObject({ status: 'settled', amount: 700n });
    expect(facilitator.types()).toEqual(['settle']);
  });

  it('start() ticks on its timer; stop() ends it', async () => {
    vi.useFakeTimers();
    try {
      const { chain, manager } = setup({ tickSecs: 5 });
      manager.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(chain.reads.filter((r) => r === 'pendingSettle')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(chain.reads.filter((r) => r === 'pendingSettle')).toHaveLength(3);
      await manager.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(chain.reads.filter((r) => r === 'pendingSettle')).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('withdraw watcher (x402 issue #3464)', () => {
  it('claims the latest voucher as soon as WithdrawInitiated fires, before the claim interval', async () => {
    const { chain, facilitator, storage, events, clock, manager } = setup();
    const config = configOf(6);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await manager.tick();
    await storeChannel(storage, config, 450n);
    manager.watcher.start();

    clock.now = T0 + 10;
    const event = chain.initiateWithdraw(id, clock.now);
    await vi.waitFor(() => expect(facilitator.types()).toEqual(['claim']));
    expect(chain.of(id).totalClaimed).toBe(450n);
    expect(events).toContainEqual({ type: 'withdraw-initiated', ...event });
    expect(manager.watcher.pending).toEqual([]);
    manager.watcher.stop();
  });

  it('retries a claim that failed at the event on the very next tick', async () => {
    const { chain, facilitator, storage, clock, manager } = setup();
    const config = configOf(7);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await manager.tick();
    await storeChannel(storage, config, 450n);

    facilitator.failWith((p) =>
      p.type === 'claim'
        ? {
            success: false,
            errorReason: 'rpc_down',
            errorMessage: 'fetch failed',
            transaction: '',
            network: NETWORK,
          }
        : undefined,
    );
    await manager.watcher.handle(chain.initiateWithdraw(id, T0 + 10));
    expect(manager.watcher.pending).toEqual([id]);
    expect(chain.of(id).totalClaimed).toBe(0n);

    facilitator.failWith(undefined);
    clock.now = T0 + 20;
    const tick = await manager.tick();
    expect(tick.claim).toBeUndefined();
    expect(chain.of(id).totalClaimed).toBe(450n);
    expect(manager.watcher.pending).toEqual([]);
  });

  it('ignores a withdrawal on a channel that is not this receiver’s', async () => {
    const { chain, facilitator, manager } = setup();
    const foreign = idOf(configOf(8));
    chain.open(foreign, 1_000n);
    await manager.watcher.handle(chain.initiateWithdraw(foreign, T0));
    expect(facilitator.calls).toEqual([]);
    expect(manager.watcher.pending).toEqual([]);
  });
});

// Cantina 3.2.1, 3.3.4 and 3.3.6: findings of Cantina's security review of x402BatchSettlement
// (2026-05-05) that the x402 authors left open in the deployed contract.
describe('Cantina 3.2.1: a USDC blacklist stops retries', () => {
  it('blocks settle for good once the receiver is blacklisted, and says so once', async () => {
    const { chain, facilitator, events, clock, manager } = setup();
    chain.pending = 500n;
    chain.blacklist.add(RECEIVER.toLowerCase());
    facilitator.failWith((p) =>
      p.type === 'settle'
        ? {
            success: false,
            errorReason: 'invalid_batch_settlement_evm_settle_simulation_failed',
            errorMessage: BLACKLISTED,
            transaction: '',
            network: NETWORK,
          }
        : undefined,
    );
    const first = await manager.tick();
    expect(first.settle.status).toBe('blocked');
    for (const later of [60, 3_600, 7_200]) {
      clock.now = T0 + later;
      expect((await manager.tick()).settle.status).toBe('blocked');
    }
    expect(facilitator.types()).toEqual(['settle']);
    expect(events.filter((e) => e.type === 'settle-blocked')).toHaveLength(1);
    expect(manager.blocked()).toEqual([
      { subject: 'settle', detail: expect.stringContaining(`blacklists ${RECEIVER}`) },
    ]);
  });

  it('blocks settle on the revert text alone, and keeps retrying an ordinary failure', async () => {
    const { chain, facilitator, clock, manager } = setup();
    chain.pending = 500n;
    let message = 'fetch failed';
    facilitator.failWith((p) =>
      p.type === 'settle'
        ? {
            success: false,
            errorReason: 'invalid_batch_settlement_evm_settle_transaction_failed',
            errorMessage: message,
            transaction: '',
            network: NETWORK,
          }
        : undefined,
    );
    expect((await manager.tick()).settle.status).toBe('failed');
    clock.now = T0 + 60;
    expect((await manager.tick()).settle.status).toBe('failed');
    message = BLACKLISTED;
    clock.now = T0 + 120;
    expect((await manager.tick()).settle.status).toBe('blocked');
    clock.now = T0 + 180;
    await manager.tick();
    expect(facilitator.types()).toEqual(['settle', 'settle', 'settle']);
  });

  it('blocks a channel whose refund the payer’s blacklisting reverts; the next request sends nothing', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(9);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    chain.blacklist.add(payer.address.toLowerCase());
    facilitator.failWith((p) =>
      p.type === 'refund'
        ? {
            success: false,
            errorReason: 'invalid_batch_settlement_evm_refund_simulation_failed',
            errorMessage: BLACKLISTED,
            transaction: '',
            network: NETWORK,
          }
        : undefined,
    );
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    const request = await refundRequest(config, 300n, 0n);
    await expect(refundChannel(options, id, request)).rejects.toMatchObject({
      code: 'HUMAN_TOUCH_REQUIRED',
    });
    await expect(refundChannel(options, id, request)).rejects.toMatchObject({
      code: 'HUMAN_TOUCH_REQUIRED',
    });
    expect(facilitator.types()).toEqual(['refund']);
    expect(manager.blocked()).toEqual([
      { subject: id, detail: expect.stringContaining(`blacklists ${payer.address}`) },
    ]);
  });
});

describe('Cantina 3.3.4: no voucher counts once an exit has started', () => {
  it('stamps withdrawRequestedAt on the stored channel so the guard refuses later vouchers', async () => {
    const { chain, storage, manager } = setup();
    const config = configOf(10);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    await manager.watcher.handle(chain.initiateWithdraw(id, T0 + 5));
    expect((await storage.get(id))?.withdrawRequestedAt).toBe(T0 + 5);
  });

  it('refuses a refund voucher above the charged cumulative on an exiting channel', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(11);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    chain.initiateWithdraw(id, T0);
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    await expect(
      refundChannel(options, id, await refundRequest(config, 301n, 0n)),
    ).rejects.toMatchObject({ code: 'INVALID_PAYMENT' });
    expect(facilitator.calls).toEqual([]);
  });

  it('claims the stored latest voucher with a refund, never the request’s', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(12);
    const id = idOf(config);
    chain.open(id, 1_000_000n, 100n);
    const latest = await storeChannel(storage, config, 300n, { totalClaimed: '100' });
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    // The payer's own view is behind (it missed the last charge): its voucher is only 100.
    await refundChannel(options, id, await refundRequest(config, 100n, 0n));
    expect(facilitator.calls[0]).toMatchObject({
      type: 'refund',
      amount: '999700',
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: '300' },
          signature: latest.signature,
          totalClaimed: '300',
        },
      ],
    });
    expect(chain.of(id)).toMatchObject({ balance: 300n, totalClaimed: 300n });
  });
});

describe('Cantina 3.3.6: refundNonce comes from chain right before signing', () => {
  it('signs at the chain’s refundNonce, not the stored one a direct refund made stale', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(13);
    const id = idOf(config);
    chain.open(id, 1_000_000n, 0n, 2n);
    await storeChannel(storage, config, 300n, { refundNonce: 0 });
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    chain.reads = [];
    const result = await refundChannel(options, id, await refundRequest(config, 300n, 2n));
    expect(chain.reads[0]).toBe(`channel:${id}`);
    expect(facilitator.calls[0]).toMatchObject({ type: 'refund', refundNonce: '2' });
    expect(result.refunded).toBe(999_700n);
    expect(chain.of(id).refundNonce).toBe(3n);
  });

  it('answers NONCE_STALE to a request signed at an older nonce, sending nothing', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(14);
    const id = idOf(config);
    chain.open(id, 1_000_000n, 0n, 2n);
    await storeChannel(storage, config, 300n);
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    await expect(
      refundChannel(options, id, await refundRequest(config, 300n, 1n)),
    ).rejects.toMatchObject({ code: 'NONCE_STALE' });
    expect(facilitator.calls).toEqual([]);
  });

  it('answers NONCE_STALE when a direct refund lands between the read and the send', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(15);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    facilitator.failWith((p) => {
      if (p.type === 'refund') chain.of(id).refundNonce += 1n;
      return undefined;
    });
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    await expect(
      refundChannel(options, id, await refundRequest(config, 300n, 0n)),
    ).rejects.toMatchObject({ code: 'NONCE_STALE' });
  });
});

describe('refund + settle watchdog (x402 issue #3730)', () => {
  it('settles what the refund’s claim moved into the contract, right after the refund', async () => {
    const { chain, facilitator, storage, events, manager } = setup();
    const config = configOf(16);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    const result = await refundChannel(options, id, await refundRequest(config, 300n, 0n));
    expect(facilitator.types()).toEqual(['refund', 'settle']);
    expect(result.settle).toMatchObject({ status: 'settled', amount: 300n });
    expect(chain.pending).toBe(0n);
    expect(events).toContainEqual(expect.objectContaining({ type: 'settled', trigger: 'refund' }));
    // As @x402/evm's own refund: the stored channel is dropped, the chain holds the claim.
    expect(await storage.get(id)).toBeUndefined();
  });

  it('a refund whose settle fails leaves the funds to the next tick, and keeps a record charged meanwhile', async () => {
    const { chain, facilitator, storage, clock, manager } = setup();
    const config = configOf(26);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await manager.tick();
    await storeChannel(storage, config, 300n);
    facilitator.failWith(async (p) => {
      // A paid request lands while the refund is in flight.
      if (p.type === 'refund') {
        await storage.updateChannel(id, (current) =>
          current === undefined ? current : { ...current, chargedCumulativeAmount: '400' },
        );
      }
      return p.type === 'settle'
        ? {
            success: false,
            errorReason: 'rpc_down',
            errorMessage: 'fetch failed',
            transaction: '',
            network: NETWORK,
          }
        : undefined;
    });
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    const result = await refundChannel(options, id, await refundRequest(config, 300n, 0n));
    expect(result.settle).toEqual({ status: 'failed', detail: 'rpc_down: fetch failed' });
    expect((await storage.get(id))?.chargedCumulativeAmount).toBe('400');

    facilitator.failWith(undefined);
    clock.now = T0 + 60;
    const tick = await manager.tick();
    expect(tick.settle).toMatchObject({ status: 'settled', amount: 300n });
  });

  it('a partial refund leaves the rest in the channel', async () => {
    const { chain, storage, manager } = setup();
    const config = configOf(17);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    const options: RefundOptions = { manager, signer: eoaSigner, receiverAuthorizer: AUTH };
    const request = { ...(await refundRequest(config, 300n, 0n)), amount: 1_000n };
    expect((await refundChannel(options, id, request)).refunded).toBe(1_000n);
    expect(chain.of(id).balance).toBe(999_000n);
    await expect(
      refundChannel(options, id, { ...request, amount: 999_000n, refundNonce: 1n }),
    ).rejects.toMatchObject({ code: 'INVALID_PAYMENT' });
  });
});

describe('POST /agentpay/v1/channels/:channelId/refund', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function listen(options: RefundOptions): Promise<string> {
    const app = express();
    app.use(refundRoutes(options));
    const listening = app.listen(0);
    server = listening;
    await new Promise<void>((r) => listening.once('listening', () => r()));
    return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  }

  const post = (url: string, body: unknown): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const pathOf = (id: Hex): string => REFUND_PATH.replace(':channelId', id);

  it('answers the SDK’s request with { txHash, refunded }', async () => {
    const { chain, storage, manager } = setup();
    const config = configOf(18);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    const url = await listen({ manager, signer: eoaSigner, receiverAuthorizer: AUTH });
    const request = await refundRequest(config, 300n, 0n);
    const res = await post(`${url}${pathOf(id)}`, {
      ...request,
      refundNonce: request.refundNonce.toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ txHash: expect.stringMatching(/^0x/), refunded: '999700' });
  });

  it('answers 503 under the refuse-refund fault', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(19);
    chain.open(idOf(config), 1_000_000n);
    await storeChannel(storage, config, 300n);
    const url = await listen({
      manager,
      signer: eoaSigner,
      receiverAuthorizer: AUTH,
      faults: new Set(['refuse-refund']),
    });
    const request = await refundRequest(config, 300n, 0n);
    const res = await post(`${url}${pathOf(idOf(config))}`, {
      ...request,
      refundNonce: '0',
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'SETTLEMENT_FAILED' });
    expect(facilitator.calls).toEqual([]);
  });

  it('refuses a voucher the payer did not sign, and a wrong channel id', async () => {
    const { chain, facilitator, storage, manager } = setup();
    const config = configOf(20);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    const url = await listen({ manager, signer: eoaSigner, receiverAuthorizer: AUTH });
    const forged = await refundRequest(config, 300n, 0n, stranger);
    const res = await post(`${url}${pathOf(id)}`, { ...forged, refundNonce: '0' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'INVALID_PAYMENT',
      detail: expect.stringContaining('not signed by the payer'),
    });
    const other = idOf(configOf(21));
    const signed = await refundRequest(config, 300n, 0n);
    const wrong = await post(`${url}${pathOf(other)}`, { ...signed, refundNonce: '0' });
    expect(wrong.status).toBe(400);
    expect(facilitator.calls).toEqual([]);
  });

  it('answers NONCE_STALE with 409', async () => {
    const { chain, storage, manager } = setup();
    const config = configOf(22);
    const id = idOf(config);
    chain.open(id, 1_000_000n, 0n, 1n);
    await storeChannel(storage, config, 300n);
    const url = await listen({ manager, signer: eoaSigner, receiverAuthorizer: AUTH });
    const request = await refundRequest(config, 300n, 0n);
    const res = await post(`${url}${pathOf(id)}`, { ...request, refundNonce: '0' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'NONCE_STALE' });
  });

  it('accepts a delegated payer’s voucher through ERC-1271', async () => {
    const { chain, storage, manager } = setup();
    const config = configOf(23);
    const id = idOf(config);
    chain.open(id, 1_000_000n);
    await storeChannel(storage, config, 300n);
    const readContract = vi.fn(async () => '0x1626ba7e');
    const delegated: RefundOptions['signer'] = {
      getCode: vi.fn(async () => '0xef0100' as Hex),
      readContract,
    };
    const request = await refundRequest(config, 300n, 0n, stranger);
    await expect(
      refundChannel({ manager, signer: delegated, receiverAuthorizer: AUTH }, id, request),
    ).resolves.toMatchObject({ refunded: 999_700n });
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: payer.address, functionName: 'isValidSignature' }),
    );
  });
});

describe('parseRefundRequest', () => {
  it('parses the SDK’s wire body', async () => {
    const config = configOf(24);
    const request = await refundRequest(config, 300n, 4n);
    const wire = { ...request, amount: '25', refundNonce: '4' };
    expect(parseRefundRequest(JSON.parse(JSON.stringify(wire)))).toEqual({
      ...request,
      amount: 25n,
    });
  });

  it('refuses a non-zero payerAuthorizer, an ERC-6492 signature and a malformed body', async () => {
    const config = configOf(25);
    const request = { ...(await refundRequest(config, 300n, 0n)), refundNonce: '0' };
    expect(() =>
      parseRefundRequest({ ...request, channelConfig: { ...config, payerAuthorizer: AUTH } }),
    ).toThrow(expect.objectContaining({ code: 'PAYER_AUTHORIZER_NONZERO' }));
    const wrapped = `${request.voucher.signature}${'6492'.repeat(16)}` as Hex;
    expect(() =>
      parseRefundRequest({ ...request, voucher: { ...request.voucher, signature: wrapped } }),
    ).toThrow(expect.objectContaining({ code: 'SIG_6492_WRAPPED' }));
    expect(() => parseRefundRequest({ ...request, refundNonce: -1 })).toThrow(
      expect.objectContaining({ code: 'INVALID_PAYMENT' }),
    );
  });
});

describe('channelChain', () => {
  const USDC_ABI = parseAbi(['function isBlacklisted(address account) view returns (bool)']);
  const ID: Hex = `0x${'c3'.repeat(32)}`;

  function rpcClient() {
    let delivered = false;
    const request = async ({ method, params }: { method: string; params?: unknown }) => {
      const [call] = (params ?? []) as [{ to: Address; data: Hex }];
      if (method === 'eth_chainId') return toHex(base.id);
      if (method === 'eth_call' && call.to.toLowerCase() === ADDR.USDC.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: USDC_ABI, data: call.data });
        return encodeFunctionResult({
          abi: USDC_ABI,
          functionName: 'isBlacklisted',
          result: args[0] === payer.address,
        });
      }
      if (method === 'eth_call') {
        const { functionName } = decodeFunctionData({ abi: batchSettlementABI, data: call.data });
        const results: Record<string, unknown> = {
          channels: [1_000n, 300n],
          pendingWithdrawals: [700n, T0],
          refundNonce: 2n,
          receivers: [900n, 400n],
        };
        return encodeFunctionResult({
          abi: batchSettlementABI,
          functionName: functionName as 'channels',
          result: results[functionName] as never,
        });
      }
      if (method === 'eth_blockNumber') return '0x10';
      if (method === 'eth_newFilter') return '0x1';
      if (method === 'eth_uninstallFilter') return true;
      if (method === 'eth_getFilterChanges') {
        if (delivered) return [];
        delivered = true;
        return [
          {
            address: ADDR.X402_BATCH_SETTLEMENT,
            topics: encodeEventTopics({
              abi: BATCH_SETTLEMENT_EVENTS,
              eventName: 'WithdrawInitiated',
              args: { channelId: ID },
            }),
            data: encodeAbiParameters(
              [{ type: 'uint128' }, { type: 'uint40' }],
              [700n, T0 + CHANNEL_DEFAULTS.withdrawDelay],
            ),
            blockNumber: '0x10',
            blockHash: `0x${'b1'.repeat(32)}`,
            transactionHash: `0x${'a1'.repeat(32)}`,
            transactionIndex: '0x0',
            logIndex: '0x0',
            removed: false,
          },
        ];
      }
      throw new Error(`unexpected ${method}`);
    };
    return createClient({ chain: base, transport: custom({ request }), pollingInterval: 5 });
  }

  it('reads channels, pendingWithdrawals, refundNonce, receivers and isBlacklisted', async () => {
    const chain = channelChain(rpcClient());
    expect(await chain.channel(ID)).toEqual({
      balance: 1_000n,
      totalClaimed: 300n,
      withdrawal: { amount: 700n, initiatedAt: T0 },
      refundNonce: 2n,
    });
    expect(await chain.pendingSettle(RECEIVER, ADDR.USDC)).toBe(500n);
    expect(await chain.isBlacklisted(ADDR.USDC, payer.address)).toBe(true);
    expect(await chain.isBlacklisted(ADDR.USDC, RECEIVER)).toBe(false);
  });

  it('delivers WithdrawInitiated decoded with the locally declared event', async () => {
    const chain = channelChain(rpcClient());
    const seen: WithdrawInitiated[] = [];
    const errors: Error[] = [];
    const unwatch = chain.watchWithdrawals(
      (event) => seen.push(event),
      (error) => errors.push(error),
    );
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    unwatch();
    expect(seen[0]).toEqual({
      channelId: ID,
      amount: 700n,
      finalizeAfter: T0 + CHANNEL_DEFAULTS.withdrawDelay,
    });
    expect(errors).toEqual([]);
  });

  it('names an x402BatchSettlement revert by its selector', () => {
    expect(
      revertNameOf(
        'The contract function "multicall" reverted with the following signature:\n0x164f1afe',
      ),
    ).toBe('InvalidRefundNonce');
    expect(revertNameOf('execution reverted')).toBeUndefined();
  });
});
