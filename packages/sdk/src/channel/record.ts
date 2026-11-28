import {
  type ChannelConfig,
  ChannelConfigSchema,
  fromWire,
  toWire,
  type Wire,
} from '@agentpay/core';
import type {
  BatchSettlementClientContext,
  ClientChannelStorage,
} from '@x402/evm/batch-settlement/client';
import type { Hex } from 'viem';
import type { PayerStore, StoredPayment } from '../store.ts';

/**
 * What the payer keeps per channel: the JSON `body` of a PayerStore record whose `paymentId` is
 * the lower-cased `computeChannelId` (66 chars of [0-9a-fx], a valid store key) and whose
 * `endpoint` is the payee origin that serves `/agentpay/v1/channels/:id/refund`.
 */
export interface ChannelRecord {
  v: 1;
  channelId: Hex;
  /** CAIP-2 network the channel id was computed for. */
  network: string;
  config: Wire<ChannelConfig>;
  /**
   * The @x402/evm client's view (balance, charged cumulative, last signed voucher). Absent until
   * the scheme writes it, and again after a full refund or a resync drops it (the scheme then
   * recovers it from `channels(id)`).
   */
  context?: BatchSettlementClientContext;
  /**
   * Finding 3.3.4 of Cantina's security review of x402BatchSettlement (2026-05-05): the highest
   * cumulative maxClaimableAmount this payer signs for the channel.
   */
  maxClaimable?: string;
  /**
   * Cantina 3.3.4: set when the payer signed (or the chain shows) `initiateWithdraw`. From then on
   * no voucher above `context.chargedCumulativeAmount` is signed for this channel.
   */
  exit?: { signedAt: number; amount: string };
}

export interface LoadedChannel {
  endpoint: string;
  record: ChannelRecord;
  config: ChannelConfig;
}

/** Channel records in a PayerStore, and the @x402/evm `ClientChannelStorage` view over them. */
export class ChannelRecords implements ClientChannelStorage {
  private readonly store: PayerStore;

  constructor(store: PayerStore) {
    this.store = store;
  }

  async load(channelId: string): Promise<LoadedChannel | undefined> {
    const stored = await this.store.get(channelId.toLowerCase());
    if (stored === undefined) return undefined;
    const record = JSON.parse(stored.body) as ChannelRecord;
    return {
      endpoint: stored.endpoint,
      record,
      config: fromWire(ChannelConfigSchema, record.config),
    };
  }

  async save(endpoint: string, record: ChannelRecord): Promise<void> {
    const stored: StoredPayment = {
      paymentId: record.channelId.toLowerCase(),
      endpoint,
      body: JSON.stringify(record),
      status: 'pending',
      updatedAt: Date.now(),
    };
    await this.store.put(stored);
  }

  /** A new record for `config`, or the stored one with its config checked against it. */
  async register(
    endpoint: string,
    channelId: Hex,
    network: string,
    config: ChannelConfig,
  ): Promise<LoadedChannel> {
    const found = await this.load(channelId);
    if (found !== undefined) return found;
    const record: ChannelRecord = {
      v: 1,
      channelId: channelId.toLowerCase() as Hex,
      network,
      config: toWire(ChannelConfigSchema, config),
    };
    await this.save(endpoint, record);
    return { endpoint, record, config };
  }

  async update(
    channelId: string,
    change: (record: ChannelRecord) => ChannelRecord,
  ): Promise<ChannelRecord> {
    const found = await this.load(channelId);
    if (found === undefined) throw new Error(`no channel record for ${channelId}`);
    const next = change(found.record);
    await this.save(found.endpoint, next);
    return next;
  }

  // ClientChannelStorage: the scheme keys by the lower-cased channel id, as the store does.

  async get(key: string): Promise<BatchSettlementClientContext | undefined> {
    return (await this.load(key))?.record.context;
  }

  async set(key: string, context: BatchSettlementClientContext): Promise<void> {
    await this.update(key, (record) => ({ ...record, context }));
  }

  /** Drops the scheme's context only: the config, limit and exit mark outlive a refund. */
  async delete(key: string): Promise<void> {
    if ((await this.load(key)) === undefined) return;
    await this.update(key, ({ context: _dropped, ...record }) => record);
  }
}
