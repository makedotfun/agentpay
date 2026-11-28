import { dirname, join } from 'node:path';
import {
  ADDR,
  AgentpayError,
  type AgentpayErrorBody,
  BASE,
  ErrorCode,
  intentHash,
  type RelayReceipt,
  RelayReceiptSchema,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
} from '@agentpay/core';
import { batchSettlementABI } from '@x402/evm/batch-settlement';
import { FileChannelStorage } from '@x402/evm/batch-settlement/server/file-storage';
import {
  type Address,
  type Client,
  erc20Abi,
  type Hex,
  isAddress,
  isAddressEqual,
  type LocalAccount,
  parseEventLogs,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getBlock, getLogs, getTransactionReceipt, readContract } from 'viem/actions';
import { z } from 'zod';
import { CHANNELS_DIR } from '../server/facilitator.ts';
import type {
  Ledger,
  OrphanDetails,
  PaymentRow,
  ReservedPayment,
  TransitionResult,
} from '../store/ledger.ts';
import {
  type BroadcastContext,
  broadcastPayment,
  receivedBy,
  SettlementError,
  waitPastDeadline,
} from './broadcast.ts';
import type { Fault } from './faults.ts';
import { NonceManager } from './nonce.ts';
import {
  MAX_VALID_TO_SECONDS,
  parseSignedPayment,
  type RelayMode,
  type VerifiedPayment,
  type VerifyContext,
  verifySignedPayment,
} from './verify.ts';

// The payee's relayer: verify (steps 1-8) -> reserve (9) -> simulate, broadcast, wait (10-12)
// -> ledger settled (13). `pay` is the whole of POST /agentpay/v1/pay; `verify` and `settle`
// are the halves the agentpay-swap facilitator scheme calls around its own reservation.
// A relay that lands after its id was failed and reserved again by a retry still charged the
// payer: it is kept as an orphan settlement. Its receipt is read by anyone (receiptOf: it is on
// chain anyway) and claimed only by the payer, sending its own signed payment again (pay).

/** What an orphan settlement of /pay records as its route: routes-pay.ts's POST PAY_PATH. */
export const PAY_ROUTE = 'POST /agentpay/v1/pay';

/** 409 DUPLICATE_PENDING: another request holds this payment; answer with Retry-After. */
export class DuplicatePendingError extends AgentpayError {
  readonly retryAfter: number;

  constructor(detail: string, retryAfter: number) {
    super(ErrorCode.DUPLICATE_PENDING, detail);
    this.name = 'DuplicatePendingError';
    this.retryAfter = retryAfter;
  }
}

/**
 * The charge an orphan settlement records: the attempt that made it and its tx, if any (a Base tx
 * hash, or a Solana transaction's signature).
 */
export interface OrphanedCharge {
  paymentId: string;
  attempt: number;
  txHash: string | null;
}

/**
 * 409 PAYMENT_ID_CONFLICT for a charge that landed after its attempt lost the id to a retry
 * (`retry`): the ledger keeps it as an orphan settlement, and the body names its tx (also as
 * `txHash`) and `redeem`, how the payer gets what it paid for.
 */
export class OrphanedSettlementError extends AgentpayError {
  readonly txHash: string | null;

  constructor(charge: OrphanedCharge, retry: number, redeem: string) {
    super(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `payment ${charge.paymentId} charged you ${charge.txHash === null ? 'by its voucher' : `under tx ${charge.txHash}`} (attempt ${charge.attempt}) after a retry reserved the id again (attempt ${retry}); ${redeem}`,
    );
    this.name = 'OrphanedSettlementError';
    this.txHash = charge.txHash;
  }

  override toJSON(): AgentpayErrorBody & { txHash: string | null } {
    return { ...super.toJSON(), txHash: this.txHash };
  }
}

/** What the payee's onError is told of an orphan settlement: a charge it owes a service for. */
export function orphanNotice(charge: OrphanedCharge, retry: number, details: OrphanDetails): Error {
  return new Error(
    `orphan settlement: payment ${charge.paymentId} attempt ${charge.attempt} charged ${details.payer ?? 'the payer'} ${details.amount} for ${details.routeKey}${charge.txHash === null ? '' : ` under tx ${charge.txHash}`} after attempt ${retry} reserved the id again; recorded unclaimed, for the payer to redeem once`,
  );
}

