import { ADDR, AgentpayError, assertChainId, BASE, ErrorCode } from '@agentpay/core';
import { type PaymentPolicy, x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type {
  PaymentRequired,
  PaymentRequirements,
  SchemeClientHooks,
  SchemeNetworkClient,
} from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import {
  type Address,
  type Client,
  erc20Abi,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  type TypedDataDefinition,
} from 'viem';
import { getChainId, readContract } from 'viem/actions';
import {
  CHANNEL_SCHEME,
  ChannelClient,
  type ChannelSigner,
  RESYNC_ERRORS,
} from './channel/index.ts';
import { newPaymentId } from './pay.ts';
import type { PaymentRail, RailOffer } from './rail.ts';
import {
  PAYMENT_REQUIRED_MAX_CHARS,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  peerWord,
  readCappedJson,
} from './read-capped.ts';
import {
  AGENTPAY_SWAP_SCHEME,
  AgentpaySwapClientScheme,
  agentpaySwapExtra,
  agentpaySwapOffer,
} from './schemes/agentpaySwapClient.ts';
import {
  BatchSettlementChannelScheme,
  type ChannelStep,
  channelPaymentOf,
} from './schemes/batchSettlementClient.ts';
import { derivePaymentId, InsufficientFundsError, withPaymentId } from './schemes/common.ts';
import { MemoryStore, type PayerStore, type StoredPayment } from './store.ts';

const DAY_SECS = 86_400;

/** Spend limits in USDC units (6 decimals), checked before anything is signed. */
export interface AgentpayBudget {
  /**
   * The most one paid request may cost: its `requirements.amount`, or for agentpay-swap the offer
   * (agentpaySwapOffer: the amount plus the headroom on its gas part).
   */
  perCall: bigint;
  /** The most this fetch signs for in any rolling 24 h; null for no daily limit. */
  perDay: bigint | null;
}

/**
 * When the fetch may move USDC into a batch-settlement channel. Escrow is not spend (closeChannel
 * refunds what was not charged), so it is not counted against the budget; each voucher is.
 */
export interface ChannelPolicy {
  /** A new channel's escrow: an amount, or `'all'` the free USDC. */
  deposit: bigint | 'all';
  /** What a top-up adds when the next voucher would exceed the balance. Default `deposit`. */
  topUp?: bigint | 'all';
  /**
   * Finding 3.3.4 of Cantina's security review of x402BatchSettlement (2026-05-05): the highest
   * cumulative this payer signs for a channel.
   */
  maxClaimable?: bigint;
}

export interface AgentpayFetchOptions {
  /**
   * A Base RPC (or a Base fork, chainId 8453): balances, channels, code, getSeq and quotes. The
   * Base half, with `signer`: given together or not at all.
   */
  client?: Client;
  /** The payer key: Calibur batches, the 7702 authorization, ERC-3009 and voucher typed data. */
  signer?: ChannelSigner;
  /**
   * Ways to pay on networks other than Base, consulted in order: an accept goes to the first rail
   * that offers it funded, else the first that offers it. An accept on Base goes to the Base half
   * when it is given. At least one rail, or the Base half, is required.
   */
  rails?: readonly PaymentRail[];
  budget: AgentpayBudget;
  /**
   * Signed payments (and channel records) between the first send and the payee's answer. Default:
   * a process-wide MemoryStore.
   */
  store?: PayerStore;
  /** Absent: no channel is opened or topped up, only vouchers on one already open. */
  channel?: ChannelPolicy;
  /** The tokens this payer will sell through agentpay-swap, in order. Default WETH. */
  sellTokens?: readonly Address[];
  /** Per sell token, a ceiling on a swap's `sellAmountMax` (BUDGET_EXCEEDED above it). */
  maxSellAmounts?: Readonly<Record<Address, bigint>>;
  /** agentpay-swap quote slippage. Default 50. */
  slippageBps?: number;
  /**
   * The caller's key for one logical request; the payment-identifier is derived from it with the
   * method and URL, so a retry under the same key re-sends the held payment. Default: the
   * `Idempotency-Key` header. No key: a random identifier per call.
   */
  paymentKey?: (request: Request) => string | undefined;
  fetch?: typeof globalThis.fetch;
  /** Unix seconds, for the perDay window. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Sends of one signed payment (lost responses, 5xx, a pending duplicate) before giving up. Default 4. */
  maxSends?: number;
  /** Payments signed for one request (one a 402 refused is replaced once; see createAgentpayFetch). Default 2. */
  maxPayments?: number;
}

const defaultStore = new MemoryStore();

// One paid request at a time per (payer, payee): channel vouchers are cumulative and swap seqs
// are read from chain, so the next payment is built after the previous one was answered.
const payees = new Map<string, Promise<void>>();

async function withPayee<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = payees.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  payees.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (payees.get(key) === tail) payees.delete(key);
  }
}

/** Every key, in sorted order (no two requests wait on each other's second key). */
function withPayees<T>(keys: readonly string[], run: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...new Set(keys)].sort();
  if (first === undefined) return run();
  return withPayee(first, () => withPayees(rest, run));
}

/**
 * The perDay window: what was signed for in the last 24 h, by payment-identifier, or by its signed
 * bytes once a 402 left it unproven (see refused), and then only until it can no longer settle.
 */
class Spend {
  private readonly signed = new Map<string, { at: number; amount: bigint; until?: number }>();
  private readonly budget: AgentpayBudget;
  private readonly now: () => number;

  constructor(budget: AgentpayBudget, now: () => number) {
    this.budget = budget;
    this.now = now;
  }

  /** What is left of perDay, or null with no daily limit. */
  left(): bigint | null {
    const now = this.now();
    let spent = 0n;
    for (const [id, entry] of this.signed) {
      if (entry.at <= now - DAY_SECS || (entry.until ?? Infinity) <= now) this.signed.delete(id);
      else spent += entry.amount;
    }
    return this.budget.perDay === null ? null : this.budget.perDay - spent;
  }

