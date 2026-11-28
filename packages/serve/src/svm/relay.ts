import { AgentpayError, ErrorCode, type FeeSchedule, feeFor } from '@agentpay/core';
import {
  type DecodedTransaction,
  DecodeError,
  decodeWire,
  type TokenTransferCheckedView,
} from '@agentpay/solana/decode';
import type { AccountOwnerInfo, ChainReader } from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import { ChainReadError, createChainReader, type SolanaChainReader } from '@agentpay/solana/rpc';
import { readX402Layout } from '@agentpay/solana/x402';
import { ExtendedExactSvmScheme, type LandingOptions } from '@agentpay/solana/x402-facilitator';
import {
  type Address,
  createSolanaRpc,
  getAddressEncoder,
  getProgramDerivedAddress,
  isAddress,
  isSignature,
} from '@solana/kit';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types';
import type { FacilitatorSvmSigner } from '@x402/svm';
import { encodeAbiParameters, type Hex, keccak256 } from 'viem';
import { z } from 'zod';
import {
  RELAY_MAX_COMPUTE_UNITS,
  RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS,
  SOLANA_NETWORKS,
  type SolanaNetwork,
  type SolanaServeConfig,
} from '../config.ts';
import {
  DuplicatePendingError,
  OrphanedSettlementError,
  orphanNotice,
  type SolanaReservationResolver,
  type SolanaResolution,
} from '../relayer/relayer.ts';
import type { Ledger, OrphanDetails, PaymentRow, ReservedPayment } from '../store/ledger.ts';
import { SOLANA_EXACT_MAX_TIMEOUT_SECONDS, type SolanaFacilitator } from './facilitator.ts';

// Relay mode on Solana: the fee payer relays a 0-SOL wallet's USDC send. The payer builds and
// signs one transaction whose fee payer is the relayer: the compute budget, at most one
// `CreateIdempotent` of the recipient's token account (its rent funded by the relayer and repaid
// in the fee), the payer's `TransferChecked` of the amount to the recipient, the payer's
// `TransferChecked` of the fee to the fee wallet, and a memo that is the payment id. The relayer
// checks it, has it verified by the extended exact scheme (signatures, fee payer isolation,
// budget caps, a clean simulation), co-signs as fee payer only and lands it. The fee leaves in the
// payer's own transaction: the relayer never holds the amount, and is never a token authority.
//
// Each payment id is reserved in the ledger before anything is sent, with the transaction, its
// signature and the last block height its blockhash can land at: a crash mid-settle is resolved
// by reconcile from the chain (`solanaReconciler`), and a replay is answered from the ledger.

/** What the ledger records as a relayed send's route: routes-solana.ts's POST path. */
export const SOLANA_PAY_ROUTE = 'POST /agentpay/v1/solana/pay';

/** serve's payment id form (core's): 16 to 128 of [a-zA-Z0-9_-]. */
const PAYMENT_ID = /^[a-zA-Z0-9_-]{16,128}$/;
const DECIMAL = /^(0|[1-9]\d*)$/;
const U64_MAX = 2n ** 64n - 1n;
/** A version 1 wire is at most 4096 bytes: its base64 is at most 5464 characters. */
const MAX_WIRE_BASE64 = 5464;
/** Every RPC read here gives up after this long. */
const CHAIN_TIMEOUT_MS = 5_000;

const TOKEN_PROGRAM_ADDRESS = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as Address;
const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL' as Address;
const SIMULATION_FAILED = 'invalid_exact_svm_transaction_simulation_failed';
/** The settler's answers for a send whose landing it did not see: the outcome is not known. */
const OUTCOME_UNKNOWN = new Set(['settlement_pending', 'post_settlement_transfer_not_confirmed']);

/** `owner`'s associated token account of `mint` (Token program). */
export async function tokenAccountOf(owner: Address, mint: Address): Promise<Address> {
  const encoder = getAddressEncoder();
  const [account] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    seeds: [encoder.encode(owner), encoder.encode(TOKEN_PROGRAM_ADDRESS), encoder.encode(mint)],
  });
  return account;
}

// ---------------------------------------------------------------------------------------------
// The chain reads reconcile takes

/** A signature's status as `getSignatureStatuses` answers it. */
export interface SolanaSignatureStatus {
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
  /** The transaction's error, null when it succeeded. */
  err: unknown;
}

/** The two reads that tell whether a sent transaction landed or never can. */
export interface SolanaLandingChain {
  /** The block height at `finalized`: every fork builds on it. */
  blockHeight(): Promise<bigint>;
  /** The signature's status, searched in history at every commitment; null when none is held. */
  signatureStatus(signature: string): Promise<SolanaSignatureStatus | null>;
}

