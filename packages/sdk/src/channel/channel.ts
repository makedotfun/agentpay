import {
  ADDR,
  AgentpayError,
  AgentpayErrorSchema,
  type Authorization7702,
  assertNot6492,
  assertPayerAuthorizerZero,
  BASE,
  type CaliburTypedData,
  type ChannelConfig,
  ErrorCode,
} from '@agentpay/core';
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentPayloadResult,
  PaymentRequired,
  PaymentRequirements,
  ResourceInfo,
  SettleResponse,
} from '@x402/core/types';
import type { ClientEvmSigner } from '@x402/evm';
import { batchSettlementABI, computeChannelId } from '@x402/evm/batch-settlement';
import {
  type BatchSettlementClientContext,
  type BatchSettlementClientDeps,
  BatchSettlementEvmScheme,
  buildChannelConfig,
  type ChannelSalt,
  createBatchSettlementEIP3009DepositPayload,
  normalizeChannelSalt,
  recoverChannel,
  signVoucher,
  updateChannelAfterRefund,
  updateChannelFromSettle,
} from '@x402/evm/batch-settlement/client';
import {
  appendPaymentIdentifierToExtensions,
  declarePaymentIdentifierExtension,
  PAYMENT_IDENTIFIER,
} from '@x402/extensions/payment-identifier';
import {
  type Address,
  BaseError,
  type Client,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  getAddress,
  type Hex,
  isAddressEqual,
  parseAbi,
  recoverTypedDataAddress,
  type TypedDataDefinition,
  zeroAddress,
} from 'viem';
import { getBlock, readContract } from 'viem/actions';
import { z } from 'zod';
import { newPaymentId, PeerRefusal } from '../pay.ts';
import {
  PEER_DOCUMENT_MAX_BYTES,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  PeerAnswerError,
  readCappedJson,
} from '../read-capped.ts';
import type { AuthorizationRequest } from '../signers/types.ts';
import { MemoryStore, type PayerStore } from '../store.ts';
import { EXIT_VALID_FOR_SECONDS, type SignedExit, signExit } from './exit.ts';
import { type ChannelRecord, ChannelRecords, type LoadedChannel } from './record.ts';

export const CHANNEL_SCHEME = 'batch-settlement';

/**
 * What a payee's 402 answers when the payer's stored channel is behind the chain: after a refund
 * the payer did not sign (the x402 issue #3730 watchdog, a direct `refund`) the next voucher
 * exceeds the balance, or the cumulative the server holds differs from the payer's. `resync`
 * fixes all three from `channels(id)` (and the server's last voucher, once its signature checks
 * out).
 */
export const RESYNC_ERRORS: ReadonlySet<string> = new Set([
  'invalid_batch_settlement_evm_cumulative_exceeds_balance',
  'invalid_batch_settlement_evm_cumulative_amount_mismatch',
  'invalid_batch_settlement_evm_cumulative_below_claimed',
]);

// x402BatchSettlement's EIP-712 domain for vouchers (@x402/evm keeps it private).
const VOUCHER_DOMAIN = {
  name: 'x402 Batch Settlement',
  version: '1',
  chainId: BASE.id,
  verifyingContract: ADDR.X402_BATCH_SETTLEMENT,
} as const;
const VOUCHER_TYPES = {
  Voucher: [
    { name: 'channelId', type: 'bytes32' },
    { name: 'maxClaimableAmount', type: 'uint128' },
  ],
} as const;

// FiatToken (Base USDC) blocks every transfer to or from a blacklisted address.
const BLACKLIST_ABI = parseAbi(['function isBlacklisted(address account) view returns (bool)']);

export const ChannelErrorCode = {
  /** No record for the channel: openChannel first. */
  CHANNEL_NOT_FOUND: 'CHANNEL_NOT_FOUND',
  /** openChannel on a channel that already holds a balance: nextVoucher or topUp instead. */
  CHANNEL_EXISTS: 'CHANNEL_EXISTS',
  /**
   * A withdrawal was initiated: no voucher above the charged cumulative is signed (finding 3.3.4 of
   * Cantina's security review of x402BatchSettlement, 2026-05-05).
   */
  CHANNEL_EXITING: 'CHANNEL_EXITING',
  /** The next voucher exceeds the channel balance: topUp. */
  TOP_UP_REQUIRED: 'TOP_UP_REQUIRED',
  /** The token blacklists the receiver: a deposit could never be claimed (Cantina 3.2.1). */
  RECEIVER_BLACKLISTED: 'RECEIVER_BLACKLISTED',
  NOTHING_TO_REFUND: 'NOTHING_TO_REFUND',
  NOTHING_TO_WITHDRAW: 'NOTHING_TO_WITHDRAW',
} as const;

