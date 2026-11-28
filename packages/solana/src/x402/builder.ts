import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  type Instruction,
  isAddress,
  isBlockhash,
  isTransactionWithinSizeLimit,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { getAddMemoInstruction, LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { resolveChain, USDC_DECIMALS } from '../contract.ts';
import { associatedTokenAccount } from '../gate/rules.ts';
import type {
  ChainReader,
  GateAllowance,
  X402ExactExtra,
  X402ExactRequirement,
  X402Split,
} from '../gate/types.ts';
import {
  type LatestBlockhash,
  PRIORITY_FEE_FLOOR_MICROLAMPORTS,
  type PriorityFeeMode,
  priorityFeePrice,
  readPriorityFees,
} from '../rpc.ts';
import { type X402ExpectedLeg, x402ExpectedLegs } from './layout.ts';

/**
 * agentpay's own builder for every x402 `exact` payment on Solana, the plain case
 * in the reference client's layout (`@x402/svm` 2.32.0 `ExactSvmScheme`), and the marked
 * recipient and the splits, which that client does not build, by the spec's section 5.7:
 *
 * - a version-0 message with no lookup table, its fee payer `extra.feePayer`, named in no
 *   instruction but a `CreateIdempotent` it funds;
 * - Compute Budget `SetComputeUnitLimit`, then `SetComputeUnitPrice`, always both, since Make.fun's
 *   door expects both; the price, by default, from the fees recent slots saw for the accounts the
 *   payment writes, inside the stated, the verifier's and the 1%-of-the-amount caps
 *   ({@link priorityFeePrice}), set before the gate judges the bytes;
 * - one `CreateIdempotent`, funded by the fee payer, for each recipient marked
 *   `ataCreationRequired` (`extra.ataCreationRequired` for `payTo`, `splits[i].ataCreationRequired`
 *   for a split) whose token account the reader finds missing;
 * - the primary `TransferChecked`, `amount` less the splits, to `payTo`'s token account, then one
 *   per `extra.splits` entry in order for exactly its amount, each with the payer as authority
 *   (Token program; the gate reads no Token-2022, so an asset of it is refused under its own name,
 *   `token_program_unsupported`, before anything is built), from the payer's own token
 *   account, or with `source: 'allowance'` from the allowance's token account, which the payer
 *   moves as the SPL delegate the owner approved. The layout is the same either way: a facilitator
 *   reads the transfer's authority, mint, destination and amount, never whose account its source
 *   is;
 * - one SPL Memo (`MemoSq4gq…`, the program the spec's Path 1 classifies): `extra.memo`, else 16
 *   random bytes as hex. A split's `memo` is a label for consent and never reaches the chain.
 *
 * `extra.recentBlockhash` is the lifetime when it is a blockhash, with or without
 * `lastValidBlockHeight`; otherwise the reader's `latestBlockhash`. `extra.splits` is read from the
 * challenge alone: no `/supported` lookup (Make.fun's door serves none).
 */

/** The compute unit limit of a payment with no create and no split (the reference client's). */
export const EXACT_COMPUTE_UNIT_LIMIT = 20_000;
/** Added per `CreateIdempotent`: a create cost 20 337 units on the 2026-11-06 run. */
export const EXACT_COMPUTE_UNITS_PER_CREATE = 60_000;
/** Added per split leg. */
export const EXACT_COMPUTE_UNITS_PER_SPLIT = 8_000;
/**
 * Micro-lamports per compute unit at the floor (the reference client's fixed price): the price of
 * a `fixed` payment, of one whose fee read failed, and the least an `auto` one sets.
 */
export const EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS: bigint = PRIORITY_FEE_FLOOR_MICROLAMPORTS;
/** The memo program the spec's Path 1 classifies (`@solana-program/memo` calls it legacy v3). */
export const EXACT_MEMO_PROGRAM: Address = LEGACY_MEMO_PROGRAM_ADDRESS_V3;
/** `extra.memo` may be at most this many UTF-8 bytes. */
export const EXACT_MAX_MEMO_BYTES = 256;
/** `extra.splits` may hold at most this many entries (the x402 SVM spec's section 5.1). */
export const EXACT_MAX_SPLITS = 8;
/**
 * The Token-2022 program. An asset it owns is one this wallet does not pay with: the gate
 * reads legacy SPL Token transfers only. Token-2022 support is later work.
 */
export const TOKEN_2022_PROGRAM: Address = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

const U64_MAX = 2n ** 64n - 1n;
/** A positive decimal integer of base units: no sign, point, exponent or leading zero. */
const POSITIVE_DECIMAL = /^[1-9]\d*$/;
const DECIMAL = /^(0|[1-9]\d*)$/;

/** The compute unit limit for `creates` created accounts and `splits` split legs. */
export function exactComputeUnitLimit(creates: number, splits: number): number {
  return (
    EXACT_COMPUTE_UNIT_LIMIT +
    EXACT_COMPUTE_UNITS_PER_CREATE * creates +
    EXACT_COMPUTE_UNITS_PER_SPLIT * splits
  );
}

/**
 * The price cap a challenge states, `extra.maxPriorityFeeMicroLamports` (the name a relay's quote
 * and the x402 facilitator's own setting use), as a positive whole number; undefined otherwise.
 */
function statedPriorityFeeCap(
  extra: Readonly<Record<string, unknown>> | undefined,
): bigint | undefined {
  const raw = extra?.maxPriorityFeeMicroLamports;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return BigInt(raw);
  if (typeof raw === 'string' && POSITIVE_DECIMAL.test(raw)) {
    const cap = BigInt(raw);
    return cap <= U64_MAX ? cap : undefined;
  }
  return undefined;
}

/** Why requirements do not make a payment this builder signs. */
export type ExactPaymentReason =
  /** The scheme is not `exact`. */
  | 'not_exact'
  /** The network is not a Solana CAIP-2 id. */
  | 'unsupported_network'
  /**
   * `extra.transactionVersions` is malformed, or does not take version 0 (the x402 SVM
   * spec's section 1.5).
   */
  | 'unsupported_transaction_version'
  /** No `extra.feePayer`: the spec's flow has a sponsor pay the fee. */
  | 'missing_fee_payer'
  /** `extra.feePayer` is the payer, which would then stand in the transfers it may not. */
  | 'fee_payer_is_payer'
  /** An address, an amount, a split or the memo that does not make a payment. */
  | 'invalid_requirements'
  /** `asset` is not the chain's USDC and no `decimals` were given. */
  | 'unknown_decimals'
  /**
   * `asset` is of a token program this wallet does not pay with: Token-2022, by the challenge's
   * `extra.tokenProgram` or the mint's owner on the chain. Only SPL Token assets pay.
   */
  | 'token_program_unsupported'
  /** No usable `extra.recentBlockhash` and the reader cannot fetch one. */
  | 'no_blockhash'
  /** The message is over the version-0 size limit (1 232 bytes). */
  | 'too_large'
  /** A client scheme asked for an x402 version other than 2. */
  | 'unsupported_x402_version'
  /** A client scheme bound to one quote was asked to pay other requirements. */
  | 'not_the_quote'
  /**
   * `source: 'allowance'` with no allowance, or one this payment cannot draw on: of another mint,
   * owned by the payer or by the fee payer, or not an address.
   */
  | 'allowance_mismatch';

/** Requirements that do not make a payment this builder signs. */
export class ExactPaymentError extends Error {
  override readonly name: string = 'ExactPaymentError';
  readonly reason: ExactPaymentReason;
  constructor(reason: ExactPaymentReason, why: string) {
    super(why);
    this.reason = reason;
  }
}

/** An x402 accept as it came: `@x402/core`'s `PaymentRequirements`, or the gate's own type. */
export interface ExactRequirementsInput {
  scheme?: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Readonly<Record<string, unknown>>;
}

/** The terms an `exact` accept sets, read and checked. */
export interface ExactTerms {
  /** The requirement as the gate is bound to it (`QuoteContext.requirement`). */
  requirement: X402ExactRequirement;
  /** CAIP-2. */
  network: string;
  mint: Address;
  payTo: Address;
  amount: bigint;
  feePayer: Address;
  /** Base units for `payTo`: `amount` less the splits. */
  primary: bigint;
  /** Each `extra.splits` entry, in order, for exactly its amount. */
  splits: readonly { payTo: Address; amount: bigint }[];
  /** Whether `payTo`, then each split recipient, is marked `ataCreationRequired`. */
  marked: readonly boolean[];
  memo: string | null;
  /** `extra.recentBlockhash` when it is a blockhash, else null (the spec: fetch one). */
  recentBlockhash: Blockhash | null;
  /** `extra.lastValidBlockHeight` beside `recentBlockhash`, when it is a block height. */
  lastValidBlockHeight: bigint | null;
}

export type ExactTermsResult =
  | { ok: true; terms: ExactTerms }
  | { ok: false; reason: ExactPaymentReason; why: string };

const fail = (reason: ExactPaymentReason, why: string): ExactTermsResult => ({
  ok: false,
  reason,
  why,
});

/**
 * Why an asset owned by `program` is not paid: the asset's token program is one this
 * wallet does not pay with. Its words name the asset and the program, never a command.
 */
export function tokenProgramRefusal(mint: string, program: string): ExactPaymentError {
  const named =
    program === TOKEN_2022_PROGRAM ? 'the Token-2022 program' : `the program ${program}`;
  return new ExactPaymentError(
    'token_program_unsupported',
    `the asset ${mint} is of ${named}, a token program this wallet does not pay with: it pays ` +
      `SPL Token (${TOKEN_PROGRAM_ADDRESS}) assets only`,
  );
}

/**
 * The refusal for `mint` when the chain says it is owned by a token program other than SPL Token
 * (the reader's `accountOwners` read of the mint), else null. A mint the chain does not hold, or
 * one owned by SPL Token, is no refusal here.
 */
export function mintProgramProblem(
  mint: Address,
  owners: ReadonlyMap<Address, { programOwner: Address } | null>,
): ExactPaymentError | null {
  const program = owners.get(mint)?.programOwner;
  return program === TOKEN_2022_PROGRAM ? tokenProgramRefusal(mint, program) : null;
}

/** A u64 amount of base units, positive, as the spec writes it; null otherwise. */
function u64Amount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !POSITIVE_DECIMAL.test(value)) return null;
  const amount = BigInt(value);
  return amount <= U64_MAX ? amount : null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A block height given as a number or a decimal string; null for anything else. */