/** `SolanaLandingChain` over kit's RPC at `rpcUrl`. */
export function solanaLandingChain(rpcUrl: string): SolanaLandingChain {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async blockHeight() {
      return rpc
        .getBlockHeight({ commitment: 'finalized' })
        .send({ abortSignal: AbortSignal.timeout(CHAIN_TIMEOUT_MS) });
    },
    async signatureStatus(signature) {
      if (!isSignature(signature)) throw new Error(`${signature} is not a base58 signature`);
      const answer = await rpc
        .getSignatureStatuses([signature], { searchTransactionHistory: true })
        .send({ abortSignal: AbortSignal.timeout(CHAIN_TIMEOUT_MS) });
      const status = answer.value[0];
      if (status === undefined) throw new Error('getSignatureStatuses answered no status');
      if (status === null) return null;
      return { confirmationStatus: status.confirmationStatus, err: status.err };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// A Solana reservation, and its resolution at reconcile

const decimalOf = z.union([z.string(), z.number(), z.bigint()]).transform((v, ctx) => {
  const text = String(v);
  if (!DECIMAL.test(text)) {
    ctx.addIssue({ code: 'custom', message: 'expected a decimal integer' });
    return z.NEVER;
  }
  return BigInt(text);
});

/**
 * A Solana `exact` reservation: the payment's wire, as the payer signed it (an x402 payment) or
 * co-signed (a relayed send). `accepted` is the server's own: an x402 payment's is the
 * requirements serve matched (its `extra` the blockhash and last valid block height serve read
 * for that request), a relayed send's is written by the relay (`extra` the send's blockhash and
 * the bound the relay read after verifying it). `payload` is the client's on the paid route, so
 * reconcile reads only the wire from it, and `relay` (what a relayed send's receipt names) only
 * to shape the receipt. A relayed send's signature is stored beside, for the record: reconcile
 * signs the message again rather than read one.
 */
const SolanaReservationSchema = z.object({
  accepted: z.object({
    network: z.enum(SOLANA_NETWORKS),
    amount: z.string().regex(DECIMAL),
    extra: z
      .object({
        recentBlockhash: z.string().optional(),
        lastValidBlockHeight: decimalOf.optional(),
      })
      .optional(),
  }),
  payload: z.object({
    transaction: z.string().min(1),
    relay: z
      .object({ payer: z.string(), to: z.string(), fee: z.string(), feeTo: z.string() })
      .optional(),
  }),
});

/** What a relayed send's reservation stores beside the transaction. */
interface RelayReservation {
  payer: string;
  to: string;
  fee: string;
  feeTo: string;
}

/** The fee payer's signature of slot 0, base58, when the wire carries it. */
function slotSignature(decoded: DecodedTransaction): string | null {
  const signature = decoded.signers[0]?.signature;
  return signature === null || signature === undefined ? null : base58Encode(signature);
}

/**
 * The transaction id a wire lands under: the fee payer's signature. Ed25519 is deterministic, so
 * signing the message gives the signature its settle sends, without sending anything.
 */
async function feePayerSignature(
  signer: FacilitatorSvmSigner,
  feePayer: Address,
  network: SolanaNetwork,
  wire: string,
  decoded: DecodedTransaction,
): Promise<string> {
  const signed = decodeWire(await signer.signTransaction(wire, feePayer, network), 'base64');
  const signature = signed.messageSha256 === decoded.messageSha256 ? slotSignature(signed) : null;
  if (signature === null) throw new Error('the fee payer did not sign the message as it came');
  return signature;
}

export interface SolanaReconcilerOptions {
  network: SolanaNetwork;
  feePayer: Address;
  /** Signs the fee payer's slot of an x402 payment, to know the id it lands under. */
  signer: FacilitatorSvmSigner;
  /** `isBlockhashValid`, for a reservation whose server-read height is not its blockhash's. */
  reader: Pick<ChainReader, 'isBlockhashValid'>;
  chain: SolanaLandingChain;
}

/**
 * Resolves a Solana `exact` reservation a crash left `reserved` (the relayer's reconcile calls
 * it): the transaction's signature found on chain settles it (a failed one fails it), and not
 * found once its blockhash can no longer land releases it. The expiry is read before the status:
 * a signature still missing after the blockhash lapsed never lands. Expired is the finalized block
 * height past the last valid block height the server stored for that blockhash
 * (`accepted.extra`), else (none stored, or the payer used another blockhash than the one serve
 * read) `isBlockhashValid` answering false. Nothing the client wrote decides it.
 */
export function solanaReconciler(options: SolanaReconcilerOptions): SolanaReservationResolver {
  return {
    async resolve(
      paymentId: string,
      payment: ReservedPayment,
    ): Promise<SolanaResolution | undefined> {
      const parsed = SolanaReservationSchema.safeParse(payment);
      if (!parsed.success || parsed.data.accepted.network !== options.network) return undefined;
      const { accepted, payload } = parsed.data;
      let decoded: DecodedTransaction;
      try {
        decoded = decodeWire(payload.transaction, 'base64');
      } catch {
        return undefined;
      }
      if (decoded.lifetime.kind !== 'blockhash' || decoded.feePayer !== options.feePayer) {
        return undefined;
      }
      const { blockhash } = decoded.lifetime;
      // The id the transaction lands under is the fee payer's own signature, made again here:
      // a slot 0 or a `signature` the client put in the payload is never looked up (a paid
      // route stores the payload as the client sent it, and no verifier checks either).
      const signature = await feePayerSignature(
        options.signer,
        options.feePayer,
        options.network,
        payload.transaction,
        decoded,
      );
      // The lapse rests on the server's word only: a height in the payload is the client's.
      const height =
        accepted.extra?.recentBlockhash === blockhash
          ? accepted.extra.lastValidBlockHeight
          : undefined;
      const expired =
        height === undefined
          ? !(await options.reader.isBlockhashValid(blockhash))
          : (await options.chain.blockHeight()) > height;
      const status = await options.chain.signatureStatus(signature);
      if (status !== null) {
        // Only processed: a fork may still drop it, or confirm it.
        if (
          status.confirmationStatus !== 'confirmed' &&
          status.confirmationStatus !== 'finalized'
        ) {
          return { outcome: 'pending' };
        }
        // It landed and failed: the fee payer paid its fee, the payer's tokens did not move.
        if (status.err !== null && status.err !== undefined) return { outcome: 'failed' };
        const payer = decoded.signers[1]?.address ?? '';
        const receipt =
          payload.relay === undefined
            ? {
                success: true,
                transaction: signature,
                network: accepted.network,
                payer,
                amount: accepted.amount,
              }
            : relayReceipt(paymentId, accepted.network, signature, accepted.amount, payload.relay);
        return { outcome: 'settled', receipt, signature };
      }
      return expired ? { outcome: 'failed' } : { outcome: 'pending' };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The relay

/** What a send costs through the relay now: `GET /agentpay/v1/solana/quote`'s answer. */
export interface SolanaRelayQuote {
  network: SolanaNetwork;
  /** The mint every leg moves. */
  asset: Address;
  /** The recipient: the owner of `toTokenAccount`. */
  to: Address;
  toTokenAccount: Address;
  /** Base units the recipient gets. */
  amount: bigint;
  /** The fee leg, in base units: the fee schedule's part plus `rent`. */
  fee: bigint;
  /** `solana.relayRentUsdc` when the recipient's token account is missing, else 0. */
  rent: bigint;
  /** The transaction creates `toTokenAccount` (`CreateIdempotent`, funded by `feePayer`). */
  createAccount: boolean;
  /** The fee wallet the fee leg pays; never the fee payer. */
  feeTo: Address;
  feeToTokenAccount: Address;
  /** The relayer: the transaction's fee payer, and nothing else in it. */
  feePayer: Address;
  /** A recent blockhash for the transaction's lifetime. */
  blockhash: string;
  lastValidBlockHeight: bigint;
  /** The highest compute unit limit the send may set: the relayer pays for it. */
  maxComputeUnits: number;
  /** The highest compute unit price (micro-lamports a unit) the send may set. */
  maxPriorityFeeMicroLamports: number;
}

/** A relayed send that landed: `POST /agentpay/v1/solana/pay`'s answer, kept in the ledger. */
export interface SolanaRelayReceipt {
  paymentId: string;
  status: 'settled';
  network: SolanaNetwork;
  /** The transaction's id. */
  signature: string;
  payer: string;
  to: string;
  /** Base units the recipient got. */
  amount: string;
  /** Base units the fee wallet got. */
  fee: string;
  feeTo: string;
}

const SolanaRelayReceiptSchema: z.ZodType<SolanaRelayReceipt> = z.object({
  paymentId: z.string(),
  status: z.literal('settled'),
  network: z.enum(SOLANA_NETWORKS),
  signature: z.string(),
  payer: z.string(),
  to: z.string(),
  amount: z.string(),
  fee: z.string(),
  feeTo: z.string(),
});

function relayReceipt(
  paymentId: string,
  network: SolanaNetwork,
  signature: string,
  amount: string,
  relay: RelayReservation,
): SolanaRelayReceipt {
  return { paymentId, status: 'settled', network, signature, amount, ...relay };
}

const PayBodySchema = z.strictObject({
  transaction: z.string().min(1).max(MAX_WIRE_BASE64),
  paymentId: z.string().regex(PAYMENT_ID, 'expected a 16..128 char [a-zA-Z0-9_-] paymentId'),
});

export interface SolanaRelayOptions {
  config: Pick<
    SolanaServeConfig,
    | 'network'
    | 'rpcUrl'
    | 'payTo'
    | 'mint'
    | 'transactionVersions'
    | 'relayFeeTo'
    | 'relayRentUsdc'
    | 'relayMaxComputeUnits'
    | 'relayMaxPriorityFeeMicroLamports'
  >;
  /** serve's fee schedule: its `to` is Base's; a Solana send's fee goes to `relayFeeTo`. */
  fee: Pick<FeeSchedule, 'bps' | 'minAmount'>;
  /** The Solana facilitator: its fee payer co-signs, and the cache and rent ledger are shared. */
  facilitator: Pick<SolanaFacilitator, 'feePayer' | 'signer' | 'settlementCache' | 'rentLedger'>;
  ledger: Ledger;
  /** Default `createChainReader({ rpcUrl })`. */
  reader?: SolanaChainReader;
  /** How settle looks for the landed transaction. */
  landing?: LandingOptions;
  /** Seconds a DUPLICATE_PENDING answer tells the caller to wait. Default 2. */
  retryAfterSecs?: number;
  /** Told of each orphan settlement (a send that landed after its id was taken again). */
  onError?: (error: unknown) => void;
}

/** The fee wallet a relayed send pays: `relayFeeTo`, else `payTo`; never the fee payer. */
export function relayFeeWallet(
  config: Pick<SolanaServeConfig, 'payTo' | 'relayFeeTo'>,
  feePayer: Address,
): Address {
  const feeTo = config.relayFeeTo ?? config.payTo;
  if (feeTo === feePayer) {
    throw new Error(
      `solana.relayFeeTo ${feeTo} is the fee payer: the fee payer holds SOL only and is never a token authority; set relayFeeTo to another wallet`,
    );
  }
  return feeTo;
}

/** What a send's transaction says, checked against the relay's terms. */
interface SendTerms {
  payer: Address;
  /** The blockhash the send lives by. */
  blockhash: string;
  to: Address;
  amount: bigint;
  fee: bigint;
  create: boolean;
}

function invalid(detail: string): AgentpayError {
  return new AgentpayError(ErrorCode.INVALID_PAYMENT, detail);
}

/** A chain read that failed: nothing was charged. */
async function onChain<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ChainReadError) {
      throw new AgentpayError(
        ErrorCode.SETTLEMENT_FAILED,
        `the Solana RPC could not be read: ${error.message}`,
      );
    }
    throw error;
  }
}

/** The ledger digest of a relayed send: its message (memo, so payment id, included) and route. */
function relayDigest(decoded: DecodedTransaction): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'bytes32' }],
      [SOLANA_PAY_ROUTE, `0x${decoded.messageSha256}`],
    ),
  );
}

