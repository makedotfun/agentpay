import type { Address } from '@solana/kit';
import type {
  AtaCreateIdempotentView,
  DecodedTransaction,
  InstructionKind,
  MemoView,
  TokenTransferCheckedView,
} from '../decode/types.ts';
import { type GateFailure, refuse } from './rules.ts';
import type { Effects, PinnedRails, TokenOut } from './types.ts';

/**
 * The token-payment recogniser: a transaction made only of a compute unit limit and
 * price, `CreateIdempotent`s, `TransferChecked` legs, memos and Lighthouse assertions is a token
 * payment, whatever its order. The x402 `exact` layout, the split layout and Make.fun's entry fee
 * are this one shape; `x402/layout.ts` reads the x402 order where a builder or verifier needs it.
 */

/** The instruction kinds a token payment is made of. */
export const TOKEN_PAYMENT_KINDS: ReadonlySet<InstructionKind> = new Set<InstructionKind>([
  'compute-unit-limit',
  'compute-unit-price',
  'ata-create-idempotent',
  'token-transfer-checked',
  'memo',
  'lighthouse-assertion',
]);

/** True when every instruction is one a token payment is made of. */
export function isTokenPayment(decoded: DecodedTransaction): boolean {
  return (
    !decoded.unresolved && decoded.instructions.every((ix) => TOKEN_PAYMENT_KINDS.has(ix.kind))
  );
}

/** A token payment and what it does to the wallet. */
export interface TokenPayment {
  /** The `TransferChecked`s the wallet authorises, in instruction order. */
  legs: readonly TokenTransferCheckedView[];
  /** Every `CreateIdempotent`, in instruction order. */
  creates: readonly AtaCreateIdempotentView[];
  memos: readonly MemoView[];
  /** The legs as tokens out, the lamports the wallet pays (fee, `rentLamports`), the fee payer. */
  effects: Effects;
  /**
   * Lamports of rent the wallet funds (at most: an account that exists already costs none): 0 when
   * it funds no account; null when it funds one and no `tokenAccountRentLamports` was given, so
   * `effects.lamports_out` is its fee alone.
   */
  rentLamports: bigint | null;
}

export interface TokenPaymentInput {
  decoded: DecodedTransaction;
  wallet: Address;
  /** The fee the wallet pays as fee payer (`RailVerdict.selfFeeLamports`); 0 when another pays. */
  selfFeeLamports: bigint;
  /**
   * One token account's rent as the chain reads it (`tokenAccountRent(reader)`), for each
   * `CreateIdempotent` the wallet funds. The gate reads it only when `walletFundedCreates` finds
   * one; a caller that wants only the legs, creates and memos leaves it out.
   */
  tokenAccountRentLamports?: bigint;
}

/** The `CreateIdempotent`s whose rent the wallet funds (it is their funding payer). */
export function walletFundedCreates(
  decoded: DecodedTransaction,
  wallet: Address,
): AtaCreateIdempotentView[] {
  return decoded.instructions.filter(
    (ix): ix is AtaCreateIdempotentView =>
      ix.kind === 'ata-create-idempotent' && ix.payer === wallet,
  );
}

/** The token payment the transaction is, or null when it holds anything else. */
export function readTokenPayment(input: TokenPaymentInput): TokenPayment | null {
  const { decoded, wallet } = input;
  if (!isTokenPayment(decoded)) return null;
  const legs: TokenTransferCheckedView[] = [];
  const creates: AtaCreateIdempotentView[] = [];
  const memos: MemoView[] = [];
  for (const ix of decoded.instructions) {
    if (ix.kind === 'token-transfer-checked' && ix.authority === wallet) legs.push(ix);
    else if (ix.kind === 'ata-create-idempotent') creates.push(ix);
    else if (ix.kind === 'memo') memos.push(ix);
  }
  const funded = BigInt(walletFundedCreates(decoded, wallet).length);
  const rentLamports =
    funded === 0n
      ? 0n
      : input.tokenAccountRentLamports === undefined
        ? null
        : funded * input.tokenAccountRentLamports;
  return {
    legs,
    creates,
    memos,
    effects: {
      token_out: legs.map(tokenOutOf),
      lamports_out: input.selfFeeLamports + (rentLamports ?? 0n),
      fee_payer: decoded.feePayer,
    },
    rentLamports,
  };
}

/** A leg as the effects line's token out. */
export function tokenOutOf(leg: TokenTransferCheckedView): TokenOut {
  return { mint: leg.mint, amount: leg.amount, to: leg.destination };
}

/** Every memo of a transaction, in instruction order. */
export function memosOf(decoded: DecodedTransaction): MemoView[] {
  return decoded.instructions.filter((ix): ix is MemoView => ix.kind === 'memo');
}

/**
 * When the rail is a rails file that lists `memo_prefixes`, every memo must start with one of them
 * (exit 4 `memo_not_allowed`). Another rail, or a rails file with none, takes any memo.
 */
export function checkMemos(
  memos: readonly MemoView[],
  rails: PinnedRails | null,
): GateFailure | null {
  const prefixes = rails?.payload.memo_prefixes ?? [];
  if (prefixes.length === 0) return null;
  const bad = memos.find((memo) => !prefixes.some((prefix) => memo.text.startsWith(prefix)));
  if (!bad) return null;
  return refuse(
    'memo_not_allowed',
    `the memo of instruction ${bad.index} starts with none of ${rails?.payload.id}'s memo prefixes`,
  );
}
