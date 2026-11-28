import {
  ADDR,
  AgentpayError,
  appDataOf,
  BASE,
  CALIBUR_ABI,
  ErrorCode,
  laneOf,
  MAX_VALID_TO_SECONDS,
  MIN_HEADROOM_SECS,
  type PayIntent,
  SignedPaymentSchema,
  toWire,
  ZERO_ADDRESS,
} from '@agentpay/core';
import type {
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeClientHooks,
  SchemeNetworkClient,
} from '@x402/core/types';
import { PAYMENT_IDENTIFIER } from '@x402/extensions/payment-identifier';
import { type Address, type Client, erc20Abi, getAddress, isAddress, isAddressEqual } from 'viem';
import { getBlock, readContract } from 'viem/actions';
import { payerDelegation } from '../delegate.ts';
import { GAS_HEADROOM_BPS, VALID_FOR_SECONDS } from '../pay.ts';
import { type ExactOutQuote, quoteExactOut } from '../route.ts';
import { signPayment } from '../sign.ts';
import type { AgentSigner } from '../signers/types.ts';
import { InsufficientFundsError, paymentIdOf } from './common.ts';

export const AGENTPAY_SWAP_SCHEME = 'agentpay-swap';

/** The 402 `extra` of an agentpay-swap accept, as the payee's resource server emits it. */
export interface AgentpaySwapExtra {
  /** The 7702 delegate the payee compiles for; v1 is Calibur only. */
  delegate: Address;
  /** The payee's relayer: the only address the signed batch lets submit it (rule 5); not address(0). */
  executor: Address;
  /** The Calibur nonce lane is `laneOf(payTo, laneIndex)`. */
  laneIndex: bigint;
  /** What the payee will route from, in its order of preference. */
  sellTokens: Address[];
  /** The payee's `validTo` window, at most core's MAX_VALID_TO_SECONDS. */
  maxValidToSeconds: number;
  /** The gas part of `amount`, USDC units, as the payee quoted it; 0 from one that does not say. */
  gasUsdc: bigint;
}

/** Reads and checks an agentpay-swap accept's `extra`; anything malformed throws before a quote. */
export function agentpaySwapExtra(requirements: PaymentRequirements): AgentpaySwapExtra {
  if (requirements.scheme !== AGENTPAY_SWAP_SCHEME) {
    throw new TypeError(
      `requirements are for scheme ${requirements.scheme}, not ${AGENTPAY_SWAP_SCHEME}`,
    );
  }
  const extra = requirements.extra ?? {};
  const address = (name: string, value: unknown): Address => {
    if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
      throw new TypeError(`agentpay-swap extra.${name} ${JSON.stringify(value)} is not an address`);
    }
    return getAddress(value);
  };
  const delegate = address('delegate', extra.delegate ?? ADDR.CALIBUR);
  if (!isAddressEqual(delegate, ADDR.CALIBUR)) {
    throw new AgentpayError(
      ErrorCode.DELEGATE_NOT_SUPPORTED,
      `the payee compiles for delegate ${delegate}; agentpay v1 signs for Calibur only`,
    );
  }
  const laneIndex = extra.laneIndex ?? '0';
  if (typeof laneIndex !== 'string' || !/^(0|[1-9]\d*)$/.test(laneIndex)) {
    throw new TypeError(
      `agentpay-swap extra.laneIndex ${JSON.stringify(laneIndex)} is not decimal`,
    );
  }
  if (!Array.isArray(extra.sellTokens) || extra.sellTokens.length === 0) {
    throw new TypeError('agentpay-swap extra.sellTokens is not a non-empty address list');
  }
  // Rule 5 from one source: the 402 alone names the executor, so all a payer can refuse here is
  // address(0), whose batch anyone may submit.
  const executor = address('executor', extra.executor);
  if (isAddressEqual(executor, ZERO_ADDRESS)) {
    throw new AgentpayError(
      ErrorCode.EXECUTOR_NOT_PAYEE,
      'agentpay-swap extra.executor is address(0): anyone could submit the batch',
    );
  }
  const validFor = extra.maxValidToSeconds ?? MAX_VALID_TO_SECONDS;
  if (
    typeof validFor !== 'number' ||
    !Number.isInteger(validFor) ||
    validFor <= MIN_HEADROOM_SECS
  ) {
    throw new TypeError(
      `agentpay-swap extra.maxValidToSeconds ${JSON.stringify(validFor)} leaves no ${MIN_HEADROOM_SECS} s of headroom`,
    );
  }
  const gasUsdc = extra.gasUsdc ?? '0';
  if (typeof gasUsdc !== 'string' || !/^(0|[1-9]\d*)$/.test(gasUsdc)) {
    throw new TypeError(
      `agentpay-swap extra.gasUsdc ${JSON.stringify(gasUsdc)} is not decimal USDC units`,
    );
  }
  return {
    delegate,
    executor,
    laneIndex: BigInt(laneIndex),
    sellTokens: extra.sellTokens.map((token, i) => address(`sellTokens[${i}]`, token)),
    maxValidToSeconds: Math.min(validFor, MAX_VALID_TO_SECONDS),
    gasUsdc: BigInt(gasUsdc),
  };
}