  allows(amount: bigint): boolean {
    const left = this.left();
    return amount <= this.budget.perCall && (left === null || amount <= left);
  }

  reserve(paymentId: string, amount: bigint): void {
    this.release(paymentId);
    if (!this.allows(amount)) throw this.exceeded(amount);
    this.signed.set(paymentId, { at: this.now(), amount });
  }

  release(paymentId: string): void {
    this.signed.delete(paymentId);
  }

  /**
   * Counts what `paymentId` counted under `key` instead: a payment signed next under the id counts
   * beside it. With `until` (unix seconds), only until then, or until its 24 h end if sooner.
   */
  move(paymentId: string, key: string, until?: number): void {
    const entry = this.signed.get(paymentId) ?? this.signed.get(key);
    if (entry === undefined) return;
    this.signed.delete(paymentId);
    this.signed.set(key, until === undefined ? entry : { ...entry, until });
  }

  /** BUDGET_EXCEEDED for `amount`, naming the rails that could not offer (`failed`), if any. */
  exceeded(amount: bigint, failed: readonly RailFailure[] = []): AgentpayError {
    const { note, cause } = railFailures(failed);
    const left = this.left();
    const day =
      left === null ? 'there is no perDay' : `${left} of perDay ${this.budget.perDay} is left`;
    return new AgentpayError(
      ErrorCode.BUDGET_EXCEEDED,
      `the payee asks ${amount}; perCall is ${this.budget.perCall} and ${day}${note}`,
      cause === undefined ? undefined : { cause },
    );
  }
}

type ChannelView =
  | { state: 'none' }
  | { state: 'open'; balance: bigint; charged: bigint }
  /** Exiting, or a config the channel client refuses: never paid through. */
  | { state: 'closed' };

/** A rail's offer for one accept: the rail that pays it, and what the budget counts. */
interface Offered {
  rail: PaymentRail;
  offer: RailOffer;
}

/** What the payer can pay with right now, read before the x402 policy runs (policies are sync). */
interface Funds {
  usdc: bigint;
  channels: Map<PaymentRequirements, ChannelView>;
  /** Sell-token balances, by lower-cased address. */
  held: Map<string, bigint>;
  /** The accepts a rail offered (none on Base when the Base half is given), by accept. */
  offers: Map<PaymentRequirements, Offered>;
  /** The rails whose `offers` threw for this 402: they offer nothing for it. */
  failed: RailFailure[];
}

/** A rail whose `offers` threw, and what it threw. */
interface RailFailure {
  rail: PaymentRail;
  error: unknown;
}

/**
 * What a payment refused for want of a way to pay says of the rails that could not offer: a
 * message tail (empty when none failed) and the cause (the one error, or an AggregateError). A
 * rail's error is named by its class, never its message: that can carry what a chain's RPC or
 * a payee answered. The error itself stays the cause.
 */
function railFailures(failed: readonly RailFailure[]): { note: string; cause?: unknown } {
  const [only] = failed;
  if (only === undefined) return { note: '' };
  const note = failed
    .map(({ rail, error }) => `; rail ${rail.id} could not offer: ${errorClassOf(error)}`)
    .join('');
  const cause =
    failed.length === 1
      ? only.error
      : new AggregateError(
          failed.map((f) => f.error),
          `${failed.length} rails could not offer`,
        );
  return { note, cause };
}

/**
 * An error as a fixed class: its name, and its `reason`, `kind` or `code` when that is a short
 * token (a Solana rail's refusal reason, a chain read's kind), never its message.
 */
function errorClassOf(error: unknown): string {
  if (!(error instanceof Error)) return 'a value that is not an Error';
  const name = peerWord(error.name) ?? 'Error';
  const { reason, kind, code } = error as { reason?: unknown; kind?: unknown; code?: unknown };
  const detail = peerWord(reason) ?? peerWord(kind) ?? peerWord(code);
  return detail === undefined ? name : `${name} (${detail})`;
}

/** The most offers a refusal names one by one; the rest are counted. */
const OFFERS_LISTED = 8;

/**
 * What a payee offered, for a refusal: each accept as `<scheme> <asset>` where both are short
 * tokens (`peerWord`), at most OFFERS_LISTED of them, and the rest counted: those over the list,
 * and those whose words are not tokens (a sentence, a URL), which are never repeated.
 */
function offersNamed(accepts: readonly PaymentRequirements[], of: 'accept' | 'scheme'): string {
  const named: string[] = [];
  let unnamed = 0;
  for (const req of accepts) {
    const scheme = peerWord(req.scheme);
    const asset = of === 'scheme' ? '' : peerWord(req.asset);
    if (scheme === undefined || asset === undefined) unnamed++;
    else named.push(of === 'scheme' ? scheme : `${scheme} ${asset}`);
  }
  if (accepts.length === 0) return 'none';
  const parts = named.slice(0, OFFERS_LISTED);
  if (named.length > parts.length) parts.push(`and ${named.length - parts.length} more`);
  if (unnamed > 0) parts.push(`${parts.length === 0 ? '' : 'and '}${unnamed} it could not name`);
  return parts.join(', ');
}

interface Plan {
  requirements: PaymentRequirements;
  step?: ChannelStep;
  /** A rail payment: the rail, its cost and its scheme bound to `requirements`. */
  rail?: { rail: PaymentRail; cost: bigint; scheme: SchemeNetworkClient };
}

/** The Base half: what pays an accept on Base. */
interface Base {
  client: Client;
  payer: Address;
  channels: ChannelClient;
  exact: ExactEvmScheme;
  swap: AgentpaySwapClientScheme;
  chainChecked: Promise<void> | undefined;
}

/** The rail that signed a payment (by its PAYMENT-SIGNATURE), and when, in the spend clock. */
interface RailSigned {
  rail: PaymentRail;
  at: number;
}

