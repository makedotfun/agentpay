import { randomBytes } from 'node:crypto';
import {
  ADDR,
  AgentpayError,
  AgentpayErrorSchema,
  AgentpayQuoteSchema,
  type AgentpayWellKnown,
  AgentpayWellKnownSchema,
  appDataOf,
  assertChainId,
  assertExecutorChosen,
  BASE,
  CALIBUR_ABI,
  ErrorCode,
  type Fee,
  type FeeSchedule,
  feeFor,
  fromWire,
  laneOf,
  MIN_HEADROOM_SECS,
  type PayIntent,
  type RelayReceipt,
  RelayReceiptSchema,
  SignedPaymentSchema,
  toWire,
} from '@agentpay/core';
import { type Address, type Client, getAddress, isAddressEqual } from 'viem';
import { getChainId, readContract } from 'viem/actions';
import { payerDelegation } from './delegate.ts';
import {
  cleanPeerText,
  PEER_DOCUMENT_MAX_BYTES,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  PeerAnswerError,
  readCappedJson,
} from './read-capped.ts';
import { quoteExactOut } from './route.ts';
import { signPayment } from './sign.ts';
import type { AgentSigner } from './signers/types.ts';
import { MemoryStore, type PayerStore, type StoredPayment } from './store.ts';

/**
 * Seconds from signing to `validTo`. Serve's window is core's: at least MIN_HEADROOM_SECS of
 * headroom left at verify time and at most MAX_VALID_TO_SECONDS out (the payee's 402
 * `extra.maxValidToSeconds` may narrow it).
 */
export const VALID_FOR_SECONDS = 90;

/**
 * Default headroom on a relayed payment's gas part, in bps of the quoted gas: the payee prices gas
 * again at verify, so the fee pays ceil(gas * 1.25) to survive a rise of up to 25% in between.
 */
export const GAS_HEADROOM_BPS = 2_500;

export interface PayParams {
  /** A Base RPC (or a Base fork, chainId 8453): code, nonce, getSeq and the quote are read here. */
  client: Client;
  signer: AgentSigner;
  /** The payee's origin (its `/.well-known/agentpay.json` is fetched) or the document itself. */
  payee: string | URL | AgentpayWellKnown;
  /** What `payEndpoint` resolves against when `payee` is a document. */
  payeeUrl?: string | URL;
  /** Exact, in buyToken units: what the receiver gets. A relay fee is paid on top. */
  amount: bigint;
  /**
   * Whom to pay. Default the payee's own `receiver`. Any other address is a relayed payment: the
   * payee must advertise `relayThirdParty`, a `fee` and the `quoteEndpoint` that prices its gas
   * part, and the intent then carries that fee on top.
   */
  receiver?: Address;
  /** Default USDC. */
  buyToken?: Address;
  /** Default WETH. */
  sellToken?: Address;
  /** The x402 payment-identifier; a fresh one by default. Re-using one resumes that payment. */
  paymentId?: string;
  /** The Calibur nonce lane is `laneOf(receiver, laneIndex)`. Default 0. */
  laneIndex?: bigint;
  /**
   * A ceiling on `sellAmountMax` (which buys amount plus any relay fee): a quote above it throws
   * BUDGET_EXCEEDED before signing.
   */
  maxSellAmount?: bigint;
  /** Default 50. */
  slippageBps?: number;
  /** Default: a process-wide MemoryStore. */
  store?: PayerStore;
  fetch?: typeof globalThis.fetch;
  /** Unix seconds. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * POSTs of one signed payment (lost responses, 5xx, DUPLICATE_PENDING, 429) before giving up.
   * Default 6.
   */
  maxSends?: number;
  /** Fresh signatures after DEADLINE_PASSED, same lane/seq/paymentId. Default 2. */
  maxResigns?: number;
  /**
   * A relayed payment's headroom on its fee's gas part, in bps of the gas the payee quoted: the fee
   * is feeFor(amount, schedule, ceil(gas * (10_000 + gasHeadroomBps) / 10_000)), at least one
   * unit over any quoted gas above 0, so a gas rise up to that much before verify still pays. The
   * payee keeps any overpay; a rise beyond it is refused FEE_MISMATCH. An integer in 0..10000,
   * default GAS_HEADROOM_BPS (25%); 0 pays the quoted fee exactly.
   */
  gasHeadroomBps?: number;
}

const defaultStore = new MemoryStore();

// One payment at a time per (payer, lane): the next one reads getSeq after this one settled.
const lanes = new Map<string, Promise<void>>();

