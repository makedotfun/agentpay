import {
  AgentpayError,
  ErrorCode,
  intentHash,
  RelayReceiptSchema,
  type Scheme,
} from '@agentpay/core';
import { isSignature, isAddress as isSolanaAddress } from '@solana/kit';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import type {
  FacilitatorClient,
  HTTPAdapter,
  HTTPRequestContext,
  HTTPResponseInstructions,
  RouteConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from '@x402/core/server';
import {
  type DeepReadonly,
  type PaymentPayload,
  SettleError,
  type SettleResponse,
} from '@x402/core/types';
import {
  extractPaymentIdentifier,
  validatePaymentIdentifierRequirement,
} from '@x402/extensions/payment-identifier';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { encodeAbiParameters, type Hex, isAddress, isHash, keccak256, toBytes } from 'viem';
import { SettlementError } from '../relayer/broadcast.ts';
import {
  DuplicatePendingError,
  OrphanedSettlementError,
  orphanNotice,
} from '../relayer/relayer.ts';
import { parseSignedPayment } from '../relayer/verify.ts';
import { AGENTPAY_SWAP } from '../schemes/agentpay-swap.ts';
import type {
  Ledger,
  OrphanDetails,
  OrphanSettlement,
  PaymentRow,
  SettlePayer,
  SettleTx,
  TransitionResult,
} from '../store/ledger.ts';
import { NETWORK } from './facilitator.ts';
import { sendError } from './routes-pay.ts';

// Settle-before-serve. A paid route's request runs, in order:
//   route match → replay check → payment-identifier required → verify → ledger.reserve →
//   settle → ledger.markSettled → Cache-Control: no-store + PAYMENT-RESPONSE → the handler.
// x402HTTPResourceServer builds the 402 and runs verify/settle; serve's hooks put the ledger
// between them, and the flow settles every scheme before the handler (exact's upfront flow
// settles inside processHTTPRequest; authorization flows settle here, ahead of the handler).
// A handler that throws, or a response that never completes, marks the payment unserved.
// A request carrying a payment id the ledger already settled is served again, never charged.
// The reservation stores the payment, so reconcile can resolve one a crash left reserved from
// the chain. Reconcile cannot see a settle still running here: a slow one may find reconcile
// already wrote its outcome, which stands when it agrees (see `reconciled`). Every ledger write
// names the request's attempt, so one whose id reconcile failed and a retry reserved again
// never writes over that retry's reservation. When such a stale settle charged the payer anyway,
// the charge is recorded as an orphan settlement and answered 409 PAYMENT_ID_CONFLICT naming its
// tx; the same payment sent again to the same route is then served once, never settled again.

/** What this request's hooks decided, read back by the flow once x402 returns. */
interface Ticket {
  /** The serve config key of the matched route, e.g. 'GET /v1/echo'. */
  route?: string;
  paymentId?: string;
  scheme?: string;
  /** The network of the requirements the id was reserved for. */
  network?: string;
  /** The paymentDigest the id was reserved under. */
  digest?: Hex;
  /** This request holds the payment id's reservation. */
  reserved?: boolean;
  /** The attempt reserve gave this request: its ledger writes apply only while it holds the id. */
  attempt?: number;
  /** Settle succeeded: whatever fails after, the reservation is never released. */
  settled?: boolean;
  /** Already settled: serve again without settling. */
  replay?: PaymentRow;
  /** An orphan settlement of this payment, claimed by this request: serve it without settling. */
  redeem?: OrphanSettlement;
  /** Answered with this instead of x402's response (409s). */
  refusal?: AgentpayError;
  /** Why settle failed, when the facilitator threw. */
  failure?: unknown;
}

class ExpressAdapter implements HTTPAdapter {
  readonly ticket: Ticket = {};
  private readonly req: Request;

  constructor(req: Request) {
    this.req = req;
  }

  getHeader(name: string): string | undefined {
    return this.req.get(name);
  }

  getMethod(): string {
    return this.req.method;
  }

  getPath(): string {
    return this.req.path;
  }

  getUrl(): string {
    return `${this.req.protocol}://${this.req.get('host') ?? 'localhost'}${this.req.originalUrl}`;
  }

  getAcceptHeader(): string {
    return this.req.get('accept') ?? '';
  }

  getUserAgent(): string {
    return this.req.get('user-agent') ?? '';
  }

  getQueryParams(): Record<string, string | string[]> {
    return this.req.query as Record<string, string | string[]>;
  }

  getQueryParam(name: string): string | string[] | undefined {
    return this.getQueryParams()[name];
  }

  getBody(): unknown {
    return this.req.body;
  }
}

function ticketOf(transportContext: unknown): Ticket | undefined {
  const adapter = (transportContext as { request?: { adapter?: unknown } } | undefined)?.request
    ?.adapter;
  return adapter instanceof ExpressAdapter ? adapter.ticket : undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * What the ledger reserves a payment id against: the route it pays for and the payment itself.
 * agentpay-swap's payment is its intent (the hash /pay reserves under); any other scheme's is
 * the signed payload and the requirements it accepted. Bound to the route, an id settled for
 * one route (or through /pay) is a conflict on another, never a free replay.
 */
export function paymentDigest(route: string, payload: DeepReadonly<PaymentPayload>): Hex {
  const inner =
    payload.accepted.scheme === AGENTPAY_SWAP
      ? intentHash(parseSignedPayment(payload.payload).intent)
      : keccak256(
          toBytes(
            JSON.stringify(
              canonical({
                x402Version: payload.x402Version,
                accepted: payload.accepted,
                payload: payload.payload,
              }),
            ),
          ),
        );
  return keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }], [route, inner]));
}