export type ChannelErrorCode = (typeof ChannelErrorCode)[keyof typeof ChannelErrorCode];

export class ChannelError extends Error {
  readonly code: ChannelErrorCode;
  readonly detail: string;

  constructor(code: ChannelErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'ChannelError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * The payer key for channels: an AgentSigner whose signTypedData takes any EIP-712 typed data
 * (vouchers, the ERC-3009 deposit, Calibur exit batches), as every signer in ../signers does.
 */
export interface ChannelSigner {
  address: Address;
  signTypedData(typedData: CaliburTypedData | TypedDataDefinition): Promise<Hex>;
  signAuthorization(request: AuthorizationRequest): Promise<Authorization7702>;
}

export interface ChannelClientOptions {
  /** A Base RPC (or a Base fork): channel state, refundNonce, isBlacklisted, block time, code, getSeq. */
  client: Client;
  signer: ChannelSigner;
  /** Default: a process-wide MemoryStore. Records are keyed by the lower-cased channel id. */
  store?: PayerStore;
  /** The x402 channel salt; another salt is another channel to the same payee. Default 0. */
  salt?: ChannelSalt;
  /** Cantina 3.3.4: a requirements.amount above this is refused before anything is signed. */
  maxAmountPerRequest?: bigint;
  fetch?: typeof globalThis.fetch;
}

interface PaymentParams {
  /** The x402 payment-identifier; a fresh one by default. */
  paymentId?: string;
  resource?: ResourceInfo;
}

export interface OpenChannelParams extends PaymentParams {
  /** The payee origin: its `/agentpay/v1/channels/:id/refund` takes closeChannel. */
  payee: string | URL;
  /** USDC escrowed by the first payment; at least `requirements.amount`. */
  deposit: bigint;
  /** Cantina 3.3.4: the highest cumulative this payer will sign for the channel. */
  maxClaimable?: bigint;
}

export interface TopUpParams extends PaymentParams {
  amount: bigint;
  /** Raises (or sets) the channel's maxClaimable. */
  maxClaimable?: bigint;
}

/** One signed payment: send `header` as `PAYMENT-SIGNATURE`, then `confirm` with the answer. */
export interface ChannelPayment {
  channelId: Hex;
  kind: 'deposit' | 'voucher';
  paymentId: string;
  payload: PaymentPayload;
  header: string;
  requestAmount: bigint;
  /** The voucher's cumulative maxClaimableAmount. */
  maxClaimable: bigint;
  deposit?: bigint;
}

export interface CloseChannelParams {
  channelId: Hex;
  /** Default: everything above the charged cumulative. */
  amount?: bigint;
}

/** The body `closeChannel` POSTs: the @x402/evm refund payload plus the nonce read from chain. */
export interface ChannelRefundRequest {
  type: 'refund';
  channelConfig: ChannelRecord['config'];
  /** A zero-charge voucher: maxClaimableAmount = the charged cumulative. */
  voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex };
  amount?: string;
  /** `refundNonce(channelId)` read when the request was signed (Cantina 3.3.6). */
  refundNonce: string;
}

export interface ChannelRefund {
  txHash: Hex;
  refunded: bigint;
  /** The refundNonce the request carried; the refund advanced it on chain. */
  refundNonce: bigint;
}

export interface ExitChannelParams {
  channelId: Hex;
  /** The broadcaster: the batch's executor, the only address that can send it. */
  relayer: Address;
  /** Phase 2 only: USDC from the payout to the relayer for its gas. */
  gasLeg?: bigint;
  /** Default EXIT_VALID_FOR_SECONDS. */
  validForSeconds?: number;
}

export interface OnChainChannel {
  channelId: Hex;
  balance: bigint;
  totalClaimed: bigint;
  /** `balance - totalClaimed`: the payer's part. A channel never returns to (0, 0) after an exit. */
  available: bigint;
  withdrawal: { amount: bigint; initiatedAt: number };
  refundNonce: bigint;
}

/** What one call may sign: the scheme gets a signer that refuses anything else. */
interface Allowance {
  channelId: Hex;
  maxClaimable: bigint;
  deposit?: { value: bigint; asset: Address; chainNow: bigint };
}

const RefundResponseSchema = z.object({
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  refunded: z.string().regex(/^(0|[1-9]\d*)$/),
});

const defaultStore = new MemoryStore();

// One operation at a time per (payer, channel): every one reads, signs and writes its record.
const channelLocks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = channelLocks.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  channelLocks.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (channelLocks.get(key) === tail) channelLocks.delete(key);
  }
}

const wallSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));

// Math.max/min take no bigint.
function larger(a: bigint, b: bigint): bigint {
  if (a >= b) return a;
  return b;
}