/**
 * What an agentpay-swap payer offers for a 402, in its asset's units: `amount` plus
 * GAS_HEADROOM_BPS of its gas part (`extra.gasUsdc`), rounded up. The payee prices gas again when
 * the paid request arrives and takes any offer that covers that quote, so a gas rise in between
 * does not challenge again. The receiver gets exactly this: it is the intent's buyAmount and the
 * payload's `accepted.amount`.
 */
export function agentpaySwapOffer(
  requirements: PaymentRequirements,
  extra: AgentpaySwapExtra = agentpaySwapExtra(requirements),
): bigint {
  if (!/^[1-9]\d*$/.test(requirements.amount)) {
    throw new TypeError(`requirements.amount ${requirements.amount} is not a positive integer`);
  }
  const amount = BigInt(requirements.amount);
  // A part of the amount: a payee cannot buy itself more than GAS_HEADROOM_BPS of the amount.
  if (extra.gasUsdc > amount) {
    throw new TypeError(
      `agentpay-swap extra.gasUsdc ${extra.gasUsdc} is more than the amount ${amount} it is part of`,
    );
  }
  return amount + (extra.gasUsdc * BigInt(GAS_HEADROOM_BPS) + 9_999n) / 10_000n;
}

export interface AgentpaySwapClientSchemeOptions {
  /** A Base RPC (or a Base fork): code, nonce, getSeq, balances and the quote are read here. */
  client: Client;
  signer: AgentSigner;
  /**
   * The tokens this payer will sell, in its order of preference; only those the payee also lists
   * are tried. Default WETH.
   */
  sellTokens?: readonly Address[];
  /** Per sell token, a ceiling on `sellAmountMax`: a quote above it throws BUDGET_EXCEEDED. */
  maxSellAmounts?: Readonly<Record<Address, bigint>>;
  /** Default 50. */
  slippageBps?: number;
  /** Unix seconds. Default: max(wall clock, latest block time), the clock serve verifies with. */
  now?: () => number | Promise<number>;
}

/**
 * The x402 client side of `agentpay-swap`: the payload is a SignedPayment (wire form) paying
 * exactly agentpaySwapOffer(requirements) (`amount` plus headroom on its gas part, within the
 * x402 per-payment cap) of `requirements.asset` to `payTo`, swapped from a sell token the payer
 * holds, in a Calibur batch only `extra.executor` may submit. The payment-identifier comes from
 * the 402's extensions (createAgentpayFetch puts it there) and is bound into `appData`.
 *
 * Two payments on one lane must not be in flight together (they would share a seq): the caller
 * serializes them, as createAgentpayFetch does per payee.
 */
export class AgentpaySwapClientScheme implements SchemeNetworkClient {
  readonly scheme: typeof AGENTPAY_SWAP_SCHEME = AGENTPAY_SWAP_SCHEME;
  /**
   * x402Client sets the payload's `accepted` to the 402's requirements once createPaymentPayload
   * returns. The offer is above their `amount` by its headroom, so `accepted.amount` becomes what
   * the intent buys: serve matches the paid request on it, and the relayer holds buyAmount to it.
   */
  readonly schemeHooks: SchemeClientHooks = {
    onAfterPaymentCreation: async ({ paymentPayload }) => {
      if (paymentPayload.accepted.scheme !== AGENTPAY_SWAP_SCHEME) return;
      const { intent } = paymentPayload.payload as { intent?: { buyAmount?: unknown } };
      if (typeof intent?.buyAmount !== 'string') return;
      paymentPayload.accepted = { ...paymentPayload.accepted, amount: intent.buyAmount };
    },
  };
  private readonly options: AgentpaySwapClientSchemeOptions;

  constructor(options: AgentpaySwapClientSchemeOptions) {
    this.options = options;
  }