/** How reconcile resolves a Solana `exact` reservation from the chain. */
export type SolanaResolution =
  /**
   * It landed: `receipt` is what the row keeps (and a replay is answered with); `signature` the
   * transaction id it was found under, the fee payer's own (never one the client sent), which
   * the row records as its tx.
   */
  | { outcome: 'settled'; receipt: unknown; signature: string }
  /** It landed and failed, or can no longer land: the id is free again. */
  | { outcome: 'failed' }
  /** It may yet land. */
  | { outcome: 'pending' };

/** Reads a Solana `exact` reservation's outcome (svm/relay.ts's `solanaReconciler`). */
export interface SolanaReservationResolver {
  /** Undefined for a reservation it cannot read (another shape, network or fee payer). */
  resolve(paymentId: string, payment: ReservedPayment): Promise<SolanaResolution | undefined>;
}

export interface RelayerOptions {
  client: Client;
  /** The executor key (0x-prefixed private key) every relayed tx is sent from. */
  executorKey: Hex;
  /** The payee's receiver. With executorKey's address it is the payee's identity (rule 5). */
  receiver: Address;
  /**
   * Relay mode: also relay batches that pay another receiver, each carrying this fee. Unset, a
   * payment to anyone but `receiver` is refused (EXECUTOR_NOT_PAYEE).
   */
  relay?: RelayMode;
  ledger: Ledger;
  /** Resolved at boot by resolveFaults(); empty outside the e2e. */
  faults?: ReadonlySet<Fault>;
  /** Seconds a DUPLICATE_PENDING answer tells the caller to wait. Default 2 (the ledger's). */
  retryAfterSecs?: number;
  minHeadroomSecs?: number;
  /** The furthest validTo verify accepts. Default MAX_VALID_TO_SECONDS. */
  maxValidToSeconds?: number;
  now?: VerifyContext['now'];
  fallbackGas?: bigint;
  confirmations?: number;
  /** How long a broadcast waits for its receipt. Default 120s (broadcast.ts). */
  receiptTimeoutMs?: number;
  pollingIntervalMs?: number;
  /** Clock for reconcile (unix ms). Default Date.now. */
  clock?: () => number;
  /**
   * x402's batch-settlement channel state, which reconcile checks a stale batch-settlement
   * payment against. Default: serve's layout, a FileChannelStorage in `channels/` beside the ledger.
   */
  channels?: ChannelStateReader;
  /**
   * Resolves `exact` reservations on Solana (serve's `solana` block). Unset, such a row is left
   * as it is.
   */
  solana?: SolanaReservationResolver;
  /**
   * Told of each orphan settlement pay records (a charge the payee owes a receipt for), and of a
   * Solana reservation reconcile could not read the chain for (left pending).
   */
  onError?: (error: unknown) => void;
}

/** What reconcile reads of x402's batch-settlement channel storage (FileChannelStorage fits). */
export interface ChannelStateReader {
  get(channelId: string): Promise<{ chargedCumulativeAmount: string } | undefined>;
  /** Whether a request holds the channel's admission lock (from its verify to its settle). */
  isHeld?(channelId: string): Promise<boolean>;
}

const DEFAULT_RECEIPT_TIMEOUT_MS = 120_000;

/**
 * A relayed payment's receipt pays its fee: the USDC Transfer(to = fee.to) sum is fee.amount
 * (broadcast already checked Transfer(to = receiver) == buyAmount). A fee-less payment passes.
 */
function assertFeePaid(payment: SignedPayment, receipt: TransactionReceipt): void {
  const { fee } = payment.intent;
  if (fee === undefined || fee.amount === 0n) return;
  const paid = receivedBy(receipt, fee.to);
  if (paid !== fee.amount) {
    throw new SettlementError(
      ErrorCode.FEE_MISMATCH,
      `tx ${receipt.transactionHash} moved ${paid} USDC to the fee wallet ${fee.to}; the intent's fee is ${fee.amount}`,
      { txHash: receipt.transactionHash, final: true },
    );
  }
}

const addressOf = z.custom<Address>(
  (v) => typeof v === 'string' && isAddress(v),
  'expected an address',
);
const uintOf = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(BigInt);
const bytes32Of = z.custom<Hex>(
  (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v),
  'expected 32 hex bytes',
);

