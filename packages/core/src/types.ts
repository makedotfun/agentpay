import type { Address, Hex } from 'viem';
import type { DEFAULT_DELEGATE } from './chain.ts';

// The batch-settlement wire types are @x402/evm 2.32.0's own, never redefined here.
export type {
  BatchSettlementClaimPayload,
  BatchSettlementDepositPayload,
  BatchSettlementPayload,
  BatchSettlementPaymentRequirementsExtra,
  BatchSettlementPaymentResponseExtra,
  BatchSettlementRefundPayload,
  BatchSettlementSettlePayload,
  BatchSettlementVoucherClaim,
  BatchSettlementVoucherFields as Voucher,
  BatchSettlementVoucherPayload,
  ChannelState,
} from '@x402/evm';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** PayIntent v2, compiled for a payer delegated to Calibur. */
export interface PayIntent {
  v: 2;
  chainId: 8453;
  payer: Address;
  receiver: Address;
  buyToken: Address;
  /** Exact, in buyToken units. */
  buyAmount: bigint;
  sellToken: Address;
  /** ceil(quotedIn * (10_000 + slippageBps) / 10_000), default slippageBps 50. */
  sellAmountMax: bigint;
  /** Unix seconds; = Calibur deadline = UR deadline. The payee demands >= 20 s headroom and <= extra.maxValidToSeconds. */
  validTo: number;
  /** uint192 Calibur nonce key = laneOf(receiver, laneIndex). */
  lane: bigint;
  /** uint64, Calibur getSeq(lane) at sign time. */
  seq: bigint;
  /**
   * The relayer's fee when receiver is not the payee's own receiver (relay mode): the swap pays
   * the payer buyAmount + fee.amount, which then transfers buyAmount to receiver and fee.amount
   * to fee.to. Absent (or 0) compiles byte-identical to a fee-less intent.
   */
  fee?: Fee;
  /** sellToken units to the payee's executor; absent by default (the payee prices gas into X). */
  gasLeg?: { to: Address; amount: bigint };
  /** bytes32 = keccak256(utf8(paymentId)). */
  appData: Hex;
}

/** A USDC amount paid to `to` inside the payer's own batch. */
export interface Fee {
  to: Address;
  amount: bigint;
}

/** A payee's relay fee: max(minAmount, ceil(buyAmount * bps / 10_000)) + gas, paid to `to`. */
export interface FeeSchedule {
  /** Basis points of buyAmount, 0..10_000. */
  bps: number;
  /** The floor of the percentage part, in buyToken units. */
  minAmount: bigint;
  to: Address;
}

export type Route =
  | { kind: 'direct' }
  | { kind: 'v3' /** output-first for exact-out */; path: Hex; fees: number[]; quotedIn: bigint };

export interface CaliburCall {
  to: Address;
  value: bigint;
  data: Hex;
}

export interface SignedBatchedCall {
  batchedCall: { calls: CaliburCall[]; revertOnFailure: true };
  /** lane << 64 | seq */
  nonce: bigint;
  /** 0x00..00 = the root key */
  keyHash: Hex;
  executor: Address;
  deadline: bigint;
}

export interface Authorization7702 {
  chainId: 8453;
  address: Address;
  nonce: number;
  yParity: 0 | 1;
  r: Hex;
  s: Hex;
}

export interface SignedPayment {
  /** 16–128 chars, the x402 payment-identifier. */
  paymentId: string;
  intent: PayIntent;
  route: Route;
  batch: SignedBatchedCall;
  /** abi.encode(bytes sig, bytes hookData = 0x) */
  signature: Hex;
  /** Present iff the payer has no code yet. */
  authorization?: Authorization7702;
}

export interface RelayReceipt {
  paymentId: string;
  status: 'settled';
  txHash: Hex;
  blockNumber: bigint;
  /** == intent.buyAmount */
  received: bigint;
  gasUsed: bigint;
}

export interface ChannelConfig {
  payer: Address;
  /** Safety rule 6: the payer never delegates voucher signing. */
  payerAuthorizer: typeof ZERO_ADDRESS;
  receiver: Address;
  receiverAuthorizer: Address;
  token: Address;
  /** uint40, 900..2_592_000 */
  withdrawDelay: number;
  salt: Hex;
}

export type Scheme = 'exact' | 'batch-settlement' | 'agentpay-swap';

export interface AgentpayWellKnown {
  v: 1;
  chainId: 8453;
  receiver: Address;
  executor: Address;
  schemes: Scheme[];
  payEndpoint: '/agentpay/v1/pay';
  /** What a code-less payer's first authorization targets; a v1.1.0 Calibur payer pays too. */
  delegate: typeof DEFAULT_DELEGATE;
  /** True when the executor relays a payer's batch to any receiver, not only `receiver`. */
  relayThirdParty: boolean;
  /** The fee schedule a relayed (third-party) payment carries; present iff relayThirdParty. */
  fee?: FeeSchedule;
  /** The public quote route, where a payer reads the fee's gas part; set when relayThirdParty. */
  quoteEndpoint?: string;
}

/** A relayed payment's fee as quoted: `amount` = feeFor(buyAmount, the schedule, gasUsdc). */
export interface QuoteFee extends Fee {
  /** The relayer's gas for one settlement right now, in buyToken units. */
  gasUsdc: bigint;
}

/** `GET /agentpay/v1/quote?receiver&buyAmount&sellToken`: what paying `receiver` costs now. */
export interface AgentpayQuote {
  route: Route;
  /** sellToken units that buy buyAmount + fee.amount, slippage included. */
  sellAmountMax: bigint;
  /** Absent when receiver is the payee's own (no fee). */
  fee?: QuoteFee;
  /** The relayer the batch must be bound to (rule 5). */
  executor: Address;
  /** What a code-less payer's first authorization targets; a v1.1.0 Calibur payer pays too. */
  delegate: typeof DEFAULT_DELEGATE;
  /** laneOf(receiver): the Calibur nonce key of lane 0. */
  lane: bigint;
  /** validTo must leave minHeadroomSeconds at verify and be at most maxSeconds out. */
  validToWindow: { minHeadroomSeconds: number; maxSeconds: number };
}

/** Exactly these 6 keys: the readiness contract. */
export interface HealthDoc {
  chainId: number;
  block: string;
  receiver: Address;
  executor: Address;
  schemes: string[];
  version: string;
}

/** The JSON form of T: every bigint crosses the wire as a decimal string. */
export type Wire<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;