interface Context {
  base: Base | undefined;
  rails: readonly PaymentRail[];
  /** What the payment-identifier is derived from: the Base payer, else the first rail's. */
  payer: string;
  /** Rail payments between signature and answer, by PAYMENT-SIGNATURE. */
  railSigned: Map<string, RailSigned>;
  store: PayerStore;
  spend: Spend;
  now: () => number;
  channel: ChannelPolicy | undefined;
  sellTokens: Address[];
  fetch: typeof globalThis.fetch;
  sleep: (ms: number) => Promise<void>;
  maxSends: number;
  maxPayments: number;
}

/**
 * A `fetch` that answers a payee's x402 402 by paying, within `budget`, and sends the request
 * again with the payment. The accept is chosen in this order:
 *
 * 1. `batch-settlement` on a channel already open to this payTo (topped up per `channel` when the
 *    balance is short), or a new channel when `channel` allows one;
 * 2. the first `exact` accept, in the payee's order, that the free USDC on Base covers or a rail
 *    offers funded;
 * 3. `agentpay-swap` from a held `sellTokens` entry;
 * 4. any other accept a rail offers funded;
 *
 * and else BUDGET_EXCEEDED (nothing within the budget) or InsufficientFundsError. The budget counts
 * an accept on Base at its USDC amount (costOf) and one a rail pays at the rail's `cost`, every
 * payment in the one perDay window. Channels and agentpay-swap are Base's: they need the Base half
 * (`client` and `signer`); a rail needs no Base half, and an accept on Base goes to it only when
 * the Base half is not given. Every payment
 * carries a payment-identifier stable for the logical request, and the signed payment is stored
 * before it is sent: a lost response, a 5xx or a pending duplicate re-sends those exact bytes,
 * never a second signature. Only a 402 leads to a new one: one refusing the payment outright
 * (refusedOutright), or any 402 to an unkeyed request, the first payment still counted against
 * the budget beside it (refused outright, until it can no longer settle: settlesUntil). Any
 * other 402 to a keyed request is returned, the payment held for a retry under the key to re-send
 * (bar a channel voucher the payee says is behind; see refused). For a rail's payment, the rail
 * says which 402 errors refuse it outright and until when it can settle.
 */