/** A stored exact payment reconcile can resolve: an EIP-3009 transferWithAuthorization of `asset`. */
const ExactReservationSchema = z.object({
  accepted: z.object({ network: z.string(), asset: addressOf }),
  payload: z.object({
    authorization: z.object({
      from: addressOf,
      to: addressOf,
      value: uintOf,
      validAfter: uintOf,
      validBefore: uintOf,
      nonce: bytes32Of,
    }),
  }),
});

/** A stored batch-settlement payment: a voucher (or a deposit with one) charging `amount`. */
const BatchReservationSchema = z.object({
  accepted: z.object({ network: z.string(), amount: z.string() }),
  payload: z.object({
    type: z.enum(['voucher', 'deposit']),
    channelConfig: z.object({ payer: addressOf }),
    voucher: z.object({ channelId: bytes32Of, maxClaimableAmount: uintOf }),
  }),
});

/** USDC's EIP-3009 surface (FiatTokenV2): not in viem's erc20Abi. */
const EIP3009_ABI = [
  {
    type: 'function',
    name: 'authorizationState',
    stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'event',
    name: 'AuthorizationUsed',
    inputs: [
      { name: 'authorizer', type: 'address', indexed: true },
      { name: 'nonce', type: 'bytes32', indexed: true },
    ],
  },
] as const;

const AUTHORIZATION_USED = EIP3009_ABI[1];

export interface ReconcileResult {
  settled: string[];
  failed: string[];
  /** Still reserved: a relay that can yet land. */
  pending: string[];
}

/** Reconcile's `outcome`, or undefined when its write found the id reserved again since. */
function resolved(
  written: TransitionResult,
  outcome: 'settled' | 'failed',
): keyof ReconcileResult | undefined {
  return written.kind === 'applied' ? outcome : undefined;
}

export interface PayHooks {
  /** The node accepted the tx (the drop-response-after-broadcast fault hangs up here). */
  onBroadcast?: (txHash: Hex) => void;
}

export class Relayer {
  readonly executor: Address;
  readonly receiver: Address;
  readonly faults: ReadonlySet<Fault>;
  private readonly client: Client;
  private readonly account: LocalAccount;
  private readonly ledger: Ledger;
  private readonly nonces: NonceManager;
  private readonly options: RelayerOptions;
  // (payer, Calibur nonce) pairs being settled: one signed batch is never broadcast twice at
  // once, whatever paymentIds it arrives under (the second copy could only revert on-chain).
  private readonly inFlight = new Set<string>();
  // paymentIds inside settle(): reconcile leaves their reservations to the call that holds them.
  private readonly settling = new Set<string>();
  private reconciling: Promise<ReconcileResult> | undefined;
  private readonly channels: ChannelStateReader;

  constructor(options: RelayerOptions) {
    this.options = options;
    this.client = options.client;
    this.account = privateKeyToAccount(options.executorKey);
    this.executor = this.account.address;
    this.receiver = options.receiver;
    this.ledger = options.ledger;
    this.faults = options.faults ?? new Set();
    this.nonces = new NonceManager({ client: options.client, address: this.executor });
    this.channels =
      options.channels ??
      new FileChannelStorage({ directory: join(dirname(options.ledger.path), CHANNELS_DIR) });
  }

  private get retryAfter(): number {
    return this.options.retryAfterSecs ?? 2;
  }

  /** The context a payment to `receiver` is broadcast in: its receipt sums Transfer(to = it). */
  private broadcastContext(receiver: Address): BroadcastContext {
    const { fallbackGas, confirmations, receiptTimeoutMs, pollingIntervalMs } = this.options;
    return {
      client: this.client,
      account: this.account,
      nonces: this.nonces,
      receiver,
      fallbackGas,
      confirmations,
      receiptTimeoutMs,
      pollingIntervalMs,
    };
  }

  /**
   * Steps 1-8 on a raw body. `amount`, when given, is the exact buyAmount the payment must carry:
   * a 402 for this payee's own resource, so it never relays to a third party.
   * Throws InvalidPaymentError (malformed) or the AgentpayError of the failed step.
   */
  verify(body: unknown, options: { amount?: bigint } = {}): Promise<VerifiedPayment> {
    return this.verifyParsed(parseSignedPayment(body), options.amount);
  }