function smaller(a: bigint, b: bigint): bigint {
  if (a <= b) return a;
  return b;
}

/**
 * The payer side of an x402 batch-settlement channel, over @x402/evm 2.32.0's client scheme with
 * `payerAuthorizer = 0x0` (a delegated payer's vouchers then verify through ERC-1271) and no
 * ERC-6492 wrapping. The stored channel moves only on `confirm` (the scheme's onPaymentResponse
 * path), never when a payload is signed.
 */
export class ChannelClient {
  readonly address: Address;
  private readonly client: Client;
  private readonly signer: ChannelSigner;
  private readonly records: ChannelRecords;
  private readonly salt: Hex;
  private readonly maxAmountPerRequest: bigint | undefined;
  private readonly fetch: typeof globalThis.fetch;

  constructor(options: ChannelClientOptions) {
    this.client = options.client;
    this.signer = options.signer;
    this.address = getAddress(options.signer.address);
    this.records = new ChannelRecords(options.store ?? defaultStore);
    this.salt = normalizeChannelSalt(options.salt ?? 0);
    this.maxAmountPerRequest = options.maxAmountPerRequest;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** The config (payerAuthorizer 0x0) and `computeChannelId` the payee's requirements imply. */
  channelOf(requirements: PaymentRequirements): { config: ChannelConfig; channelId: Hex } {
    const config = buildChannelConfig(this.deps(this.readOnlySigner()), requirements);
    assertPayerAuthorizerZero(config);
    return {
      config: config as ChannelConfig,
      channelId: computeChannelId(config, requirements.network),
    };
  }

  /** The first payment: an ERC-3009 deposit authorization bundled with the first voucher. */
  async openChannel(
    requirements: PaymentRequirements,
    params: OpenChannelParams,
  ): Promise<ChannelPayment> {
    const req = this.checkRequirements(requirements);
    const { config, channelId } = this.channelOf(req);
    return this.locked(channelId, async () => {
      const loaded = await this.records.register(
        new URL(params.payee).origin,
        channelId,
        req.network,
        config,
      );
      if (loaded.record.exit !== undefined) throw exiting(channelId);
      const record = await this.setLimit(loaded.record, params.maxClaimable);
      // An open starts from the chain, whatever an older record says.
      const ctx = await recoverChannel(this.deps(this.readOnlySigner()), req);
      if (BigInt(ctx.balance ?? '0') > 0n) {
        throw new ChannelError(
          ChannelErrorCode.CHANNEL_EXISTS,
          `channel ${channelId} already holds ${ctx.balance}; use nextVoucher or topUp`,
        );
      }
      const maxClaimable = BigInt(ctx.chargedCumulativeAmount ?? '0') + BigInt(req.amount);
      if (params.deposit < maxClaimable) {
        throw new RangeError(
          `deposit ${params.deposit} is below the first voucher ${maxClaimable}`,
        );
      }
      assertWithinLimit(record, channelId, maxClaimable);
      await this.assertReceiverClear(req.asset as Address, config.receiver);
      const chainNow = await this.chainTime();
      const scheme = new BatchSettlementEvmScheme(
        this.guarded({
          channelId,
          maxClaimable,
          deposit: { value: params.deposit, asset: req.asset as Address, chainNow },
        }),
        {
          storage: this.records,
          salt: this.salt,
          payerAuthorizer: zeroAddress,
          depositStrategy: () => params.deposit,
        },
      );
      const result = await scheme.createPaymentPayload(2, chainTimed(req, chainNow));
      return this.payment('deposit', req, channelId, result, maxClaimable, params, params.deposit);
    });
  }

  /** A voucher for `requirements.amount` more than the charged cumulative; never a deposit. */
  async nextVoucher(
    requirements: PaymentRequirements,
    params: PaymentParams = {},
  ): Promise<ChannelPayment> {
    const req = this.checkRequirements(requirements);
    const { channelId } = this.channelOf(req);
    return this.locked(channelId, async () => {
      const { record } = await this.mustLoad(channelId);
      if (record.exit !== undefined) throw exiting(channelId);
      const ctx = record.context ?? (await recoverChannel(this.deps(this.readOnlySigner()), req));
      const maxClaimable = BigInt(ctx.chargedCumulativeAmount ?? '0') + BigInt(req.amount);
      const balance = BigInt(ctx.balance ?? '0');
      if (maxClaimable > balance) throw topUpRequired(channelId, maxClaimable, balance);
      assertWithinLimit(record, channelId, maxClaimable);
      const scheme = new BatchSettlementEvmScheme(this.guarded({ channelId, maxClaimable }), {
        storage: this.records,
        salt: this.salt,
        payerAuthorizer: zeroAddress,
        depositStrategy: () => {
          throw topUpRequired(channelId, maxClaimable, balance);
        },
      });
      const result = await scheme.createPaymentPayload(2, req);
      return this.payment('voucher', req, channelId, result, maxClaimable, params);
    });
  }

  /** A deposit of `amount` more, bundled with the next voucher (as the scheme's own top-up). */
  async topUp(requirements: PaymentRequirements, params: TopUpParams): Promise<ChannelPayment> {
    const req = this.checkRequirements(requirements);
    const { config, channelId } = this.channelOf(req);
    return this.locked(channelId, async () => {
      const loaded = await this.mustLoad(channelId);
      if (loaded.record.exit !== undefined) throw exiting(channelId);
      const record = await this.setLimit(loaded.record, params.maxClaimable);
      const ctx = record.context ?? (await recoverChannel(this.deps(this.readOnlySigner()), req));
      const maxClaimable = BigInt(ctx.chargedCumulativeAmount ?? '0') + BigInt(req.amount);
      const balance = BigInt(ctx.balance ?? '0');
      if (params.amount <= 0n || balance + params.amount < maxClaimable) {
        throw new RangeError(
          `top-up ${params.amount} leaves the balance ${balance} below the next voucher ${maxClaimable}`,
        );
      }
      assertWithinLimit(record, channelId, maxClaimable);
      await this.assertReceiverClear(req.asset as Address, config.receiver);
      const chainNow = await this.chainTime();
      const result = await createBatchSettlementEIP3009DepositPayload(
        this.guarded({
          channelId,
          maxClaimable,
          deposit: { value: params.amount, asset: req.asset as Address, chainNow },
        }),
        2,
        chainTimed(req, chainNow),
        config,
        params.amount.toString(),
        maxClaimable.toString(),
      );
      return this.payment('deposit', req, channelId, result, maxClaimable, params, params.amount);
    });
  }

  /**
   * Moves the stored channel by what the payee charged (its `PAYMENT-RESPONSE`, raw or decoded):
   * the charged cumulative, and the balance by this payment's deposit. A failed settlement moves
   * nothing and answers false.
   */
  async confirm(payment: ChannelPayment, response: SettleResponse | string): Promise<boolean> {
    const settle = typeof response === 'string' ? decodePaymentResponseHeader(response) : response;
    if (!settle.success) return false;
    const chargedAmount = settle.extra?.chargedAmount;
    if (chargedAmount !== undefined && typeof chargedAmount !== 'string') {
      throw new TypeError('PAYMENT-RESPONSE extra.chargedAmount is not a decimal string');
    }
    const channelState = settle.extra?.channelState as
      | { chargedCumulativeAmount?: string }
      | undefined;
    await this.locked(payment.channelId, () =>
      updateChannelFromSettle(this.records, {
        server: {
          ...(chargedAmount === undefined ? {} : { chargedAmount }),
          ...(channelState?.chargedCumulativeAmount === undefined
            ? {}
            : { chargedCumulativeAmount: channelState.chargedCumulativeAmount }),
        },
        local: {
          channelId: payment.channelId,
          requestAmount: payment.requestAmount.toString(),
          ...(payment.deposit === undefined ? {} : { depositAmount: payment.deposit.toString() }),
        },
      }),
    );
    return true;
  }

  /**
   * Rebuilds the stored channel from `channels(id)` after a RESYNC_ERRORS 402. The charged
   * cumulative is the chain's totalClaimed, or the server's (from the 402's channelState) when
   * the voucher it shows recovers to this payer and covers it. A pending withdrawal on chain
   * marks the channel exiting.
   */
  async resync(
    requirements: PaymentRequirements,
    paymentRequired?: PaymentRequired,
  ): Promise<BatchSettlementClientContext> {
    const { channelId } = this.channelOf(requirements);
    return this.locked(channelId, async () => {
      await this.mustLoad(channelId);
      const chain = await this.readChannel(channelId);
      let ctx: BatchSettlementClientContext = {
        balance: chain.balance.toString(),
        totalClaimed: chain.totalClaimed.toString(),
        chargedCumulativeAmount: chain.totalClaimed.toString(),
      };
      const accept = paymentRequired?.accepts.find(
        (a) =>
          a.scheme === CHANNEL_SCHEME &&
          a.network === requirements.network &&
          isAddressEqual(a.payTo as Address, requirements.payTo as Address),
      );
      const shown = await this.serverVoucher(channelId, chain.totalClaimed, accept);
      if (shown !== undefined) ctx = { ...ctx, ...shown };
      await this.records.update(channelId, (record) => ({
        ...record,
        context: ctx,
        ...(record.exit === undefined && chain.withdrawal.initiatedAt > 0
          ? {
              exit: {
                signedAt: chain.withdrawal.initiatedAt,
                amount: chain.withdrawal.amount.toString(),
              },
            }
          : {}),
      }));
      return ctx;
    });
  }

  /**
   * Asks the payee for a cooperative refund: a zero-charge voucher plus `refundNonce` read from
   * chain now (a direct `refund` advances it, Cantina 3.3.6), POSTed to
   * `/agentpay/v1/channels/:id/refund`; the payee sends `refundWithSignature`.
   */
  async closeChannel(params: CloseChannelParams): Promise<ChannelRefund> {
    return this.locked(params.channelId, async () => {
      const { record, endpoint } = await this.mustLoad(params.channelId);
      const chain = await this.readChannel(params.channelId);
      const stored = BigInt(record.context?.chargedCumulativeAmount ?? '0');
      const charged = larger(stored, chain.totalClaimed);
      const refundable = chain.balance - charged;
      if (refundable <= 0n) {
        throw new ChannelError(
          ChannelErrorCode.NOTHING_TO_REFUND,
          `channel ${params.channelId} holds ${chain.balance} against ${charged} charged`,
        );
      }
      if (params.amount !== undefined && (params.amount <= 0n || params.amount > refundable)) {
        throw new RangeError(`refund ${params.amount} is not within 1..${refundable}`);
      }
      const voucher = await signVoucher(
        this.guarded({ channelId: params.channelId, maxClaimable: charged }),
        params.channelId,
        charged.toString(),
        record.network,
      );
      const request: ChannelRefundRequest = {
        type: 'refund',
        channelConfig: record.config,
        voucher,
        ...(params.amount === undefined ? {} : { amount: params.amount.toString() }),
        refundNonce: chain.refundNonce.toString(),
      };
      const url = new URL(`/agentpay/v1/channels/${params.channelId}/refund`, endpoint);
      const res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(request),
      });
      if (!res.ok) throw await refusal(res, url);
      const answer = RefundResponseSchema.parse(
        await readCappedJson(res, {
          maxBytes: PEER_DOCUMENT_MAX_BYTES,
          timeoutMs: PEER_READ_TIMEOUT_MS,
        }),
      );
      await updateChannelAfterRefund(
        this.records,
        params.channelId.toLowerCase(),
        params.amount?.toString(),
      );
      return {
        txHash: answer.txHash as Hex,
        refunded: BigInt(answer.refunded),
        refundNonce: chain.refundNonce,
      };
    });
  }

  /**
   * The unilateral exit, for a payee that will not refund. With no withdrawal pending it signs
   * phase 1, `initiateWithdraw(config, balance - totalClaimed)`, and marks the channel exiting
   * before handing it back (no voucher above the charged cumulative after it); a phase 1 it does
   * not sign marks nothing. With one pending it signs phase 2, `finalizeWithdraw(config)` plus
   * the optional gasLeg, executable from `notBefore`. Both are Calibur batches with executor =
   * relayer, handed back for the payer to give to that relayer; agentpay relays no third party's
   * exit.
   */
  async exitChannel(params: ExitChannelParams): Promise<SignedExit> {
    return this.locked(params.channelId, async () => {
      const { config } = await this.mustLoad(params.channelId);
      const chain = await this.readChannel(params.channelId);
      const chainNow = await this.chainTime();
      const validFor = BigInt(params.validForSeconds ?? EXIT_VALID_FOR_SECONDS);
      const common = {
        client: this.client,
        signer: this.signer,
        channelId: params.channelId,
        config,
        relayer: params.relayer,
      };
      if (chain.withdrawal.initiatedAt === 0) {
        if (params.gasLeg !== undefined) {
          throw new TypeError('gasLeg rides phase 2 (finalizeWithdraw) only');
        }
        if (chain.available <= 0n) {
          throw new ChannelError(
            ChannelErrorCode.NOTHING_TO_WITHDRAW,
            `channel ${params.channelId} holds nothing above its ${chain.totalClaimed} claimed`,
          );
        }
        // An exit signExit refuses (relayer address(0), a foreign delegation, a declined
        // signature) leaves the channel open; a signed one marks it exiting under this lock
        // before it leaves the call, since from there it can land at any time.
        const exit = await signExit({
          ...common,
          phase: 'initiate',
          amount: chain.available,
          deadline: chainNow + validFor,
        });
        await this.markExiting(params.channelId, Number(chainNow), chain.available);
        return exit;
      }
      await this.markExiting(
        params.channelId,
        chain.withdrawal.initiatedAt,
        chain.withdrawal.amount,
      );
      const payout = smaller(chain.withdrawal.amount, chain.available);
      if (params.gasLeg !== undefined && (params.gasLeg <= 0n || params.gasLeg > payout)) {
        throw new AgentpayError(
          ErrorCode.BUDGET_EXCEEDED,
          `gasLeg ${params.gasLeg} is not within 1..${payout}, the finalizeWithdraw payout`,
        );
      }
      const notBefore = BigInt(chain.withdrawal.initiatedAt) + BigInt(config.withdrawDelay);
      return signExit({
        ...common,
        phase: 'finalize',
        amount: payout,
        ...(params.gasLeg === undefined ? {} : { gasLeg: params.gasLeg }),
        deadline: larger(notBefore, chainNow) + validFor,
        notBefore,
      });
    });
  }

  /** `channels`, `pendingWithdrawals` and `refundNonce` for the channel, read now, one at a time. */
  async readChannel(channelId: Hex): Promise<OnChainChannel> {
    const at = { address: ADDR.X402_BATCH_SETTLEMENT, abi: batchSettlementABI } as const;
    const [balance, totalClaimed] = await readContract(this.client, {
      ...at,
      functionName: 'channels',
      args: [channelId],
    });
    const [amount, initiatedAt] = await readContract(this.client, {
      ...at,
      functionName: 'pendingWithdrawals',
      args: [channelId],
    });
    const refundNonce = await readContract(this.client, {
      ...at,
      functionName: 'refundNonce',
      args: [channelId],
    });
    return {
      channelId,
      balance,
      totalClaimed,
      available: balance > totalClaimed ? balance - totalClaimed : 0n,
      withdrawal: { amount, initiatedAt },
      refundNonce,
    };
  }

  /** The stored record, or undefined. */
  async record(channelId: Hex): Promise<ChannelRecord | undefined> {
    return (await this.records.load(channelId))?.record;
  }

  private deps(signer: ClientEvmSigner): BatchSettlementClientDeps {
    return { signer, storage: this.records, salt: this.salt, payerAuthorizer: zeroAddress };
  }

  private locked<T>(channelId: Hex, run: () => Promise<T>): Promise<T> {
    return withLock(`${this.address.toLowerCase()}:${channelId.toLowerCase()}`, run);
  }

  private async mustLoad(channelId: Hex): Promise<LoadedChannel> {
    const loaded = await this.records.load(channelId);
    if (loaded === undefined) {
      throw new ChannelError(
        ChannelErrorCode.CHANNEL_NOT_FOUND,
        `no stored channel ${channelId}; openChannel first`,
      );
    }
    return loaded;
  }

  private checkRequirements(requirements: PaymentRequirements): PaymentRequirements {
    if (requirements.scheme !== CHANNEL_SCHEME) {
      throw new TypeError(
        `requirements are for scheme ${requirements.scheme}, not ${CHANNEL_SCHEME}`,
      );
    }
    if (requirements.network !== BASE.caip2) {
      throw new TypeError(`requirements are for ${requirements.network}, not ${BASE.caip2}`);
    }
    const method = requirements.extra?.assetTransferMethod;
    if (method !== undefined && method !== 'eip3009') {
      // The payee's method is not repeated: it is the payee's text.
      throw new AgentpayError(
        ErrorCode.HELD_FEATURE,
        'batch-settlement deposits by a method other than eip3009 are held; agentpay deposits by eip3009',
      );
    }
    if (!/^[1-9]\d*$/.test(requirements.amount)) {
      throw new TypeError(`requirements.amount ${requirements.amount} is not a positive integer`);
    }
    const amount = BigInt(requirements.amount);
    if (this.maxAmountPerRequest !== undefined && amount > this.maxAmountPerRequest) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `the payee asks ${amount} per request, above maxAmountPerRequest ${this.maxAmountPerRequest}`,
      );
    }
    return requirements;
  }

  private async setLimit(record: ChannelRecord, maxClaimable?: bigint): Promise<ChannelRecord> {
    if (maxClaimable === undefined) return record;
    return this.records.update(record.channelId, (r) => ({
      ...r,
      maxClaimable: maxClaimable.toString(),
    }));
  }

  private async markExiting(channelId: Hex, at: number, amount: bigint): Promise<void> {
    await this.records.update(channelId, (record) =>
      record.exit === undefined
        ? { ...record, exit: { signedAt: at, amount: amount.toString() } }
        : record,
    );
  }

  /**
   * Cantina 3.2.1: FiatToken blocks transfers to a blacklisted receiver, so escrow deposited toward
   * one could only come back by refund or exit. A token without `isBlacklisted` is let through.
   */
  private async assertReceiverClear(token: Address, receiver: Address): Promise<void> {
    let listed: boolean;
    try {
      listed = await readContract(this.client, {
        address: token,
        abi: BLACKLIST_ABI,
        functionName: 'isBlacklisted',
        args: [receiver],
      });
    } catch (error) {
      if (
        error instanceof BaseError &&
        error.walk(
          (e) =>
            e instanceof ContractFunctionRevertedError ||
            e instanceof ContractFunctionZeroDataError,
        )
      ) {
        return;
      }
      throw error;
    }
    if (listed) {
      throw new ChannelError(
        ChannelErrorCode.RECEIVER_BLACKLISTED,
        `${token} blacklists the receiver ${receiver}; a deposit toward it could never be claimed`,
      );
    }
  }

  /** The latest block's timestamp: deposits expire by chain time, which a fork may warp ahead. */
  private async chainTime(): Promise<bigint> {
    return (await getBlock(this.client, { blockTag: 'latest' })).timestamp;
  }

  /** The server's last voucher from a 402, when it is this payer's own and covers the charge. */
  private async serverVoucher(
    channelId: Hex,
    totalClaimed: bigint,
    accept: PaymentRequirements | undefined,
  ): Promise<BatchSettlementClientContext | undefined> {
    const channelState = accept?.extra?.channelState as
      | { chargedCumulativeAmount?: string }
      | undefined;
    const voucherState = accept?.extra?.voucherState as
      | { signedMaxClaimable?: string; signature?: Hex }
      | undefined;
    const charged = channelState?.chargedCumulativeAmount;
    const signed = voucherState?.signedMaxClaimable;
    const signature = voucherState?.signature;
    if (charged === undefined || signed === undefined || signature === undefined) return undefined;
    if (!/^\d+$/.test(charged) || !/^\d+$/.test(signed)) return undefined;
    if (BigInt(charged) < totalClaimed || BigInt(charged) > BigInt(signed)) return undefined;
    const signer = await recoverTypedDataAddress({
      domain: VOUCHER_DOMAIN,
      types: VOUCHER_TYPES,
      primaryType: 'Voucher',
      message: { channelId, maxClaimableAmount: BigInt(signed) },
      signature,
    }).catch(() => undefined);
    if (signer === undefined || !isAddressEqual(signer, this.address)) return undefined;
    return { chargedCumulativeAmount: charged, signedMaxClaimable: signed, signature };
  }

  private payment(
    kind: ChannelPayment['kind'],
    requirements: PaymentRequirements,
    channelId: Hex,
    result: PaymentPayloadResult,
    maxClaimable: bigint,
    params: PaymentParams,
    deposit?: bigint,
  ): ChannelPayment {
    const body = result.payload as {
      type?: string;
      channelConfig?: { payerAuthorizer: Address };
      voucher?: { channelId: Hex; maxClaimableAmount: string };
    };
    if (
      body.type !== kind ||
      body.channelConfig === undefined ||
      body.voucher?.channelId.toLowerCase() !== channelId.toLowerCase() ||
      BigInt(body.voucher.maxClaimableAmount) !== maxClaimable
    ) {
      throw new Error(`the scheme built a ${body.type} payload, not the ${kind} for ${channelId}`);
    }
    assertPayerAuthorizerZero(body.channelConfig);
    const paymentId = params.paymentId ?? newPaymentId();
    const payload: PaymentPayload = {
      x402Version: result.x402Version,
      ...(params.resource === undefined ? {} : { resource: params.resource }),
      accepted: requirements,
      payload: result.payload,
      extensions: appendPaymentIdentifierToExtensions(
        { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) },
        paymentId,
      ),
    };
    return {
      channelId,
      kind,
      paymentId,
      payload,
      header: encodePaymentSignatureHeader(payload),
      requestAmount: BigInt(requirements.amount),
      maxClaimable,
      ...(deposit === undefined ? {} : { deposit }),
    };
  }

  /** For recoverChannel and buildChannelConfig: reads only. */
  private readOnlySigner(): ClientEvmSigner {
    return {
      address: this.address,
      signTypedData: async () => {
        throw new Error('this channel step signs nothing');
      },
      readContract: (args) => readContract(this.client, args as Parameters<typeof readContract>[1]),
    };
  }

  /**
   * The signer the scheme gets for one call: it signs the one voucher (at most `maxClaimable`)
   * and the one ERC-3009 deposit the call allows, refuses every other typed data, and refuses to
   * hand back an ERC-6492-wrapped signature.
   */
  private guarded(allow: Allowance): ClientEvmSigner {
    return {
      address: this.address,
      signTypedData: async (typedData) => {
        checkAllowed(typedData, allow, this.address);
        const signature = await this.signer.signTypedData(typedData as TypedDataDefinition);
        assertNot6492(signature);
        return signature;
      },
      readContract: (args) => readContract(this.client, args as Parameters<typeof readContract>[1]),
    };
  }
}