export function createAgentpayFetch(options: AgentpayFetchOptions): typeof globalThis.fetch {
  const { perCall, perDay } = options.budget;
  if (perCall < 0n || (perDay !== null && perDay < 0n)) {
    throw new RangeError(`budget perCall ${perCall} / perDay ${perDay} is negative`);
  }
  const { client, signer } = options;
  const rails = [...(options.rails ?? [])];
  if ((client === undefined) !== (signer === undefined)) {
    throw new TypeError(
      `client and signer are the Base half, given together or not at all (only ${client === undefined ? 'signer' : 'client'} is given)`,
    );
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const store = options.store ?? defaultStore;
  const sellTokens = (options.sellTokens ?? [ADDR.WETH]).map((token) => getAddress(token));
  const base: Base | undefined =
    client === undefined || signer === undefined
      ? undefined
      : {
          client,
          payer: getAddress(signer.address),
          channels: new ChannelClient({ client, signer, store, fetch: fetchImpl }),
          exact: new ExactEvmScheme({
            address: getAddress(signer.address),
            signTypedData: (typedData) => signer.signTypedData(typedData as TypedDataDefinition),
          }),
          swap: new AgentpaySwapClientScheme({
            client,
            signer,
            sellTokens,
            ...(options.maxSellAmounts === undefined
              ? {}
              : { maxSellAmounts: options.maxSellAmounts }),
            ...(options.slippageBps === undefined ? {} : { slippageBps: options.slippageBps }),
          }),
          chainChecked: undefined,
        };
  const payer = base?.payer ?? rails[0]?.payer;
  if (payer === undefined) {
    throw new TypeError(
      'createAgentpayFetch pays through Base (client and signer) or a rail: neither is given',
    );
  }
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const ctx: Context = {
    base,
    rails,
    payer,
    railSigned: new Map(),
    store,
    spend: new Spend(options.budget, now),
    now,
    channel: options.channel,
    sellTokens,
    fetch: fetchImpl,
    sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    maxSends: options.maxSends ?? 4,
    maxPayments: options.maxPayments ?? 2,
  };
  const keyOf =
    options.paymentKey ?? ((request) => request.headers.get('idempotency-key') ?? undefined);

  return async function agentpayFetch(input, init) {
    const request = new Request(input, init);
    const key = keyOf(request);
    const paymentId =
      key === undefined
        ? newPaymentId()
        : derivePaymentId(ctx.payer, request.method, request.url, key);
    const held = key === undefined ? undefined : await ctx.store.get(paymentId);
    if (held !== undefined) {
      const accepted = decodePaymentSignatureHeader(held.body).accepted;
      return withPayees(payeeKeys(ctx, [accepted]), () =>
        paid(ctx, request, { paymentId, keyed: true }, { held }),
      );
    }
    const response = await ctx.fetch(request.clone());
    const required = response.status === 402 ? paymentRequiredOf(response) : undefined;
    if (required === undefined) return response;
    return withPayees(payeeKeys(ctx, required.accepts), () =>
      paid(ctx, request, { paymentId, keyed: key !== undefined }, { response }),
    );
  };
}

/**
 * Sends the held payment (or pays the 402 `response`) until the payee answers something other
 * than a 402, a 402 leaves a keyed payment held (see refused), or `maxPayments` payments were
 * refused (that 402 is returned).
 */
async function paid(
  ctx: Context,
  request: Request,
  { paymentId, keyed }: { paymentId: string; keyed: boolean },
  start: { held: StoredPayment } | { response: Response },
): Promise<Response> {
  let record = 'held' in start ? start.held : undefined;
  let response = 'held' in start ? await send(ctx, request, start.held) : start.response;
  for (let payments = 0; ; payments++) {
    if (response.status !== 402) {
      if (record !== undefined) await answered(ctx, record, response, keyed);
      return response;
    }
    const required = paymentRequiredOf(response);
    if (record !== undefined && !(await refused(ctx, record, response, required, keyed))) {
      return response;
    }
    if (required === undefined || payments >= ctx.maxPayments) return response;
    await response.body?.cancel();
    record = await sign(ctx, request, paymentId, required);
    response = await send(ctx, request, record);
  }
}

/** Snapshot, x402 policy and selector, budget reservation, signature; stored before it is sent. */
async function sign(
  ctx: Context,
  request: Request,
  paymentId: string,
  required: PaymentRequired,
): Promise<StoredPayment> {
  const origin = new URL(request.url).origin;
  const base = onBase(ctx, required.accepts) ? ctx.base : undefined;
  if (base !== undefined) {
    base.chainChecked ??= getChainId(base.client)
      .then((chainId) => assertChainId({ chainId }))
      .catch((error: unknown) => {
        base.chainChecked = undefined;
        throw error;
      });
    await base.chainChecked;
  }
  const funds = await observe(ctx, base, required.accepts, origin);
  // With rails, a 402 nothing can price is refused here, naming any rail that could not offer:
  // x402Client would refuse it with no word of them (or, without the Base half, no scheme at all).
  if (
    ctx.rails.length > 0 &&
    !required.accepts.some((req) => priceOf(ctx, funds, req) !== undefined)
  ) {
    throw unpriced(ctx, required.accepts, funds);
  }
  let plan: Plan | undefined;
  // Read through a call: the policy sets `plan` inside x402Client, out of this body's flow analysis.
  const chosen = (): Plan['rail'] => plan?.rail;
  const client = new x402Client((_version, accepts) => {
    const [only] = accepts;
    if (only === undefined || accepts.length !== 1) {
      throw new Error(`the agentpay policy left ${accepts.length} accepts, not 1`);
    }
    return only;
  });
  client.setSpendControls(false);
  if (ctx.base !== undefined) {
    client.register(BASE.caip2, ctx.base.exact);
    client.register(
      BASE.caip2,
      new BatchSettlementChannelScheme({
        channels: ctx.base.channels,
        payee: origin,
        step: () => plan?.step ?? { kind: 'voucher' },
      }),
    );
    client.register(BASE.caip2, ctx.base.swap);
  }
  const railSchemes = new Set<string>();
  for (const [req] of funds.offers) {
    const kind = `${req.network}\n${req.scheme}`;
    if (railSchemes.has(kind)) continue;
    railSchemes.add(kind);
    client.register(
      req.network,
      railScheme(req.scheme, () => {
        if (plan?.rail === undefined) {
          throw new Error(`no rail payment was chosen for ${req.scheme} on ${req.network}`);
        }
        return plan.rail.scheme;
      }),
    );
  }
  client.registerPolicy(budgetPolicy(ctx, funds));
  client.registerPolicy((_version, accepts) => {
    plan = choose(ctx, accepts, funds, { origin, paymentId });
    return [plan.requirements];
  });
  client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
    ctx.spend.reserve(paymentId, plan?.rail?.cost ?? costOf(selectedRequirements));
  });
  client.onPaymentCreationFailure(async () => {
    ctx.spend.release(paymentId);
  });
  const payload = await client.createPaymentPayload({
    ...required,
    extensions: withPaymentId(required.extensions, paymentId),
  });
  const record: StoredPayment = {
    paymentId,
    endpoint: request.url,
    body: encodePaymentSignatureHeader(payload),
    status: 'pending',
    updatedAt: Date.now(),
  };
  const signedBy = chosen()?.rail;
  if (signedBy !== undefined) ctx.railSigned.set(record.body, { rail: signedBy, at: ctx.now() });
  await ctx.store.put(record);
  return record;
}

/**
 * The x402 scheme registered for a (network, scheme) rails offered: it signs with the scheme the
 * chosen rail bound to the chosen quote (`bound`), its hooks included, and with nothing else.
 */
function railScheme(scheme: string, bound: () => SchemeNetworkClient): SchemeNetworkClient {
  const hooks: SchemeClientHooks = {
    onBeforePaymentCreation: async (context) =>
      bound().schemeHooks?.onBeforePaymentCreation?.(context),
    onAfterPaymentCreation: async (context) =>
      bound().schemeHooks?.onAfterPaymentCreation?.(context),
    onPaymentCreationFailure: async (context) =>
      bound().schemeHooks?.onPaymentCreationFailure?.(context),
  };
  return {
    scheme,
    schemeHooks: hooks,
    createPaymentPayload: (x402Version, requirements, context) =>
      bound().createPaymentPayload(x402Version, requirements, context),
  };
}

/** Whether the Base half pays `req`: it is given, and `req` is on Base. */
function isBase(ctx: Context, req: PaymentRequirements): boolean {
  return ctx.base !== undefined && req.network === BASE.caip2;
}

/** Whether the Base half is read for this 402: it pays one of its accepts. */
function onBase(ctx: Context, accepts: readonly PaymentRequirements[]): boolean {
  return accepts.some((req) => isBase(ctx, req));
}

/** What the budget counts for `req`: a rail's cost, its Base USDC cost (costOf), else unpriced. */
function priceOf(ctx: Context, funds: Funds, req: PaymentRequirements): bigint | undefined {
  const offered = funds.offers.get(req);
  if (offered !== undefined) return offered.offer.cost;
  const baseUsdc =
    isBase(ctx, req) &&
    /^[1-9]\d*$/.test(req.amount) &&
    isAddress(req.asset, { strict: false }) &&
    isAddressEqual(req.asset, ADDR.USDC);
  return baseUsdc ? costOf(req) : undefined;
}

/**
 * No accept of `accepts` is one the budget can price (priceOf). Marked `unpriced`, so a caller with
 * any copy of the SDK tells it from another TypeError by that mark, never by its message: its
 * message is the SDK's, each accept named by its short tokens only.
 */
