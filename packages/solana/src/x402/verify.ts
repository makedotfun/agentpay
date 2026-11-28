import { type Address, isAddress } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { resolveLookups } from '../decode/lookups.ts';
import type {
  AtaCreateIdempotentView,
  DecodedTransaction,
  InstructionView,
} from '../decode/types.ts';
import { DecodeError, decodeWire, WireTooLargeError } from '../decode/wire.ts';
import { associatedTokenAccount, LAMPORTS_PER_SIGNATURE, tokenAccountRent } from '../gate/rules.ts';
import type { ChainReader } from '../gate/types.ts';
import { verify as verifySignature } from '../keys.ts';
import { readX402Layout, type X402ExpectedLeg, x402ExpectedLegs } from './layout.ts';

/**
 * The x402 SVM `exact` verifier for the payments `@x402/svm` 2.32.0 refuses: those with a
 * `CreateIdempotent` (the x402 SVM spec's section 5.4) or with `extra.splits` (the
 * spec's section 5.5), read in the spec's section 5.7 layout. `ExtendedExactSvmScheme`
 * (`x402-facilitator.ts`) sends every other payment to the stock scheme unchanged;
 * `extendedPathFor` is that choice.
 *
 * Everything is read from the wire as it came (agentpay's decoder over kit 8.5.0) and from the
 * requirements; the chain is read only through the injected `ChainReader` (lookup tables, the
 * created accounts' existence, the rent of those it funds, one simulation). A reader that fails
 * fails the payment closed.
 *
 * Reasons are the spec's and `@x402/svm`'s spellings (`invalid_exact_svm_*`, `split_*`,
 * `unsupported_transaction_version`); `invalid_exact_svm_payment_terms` is this verifier's one
 * addition, for requirements whose amounts or addresses do not parse.
 */

/** Every reason this verifier answers. */
export const EXACT_SVM_REASONS = {
  unsupportedScheme: 'invalid_exact_svm_unsupported_scheme',
  networkMismatch: 'invalid_exact_svm_network_mismatch',
  missingFeePayer: 'invalid_exact_svm_payload_missing_fee_payer',
  feePayerNotManaged: 'invalid_exact_svm_fee_payer_not_managed_by_facilitator',
  paymentTerms: 'invalid_exact_svm_payment_terms',
  splitCountExceeded: 'split_count_exceeded',
  splitRemainderNotPositive: 'split_remainder_not_positive',
  couldNotBeDecoded: 'invalid_exact_svm_payload_transaction_could_not_be_decoded',
  unsupportedVersion: 'unsupported_transaction_version',
  sizeExceeded: 'invalid_exact_svm_payload_transaction_size_exceeded',
  excessiveSigners: 'invalid_exact_svm_payload_excessive_signers',
  feePayerMismatch: 'invalid_exact_svm_fee_payer_mismatch',
  signatureInvalid: 'invalid_exact_svm_payload_signature_invalid',
  altResolutionFailed: 'invalid_exact_svm_smart_wallet_alt_resolution_failed',
  invalidLighthouse: 'invalid_exact_svm_payload_invalid_lighthouse_instruction',
  unknownInstruction: 'invalid_exact_svm_payload_unknown_instruction',
  instructionsOrder: 'invalid_exact_svm_payload_transaction_instructions_order',
  noTransfer: 'invalid_exact_svm_payload_no_transfer_instruction',
  computeLimit: 'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction',
  computeLimitTooHigh:
    'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high',
  computePrice: 'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction',
  computePriceTooHigh:
    'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high',
  v1ComputeBudgetInstruction: 'invalid_exact_svm_payload_transaction_v1_compute_budget_instruction',
  v1HeapSize: 'invalid_exact_svm_payload_transaction_v1_heap_size',
  loadedAccountsDataSizeLimitMissing:
    'invalid_exact_svm_payload_transaction_loaded_accounts_data_size_limit_missing',
  feePayerTransferringFunds: 'invalid_exact_svm_payload_transaction_fee_payer_transferring_funds',
  ataCreationNotAuthorized: 'split_ata_creation_not_authorized',
  mintMismatch: 'invalid_exact_svm_payload_mint_mismatch',
  recipientMismatch: 'invalid_exact_svm_payload_recipient_mismatch',
  amountMismatch: 'invalid_exact_svm_payload_amount_mismatch',
  splitLegUnmatched: 'split_leg_unmatched',
  splitUnexpectedTransfer: 'split_unexpected_transfer',
  memoCount: 'invalid_exact_svm_payload_memo_count',
  memoMismatch: 'invalid_exact_svm_payload_memo_mismatch',
  simulationFailed: 'invalid_exact_svm_transaction_simulation_failed',
} as const;