function blockHeight(value: unknown): bigint | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && DECIMAL.test(value)) {
    const height = BigInt(value);
    return height <= U64_MAX ? height : null;
  }
  return null;
}

/** A split as the quote carries it, with the flag the gate's type does not name. */
interface ExactSplit extends X402Split {
  ataCreationRequired?: boolean;
}

/**
 * Read an `exact` accept for `payer`: every field the payment is made of, checked, or the reason
 * it is not one this builder signs. Malformed `recentBlockhash` or `lastValidBlockHeight` hints are
 * dropped (the spec: a client fetches its own blockhash then); malformed payment terms fail.
 */
export function readExactTerms(input: ExactRequirementsInput, payer: string): ExactTermsResult {
  if (input.scheme !== undefined && input.scheme !== 'exact') {
    return fail('not_exact', `the scheme is ${input.scheme}, not exact`);
  }
  const chain = resolveChain(input.network);
  if (chain?.family !== 'solana' || chain.id !== input.network) {
    return fail('unsupported_network', `${input.network} is not a Solana CAIP-2 network`);
  }
  const mint = input.asset;
  const payTo = input.payTo;
  if (!isAddress(mint)) return fail('invalid_requirements', 'asset is not a mint address');
  if (!isAddress(payTo)) return fail('invalid_requirements', 'payTo is not an address');
  const amount = u64Amount(input.amount);
  if (amount === null) {
    return fail('invalid_requirements', `amount ${input.amount} is not a u64 of base units`);
  }
  const raw = input.extra ?? {};

  // A challenge that names its asset's token program, and names Token-2022 (or any
  // program but SPL Token), is refused under its own name.
  const tokenProgram = raw.tokenProgram;
  if (tokenProgram !== undefined) {
    if (typeof tokenProgram !== 'string' || !isAddress(tokenProgram)) {
      return fail('invalid_requirements', 'extra.tokenProgram is not an address');
    }
    if (tokenProgram !== TOKEN_PROGRAM_ADDRESS) {
      const refusal = tokenProgramRefusal(mint, tokenProgram);
      return fail(refusal.reason, refusal.message);
    }
  }

  const versions = raw.transactionVersions;
  if (versions !== undefined) {
    if (!Array.isArray(versions) || versions.some((v) => v !== 0 && v !== 1)) {
      return fail(
        'unsupported_transaction_version',
        'extra.transactionVersions must list only the integers 0 and 1',
      );
    }
    if (!versions.includes(0)) {
      return fail(
        'unsupported_transaction_version',
        `the facilitator takes transaction versions ${JSON.stringify(versions)}; this payer builds version 0`,
      );
    }
  }

  const feePayer = raw.feePayer;
  if (feePayer === undefined) return fail('missing_fee_payer', 'extra.feePayer is missing');
  if (typeof feePayer !== 'string' || !isAddress(feePayer)) {
    return fail('invalid_requirements', 'extra.feePayer is not an address');
  }
  if (feePayer === payer) {
    return fail('fee_payer_is_payer', 'extra.feePayer is the payer itself');
  }

  const rawMemo = raw.memo;
  if (rawMemo !== undefined && typeof rawMemo !== 'string') {
    return fail('invalid_requirements', 'extra.memo is not text');
  }
  const memo: string | null = typeof rawMemo === 'string' ? rawMemo : null;
  if (memo !== null && new TextEncoder().encode(memo).byteLength > EXACT_MAX_MEMO_BYTES) {
    return fail('invalid_requirements', `extra.memo is over ${EXACT_MAX_MEMO_BYTES} bytes`);
  }

  const primaryMarked = raw.ataCreationRequired;
  if (primaryMarked !== undefined && typeof primaryMarked !== 'boolean') {
    return fail('invalid_requirements', 'extra.ataCreationRequired is not a boolean');
  }

  const rawSplits = raw.splits ?? [];
  if (!Array.isArray(rawSplits)) return fail('invalid_requirements', 'extra.splits is not a list');
  if (rawSplits.length > EXACT_MAX_SPLITS) {
    return fail('invalid_requirements', `extra.splits has more than ${EXACT_MAX_SPLITS} entries`);
  }
  const splits: { payTo: Address; amount: bigint }[] = [];
  const quoteSplits: ExactSplit[] = [];
  const marked: boolean[] = [primaryMarked === true];
  const recipients = new Set<string>([payTo]);
  for (const [i, entry] of rawSplits.entries()) {
    if (!isRecord(entry)) return fail('invalid_requirements', `split ${i} is not an object`);
    const splitPayTo = entry.payTo;
    const label = entry.memo;
    const flag = entry.ataCreationRequired;
    if (typeof splitPayTo !== 'string' || !isAddress(splitPayTo)) {
      return fail('invalid_requirements', `split ${i}'s payTo is not an address`);
    }
    if (recipients.has(splitPayTo)) {
      return fail('invalid_requirements', `split ${i} pays ${splitPayTo}, already a recipient`);
    }
    recipients.add(splitPayTo);
    const splitAmount = u64Amount(entry.amount);
    if (splitAmount === null) {
      return fail('invalid_requirements', `split ${i}'s amount is not a positive u64`);
    }
    if (label !== undefined && typeof label !== 'string') {
      return fail('invalid_requirements', `split ${i}'s memo is not text`);
    }
    if (flag !== undefined && typeof flag !== 'boolean') {
      return fail('invalid_requirements', `split ${i}'s ataCreationRequired is not a boolean`);
    }
    splits.push({ payTo: splitPayTo, amount: splitAmount });
    marked.push(flag === true);
    // The amount was checked canonical (no leading zero), so its decimal is the text as given.
    const quoted: ExactSplit = { payTo: splitPayTo, amount: splitAmount.toString() };
    if (typeof label === 'string') quoted.memo = label;
    if (typeof flag === 'boolean') quoted.ataCreationRequired = flag;
    quoteSplits.push(quoted);
  }
  const primary = amount - splits.reduce((sum, s) => sum + s.amount, 0n);
  if (primary <= 0n) {
    return fail(
      'invalid_requirements',
      'the splits leave payTo nothing (split_remainder_not_positive)',
    );
  }

  const hint = raw.recentBlockhash;
  const recentBlockhash = typeof hint === 'string' && isBlockhash(hint) ? hint : null;
  const lastValidBlockHeight =
    recentBlockhash === null ? null : blockHeight(raw.lastValidBlockHeight);

  // The quote keeps every key of `extra`, with the typed ones as read; a hint that is not one is
  // dropped rather than carried in a shape its type does not allow.
  const extra: X402ExactExtra = {};
  for (const [key, value] of Object.entries(raw)) extra[key] = value;
  extra.feePayer = feePayer;
  if (raw.splits !== undefined) extra.splits = quoteSplits;
  if (recentBlockhash === null) delete extra.recentBlockhash;
  if (lastValidBlockHeight === null || lastValidBlockHeight > BigInt(Number.MAX_SAFE_INTEGER)) {
    delete extra.lastValidBlockHeight;
  } else {
    extra.lastValidBlockHeight = Number(lastValidBlockHeight);
  }

  const requirement: X402ExactRequirement = {
    scheme: 'exact',
    network: input.network,
    asset: mint,
    amount: input.amount,
    payTo,
    ...(input.maxTimeoutSeconds === undefined
      ? {}
      : { maxTimeoutSeconds: input.maxTimeoutSeconds }),
    extra,
  };
  return {
    ok: true,
    terms: {
      requirement,
      network: input.network,
      mint,
      payTo,
      amount,
      feePayer,
      primary,
      splits,
      marked,
      memo,
      recentBlockhash,
      lastValidBlockHeight,
    },
  };
}