/** The verifier's refusal as the error a payer gets. */
function refusal(answer: Pick<VerifyResponse, 'invalidReason' | 'invalidMessage'>): AgentpayError {
  const detail = `${answer.invalidReason ?? 'invalid_payment'}: ${answer.invalidMessage ?? 'refused'}`;
  return answer.invalidReason === SIMULATION_FAILED
    ? new AgentpayError(ErrorCode.SIMULATION_REVERTED, detail)
    : invalid(detail);
}

/**
 * The relay for 0-SOL sends (relay mode with a `solana` block). `quote` prices a send; `pay`
 * checks, verifies, reserves, co-signs and lands one, idempotent per payment id.
 */
export class SolanaRelay {
  readonly network: SolanaNetwork;
  readonly mint: Address;
  readonly feePayer: Address;
  readonly feeTo: Address;
  /** Relay rent for a missing recipient account; undefined: such a send is refused. */
  readonly rentUsdc: bigint | undefined;
  readonly fee: Pick<FeeSchedule, 'bps' | 'minAmount'>;
  /** The compute budget a send may ask of the relayer: its limit and its price. */
  readonly maxComputeUnits: number;
  readonly maxPriorityFeeMicroLamports: number;
  private readonly ledger: Ledger;
  private readonly reader: SolanaChainReader;
  private readonly scheme: ExtendedExactSvmScheme;
  private readonly signer: FacilitatorSvmSigner;
  private readonly options: SolanaRelayOptions;
  private feeToAccount: Promise<Address> | undefined;