function unpriced(
  ctx: Context,
  accepts: readonly PaymentRequirements[],
  funds: Funds,
): TypeError & { readonly unpriced: true } {
  const railIds = ctx.rails.map((rail) => rail.id).join(', ');
  const what =
    ctx.rails.length === 0
      ? 'priced in Base USDC'
      : ctx.base === undefined
        ? `offered by a rail (${railIds})`
        : `priced in Base USDC or offered by a rail (${railIds})`;
  const { note, cause } = railFailures(funds.failed);
  const error = new TypeError(
    `no accept is ${what} (${offersNamed(accepts, 'accept')})${note}`,
    cause === undefined ? undefined : { cause },
  );
  return Object.assign(error, { unpriced: true as const });
}

/** Drops what the budget does not allow; nothing left is BUDGET_EXCEEDED. */
function budgetPolicy(ctx: Context, funds: Funds): PaymentPolicy {
  return (_version, accepts) => {
    const priced = accepts.filter((req) => priceOf(ctx, funds, req) !== undefined);
    if (priced.length === 0) throw unpriced(ctx, accepts, funds);
    const amountOf = (req: PaymentRequirements): bigint => priceOf(ctx, funds, req) ?? 0n;
    const within = priced.filter((req) => ctx.spend.allows(amountOf(req)));
    if (within.length > 0) return within;
    throw ctx.spend.exceeded(cheapestOf(priced, amountOf), funds.failed);
  };
}

/**
 * What paying `req` signs for: its amount, or an agentpay-swap offer (agentpaySwapOffer). A swap
 * accept whose extra does not read counts its amount: AgentpaySwapClientScheme reads the same
 * extra first, so it throws before anything is signed.
 */
function costOf(req: PaymentRequirements): bigint {
  if (req.scheme !== AGENTPAY_SWAP_SCHEME) return BigInt(req.amount);
  try {
    return agentpaySwapOffer(req);
  } catch {
    return BigInt(req.amount);
  }
}

/** The selection rule (an x402 policy over the snapshot): one accept, or why none is funded. */
function choose(
  ctx: Context,
  accepts: PaymentRequirements[],
  funds: Funds,
  payment: { origin: string; paymentId: string },
): Plan {
  const amountOf = (req: PaymentRequirements): bigint => BigInt(req.amount);
  const escrow = (want: bigint | 'all'): bigint => (want === 'all' ? funds.usdc : want);
  const policy = ctx.channel;
  const limit = policy?.maxClaimable === undefined ? {} : { maxClaimable: policy.maxClaimable };
  const throughRail = (req: PaymentRequirements, { rail, offer }: Offered): Plan => ({
    requirements: req,
    rail: { rail, cost: offer.cost, scheme: rail.scheme(req, payment) },
  });

  for (const req of accepts) {
    const view = funds.channels.get(req);
    if (req.scheme !== CHANNEL_SCHEME || view?.state !== 'open') continue;
    const next = view.charged + amountOf(req);
    if (next <= view.balance) return { requirements: req, step: { kind: 'voucher' } };
    if (policy === undefined) continue;
    const amount = escrow(policy.topUp ?? policy.deposit);
    if (amount > 0n && amount <= funds.usdc && view.balance + amount >= next) {
      return { requirements: req, step: { kind: 'topUp', amount, ...limit } };
    }
  }
  if (policy !== undefined) {
    for (const req of accepts) {
      if (req.scheme !== CHANNEL_SCHEME || funds.channels.get(req)?.state !== 'none') continue;
      const deposit = escrow(policy.deposit);
      const minDeposit = /^\d+$/.test(String(req.extra?.minDeposit ?? ''))
        ? BigInt(String(req.extra?.minDeposit))
        : 0n;
      if (deposit >= amountOf(req) && deposit >= minDeposit && deposit <= funds.usdc) {
        return { requirements: req, step: { kind: 'open', deposit, ...limit } };
      }
    }
  }
  for (const req of accepts) {
    if (req.scheme !== 'exact') continue;
    const offered = funds.offers.get(req);
    if (offered !== undefined) {
      if (offered.offer.funded) return throughRail(req, offered);
    } else if (isBase(ctx, req) && funds.usdc >= amountOf(req)) {
      return { requirements: req };
    }
  }
  for (const req of accepts) {
    if (req.scheme !== AGENTPAY_SWAP_SCHEME || !isBase(ctx, req)) continue;
    const offered = sellTokensOf(req);
    const held = ctx.sellTokens.some(
      (token) =>
        offered.some((o) => isAddressEqual(o, token)) &&
        (funds.held.get(token.toLowerCase()) ?? 0n) > 0n,
    );
    if (held) return { requirements: req };
  }
  for (const req of accepts) {
    const offered = funds.offers.get(req);
    if (offered?.offer.funded === true) return throughRail(req, offered);
  }
  const schemes = offersNamed(accepts, 'scheme');
  const unfunded = ctx.rails
    .filter((rail) => [...funds.offers.values()].some((offered) => offered.rail === rail))
    .map((rail) => `rail ${rail.id} (${rail.payer}) funds none of its offers`)
    .join('; ');
  const amount = cheapestOf(accepts, (req) => funds.offers.get(req)?.offer.cost ?? amountOf(req));
  const { note, cause } = railFailures(funds.failed);
  let error: InsufficientFundsError;
  // The Base half was read (observe) when one of the accepts is Base's.
  if (ctx.base !== undefined && onBase(ctx, accepts)) {
    error = new InsufficientFundsError(
      `${ctx.base.payer} cannot pay ${amount}: ${funds.usdc} free USDC, no open channel with room, and none of ${ctx.sellTokens.join(', ')} held for agentpay-swap${unfunded === '' ? '' : `; ${unfunded}`}${note} (${schemes} offered)`,
      { amount, asset: ADDR.USDC, held: funds.usdc },
    );
  } else {
    // Without the Base half every priced accept is a rail's: the shortfall is in the cheapest
    // one's asset, in its own chain's form, and a RailOffer says only that it is not funded, not
    // what the payer holds.
    const cheapest = accepts.find((req) => funds.offers.get(req)?.offer.cost === amount);
    error = new InsufficientFundsError(
      `cannot pay ${amount}: ${unfunded}${note} (${schemes} offered)`,
      { amount, asset: cheapest?.asset ?? '', held: 0n },
    );
  }
  if (cause !== undefined) error.cause = cause;
  throw error;
}