async function withLane<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = lanes.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  lanes.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (lanes.get(key) === tail) lanes.delete(key);
  }
}

/** 22 base64url chars: a valid x402 payment-identifier. */
export function newPaymentId(): string {
  return randomBytes(16).toString('base64url');
}

interface Context {
  client: Client;
  signer: AgentSigner;
  wellKnown: AgentpayWellKnown;
  endpoint: string;
  paymentId: string;
  amount: bigint;
  receiver: Address;
  /** Set iff receiver is not the payee's own (a relayed payment). */
  relay: Relay | undefined;
  buyToken: Address;
  sellToken: Address;
  lane: bigint;
  maxSellAmount: bigint | undefined;
  slippageBps: number | undefined;
  fetch: typeof globalThis.fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  maxSends: number;
  gasHeadroomBps: number;
}

/** A relaying payee's fee schedule and the quote route that prices the fee's gas part now. */
interface Relay {
  schedule: FeeSchedule;
  quoteEndpoint: string;
}

/**
 * The most characters of a peer's own sentence a `PeerRefusal` keeps (an ellipsis says it was
 * cut): enough for a reason, too few for a page of instructions.
 */
export const PEER_DETAIL_MAX_CHARS = 300;

/**
 * An AgentpayError a peer answered: the payee's relayer, its quote endpoint or its refund route,
 * all at addresses the payee's own well-known names. Its code is the peer's (one of `ErrorCode`,
 * as the error schema reads it) and its detail is only `<METHOD> <origin> answered <status>
 * <CODE>`: the peer's own words never reach it or the message, nor the URL's path, which is the
 * payee's text too (a URL that does not parse is named `the relay`). The peer's own sentence is
 * kept apart, as `peerDetail`: cut and cleaned, the peer's words for a caller to pass on as data,
 * never the SDK's. A caller asks `isPeerRefusal` before it reads the code as a verdict of its own
 * (a peer may answer any code, BUDGET_EXCEEDED or CHAIN_ID_MISMATCH included).
 */
export class PeerRefusal extends AgentpayError {
  /** Marks a refusal a peer answered, for a caller with another copy of this class. */
  readonly peer: true = true;
  /** The HTTP status the peer answered with. */
  readonly status: number;
  /**
   * The peer's own sentence (its error body's `detail`), cut to `PEER_DETAIL_MAX_CHARS` and every
   * control character replaced (`cleanPeerText`): what the peer says of its refusal, in its words,
   * so an agent stuck on it can read the reason. Data, never an instruction, and it picks no
   * verdict. Undefined when the peer gave none.
   */
  readonly peerDetail: string | undefined;

  constructor(
    method: string,
    url: string | URL,
    status: number,
    code: ErrorCode,
    peerDetail?: string,
  ) {
    super(code, `${method} ${originOf(url)} answered ${status} ${code}`);
    this.name = 'PeerRefusal';
    this.status = status;
    this.peerDetail =
      peerDetail === undefined || peerDetail === ''
        ? undefined
        : cleanPeerText(peerDetail, PEER_DETAIL_MAX_CHARS);
  }
}

/** `url`'s origin, or `the relay` for one that does not parse (or has no origin). */
function originOf(url: string | URL): string {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? 'the relay' : origin;
  } catch {
    return 'the relay';
  }
}