  constructor(options: SolanaRelayOptions) {
    const { config, facilitator } = options;
    this.options = options;
    this.network = config.network;
    this.mint = config.mint;
    this.feePayer = facilitator.feePayer;
    this.feeTo = relayFeeWallet(config, facilitator.feePayer);
    this.rentUsdc = config.relayRentUsdc;
    this.fee = options.fee;
    this.maxComputeUnits = config.relayMaxComputeUnits ?? RELAY_MAX_COMPUTE_UNITS;
    this.maxPriorityFeeMicroLamports =
      config.relayMaxPriorityFeeMicroLamports ?? RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS;
    this.ledger = options.ledger;
    this.signer = facilitator.signer;
    this.reader = options.reader ?? createChainReader({ rpcUrl: config.rpcUrl });
    // One split (the fee leg); a create only when its rent is repaid. The cache and the rent
    // ledger are the facilitator's: a message is settled once, and rent funded once a day.
    this.scheme = new ExtendedExactSvmScheme(facilitator.signer, {
      reader: this.reader,
      maxSplits: 1,
      ataCreationSponsored: config.relayRentUsdc !== undefined,
      transactionVersions: config.transactionVersions,
      maxComputeUnits: this.maxComputeUnits,
      maxPriorityFeeMicroLamports: this.maxPriorityFeeMicroLamports,
      settlementCache: facilitator.settlementCache,
      rentLedger: facilitator.rentLedger,
      ...(options.landing === undefined ? {} : { landing: options.landing }),
    });
  }