/**
 * Free USDC, each batch-settlement channel's state and the sell-token balances (the Base half's,
 * when `base` is given), and what each rail offers.
 */
async function observe(
  ctx: Context,
  base: Base | undefined,
  accepts: PaymentRequirements[],
  origin: string,
): Promise<Funds> {
  const funds: Funds = {
    usdc: 0n,
    channels: new Map(),
    held: new Map(),
    ...(await railOffers(ctx, accepts, origin)),
  };
  if (base === undefined) return funds;
  const balances = new Map<string, Promise<bigint>>();
  const balanceOf = (token: Address): Promise<bigint> => {
    const key = token.toLowerCase();
    let balance = balances.get(key);
    if (balance === undefined) {
      balance = readContract(base.client, {
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [base.payer],
      });
      balances.set(key, balance);
    }
    return balance;
  };
  funds.usdc = await balanceOf(ADDR.USDC);
  for (const req of accepts) {
    if (req.scheme === CHANNEL_SCHEME && req.network === BASE.caip2) {
      funds.channels.set(req, await channelView(base, req));
    }
    if (req.scheme === AGENTPAY_SWAP_SCHEME && req.network === BASE.caip2) {
      const offered = sellTokensOf(req);
      for (const token of ctx.sellTokens) {
        if (offered.some((o) => isAddressEqual(o, token))) {
          funds.held.set(token.toLowerCase(), await balanceOf(token));
        }
      }
    }
  }
  return funds;
}

/**
 * Each rail's offers for the accepts on its networks (bar Base's, when the Base half is given),
 * by accept: the first rail to offer an accept funded, else the first to offer it. An offer is
 * matched to its accept by identity, else by value; one for no accept given, or at no positive
 * cost, is dropped. A rail whose `offers` throws (its chain unreachable, say) offers nothing for
 * this 402, so Base or another rail may pay it; its error is kept for the refusal when nothing can.
 */
async function railOffers(
  ctx: Context,
  accepts: readonly PaymentRequirements[],
  origin: string,
): Promise<Pick<Funds, 'offers' | 'failed'>> {
  const offers = new Map<PaymentRequirements, Offered>();
  const failed: RailFailure[] = [];
  const answers = await Promise.all(
    ctx.rails.map(async (rail) => {
      const mine = accepts.filter(
        (req) => !isBase(ctx, req) && rail.networks.includes(req.network),
      );
      if (mine.length === 0) return { rail, mine, offered: [] };
      try {
        return { rail, mine, offered: await rail.offers(mine, { origin }) };
      } catch (error) {
        failed.push({ rail, error });
        return { rail, mine, offered: [] };
      }
    }),
  );
  for (const { rail, mine, offered } of answers) {
    for (const offer of offered) {
      const json = JSON.stringify(offer.requirements);
      const req =
        mine.find((r) => r === offer.requirements) ?? mine.find((r) => JSON.stringify(r) === json);
      if (req === undefined || offer.cost <= 0n) continue;
      const first = offers.get(req);
      if (first === undefined || (!first.offer.funded && offer.funded)) {
        offers.set(req, { rail, offer });
      }
    }
  }
  // In the rails' order, whichever answered first.
  failed.sort((a, b) => ctx.rails.indexOf(a.rail) - ctx.rails.indexOf(b.rail));
  return { offers, failed };
}

async function channelView(base: Base, req: PaymentRequirements): Promise<ChannelView> {
  let channelId: Hex;
  try {
    channelId = base.channels.channelOf(req).channelId;
  } catch {
    return { state: 'closed' };
  }
  const record = await base.channels.record(channelId);
  if (record === undefined) return { state: 'none' };
  if (record.exit !== undefined) return { state: 'closed' };
  let balance: bigint;
  let charged: bigint;
  if (record.context?.balance !== undefined) {
    balance = BigInt(record.context.balance);
    charged = BigInt(record.context.chargedCumulativeAmount ?? '0');
  } else {
    const chain = await base.channels.readChannel(channelId);
    if (chain.withdrawal.initiatedAt > 0) return { state: 'closed' };
    balance = chain.balance;
    charged = chain.totalClaimed;
  }
  // A record whose open never landed holds nothing: it is opened again, not topped up.
  if (balance === 0n && charged === 0n) return { state: 'none' };
  return { state: 'open', balance, charged };
}

function cheapestOf(
  accepts: readonly PaymentRequirements[],
  amountOf: (req: PaymentRequirements) => bigint = (req) => BigInt(req.amount),
): bigint {
  let cheapest: bigint | undefined;
  for (const req of accepts) {
    const amount = amountOf(req);
    if (cheapest === undefined || amount < cheapest) cheapest = amount;
  }
  return cheapest ?? 0n;
}

function sellTokensOf(req: PaymentRequirements): Address[] {
  try {
    return agentpaySwapExtra(req).sellTokens;
  } catch {
    return [];
  }
}

/**
 * The per-payee queue's keys for a 402's accepts: (payer, payTo) for each payer that could pay one,
 * the Base payer for an accept on Base (or one no rail covers), else each rail covering its network.
 */