export type ExactSvmReason = (typeof EXACT_SVM_REASONS)[keyof typeof EXACT_SVM_REASONS];

const R = EXACT_SVM_REASONS;

/**
 * The x402 SVM spec's reference caps (the spec's section 2.2.1), the defaults of `@x402/svm`
 * 2.32.0.
 */
export const DEFAULT_MAX_COMPUTE_UNITS = 400_000;
export const DEFAULT_MAX_PRICE_MICROLAMPORTS = 5_000_000;
/** At most eight splits (the x402 SVM spec's section 5.1). */
export const MAX_SPLITS_LIMIT = 8;
/** The memo program `@x402/svm` classifies as the memo; any other memo program is unknown. */
export const EXACT_MEMO_PROGRAM_ADDRESS: Address =
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' as Address;
/** Serialized size limits (the x402 SVM spec's section 1.5). */
const V0_MAX_TRANSACTION_SIZE = 1232;
const V1_MAX_TRANSACTION_SIZE = 4096;
/** The fee payer's signature and the payer's (the x402 SVM spec's section 2.1.4). */
const MAX_REQUIRED_SIGNATURES = 2;
const U64_MAX = 2n ** 64n - 1n;
const DECIMAL = /^(0|[1-9]\d*)$/;

/** The facilitator's side of a verification: what it manages and advertises. */
export interface ExactSvmVerifyConfig {
  /** The fee payers this facilitator signs for. */
  feePayers: readonly string[];
  /** The `maxSplits` it advertises, 0 to 8. */
  maxSplits: number;
  /** Whether it advertises `ataCreationSponsored`. */
  ataCreationSponsored: boolean;
  /** Message versions it accepts; a legacy message is accepted exactly when 0 is. */
  transactionVersions: readonly (0 | 1)[];
  maxComputeUnits: number;
  /** Micro-lamports per compute unit. */
  maxPriceMicroLamports: number;
  /**
   * True when a creation of `owner`'s account of `mint` was sponsored within the rent window
   * (`settle.ts`'s ledger): a missing account is not created at the fee payer's cost again.
   */
  rentRemembered?: (owner: Address, mint: Address) => boolean;
}

/** One `CreateIdempotent` the fee payer funds: its account did not exist when verified. */
export interface FundedCreate {
  owner: Address;
  mint: Address;
  ata: Address;
}

/** A payment that verified, with what settle needs to send it and confirm it landed. */
export interface ExactSvmVerified {
  ok: true;
  /** The token authority: the payer who signed. */
  payer: Address;
  feePayer: Address;
  wire: string;
  decoded: DecodedTransaction;
  /** Base64 SHA-256 of the message bytes, `@x402/svm`'s settlement cache key. */
  messageHash: string;
  /** The legs in layout order: the primary first, then each split. */
  legs: readonly X402ExpectedLeg[];
  /** Every create in the transaction (each of a missing account): the fee payer funds their rent. */
  fundedCreates: readonly FundedCreate[];
}

export interface ExactSvmRefused {
  ok: false;
  reason: ExactSvmReason;
  why: string;
  /** The payer when it was read before the refusal, else empty. */
  payer: string;
}

