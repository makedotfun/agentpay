import { type ErrorCode, isAgentpayError, RelayReceiptSchema, toWire } from '@agentpay/core';
import { type Request, type RequestHandler, type Response, Router } from 'express';
import { DuplicatePendingError, type Relayer } from '../relayer/relayer.ts';
import { jsonBody } from './json-body.ts';

// POST /agentpay/v1/pay answers 200 with the RelayReceipt only once the tx is mined and the
// receiver got exactly buyAmount; GET /agentpay/v1/pay/:paymentId replays a settled receipt.
// GET is read-only: it answers an orphan settlement's receipt too, but never claims it (only
// the payer's signed payment, POSTed again, does). Errors cross the wire as `{ code, detail }`.

export const PAY_PATH = '/agentpay/v1/pay';

/** HTTP status per code; anything unlisted is a payment the payee refuses: 400. */
export const STATUS: Partial<Record<ErrorCode, number>> = {
  INVALID_PAYMENT: 400,
  DEADLINE_TOO_FAR: 400,
  DUPLICATE_PENDING: 409,
  PAYMENT_ID_CONFLICT: 409,
  SIMULATION_REVERTED: 422,
  SETTLEMENT_FAILED: 502,
  FORK_L1_PRICING: 503,
};

export interface PayRoutesOptions {
  /** Sees each unexpected (non-AgentpayError) failure; the client only gets a bare 500. */
  onError?: (error: unknown) => void;
  /** Runs ahead of POST's body parser (serve's per-IP rateLimiter); none by default. */
  limiter?: RequestHandler;
}

/** An AgentpayError as `{ code, detail }` (409s with Retry-After); anything else a bare 500. */
export function sendError(res: Response, error: unknown, options: PayRoutesOptions = {}): void {
  if (isAgentpayError(error)) {
    if (error instanceof DuplicatePendingError) res.set('Retry-After', String(error.retryAfter));
    res.status(STATUS[error.code] ?? 400).json(error.toJSON());
    return;
  }
  options.onError?.(error);
  res
    .status(500)
    .json({ code: 'INTERNAL_ERROR', detail: 'the payee failed to process the payment' });
}

/** The /pay routes as an express Router, mounted by serve() at its root. */
export function payRoutes(relayer: Relayer, options: PayRoutesOptions = {}): Router {
  const router = Router();
  // Registered first, so it runs ahead of the body parser: an over-limit POST is never parsed.
  if (options.limiter !== undefined) router.post(PAY_PATH, options.limiter);

  router.post(PAY_PATH, ...jsonBody('256kb'), async (req: Request, res: Response) => {
    // E2E fault: hang up once the tx is out, so the payer retries a payment that does settle.
    let dropped = false;
    const onBroadcast = relayer.faults.has('drop-response-after-broadcast')
      ? () => {
          dropped = true;
          req.socket.destroy();
        }
      : undefined;
    try {
      const receipt = await relayer.pay(req.body, { onBroadcast });
      if (!dropped) res.json(toWire(RelayReceiptSchema, receipt));
    } catch (error) {
      if (!dropped) sendError(res, error, options);
    }
  });

  router.get(`${PAY_PATH}/:paymentId`, (req: Request<{ paymentId: string }>, res: Response) => {
    const receipt = relayer.receiptOf(req.params.paymentId);
    if (receipt === undefined) {
      res
        .status(404)
        .json({ code: 'NOT_FOUND', detail: `no settled payment ${req.params.paymentId}` });
      return;
    }
    res.json(toWire(RelayReceiptSchema, receipt));
  });

  return router;
}