function payeeKeys(ctx: Context, accepts: readonly PaymentRequirements[]): string[] {
  return accepts.flatMap((a) => {
    const rails = isBase(ctx, a)
      ? []
      : ctx.rails.filter((rail) => rail.networks.includes(a.network));
    const payers =
      rails.length > 0
        ? rails.map((rail) => rail.payer)
        : ctx.base === undefined
          ? []
          : [ctx.base.payer];
    return payers.map((payer) => `${payer.toLowerCase()}:${String(a.payTo).toLowerCase()}`);
  });
}

/**
 * The rail that signed `record`, and when: as it was signed in this process, else the first rail
 * covering its network (not Base's when the Base half is given), signed when it was stored.
 * Undefined for a Base payment.
 */
function railSignedOf(ctx: Context, record: StoredPayment): RailSigned | undefined {
  if (ctx.rails.length === 0) return undefined;
  const signed = ctx.railSigned.get(record.body);
  if (signed !== undefined) return signed;
  let accepted: PaymentRequirements;
  try {
    accepted = decodePaymentSignatureHeader(record.body).accepted;
  } catch {
    return undefined;
  }
  if (isBase(ctx, accepted)) return undefined;
  const rail = ctx.rails.find((r) => r.networks.includes(accepted.network));
  return rail === undefined ? undefined : { rail, at: Math.floor(record.updatedAt / 1000) };
}

/**
 * The 402's PAYMENT-REQUIRED challenge, or undefined for none, one that does not decode, or one
 * over PAYMENT_REQUIRED_MAX_CHARS (refused before it is decoded).
 */
function paymentRequiredOf(response: Response): PaymentRequired | undefined {
  const header = response.headers.get('payment-required');
  if (header === null || header.length > PAYMENT_REQUIRED_MAX_CHARS) return undefined;
  try {
    return decodePaymentRequiredHeader(header);
  } catch {
    return undefined;
  }
}

/**
 * The request with `record.body` as its PAYMENT-SIGNATURE, sent until an answer that is not a
 * 5xx or a pending duplicate (409 with Retry-After) or `maxSends` ran out. The same bytes every
 * time; a send that never got an answer leaves the payment held.
 */
async function send(ctx: Context, request: Request, record: StoredPayment): Promise<Response> {
  for (let sends = 1; ; sends++) {
    const headers = new Headers(request.headers);
    headers.set('payment-signature', record.body);
    let response: Response;
    try {
      response = await ctx.fetch(new Request(request.clone(), { headers }));
    } catch (error) {
      if (sends >= ctx.maxSends) {
        throw new Error(
          `payment ${record.paymentId} to ${record.endpoint} got no answer after ${sends} sends; it is held, and the same payment key re-sends it`,
          { cause: error },
        );
      }
      await ctx.sleep(backoffMs(sends, undefined));
      continue;
    }
    const pending = response.status === 409 && (await isPendingDuplicate(response));
    if ((response.status >= 500 || pending) && sends < ctx.maxSends) {
      const retryAfter = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      await ctx.sleep(backoffMs(sends, Number.isFinite(retryAfter) ? retryAfter : undefined));
      continue;
    }
    return response;
  }
}

/**
 * Whether a 409 says the payment is a pending duplicate: a Retry-After, or DUPLICATE_PENDING in its
 * JSON body, read from a copy through the capped reader (an error's cap, a peer's deadline), so
 * the 409 itself is still whole for whoever it is handed back to.
 */
async function isPendingDuplicate(response: Response): Promise<boolean> {
  if (response.headers.has('retry-after')) return true;
  try {
    const body = (await readCappedJson(response.clone(), {
      maxBytes: PEER_ERROR_MAX_BYTES,
      timeoutMs: PEER_READ_TIMEOUT_MS,
    })) as { code?: unknown } | null;
    return body?.code === ErrorCode.DUPLICATE_PENDING;
  } catch {
    return false;
  }
}

function backoffMs(sends: number, retryAfterSecs: number | undefined): number {
  if (retryAfterSecs !== undefined && retryAfterSecs > 0)
    return Math.min(retryAfterSecs, 30) * 1_000;
  return Math.min(250 * 2 ** (sends - 1), 4_000);
}

/**
 * The payee answered the paid request. A 2xx (or a successful PAYMENT-RESPONSE) settles the held
 * payment, once: a channel payment moves the stored channel by what the payee charged, and a
 * keyed payment stays stored as settled (a retry under its key re-sends it, and the payee serves
 * its cached answer); an unkeyed one, which nothing can re-send, is dropped. Anything else leaves
 * the payment held.
 */
async function answered(
  ctx: Context,
  record: StoredPayment,
  response: Response,
  keyed: boolean,
): Promise<void> {
  if (record.status === 'settled') return;
  const header = response.headers.get('payment-response');
  const settle = header === null ? undefined : decodePaymentResponseHeader(header);
  if (settle?.success === false || (settle === undefined && !response.ok)) return;
  const rail = railSignedOf(ctx, record);
  ctx.railSigned.delete(record.body);
  const channelPayment = rail === undefined ? channelPaymentOf(record.body) : undefined;
  // Without the payee's PAYMENT-RESPONSE the channel is left as is; a stale one resyncs on 402.
  if (channelPayment !== undefined && settle !== undefined && ctx.base !== undefined) {
    await ctx.base.channels.confirm(channelPayment, settle);
  }
  if (keyed) await ctx.store.put({ ...record, status: 'settled', updatedAt: Date.now() });
  else await ctx.store.delete(record.paymentId);
}

/**
 * The PAYMENT-REQUIRED errors by which a 402 refuses the payment it answers outright (@x402/core
 * and @x402/evm 2.32.0): it matches none of the requirements, its signature does not verify, it
 * pays a recipient other than the one asked, its amount is not the one asked (or the amount asked
 * is no uint256), or its authorization expired. None of them can settle as signed, if the payee
 * says true: it holds the signed payment all the same, so it stays counted until it can no longer
 * settle (settlesUntil). Any other 402 may answer a payment that still settles: a
 * bare re-challenge (a settle that dropped), a nonce already used (it settled), a channel
 * cumulative the payee disputes (RESYNC_ERRORS: the payer's store is behind a voucher the payee
 * holds or claimed), a balance the payer may yet top up, or a payment not valid yet.
 */
