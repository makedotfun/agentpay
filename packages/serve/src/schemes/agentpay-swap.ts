import {
  ADDR,
  AgentpayError,
  DEFAULT_DELEGATE,
  ErrorCode,
  RelayReceiptSchema,
  toWire,
} from '@agentpay/core';
import { SDK_DEFAULT_ASSET_TRANSFER_METHOD, type x402ResourceServer } from '@x402/core/server';
import type {
  AssetAmount,
  Network,
  PaymentFlowConfig,
  PaymentPayload,
  PaymentRequirements,
  Price,
  SchemeNetworkFacilitator,
  SchemeNetworkServer,
  SettleResponse,
  SupportedKind,
  VerifyResponse,
} from '@x402/core/types';
import { extractPaymentIdentifier } from '@x402/extensions/payment-identifier';
import { type Address, isAddress, isAddressEqual } from 'viem';
import { SettlementError } from '../relayer/broadcast.ts';
import type { Relayer } from '../relayer/relayer.ts';
import { InvalidPaymentError, type VerifiedPayment } from '../relayer/verify.ts';

// agentpay-swap: the payer pays in whatever it holds; a Calibur batch it signed swaps to USDC
// and lands exactly `amount` at payTo, relayed by the payee's executor. The payload is a
// SignedPayment's wire form. The server half prices and describes it in the 402; the
// facilitator half is the relayer's verify (steps 1-8) and settle (10-12). The reservation
// (step 9) is the caller's: serve's flow reserves the payment id between the two.

export const AGENTPAY_SWAP = 'agentpay-swap';

/** What an agentpay-swap 402 tells the payer's SDK beside amount, asset and payTo. */
export interface AgentpaySwapExtra {
  [key: string]: unknown;
  delegate: Address;
  executor: Address;
  laneIndex: string;
  sellTokens: Address[];
  maxValidToSeconds: number;
  priceIncludesGas: true;
  /**
   * The gas part of `amount`, USDC units, as quoted for this 402. The payer's SDK offers headroom
   * on it, so the paid retry still covers the quote when gas rises in between. Absent from a 402
   * priced by hand (an AssetAmount without it, or money).
   */
  gasUsdc?: string;
}

export interface AgentpaySwapServerOptions {
  executor: Address;
  /** The furthest validTo the relayer accepts; the payer's SDK signs within it. */
  maxValidToSeconds: number;
}

const USDC_DECIMALS = 6;

/** USDC units from dollars ('$0.01', '0.01' or 0.01), at most 6 decimals. */
function usdcFromMoney(money: string | number): bigint {
  const text = typeof money === 'number' ? money.toFixed(USDC_DECIMALS) : money.replace(/^\$/, '');
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) throw new Error(`agentpay-swap: cannot price ${String(money)} in USDC`);
  const [, whole = '0', frac = ''] = match;
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(frac.padEnd(USDC_DECIMALS, '0'));
}

export class AgentpaySwapServerScheme implements SchemeNetworkServer {
  readonly scheme: string = AGENTPAY_SWAP;
  readonly defaultAssetTransferMethod: string = SDK_DEFAULT_ASSET_TRANSFER_METHOD;
  // Verify before the handler; serve's flow settles before it too (settle-before-serve).
  readonly paymentFlows: Readonly<Record<string, PaymentFlowConfig>> = {
    [SDK_DEFAULT_ASSET_TRANSFER_METHOD]: { supported: ['authorization'], default: 'authorization' },
  };
  // Moves with gas: a payment signed against an earlier 402 still matches the paid request's.
  readonly dynamicExtraFields: string[] = ['gasUsdc'];
  private readonly extra: AgentpaySwapExtra;

  constructor(options: AgentpaySwapServerOptions) {
    this.extra = {
      delegate: DEFAULT_DELEGATE,
      executor: options.executor,
      laneIndex: '0',
      sellTokens: [ADDR.WETH],
      maxValidToSeconds: options.maxValidToSeconds,
      priceIncludesGas: true,
    };
  }

  /**
   * The 402 amount is USDC: an AssetAmount in USDC passes through with its extra (serve's price
   * puts `gasUsdc` there), money is read as dollars.
   */
  async parsePrice(price: Price, _network: Network): Promise<AssetAmount> {
    if (typeof price === 'object') {
      if (!isAddress(price.asset, { strict: false }) || !isAddressEqual(price.asset, ADDR.USDC)) {
        throw new Error(`agentpay-swap settles in USDC, not ${price.asset}`);
      }
      return price.extra === undefined
        ? { asset: ADDR.USDC, amount: price.amount }
        : { asset: ADDR.USDC, amount: price.amount, extra: price.extra };
    }
    return { asset: ADDR.USDC, amount: usdcFromMoney(price).toString() };
  }

  async enhancePaymentRequirements(
    requirements: PaymentRequirements,
    _supportedKind: SupportedKind,
    _facilitatorExtensions: string[],
  ): Promise<PaymentRequirements> {
    return { ...requirements, extra: { ...requirements.extra, ...this.extra } };
  }
}

