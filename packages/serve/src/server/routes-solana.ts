import { type Request, type RequestHandler, type Response, Router } from 'express';
import { InvalidPaymentError } from '../relayer/verify.ts';
import type { SolanaRelay, SolanaRelayQuote } from '../svm/relay.ts';
import { jsonBody } from './json-body.ts';
import { sendError } from './routes-pay.ts';

// Relay mode's Solana routes, mounted by serve() only with relayThirdParty and a `solana` block:
// GET /agentpay/v1/solana/quote?to&amount prices a 0-SOL USDC send (the fee schedule, plus the
// rent of a recipient account the relayer creates), and POST /agentpay/v1/solana/pay
// { transaction, paymentId } lands the payer-signed send with the relayer as fee payer and
// answers its receipt, once per payment id. Errors cross the wire as `{ code, detail }`.

export const SOLANA_QUOTE_PATH = '/agentpay/v1/solana/quote';
export const SOLANA_PAY_PATH = '/agentpay/v1/solana/pay';

/** A version 1 wire's base64 (at most 5464 characters) and a payment id, with room. */
const BODY_LIMIT = '16kb';

export interface SolanaRoutesOptions {
  /** Sees each unexpected (non-AgentpayError) failure; the client only gets a bare 500. */
  onError?: (error: unknown) => void;
  /** Runs ahead of both routes (serve's per-IP rateLimiter); none by default. */
  limiter?: RequestHandler;
}

/** The quote's JSON: every amount and height a decimal string. */
export interface SolanaRelayQuoteWire {
  network: string;
  asset: string;
  to: string;
  toTokenAccount: string;
  amount: string;
  fee: string;
  rent: string;
  createAccount: boolean;
  feeTo: string;
  feeToTokenAccount: string;
  feePayer: string;
  blockhash: string;
  lastValidBlockHeight: string;
  /** The highest compute unit limit the send may set. */
  maxComputeUnits: number;
  /** The highest compute unit price, micro-lamports a unit, the send may set. */
  maxPriorityFeeMicroLamports: number;
  /** Where the signed send goes; its memo is the payment id it is posted with. */
  payEndpoint: string;
}

export function solanaQuoteWire(quote: SolanaRelayQuote): SolanaRelayQuoteWire {
  return {
    network: quote.network,
    asset: quote.asset,
    to: quote.to,
    toTokenAccount: quote.toTokenAccount,
    amount: quote.amount.toString(),
    fee: quote.fee.toString(),
    rent: quote.rent.toString(),
    createAccount: quote.createAccount,
    feeTo: quote.feeTo,
    feeToTokenAccount: quote.feeToTokenAccount,
    feePayer: quote.feePayer,
    blockhash: quote.blockhash,
    lastValidBlockHeight: quote.lastValidBlockHeight.toString(),
    maxComputeUnits: quote.maxComputeUnits,
    maxPriorityFeeMicroLamports: quote.maxPriorityFeeMicroLamports,
    payEndpoint: SOLANA_PAY_PATH,
  };
}

/** A query parameter given once; anything else is INVALID_PAYMENT. */
function one(query: Request['query'], name: string): string {
  const value = query[name];
  if (typeof value !== 'string' || value === '') {
    throw new InvalidPaymentError(`query parameter ${name} is required, once`);
  }
  return value;
}

/** The two Solana relay routes as an express Router, mounted by serve() in relay mode. */
export function solanaRoutes(relay: SolanaRelay, options: SolanaRoutesOptions = {}): Router {
  const router = Router();
  // Registered first, so they run ahead of the quote and of the body parser.
  if (options.limiter !== undefined) {
    router.get(SOLANA_QUOTE_PATH, options.limiter);
    router.post(SOLANA_PAY_PATH, options.limiter);
  }

  router.get(SOLANA_QUOTE_PATH, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const quote = await relay.quote(one(req.query, 'to'), one(req.query, 'amount'));
      res.json(solanaQuoteWire(quote));
    } catch (error) {
      sendError(res, error, options);
    }
  });

  router.post(SOLANA_PAY_PATH, ...jsonBody(BODY_LIMIT), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await relay.pay(req.body));
    } catch (error) {
      sendError(res, error, options);
    }
  });

  return router;
}