export function createChannelClient(options: ChannelClientOptions): ChannelClient {
  return new ChannelClient(options);
}

function checkAllowed(
  typedData: Parameters<ClientEvmSigner['signTypedData']>[0],
  allow: Allowance,
  payer: Address,
): void {
  const message = typedData.message;
  switch (typedData.primaryType) {
    case 'Voucher': {
      const channelId = String(message.channelId);
      const maxClaimable = BigInt(message.maxClaimableAmount as bigint);
      if (channelId.toLowerCase() !== allow.channelId.toLowerCase()) {
        throw new Error(
          `refusing a voucher for ${channelId}; this call signs for ${allow.channelId}`,
        );
      }
      if (maxClaimable > allow.maxClaimable) {
        throw new AgentpayError(
          ErrorCode.BUDGET_EXCEEDED,
          `refusing a voucher for ${maxClaimable}; this call allows at most ${allow.maxClaimable}`,
        );
      }
      return;
    }
    case 'ReceiveWithAuthorization': {
      const deposit = allow.deposit;
      if (deposit === undefined)
        throw new Error('refusing a deposit: this call signs vouchers only');
      const verifying = typedData.domain.verifyingContract as Address;
      if (
        !isAddressEqual(message.from as Address, payer) ||
        !isAddressEqual(message.to as Address, ADDR.ERC3009_DEPOSIT_COLLECTOR) ||
        !isAddressEqual(verifying, deposit.asset) ||
        BigInt(message.value as bigint) !== deposit.value
      ) {
        throw new Error(
          `refusing ReceiveWithAuthorization ${String(message.value)} to ${String(message.to)}`,
        );
      }
      if (BigInt(message.validBefore as bigint) <= deposit.chainNow) {
        throw new AgentpayError(
          ErrorCode.DEADLINE_PASSED,
          `deposit validBefore ${String(message.validBefore)} is not after chain time ${deposit.chainNow}`,
        );
      }
      return;
    }
    default:
      throw new Error(`the channel client does not sign ${typedData.primaryType}`);
  }
}