  private verifyParsed(payment: SignedPayment, amount?: bigint): Promise<VerifiedPayment> {
    // Relay mode is POST /agentpay/v1/pay's alone: a 402 charges for this payee's resource.
    const relay = amount === undefined ? this.options.relay : undefined;
    return verifySignedPayment(payment, {
      client: this.client,
      receiver: this.receiver,
      executor: this.executor,
      ...(relay === undefined ? {} : { relay }),
      amount,
      minHeadroomSecs: this.options.minHeadroomSecs,
      maxValidToSeconds: this.options.maxValidToSeconds,
      now: this.options.now,
    });
  }

  /**
   * Runs `send` with the executor's next nonce, serialized with every relay. Whatever else sends
   * from the executor key in-process (the x402 facilitators' settlements) goes through here.
   */
  withNonce<T>(send: (nonce: number) => Promise<T>): Promise<T> {
    return this.nonces.withNonce(send);
  }

  /**
   * Simulate, broadcast and wait for a payment the caller has verified and reserved. Records
   * each broadcast tx in the ledger's relays. Throws SettlementError: the caller marks the id
   * failed when `final`, and leaves it reserved while the tx may still land.
   */
  async settle(verified: VerifiedPayment, hooks: PayHooks = {}): Promise<RelayReceipt> {
    const { payment } = verified;
    const key = `${payment.intent.payer.toLowerCase()}:${payment.batch.nonce}`;
    if (this.inFlight.has(key)) {
      throw new DuplicatePendingError(
        `batch nonce ${payment.batch.nonce} of ${payment.intent.payer} is already being settled`,
        this.retryAfter,
      );
    }
    this.inFlight.add(key);
    this.settling.add(payment.paymentId);
    const hold = this.faults.has('hold-until-expiry');
    let nonce = 0;
    let mined: TransactionReceipt | undefined;
    try {
      // Verify bound intent.receiver to this payee's receiver, or (relay mode) let it be anyone.
      const context = this.broadcastContext(payment.intent.receiver);
      const relayReceipt = await broadcastPayment(verified, context, {
        beforeSend: hold
          ? () =>
              waitPastDeadline(this.client, payment.intent.validTo, this.options.pollingIntervalMs)
          : undefined,
        onSent: (s) => {
          nonce = s.nonce;
          this.ledger.relayUpsert({
            txHash: s.hash,
            paymentId: payment.paymentId,
            nonce: s.nonce,
            gasUsed: null,
            status: 'pending',
          });
          hooks.onBroadcast?.(s.hash);
        },
        onMined: (receipt) => {
          mined = receipt;
          this.ledger.relayUpsert({
            txHash: receipt.transactionHash,
            paymentId: payment.paymentId,
            nonce,
            gasUsed: receipt.gasUsed,
            status: receipt.status === 'success' ? 'mined' : 'reverted',
          });
        },
      });
      assertFeePaid(payment, mined as TransactionReceipt);
      return relayReceipt;
    } finally {
      this.inFlight.delete(key);
      this.settling.delete(payment.paymentId);
    }
  }

  /**
   * The cached outcome of a payment id, answered before verify: a settled (paymentId,
   * intentHash) gets its receipt back even once its deadline has passed and its seq is spent.
   * Returns undefined when the id is free (unknown, or failed and open to a retry).
   */
  private replay(paymentId: string, hash: Hex): RelayReceipt | undefined {
    const row = this.ledger.getPayment(paymentId);
    if (row === undefined || row.status === 'failed') return undefined;
    if (row.intentHash.toLowerCase() !== hash.toLowerCase()) {
      throw new AgentpayError(
        ErrorCode.PAYMENT_ID_CONFLICT,
        `paymentId ${paymentId} is taken by a different intent (${row.intentHash})`,
      );
    }
    if (row.status === 'reserved') {
      throw new DuplicatePendingError(`paymentId ${paymentId} is being settled`, this.retryAfter);
    }
    return this.rowReceipt(paymentId) ?? this.unreadableReceipt(paymentId);
  }

