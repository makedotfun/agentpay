import { createHash } from 'node:crypto';
import {
  declarePaymentIdentifierExtension,
  isValidPaymentId,
  PAYMENT_IDENTIFIER,
} from '@x402/extensions/payment-identifier';
/**
 * No accepted way to pay is funded: too little free USDC for `exact`, no open channel with room,
 * and none of the payee's `sellTokens` held (or not enough of it for the quote).
 */
export class InsufficientFundsError extends Error {
  /** What the payee asked, in its asset's units. */
  readonly amount: bigint;
  /**
   * The asset the shortfall is in (USDC, or the sell token a swap needed): an EVM address on Base,
   * a rail's own form elsewhere (a base58 mint on Solana).
   */
  readonly asset: string;
  /** What the payer holds of `asset`. */
  readonly held: bigint;

  constructor(
    detail: string,
    { amount, asset, held }: { amount: bigint; asset: string; held: bigint },
  ) {
    super(`INSUFFICIENT_FUNDS: ${detail}`);
    this.name = 'InsufficientFundsError';
    this.amount = amount;
    this.asset = asset;
    this.held = held;
  }
}

/** The payment-identifier a 402's (or a payload's) extensions carry, if any. */
export function paymentIdOf(extensions: Record<string, unknown> | undefined): string | undefined {
  const extension = extensions?.[PAYMENT_IDENTIFIER] as { info?: { id?: unknown } } | undefined;
  const id = extension?.info?.id;
  return typeof id === 'string' && isValidPaymentId(id) ? id : undefined;
}

/**
 * The 402's extensions with `info.id` set, declaring the extension when the payee did not: every
 * paid request carries one. A copy; the payee's declaration is not touched.
 */
export function withPaymentId(
  extensions: Record<string, unknown> | undefined,
  paymentId: string,
): Record<string, unknown> {
  if (!isValidPaymentId(paymentId)) {
    throw new TypeError(`paymentId ${JSON.stringify(paymentId)} is not 16..128 [a-zA-Z0-9_-]`);
  }
  const declared = extensions?.[PAYMENT_IDENTIFIER] as
    | { info?: Record<string, unknown>; schema?: unknown }
    | undefined;
  const base =
    declared !== undefined && typeof declared === 'object' && declared.info !== undefined
      ? declared
      : declarePaymentIdentifierExtension(true);
  return {
    ...extensions,
    [PAYMENT_IDENTIFIER]: { ...base, info: { ...base.info, id: paymentId } },
  };
}

/**
 * A stable payment-identifier for one logical request: the payer (an EVM address, or a rail's
 * payer in its own form: base58 on Solana), the method, the URL and the caller's key, hashed.
 * 46 chars, `ap_` + base64url(sha256).
 */
export function derivePaymentId(payer: string, method: string, url: string, key: string): string {
  const digest = createHash('sha256')
    .update(['agentpay-fetch', payer.toLowerCase(), method.toUpperCase(), url, key].join('\n'))
    .digest('base64url');
  return `ap_${digest}`;
}
