import type { Address } from '@solana/kit';
import type {
  AtaCreateIdempotentView,
  ComputeUnitLimitView,
  ComputeUnitPriceView,
  InstructionView,
  LighthouseAssertionView,
  MemoView,
  TokenTransferCheckedView,
} from '../decode/types.ts';
import { associatedTokenAccount } from '../gate/rules.ts';
import type { X402ExactRequirement } from '../gate/types.ts';

/**
 * The x402 SVM `exact` payment layout of the spec's section 5.7: a compute unit limit, a compute
 * unit price, any `CreateIdempotent`s, the primary `TransferChecked` (to `payTo`), the split
 * `TransferChecked`s (`extra.splits`, in order), at most one memo. Read for agentpay's own builder
 * and verifier; the gate itself takes a token payment in any order (`gate/payments.ts`).
 *
 * The compute budget instructions are optional here (a version 1 message carries its budget in its
 * config), and Lighthouse assertions may stand anywhere as guards; what a verifier requires of
 * either is its own rule over the layout this answers.
 */

export interface X402Layout {
  limit: ComputeUnitLimitView | null;
  price: ComputeUnitPriceView | null;
  creates: readonly AtaCreateIdempotentView[];
  primary: TokenTransferCheckedView;
  splits: readonly TokenTransferCheckedView[];
  memo: MemoView | null;
  /** Lighthouse assertions, wherever they stood. */
  guards: readonly LighthouseAssertionView[];
}

/** Why instructions are not the x402 SVM spec's section 5.7 layout. */
export type X402LayoutReason =
  | 'unknown_instruction'
  | 'instructions_order'
  | 'duplicate_instruction'
  | 'no_transfer_instruction';

export type X402LayoutResult =
  | { ok: true; layout: X402Layout }
  | { ok: false; reason: X402LayoutReason; why: string; index?: number };

/** Each layout instruction's place in the x402 SVM spec's section 5.7 order. */
const PHASE = {
  'compute-unit-limit': 0,
  'compute-unit-price': 1,
  'ata-create-idempotent': 2,
  'token-transfer-checked': 3,
  memo: 4,
} as const;
type LayoutKind = keyof typeof PHASE;

function isLayoutKind(kind: string): kind is LayoutKind {
  return Object.hasOwn(PHASE, kind);
}

/** Read classified instructions, in message order, as the x402 SVM spec's section 5.7 layout. */
export function readX402Layout(instructions: readonly InstructionView[]): X402LayoutResult {
  let phase = -1;
  let limit: ComputeUnitLimitView | null = null;
  let price: ComputeUnitPriceView | null = null;
  let memo: MemoView | null = null;
  const creates: AtaCreateIdempotentView[] = [];
  const transfers: TokenTransferCheckedView[] = [];
  const guards: LighthouseAssertionView[] = [];
  for (const ix of instructions) {
    if (ix.kind === 'lighthouse-assertion') {
      guards.push(ix);
      continue;
    }
    if (!isLayoutKind(ix.kind)) {
      return {
        ok: false,
        reason: 'unknown_instruction',
        why: `instruction ${ix.index} (${ix.kind}) has no place in the exact layout`,
        index: ix.index,
      };
    }
    const at = PHASE[ix.kind];
    if (at < phase) {
      return {
        ok: false,
        reason: 'instructions_order',
        why: `instruction ${ix.index} (${ix.kind}) comes after a later part of the layout`,
        index: ix.index,
      };
    }
    phase = at;
    if (ix.kind === 'compute-unit-limit') {
      if (limit !== null) return duplicate(ix);
      limit = ix;
    } else if (ix.kind === 'compute-unit-price') {
      if (price !== null) return duplicate(ix);
      price = ix;
    } else if (ix.kind === 'memo') {
      if (memo !== null) return duplicate(ix);
      memo = ix;
    } else if (ix.kind === 'ata-create-idempotent') {
      creates.push(ix);
    } else if (ix.kind === 'token-transfer-checked') {
      transfers.push(ix);
    }
  }
  const [primary, ...splits] = transfers;
  if (primary === undefined) {
    return { ok: false, reason: 'no_transfer_instruction', why: 'the payment has no transfer' };
  }
  return { ok: true, layout: { limit, price, creates, primary, splits, memo, guards } };
}

function duplicate(ix: InstructionView): X402LayoutResult {
  return {
    ok: false,
    reason: 'duplicate_instruction',
    why: `instruction ${ix.index} is a second ${ix.kind}`,
    index: ix.index,
  };
}

/** One leg a requirement asks for: the primary (the remainder, to `payTo`) or a split. */
export interface X402LegPlan {
  role: 'primary' | 'split';
  /** The owner whose token account of `asset` the leg pays. */
  payTo: string;
  /** Base units. */
  amount: bigint;
  memo?: string;
}

const DECIMAL = /^(0|[1-9]\d*)$/;

/**
 * The legs a requirement asks for, in layout order: the primary first, taking `amount` less the
 * splits, then each `extra.splits` entry. Null when an amount is not a decimal string of base
 * units, a split is zero, or the splits leave the primary nothing.
 */
export function x402LegPlan(requirement: X402ExactRequirement): X402LegPlan[] | null {
  if (!DECIMAL.test(requirement.amount)) return null;
  const splits: X402LegPlan[] = [];
  for (const split of requirement.extra.splits ?? []) {
    if (!DECIMAL.test(split.amount) || BigInt(split.amount) === 0n) return null;
    splits.push({
      role: 'split',
      payTo: split.payTo,
      amount: BigInt(split.amount),
      ...(split.memo === undefined ? {} : { memo: split.memo }),
    });
  }
  const remainder = BigInt(requirement.amount) - splits.reduce((sum, s) => sum + s.amount, 0n);
  if (remainder <= 0n) return null;
  return [{ role: 'primary', payTo: requirement.payTo, amount: remainder }, ...splits];
}

/** A planned leg with the token account it pays: `payTo`'s associated token account of `asset`. */
export interface X402ExpectedLeg extends X402LegPlan {
  mint: Address;
  destination: Address;
}

/** `x402LegPlan` with each leg's destination derived locally; null as `x402LegPlan` is. */
export async function x402ExpectedLegs(
  requirement: X402ExactRequirement,
): Promise<X402ExpectedLeg[] | null> {
  const plan = x402LegPlan(requirement);
  if (plan === null) return null;
  const mint = requirement.asset as Address;
  return Promise.all(
    plan.map(async (leg) => ({
      ...leg,
      mint,
      destination: await associatedTokenAccount(leg.payTo as Address, mint),
    })),
  );
}