  private get retryAfter(): number {
    return this.options.retryAfterSecs ?? 2;
  }

  private feeToTokenAccount(): Promise<Address> {
    this.feeToAccount ??= tokenAccountOf(this.feeTo, this.mint);
    return this.feeToAccount;
  }

  /** The fee schedule's part for `amount`: no gas part, the relayer's SOL fees are in it. */
  scheduleFee(amount: bigint): bigint {
    return feeFor(amount, this.fee, 0n);
  }

  /**
   * What sending `amount` base units to `to` costs now. Refuses a recipient that is the fee payer
   * or the fee wallet, and one with no token account while `relayRentUsdc` is unset.
   */
  async quote(toText: string, amountText: string): Promise<SolanaRelayQuote> {
    if (!isAddress(toText)) throw invalid(`to ${toText} is not a base58 Solana address`);
    const to = this.recipient(toText);
    if (!DECIMAL.test(amountText) || BigInt(amountText) === 0n || BigInt(amountText) > U64_MAX) {
      throw invalid(`amount ${amountText} is not a positive integer of base units`);
    }
    const amount = BigInt(amountText);
    const [toTokenAccount, feeToTokenAccount] = await Promise.all([
      tokenAccountOf(to, this.mint),
      this.feeToTokenAccount(),
    ]);
    const owners = await onChain(this.reader.accountOwners([toTokenAccount, feeToTokenAccount]));
    if ((owners.get(feeToTokenAccount) ?? null) === null) {
      throw new AgentpayError(
        ErrorCode.SETTLEMENT_FAILED,
        `the relay's fee wallet ${this.feeTo} has no token account of ${this.mint}: it cannot take a fee`,
      );
    }
    const missing = this.missingAccount(owners.get(toTokenAccount) ?? null, to, toTokenAccount);
    const rent = this.rentFor(missing, to);
    const latest = await onChain(this.reader.latestBlockhash());
    return {
      network: this.network,
      asset: this.mint,
      to,
      toTokenAccount,
      amount,
      fee: this.scheduleFee(amount) + rent,
      rent,
      createAccount: missing,
      feeTo: this.feeTo,
      feeToTokenAccount,
      feePayer: this.feePayer,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
      maxComputeUnits: this.maxComputeUnits,
      maxPriorityFeeMicroLamports: this.maxPriorityFeeMicroLamports,
    };
  }

  /** A recipient the relay sends to: never its own fee payer or fee wallet. */
  private recipient(to: Address): Address {
    if (to === this.feePayer) {
      throw invalid(`to ${to} is the relay's fee payer, which holds SOL only and takes no tokens`);
    }
    if (to === this.feeTo) {
      throw invalid(`to ${to} is the relay's fee wallet: a send to it pays it twice`);
    }
    return to;
  }

  /**
   * Whether `account` (the recipient's token account) is missing. An account there that is not
   * a token account of the mint owned by `to` is refused: no send could pay it.
   */
  private missingAccount(info: AccountOwnerInfo | null, to: Address, account: Address): boolean {
    if (info === null) return true;
    if (info.token?.mint !== this.mint || info.token.owner !== to) {
      throw invalid(`${account} is not ${to}'s token account of ${this.mint}`);
    }
    return false;
  }

  /**
   * The rent a send repays: relayRentUsdc when it creates the (missing) account; refused when it
   * is unset.
   */
  private rentFor(creates: boolean, to: Address): bigint {
    if (!creates) return 0n;
    if (this.rentUsdc === undefined) {
      throw invalid(
        `${to} has no token account of ${this.mint}, and this relay funds none (rent is never a gift): the recipient must open one first`,
      );
    }
    return this.rentUsdc;
  }