/** The decimals of `mint` on `network`: `given`, else the chain's USDC's; else unknown. */
export function exactDecimals(network: string, mint: string, given?: number): number {
  if (given !== undefined) {
    if (!Number.isInteger(given) || given < 0 || given > 255) {
      throw new ExactPaymentError('invalid_requirements', `decimals ${given} is not a u8`);
    }
    return given;
  }
  if (resolveChain(network)?.usdcMint === mint) return USDC_DECIMALS;
  throw new ExactPaymentError(
    'unknown_decimals',
    `${mint} is not ${network}'s USDC, and no decimals were given for it`,
  );
}

/**
 * The chain reads the builder makes: which marked recipients' token accounts exist, a recent
 * blockhash when the challenge carries none (`createChainReader`'s `latestBlockhash`; a reader
 * without it builds only challenges that carry `extra.recentBlockhash`), and the recent
 * prioritization fees of the accounts the payment writes (a reader without it, or a read that
 * fails, builds at the floor price).
 */
export interface ExactPaymentReader {
  accountOwners: ChainReader['accountOwners'];
  latestBlockhash?: () => Promise<LatestBlockhash>;
  recentPrioritizationFees?: (writable: readonly Address[]) => Promise<readonly bigint[]>;
}

/**
 * Where an `exact` payment's legs come from: `own`, the payer's associated token account of the
 * mint; `allowance`, the owner's token account the payer is the SPL delegate on.
 */