export type ExactSvmVerdict = ExactSvmVerified | ExactSvmRefused;

/** A recipient whose account the requirements mark `ataCreationRequired`. */
interface Recipient {
  owner: Address;
  marked: boolean;
}

/** The requirements' payment terms, parsed. */
interface Terms {
  feePayer: Address;
  asset: Address;
  memo: string | null;
  recipients: readonly Recipient[];
  legs: readonly X402ExpectedLeg[];
}

function refused(reason: ExactSvmReason, why: string, payer = ''): ExactSvmRefused {
  return { ok: false, reason, why, payer };
}

/** The payload's wire, when it carries one as a string. */
export function payloadWire(payload: PaymentPayload): string | null {
  const transaction = payload.payload?.transaction;
  return typeof transaction === 'string' ? transaction : null;
}

/** The requirements' `extra.splits`, as they came; empty when absent or not an array. */
function rawSplits(requirements: PaymentRequirements): readonly unknown[] {
  const splits = requirements.extra?.splits;
  return Array.isArray(splits) ? splits : [];
}

/**
 * Whether a payment is this verifier's: the requirements carry splits, or the wire invokes the
 * Associated Token program (a `CreateIdempotent` or anything else of it). Every other payment, and
 * one whose wire does not decode, is the stock scheme's, which answers it as it always has; a wire
 * past Solana's size limit is this verifier's, which answers the scheme's size reason unread.
 * Program ids are static accounts, so the test holds before any lookup table is read.
 */
export function extendedPathFor(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): boolean {
  if (rawSplits(requirements).length > 0) return true;
  const wire = payloadWire(payload);
  if (wire === null) return false;
  let decoded: DecodedTransaction;
  try {
    decoded = decodeWire(wire, 'base64');
  } catch (cause) {
    // Past the size limit, nothing of it is read: this verifier answers it the size reason at once.
    return cause instanceof WireTooLargeError;
  }
  return decoded.accounts.some(
    (account) => account.lookup === null && account.address === ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  );
}

/** A canonical decimal of base units within the SPL Token u64 range. */
function u64(text: unknown): bigint | null {
  if (typeof text !== 'string' || !DECIMAL.test(text)) return null;
  const value = BigInt(text);
  return value <= U64_MAX ? value : null;
}