  /**
   * POST /agentpay/v1/solana/pay: `{ transaction, paymentId }`, the payer-signed wire. Answers the
   * receipt once it landed; a payment id already settled is answered from the ledger, sending
   * nothing. Throws an AgentpayError: INVALID_PAYMENT (the transaction is not a relayed send),
   * FEE_MISMATCH (the fee leg is below the schedule), BUDGET_EXCEEDED (a compute unit limit or
   * price above the relay's caps), SIMULATION_REVERTED, DUPLICATE_PENDING,
   * PAYMENT_ID_CONFLICT or SETTLEMENT_FAILED.
   */
  async pay(body: unknown): Promise<SolanaRelayReceipt> {
    const parsedBody = PayBodySchema.safeParse(body);
    if (!parsedBody.success) {
      throw invalid(
        parsedBody.error.issues
          .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
          .join('; '),
      );
    }
    const { transaction, paymentId } = parsedBody.data;
    let decoded: DecodedTransaction;
    try {
      decoded = decodeWire(transaction, 'base64');
    } catch (error) {
      throw invalid(
        `the transaction does not decode: ${error instanceof DecodeError ? error.message : String(error)}`,
      );
    }
    const digest = relayDigest(decoded);
    const owed = this.orphanReceipt(paymentId, digest);
    if (owed !== undefined) return owed;
    const cached = this.replay(paymentId, digest);
    if (cached !== undefined) return cached;

    const terms = await this.terms(decoded, paymentId);
    const requirements = this.requirementsOf(terms, paymentId);
    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: { transaction },
    };
    const verified = await this.scheme.verify(payload, requirements);
    if (!verified.isValid) throw refusal(verified);
    // The simulation just read the blockhash at `confirmed`: no blockhash that bank knows lands
    // past the latest one's last valid height, so that height bounds this transaction's.
    const { lastValidBlockHeight } = await onChain(this.reader.latestBlockhash());
    const signature = await feePayerSignature(
      this.signer,
      this.feePayer,
      this.network,
      transaction,
      decoded,
    );
    const relay: RelayReservation = {
      payer: terms.payer,
      to: terms.to,
      fee: terms.fee.toString(),
      feeTo: this.feeTo,
    };
    // The lapse bound is the relay's own read, kept in `accepted` (server-written on every route)
    // with the blockhash it bounds; never in the payload, which the paid route takes from clients.
    const accepted = {
      scheme: 'exact',
      network: this.network,
      amount: terms.amount.toString(),
      asset: this.mint,
      payTo: terms.to,
      extra: {
        recentBlockhash: terms.blockhash,
        lastValidBlockHeight: lastValidBlockHeight.toString(),
      },
    };
    const reserved = this.ledger.reserve(paymentId, digest, 'exact', {
      accepted,
      payload: { transaction, signature, relay },
    });
    switch (reserved.kind) {
      case 'dup-settled':
        return this.rowReceipt(reserved.payment) ?? this.notARelay(paymentId);
      case 'dup-reserved':
        throw new DuplicatePendingError(
          `paymentId ${paymentId} is being settled`,
          reserved.retryAfter,
        );
      case 'conflict':
        throw new AgentpayError(
          ErrorCode.PAYMENT_ID_CONFLICT,
          `paymentId ${paymentId} is taken by a different payment (${reserved.intentHash})`,
        );
      case 'new':
      case 'retry-after-failed':
        break;
    }
    const { attempt } = reserved;

    // A throw here leaves the id reserved: the send may be out, and reconcile reads the chain.
    const settled: SettleResponse = await this.scheme.settle(payload, requirements);
    if (!settled.success) {
      const reason = settled.errorReason ?? 'settlement_failed';
      if (OUTCOME_UNKNOWN.has(reason)) {
        throw new AgentpayError(
          ErrorCode.SETTLEMENT_FAILED,
          `payment ${paymentId} was sent as ${settled.transaction || signature} and its landing was not seen (${reason}): it stays reserved until it lands or its blockhash lapses; send it again to read its outcome`,
        );
      }
      this.release(paymentId, attempt);
      if (reason === 'invalid_exact_svm_transaction_failed') {
        throw new AgentpayError(
          ErrorCode.SETTLEMENT_FAILED,
          `payment ${paymentId} did not land: ${settled.errorMessage ?? reason}`,
        );
      }
      throw refusal({ invalidReason: reason, invalidMessage: settled.errorMessage });
    }

