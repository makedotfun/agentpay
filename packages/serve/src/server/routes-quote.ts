import {
  ADDR,
  type AgentpayQuote,
  AgentpayQuoteSchema,
  DEFAULT_DELEGATE,
  type FeeSchedule,
  feeFor,
  laneOf,
  type QuoteFee,
  toWire,
} from '@agentpay/core';
import { quoteExactOut } from '@agentpay/sdk';
import { type Request, type RequestHandler, type Response, Router } from 'express';
import { type Address, type Client, getAddress, isAddress, isAddressEqual } from 'viem';
import { InvalidPaymentError, MAX_VALID_TO_SECONDS, MIN_HEADROOM_SECS } from '../relayer/verify.ts';
import { sendError } from './routes-pay.ts';

// GET /agentpay/v1/quote?receiver&buyAmount&sellToken: what paying `receiver` exactly buyAmount
// USDC through this payee's relayer costs now. Mounted only on a payee in relay mode. The
// route is the SDK's own exact-out quote for buyAmount + fee; the fee is feeFor(buyAmount, the
// schedule, the relayer's live gas in USDC), and none at all for the payee's own receiver. A
// payer then signs and POSTs to /agentpay/v1/pay. Errors cross the wire as `{ code, detail }`.

export const QUOTE_PATH = '/agentpay/v1/quote';

export interface QuoteRoutesOptions {
  client: Client;
  /** The payee's own receiver: paying it carries no fee. */
  receiver: Address;
  /** The relayer a quoted batch must be bound to. */
  executor: Address;
  fee: FeeSchedule;
  /** The relayer's gas for one settlement right now, in USDC units. */
  gasUsdc: () => Promise<bigint>;
  /** Default MIN_HEADROOM_SECS. */
  minHeadroomSecs?: number;
  /** Default MAX_VALID_TO_SECONDS. */
  maxValidToSeconds?: number;
  /** Sees each unexpected (non-AgentpayError) failure; the client only gets a bare 500. */
  onError?: (error: unknown) => void;
  /** Runs ahead of the quote (serve's per-IP rateLimiter); none by default. */
  limiter?: RequestHandler;
}

interface QuoteQuery {
  receiver: Address;
  buyAmount: bigint;
  sellToken: Address;
}

/** The three query parameters, each once; anything else malformed is INVALID_PAYMENT. */
function parseQuery(query: Request['query']): QuoteQuery {
  const one = (name: string): string => {
    const value = query[name];
    if (typeof value !== 'string' || value === '') {
      throw new InvalidPaymentError(`query parameter ${name} is required, once`);
    }
    return value;
  };
  const address = (name: string): Address => {
    const value = one(name);
    if (!isAddress(value, { strict: false })) {
      throw new InvalidPaymentError(`${name} ${value} is not an address`);
    }
    return getAddress(value);
  };
  const receiver = address('receiver');
  const sellToken = address('sellToken');
  const amount = one('buyAmount');
  // uint256 USDC units, above 0.
  if (!/^[1-9]\d{0,77}$/.test(amount) || BigInt(amount) >= 1n << 256n) {
    throw new InvalidPaymentError(`buyAmount ${amount} is not a positive integer of USDC units`);
  }
  return { receiver, buyAmount: BigInt(amount), sellToken };
}

/** The quote route as an express Router, mounted by serve() in relay mode (relayThirdParty). */
export function quoteRoutes(options: QuoteRoutesOptions): Router {
  const router = Router();
  const validToWindow = {
    minHeadroomSeconds: options.minHeadroomSecs ?? MIN_HEADROOM_SECS,
    maxSeconds: options.maxValidToSeconds ?? MAX_VALID_TO_SECONDS,
  };

  // Registered first, so it runs ahead of the quote.
  if (options.limiter !== undefined) router.get(QUOTE_PATH, options.limiter);

  router.get(QUOTE_PATH, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { receiver, buyAmount, sellToken } = parseQuery(req.query);
      let fee: QuoteFee | undefined;
      if (!isAddressEqual(receiver, options.receiver)) {
        const gasUsdc = await options.gasUsdc();
        fee = { to: options.fee.to, amount: feeFor(buyAmount, options.fee, gasUsdc), gasUsdc };
      }
      const exactOut = await quoteExactOut({
        client: options.client,
        sellToken,
        buyToken: ADDR.USDC,
        buyAmount: buyAmount + (fee?.amount ?? 0n),
      });
      const quote: AgentpayQuote = {
        route: exactOut.route,
        sellAmountMax: exactOut.sellAmountMax,
        ...(fee === undefined ? {} : { fee }),
        executor: options.executor,
        delegate: DEFAULT_DELEGATE,
        lane: laneOf(receiver),
        validToWindow,
      };
      res.json(toWire(AgentpayQuoteSchema, quote));
    } catch (error) {
      sendError(res, error, options);
    }
  });

  return router;
}