export type ExactSource = 'own' | 'allowance';

export interface BuildExactPaymentInput {
  /** The accept to pay. */
  requirements: ExactRequirementsInput;
  /** The payer's address: the token authority of every leg. */
  payer: string;
  reader: ExactPaymentReader;
  /** The mint's decimals; defaults to 6 for the chain's USDC, required for any other mint. */
  decimals?: number;
  /** Where the legs come from; `own` when absent. */
  source?: ExactSource;
  /** The allowance the legs draw on: required with `source: 'allowance'`, else unread. */
  allowance?: GateAllowance;
  /** How the compute-unit price is set; `auto` when absent (see {@link priorityFeePrice}). */
  priorityFee?: PriorityFeeMode;
  /**
   * The stated cap on the price: a relay's quote's. Absent, the challenge's
   * `extra.maxPriorityFeeMicroLamports`, else 10 000.
   */
  priorityFeeCap?: bigint;
}

/** A built payment, unsigned: the payer's slot and the fee payer's are empty. */
export interface ExactPayment {
  /** The compiled version-0 transaction: message bytes and empty signature slots. */
  transaction: Transaction;
  terms: ExactTerms;
  payer: Address;
  /** Every leg's source: the payer's own token account of the mint, or the allowance's. */
  source: Address;
  /** Which of the two `source` is. */
  sourceKind: ExactSource;
  decimals: number;
  /** The legs in layout order, each with its destination token account. */
  legs: readonly X402ExpectedLeg[];
  /** The token accounts a `CreateIdempotent` creates, in leg order. */
  created: readonly Address[];
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  /** The memo's text. */
  memo: string;
  blockhash: Blockhash;
  /** The challenge's or the reader's, or null when the challenge gave the blockhash alone. */
  lastValidBlockHeight: bigint | null;
}