  async createPaymentPayload(
    x402Version: number,
    requirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    if (requirements.network !== BASE.caip2) {
      throw new TypeError(`requirements are for ${requirements.network}, not ${BASE.caip2}`);
    }
    const extra = agentpaySwapExtra(requirements);
    const buyAmount = withinCap(
      agentpaySwapOffer(requirements, extra),
      BigInt(requirements.amount),
      context?.maxAmountPerPayment,
    );
    const paymentId = paymentIdOf(context?.extensions);
    if (paymentId === undefined) {
      throw new TypeError('agentpay-swap needs the payment-identifier in the 402 extensions');
    }
    const { client, signer } = this.options;
    const payer = getAddress(signer.address);
    const receiver = getAddress(requirements.payTo);
    const buyToken = getAddress(requirements.asset);
    const lane = laneOf(receiver, extra.laneIndex);

    // Rule 3 first: a foreign delegation or contract code throws before anything is quoted.
    const { authorization, delegate } = await payerDelegation(client, signer);
    const { sellToken, quote } = await this.fundedQuote(extra, payer, buyToken, buyAmount);
    const seq =
      authorization !== undefined
        ? 0n
        : await readContract(client, {
            address: payer,
            abi: CALIBUR_ABI,
            functionName: 'getSeq',
            args: [lane],
          });
    const now = await (this.options.now ?? (() => chainNow(client)))();
    const intent: PayIntent = {
      v: 2,
      chainId: BASE.id,
      payer,
      receiver,
      buyToken,
      buyAmount,
      sellToken,
      sellAmountMax: quote.sellAmountMax,
      validTo: now + Math.min(VALID_FOR_SECONDS, extra.maxValidToSeconds),
      lane,
      seq,
      appData: appDataOf(paymentId),
    };
    // extra.executor is the only source (no second one to hold it to): signPayment's rule 5 check
    // refuses address(0) again and nothing more.
    const payment = await signPayment(intent, quote.route, extra.executor, {
      signer,
      paymentId,
      payeeExecutor: extra.executor,
      delegate,
      ...(authorization === undefined ? {} : { authorization }),
    });
    return {
      x402Version,
      payload: toWire(SignedPaymentSchema, payment) as unknown as Record<string, unknown>,
      extensions: { [PAYMENT_IDENTIFIER]: { info: { id: paymentId } } },
    };
  }

  /** The first sell token (payer's order, payee-accepted) whose balance covers its quote. */
  private async fundedQuote(
    extra: AgentpaySwapExtra,
    payer: Address,
    buyToken: Address,
    buyAmount: bigint,
  ): Promise<{ sellToken: Address; quote: ExactOutQuote }> {
    const { client, slippageBps, maxSellAmounts } = this.options;
    const wanted = (this.options.sellTokens ?? [ADDR.WETH]).map((token) => getAddress(token));
    const candidates = wanted.filter((token) =>
      extra.sellTokens.some((offered) => isAddressEqual(offered, token)),
    );
    if (candidates.length === 0) {
      throw new TypeError(
        `the payee sells from ${extra.sellTokens.join(', ')}; this payer sells only ${wanted.join(', ')}`,
      );
    }
    let short: InsufficientFundsError | undefined;
    for (const sellToken of candidates) {
      const held = await readContract(client, {
        address: sellToken,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [payer],
      });
      if (held === 0n) {
        short ??= new InsufficientFundsError(`${payer} holds no ${sellToken}`, {
          amount: buyAmount,
          asset: sellToken,
          held,
        });
        continue;
      }
      const quote = await quoteExactOut({
        client,
        sellToken,
        buyToken,
        buyAmount,
        ...(slippageBps === undefined ? {} : { slippageBps }),
      });
      const cap = capOf(maxSellAmounts, sellToken);
      if (cap !== undefined && quote.sellAmountMax > cap) {
        throw new AgentpayError(
          ErrorCode.BUDGET_EXCEEDED,
          `${buyAmount} of ${buyToken} needs up to ${quote.sellAmountMax} of ${sellToken}, above its cap ${cap}`,
        );
      }
      if (held >= quote.sellAmountMax) return { sellToken, quote };
      short = new InsufficientFundsError(
        `${buyAmount} of ${buyToken} needs up to ${quote.sellAmountMax} of ${sellToken}; ${payer} holds ${held}`,
        { amount: quote.sellAmountMax, asset: sellToken, held },
      );
    }
    throw short as InsufficientFundsError;
  }
}

/** The headroom never lifts an offer above the x402 client's per-payment cap; the amount stays. */
function withinCap(offer: bigint, amount: bigint, cap: string | undefined): bigint {
  if (cap === undefined || !/^\d+$/.test(cap) || BigInt(cap) >= offer) return offer;
  return BigInt(cap) > amount ? BigInt(cap) : amount;
}

function capOf(
  caps: Readonly<Record<Address, bigint>> | undefined,
  token: Address,
): bigint | undefined {
  if (caps === undefined) return undefined;
  for (const [key, cap] of Object.entries(caps)) {
    if (isAddress(key, { strict: false }) && isAddressEqual(key, token)) return cap;
  }
  return undefined;
}

/** Serve's verify clock: the later of the wall clock and the latest block (a warped fork). */
async function chainNow(client: Client): Promise<number> {
  const block = await getBlock(client, { blockTag: 'latest' });
  return Math.max(Math.floor(Date.now() / 1000), Number(block.timestamp));
}