/** The PAYMENT-RESPONSE a settled row (or an orphan settlement) answers a replay with. */
export function settleResponseOf(row: Pick<PaymentRow, 'scheme' | 'receipt'>): SettleResponse {
  if (row.scheme === AGENTPAY_SWAP) {
    const receipt = RelayReceiptSchema.parse(row.receipt);
    return {
      success: true,
      transaction: receipt.txHash,
      network: NETWORK,
      amount: receipt.received.toString(),
    };
  }
  return row.receipt as SettleResponse;
}

/** What markSettled stores: swap keeps its relay receipt (GET /pay/:id reads it back). */
function ledgerReceipt(scheme: string, settle: SettleResponse): unknown {
  if (scheme === AGENTPAY_SWAP) return settle.extra?.receipt;
  const { success, transaction, network, payer, amount, extra } = settle;
  return { success, transaction, network, payer, amount, extra };
}

/**
 * The settle answers of a Solana `exact` send whose landing was not seen (`@x402/svm`'s and
 * `@agentpay/solana`'s): the transaction may still land.
 */
const SOLANA_OUTCOME_UNKNOWN = new Set([
  'settlement_pending',
  'post_settlement_transfer_not_confirmed',
]);

/**
 * A Solana settle that sent its transaction and did not see it land, as the error the payer gets:
 * the id stays reserved, and reconcile resolves it from the chain (by the fee payer's signature,
 * or once its blockhash lapsed).
 */
function solanaPending(ticket: Ticket): SettlementError | undefined {
  const { failure, network, paymentId } = ticket;
  if (!network?.startsWith('solana:') || !(failure instanceof SettleError)) return undefined;
  const reason = failure.errorReason ?? '';
  if (!SOLANA_OUTCOME_UNKNOWN.has(reason)) return undefined;
  const sent = failure.transaction ? ` as ${failure.transaction}` : '';
  return new SettlementError(
    ErrorCode.SETTLEMENT_FAILED,
    `payment ${paymentId} was sent${sent} and its landing was not seen (${reason}): it stays reserved until it lands or its blockhash lapses; send it again to read its outcome`,
    { final: false },
  );
}

