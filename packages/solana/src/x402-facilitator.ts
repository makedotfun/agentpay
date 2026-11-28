import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types';
import { type ExactSvmSchemeOptions, type FacilitatorSvmSigner, SettlementCache } from '@x402/svm';
import { ExactSvmScheme } from '@x402/svm/exact/facilitator';
import type { ChainReader } from './gate/types.ts';
import {
  createExactSvmSettler,
  createSponsoredRentLedger,
  type ExactSvmSettler,
  type LandingOptions,
  type SponsoredRentLedger,
} from './x402/settle.ts';
import {
  DEFAULT_MAX_COMPUTE_UNITS,
  DEFAULT_MAX_PRICE_MICROLAMPORTS,
  type ExactSvmVerdict,
  type ExactSvmVerifyConfig,
  extendedPathFor,
  MAX_SPLITS_LIMIT,
  verifyExactSvmPayment,
} from './x402/verify.ts';

/**
 * `@agentpay/solana/x402-facilitator`: `ExtendedExactSvmScheme`, the x402 facilitator scheme for
 * `exact` on Solana. It wraps `@x402/svm` 2.32.0's `ExactSvmScheme`, which refuses
 * a recipient account creation and splits: a payment with neither (no `extra.splits`, no
 * Associated Token program in the wire) goes to the stock scheme unchanged; one with either is
 * verified and settled here, by the spec's sections 5.4, 5.5 and 5.7 (`x402/verify.ts`,
 * `x402/settle.ts`). Register it on an `x402Facilitator` where the stock scheme would go.
 *
 * `getSupported` advertises `maxSplits` and `ataCreationSponsored` beside the stock `feePayer`
 * and `transactionVersions`, both always present: absent, the spec reads no support. Values
 * cross to `@x402/svm` as plain strings and the stock scheme's own options, never as a program
 * client's object (it carries its own, older, `@solana-program/*`).
 *
 * The sponsored-rent ledger is published here too: a facilitator builds one (or injects a shared
 * one) and hands it to the scheme as `rentLedger`. So is `sendRefusedByNode`, the one set of node
 * refusals that prove a sent transaction cannot land as signed, for a signer that wraps its own
 * `sendTransaction` (`@agentpay/serve`'s facilitator releases a send on exactly what settle does).
 */

export {
  createSponsoredRentLedger,
  type LandingOptions,
  SPONSORED_RENT_WINDOW_MS,
  type SponsoredRentLedger,
  type SponsoredRentLedgerOptions,
  sendRefusedByNode,
} from './x402/settle.ts';

export interface ExtendedExactSvmOptions {
  /** The chain reader verification uses, or one per network. */
  reader: ChainReader | ((network: string) => ChainReader);
  /** Splits accepted per payment, 0 to 8; default 0. */
  maxSplits?: number;
  /** Whether the fee payer funds account creation for marked recipients; default false. */
  ataCreationSponsored?: boolean;
  /** Accepted message versions; default `[0, 1]`, as the stock scheme's. */
  transactionVersions?: readonly (0 | 1)[];
  /** Default 400 000. */
  maxComputeUnits?: number;
  /** Micro-lamports per compute unit; default 5 000 000. */
  maxPriorityFeeMicroLamports?: number;
  /** Shared with the stock scheme; one is made when absent. */
  settlementCache?: SettlementCache;
  /** Sponsored creations of the last 24 h; an in-memory one is made when absent. */
  rentLedger?: SponsoredRentLedger;
  /** How settle looks for the confirmed transaction. */
  landing?: LandingOptions;
  /** The stock scheme's other options (smart wallets, allowlists, the pending store). */
  stock?: Omit<
    ExactSvmSchemeOptions,
    'transactionVersions' | 'maxComputeUnits' | 'maxPriorityFeeMicroLamports'
  >;
}

export class ExtendedExactSvmScheme implements SchemeNetworkFacilitator {
  readonly scheme: 'exact' = 'exact';
  readonly caipFamily: 'solana:*' = 'solana:*';
  readonly maxSplits: number;
  readonly ataCreationSponsored: boolean;

  private readonly signer: FacilitatorSvmSigner;
  private readonly stock: ExactSvmScheme;
  private readonly readerFor: (network: string) => ChainReader;
  private readonly ledger: SponsoredRentLedger;
  private readonly config: Omit<ExactSvmVerifyConfig, 'feePayers' | 'rentRemembered'>;
  private readonly settler: ExactSvmSettler;

  constructor(signer: FacilitatorSvmSigner, options: ExtendedExactSvmOptions) {
    const maxSplits = options.maxSplits ?? 0;
    if (!Number.isInteger(maxSplits) || maxSplits < 0 || maxSplits > MAX_SPLITS_LIMIT) {
      throw new RangeError(`maxSplits must be an integer from 0 to ${MAX_SPLITS_LIMIT}`);
    }
    const transactionVersions = options.transactionVersions ?? [0, 1];
    const maxComputeUnits = options.maxComputeUnits ?? DEFAULT_MAX_COMPUTE_UNITS;
    const maxPriceMicroLamports =
      options.maxPriorityFeeMicroLamports ?? DEFAULT_MAX_PRICE_MICROLAMPORTS;
    const cache = options.settlementCache ?? new SettlementCache();
    this.signer = signer;
    this.maxSplits = maxSplits;
    this.ataCreationSponsored = options.ataCreationSponsored ?? false;
    this.stock = new ExactSvmScheme(signer, cache, {
      ...options.stock,
      transactionVersions,
      maxComputeUnits,
      maxPriorityFeeMicroLamports: maxPriceMicroLamports,
    });
    const reader = options.reader;
    this.readerFor = typeof reader === 'function' ? reader : () => reader;
    this.ledger = options.rentLedger ?? createSponsoredRentLedger();
    this.config = {
      maxSplits,
      ataCreationSponsored: this.ataCreationSponsored,
      transactionVersions,
      maxComputeUnits,
      maxPriceMicroLamports,
    };
    this.settler = createExactSvmSettler({
      signer,
      reader: this.readerFor,
      verify: (payload, requirements) => this.verdict(payload, requirements),
      cache,
      ledger: this.ledger,
      ...(options.landing ? { landing: options.landing } : {}),
    });
  }

  getExtra(network: Network): Record<string, unknown> | undefined {
    return {
      ...this.stock.getExtra(network),
      maxSplits: this.maxSplits,
      ataCreationSponsored: this.ataCreationSponsored,
    };
  }

  getSigners(network: string): string[] {
    return this.stock.getSigners(network);
  }

  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    _context?: FacilitatorContext,
  ): Promise<VerifyResponse> {
    if (!extendedPathFor(payload, requirements)) return this.stock.verify(payload, requirements);
    const verdict = await this.verdict(payload, requirements);
    return verdict.ok
      ? { isValid: true, payer: verdict.payer }
      : {
          isValid: false,
          invalidReason: verdict.reason,
          invalidMessage: verdict.why,
          payer: verdict.payer,
        };
  }

  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    _context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    if (!extendedPathFor(payload, requirements)) return this.stock.settle(payload, requirements);
    return this.settler.settle(payload, requirements);
  }

  /** The full verification of a payment this scheme handles itself. */
  private verdict(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<ExactSvmVerdict> {
    return verifyExactSvmPayment(payload, requirements, this.readerFor(requirements.network), {
      ...this.config,
      feePayers: this.signer.getAddresses().map(String),
      rentRemembered: (owner, mint) => this.ledger.remembered(owner, mint),
    });
  }
}