    const receipt = relayReceipt(
      paymentId,
      this.network,
      settled.transaction,
      terms.amount.toString(),
      relay,
    );
    // The row and an orphan record the send's signature and its payer. (kit's
    // isSignature throws on text that is not base58: the pattern comes first.)
    const sent = settled.transaction;
    const txHash =
      /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sent) && isSignature(sent) ? sent : undefined;
    const orphan: OrphanDetails = {
      scheme: 'exact',
      amount: (terms.amount + terms.fee).toString(),
      routeKey: SOLANA_PAY_ROUTE,
      payer: terms.payer,
      intentHash: digest,
    };
    let written: ReturnType<Ledger['markSettled']>;
    try {
      written = this.ledger.markSettled(paymentId, {
        attempt,
        ...(txHash === undefined ? {} : { txHash }),
        receipt,
        orphan,
      });
    } catch (error) {
      // Reconcile read it landed first: the row is this attempt's, settled.
      const row = this.ledger.getPayment(paymentId);
      if (row?.status === 'settled' && row.attempt === attempt) {
        return this.rowReceipt(row) ?? this.notARelay(paymentId);
      }
      throw error;
    }
    if (written.kind === 'stale') {
      const charge = { paymentId, attempt, txHash: settled.transaction };
      this.options.onError?.(orphanNotice(charge, written.attempt, orphan));
      throw new OrphanedSettlementError(
        charge,
        written.attempt,
        'send this same payment again for its receipt',
      );
    }
    return receipt;
  }

  /**
   * The send a transaction makes, checked against the relay: the relayer is the fee payer and
   * no token authority; exactly the compute budget, at most one `CreateIdempotent` of the
   * recipient's account funded by the relayer (only of a missing account, and its rent always in
   * the fee), the payer's transfer to the recipient, the payer's transfer of at least the
   * scheduled fee to the fee wallet, and the memo `paymentId`.
   */
  private async terms(decoded: DecodedTransaction, paymentId: string): Promise<SendTerms> {
    if (decoded.feePayer !== this.feePayer) {
      throw invalid(
        `the fee payer is ${decoded.feePayer}, not this relay's ${this.feePayer}: quote first`,
      );
    }
    if (decoded.lifetime.kind !== 'blockhash') {
      throw invalid('a relayed send lives by a recent blockhash, never a durable nonce');
    }
    const { blockhash } = decoded.lifetime;
    if (decoded.addressTableLookups.length > 0) {
      throw invalid('a relayed send loads no lookup tables');
    }
    const read = readX402Layout(decoded.instructions);
    if (!read.ok) throw invalid(`not a relayed send: ${read.why}`);
    const { layout } = read;
    this.checkBudget(decoded, layout.limit?.units ?? null, layout.price?.microLamports ?? null);
    const transfers: TokenTransferCheckedView[] = [layout.primary, ...layout.splits];
    const relayerMoves = transfers.find((t) => t.authority === this.feePayer);
    if (relayerMoves !== undefined) {
      throw invalid(
        `instruction ${relayerMoves.index} moves tokens under the relay's fee payer: the relayer is never a token authority`,
      );
    }
    if (layout.guards.length > 0) {
      throw invalid(
        'a relayed send carries no instruction beyond its compute budget, create, transfers and memo',
      );
    }
    const [primary, feeLeg] = transfers;
    if (primary === undefined || feeLeg === undefined || transfers.length !== 2) {
      throw invalid(
        `a relayed send is two transfers, the amount to the recipient then the fee to ${this.feeTo}; it has ${transfers.length}`,
      );
    }
    if (layout.memo?.text !== paymentId) {
      throw invalid('a relayed send carries one memo, the payment id');
    }
    const payer = decoded.signers[1]?.address;
    if (payer === undefined || decoded.signers.length !== 2) {
      throw invalid('a relayed send is signed by the relayer as fee payer and by the payer only');
    }
    for (const transfer of transfers) {
      if (transfer.authority !== payer) {
        throw invalid(
          `instruction ${transfer.index} moves tokens of ${transfer.authority}, not of the payer`,
        );
      }
      if (transfer.mint !== this.mint) {
        throw invalid(`instruction ${transfer.index} moves ${transfer.mint}, not ${this.mint}`);
      }
    }
    const feeToTokenAccount = await this.feeToTokenAccount();
    if (feeLeg.destination !== feeToTokenAccount) {
      throw invalid(
        `the second transfer pays ${feeLeg.destination}, not the fee wallet's account ${feeToTokenAccount}`,
      );
    }
    if (primary.amount === 0n) throw invalid('the transfer to the recipient moves nothing');
    if (layout.creates.length > 1) throw invalid('a relayed send creates one account at most');
    const [create] = layout.creates;
    const owners = await onChain(this.reader.accountOwners([primary.destination]));
    const info = owners.get(primary.destination) ?? null;
    let to: Address;
    if (create !== undefined) {
      if (create.ata !== primary.destination || create.mint !== this.mint) {
        throw invalid(`instruction ${create.index} creates another account than the recipient's`);
      }
      if (create.payer !== this.feePayer) {
        throw invalid(
          `instruction ${create.index} is funded by ${create.payer}: the relay funds the recipient's account, and the fee repays it`,
        );
      }
      if (this.rentUsdc === undefined) {
        throw invalid(
          'this relay funds no token account (relayRentUsdc is unset): rent is never a gift; send to a wallet that has one',
        );
      }
      // Its owner could close an account that exists before the send lands, and have the
      // relayer fund it again: a create is only of a missing account, and always pays its rent.
      if (info !== null) {
        throw invalid(
          `instruction ${create.index} creates ${primary.destination}, which exists already: a send creates only a missing account (quote again)`,
        );
      }
      to = this.recipient(create.owner);
    } else {
      const owner = info?.token?.owner;
      if (owner === undefined) {
        throw invalid(
          `the recipient's token account ${primary.destination} does not exist: the send must create it (quote first)`,
        );
      }
      to = this.recipient(owner);
    }
    if ((await tokenAccountOf(to, this.mint)) !== primary.destination) {
      throw invalid(
        `${primary.destination} is not ${to}'s associated token account of ${this.mint}`,
      );
    }
    this.missingAccount(info, to, primary.destination);
    // The rent is owed for the create the transaction carries, whatever the chain reads now.
    const creates = create !== undefined;
    const owed = this.scheduleFee(primary.amount) + this.rentFor(creates, to);
    if (feeLeg.amount < owed) {
      throw new AgentpayError(
        ErrorCode.FEE_MISMATCH,
        `the fee leg is ${feeLeg.amount}; sending ${primary.amount} costs ${owed}${creates ? ' with the rent of the recipient account' : ''}: quote first`,
      );
    }
    return {
      payer,
      blockhash,
      to,
      amount: primary.amount,
      fee: feeLeg.amount,
      create: create !== undefined,
    };
  }

  /**
   * The compute budget the relayer pays for, within its caps: the limit at most maxComputeUnits
   * and the price at most maxPriorityFeeMicroLamports (a version 1 message's priority fee in
   * lamports at most that price over its limit). BUDGET_EXCEEDED above either, before anything is
   * verified or simulated; a legacy or version 0 send that sets no limit or price is refused too,
   * since the runtime's default limit is not one the relayer agreed to.
   */
  private checkBudget(
    decoded: DecodedTransaction,
    limitUnits: number | null,
    priceMicroLamports: bigint | null,
  ): void {
    let limit: number | undefined;
    let over: string | undefined;
    if (decoded.version === 1) {
      limit = decoded.v1Config?.computeUnitLimit;
      const fee = decoded.v1Config?.priorityFeeLamports ?? 0n;
      if (
        limit !== undefined &&
        fee * 1_000_000n > BigInt(this.maxPriorityFeeMicroLamports) * BigInt(limit)
      ) {
        over = `a priority fee of ${fee} lamports over ${limit} units is above ${this.maxPriorityFeeMicroLamports} micro-lamports a unit`;
      }
    } else {
      limit = limitUnits ?? undefined;
      if (priceMicroLamports === null) {
        throw invalid('a relayed send sets its compute unit limit, then its price, first');
      }
      if (priceMicroLamports > BigInt(this.maxPriorityFeeMicroLamports)) {
        over = `a compute unit price of ${priceMicroLamports} micro-lamports is above this relay's ${this.maxPriorityFeeMicroLamports}`;
      }
    }
    if (limit === undefined) {
      throw invalid('a relayed send sets its compute unit limit');
    }
    if (limit > this.maxComputeUnits) {
      over = `a compute unit limit of ${limit} is above this relay's ${this.maxComputeUnits}`;
    }
    if (over !== undefined) {
      throw new AgentpayError(
        ErrorCode.BUDGET_EXCEEDED,
        `${over}: the relayer pays it (quote first)`,
      );
    }
  }

  /** The x402 requirement a checked send is verified and settled as: the fee leg as a split. */
  private requirementsOf(terms: SendTerms, paymentId: string): PaymentRequirements {
    return {
      scheme: 'exact',
      network: this.network,
      asset: this.mint,
      amount: (terms.amount + terms.fee).toString(),
      payTo: terms.to,
      maxTimeoutSeconds: SOLANA_EXACT_MAX_TIMEOUT_SECONDS,
      extra: {
        feePayer: this.feePayer,
        memo: paymentId,
        splits: [{ payTo: this.feeTo, amount: terms.fee.toString() }],
        ...(terms.create ? { ataCreationRequired: true } : {}),
      },
    };
  }

  /** Frees a failed attempt's id for a retry, unless reconcile has resolved it since. */
  private release(paymentId: string, attempt: number): void {
    try {
      this.ledger.markFailed(paymentId, { attempt });
    } catch (error) {
      const row = this.ledger.getPayment(paymentId);
      if (row?.status === 'reserved' && row.attempt === attempt) throw error;
    }
  }

  /**
   * A settled id's receipt, before anything is checked: the same send again is answered from the
   * ledger. A reserved id is DUPLICATE_PENDING; another payment under the id, PAYMENT_ID_CONFLICT.
   */
  private replay(paymentId: string, digest: Hex): SolanaRelayReceipt | undefined {
    const row = this.ledger.getPayment(paymentId);
    if (row === undefined || row.status === 'failed') return undefined;
    if (row.intentHash.toLowerCase() !== digest.toLowerCase()) {
      throw new AgentpayError(
        ErrorCode.PAYMENT_ID_CONFLICT,
        `paymentId ${paymentId} is taken by a different payment (${row.intentHash})`,
      );
    }
    if (row.status === 'reserved') {
      throw new DuplicatePendingError(`paymentId ${paymentId} is being settled`, this.retryAfter);
    }
    return this.rowReceipt(row) ?? this.notARelay(paymentId);
  }

  /** The receipt of a send that landed after its id was taken again, claimed by the same send. */
  private orphanReceipt(paymentId: string, digest: Hex): SolanaRelayReceipt | undefined {
    const orphan = this.ledger
      .orphansOf(paymentId)
      .find(
        (o) =>
          o.routeKey === SOLANA_PAY_ROUTE && o.intentHash.toLowerCase() === digest.toLowerCase(),
      );
    const parsed = orphan && SolanaRelayReceiptSchema.safeParse(orphan.receipt);
    if (orphan === undefined || !parsed?.success) return undefined;
    if (orphan.claimedAt === null) this.ledger.claimOrphan(paymentId, orphan.attempt);
    return parsed.data;
  }

  private rowReceipt(row: PaymentRow): SolanaRelayReceipt | undefined {
    const parsed = SolanaRelayReceiptSchema.safeParse(row.receipt);
    return parsed.success ? parsed.data : undefined;
  }

  private notARelay(paymentId: string): never {
    throw new AgentpayError(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `paymentId ${paymentId} is settled by another route; it carries no relay receipt`,
    );
  }
}