  /**
   * The receipt of a relay that charged the payer after its attempt lost the id to a retry (an
   * orphan settlement of /pay, see pay): what the payer paid for. `hash`, when given, must be the
   * intent that relay carried, which only the payer's own signed payment matches: that delivery
   * claims it, and the same receipt answered again serves nothing twice. Without `hash` the
   * receipt is only read: claiming is a state change, and it is the payer's.
   */
  private orphanReceipt(paymentId: string, hash?: Hex): RelayReceipt | undefined {
    const orphan = this.ledger
      .orphansOf(paymentId)
      .find(
        (o) =>
          o.routeKey === PAY_ROUTE &&
          (hash === undefined || o.intentHash.toLowerCase() === hash.toLowerCase()),
      );
    const parsed = orphan && RelayReceiptSchema.safeParse(orphan.receipt);
    if (orphan === undefined || !parsed?.success) return undefined;
    if (hash !== undefined && orphan.claimedAt === null) {
      this.ledger.claimOrphan(paymentId, orphan.attempt);
    }
    return parsed.data;
  }

  private unreadableReceipt(paymentId: string): never {
    throw new AgentpayError(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `paymentId ${paymentId} is settled by another scheme; it carries no relay receipt`,
    );
  }

  /** POST /agentpay/v1/pay: steps 1-13, idempotent per paymentId. */
  async pay(body: unknown, hooks: PayHooks = {}): Promise<RelayReceipt> {
    const payment = parseSignedPayment(body);
    const hash = intentHash(payment.intent);
    const owed = this.orphanReceipt(payment.paymentId, hash);
    if (owed !== undefined) return owed;
    const cached = this.replay(payment.paymentId, hash);
    if (cached !== undefined) return cached;

    const verified = await this.verifyParsed(payment);
    const { paymentId } = payment;
    const reserved = this.ledger.reserve(
      paymentId,
      verified.intentHash,
      'agentpay-swap',
      this.relayedReservation(payment),
    );
    switch (reserved.kind) {
      case 'dup-settled':
        return this.rowReceipt(paymentId) ?? this.unreadableReceipt(paymentId);
      case 'dup-reserved':
        throw new DuplicatePendingError(
          `paymentId ${paymentId} is being settled`,
          reserved.retryAfter,
        );
      case 'conflict':
        throw new AgentpayError(
          ErrorCode.PAYMENT_ID_CONFLICT,
          `paymentId ${paymentId} is taken by a different intent (${reserved.intentHash})`,
        );
      case 'new':
      case 'retry-after-failed':
        break;
    }
    // Both writes below name this attempt: once the id is failed and reserved again by a retry,
    // they leave the retry's reservation as it is.
    const { attempt } = reserved;

    let receipt: RelayReceipt;
    try {
      receipt = await this.settle(verified, hooks);
    } catch (error) {
      // A tx that may still land keeps the id reserved. Anything else (refused before broadcast,
      // another id already settling this batch, reverted, wrong amount) frees it for a retry.
      if (error instanceof SettlementError && !error.final) throw error;
      this.ledger.markFailed(paymentId, {
        attempt,
        ...(error instanceof SettlementError && error.txHash !== undefined
          ? { txHash: error.txHash }
          : {}),
      });
      throw error;
    }
    // Reconcile failed this attempt and a retry reserved the id again, yet the relay landed: the
    // payer is charged and the row is the retry's. The charge is kept as an orphan settlement:
    // the payer claims its receipt by sending this payment again; GET /pay/:paymentId reads it.
    const orphan: OrphanDetails = {
      scheme: 'agentpay-swap',
      amount: receipt.received.toString(),
      routeKey: PAY_ROUTE,
      payer: payment.intent.payer,
      intentHash: verified.intentHash,
    };
    const written = this.ledger.markSettled(paymentId, {
      attempt,
      txHash: receipt.txHash,
      receipt: toWire(RelayReceiptSchema, receipt),
      orphan,
    });
    if (written.kind === 'stale') {
      const charge = { paymentId, attempt, txHash: receipt.txHash };
      this.options.onError?.(orphanNotice(charge, written.attempt, orphan));
      throw new OrphanedSettlementError(
        charge,
        written.attempt,
        `send this payment again, or GET /agentpay/v1/pay/${paymentId}, for its receipt`,
      );
    }
    return receipt;
  }