/**
 * Why a payment of `terms` by `payer` cannot draw on `allowance`, or null when it can: the
 * allowance must be of the payment's mint and owned by neither the payer nor the fee payer (a
 * sponsor never owns what the payer pays with). Whether the chain's account is the allowance,
 * delegating enough to the payer, is the gate's to read.
 */
export function allowanceProblem(
  payer: Address,
  terms: Pick<ExactTerms, 'mint' | 'feePayer'>,
  allowance: GateAllowance | undefined,
): ExactPaymentError | null {
  if (allowance === undefined) {
    return new ExactPaymentError('allowance_mismatch', "source 'allowance' names no allowance");
  }
  const { owner, mint, token_account } = allowance;
  if (!isAddress(owner) || !isAddress(mint) || !isAddress(token_account)) {
    return new ExactPaymentError(
      'allowance_mismatch',
      "the allowance's owner, mint or token account is not an address",
    );
  }
  if (mint !== terms.mint) {
    return new ExactPaymentError(
      'allowance_mismatch',
      `the allowance is of ${mint}, and the payment of ${terms.mint}`,
    );
  }
  if (owner === payer || owner === terms.feePayer) {
    return new ExactPaymentError(
      'allowance_mismatch',
      `the allowance's owner ${owner} is the ${owner === payer ? 'payer' : 'fee payer'}`,
    );
  }
  return null;
}