/**
 * Lets a 402 outlive a dead quote. An agentpay-swap option whose price cannot be computed (the
 * RPC, the gas oracle or QuoterV2 down) is left out of the accepts, so a payer can still pay
 * with exact or batch-settlement; the route fails only when no option is left. onError hears
 * the first failure of an outage, not every 402 while it lasts.
 */
export function omitUnpricedSwap(
  server: x402ResourceServer,
  onError: (error: unknown) => void,
): void {
  const build = server.buildPaymentRequirementsFromOptions.bind(server);
  let quoting = true;
  server.buildPaymentRequirementsFromOptions = async (options, context) => {
    const built: PaymentRequirements[] = [];
    let unpriced: { error: unknown } | undefined;
    for (const option of options) {
      if (option.scheme !== AGENTPAY_SWAP) {
        built.push(...(await build([option], context)));
        continue;
      }
      try {
        built.push(...(await build([option], context)));
        quoting = true;
      } catch (error) {
        unpriced = { error };
      }
    }
    if (unpriced === undefined) return built;
    if (built.length === 0) throw unpriced.error;
    if (quoting) {
      quoting = false;
      onError(
        new Error('agentpay-swap left out of the 402: its price could not be computed', {
          cause: unpriced.error,
        }),
      );
    }
    return built;
  };
}

function payerOf(payload: PaymentPayload): string | undefined {
  const intent = (payload.payload as { intent?: { payer?: unknown } }).intent;
  return typeof intent?.payer === 'string' ? intent.payer : undefined;
}

export class AgentpaySwapFacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme: string = AGENTPAY_SWAP;
  readonly caipFamily: string = 'eip155:*';
  private readonly relayer: Relayer;

  constructor(relayer: Relayer) {
    this.relayer = relayer;
  }

  getExtra(_network: Network): Record<string, unknown> | undefined {
    return undefined;
  }

  getSigners(_network: string): string[] {
    return [this.relayer.executor];
  }

  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    try {
      const verified = await this.verified(payload, requirements);
      return { isValid: true, payer: verified.payment.intent.payer };
    } catch (error) {
      if (!(error instanceof AgentpayError)) throw error;
      return {
        isValid: false,
        invalidReason: error.code,
        invalidMessage: error.detail,
        payer: payerOf(payload),
      };
    }
  }

  /**
   * Verifies again (state may have moved since verify) and relays. A refusal or a final failure
   * comes back as an unsuccessful SettleResponse. Two outcomes throw, so the caller can tell them
   * apart: a SettlementError that is not final (the tx may still land: keep the id reserved) and
   * DuplicatePendingError (another payment id is settling the same signed batch).
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const failed = (error: AgentpayError, transaction = ''): SettleResponse => ({
      success: false,
      errorReason: error.code,
      errorMessage: error.detail,
      payer: payerOf(payload),
      transaction,
      network: requirements.network,
    });
    let verified: VerifiedPayment;
    try {
      verified = await this.verified(payload, requirements);
    } catch (error) {
      if (error instanceof AgentpayError) return failed(error);
      throw error;
    }
    try {
      const receipt = await this.relayer.settle(verified);
      return {
        success: true,
        payer: verified.payment.intent.payer,
        transaction: receipt.txHash,
        network: requirements.network,
        amount: receipt.received.toString(),
        extra: { receipt: toWire(RelayReceiptSchema, receipt) },
      };
    } catch (error) {
      if (error instanceof SettlementError && error.final) return failed(error, error.txHash);
      throw error;
    }
  }

  private async verified(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifiedPayment> {
    if (requirements.scheme !== AGENTPAY_SWAP) {
      throw new InvalidPaymentError(`requirements are for ${requirements.scheme}`);
    }
    if (
      !isAddress(requirements.asset, { strict: false }) ||
      !isAddressEqual(requirements.asset, ADDR.USDC)
    ) {
      throw new InvalidPaymentError(`requirements ask for ${requirements.asset}, not USDC`);
    }
    if (
      !isAddress(requirements.payTo, { strict: false }) ||
      !isAddressEqual(requirements.payTo, this.relayer.receiver)
    ) {
      throw new AgentpayError(
        ErrorCode.EXECUTOR_NOT_PAYEE,
        `requirements pay ${requirements.payTo}; this executor relays for ${this.relayer.receiver}`,
      );
    }
    if (!/^\d+$/.test(requirements.amount)) {
      throw new InvalidPaymentError(`requirements amount ${requirements.amount} is not USDC units`);
    }
    const verified = await this.relayer.verify(payload.payload, {
      amount: BigInt(requirements.amount),
    });
    // The signed intent commits to its payment id (appData): the x402 one must be the same.
    const id = extractPaymentIdentifier(payload, false);
    if (id !== null && id !== verified.payment.paymentId) {
      throw new InvalidPaymentError(
        `payment-identifier ${id} differs from the signed payment's ${verified.payment.paymentId}`,
      );
    }
    return verified;
  }
}
