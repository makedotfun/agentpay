import { AgentpayError, ErrorCode } from '@agentpay/core';
import express, {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

// The one JSON body parser of serve's body routes (POST /pay, POST /channels/:id/refund). A body
// express.json refuses (not JSON, over the route's limit) is a malformed request: answered with
// the parser's own 4xx as `{ code: 'INVALID_PAYMENT', detail }`, never express's default HTML page.

/** A 4xx from express.json as INVALID_PAYMENT; anything else goes on to the next error handler. */
function refusedBody(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res
      .status(status)
      .json(new AgentpayError(ErrorCode.INVALID_PAYMENT, (error as Error).message).toJSON());
    return;
  }
  next(error);
}

/**
 * A body route's parser at `limit` and its error handler, in mount order:
 * `router.post(path, ...jsonBody('64kb'), handler)`. The error handler sits in the route's own
 * chain, so it hears the parser's failure and nothing the handler after it does.
 */
export function jsonBody(limit: string): [RequestHandler, ErrorRequestHandler] {
  return [express.json({ limit }), refusedBody];
}