export const REFUSED_OUTRIGHT: ReadonlySet<string> = new Set([
  'No matching payment requirements',
  // The signature does not verify.
  'invalid_exact_evm_signature',
  'invalid_exact_evm_failed_to_verify_signature',
  'invalid_exact_evm_failed_to_parse_signature',
  'invalid_exact_evm_non_canonical_signature',
  'invalid_permit2_signature',
  'invalid_batch_settlement_evm_voucher_signature',
  'invalid_batch_settlement_evm_permit2_invalid_signature',
  'invalid_batch_settlement_evm_receive_authorization_signature',
  // The recipient signed is not the one asked.
  'invalid_exact_evm_payload_recipient_mismatch',
  // The amount signed is not the one asked, or the amount asked is no canonical uint256.
  'invalid_exact_evm_required_amount',
  'invalid_exact_evm_payload_authorization_value_mismatch',
  'invalid_exact_evm_authorization_value',
  'permit2_amount_mismatch',
  'permit2_invalid_amount',
  'invalid_batch_settlement_evm_permit2_amount_mismatch',
  // Expired.
  'invalid_exact_evm_payload_authorization_valid_before',
  'permit2_deadline_expired',
  'invalid_batch_settlement_evm_payload_authorization_valid_before',
  'invalid_batch_settlement_evm_permit2_deadline_expired',
]);

/**
 * Whether the 402 `response` refuses the payment it answers outright, by the payee's word: its
 * PAYMENT-REQUIRED error is REFUSED_OUTRIGHT and it carries no PAYMENT-RESPONSE (a settle that was
 * tried may have moved the money, whatever the error says).
 */
export function refusedOutright(response: Response): boolean {
  return refusedBy(response, REFUSED_OUTRIGHT);
}

/** refusedOutright, by the errors `outright` names (REFUSED_OUTRIGHT, or a rail's). */
function refusedBy(response: Response, outright: ReadonlySet<string>): boolean {
  if (response.status !== 402 || response.headers.has('payment-response')) return false;
  const error: unknown = paymentRequiredOf(response)?.error;
  return typeof error === 'string' && outright.has(error);
}

/**
 * The unix second from which the payment a PAYMENT-SIGNATURE `header` holds can no longer settle,
 * whatever the payee said of it: an exact ERC-3009 authorization's validBefore, a Permit2 one's
 * deadline + 1, an agentpay-swap batch's validTo + 1. Undefined for one the payee may settle any
 * time, a channel voucher (the payee claims a cumulative whenever it likes), or one it cannot read.
 */
export function settlesUntil(header: string): number | undefined {
  try {
    const { accepted, payload } = decodePaymentSignatureHeader(header);
    const signed = payload as {
      authorization?: { validBefore?: unknown };
      permit2Authorization?: { deadline?: unknown };
      intent?: { validTo?: unknown };
    };
    if (accepted.scheme === 'exact' && signed.authorization !== undefined) {
      return unixOf(signed.authorization.validBefore);
    }
    const last =
      accepted.scheme === 'exact'
        ? unixOf(signed.permit2Authorization?.deadline)
        : accepted.scheme === AGENTPAY_SWAP_SCHEME
          ? unixOf(signed.intent?.validTo)
          : undefined;
    return last === undefined ? undefined : last + 1;
  } catch {
    return undefined;
  }
}

/** A unix time signed as a number or a decimal string. */
function unixOf(value: unknown): number | undefined {
  const unix = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof unix === 'number' && Number.isSafeInteger(unix) && unix >= 0 ? unix : undefined;
}

/**
 * The payee answered the held payment with a 402; returns whether the next payment for this
 * request may replace it. Whatever the 402 says, the payee holds the signed payment and may yet
 * settle it, so it stays counted, under its signed bytes. A refusal outright (refusedOutright) is
 * dropped and replaced, and counts only until it can no longer settle (settlesUntil): a channel
 * voucher, for its whole day. A keyed one any other 402 answers stays stored and ends the request,
 * so a retry under its key re-sends it byte for byte instead of signing a second payment beside
 * it; an unkeyed one, which nothing can re-send, is dropped and its replacement counts beside it.
 * A channel voucher the payee says is behind (RESYNC_ERRORS) is replaced all the same: vouchers
 * are cumulative, so the one signed after the resync supersedes it, and re-sent as is it would
 * only be refused again.
 * A refused channel payment resyncs the stored channel from chain when the payee says it is
 * behind, or when a deposit did not land.
 * A rail's payment is refused outright by the errors its rail names (`refusedOutright`), and
 * counts until the rail's `settlesUntil` for it.
 */
async function refused(
  ctx: Context,
  record: StoredPayment,
  response: Response,
  required: PaymentRequired | undefined,
  keyed: boolean,
): Promise<boolean> {
  const rail = railSignedOf(ctx, record);
  const outright =
    rail === undefined ? refusedOutright(response) : refusedBy(response, rail.rail.refusedOutright);
  const until = !outright
    ? undefined
    : rail === undefined
      ? settlesUntil(record.body)
      : rail.rail.settlesUntil(record.body, rail.at);
  ctx.spend.move(record.paymentId, record.body, until);
  if (outright || !keyed) {
    ctx.railSigned.delete(record.body);
    await ctx.store.delete(record.paymentId);
  }
  const channelPayment = rail === undefined ? channelPaymentOf(record.body) : undefined;
  const behind = required?.error !== undefined && RESYNC_ERRORS.has(required.error);
  if (
    channelPayment !== undefined &&
    ctx.base !== undefined &&
    (behind || channelPayment.kind === 'deposit')
  ) {
    await ctx.base.channels.resync(channelPayment.payload.accepted, required);
  }
  return outright || !keyed || (behind && channelPayment?.kind === 'voucher');
}