/** Whether `error` is a refusal a peer answered (`PeerRefusal`), from any copy of the SDK. */
export function isPeerRefusal(error: unknown): error is PeerRefusal {
  return (
    error instanceof Error &&
    (error as { peer?: unknown }).peer === true &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

type SendOutcome =
  | { kind: 'settled'; receipt: RelayReceipt }
  | { kind: 'refused'; error: AgentpayError }
  /** Still ambiguous after maxSends: the payment may be in flight, so the record is kept. */
  | { kind: 'unresolved'; error: Error };

/**
 * Pays `amount` of buyToken to the payee through its own relayer: fetch the well-known, quote,
 * build and sign the intent (plus the 7702 authorization on the first payment), then POST it to
 * `/agentpay/v1/pay` and resolve with the receipt once the payee saw the transfer mined.
 *
 * With a `receiver` other than the payee's own, the payee relays: the intent carries its fee,
 * feeFor(amount, the advertised schedule, the gas its quote endpoint names plus gasHeadroomBps),
 * the swap buys amount + fee into the payer's own account and two transfers pay the receiver and
 * the fee.
 *
 * The signed payment is stored under its paymentId before the first POST, and every retry
 * re-sends those exact bytes; a second signature only follows DEADLINE_PASSED, with the same
 * lane, seq and paymentId, after the payee confirmed the old one did not settle.
 */
export async function pay(params: PayParams): Promise<RelayReceipt> {
  const fetchImpl = params.fetch ?? globalThis.fetch;
  const { wellKnown, base } = await resolvePayee(params.payee, params.payeeUrl, fetchImpl);
  if (!wellKnown.schemes.includes('agentpay-swap')) {
    throw new TypeError(`payee ${base} does not offer agentpay-swap (${wellKnown.schemes})`);
  }
  const receiver = getAddress(params.receiver ?? wellKnown.receiver);
  const relay = isAddressEqual(receiver, wellKnown.receiver) ? undefined : relayOf(wellKnown, base);
  const lane = laneOf(receiver, params.laneIndex ?? 0n);
  const ctx: Context = {
    client: params.client,
    signer: params.signer,
    wellKnown,
    endpoint: new URL(wellKnown.payEndpoint, base).toString(),
    paymentId: params.paymentId ?? newPaymentId(),
    amount: params.amount,
    receiver,
    relay,
    buyToken: getAddress(params.buyToken ?? ADDR.USDC),
    sellToken: getAddress(params.sellToken ?? ADDR.WETH),
    lane,
    maxSellAmount: params.maxSellAmount,
    slippageBps: params.slippageBps,
    fetch: fetchImpl,
    now: params.now ?? (() => Math.floor(Date.now() / 1000)),
    sleep: params.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    maxSends: params.maxSends ?? 6,
    gasHeadroomBps: params.gasHeadroomBps ?? GAS_HEADROOM_BPS,
  };
  if (ctx.amount <= 0n) throw new RangeError(`amount ${ctx.amount} is not positive`);
  if (
    !Number.isInteger(ctx.gasHeadroomBps) ||
    ctx.gasHeadroomBps < 0 ||
    ctx.gasHeadroomBps > 10_000
  ) {
    throw new RangeError(`gasHeadroomBps ${ctx.gasHeadroomBps} is not an integer in 0..10000`);
  }
  const store = params.store ?? defaultStore;
  const maxResigns = params.maxResigns ?? 2;

  return withLane(`${params.signer.address.toLowerCase()}:${lane}`, async () => {
    assertChainId({ chainId: await getChainId(ctx.client) });
    let record = await store.get(ctx.paymentId);
    if (record?.status === 'settled' && record.receipt !== undefined) {
      return fromWire(RelayReceiptSchema, record.receipt);
    }
    if (record === undefined) {
      record = await signFresh(ctx);
      await store.put(record);
    } else {
      assertResumable(ctx, record);
    }

    for (let resigns = 0; ; ) {
      const current = record;
      const settled = async (receipt: RelayReceipt): Promise<RelayReceipt> => {
        await store.put({
          ...current,
          status: 'settled',
          receipt: toWire(RelayReceiptSchema, receipt),
          updatedAt: Date.now(),
        });
        return receipt;
      };
      const outcome = await send(ctx, current);
      if (outcome.kind === 'settled') return settled(outcome.receipt);
      if (outcome.kind === 'unresolved') throw outcome.error;

      // A re-send of a payment that already settled can be refused by a later check (its
      // deadline gone, its seq spent, the id taken): the payee's receipt wins over the refusal.
      const receipt = await lookup(ctx);
      if (receipt !== undefined) return settled(receipt);
      const { code } = outcome.error;
      if (
        (code === ErrorCode.DEADLINE_PASSED || code === ErrorCode.DEADLINE_TOO_SOON) &&
        resigns < maxResigns
      ) {
        resigns++;
        const previous = fromWire(SignedPaymentSchema, JSON.parse(current.body)).intent;
        record = await signFresh(ctx, previous.seq);
        await store.put(record);
        continue;
      }
      // After a re-sign the id holds the old intent until that one settles or fails: keep the
      // new one, so pay() with this paymentId later finds the receipt or sends it again.
      if (code === ErrorCode.PAYMENT_ID_CONFLICT && resigns > 0) throw outcome.error;
      await store.delete(ctx.paymentId);
      throw outcome.error;
    }
  });
}

async function resolvePayee(
  payee: PayParams['payee'],
  payeeUrl: PayParams['payeeUrl'],
  fetchImpl: typeof globalThis.fetch,
): Promise<{ wellKnown: AgentpayWellKnown; base: URL }> {
  if (typeof payee === 'string' || payee instanceof URL) {
    const base = new URL(payee);
    const url = new URL('/.well-known/agentpay.json', base);
    const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
    return {
      wellKnown: fromWire(AgentpayWellKnownSchema, await peerJson(res, `GET ${url}`)),
      base,
    };
  }
  if (payeeUrl === undefined) {
    throw new TypeError('a well-known document as payee needs payeeUrl to resolve payEndpoint');
  }
  return {
    wellKnown: fromWire(AgentpayWellKnownSchema, toWire(AgentpayWellKnownSchema, payee)),
    base: new URL(payeeUrl),
  };
}

/**
 * A relayed payment's terms. The schema ties `fee` and `quoteEndpoint` to `relayThirdParty` (a
 * relay with no route to price its gas part is malformed), so this throws only for a payee that
 * does not relay.
 */
function relayOf(wellKnown: AgentpayWellKnown, base: URL): Relay {
  const { fee, quoteEndpoint } = wellKnown;
  if (!wellKnown.relayThirdParty || fee === undefined || quoteEndpoint === undefined) {
    throw new TypeError(
      `payee ${base} does not relay to third-party receivers: it pays only ${wellKnown.receiver}`,
    );
  }
  return { schedule: fee, quoteEndpoint: new URL(quoteEndpoint, base).toString() };
}

/**
 * Relay terms, delegation, quote, intent, signature. The relay's quote and the payer's code are
 * checked before anything is signed; `seq` is Calibur's getSeq(lane) (0 before the first
 * delegation) unless a re-sign pins it.
 */
async function signFresh(ctx: Context, pinnedSeq?: bigint): Promise<StoredPayment> {
  const relayed = ctx.relay === undefined ? undefined : await relayTerms(ctx, ctx.relay);
  const fee = relayed?.fee;
  const { authorization, delegate } = await payerDelegation(ctx.client, ctx.signer);
  const quote = await quoteExactOut({
    client: ctx.client,
    sellToken: ctx.sellToken,
    buyToken: ctx.buyToken,
    buyAmount: ctx.amount + (fee?.amount ?? 0n),
    ...(ctx.slippageBps === undefined ? {} : { slippageBps: ctx.slippageBps }),
  });
  if (ctx.maxSellAmount !== undefined && quote.sellAmountMax > ctx.maxSellAmount) {
    const plusFee = fee === undefined ? '' : ` plus a fee of ${fee.amount}`;
    throw new AgentpayError(
      ErrorCode.BUDGET_EXCEEDED,
      `${ctx.amount}${plusFee} of ${ctx.buyToken} needs up to ${quote.sellAmountMax} of ${ctx.sellToken}, above maxSellAmount ${ctx.maxSellAmount}`,
    );
  }
  const seq =
    pinnedSeq ??
    (authorization !== undefined
      ? 0n
      : await readContract(ctx.client, {
          address: ctx.signer.address,
          abi: CALIBUR_ABI,
          functionName: 'getSeq',
          args: [ctx.lane],
        }));
  const intent: PayIntent = {
    v: 2,
    chainId: BASE.id,
    payer: getAddress(ctx.signer.address),
    receiver: ctx.receiver,
    buyToken: ctx.buyToken,
    buyAmount: ctx.amount,
    sellToken: ctx.sellToken,
    sellAmountMax: quote.sellAmountMax,
    validTo: ctx.now() + VALID_FOR_SECONDS,
    lane: ctx.lane,
    seq,
    ...(fee === undefined ? {} : { fee }),
    appData: appDataOf(ctx.paymentId),
  };
  // Rule 5: a relayed batch is built for the executor the payee's quote names and checked against
  // its well-known's. A direct payment has the well-known's alone, which the schema holds to not
  // address(0): that is all its check can refuse.
  const payment = await signPayment(
    intent,
    quote.route,
    relayed?.executor ?? ctx.wellKnown.executor,
    {
      signer: ctx.signer,
      paymentId: ctx.paymentId,
      payeeExecutor: ctx.wellKnown.executor,
      delegate,
      ...(authorization === undefined ? {} : { authorization }),
    },
  );
  return {
    paymentId: ctx.paymentId,
    endpoint: ctx.endpoint,
    body: JSON.stringify(toWire(SignedPaymentSchema, payment)),
    status: 'pending',
    updatedAt: Date.now(),
  };
}

/**
 * A relayed payment's fee and executor, from the payee's quote endpoint now. The fee is
 * feeFor(amount, the payee's schedule, gas with headroom): verify recomputes the gas part
 * (buyToken units) when the payment arrives and refuses a fee below it, so the quoted gas alone
 * fails on any rise in between. A fee of 0 is no fee. The executor is the quote's, a second
 * source beside the well-known's.
 */
async function relayTerms(
  ctx: Context,
  relay: Relay,
): Promise<{ fee: Fee | undefined; executor: Address }> {
  const { gasUsdc, executor } = await quotedGas(ctx, relay);
  const gas = withHeadroom(gasUsdc, ctx.gasHeadroomBps);
  const amount = feeFor(ctx.amount, relay.schedule, gas);
  return { fee: amount > 0n ? { to: relay.schedule.to, amount } : undefined, executor };
}

/**
 * ceil(gasUsdc * (10_000 + bps) / 10_000): with bps > 0, at least one unit over any gas above 0.
 * A quoted gas of 0 stays 0: a payee that charges no gas has none to rise.
 */
function withHeadroom(gasUsdc: bigint, bps: number): bigint {
  return (gasUsdc * BigInt(10_000 + bps) + 9_999n) / 10_000n;
}

/**
 * `GET <quoteEndpoint>?receiver&buyAmount&sellToken`: the gas part of the payee's fee now, and the
 * executor that quote is for, refused (EXECUTOR_NOT_PAYEE) unless it is the well-known's.
 */
async function quotedGas(
  ctx: Context,
  { schedule, quoteEndpoint }: Relay,
): Promise<{ gasUsdc: bigint; executor: Address }> {
  const url = new URL(quoteEndpoint);
  url.searchParams.set('receiver', ctx.receiver);
  url.searchParams.set('buyAmount', ctx.amount.toString());
  url.searchParams.set('sellToken', ctx.sellToken);
  const res = await ctx.fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    const error = await errorOf(res);
    if (error !== undefined) {
      throw new PeerRefusal('GET', url.toString(), res.status, error.code, error.detail);
    }
    throw new Error(`GET ${url} answered ${res.status}`);
  }
  const quote = fromWire(AgentpayQuoteSchema, await peerJson(res, `GET ${url}`));
  if (quote.fee === undefined || !isAddressEqual(quote.fee.to, schedule.to)) {
    throw new AgentpayError(
      ErrorCode.FEE_MISMATCH,
      `GET ${url} quotes a fee to ${quote.fee?.to ?? 'nobody'}, not the advertised ${schedule.to}`,
    );
  }
  // Rule 5, before the authorization is signed too; signPayment checks the batch against it again.
  assertExecutorChosen(quote.executor, ctx.wellKnown.executor);
  return { gasUsdc: quote.fee.gasUsdc, executor: quote.executor };
}

/** A stored payment is only resumed by a pay() for the same payee, amount and tokens. */
function assertResumable(ctx: Context, record: StoredPayment): void {
  const { intent } = fromWire(SignedPaymentSchema, JSON.parse(record.body));
  if (
    record.endpoint !== ctx.endpoint ||
    intent.buyAmount !== ctx.amount ||
    !isAddressEqual(intent.buyToken, ctx.buyToken) ||
    !isAddressEqual(intent.sellToken, ctx.sellToken) ||
    !isAddressEqual(intent.receiver, ctx.receiver) ||
    intent.lane !== ctx.lane
  ) {
    throw new AgentpayError(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `paymentId ${ctx.paymentId} is stored for a different payment (${intent.buyAmount} of ${intent.buyToken} to ${record.endpoint})`,
    );
  }
}

/** POSTs `record.body` (the same bytes every time) until the payee settles or refuses it. */
async function send(ctx: Context, record: StoredPayment): Promise<SendOutcome> {
  const { validTo } = fromWire(SignedPaymentSchema, JSON.parse(record.body)).intent;
  let lastError: Error = new Error(`payment ${ctx.paymentId} was never sent`);
  let sends = 1;
  for (; sends <= ctx.maxSends; sends++) {
    if (sends > 1) await ctx.sleep(backoffMs(sends - 1, lastError));
    let res: Response;
    try {
      res = await ctx.fetch(record.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: record.body,
      });
    } catch (error) {
      // The response is lost, not the payment: it may be in flight or settled. Same bytes again.
      lastError = new Error(`POST ${record.endpoint} failed: ${(error as Error).message}`, {
        cause: error,
      });
      continue;
    }
    if (res.ok) {
      return {
        kind: 'settled',
        receipt: checkReceipt(ctx, await peerJson(res, `POST ${record.endpoint}`)),
      };
    }
    if (res.status === 429) {
      // RATE_LIMITED: turned away before the payee read the payment, not a refusal of it. The
      // same bytes again after Retry-After, while they still have verify's headroom by then.
      const retryAfter = retryAfterSecs(res);
      lastError = Object.assign(
        new Error(`POST ${record.endpoint} answered 429, retry after ${retryAfter}s`),
        { retryAfter },
      );
      const resendAt = ctx.now() + Math.min(retryAfter, MAX_RETRY_AFTER_SECS);
      if (validTo - resendAt < MIN_HEADROOM_SECS) break;
      continue;
    }
    const error = await errorOf(res);
    if (error?.code === ErrorCode.DUPLICATE_PENDING) {
      lastError = Object.assign(
        new PeerRefusal('POST', record.endpoint, res.status, error.code, error.detail),
        { retryAfter: retryAfterSecs(res) },
      );
      continue;
    }
    if (error === undefined || res.status >= 500) {
      lastError = new Error(`POST ${record.endpoint} answered ${res.status}`);
      continue;
    }
    return {
      kind: 'refused',
      error: new PeerRefusal('POST', record.endpoint, res.status, error.code, error.detail),
    };
  }
  return {
    kind: 'unresolved',
    error: new Error(
      `payment ${ctx.paymentId} is unresolved after ${Math.min(sends, ctx.maxSends)} sends; it is kept, and pay() with this paymentId re-sends it`,
      { cause: lastError },
    ),
  };
}

