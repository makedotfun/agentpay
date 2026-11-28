import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_PRECOMPILE_VERIFICATION_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_LEN_MISMATCH,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
} from '@solana/kit';
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  type FacilitatorSvmSigner,
  SETTLEMENT_TTL_MS,
  type SettlementCache,
  TransactionOnchainFailureError,
} from '@x402/svm';
import { decodeWire } from '../decode/wire.ts';
import type { ChainReader } from '../gate/types.ts';
import { base58Encode } from '../keys.ts';
import type { X402ExpectedLeg } from './layout.ts';
import {
  EXACT_SVM_REASONS,
  type ExactSvmVerdict,
  type FundedCreate,
  payloadWire,
} from './verify.ts';

/**
 * Settling the payments `verify.ts` verifies: verify again, sign as the fee payer and send through
 * `@x402/svm`'s `FacilitatorSvmSigner` (whose `confirmTransaction` polls `getSignatureStatuses`),
 * then confirm that every leg landed: from the confirmed transaction's own token balances, else
 * from each destination's balance before and after.
 *
 * - A second settle of the same message (keyed by the base64 SHA-256 of its bytes, the key
 *   `@x402/svm`'s settlement cache uses, so a cache shared with the stock scheme dedups across
 *   both) is `duplicate_settlement`, checked before anything awaits.
 * - A broadcast whose confirmation was not seen in time answers `settlement_pending` with its
 *   signature, and the next settle of that message confirms the same signature instead of sending
 *   again. A `sendTransaction` that throws is such a broadcast too (the node may have taken the
 *   bytes before the answer was lost), under the fee payer's own signature, unless the node
 *   answered a refusal that proves the transaction cannot land as signed (`sendRefusedByNode`).
 * - Rent is never a gift: each creation the fee payer funds is remembered per owner and mint for
 *   24 h (`SponsoredRentLedger`), and `verify.ts` refuses to fund that account again inside the
 *   window. A creation is remembered before its transaction is sent and forgotten only when the
 *   transaction definitely did not land.
 */

export const SETTLE_REASONS = {
  duplicateSettlement: 'duplicate_settlement',
  transactionFailed: 'invalid_exact_svm_transaction_failed',
  settlementPending: 'settlement_pending',
  notConfirmed: 'post_settlement_transfer_not_confirmed',
} as const;

/**
 * The JSON-RPC answers to `sendTransaction` that prove the node did not take the transaction and
 * that it cannot land as signed: a failed preflight, a signature or precompile that does not
 * verify, a malformed wire, a version the node refuses. Any other throw (a timeout, a dropped
 * connection, an unhealthy node, an HTTP error) may follow the node taking the bytes.
 */
const REFUSED_BY_NODE: ReadonlySet<number> = new Set([
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_PRECOMPILE_VERIFICATION_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_LEN_MISMATCH,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
]);

/** True when a `sendTransaction` throw is the node's refusal before it took the transaction. */
export function sendRefusedByNode(cause: unknown): boolean {
  return isSolanaError(cause) && REFUSED_BY_NODE.has(Number(cause.context.__code));
}

/** How long a sponsored creation is remembered: 24 h. */
export const SPONSORED_RENT_WINDOW_MS: number = 24 * 60 * 60 * 1000;

/** The sponsored account creations of the last window, per owner and mint. */
export interface SponsoredRentLedger {
  /** True when the fee payer funded `owner`'s account of `mint` within the window. */
  remembered(owner: string, mint: string): boolean;
  /** Remember a funded creation now; false (and nothing changes) when one stands in the window. */
  reserve(owner: string, mint: string): boolean;
  /** Forget a creation whose transaction did not land. */
  release(owner: string, mint: string): void;
}

export interface SponsoredRentLedgerOptions {
  windowMs?: number;
  now?: () => number;
}

/** An in-memory `SponsoredRentLedger`; entries older than the window are dropped as it is used. */
export function createSponsoredRentLedger(
  options: SponsoredRentLedgerOptions = {},
): SponsoredRentLedger {
  const windowMs = options.windowMs ?? SPONSORED_RENT_WINDOW_MS;
  const now = options.now ?? Date.now;
  const fundedAt = new Map<string, number>();
  const keyOf = (owner: string, mint: string) => `${owner}:${mint}`;
  const sweep = (at: number) => {
    for (const [key, when] of fundedAt) if (at - when >= windowMs) fundedAt.delete(key);
  };
  return {
    remembered(owner, mint) {
      sweep(now());
      return fundedAt.has(keyOf(owner, mint));
    },
    reserve(owner, mint) {
      const at = now();
      sweep(at);
      const key = keyOf(owner, mint);
      if (fundedAt.has(key)) return false;
      fundedAt.set(key, at);
      return true;
    },
    release(owner, mint) {
      fundedAt.delete(keyOf(owner, mint));
    },
  };
}

