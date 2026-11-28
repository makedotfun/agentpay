import type { DecodedTransaction } from '../decode/types.ts';
import { x402ExpectedLegs } from '../x402/layout.ts';
import { type GateFailure, type RailVerdict, refuse } from './rules.ts';
import type { Narrowing, QuoteContext, TokenOut } from './types.ts';

/**
 * What the caller passed, and the quote a payment is bound to, only narrow: each
 * given field must agree with what the bytes say, and a disagreement is exit 4
 * `assertion_mismatch`. Nothing here can allow what another rule refused.
 *
 * - `--max-out`: the USDC units out must not exceed it.
 * - `--expect-message-sha256`: the message bytes' SHA-256 (hex, case-insensitive).
 * - `--expect`: `to` is the wallet's legs exactly (each destination token account and amount, as a
 *   multiset); `memo` is every memo, and there is at least one; `fee_payer` is the fee payer.
 * - `--origin`: the x402 quote's origin; on a rails rail one of the rails file's `origins`; on an
 *   x402 or relay rail that origin.
 * - A bound x402 quote: its `network` is the chain, the legs are its primary and splits exactly (in
 *   that order, each to `payTo`'s token account of `asset`), the memo is `extra.memo` when it sets
 *   one (exactly one memo), and the fee payer is `extra.feePayer` when it names one.
 */

export interface NarrowingInput {
  decoded: DecodedTransaction;
  /** The wallet's legs, each with its destination token account. */
  legs: readonly TokenOut[];
  /** Every memo text, in instruction order. */
  memos: readonly string[];
  /** USDC units out, as the window would count them. */
  usdcOut: bigint;
  /** CAIP-2. */
  chain: string;
  verdict: RailVerdict;
  narrowing?: Narrowing;
  quote?: QuoteContext;
}

const mismatch = (why: string): GateFailure => refuse('assertion_mismatch', why);

export async function checkNarrowing(input: NarrowingInput): Promise<GateFailure | null> {
  const { decoded, legs, memos, narrowing: n, quote, verdict } = input;

  if (n?.maxOut !== undefined && input.usdcOut > n.maxOut) {
    return mismatch(
      `the transaction sends ${input.usdcOut} USDC units, above --max-out ${n.maxOut}`,
    );
  }
  if (
    n?.expectMessageSha256 !== undefined &&
    n.expectMessageSha256.toLowerCase() !== decoded.messageSha256
  ) {
    return mismatch(`the message's sha256 is ${decoded.messageSha256}, not the one expected`);
  }
  const expect = n?.expect;
  if (expect?.fee_payer !== undefined && expect.fee_payer !== decoded.feePayer) {
    return mismatch(`the fee payer is ${decoded.feePayer}, not ${expect.fee_payer}`);
  }
  if (expect?.memo !== undefined) {
    const memo = expect.memo;
    if (memos.length === 0 || memos.some((text) => text !== memo)) {
      return mismatch('the memo is not the one expected');
    }
  }
  if (expect?.to !== undefined) {
    const want = expect.to.map((leg) => `${leg.token_account}:${leg.amount}`).sort();
    const got = legs.map((leg) => `${leg.to}:${leg.amount}`).sort();
    if (want.length !== got.length || want.some((key, i) => key !== got[i])) {
      return mismatch('the legs are not the ones expected');
    }
  }
  if (n?.origin !== undefined) {
    const failure = checkOrigin(n.origin, verdict, quote);
    if (failure) return failure;
  }
  if (quote?.kind === 'x402') return checkX402Quote(input, quote);
  return null;
}

function checkOrigin(
  origin: string,
  verdict: RailVerdict,
  quote: QuoteContext | undefined,
): GateFailure | null {
  if (quote?.kind === 'x402' && quote.origin !== origin) {
    return mismatch(`the x402 quote is from ${quote.origin}, not --origin ${origin}`);
  }
  if (verdict.railKind === 'rails' && verdict.rails) {
    if (!verdict.rails.payload.origins.includes(origin)) {
      return mismatch(`--origin ${origin} is none of ${verdict.rail}'s origins`);
    }
  } else if (verdict.railKind !== 'send' && verdict.rail !== origin) {
    return mismatch(`the rail is ${verdict.rail}, not --origin ${origin}`);
  }
  return null;
}

async function checkX402Quote(
  input: NarrowingInput,
  quote: Extract<QuoteContext, { kind: 'x402' }>,
): Promise<GateFailure | null> {
  const { requirement } = quote;
  if (requirement.network !== input.chain) {
    return mismatch(`the x402 quote is for ${requirement.network}, not ${input.chain}`);
  }
  const expected = await x402ExpectedLegs(requirement);
  if (expected === null) return mismatch("the x402 quote's amounts do not make a payment");
  const same =
    expected.length === input.legs.length &&
    expected.every((want, i) => {
      const got = input.legs[i];
      return (
        got !== undefined &&
        got.mint === want.mint &&
        got.to === want.destination &&
        got.amount === want.amount
      );
    });
  if (!same) return mismatch("the legs are not the x402 quote's primary and splits");
  const memo = requirement.extra.memo;
  if (memo !== undefined && (input.memos.length !== 1 || input.memos[0] !== memo)) {
    return mismatch("the memo is not the x402 quote's");
  }
  const feePayer = requirement.extra.feePayer;
  if (feePayer !== undefined && feePayer !== input.decoded.feePayer) {
    return mismatch(`the fee payer is ${input.decoded.feePayer}, not the quote's ${feePayer}`);
  }
  return null;
}