  /**
   * What a relayed payment (to a receiver other than the payee's own) is reserved with: reconcile
   * reads `payTo` to know whose Transfer sum settles it. A payment to `receiver` stores nothing.
   */
  private relayedReservation(payment: SignedPayment): ReservedPayment | undefined {
    const { intent } = payment;
    if (isAddressEqual(intent.receiver, this.receiver)) return undefined;
    return {
      accepted: {
        scheme: 'agentpay-swap',
        network: BASE.caip2,
        amount: intent.buyAmount.toString(),
        asset: intent.buyToken,
        payTo: intent.receiver,
      },
      payload: toWire(SignedPaymentSchema, payment) as Record<string, unknown>,
    };
  }

  /**
   * GET /agentpay/v1/pay/:paymentId: the settled payment's relay receipt, if it has one, else the
   * receipt of a relay of that id that charged the payer after a retry took the id (pay). Read
   * only: it never claims that orphan, whoever asks; the payer's payment sent again does.
   */
  receiptOf(paymentId: string): RelayReceipt | undefined {
    return this.rowReceipt(paymentId) ?? this.orphanReceipt(paymentId);
  }

  /** The relay receipt the id's settled row holds, if it has one. */
  private rowReceipt(paymentId: string): RelayReceipt | undefined {
    const row = this.ledger.getPayment(paymentId);
    if (row === undefined || (row.status !== 'settled' && row.status !== 'settled-unserved')) {
      return undefined;
    }
    const parsed = RelayReceiptSchema.safeParse(row.receipt);
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * Resolves reservations still `reserved` past the receipt timeout (a crash, or a receipt that
   * did not come in time), from the chain:
   * - agentpay-swap: a relay mined to the receiver settles the id and a revert fails it. With
   *   nothing mined, the id fails once its intent's deadline has surely passed (its validTo was at
   *   most maxValidToSeconds past the reservation), since nothing can land after.
   * - exact: a used EIP-3009 authorization settles the id when its tx moved the value to the
   *   receiver (and fails it otherwise: cancelled); an unused one fails once past validBefore.
   *   On Solana (`options.solana`): the transaction's signature found on chain settles the id
   *   (failed there, fails it), and not found once its blockhash can no longer land fails it.
   * - batch-settlement: the id settles when the channel's charge (stored, or claimed on-chain)
   *   covers the voucher's maxClaimableAmount, and fails otherwise; never while a request holds
   *   the channel.
   * A row reserved without its payment (or of a shape none of these read) is left as it is, and
   * so is one reserved again (failed by its own settle, then retried) while the chain was read:
   * each write names the attempt listed. Neither is in the result.
   * Run at boot and on every tick; a call made while one runs joins it.
   */
  reconcile(): Promise<ReconcileResult> {
    this.reconciling ??= this.reconcileOnce().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private async reconcileOnce(): Promise<ReconcileResult> {
    const now = (this.options.clock ?? Date.now)();
    const timeoutMs = this.options.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
    const horizonMs = (this.options.maxValidToSeconds ?? MAX_VALID_TO_SECONDS) * 1000 + timeoutMs;
    const result: ReconcileResult = { settled: [], failed: [], pending: [] };
    for (const row of this.ledger.listReserved({ olderThanMs: now - timeoutMs })) {
      if (this.settling.has(row.paymentId)) continue;
      let outcome: keyof ReconcileResult | undefined;
      switch (row.scheme) {
        case 'agentpay-swap':
          outcome = await this.reconcileSwap(row, now - row.updatedAt >= horizonMs);
          break;
        case 'exact':
          outcome = row.payment?.accepted.network.startsWith('solana:')
            ? await this.reconcileSolana(row)
            : await this.reconcileExact(row);
          break;
        case 'batch-settlement':
          outcome = await this.reconcileBatch(row);
          break;
        default:
          outcome = undefined;
      }
      if (outcome !== undefined) result[outcome].push(row.paymentId);
    }
    return result;
  }

  private async reconcileSwap(
    row: PaymentRow,
    expired: boolean,
  ): Promise<keyof ReconcileResult | undefined> {
    const { paymentId, attempt } = row;
    const relays = this.ledger.relaysOf(paymentId);
    const unmined: typeof relays = [];
    let failedTx: Hex | undefined;
    for (const relay of relays) {
      const receipt = await this.minedReceipt(relay.txHash);
      if (receipt === undefined) {
        unmined.push(relay);
        continue;
      }
      const ok = receipt.status === 'success';
      this.ledger.relayUpsert({
        ...relay,
        gasUsed: receipt.gasUsed,
        status: ok ? 'mined' : 'reverted',
      });
      const received = ok ? receivedBy(receipt, this.payToOf(row)) : 0n;
      if (received > 0n) {
        const settled: RelayReceipt = {
          paymentId,
          status: 'settled',
          txHash: receipt.transactionHash,
          blockNumber: receipt.blockNumber,
          received,
          gasUsed: receipt.gasUsed,
        };
        const written = this.ledger.markSettled(paymentId, {
          attempt,
          txHash: settled.txHash,
          receipt: toWire(RelayReceiptSchema, settled),
        });
        return resolved(written, 'settled');
      }
      failedTx = receipt.transactionHash;
    }
    // No relay recorded yet may mean a crash between the node accepting the tx and onSent.
    if (!expired && (unmined.length > 0 || failedTx === undefined)) return 'pending';
    const written = this.ledger.markFailed(paymentId, {
      attempt,
      ...(failedTx === undefined ? {} : { txHash: failedTx }),
    });
    // A later attempt's relays may be among the unmined: only a failure that applied drops them.
    if (written.kind === 'stale') return undefined;
    for (const relay of unmined) this.ledger.relayUpsert({ ...relay, status: 'dropped' });
    return 'failed';
  }

  /**
   * exact (EIP-3009): reads the authorization's state at the latest block, so an unused one
   * found past validBefore can no longer land. A used one is matched to its AuthorizationUsed
   * tx, searched only among the blocks its validity window allows.
   */
  private async reconcileExact(row: PaymentRow): Promise<keyof ReconcileResult | undefined> {
    const parsed = ExactReservationSchema.safeParse(row.payment);
    if (!parsed.success) return undefined;
    const { asset, network } = parsed.data.accepted;
    const auth = parsed.data.payload.authorization;
    const latest = await getBlock(this.client, { blockTag: 'latest' });
    const used = await readContract(this.client, {
      address: asset,
      abi: EIP3009_ABI,
      functionName: 'authorizationState',
      args: [auth.from, auth.nonce],
      blockNumber: latest.number,
    });
    if (!used) {
      if (latest.timestamp < auth.validBefore) return 'pending';
      return resolved(this.ledger.markFailed(row.paymentId, { attempt: row.attempt }), 'failed');
    }
    // transferWithAuthorization requires validAfter < block.timestamp < validBefore.
    const fromBlock = await this.firstBlockAtOrAfter(auth.validAfter + 1n, latest);
    const toBlock = (await this.firstBlockAtOrAfter(auth.validBefore, latest)) - 1n;
    const uses =
      fromBlock > toBlock
        ? []
        : await getLogs(this.client, {
            address: asset,
            event: AUTHORIZATION_USED,
            args: { authorizer: auth.from, nonce: auth.nonce },
            fromBlock,
            toBlock,
          });
    for (const use of uses) {
      const receipt = await getTransactionReceipt(this.client, { hash: use.transactionHash });
      const paid = parseEventLogs({
        abi: erc20Abi,
        eventName: 'Transfer',
        logs: receipt.logs,
      }).some(
        (t) =>
          isAddressEqual(t.address, asset) &&
          isAddressEqual(t.args.from, auth.from) &&
          isAddressEqual(t.args.to, this.receiver) &&
          t.args.value === auth.value,
      );
      if (receipt.status !== 'success' || !paid) continue;
      const written = this.ledger.markSettled(row.paymentId, {
        attempt: row.attempt,
        txHash: receipt.transactionHash,
        receipt: {
          success: true,
          transaction: receipt.transactionHash,
          network,
          payer: auth.from,
          amount: auth.value.toString(),
        },
      });
      return resolved(written, 'settled');
    }
    // Used, but not to pay the receiver: cancelled (cancelAuthorization) or spent elsewhere.
    const [use] = uses;
    const written = this.ledger.markFailed(row.paymentId, {
      attempt: row.attempt,
      ...(use === undefined ? {} : { txHash: use.transactionHash }),
    });
    return resolved(written, 'failed');
  }

  /**
   * exact on Solana, through `options.solana`. A chain read that fails leaves the row pending
   * (and is told to onError): one RPC hiccup does not stop the pass.
   */
  private async reconcileSolana(row: PaymentRow): Promise<keyof ReconcileResult | undefined> {
    const { solana } = this.options;
    if (solana === undefined || row.payment === null) return undefined;
    let resolution: SolanaResolution | undefined;
    try {
      resolution = await solana.resolve(row.paymentId, row.payment);
    } catch (error) {
      this.options.onError?.(
        new Error(`reconcile: Solana payment ${row.paymentId} could not be resolved`, {
          cause: error,
        }),
      );
      return 'pending';
    }
    switch (resolution?.outcome) {
      case undefined:
        return undefined;
      case 'pending':
        return 'pending';
      case 'failed':
        return resolved(this.ledger.markFailed(row.paymentId, { attempt: row.attempt }), 'failed');
      case 'settled':
        // The row records the signature the send was found under, the server's own; a paid-route
        // settle still running compares it exactly (flow.ts `reconciled`).
        return resolved(
          this.ledger.markSettled(row.paymentId, {
            attempt: row.attempt,
            txHash: resolution.signature,
            receipt: resolution.receipt,
          }),
          'settled',
        );
    }
  }

  /**
   * batch-settlement: a voucher's maxClaimableAmount is the channel's charge once it is taken
   * (charged before + price), so the payment was taken iff the charge reached it, in x402's
   * channel storage or claimed on-chain.
   */
  private async reconcileBatch(row: PaymentRow): Promise<keyof ReconcileResult | undefined> {
    const parsed = BatchReservationSchema.safeParse(row.payment);
    if (!parsed.success) return undefined;
    const { accepted, payload } = parsed.data;
    const { channelId, maxClaimableAmount } = payload.voucher;
    // A request holding the channel may yet commit this charge.
    if (await this.channels.isHeld?.(channelId)) return 'pending';
    const stored = await this.channels.get(channelId);
    let covered =
      stored !== undefined && BigInt(stored.chargedCumulativeAmount) >= maxClaimableAmount;
    if (!covered) {
      const [, totalClaimed] = await readContract(this.client, {
        address: ADDR.X402_BATCH_SETTLEMENT,
        abi: batchSettlementABI,
        functionName: 'channels',
        args: [channelId],
      });
      covered = totalClaimed >= maxClaimableAmount;
    }
    if (!covered) {
      return resolved(this.ledger.markFailed(row.paymentId, { attempt: row.attempt }), 'failed');
    }
    const written = this.ledger.markSettled(row.paymentId, {
      attempt: row.attempt,
      receipt: {
        success: true,
        transaction: '',
        network: accepted.network,
        payer: payload.channelConfig.payer,
        amount: accepted.amount,
      },
    });
    return resolved(written, 'settled');
  }

  /**
   * The lowest block whose timestamp is at least `timestamp`; latest + 1 when none is yet.
   * Timestamps rise by at least a second a block, so no block below
   * `latest - (latest.timestamp - timestamp)` qualifies and the search starts there.
   */
  private async firstBlockAtOrAfter(
    timestamp: bigint,
    latest: { number: bigint; timestamp: bigint },
  ): Promise<bigint> {
    if (latest.timestamp < timestamp) return latest.number + 1n;
    let lo = latest.number - (latest.timestamp - timestamp);
    if (lo < 0n) lo = 0n;
    let hi = latest.number;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      const block = await getBlock(this.client, { blockNumber: mid });
      if (block.timestamp >= timestamp) hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  }

  /** Whose Transfer sum settles a swap row: the relayed receiver it was reserved with, else ours. */
  private payToOf(row: PaymentRow): Address {
    const payTo = row.payment?.accepted.payTo;
    return payTo !== undefined && isAddress(payTo) ? payTo : this.receiver;
  }

  private async minedReceipt(hash: Hex): Promise<TransactionReceipt | undefined> {
    try {
      return await getTransactionReceipt(this.client, { hash });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return undefined;
      throw error;
    }
  }
}