/** How long to look for the confirmed transaction before falling back to balances. */
export interface LandingOptions {
  /** `getConfirmedTransaction` attempts; default 5. */
  attempts?: number;
  /** Between attempts; default 400 ms. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ExactSvmSettlerDeps {
  signer: FacilitatorSvmSigner;
  /** The reader for a network. */
  reader: (network: string) => ChainReader;
  /** The full verification (`verifyExactSvmPayment` with the facilitator's config). */
  verify: (payload: PaymentPayload, requirements: PaymentRequirements) => Promise<ExactSvmVerdict>;
  cache: SettlementCache;
  ledger: SponsoredRentLedger;
  landing?: LandingOptions;
  now?: () => number;
}

export interface ExactSvmSettler {
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
}

/** A broadcast whose confirmation was not seen yet. */
interface Broadcast {
  signature: string;
  payer: string;
  legs: readonly X402ExpectedLeg[];
  /** Each leg's destination balance before sending; null when it could not be read. */
  before: readonly (bigint | null)[];
  rent: readonly FundedCreate[];
  at: number;
}

type Landed = { ok: true } | { ok: false; why: string };

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The confirmed transaction `FacilitatorSvmSigner.getConfirmedTransaction` answers. */
type ConfirmedTransaction = NonNullable<
  Awaited<ReturnType<NonNullable<FacilitatorSvmSigner['getConfirmedTransaction']>>>
>;
type TokenBalanceRows = NonNullable<ConfirmedTransaction['meta']>['preTokenBalances'];

/** Each leg's destination moved exactly its amount in the confirmed transaction's own balances. */
function legsOfConfirmed(tx: ConfirmedTransaction, legs: readonly X402ExpectedLeg[]): Landed {
  const meta = tx.meta;
  if (!meta) return { ok: false, why: 'the confirmed transaction carries no balances' };
  if (meta.err) return { ok: false, why: 'the transaction failed on chain' };
  const keys = tx.transaction.message.accountKeys.map((k) =>
    typeof k === 'string' ? k : k.pubkey,
  );
  for (const leg of legs) {
    const index = keys.indexOf(leg.destination);
    if (index < 0) {
      return { ok: false, why: `the ${leg.role} leg's account is not in the transaction` };
    }
    const amount = (rows: TokenBalanceRows): bigint => {
      const row = rows?.find((r) => r.accountIndex === index && r.mint === leg.mint);
      return row ? BigInt(row.uiTokenAmount.amount) : 0n;
    };
    const delta = amount(meta.postTokenBalances) - amount(meta.preTokenBalances);
    if (delta !== leg.amount) {
      return {
        ok: false,
        why: `the ${leg.role} leg to ${leg.payTo} moved ${delta}, not ${leg.amount}`,
      };
    }
  }
  return { ok: true };
}

/** The settlement cache key of a wire: base64 SHA-256 of its message bytes, or null. */
function messageHashOf(wire: string | null): string | null {
  if (wire === null) return null;
  try {
    return Buffer.from(decodeWire(wire, 'base64').messageSha256, 'hex').toString('base64');
  } catch {
    return null;
  }
}