/**
 * The scheme sets the deposit's validBefore from the wall clock, USDC checks it
 * against block time, and the facilitator against the wall clock. Stretching maxTimeoutSeconds by
 * how far the chain runs ahead puts validBefore at max(wall, chain) + maxTimeoutSeconds.
 */
function chainTimed(requirements: PaymentRequirements, chainNow: bigint): PaymentRequirements {
  const ahead = chainNow - wallSeconds();
  if (ahead <= 0n) return requirements;
  return { ...requirements, maxTimeoutSeconds: requirements.maxTimeoutSeconds + Number(ahead) };
}

function assertWithinLimit(record: ChannelRecord, channelId: Hex, maxClaimable: bigint): void {
  if (record.maxClaimable !== undefined && maxClaimable > BigInt(record.maxClaimable)) {
    throw new AgentpayError(
      ErrorCode.BUDGET_EXCEEDED,
      `a voucher for ${maxClaimable} on ${channelId} exceeds its maxClaimable ${record.maxClaimable}`,
    );
  }
}

function exiting(channelId: Hex): ChannelError {
  return new ChannelError(
    ChannelErrorCode.CHANNEL_EXITING,
    `a withdrawal was initiated on ${channelId}; it signs no more vouchers (open another salt)`,
  );
}

function topUpRequired(channelId: Hex, maxClaimable: bigint, balance: bigint): ChannelError {
  return new ChannelError(
    ChannelErrorCode.TOP_UP_REQUIRED,
    `the next voucher on ${channelId} is ${maxClaimable}, above its balance ${balance}`,
  );
}

/**
 * A refused refund as its error: the payee's code (one of agentpay's own) and the status, its
 * body read capped and with a deadline (past either, the reader's fixed words say why). The
 * body's `detail` is the payee's own text: it is never part of the error's message or detail, and
 * rides the `PeerRefusal` apart as its `peerDetail` (cut and cleaned), the payee's words as data.
 */
async function refusal(res: Response, url: URL): Promise<Error> {
  let read: unknown;
  try {
    read = await readCappedJson(res, {
      maxBytes: PEER_ERROR_MAX_BYTES,
      timeoutMs: PEER_READ_TIMEOUT_MS,
    });
  } catch (error) {
    const unread =
      error instanceof PeerAnswerError && error.reason !== 'not_json' ? `, ${error.message}` : '';
    return new Error(`POST ${url} answered ${res.status}${unread}`);
  }
  const body = AgentpayErrorSchema.safeParse(read);
  return body.success
    ? new PeerRefusal('POST', url, res.status, body.data.code, body.data.detail)
    : new Error(`POST ${url} answered ${res.status}`);
}