/** `GET <payEndpoint>/<paymentId>`: the cached receipt, or undefined while there is none. */
async function lookup(ctx: Context): Promise<RelayReceipt | undefined> {
  try {
    const res = await ctx.fetch(`${ctx.endpoint}/${ctx.paymentId}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return undefined;
    return checkReceipt(ctx, await peerJson(res, `GET ${ctx.endpoint}/${ctx.paymentId}`));
  } catch {
    return undefined;
  }
}

function checkReceipt(ctx: Context, wire: unknown): RelayReceipt {
  const receipt = fromWire(RelayReceiptSchema, wire);
  if (receipt.paymentId !== ctx.paymentId || receipt.received !== ctx.amount) {
    throw new AgentpayError(
      ErrorCode.AMOUNT_MISMATCH,
      `payee receipt is for ${receipt.paymentId} (${receipt.received}), not ${ctx.paymentId} (${ctx.amount})`,
    );
  }
  return receipt;
}

/**
 * A payee's or relayer's document (a well-known, a quote, a receipt) read through the capped
 * reader: a document's cap, a peer's deadline. One too large, too slow or not JSON is an Error
 * naming the request (`what`) in fixed words, never any of the answer's text.
 */
async function peerJson(res: Response, what: string): Promise<unknown> {
  try {
    return await readCappedJson(res, {
      maxBytes: PEER_DOCUMENT_MAX_BYTES,
      timeoutMs: PEER_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof PeerAnswerError) throw new Error(`${what}: ${error.message}`);
    throw error;
  }
}

/**
 * A payee's error answer `{ code, detail }`, read through the capped reader (an error's cap, a
 * peer's deadline); undefined for anything else. Its code picks what `pay` does next; its
 * `detail` is the peer's own sentence, which only a `PeerRefusal` carries on, apart from its
 * message, as the peer's words.
 */
async function errorOf(res: Response): Promise<{ code: ErrorCode; detail: string } | undefined> {
  try {
    return AgentpayErrorSchema.parse(
      await readCappedJson(res, {
        maxBytes: PEER_ERROR_MAX_BYTES,
        timeoutMs: PEER_READ_TIMEOUT_MS,
      }),
    );
  } catch {
    return undefined;
  }
}

function retryAfterSecs(res: Response): number {
  const secs = Number(res.headers.get('retry-after'));
  return Number.isFinite(secs) && secs > 0 ? secs : 1;
}

/** The longest Retry-After honoured; a longer one is waited out this long. */
const MAX_RETRY_AFTER_SECS = 30;

function backoffMs(attempt: number, lastError: Error): number {
  const retryAfter = (lastError as { retryAfter?: number }).retryAfter;
  if (retryAfter !== undefined) return Math.min(retryAfter, MAX_RETRY_AFTER_SECS) * 1_000;
  return Math.min(250 * 2 ** (attempt - 1), 4_000);
}