export function createExactSvmSettler(deps: ExactSvmSettlerDeps): ExactSvmSettler {
  const now = deps.now ?? Date.now;
  const pending = new Map<string, Broadcast>();
  const attempts = deps.landing?.attempts ?? 5;
  const delayMs = deps.landing?.delayMs ?? 400;
  const sleep = deps.landing?.sleep ?? sleepFor;

  function takePending(key: string): Broadcast | undefined {
    const at = now();
    for (const [k, b] of pending) if (at - b.at >= SETTLEMENT_TTL_MS) pending.delete(k);
    const found = pending.get(key);
    pending.delete(key);
    return found;
  }

  function releaseRent(rent: readonly FundedCreate[]): void {
    for (const create of rent) deps.ledger.release(create.owner, create.mint);
  }

  async function confirmed(
    signature: string,
    network: string,
    legs: readonly X402ExpectedLeg[],
  ): Promise<Landed | null> {
    const fetch = deps.signer.getConfirmedTransaction?.bind(deps.signer);
    if (!fetch) return null;
    for (let i = 0; i < attempts; i++) {
      let tx: ConfirmedTransaction | null = null;
      try {
        tx = await fetch(signature, network);
      } catch {
        tx = null;
      }
      if (tx) return legsOfConfirmed(tx, legs);
      if (i < attempts - 1) await sleep(delayMs);
    }
    return null;
  }

  /**
   * Every leg landed: from the confirmed transaction's balances when it is found, else from each
   * destination's balance before and after (the primary at least its amount, a split exactly).
   */
  async function landed(network: string, b: Broadcast): Promise<Landed> {
    const fromTransaction = await confirmed(b.signature, network, b.legs);
    if (fromTransaction) return fromTransaction;
    if (b.before.some((v) => v === null)) {
      return {
        ok: false,
        why: 'the confirmed transaction was not found and no balance was read before',
      };
    }
    let after: (bigint | null)[];
    try {
      const reader = deps.reader(network);
      after = await Promise.all(b.legs.map((leg) => reader.tokenBalance(leg.destination)));
    } catch (cause) {
      return { ok: false, why: `the balances could not be read: ${messageOf(cause)}` };
    }
    for (const [i, leg] of b.legs.entries()) {
      const delta = (after[i] ?? 0n) - (b.before[i] ?? 0n);
      const ok = leg.role === 'primary' ? delta >= leg.amount : delta === leg.amount;
      if (!ok) {
        return {
          ok: false,
          why: `the ${leg.role} leg to ${leg.payTo} moved ${delta}, not ${leg.amount}`,
        };
      }
    }
    return { ok: true };
  }

  async function finish(key: string, network: Network, b: Broadcast): Promise<SettleResponse> {
    const failure = (errorReason: string, errorMessage: string): SettleResponse => ({
      success: false,
      errorReason,
      errorMessage,
      transaction: b.signature,
      network,
      payer: b.payer,
    });
    try {
      await deps.signer.confirmTransaction(b.signature, network);
    } catch (cause) {
      if (cause instanceof TransactionOnchainFailureError) {
        deps.cache.delete(key);
        releaseRent(b.rent);
        return failure(SETTLE_REASONS.transactionFailed, cause.message);
      }
      pending.set(key, { ...b, at: now() });
      return failure(SETTLE_REASONS.settlementPending, messageOf(cause));
    }
    const result = await landed(network, b);
    if (!result.ok) return failure(SETTLE_REASONS.notConfirmed, result.why);
    return { success: true, transaction: b.signature, network, payer: b.payer };
  }

  return {
    async settle(payload, requirements) {
      const network = requirements.network;
      const failure = (errorReason: string, errorMessage: string, payer = ''): SettleResponse => ({
        success: false,
        errorReason,
        errorMessage,
        transaction: '',
        network,
        payer,
      });
      const wire = payloadWire(payload);
      const key = messageHashOf(wire);
      // Before any await, so two settles of one message cannot both pass.
      const duplicate = key !== null && deps.cache.isDuplicate(key);
      if (key !== null) {
        const broadcast = takePending(key);
        if (broadcast) return finish(key, network, broadcast);
      }
      if (duplicate) {
        return failure(
          SETTLE_REASONS.duplicateSettlement,
          'this message is being settled or was settled already',
        );
      }

      const verdict = await deps.verify(payload, requirements);
      if (!verdict.ok) {
        if (key !== null) deps.cache.delete(key);
        return failure(verdict.reason, verdict.why, verdict.payer);
      }
      const settleKey = verdict.messageHash;

      const rent: FundedCreate[] = [];
      for (const create of verdict.fundedCreates) {
        if (!deps.ledger.reserve(create.owner, create.mint)) {
          releaseRent(rent);
          deps.cache.delete(settleKey);
          return failure(
            EXACT_SVM_REASONS.ataCreationNotAuthorized,
            `the fee payer already funded ${create.owner}'s account of ${create.mint} within the rent window`,
            verdict.payer,
          );
        }
        rent.push(create);
      }

      const reader = deps.reader(network);
      let signed: string;
      let sentAs: string | null;
      let before: (bigint | null)[];
      // Nothing has left this process until sendTransaction is called: a failure here releases.
      try {
        let balances: (bigint | null)[];
        [signed, balances] = await Promise.all([
          deps.signer.signTransaction(verdict.wire, verdict.feePayer, network),
          Promise.all(
            verdict.legs.map((leg) =>
              reader.tokenBalance(leg.destination).then(
                (amount) => amount ?? 0n,
                () => null,
              ),
            ),
          ),
        ]);
        const decoded = decodeWire(signed, 'base64');
        if (decoded.messageSha256 !== verdict.decoded.messageSha256) {
          throw new Error('the signer changed the message');
        }
        const slot = decoded.signers[0]?.signature;
        sentAs = slot === null || slot === undefined ? null : base58Encode(slot);
        before = balances;
      } catch (cause) {
        deps.cache.delete(settleKey);
        releaseRent(rent);
        return failure(SETTLE_REASONS.transactionFailed, messageOf(cause), verdict.payer);
      }
      let signature: string;
      try {
        signature = await deps.signer.sendTransaction(signed, network);
      } catch (cause) {
        // Released only on the node's refusal: otherwise the bytes may be with it, and the
        // transaction is confirmed (or left pending) under the fee payer's own signature.
        if (sentAs === null || sendRefusedByNode(cause)) {
          deps.cache.delete(settleKey);
          releaseRent(rent);
          return failure(SETTLE_REASONS.transactionFailed, messageOf(cause), verdict.payer);
        }
        signature = sentAs;
      }
      return finish(settleKey, network, {
        signature,
        payer: verdict.payer,
        legs: verdict.legs,
        before,
        rent,
        at: now(),
      });
    },
  };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