function address(value: unknown): Address | null {
  return typeof value === 'string' && isAddress(value) ? value : null;
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

/** Parse the requirements' terms (the x402 SVM spec's sections 5.1, 5.2 and 5.5). */
async function readTerms(
  requirements: PaymentRequirements,
  config: ExactSvmVerifyConfig,
): Promise<Terms | ExactSvmRefused> {
  const feePayerText = requirements.extra?.feePayer;
  if (typeof feePayerText !== 'string' || feePayerText.length === 0) {
    return refused(R.missingFeePayer, 'the requirements name no extra.feePayer');
  }
  if (!config.feePayers.includes(feePayerText)) {
    return refused(R.feePayerNotManaged, `${feePayerText} is not a fee payer of this facilitator`);
  }
  const feePayer = address(feePayerText);
  if (feePayer === null) {
    return refused(R.paymentTerms, 'extra.feePayer is not an address');
  }
  const splits = rawSplits(requirements);
  if (splits.length > config.maxSplits) {
    return refused(
      R.splitCountExceeded,
      `the requirements carry ${splits.length} splits; this facilitator accepts at most ${config.maxSplits}`,
    );
  }
  const asset = address(requirements.asset);
  const payTo = address(requirements.payTo);
  const amount = u64(requirements.amount);
  if (asset === null || payTo === null || amount === null) {
    return refused(
      R.paymentTerms,
      'the asset and payTo must be addresses and the amount a decimal of base units',
    );
  }
  const recipients: Recipient[] = [
    { owner: payTo, marked: requirements.extra?.ataCreationRequired === true },
  ];
  const splitTerms: { payTo: string; amount: string }[] = [];
  let carved = 0n;
  for (const [i, split] of splits.entries()) {
    const splitPayTo = address(field(split, 'payTo'));
    const splitAmount = u64(field(split, 'amount'));
    if (splitPayTo === null || splitAmount === null || splitAmount === 0n) {
      return refused(
        R.paymentTerms,
        `split ${i} must name an address and a positive decimal amount of base units`,
      );
    }
    if (recipients.some((r) => r.owner === splitPayTo)) {
      return refused(R.paymentTerms, `split ${i} repeats the recipient ${splitPayTo}`);
    }
    recipients.push({ owner: splitPayTo, marked: field(split, 'ataCreationRequired') === true });
    splitTerms.push({ payTo: splitPayTo, amount: splitAmount.toString() });
    carved += splitAmount;
  }
  if (carved >= amount) {
    return refused(
      R.splitRemainderNotPositive,
      `the splits carve ${carved} of ${amount}, leaving payTo nothing`,
    );
  }
  const legs = await x402ExpectedLegs({
    network: requirements.network,
    asset,
    amount: amount.toString(),
    payTo,
    extra: { splits: splitTerms },
  });
  if (legs === null) {
    return refused(R.paymentTerms, 'the requirements do not plan into payment legs');
  }
  const memo = requirements.extra?.memo;
  return {
    feePayer,
    asset,
    memo: typeof memo === 'string' && memo.length > 0 ? memo : null,
    recipients,
    legs,
  };
}

function versionAccepted(decoded: DecodedTransaction, accepted: readonly (0 | 1)[]): boolean {
  return accepted.includes(decoded.version === 'legacy' ? 0 : decoded.version);
}

const LAYOUT_REASONS = {
  unknown_instruction: R.unknownInstruction,
  instructions_order: R.instructionsOrder,
  no_transfer_instruction: R.noTransfer,
} as const;

/** The compute budget caps on a legacy or version 0 message's instructions, or a version 1 config. */
function checkBudget(
  decoded: DecodedTransaction,
  limitUnits: number | null,
  priceMicroLamports: bigint | null,
  config: ExactSvmVerifyConfig,
): ExactSvmRefused | null {
  if (decoded.version === 1) {
    const v1 = decoded.v1Config ?? {};
    if (v1.heapSize !== undefined) {
      return refused(R.v1HeapSize, 'a version 1 payment requests no heap size');
    }
    if (v1.computeUnitLimit === undefined) {
      return refused(R.computeLimit, 'the version 1 config sets no compute unit limit');
    }
    if (v1.computeUnitLimit > config.maxComputeUnits) {
      return refused(
        R.computeLimitTooHigh,
        `${v1.computeUnitLimit} compute units is above the cap of ${config.maxComputeUnits}`,
      );
    }
    if (v1.loadedAccountsDataSizeLimit === undefined) {
      return refused(
        R.loadedAccountsDataSizeLimitMissing,
        'the version 1 config sets no loaded accounts data size limit',
      );
    }
    const fee = v1.priorityFeeLamports ?? 0n;
    if (fee * 1_000_000n > BigInt(config.maxPriceMicroLamports) * BigInt(v1.computeUnitLimit)) {
      return refused(
        R.computePriceTooHigh,
        `a priority fee of ${fee} lamports is above ${config.maxPriceMicroLamports} micro-lamports a unit`,
      );
    }
    return null;
  }
  if (limitUnits === null || priceMicroLamports === null) {
    return refused(
      R.instructionsOrder,
      'a legacy or version 0 payment sets its compute unit limit, then its price, first',
    );
  }
  if (limitUnits > config.maxComputeUnits) {
    return refused(
      R.computeLimitTooHigh,
      `${limitUnits} compute units is above the cap of ${config.maxComputeUnits}`,
    );
  }
  if (priceMicroLamports > BigInt(config.maxPriceMicroLamports)) {
    return refused(
      R.computePriceTooHigh,
      `${priceMicroLamports} micro-lamports a unit is above the cap of ${config.maxPriceMicroLamports}`,
    );
  }
  return null;
}

/**
 * The lamports the fee payer may lose to the transaction: its fees and `rentLamports`, the rent of
 * the accounts it funds as the chain reads it.
 */
function feePayerAllowance(
  decoded: DecodedTransaction,
  limitUnits: number | null,
  priceMicroLamports: bigint | null,
  rentLamports: bigint,
): bigint {
  const signatures = BigInt(decoded.signers.length) * LAMPORTS_PER_SIGNATURE;
  let priority = 0n;
  if (decoded.version === 1) {
    priority = decoded.v1Config?.priorityFeeLamports ?? 0n;
  } else if (limitUnits !== null && priceMicroLamports !== null) {
    priority = (BigInt(limitUnits) * priceMicroLamports + 999_999n) / 1_000_000n;
  }
  return signatures + priority + rentLamports;
}

/**
 * Fee payer isolation (the x402 SVM spec's section 2.1.1): the fee payer is no program and stands
 * in no instruction, except a `CreateIdempotent` as its funding payer (account 0) or as the owner
 * (account 2) of a declared recipient's account it creates.
 */
function checkIsolation(
  instructions: readonly InstructionView[],
  feePayer: Address,
  recipients: readonly Recipient[],
): ExactSvmRefused | null {
  const isRecipient = recipients.some((r) => r.owner === feePayer);
  for (const ix of instructions) {
    if (ix.programAddress === feePayer) {
      return refused(R.feePayerTransferringFunds, `instruction ${ix.index} invokes the fee payer`);
    }
    for (const [position, account] of ix.accounts.entries()) {
      if (account !== feePayer) continue;
      const allowed =
        ix.kind === 'ata-create-idempotent' && (position === 0 || (position === 2 && isRecipient));
      if (!allowed) {
        return refused(
          R.feePayerTransferringFunds,
          `the fee payer stands as account ${position} of instruction ${ix.index} (${ix.kind})`,
        );
      }
    }
  }
  return null;
}

/** Recipient account creation (the x402 SVM spec's sections 5.4 and 5.5). */
async function checkCreates(
  creates: readonly AtaCreateIdempotentView[],
  terms: Terms,
  config: ExactSvmVerifyConfig,
): Promise<ExactSvmRefused | null> {
  const seen = new Set<Address>();
  for (const create of creates) {
    const at = `instruction ${create.index}`;
    const [, , , , systemProgram, tokenProgram] = create.accounts;
    if (
      create.accounts.length !== 6 ||
      systemProgram !== SYSTEM_PROGRAM_ADDRESS ||
      tokenProgram !== TOKEN_PROGRAM_ADDRESS
    ) {
      return refused(
        R.ataCreationNotAuthorized,
        `${at} is not a CreateIdempotent of a Token program account`,
      );
    }
    if (create.payer !== terms.feePayer) {
      return refused(
        R.ataCreationNotAuthorized,
        `${at} is funded by ${create.payer}, not the fee payer: only fee-payer-funded creation is accepted`,
      );
    }
    if (!config.ataCreationSponsored) {
      return refused(
        R.ataCreationNotAuthorized,
        `${at} asks the fee payer for rent and this facilitator does not sponsor account creation`,
      );
    }
    const recipient = terms.recipients.find((r) => r.owner === create.owner);
    if (!recipient?.marked) {
      return refused(
        R.ataCreationNotAuthorized,
        recipient
          ? `${at} creates an account for ${create.owner}, which the requirements do not mark ataCreationRequired`
          : `${at} creates an account for ${create.owner}, who is not a recipient`,
      );
    }
    if (create.mint !== terms.asset) {
      return refused(R.ataCreationNotAuthorized, `${at} creates an account of another mint`);
    }
    if (create.ata !== (await associatedTokenAccount(create.owner, terms.asset))) {
      return refused(
        R.ataCreationNotAuthorized,
        `${at} creates ${create.ata}, not ${create.owner}'s associated token account`,
      );
    }
    if (seen.has(create.owner)) {
      return refused(R.ataCreationNotAuthorized, `${at} creates ${create.owner}'s account again`);
    }
    seen.add(create.owner);
  }
  return null;
}

/**
 * Each transfer against its leg, in layout order (the x402 SVM spec's sections 1.2, 5.3 and 5.7).
 */
function checkLegs(
  transfers: readonly Extract<InstructionView, { kind: 'token-transfer-checked' }>[],
  terms: Terms,
  payer: Address,
): ExactSvmRefused | null {
  const withSplits = terms.legs.length > 1;
  for (const [i, transfer] of transfers.entries()) {
    const at = `instruction ${transfer.index}`;
    if (transfer.authority !== payer) {
      return refused(
        R.signatureInvalid,
        `${at} moves tokens of ${transfer.authority}, not of the payer who signed`,
        payer,
      );
    }
    if (transfer.mint !== terms.asset) {
      return refused(R.mintMismatch, `${at} moves ${transfer.mint}, not ${terms.asset}`, payer);
    }
    const leg = terms.legs[i];
    if (leg === undefined) {
      return refused(
        R.splitUnexpectedTransfer,
        `${at} is a transfer beyond the ${terms.legs.length} declared legs`,
        payer,
      );
    }
    if (transfer.destination !== leg.destination) {
      if (!withSplits) {
        return refused(
          R.recipientMismatch,
          `${at} pays ${transfer.destination}, not payTo's account ${leg.destination}`,
          payer,
        );
      }
      const other = terms.legs.some((l) => l.destination === transfer.destination);
      return refused(
        other ? R.splitLegUnmatched : R.splitUnexpectedTransfer,
        other
          ? `${at} pays another leg's account out of the extra.splits order`
          : `${at} pays ${transfer.destination}, an account of no declared recipient`,
        payer,
      );
    }
    if (transfer.amount !== leg.amount) {
      return refused(
        leg.role === 'primary' ? R.amountMismatch : R.splitLegUnmatched,
        `${at} pays ${transfer.amount} where the ${leg.role} leg is ${leg.amount}`,
        payer,
      );
    }
  }
  if (transfers.length < terms.legs.length) {
    return refused(
      R.splitLegUnmatched,
      `${terms.legs.length - transfers.length} declared legs have no transfer`,
      payer,
    );
  }
  return null;
}

/**
 * Verify an `exact` payment with a recipient account creation or splits, in the x402
 * SVM spec's section 5.7 order: the terms; the wire, its version and size; at most two signers, the
 * fee payer in slot 0 and the payer's signature valid; the layout; the compute budget caps; fee
 * payer isolation; each `CreateIdempotent`; each leg; the memo; then the chain: each created
 * account missing, the rent window, and a clean simulation in which the fee payer loses no more
 * than its fees and the rent it funds.
 */
export async function verifyExactSvmPayment(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  reader: ChainReader,
  config: ExactSvmVerifyConfig,
): Promise<ExactSvmVerdict> {
  if (payload.accepted?.scheme !== 'exact' || requirements.scheme !== 'exact') {
    return refused(R.unsupportedScheme, 'the scheme is not exact');
  }
  if (payload.accepted.network !== requirements.network) {
    return refused(R.networkMismatch, 'the payload was accepted for another network');
  }
  const terms = await readTerms(requirements, config);
  if ('ok' in terms) return terms;

  const wire = payloadWire(payload);
  if (wire === null) return refused(R.couldNotBeDecoded, 'the payload carries no transaction');
  let decoded: DecodedTransaction;
  try {
    decoded = decodeWire(wire, 'base64');
  } catch (cause) {
    // The decoder refuses a wire past Solana's size limit before it reads any of it: that is the
    // scheme's size reason, as it was when the size was checked after the decode.
    if (cause instanceof WireTooLargeError) return refused(R.sizeExceeded, oversizeWhy(cause));
    return refused(R.couldNotBeDecoded, messageOf(cause));
  }
  if (!versionAccepted(decoded, config.transactionVersions)) {
    return refused(R.unsupportedVersion, `version ${decoded.version} is not accepted`);
  }
  const size = Buffer.from(wire, 'base64').length;
  const maxSize = decoded.version === 1 ? V1_MAX_TRANSACTION_SIZE : V0_MAX_TRANSACTION_SIZE;
  if (size > maxSize) {
    return refused(R.sizeExceeded, `${size} bytes is above the ${maxSize}-byte limit`);
  }

  if (decoded.signers.length > MAX_REQUIRED_SIGNATURES) {
    return refused(
      R.excessiveSigners,
      `${decoded.signers.length} signers are required; a payment takes the fee payer and the payer`,
    );
  }
  if (decoded.feePayer !== terms.feePayer) {
    return refused(R.feePayerMismatch, `the fee payer is ${decoded.feePayer}, not extra.feePayer`);
  }
  const payerSlot = decoded.signers[1];
  if (payerSlot === undefined) {
    return refused(R.signatureInvalid, 'no payer signs beside the fee payer');
  }
  const payer = payerSlot.address;
  for (const slot of decoded.signers.slice(1)) {
    const valid =
      slot.signature !== null &&
      (await verifySignature(slot.address, slot.signature, decoded.messageBytes));
    if (!valid) {
      return refused(R.signatureInvalid, `${slot.address}'s signature is missing or invalid`);
    }
  }

  try {
    decoded = await resolveLookups(decoded, reader);
  } catch (cause) {
    return refused(
      R.altResolutionFailed,
      `the lookup tables could not be read: ${messageOf(cause)}`,
    );
  }
  if (decoded.unresolved) {
    return refused(R.altResolutionFailed, 'a lookup table or entry the message loads is missing');
  }

  const instructions = decoded.instructions;
  for (const ix of instructions) {
    if (ix.kind === 'lighthouse-other') {
      return refused(R.invalidLighthouse, `instruction ${ix.index} is not a Lighthouse assertion`);
    }
    if (
      decoded.version === 1 &&
      (ix.kind === 'compute-unit-limit' ||
        ix.kind === 'compute-unit-price' ||
        ix.kind === 'compute-budget-other')
    ) {
      return refused(
        R.v1ComputeBudgetInstruction,
        `instruction ${ix.index}: a version 1 payment carries its budget in its config`,
      );
    }
    if (ix.kind === 'memo' && ix.programAddress !== EXACT_MEMO_PROGRAM_ADDRESS) {
      return refused(R.unknownInstruction, `instruction ${ix.index} is a memo on another program`);
    }
  }
  const read = readX402Layout(instructions);
  if (!read.ok) {
    if (read.reason === 'duplicate_instruction') {
      const ix = instructions.find((i) => i.index === read.index);
      return refused(ix?.kind === 'memo' ? R.memoCount : R.instructionsOrder, read.why, payer);
    }
    return refused(LAYOUT_REASONS[read.reason], read.why, payer);
  }
  const { layout } = read;
  const limitUnits = layout.limit?.units ?? null;
  const priceMicroLamports = layout.price?.microLamports ?? null;
  const budget = checkBudget(decoded, limitUnits, priceMicroLamports, config);
  if (budget) return { ...budget, payer };

  const isolation = checkIsolation(instructions, terms.feePayer, terms.recipients);
  if (isolation) return { ...isolation, payer };
  const creates = await checkCreates(layout.creates, terms, config);
  if (creates) return { ...creates, payer };
  const legs = checkLegs([layout.primary, ...layout.splits], terms, payer);
  if (legs) return legs;

  if (terms.memo !== null) {
    if (layout.memo === null) {
      return refused(R.memoCount, 'extra.memo is set and the payment carries no memo', payer);
    }
    if (layout.memo.text !== terms.memo) {
      return refused(R.memoMismatch, 'the memo is not extra.memo', payer);
    }
  }

  const createdAtas = layout.creates.map((c) => c.ata);
  let fundedCreates: FundedCreate[] = [];
  if (createdAtas.length > 0) {
    let owners: Map<Address, unknown>;
    try {
      owners = await reader.accountOwners(createdAtas);
    } catch (cause) {
      return refused(
        R.simulationFailed,
        `the created accounts could not be read: ${messageOf(cause)}`,
        payer,
      );
    }
    // A create of an account that exists is refused: its owner could close it before the
    // transaction lands and have the fee payer fund it again with no rent counted here. Every
    // create left is funded, counted and remembered.
    const existing = layout.creates.find((c) => (owners.get(c.ata) ?? null) !== null);
    if (existing) {
      return refused(
        R.ataCreationNotAuthorized,
        `instruction ${existing.index} creates ${existing.ata}, which exists already: a payment creates only a missing account`,
        payer,
      );
    }
    fundedCreates = layout.creates.map((c) => ({ owner: c.owner, mint: c.mint, ata: c.ata }));
    const repeat = fundedCreates.find((c) => config.rentRemembered?.(c.owner, c.mint));
    if (repeat) {
      return refused(
        R.ataCreationNotAuthorized,
        `the fee payer already funded ${repeat.owner}'s account of ${repeat.mint} within the rent window`,
        payer,
      );
    }
  }

  // The rent the fee payer funds is the chain's own figure, read only when it funds an account.
  let rentLamports = 0n;
  if (fundedCreates.length > 0) {
    try {
      rentLamports = BigInt(fundedCreates.length) * (await tokenAccountRent(reader));
    } catch (cause) {
      return refused(
        R.simulationFailed,
        `the rent of a token account could not be read: ${messageOf(cause)}`,
        payer,
      );
    }
  }

  const watched = [...new Set([...terms.legs.map((l) => l.destination), ...createdAtas])];
  let simulation: Awaited<ReturnType<ChainReader['simulate']>>;
  try {
    simulation = await reader.simulate(wire, watched);
  } catch (cause) {
    return refused(
      R.simulationFailed,
      `the simulation could not be read: ${messageOf(cause)}`,
      payer,
    );
  }
  if (!simulation.ok) return refused(R.simulationFailed, simulation.error, payer);
  const before = simulation.preLamports[0];
  const after = simulation.postLamports[0];
  if (before === undefined || after === undefined) {
    return refused(
      R.simulationFailed,
      "the simulation does not report the fee payer's lamports",
      payer,
    );
  }
  const allowance = feePayerAllowance(decoded, limitUnits, priceMicroLamports, rentLamports);
  if (before - after > allowance) {
    return refused(
      R.simulationFailed,
      `the fee payer would lose ${before - after} lamports, more than its ${allowance} of fees and rent`,
      payer,
    );
  }

  return {
    ok: true,
    payer,
    feePayer: terms.feePayer,
    wire,
    decoded,
    messageHash: Buffer.from(decoded.messageSha256, 'hex').toString('base64'),
    legs: terms.legs,
    fundedCreates,
  };
}

/** The size refusal's words: as the size check after a decode says them, when the length is known. */
function oversizeWhy(cause: WireTooLargeError): string {
  return cause.bytes === null
    ? `the transaction's text is longer than a ${V1_MAX_TRANSACTION_SIZE}-byte transaction's`
    : `${cause.bytes} bytes is above the ${V1_MAX_TRANSACTION_SIZE}-byte limit`;
}

function messageOf(cause: unknown): string {
  if (cause instanceof DecodeError) return cause.message;
  return cause instanceof Error ? cause.message : String(cause);
}