/**
 * The token account a payment from `source` draws on: the payer's own associated account of
 * `terms.mint`, or the allowance's (throwing `allowance_mismatch` when `allowanceProblem` finds
 * one).
 */
export async function exactSourceAccount(
  payer: Address,
  terms: Pick<ExactTerms, 'mint' | 'feePayer'>,
  source: ExactSource = 'own',
  allowance?: GateAllowance,
): Promise<Address> {
  if (source === 'own') return associatedTokenAccount(payer, terms.mint);
  const problem = allowanceProblem(payer, terms, allowance);
  if (problem !== null) throw problem;
  if (allowance === undefined) throw new TypeError('allowanceProblem passed no allowance');
  return address(allowance.token_account);
}

/** 16 random bytes as lowercase hex: the memo when the challenge sets none. */
function nonceMemo(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

async function lifetimeOf(
  terms: ExactTerms,
  reader: ExactPaymentReader,
): Promise<{ blockhash: Blockhash; lastValidBlockHeight: bigint | null }> {
  if (terms.recentBlockhash !== null) {
    return { blockhash: terms.recentBlockhash, lastValidBlockHeight: terms.lastValidBlockHeight };
  }
  if (reader.latestBlockhash === undefined) {
    throw new ExactPaymentError(
      'no_blockhash',
      'the challenge carries no extra.recentBlockhash and the reader cannot fetch one',
    );
  }
  const latest = await reader.latestBlockhash();
  if (!isBlockhash(latest.blockhash)) {
    throw new ExactPaymentError('no_blockhash', 'the reader answered a blockhash that is not one');
  }
  return { blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight };
}

/**
 * Build the `exact` payment `requirements` ask of `payer`, unsigned. Throws `ExactPaymentError` for
 * requirements it does not pay; a reader's throw propagates.
 */
export async function buildExactPayment(input: BuildExactPaymentInput): Promise<ExactPayment> {
  if (!isAddress(input.payer)) {
    throw new ExactPaymentError(
      'invalid_requirements',
      `the payer ${input.payer} is not an address`,
    );
  }
  const payer = address(input.payer);
  const read = readExactTerms(input.requirements, payer);
  if (!read.ok) throw new ExactPaymentError(read.reason, read.why);
  const { terms } = read;
  // An asset that is not the chain's USDC (an SPL Token mint) is read for its token
  // program before anything is built; a Token-2022 one is refused under its own name.
  if (resolveChain(terms.network)?.usdcMint !== terms.mint) {
    const problem = mintProgramProblem(terms.mint, await input.reader.accountOwners([terms.mint]));
    if (problem !== null) throw problem;
  }
  const decimals = exactDecimals(terms.network, terms.mint, input.decimals);
  const legs = await x402ExpectedLegs(terms.requirement);
  if (legs === null) {
    throw new ExactPaymentError('invalid_requirements', 'the amounts do not make a payment');
  }
  const sourceKind: ExactSource = input.source ?? 'own';
  const source = await exactSourceAccount(payer, terms, sourceKind, input.allowance);

  // A marked recipient's account is created when the reader finds it missing.
  const markedLegs = legs.filter((_, i) => terms.marked[i] === true);
  const existing: ReadonlyMap<Address, unknown> =
    markedLegs.length === 0
      ? new Map<Address, unknown>()
      : await input.reader.accountOwners(markedLegs.map((leg) => leg.destination));
  const creates = markedLegs.filter((leg) => (existing.get(leg.destination) ?? null) === null);

  const computeUnitLimit = exactComputeUnitLimit(creates.length, terms.splits.length);
  // The price is set here, before the gate judges the bytes: the gate reads the fee off them.
  const auto = (input.priorityFee ?? 'auto') === 'auto';
  const writable = [terms.feePayer, source, ...legs.map((leg) => leg.destination)];
  const [{ blockhash, lastValidBlockHeight }, fees] = await Promise.all([
    lifetimeOf(terms, input.reader),
    auto ? readPriorityFees(input.reader, writable) : Promise.resolve(null),
  ]);
  const computeUnitPriceMicroLamports = auto
    ? priorityFeePrice(fees, {
        computeUnitLimit,
        amount: terms.amount,
        statedCap: input.priorityFeeCap ?? statedPriorityFeeCap(terms.requirement.extra),
      })
    : EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS;
  const memo = terms.memo ?? nonceMemo();

  const authority = createNoopSigner(payer);
  const funder = createNoopSigner(terms.feePayer);
  const instructions: Instruction[] = [
    getSetComputeUnitLimitInstruction({ units: computeUnitLimit }),
    getSetComputeUnitPriceInstruction({ microLamports: computeUnitPriceMicroLamports }),
    ...creates.map((leg) =>
      getCreateAssociatedTokenIdempotentInstruction({
        payer: funder,
        ata: leg.destination,
        owner: address(leg.payTo),
        mint: terms.mint,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      }),
    ),
    ...legs.map((leg) =>
      getTransferCheckedInstruction({
        source,
        mint: terms.mint,
        destination: leg.destination,
        authority,
        amount: leg.amount,
        decimals,
      }),
    ),
    getAddMemoInstruction({ memo }, { programAddress: EXACT_MEMO_PROGRAM }),
  ];

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(terms.feePayer, m),
    // Only the blockhash is compiled into the message; kit's lifetime also wants a height, which
    // stays in kit's object and is dropped below with it.
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash, lastValidBlockHeight: lastValidBlockHeight ?? 0n },
        m,
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const compiled = compileTransaction(message);
  const transaction: Transaction = Object.freeze({
    messageBytes: compiled.messageBytes,
    signatures: compiled.signatures,
  });
  if (!isTransactionWithinSizeLimit(transaction)) {
    throw new ExactPaymentError(
      'too_large',
      `the payment with ${terms.splits.length} splits and ${creates.length} creates is over the version-0 size limit`,
    );
  }

  return {
    transaction,
    terms,
    payer,
    source,
    sourceKind,
    decimals,
    legs,
    created: creates.map((leg) => leg.destination),
    computeUnitLimit,
    computeUnitPriceMicroLamports,
    memo,
    blockhash,
    lastValidBlockHeight,
  };
}
