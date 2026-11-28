import type { Network, PaymentRequirements, SchemeNetworkClient } from '@x402/core/types';

/** One accept of a 402 a rail could pay, priced for the budget. */
export interface RailOffer {
  /** The accept, as the payee listed it (the same object `offers` was given). */
  requirements: PaymentRequirements;
  /** What paying it costs, in USDC units (6 decimals): what the budget and the spend window count. */
  cost: bigint;
  /** Whether the payer's funds cover `cost` now. */
  funded: boolean;
}

/** Where an offer or a payment is for. */
export interface RailOfferContext {
  /** The payee's origin (`new URL(request.url).origin`). */
  origin: string;
}

/** The payment a rail's scheme signs. */
export interface RailSchemeContext extends RailOfferContext {
  /** The payment's id: what the spend window reserves it under and the 402's payment-identifier. */
  paymentId: string;
}

/**
 * A way to pay x402 on networks other than Base, which createAgentpayFetch pays through when one of
 * the 402's accepts is on a network the rail covers. The SDK defines it and takes no dependency on
 * what implements it: a rail package returns an object of this shape without importing the SDK.
 */
export interface PaymentRail {
  /** Names the rail, in errors and logs. */
  readonly id: string;
  /** The payer's address on the rail: the per-payee queue keys on it. */
  readonly payer: string;
  /** The CAIP-2 networks the rail pays on. */
  readonly networks: readonly Network[];
  /**
   * One offer per accept it could pay (a scheme it builds, on one of its networks), in the order
   * given; an accept it cannot pay is left out.
   */
  offers(
    accepts: readonly PaymentRequirements[],
    context: RailOfferContext,
  ): Promise<readonly RailOffer[]>;
  /**
   * The x402 client scheme that signs `requirements`, an accept `offers` answered for, bound to that
   * quote: it signs that payment and no other.
   */
  scheme(requirements: PaymentRequirements, context: RailSchemeContext): SchemeNetworkClient;
  /**
   * The payee's 402 errors that refuse one of this rail's payments outright: it cannot settle as
   * signed (createAgentpayFetch's REFUSED_OUTRIGHT, for the rail's schemes).
   */
  readonly refusedOutright: ReadonlySet<string>;
  /**
   * The unix second from which the payment a PAYMENT-SIGNATURE `header` holds, signed at
   * `signedAtSecs`, can no longer settle; undefined for one that may settle any time, or one it
   * cannot read.
   */
  settlesUntil(header: string, signedAtSecs: number): number | undefined;
}