/** Whether `network` is a Solana CAIP-2 id: its settles write base58, not `0x` hex. */
function onSolana(network: string): boolean {
  return network.startsWith('solana:');
}

/** Base58 text of a signature's or an address's length (kit's checks throw on anything else). */
const BASE58_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * A settle's transaction id and payer as `network`'s chain writes them: on Solana a base58
 * signature and a base58 address, on Base a `0x` tx hash and a `0x` address. Anything else (a
 * voucher's empty transaction, a malformed answer) is not recorded.
 */
export function settleRecord(
  network: string,
  settle: Pick<SettleResponse, 'transaction' | 'payer'>,
): { txHash: SettleTx | undefined; payer: SettlePayer | null } {
  const solana = onSolana(network);
  const { transaction, payer } = settle;
  const tx = solana
    ? BASE58_SIGNATURE.test(transaction) && isSignature(transaction)
    : isHash(transaction);
  const by =
    payer !== undefined &&
    (solana ? BASE58_ADDRESS.test(payer) && isSolanaAddress(payer) : isAddress(payer))
      ? payer
      : null;
  return { txHash: tx ? transaction : undefined, payer: by };
}

/**
 * Whether two transaction ids are the same transaction on `network`: a Base hash in any case, a
 * Solana signature exactly (base58 is case-sensitive).
 */
function sameTx(network: string, a: SettleTx, b: SettleTx): boolean {
  return onSolana(network) ? a === b : a.toLowerCase() === b.toLowerCase();
}

function idOf(payload: DeepReadonly<PaymentPayload>): string | null {
  return extractPaymentIdentifier(payload as PaymentPayload, true);
}

function conflict(paymentId: string): AgentpayError {
  return new AgentpayError(
    ErrorCode.PAYMENT_ID_CONFLICT,
    `payment id ${paymentId} was used for a different payment or route`,
  );
}

function redeemed(orphan: OrphanSettlement): AgentpayError {
  const tx = orphan.txHash === null ? '' : ` under tx ${orphan.txHash}`;
  return new AgentpayError(
    ErrorCode.PAYMENT_ID_CONFLICT,
    `payment ${orphan.paymentId} (attempt ${orphan.attempt}, charged${tx}) was already redeemed: its charge is served once`,
  );
}

export interface PaymentFlowOptions {
  /** The x402 resource server the routes are registered on; the flow adds its hooks to it. */
  server: x402ResourceServer;
  /** Built over `server` with serve's paid routes, keyed as in serve's config. */
  http: x402HTTPResourceServer;
  /** Verifies an upfront-flow payment before it is reserved (x402 skips verify for those). */
  facilitator: FacilitatorClient;
  ledger: Ledger;
  /** Retry-After on a payment id still being settled. Default 2. */
  retryAfterSecs?: number;
  /** Told of each orphan settlement the flow records (a charge the payee owes a service for). */
  onError?: (error: unknown) => void;
}

/**
 * Registers the ledger hooks on `options.server` (call once per server) and returns the
 * middleware. Mount it ahead of the paid routes' handlers: it calls `next()` once the payment
 * settled, for unpaid paths at once, and answers everything else itself.
 */
export function paymentFlow(options: PaymentFlowOptions): RequestHandler {
  const { server, http, ledger } = options;
  const retryAfter = options.retryAfterSecs ?? 2;
  const routeKeys = new Map<RouteConfig, string>();
  const routes = http.routes;
  if ('accepts' in routes) throw new Error('paymentFlow needs routes keyed "METHOD /path"');
  for (const [key, config] of Object.entries(routes)) routeKeys.set(config as RouteConfig, key);

  // Replay: a settled id on the route it paid for is served again without settling, and an
  // orphan settlement is served once to the payment that made it.
  http.onProtectedRequest(async (context, routeConfig) => {
    const ticket = ticketOf({ request: context });
    if (!ticket) return;
    ticket.route = routeKeys.get(routeConfig);
    const header = context.adapter.getHeader('payment-signature');
    if (ticket.route === undefined || header === undefined) return;
    let payload: PaymentPayload;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return; // x402 answers a malformed header
    }
    const paymentId = idOf(payload);
    if (paymentId === null) return;
    let digest: Hex;
    try {
      digest = paymentDigest(ticket.route, payload);
    } catch {
      return; // verify refuses a malformed payload
    }
    // Only the payment that was charged matches its digest: the same payer, payload and route.
    const orphans = ledger
      .orphansOf(paymentId)
      .filter((o) => o.intentHash === digest && o.routeKey === ticket.route);
    const row = ledger.getPayment(paymentId);
    if (orphans[0] !== undefined) {
      const owed = orphans.find((o) => o.claimedAt === null);
      if (owed !== undefined && ledger.claimOrphan(paymentId, owed.attempt)) {
        ticket.paymentId = paymentId;
        ticket.redeem = owed;
        return { grantAccess: true };
      }
      ticket.refusal = redeemed(orphans[0]);
    } else if (row === undefined || row.status === 'failed') {
      return;
    } else if (digest !== row.intentHash) {
      ticket.refusal = conflict(paymentId);
    } else if (row.status === 'reserved') {
      ticket.refusal = new DuplicatePendingError(
        `payment ${paymentId} is still being settled`,
        retryAfter,
      );
    } else {
      ticket.paymentId = paymentId;
      ticket.replay = row;
      return { grantAccess: true };
    }
    return { abort: true, reason: ticket.refusal.code, message: ticket.refusal.detail };
  });

  server.onBeforeVerify(async ({ paymentPayload }) => {
    const { valid, errors } = validatePaymentIdentifierRequirement(
      paymentPayload as PaymentPayload,
      true,
    );
    if (!valid) {
      return {
        abort: true,
        reason: 'payment_identifier_required',
        message: (errors ?? []).join('; '),
      };
    }
  });

  // x402 skips verify for an upfront flow (settle proves the payment); serve verifies anyway,
  // so that only a valid payment ever reserves its id.
  server.onBeforeVerify(async ({ paymentPayload, requirements }) => {
    const payload = paymentPayload as PaymentPayload;
    const accepted = requirements as PaymentPayload['accepted'];
    if (server.getPaymentFlow(payload, accepted) !== 'upfront') return;
    const result = await options.facilitator.verify(payload, accepted);
    if (!result.isValid) {
      return {
        abort: true,
        reason: result.invalidReason ?? 'invalid_payment',
        message: result.invalidMessage,
      };
    }
  });

  server.onBeforeSettle(async ({ paymentPayload, requirements, transportContext }) => {
    const ticket = ticketOf(transportContext);
    if (ticket?.route === undefined) return; // not a request through this flow
    const paymentId = idOf(paymentPayload);
    if (paymentId === null) {
      return { abort: true, reason: 'payment_identifier_required' };
    }
    ticket.paymentId = paymentId;
    ticket.scheme = requirements.scheme;
    ticket.network = requirements.network;
    const digest = paymentDigest(ticket.route, paymentPayload);
    const reservation = ledger.reserve(paymentId, digest, requirements.scheme as Scheme, {
      accepted: requirements,
      payload: paymentPayload.payload,
    });
    switch (reservation.kind) {
      case 'new':
      case 'retry-after-failed':
        ticket.digest = digest;
        ticket.reserved = true;
        ticket.attempt = reservation.attempt;
        return;
      case 'dup-settled':
        // Settled since the replay check ran: abort this settle, serve the earlier one.
        ticket.replay = reservation.payment;
        return { abort: true, reason: 'already_settled' };
      case 'dup-reserved':
        ticket.refusal = new DuplicatePendingError(
          `payment ${paymentId} is still being settled`,
          reservation.retryAfter,
        );
        break;
      case 'conflict':
        ticket.refusal = conflict(paymentId);
        break;
    }
    return { abort: true, reason: ticket.refusal.code, message: ticket.refusal.detail };
  });

  server.onAfterSettle(async ({ transportContext }) => {
    const ticket = ticketOf(transportContext);
    if (ticket) ticket.settled = true;
  });

  server.onSettleFailure(async ({ error, transportContext }) => {
    const ticket = ticketOf(transportContext);
    if (ticket) ticket.failure = error;
  });

  /**
   * Whether reconcile already wrote the outcome this request's settle came to. Reconcile resolves
   * a reservation older than its receipt timeout and cannot see a settle running here, so a slow
   * settle can find its row settled or failed already. The row agrees when it still holds this
   * request's attempt and payment (its digest) with the same outcome and, settled, the same tx:
   * reconcile records exact's tx (a Base hash, or the Solana signature it found the send under,
   * compared exactly), and settles batch-settlement from the channel's charge, with none.
   */
  function reconciled(ticket: Ticket, status: 'settled' | 'failed', txHash?: SettleTx): boolean {
    const row = ticket.paymentId === undefined ? undefined : ledger.getPayment(ticket.paymentId);
    if (row?.status !== status || row.attempt !== ticket.attempt) return false;
    if (row.intentHash !== ticket.digest) return false;
    if (status === 'failed' || row.txHash === null) return true;
    return txHash !== undefined && sameTx(ticket.network ?? '', row.txHash, txHash);
  }

  /**
   * Releases a reservation whose settle failed, and returns the error to answer with when it is
   * not a plain 402. A settle that went through (a later hook failed), a relay that may still
   * land, or a Solana send whose landing was not seen keeps its reservation: releasing it could
   * charge twice, or mark failed a payment that lands. Reconcile resolves each from the chain.
   * An id reserved again since this attempt (stale) is the retry's: there is nothing to release.
   */
  function settleFailed(ticket: Ticket): AgentpayError | undefined {
    const { failure, paymentId, attempt } = ticket;
    if (!ticket.reserved || ticket.settled || paymentId === undefined || attempt === undefined) {
      return undefined;
    }
    if (failure instanceof SettlementError && !failure.final) return failure;
    const pending = solanaPending(ticket);
    if (pending !== undefined) return pending;
    const txHash = failure instanceof SettlementError ? failure.txHash : undefined;
    try {
      ledger.markFailed(paymentId, { attempt, ...(txHash === undefined ? {} : { txHash }) });
    } catch (error) {
      if (!reconciled(ticket, 'failed')) throw error;
    }
    ticket.reserved = false;
    return failure instanceof DuplicatePendingError ? failure : undefined;
  }

  /** Marks the payment unserved when the handler throws or the response never completes. */
  function watchServed(res: Response, paymentId: string, attempt: number): void {
    res.once('close', () => {
      if (res.writableFinished && res.statusCode < 500) return;
      const row = ledger.getPayment(paymentId);
      if (row?.status === 'settled') ledger.markUnserved(paymentId, { attempt });
    });
  }

  function serveSettled(
    res: Response,
    next: NextFunction,
    paymentId: string,
    attempt: number,
    settle: SettleResponse,
  ): void {
    res.set(http.createSettlementHeaders(settle));
    res.setHeader('Cache-Control', 'no-store');
    watchServed(res, paymentId, attempt);
    next();
  }

  function serveReplay(res: Response, next: NextFunction, row: PaymentRow): void {
    if (row.status === 'settled-unserved') {
      ledger.markSettled(row.paymentId, {
        attempt: row.attempt,
        ...(row.txHash === null ? {} : { txHash: row.txHash }),
        receipt: row.receipt,
      });
    }
    serveSettled(res, next, row.paymentId, row.attempt, settleResponseOf(row));
  }

  /**
   * Serves the orphan settlement this request claimed: the handler runs once for that charge. A
   * handler that throws, or a response that never completes, leaves it owed again.
   */
  function serveOrphan(res: Response, next: NextFunction, orphan: OrphanSettlement): void {
    res.set(http.createSettlementHeaders(settleResponseOf(orphan)));
    res.setHeader('Cache-Control', 'no-store');
    res.once('close', () => {
      if (res.writableFinished && res.statusCode < 500) return;
      ledger.unclaimOrphan(orphan.paymentId, orphan.attempt);
    });
    next();
  }

  function send(res: Response, response: HTTPResponseInstructions, body = true): void {
    res.status(response.status);
    for (const [name, value] of Object.entries(response.headers)) res.setHeader(name, value);
    if (!body || response.body === undefined) {
      res.end();
    } else if (response.isHtml) {
      res.type('html').send(response.body);
    } else {
      res.json(response.body);
    }
  }

  return async (req, res, next) => {
    const adapter = new ExpressAdapter(req);
    const context: HTTPRequestContext = { adapter, path: req.path, method: req.method };
    if (!http.requiresPayment(context)) return next();
    const { ticket } = adapter;
    try {
      const result = await http.processHTTPRequest(context);
      if (ticket.refusal) return sendError(res, ticket.refusal);
      if (ticket.redeem) return serveOrphan(res, next, ticket.redeem);
      if (ticket.replay) return serveReplay(res, next, ticket.replay);
      if (result.type === 'no-payment-required') return next();
      if (result.type === 'payment-error') {
        // exact settles upfront, inside processHTTPRequest: its failure lands here.
        if (!ticket.reserved) return send(res, result.response);
        const answer = settleFailed(ticket);
        return answer ? sendError(res, answer) : send(res, result.response, false);
      }
      // Settled upfront already: x402 echoes that settle. Otherwise settle now, before-handler.
      const settlement = await http.processSettlement(
        result.paymentPayload,
        result.paymentRequirements,
        result.declaredExtensions,
        { request: context },
        undefined,
        result.beforeHandlerSettlement,
        result.beforeHandlerSettlement ? undefined : 'before-handler',
      );
      if (ticket.refusal) return sendError(res, ticket.refusal);
      if (ticket.replay) return serveReplay(res, next, ticket.replay);
      if (!settlement.success) {
        const answer = settleFailed(ticket);
        return answer ? sendError(res, answer) : send(res, settlement.response, false);
      }
      ticket.settled = true;
      const { headers: _headers, requirements: _requirements, ...settle } = settlement;
      const { paymentId, scheme, attempt, route, digest } = ticket;
      if (
        paymentId === undefined ||
        scheme === undefined ||
        attempt === undefined ||
        route === undefined ||
        digest === undefined
      ) {
        throw new Error('settled without a reservation');
      }
      // The transaction id and payer as the requirements' chain writes them.
      const { txHash, payer } = settleRecord(result.paymentRequirements.network, settle);
      const orphan: OrphanDetails = {
        scheme: scheme as Scheme,
        amount: settle.amount || result.paymentRequirements.amount,
        routeKey: route,
        payer,
        intentHash: digest,
      };
      let written: TransitionResult | undefined;
      try {
        written = ledger.markSettled(paymentId, {
          attempt,
          ...(txHash === undefined ? {} : { txHash }),
          receipt: ledgerReceipt(scheme, settle),
          orphan,
        });
      } catch (error) {
        if (!reconciled(ticket, 'settled', txHash)) throw error;
      }
      if (written?.kind === 'stale') {
        // Reconcile failed this attempt and a retry reserved the id again, yet the settle charged
        // the payer: the row is the retry's, and markSettled kept the charge as an orphan.
        const charge = { paymentId, attempt, txHash: txHash ?? null };
        options.onError?.(orphanNotice(charge, written.attempt, orphan));
        return sendError(
          res,
          new OrphanedSettlementError(
            charge,
            written.attempt,
            `send this same payment again to ${route} to be served once, with no new charge`,
          ),
        );
      }
      return serveSettled(res, next, paymentId, attempt, settle);
    } catch (error) {
      if (ticket.reserved) {
        ticket.failure ??= error;
        settleFailed(ticket);
      }
      return next(error);
    }
  };
}
