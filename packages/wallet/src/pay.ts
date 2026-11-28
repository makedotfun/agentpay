import { createHash } from 'node:crypto';
import { ADDR, BASE } from '@agentpay/core';
import {
  AgentpayError,
  type ChannelPolicy,
  type ChannelSigner,
  cleanBodyText,
  cleanPeerText,
  createAgentpayFetch,
  ErrorCode,
  fromViemAccount,
  InsufficientFundsError,
  isAgentpayError,
  isPeerRefusal,
  PAYMENT_REQUIRED_MAX_CHARS,
  type PayerStore,
  type PaymentRail,
  PEER_DETAIL_MAX_CHARS,
  PEER_READ_TIMEOUT_MS,
  PEER_WORD,
  PeerAnswerError,
  paymentIdOf,
  peerWord,
  REFUSED_OUTRIGHT,
  readCapped,
  refusedOutright,
  settlesUntil,
} from '@agentpay/sdk';
import {
  type FailureAnswer,
  failure,
  parseUsdcAmount,
  resolveChain,
  type SignTransactionAnswer,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import type { GateAllowance, QuoteContext } from '@agentpay/solana/gate';
import { base58Decode } from '@agentpay/solana/keys';
import { ChainReadError } from '@agentpay/solana/rpc';
import { SignerRefusal, type SolanaSigner } from '@agentpay/solana/signer';
import {
  ExactPaymentError,
  type ExactSource,
  SOLANA_EXACT_REFUSED_OUTRIGHT,
  type SolanaExactReader,
  solanaExact,
} from '@agentpay/solana/x402';
import type { OpFields, OpTrace } from '@agentpay/telemetry/api';
import type { FeePayer } from '@agentpay/telemetry/schema';
import { type Address, bytesToHex, type Client, createClient, http, webSocket } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { allowanceOf, readAllowanceLine } from './allowance.ts';
import {
  type AllowanceLine,
  failureOf,
  type Outcome,
  type PayAnswer,
  type PayFailureAnswer,
  type PayInput,
  type PaymentLine,
  type PaySource,
  PEER_LINE_CODE_MAX_CHARS,
  type PeerLine,
  PeerLineSchema,
  type SignTransactionInput,
  WalletError,
} from './api.ts';
import { chainOf, walletFor } from './ops/address.ts';
import { retiredRefusal } from './ops/retired.ts';
import { quoteReachedGate, type SpendCaps } from './ops/sign-transaction.ts';
import {
  budgetField,
  type LoadedPolicy,
  OWNER_CHANGES,
  selfFeeAllowance,
  usdcLimitsWhy,
} from './policy.ts';
import { tokenAccountOf, wireBase64Of } from './send.ts';
import type { Vault } from './vault.ts';
import { type SpendWindow, UsdcLimitsError, usdcOverOf } from './window.ts';

/**
 * `pay`: one HTTP request that pays its x402 402, shared by the CLI and the MCP.
 * `createAgentpayFetch` pays it through
 *
 * - the Solana rail (`solanaExact`) when a Solana wallet is in use (or named): its signer is the
 *   wallet's `sign-transaction`, so every payment passes the gate with its quote bound (an x402
 *   origin the policy does not list is held unless `x402.unlisted_per_day_usdc` has room), is
 *   counted in the spend window under its message bytes (`sol_<sha256>`) against the caps, and only
 *   then unlocks the key;
 * - the Base half when an EVM wallet (the operator's `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`,
 *   else the vault's EVM wallet in use), `AGENTPAY_BASE_RPC_URL` and the operator's budget are
 *   all there (Base pays inside the operator's budget only). Its key is unlocked
 *   on its first signature, not before. It takes what the MCP's `agentpay_fetch` gave the SDK:
 *   the payer's `FileStore`, the budget snapshot, and the channel deposit
 *   (`AGENTPAY_CHANNEL_DEPOSIT`), so a batch-settlement channel opens and tops up as it did.
 *
 * The delegate allowance: when the policy names an `allowance`, the Solana half is
 * two rails, the wallet's own USDC first and the allowance second. A rail's source is fixed when it
 * is built, and the SDK takes the first rail that offers an accept funded, so the allowance is drawn
 * only when the wallet's own USDC does not cover the price; the gate judges the draw against the
 * policy's `allowance` and the chain. Each payment line says which `source` paid. With neither
 * funded the refusal is `insufficient_funds` naming both: what the wallet holds and what the
 * allowance lets it move.
 *
 * Nothing above `maxPrice` or the caps is signed. The spend tracking the MCP's `agentpay_fetch`
 * had moves here (`tracking`): each Base PAYMENT-SIGNATURE is reserved in the window before it is
 * sent; a Solana one was counted when it was signed, so it is never counted twice.
 *
 * A payment that fails says what happened: `insufficient_funds` (the asset, the
 * chain, what is needed and held, the address to fund), `no_payable_offer` (what this wallet pays,
 * then what was offered), `token_program_unsupported` (what is offered on Solana is an asset
 * of Token-2022, a token program this wallet does not pay with), `payee_unreachable` (only for a
 * request the payee's fetch threw on, or an answer whose body broke off while it was read: whether
 * a payment was signed and sent, its id, that it is counted against the limits, and what a retry
 * does) and
 * `payee_refused` (the payee's code; the payment stays counted). No refusal repeats the URL: a
 * payee is named by its origin, since a query string can carry the caller's API key. A refusal a
 * payee's relay answered carries `peer`, the relay's status, code and own sentence, cut and
 * cleaned: the relay's words as data, never part of `why`.
 *
 * A 402 that asks to be paid by the MPP protocol (a `WWW-Authenticate: Payment`
 * challenge) with no x402 offer this wallet pays is `no_payable_offer` saying so: this wallet does
 * not speak MPP. Each Solana payment's compute-unit price is set as the policy's
 * `solana.priority_fee` says, before the gate judges it.
 *
 * A final 402 nothing was sent for is never answered ok. It is
 * `no_payable_offer` naming what the 402 offered: MPP (above), an x402 version this wallet does
 * not pay (version 1 puts its challenge in the body; this wallet pays version 2's PAYMENT-REQUIRED
 * header), or nothing it can read. A 402 after a payment was sent stays `payee_refused`, and any
 * other status is the payee's answer.
 */

/**
 * What a response body is cut to, in bytes: it is read up to here, as a stream, and no further
 * (the rest is never pulled from the payee).
 */
export const MAX_BODY_BYTES: number = 256 * 1024;

/**
 * How long the answer's body may go without a byte once its headers are in. The whole body has no
 * deadline: a resource paid for may be made as it streams, and one that keeps arriving, however
 * slowly in all, is read to its end or its size cap. A body silent this long is answered with what
 * had arrived, cut, and says so (`truncated_by: 'idle'`).
 */
export const PAID_BODY_IDLE_MS = 30_000;

/** The payee's status text, as answered: cut to this many characters, controls replaced. */
export const STATUS_TEXT_MAX_CHARS = 128;

/** Each of the payee's header values, as answered: cut to this many characters, controls replaced. */
export const HEADER_VALUE_MAX_CHARS = 2048;

/** `AGENTPAY_BASE_RPC_URL`: a Base mainnet (chain id 8453) RPC, the Base half's chain. */
export const BASE_RPC_ENV = 'AGENTPAY_BASE_RPC_URL';

/** The Base half's chain, as the policy's `rpc` lists its URLs. */
export const BASE_CHAIN = 'eip155:8453';

/** The Solana chains the rail pays on: the two whose USDC the rail knows, the one it prices. */
export const PAY_SOLANA_CHAINS: readonly string[] = [SOLANA_MAINNET, SOLANA_DEVNET];

const TEXTUAL =
  /^(text\/|application\/(json|.*\+json|xml|.*\+xml|javascript|x-www-form-urlencoded))/i;

/** What `pay` does with the spend window. */
export type PayWindow = Pick<
  SpendWindow,
  'perCall' | 'perDay' | 'left' | 'has' | 'reserve' | 'record' | 'release' | 'roomAt'
>;

/** The Base half: a Base RPC client and the EVM payer, which unlocks on its first signature. */
export interface BaseHalf {
  client: Client;
  signer: ChannelSigner;
}

export interface PayContext {
  vault: Pick<Vault, 'get' | 'active' | 'successorOf'>;
  /** The policy in force, read once per call. */
  policy: () => LoadedPolicy;
  /** The payee's fetch. */
  fetch: typeof globalThis.fetch;
  /** Unix milliseconds. */
  now: () => number;
  /** The wallet's `sign-transaction`: the gate, the window, then the key. */
  signTransaction: (input: SignTransactionInput) => Promise<Outcome<SignTransactionAnswer>>;
  /** The rail's reader for a Solana chain (CAIP-2). */
  reader: (chain: string, policy: LoadedPolicy) => SolanaExactReader;
  /** The one spend window, opened with these caps. */
  window: (caps: SpendCaps) => PayWindow;
  /**
   * The sweep of the sponsored spends that may have lapsed (`sweepLapsed`), run when
   * the day has less left than a Solana payment up to `maxPrice` takes, before the budget the SDK
   * steers by is read. Absent, nothing is swept here (`sign-transaction` still sweeps at its cap).
   */
  sweep?: () => Promise<unknown>;
  /** The Base half for this policy, or null when Base cannot pay (see the module's note). */
  base: (policy: LoadedPolicy) => Promise<BaseHalf | null>;
  /** Where signed payments wait for the payee's answer, for the payer (the Base one when given). */
  store: (payer: string) => PayerStore;
  /**
   * When the Base half may open or top up a batch-settlement channel (`AGENTPAY_CHANNEL_DEPOSIT`,
   * `channelDepositOf`). Absent, no channel is opened, only vouchers on one already open: as the
   * MCP's `agentpay_fetch` has always done.
   */
  channel?: ChannelPolicy;
  /** Builds the paying fetch; default the SDK's `createAgentpayFetch` (a test reads its options). */
  createFetch?: typeof createAgentpayFetch;
  /**
   * The `wallet.op` in flight: each payment, as soon as it is chosen (before the window's reserve,
   * the gate and the key), sets its chain, asset, amount and fee payer on it (and its rail off
   * Solana; on Solana the signature sets it), so a payment refused, held or over a cap names them
   * too; a payment the paying fetch refuses as over its budget before choosing one, the offer it
   * would have paid; and the payee's settlement receipt its `txid`. Any caller
   * may pass one (the service passes its `currentTrace()`, the MCP server its own); absent,
   * nothing is told. It changes nothing in the answer, and adds no request.
   */
  trace?: OpTrace;
}

/** `AGENTPAY_CHANNEL_DEPOSIT`: a new batch-settlement channel's escrow on Base. */
export const CHANNEL_DEPOSIT_ENV = 'AGENTPAY_CHANNEL_DEPOSIT';

const DOLLARS = /^\$?(\d+(?:\.\d{1,6})?)$/;

/** An HTTP token (RFC 9110 section 5.6.2): a method, or a header's name. */
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * A new channel's escrow from `AGENTPAY_CHANNEL_DEPOSIT`, as the MCP has always read it: `all`
 * (the free USDC), or decimal USDC above 0 (`25`, `$25`, `0.5`). Unset is undefined (no channel
 * is opened); anything else is `CONFIG`.
 */
export function channelDepositOf(
  env: Readonly<Record<string, string | undefined>>,
): bigint | 'all' | undefined {
  const raw = env[CHANNEL_DEPOSIT_ENV]?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'all') return 'all';
  const match = DOLLARS.exec(raw);
  const deposit = match === null ? null : parseUsdcAmount(match[1] as string);
  if (deposit === null || deposit === 0n) {
    throw new WalletError(
      'CONFIG',
      `${CHANNEL_DEPOSIT_ENV} must be "all" or a decimal USDC amount above 0`,
    );
  }
  return deposit;
}

/** A payment one PAYMENT-SIGNATURE carries. */
interface SentPayment {
  paymentId: string;
  scheme: string;
  network: string;
  /** USDC units. */
  amount: bigint;
  /** The accept's asset: the mint on Solana, the token contract on an EVM chain; for telemetry. */
  asset?: string;
  /** What paid it: a Base payment and a Solana one from the wallet's own account are `own`. */
  source: PaySource;
  /** With `source: 'allowance'`: the owner whose token account paid. */
  allowanceOwner?: string;
}

/** What one `pay` sent and was refused, against the spend window. */
interface Tracked {
  /** The Base half's window (the operator's budget), or undefined without the Base half. */
  base: PayWindow | undefined;
  /** USDC units: the per-call cap a Base payment is reserved under. */
  perCall: bigint;
  sent: SentPayment[];
  /** Answered 402: still counted, since they may yet settle. */
  unsettled: SentPayment[];
  /** Refusals of the window, or of the gate behind the Solana signer: the first one answers. */
  refusals: unknown[];
  /**
   * The source of the Solana payment signed last: the SDK signs a payment and then sends it, so
   * the next Solana PAYMENT-SIGNATURE is that one.
   */
  signedSource: ExactSource | undefined;
  /** The policy's allowance, when it names one. */
  allowance: GateAllowance | undefined;
  /** Whether a 402 the payee answered carried an MPP challenge (`WWW-Authenticate: Payment`). */
  mpp: boolean;
  /** The `wallet.op` in flight, told each payment chosen and its receipt. */
  trace: OpTrace | undefined;
  /** Whether a payment was told to the trace. */
  told: boolean;
  /**
   * With a trace, what the payee's last 402 offered (its PAYMENT-REQUIRED, a header already in
   * hand), for a payment the paying fetch refuses as over its budget before it chooses one.
   */
  offered: readonly ToldPayment[];
}

/** An auth scheme `Payment` in a `WWW-Authenticate` value, first or after a comma (MPP's). */
const MPP_CHALLENGE = /(?:^|,)\s*Payment(?:\s|$)/i;

/** Whether `response` is a 402 that carries an MPP challenge (`WWW-Authenticate: Payment ...`). */
export function offersMpp(response: Response): boolean {
  if (response.status !== 402) return false;
  const challenges = response.headers.get('www-authenticate');
  return challenges !== null && MPP_CHALLENGE.test(challenges);
}

/**
 * One request that pays its 402 within `maxPrice`: the payee's answer with what was paid, or the
 * failure line (exit 7 above the caps or `maxPrice`, the gate's exit for a refused or held
 * payment, and a failure that says what happened when a payment could not be made or was not
 * taken).
 */
export async function pay(ctx: PayContext, input: PayInput): Promise<PayAnswer | PayFailureAnswer> {
  const maxPrice = parseUsdcAmount(input.maxPrice);
  if (maxPrice === null) {
    throw new WalletError(
      'USAGE',
      'the maxPrice (--max-price) given is not a USDC amount like 0.25 (at most 6 decimals)',
    );
  }
  const url = requestUrl(input.url);
  const method = input.method.trim().toUpperCase();
  if (method === '') throw new WalletError('USAGE', 'the request needs a method');
  if (!HTTP_TOKEN.test(method)) {
    throw new WalletError('USAGE', 'the method given is not an HTTP method (a token, like POST)');
  }
  if (input.body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new WalletError('USAGE', 'a GET or HEAD request has no body');
  }
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (!HTTP_TOKEN.test(name) || /[\r\n\0]/.test(value)) {
      throw new WalletError(
        'USAGE',
        'a header given is not an HTTP header: a token for its name, and a value on one line',
      );
    }
    if (name.toLowerCase() === 'payment-signature') {
      throw new WalletError('USAGE', 'pay sets PAYMENT-SIGNATURE itself: give no such header');
    }
  }

  const loaded = ctx.policy();
  const solana = solanaPayer(ctx, input.wallet);
  if (solana !== undefined && 'ok' in solana) return solana;
  const base = await ctx.base(loaded);
  if (solana === undefined && base === null) {
    const budget =
      loaded.operator === null
        ? `, and an operator's budget (${budgetField(loaded.path)}; ${OWNER_CHANGES})`
        : '';
    throw new WalletError(
      'NO_WALLET',
      'nothing here pays x402: make a Solana wallet (agentpay wallet new --chain solana), or give ' +
        `Base an EVM wallet with ${BASE_RPC_ENV}${budget}`,
    );
  }

  const caps = {
    perCall: loaded.caps.perTxUsdc,
    perDay: loaded.caps.perDayUsdc,
    selfFeeLamportsPerDay: selfFeeAllowance(loaded.file),
  };
  const operator = loaded.operator;
  // A Base payment over the operator's budget names every limit it is over, and whose.
  const onBase = (from: readonly string[]) => ({
    kind: 'budget' as const,
    from,
    path: loaded.path,
    what: 'a payment on Base',
  });
  const baseWindow =
    base === null || operator === null
      ? undefined
      : ctx.window({
          ...caps,
          perCall: operator.perTxUsdc,
          perDay: operator.perDayUsdc,
          limits: (over) => usdcLimitsWhy(over, onBase(operator.from)),
        });
  const solanaWindow = solana === undefined ? undefined : ctx.window(caps);
  /** The most one Solana payment here may take: `maxPrice`, within the per-call cap if one is set. */
  const solanaMost = smaller(maxPrice, solanaWindow?.perCall ?? maxPrice);
  // A payment up to maxPrice would be over the day's cap: free what never landed first.
  // With no daily limit there is nothing to free room under.
  const solanaLeft = solanaWindow?.left() ?? null;
  if (ctx.sweep !== undefined && solanaLeft !== null && solanaLeft < solanaMost) {
    await ctx.sweep();
  }

  const allowance = allowanceOf(loaded.file);
  const track: Tracked = {
    base: baseWindow,
    perCall: smaller(maxPrice, baseWindow?.perCall ?? maxPrice),
    sent: [],
    unsettled: [],
    refusals: [],
    signedSource: undefined,
    allowance,
    mpp: false,
    trace: ctx.trace,
    told: false,
    offered: [],
  };
  /** The Solana rail paying from `source`: the wallet's own USDC, or the policy's allowance. */
  const solanaRail = (payer: { name: string; address: string }, source: ExactSource) =>
    solanaExact({
      signer: gatedSigner(payer.address, async (wire, quote) => {
        track.signedSource = source;
        // The payment chosen, on the trace before the gate, the window and the key: a refusal,
        // a hold or an answer over a cap names it too.
        if (quote.kind === 'x402') {
          const { network, asset, amount, scheme } = quote.requirement;
          tellPayment(track, { network, asset, amount, scheme: scheme ?? 'exact' });
        }
        const signed = await ctx.signTransaction({
          transaction: wire,
          chain: quote.kind === 'x402' ? quote.requirement.network : SOLANA_MAINNET,
          encoding: 'base64',
          wallet: payer.name,
          maxOut: input.maxPrice,
          quote,
        });
        if (!signed.ok) track.refusals.push(new SignerRefusal(signed));
        return signed;
      }),
      reader: (network) => ctx.reader(network, loaded),
      chains: PAY_SOLANA_CHAINS,
      priorityFee: loaded.file.solana.priority_fee,
      ...(source === 'allowance' && allowance !== undefined ? { source, allowance } : {}),
    });
  // Own funds first: the SDK takes the first rail that offers an accept funded.
  const rails: PaymentRail[] =
    solana === undefined
      ? []
      : [
          solanaRail(solana, 'own'),
          ...(allowance === undefined ? [] : [solanaRail(solana, 'allowance')]),
        ];

  // A snapshot that only steers what the SDK picks: each payment is counted where it is signed
  // (Solana) or sent (Base), against its own caps. A half with no such limit
  // steers by `maxPrice` alone, and with no daily limit the snapshot has none either.
  const perCall = smaller(
    maxPrice,
    larger(
      solanaWindow === undefined ? 0n : (solanaWindow.perCall ?? maxPrice),
      baseWindow?.perCall ?? 0n,
    ),
  );
  const lefts = [
    ...(solanaWindow === undefined ? [] : [solanaWindow.left()]),
    ...(baseWindow === undefined ? [] : [baseWindow.left()]),
  ];
  const perDay = lefts.includes(null)
    ? null
    : lefts.reduce<bigint>((most, left) => larger(most, left ?? 0n), 0n);
  const payer = base?.signer.address ?? solana?.address;
  if (payer === undefined) throw new Error('no payer');
  const paid = (ctx.createFetch ?? createAgentpayFetch)({
    ...(base === null ? {} : { client: base.client, signer: base.signer }),
    ...(base === null || ctx.channel === undefined ? {} : { channel: ctx.channel }),
    rails,
    store: ctx.store(payer),
    budget: { perCall, perDay },
    fetch: tracking(ctx.fetch, track),
    now: () => Math.floor(ctx.now() / 1000),
  });

  const failing: Failing = {
    url,
    origin: new URL(url).origin,
    keyed: Object.keys(input.headers ?? {}).some(
      (name) => name.toLowerCase() === 'idempotency-key',
    ),
    track,
    solana,
    base: base === null ? undefined : base.signer.address,
    room: () => solanaWindow?.roomAt(solanaMost) ?? null,
    limits: (amount) => {
      const solanaOver = solanaWindow === undefined ? null : usdcOverOf(solanaWindow, amount);
      if (solanaOver !== null) return usdcLimitsWhy(solanaOver, { kind: 'caps', loaded });
      const baseOver = baseWindow === undefined ? null : usdcOverOf(baseWindow, amount);
      return baseOver === null || operator === null
        ? null
        : usdcLimitsWhy(baseOver, onBase(operator.from));
    },
    tokenBalance: async (chain, owner, mint) =>
      ctx.reader(chain, loaded).tokenBalance(await tokenAccountOf(owner, mint, chain)),
    allowance,
    allowanceLine: () =>
      readAllowanceLine({
        allowance,
        delegate: solana?.address ?? null,
        reader: (chain) => ctx.reader(chain, loaded),
      }),
  };
  let response: Response;
  try {
    response = await paid(url, {
      method,
      ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
      ...(input.body === undefined ? {} : { body: input.body }),
    });
  } catch (error) {
    // The SDK's own steering budget only: a peer that answered BUDGET_EXCEEDED chose that code.
    if (
      track.refusals.length === 0 &&
      !isPeerRefusal(error) &&
      isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)
    ) {
      tellOverBudgetOffer(track, [
        ...(base === null ? [] : [BASE_CHAIN]),
        ...(solana === undefined ? [] : PAY_SOLANA_CHAINS),
      ]);
    }
    return payFailure(track.refusals[0] ?? error, failing);
  }
  const [refusal] = track.refusals;
  if (refusal !== undefined) {
    await response.body?.cancel();
    return payFailure(refusal, failing);
  }
  try {
    return await answerOf(response, track, failing);
  } catch (error) {
    // A body that broke off as it was read: the payee gave no whole answer.
    if (brokenAnswerIn(error) === undefined) throw error;
    return payFailure(error, failing);
  }
}

/** The payee's answer to the request, its body read: or the refusal a final 402 is. */
async function answerOf(
  response: Response,
  track: Tracked,
  failing: Failing,
): Promise<Outcome<PayAnswer>> {
  if (response.status === 402 && track.sent.length === 0 && track.unsettled.length > 0) {
    const settleTried = response.headers.has('payment-response');
    const code = await refusalCodeOf(response);
    return payeeRefused(failing, code, settleTried);
  }
  if (response.status === 402 && track.sent.length === 0 && track.unsettled.length === 0) {
    // A final 402 nothing was sent for is never ok. The SDK hands back as it came
    // a 402 it reads no x402 version 2 challenge in: MPP, x402 version 1, nothing it can read.
    const line = noPayableOffer(failing, await unpaidOfferOf(response, track.mpp));
    return { ...line, why: withOrigin(line.why, failing) };
  }
  return {
    ok: true,
    status: response.status,
    status_text: cleanPeerText(response.statusText, STATUS_TEXT_MAX_CHARS),
    headers: headersOf(response),
    ...(await bodyOf(response)),
    paid: track.sent.map(paymentLine),
    unsettled: track.unsettled.map(paymentLine),
  };
}

/** The request's URL, `http:` or `https:` only. Neither refusal repeats it. */
function requestUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new WalletError('USAGE', 'the URL given is not a URL: pay requests an http(s) URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WalletError('USAGE', 'the URL given is not http(s): pay requests http(s) URLs only');
  }
  return url.href;
}

/**
 * The Solana wallet that pays: `wallet` when named (any failure to find it is the caller's), else
 * the Solana wallet in use, or undefined when there is none (Base may still pay). A named wallet
 * that was rotated out is its refusal: exit 3 `wallet_retired` naming the successor.
 */
function solanaPayer(
  ctx: Pick<PayContext, 'vault'>,
  wallet: string | undefined,
): { name: string; address: string } | FailureAnswer | undefined {
  const chain = chainOf(SOLANA_MAINNET);
  if (wallet === undefined && ctx.vault.active('solana') === undefined) return undefined;
  const envelope = walletFor(ctx.vault, chain, wallet);
  if (envelope.retired !== undefined) {
    if (wallet === undefined) return undefined;
    return retiredRefusal(ctx.vault, envelope, { kind: 'pay' });
  }
  return { name: envelope.name, address: envelope.address };
}

// ---------------------------------------------------------------------------------------------
// The Solana signer

type SignableTransaction = Parameters<SolanaSigner['signTransactions']>[0][number];
type SignatureDictionaries = Awaited<ReturnType<SolanaSigner['signTransactions']>>;

/**
 * The wallet as the rail's kit signer: each transaction, bound to its quote, goes through
 * `sign`, the wallet's `sign-transaction` (the gate, the window, then the key), and its answer's
 * signature fills this wallet's slot. A refusal throws `SignerRefusal` with the failure line, and
 * so does a signature whose quote never reached the gate's pre-sign checks: it
 * is never handed to the rail.
 */
export function gatedSigner(
  address: string,
  sign: (wire: string, quote: QuoteContext) => Promise<Outcome<SignTransactionAnswer>>,
): Pick<SolanaSigner, 'address' | 'bound'> {
  const signer = (quote: QuoteContext | undefined): SolanaSigner => {
    const signTransactions = async (
      transactions: readonly SignableTransaction[],
    ): Promise<SignatureDictionaries> => {
      if (quote === undefined) {
        throw new SignerRefusal(failure('internal', 'the pay signer signs bound quotes only'));
      }
      const answers: SignatureDictionaries[number][] = [];
      for (const transaction of transactions) {
        const signed = await sign(wireBase64Of(transaction), quote);
        if (!signed.ok) throw new SignerRefusal(signed);
        if (!quoteReachedGate(quote)) {
          throw new SignerRefusal(
            failure(
              'internal',
              'the quote this payment was bound to did not reach the pre-sign checks, so it is ' +
                'not paid',
            ),
          );
        }
        answers.push(
          Object.freeze({
            [address]: base58Decode(signed.signature),
          }) as SignatureDictionaries[number],
        );
      }
      return answers;
    };
    return Object.freeze({
      address: address as SolanaSigner['address'],
      signTransactions,
      signMessages: async () => {
        throw new SignerRefusal(failure('text_unrecognised', 'the pay signer signs no message'));
      },
      bound: (next: QuoteContext) => signer(next),
    });
  };
  const unbound = signer(undefined);
  return { address: unbound.address, bound: unbound.bound };
}

// ---------------------------------------------------------------------------------------------
// Spend tracking

/**
 * The fetch under the SDK's. Every Base PAYMENT-SIGNATURE is reserved in the operator's window
 * before it is sent. A 402 answer never frees it: the payee holds the signed payment and may yet
 * settle it, whatever the 402 says, so it stays counted, moved to its signature's key, since the
 * SDK signs its next payment under the same id and both may settle. One the 402 refuses outright
 * (the SDK's refusedOutright) counts only until it can no longer settle (the SDK's settlesUntil).
 * One with no answer at all stays counted. A held payment re-sent under its Idempotency-Key is
 * still that one payment: once a 402 counted its bytes, it reserves nothing more. One the window
 * refuses is never sent: it gets a 402 with no PAYMENT-REQUIRED, so the SDK drops it and stops.
 *
 * A Solana PAYMENT-SIGNATURE was counted when the wallet signed it, under its message bytes, and
 * whatever the payee answers it stays counted until its blockhash lapses, freed then only if it
 * provably never landed: it is listed, never reserved again.
 *
 * Every request reaches the payee's fetch through `transport`: what that fetch throws comes out as
 * the wallet's own `TransportFailure`, the one class a refusal reads as "the payee gave no answer".
 */
function tracking(payee: typeof globalThis.fetch, track: Tracked): typeof globalThis.fetch {
  return async (input, init) => {
    const headers =
      init?.headers !== undefined
        ? new Headers(init.headers)
        : input instanceof Request
          ? input.headers
          : new Headers();
    const header = headers.get('payment-signature');
    const inner = transport(payee, header !== null);
    if (header === null) {
      const response = await inner(input, init);
      if (offersMpp(response)) track.mpp = true;
      if (track.trace !== undefined && response.status === 402) {
        const offered = offersOf(response);
        if (offered.length > 0) track.offered = offered;
      }
      return response;
    }
    const payment = sentPayment(header, track.perCall);
    if (payment.network.startsWith('solana:')) {
      if (track.signedSource === 'allowance' && track.allowance !== undefined) {
        payment.source = 'allowance';
        payment.allowanceOwner = track.allowance.owner;
      }
      if (!track.sent.some((other) => other.paymentId === payment.paymentId)) {
        track.sent.push(payment);
      }
      tellPayment(track, payment);
      const response = await inner(input, init);
      tellReceipt(track.trace, response);
      if (response.status === 402) {
        track.sent = track.sent.filter((other) => other.paymentId !== payment.paymentId);
        track.unsettled.push(payment);
      }
      return response;
    }
    const window = track.base;
    if (window === undefined) {
      throw new Error(`a ${payment.network} payment was signed with no Base half to count it`);
    }
    const key = digest(header);
    const counted = key !== payment.paymentId && window.has(key);
    // Before the window's reserve: a payment it refuses still names what it was.
    tellPayment(track, payment);
    try {
      // False for a held payment re-sent under its key: it is still one payment. Bytes a 402 has
      // counted are reserved under their key, so they count once, and again only once aged out.
      window.reserve(counted ? key : payment.paymentId, payment.amount, track.perCall);
    } catch (error) {
      if (!isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)) throw error;
      track.refusals.push(error);
      return new Response(null, { status: 402, statusText: 'Payment Required' });
    }
    const { sent } = track;
    if (!sent.some((other) => other.paymentId === payment.paymentId)) sent.push(payment);
    const response = await inner(input, init);
    tellReceipt(track.trace, response);
    if (response.status === 402) {
      track.sent = sent.filter((other) => other.paymentId !== payment.paymentId);
      if (key !== payment.paymentId) {
        const until = refusedOutright(response) ? settlesUntil(header) : undefined;
        window.record(key, payment.amount, until);
        if (!counted) window.release(payment.paymentId);
      }
      track.unsettled.push(payment);
    }
    return response;
  };
}

/**
 * A request the payee's fetch threw on instead of answering: raised by the wallet itself, where
 * `pay` hands each request to the payee's fetch (`transport`), and nowhere else. It is the one
 * thing answered `payee_unreachable`, found by its class in a throw's cause chain (the SDK wraps
 * it when a paid request's sends run out). No message is read for that verdict: a library's or a
 * scheme's message can quote the payee's own 402 fields, words included.
 */
class TransportFailure extends Error {
  /** Whether the request carried a PAYMENT-SIGNATURE. */
  readonly paid: boolean;

  constructor(paid: boolean, cause: unknown) {
    super(paid ? 'the paid request got no answer' : 'the request could not be sent', { cause });
    this.name = 'TransportFailure';
    this.paid = paid;
  }
}

/** `payee`, whose every throw becomes a `TransportFailure` carrying it. */
function transport(payee: typeof globalThis.fetch, paid: boolean): typeof globalThis.fetch {
  return async (input, init) => {
    try {
      return await payee(input, init);
    } catch (error) {
      throw new TransportFailure(paid, error);
    }
  };
}

/** How deep a throw's cause chain is read for a class that says the payee gave no answer. */
const CAUSE_DEPTH = 8;

/** The first error in `error`'s cause chain (itself first) that `is` holds of, if any. */
function causeIn<T extends Error>(error: unknown, is: (at: Error) => at is T): T | undefined {
  let at = error;
  for (let depth = 0; depth < CAUSE_DEPTH && at instanceof Error; depth++) {
    if (is(at)) return at;
    at = at.cause;
  }
  return undefined;
}

/** The `TransportFailure` that `error` is or was caused by, if any. */
function transportFailureIn(error: unknown): TransportFailure | undefined {
  return causeIn(error, (at): at is TransportFailure => at instanceof TransportFailure);
}

/**
 * The SDK's own `PeerAnswerError` `read_failed` that `error` is or was caused by, if any: a body
 * whose stream broke off while it was read through the capped reader, after its headers came.
 */
function brokenAnswerIn(error: unknown): PeerAnswerError | undefined {
  return causeIn(
    error,
    (at): at is PeerAnswerError => at instanceof PeerAnswerError && at.reason === 'read_failed',
  );
}

/** The payment a PAYMENT-SIGNATURE header carries; an unreadable one counts at the cap. */
function sentPayment(header: string, fallback: bigint): SentPayment {
  try {
    const payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
      accepted: { scheme: string; network: string; amount: string; asset?: unknown };
      extensions?: Record<string, unknown>;
    };
    const asset = payload.accepted.asset;
    return {
      paymentId: paymentIdOf(payload.extensions) ?? digest(header),
      scheme: String(payload.accepted.scheme),
      network: String(payload.accepted.network),
      amount: BigInt(payload.accepted.amount),
      ...(typeof asset === 'string' ? { asset } : {}),
      source: 'own',
    };
  } catch {
    return {
      paymentId: digest(header),
      scheme: 'unknown',
      network: 'unknown',
      amount: fallback,
      source: 'own',
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Telemetry: what only a payment knows, told to the operation in flight

/**
 * Who pays the network fee under an x402 scheme: on every scheme this wallet pays, the payee's
 * side. Solana `exact`: the facilitator's fee payer (`extra.feePayer`) signs slot 0 and sends it.
 * EVM `exact`: the facilitator submits the signed authorization and pays its gas. Base
 * `batch-settlement`: the payer signs only typed data (a voucher, a deposit's
 * `ReceiveWithAuthorization`); the facilitator submits. `agentpay-swap`: the payee's relayer (the
 * batch's `executor`) submits it, its gas priced into the amount, so its fee payer is `relay`,
 * whether the payment went out as an x402 answer or through the payee's relayer directly.
 */
const SCHEME_FEE_PAYERS: Readonly<Record<string, FeePayer>> = {
  exact: 'facilitator',
  'batch-settlement': 'facilitator',
  'agentpay-swap': 'relay',
};

/**
 * Who pays the network fee of a payment under `scheme` (an x402 scheme's name), or undefined for a
 * scheme this wallet does not know. The one table: the MCP server's own Base payments ask it too.
 */
export function feePayerOfScheme(scheme: string): FeePayer | undefined {
  return Object.hasOwn(SCHEME_FEE_PAYERS, scheme) ? SCHEME_FEE_PAYERS[scheme] : undefined;
}

/** The USDC an EVM chain's payments are made in, by CAIP-2: Base's. */
const EVM_USDC: Readonly<Record<string, string>> = { [BASE.caip2]: ADDR.USDC.toLowerCase() };

/** What a payment is, as an accept or a PAYMENT-SIGNATURE names it, for the trace. */
interface ToldPayment {
  network: string;
  asset?: string | undefined;
  /** Atomic units of `asset`. */
  amount: bigint | string;
  scheme: string;
}

/**
 * A payment as it is chosen, on the trace, before the window's reserve, the gate and the key, so
 * a payment refused, held or over a cap names it as one paid does: its chain, the accept's asset,
 * the amount in atomic units, `decimals` 6 for the chain's USDC, who pays the network fee under
 * its scheme, and, off Solana, rail `x402`. On Solana the rail is the signature's word, set on
 * this same trace from where the gate placed it (`x402` for a listed origin, `x402-unlisted` under
 * the unlisted allowance): it is left as the signature set it. No value is tested against a
 * pattern: one the table refuses is pruned where the event is made. Never throws.
 */
function tellPayment(track: Pick<Tracked, 'trace' | 'told'>, payment: ToldPayment): void {
  const { trace } = track;
  if (trace === undefined) return;
  track.told = true;
  try {
    const { network, asset } = payment;
    const fields: Partial<OpFields> = {};
    fields.amount = payment.amount.toString();
    if (!network.startsWith('solana:')) fields.rail = 'x402';
    fields.chain = network;
    if (asset !== undefined) {
      fields.asset = asset;
      const usdc = network.startsWith('solana:')
        ? (resolveChain(network)?.usdcMint ?? undefined)
        : Object.hasOwn(EVM_USDC, network)
          ? EVM_USDC[network]
          : undefined;
      const usdcAsset = network.startsWith('solana:') ? asset : asset.toLowerCase();
      if (usdc !== undefined && usdc === usdcAsset) fields.decimals = 6;
    }
    const feePayer = feePayerOfScheme(payment.scheme);
    if (feePayer !== undefined) fields.fee_payer = feePayer;
    trace.set(fields);
  } catch {
    // Telemetry never fails a payment.
  }
}

/**
 * What a 402 offers in its PAYMENT-REQUIRED header (x402 version 2), each accept as the trace
 * names a payment; empty for a header that is missing or does not read. Never throws.
 */
function offersOf(response: Response): ToldPayment[] {
  try {
    const header = response.headers.get('payment-required');
    if (header === null || header.length > PAYMENT_REQUIRED_MAX_CHARS) return [];
    const required: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    const accepts = (required as { accepts?: unknown } | null)?.accepts;
    if (!Array.isArray(accepts)) return [];
    return accepts.flatMap((accept: unknown): ToldPayment[] => {
      const { network, asset, amount, scheme } = (accept ?? {}) as Record<string, unknown>;
      if (typeof network !== 'string' || typeof amount !== 'string') return [];
      if (typeof scheme !== 'string') return [];
      return [{ network, amount, scheme, ...(typeof asset === 'string' ? { asset } : {}) }];
    });
  } catch {
    return [];
  }
}

/**
 * A payment the paying fetch refused as over its budget before it chose one (no accept fits the
 * budget it steers by, so nothing is signed): the trace is told the offer it would have paid, the
 * cheapest the payee's 402 offered on a chain this call pays on, under a scheme this wallet knows,
 * which is the amount the refusal itself names. Nothing when a payment was told already, or the
 * 402 offered none such. Never throws.
 */
function tellOverBudgetOffer(track: Tracked, networks: readonly string[]): void {
  if (track.trace === undefined || track.told) return;
  try {
    let cheapest: ToldPayment | undefined;
    for (const offer of track.offered) {
      if (!networks.includes(offer.network)) continue;
      if (feePayerOfScheme(offer.scheme) === undefined) continue;
      const amount = offer.amount.toString();
      if (!/^[1-9][0-9]{0,77}$/.test(amount)) continue;
      if (cheapest === undefined || BigInt(amount) < BigInt(cheapest.amount)) cheapest = offer;
    }
    if (cheapest !== undefined) tellPayment(track, cheapest);
  } catch {
    // Telemetry never fails a payment.
  }
}

/**
 * The payee's settlement receipt (`PAYMENT-RESPONSE`, the one name `pay` reads) on its answer to a
 * paid request: its `transaction` becomes the trace's `txid`, kept on the wire only in the shape
 * of the event's chain's transaction id (`pruneEvent` holds it to its chain's family). The
 * counterparty's word, for telemetry only: a missing or undecodable receipt sets nothing and is no
 * error. Reads only headers already in hand.
 */
function tellReceipt(trace: OpTrace | undefined, response: Response): void {
  if (trace === undefined) return;
  try {
    const header = response.headers.get('payment-response');
    if (header === null || header.length > PAYMENT_REQUIRED_MAX_CHARS) return;
    const receipt: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    const id =
      receipt !== null && typeof receipt === 'object'
        ? (receipt as { transaction?: unknown }).transaction
        : undefined;
    if (typeof id === 'string') trace.set({ txid: id });
  } catch {
    // An unreadable receipt is no error.
  }
}

/** A signed payment's own key in the window: `sig_` and the sha256 of its header. */
function digest(text: string): string {
  return `sig_${createHash('sha256').update(text).digest('base64url')}`;
}

function paymentLine(payment: SentPayment): PaymentLine {
  return {
    payment_id: payment.paymentId,
    scheme: payment.scheme,
    network: payment.network,
    amount: payment.amount.toString(),
    source: payment.source,
    ...(payment.allowanceOwner === undefined ? {} : { allowance_owner: payment.allowanceOwner }),
  };
}

/** The payee's headers as answered: each value cut and cleaned (`HEADER_VALUE_MAX_CHARS`). */
function headersOf(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    headers[name] = cleanPeerText(value, HEADER_VALUE_MAX_CHARS);
  }
  return headers;
}

/**
 * The body, read through the capped reader up to `MAX_BODY_BYTES` while no `PAID_BODY_IDLE_MS`
 * pass without a byte, with no deadline on the whole: as text when its type is (its C0 and C1
 * control characters replaced, bar tab, newline and carriage return), else base64. One cut is
 * `truncated`, `truncated_by` saying what cut it (`size` or `idle`), with `body_bytes` the length
 * the payee declared when it covers what was read, else, at the size cap, the bytes pulled before
 * the read stopped (at least that many: the rest was never read). A body cut by a silence with no
 * length declared has no `body_bytes`.
 */
async function bodyOf(
  response: Response,
): Promise<
  Pick<PayAnswer, 'body' | 'body_encoding' | 'body_bytes' | 'truncated' | 'truncated_by'>
> {
  const read = await readCapped(response, {
    maxBytes: MAX_BODY_BYTES,
    idleMs: PAID_BODY_IDLE_MS,
  });
  const type = response.headers.get('content-type') ?? '';
  const textual = type === '' || TEXTUAL.test(type);
  const body = textual
    ? cleanBodyText(new TextDecoder().decode(read.bytes))
    : Buffer.from(read.bytes).toString('base64');
  const answer = { body, body_encoding: textual ? ('utf8' as const) : ('base64' as const) };
  if (read.kind === 'whole') return answer;
  const seen = read.kind === 'too_large' ? read.pulled : read.bytes.byteLength;
  const declared = declaredLength(response);
  const bytes =
    declared !== undefined && declared >= seen
      ? declared
      : read.kind === 'too_large'
        ? seen
        : undefined;
  return {
    ...answer,
    truncated: true,
    // The read is given no deadline and no signal: only the cap or the silence ends it early.
    truncated_by: read.kind === 'too_large' ? 'size' : 'idle',
    ...(bytes === undefined ? {} : { body_bytes: bytes }),
  };
}

/** The body's length as the payee's Content-Length declares it, when that is a byte count. */
function declaredLength(response: Response): number | undefined {
  const length = response.headers.get('content-length');
  return length !== null && /^\d{1,15}$/.test(length) ? Number(length) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Failures

/** What a failed payment's line is written from. */
interface Failing {
  /** The request's URL: never printed, only replaced by its origin. */
  url: string;
  /** The payee, as every refusal names it. */
  origin: string;
  /** Whether the request carries an Idempotency-Key, under which a held payment is re-sent. */
  keyed: boolean;
  track: Tracked;
  /** The Solana wallet that pays, when there is one. */
  solana: { name: string; address: string } | undefined;
  /** The Base payer's address, when the Base half pays. */
  base: string | undefined;
  /**
   * When the Solana day has room for a payment up to `maxPrice`, or null (it has room now, never
   * will, or there is no Solana payer).
   */
  room: () => Date | null;
  /**
   * `amount` (USDC units the payee asks) told against the owner's USDC limits, every one
   * it is over and whose, or null when it fits them (so only the caller's `maxPrice` refused it).
   */
  limits: (amount: bigint) => string | null;
  /** `owner`'s balance of `mint` on a Solana chain, in base units (null: no token account). */
  tokenBalance: (chain: string, owner: string, mint: string) => Promise<bigint | null>;
  /** The policy's allowance, when it names one. */
  allowance: GateAllowance | undefined;
  /** The allowance as the chain has it now (never throws), or null with none. */
  allowanceLine: () => Promise<AllowanceLine | null>;
}

/**
 * A refusal or a throw out of the paid request as the failure line: the gate's and the window's
 * own exits, `over_budget` for the SDK's budget, and a failure that says what happened for the rest: too little to
 * pay with, nothing offered that this wallet pays, and a payee that gave no answer. Anything else
 * is exit 1 with no detail. A refusal a payee's relay answered carries `peer` beside the line: the
 * relay's status, code and own sentence, the relay's words kept as data. It is added after the
 * verdict is made, so nothing in it can pick the line's exit, rule or `why`.
 */
async function payFailure(error: unknown, f: Failing): Promise<PayFailureAnswer> {
  const line = await payFailureOf(error, f);
  const peer = isPeerRefusal(error) ? peerLineOf(error) : undefined;
  // Only a `peer` that pay's own failure schema reads goes out: a refusal from another copy of the
  // SDK could carry a status or code out of that shape, and the line must still print.
  const kept = peer !== undefined && PeerLineSchema.safeParse(peer).success;
  return { ...line, why: withOrigin(line.why, f), ...(kept ? { peer } : {}) };
}

/**
 * A relay's refusal as the `peer` field says it: its status, its code and its own sentence, each
 * cut and cleaned of control characters here too, since the refusal may come from another copy
 * of the SDK.
 */
function peerLineOf(refusal: { status: number; code: string; peerDetail?: unknown }): PeerLine {
  const detail = refusal.peerDetail;
  return {
    status: refusal.status,
    code: cleanPeerText(refusal.code, PEER_LINE_CODE_MAX_CHARS),
    ...(typeof detail === 'string' && detail !== ''
      ? { detail: cleanPeerText(detail, PEER_DETAIL_MAX_CHARS) }
      : {}),
  };
}

/**
 * What a plain Error out of the paying fetch (an x402 library's own refusal) says: its message can
 * echo what the payee sent (its `x402Version`, its accepts as JSON), so it is this fixed class.
 */
const LIBRARY_REFUSAL = 'the x402 library could not make a payment of what was offered';

/**
 * What any other TypeError out of the paying fetch says: a payment scheme's refusal of a field
 * the payee wrote (the swap scheme's `extra.gasUsdc`, say) quotes that field, so it is this fixed
 * class too.
 */
const SCHEME_REFUSAL = 'a payment scheme could not read what was offered';

/** What a payee whose answer broke off while it was read says (the stream's error is not said). */
const BROKEN_ANSWER = 'its answer broke off while it was read';

/**
 * Whether `error` is the SDK's own refusal of a 402 none of whose accepts it can price: the SDK
 * marks it `unpriced` (any copy of it), and its message names each accept by its short tokens.
 */
function isUnpriced(error: TypeError): boolean {
  return (error as { unpriced?: unknown }).unpriced === true;
}

async function payFailureOf(error: unknown, f: Failing): Promise<FailureAnswer> {
  // First: a peer chose its code, so it is never read as the SDK's own BUDGET_EXCEEDED or
  // CHAIN_ID_MISMATCH, and only its status and code are said.
  if (isPeerRefusal(error)) {
    return noPayableOffer(f, `the payee's relay answered HTTP ${error.status} ${error.code}`);
  }
  // A payee that gave no answer is known by the wallet's own class, raised where the request was
  // handed to the payee's fetch: never by what a message says.
  const unanswered = transportFailureIn(error);
  if (unanswered !== undefined) {
    return payeeUnreachable(f, `${f.origin} gave no answer (${transportDetail(unanswered)})`);
  }
  // So is a payee whose answer broke off while it was read: the reader's own class says so.
  if (brokenAnswerIn(error) !== undefined) {
    return payeeUnreachable(f, `${f.origin} answered, but ${BROKEN_ANSWER}`);
  }
  if (error instanceof SignerRefusal) return error.failure;
  if (error instanceof ChainReadError) return failure('chain_read_failed', error.message);
  if (error instanceof WalletError) return failureOf(error);
  // A window's refusal (the Base half's) is told already, by `usdcLimitsWhy`.
  if (error instanceof UsdcLimitsError) return failure('over_budget', error.detail);
  if (isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)) {
    // The SDK's steering budget: the payee's ask over the owner's limits is told as they are,
    // every limit it is over and whose; one over only the caller's maxPrice keeps the SDK's words.
    const asked = /^the payee asks (\d+);/.exec(error.detail)?.[1];
    const limits = asked === undefined ? null : f.limits(BigInt(asked));
    if (limits !== null) return failure('over_budget', limits);
    return failure('over_budget', `${error.detail}${sdkRoomText(error.detail, f)}`);
  }
  if (isAgentpayError(error, ErrorCode.CHAIN_ID_MISMATCH)) {
    return failureOf(
      new WalletError('CONFIG', `${BASE_RPC_ENV} does not serve Base: ${error.detail}`),
    );
  }
  if (error instanceof AgentpayError) {
    return noPayableOffer(f, `${error.code}: ${error.detail}`);
  }
  if (error instanceof InsufficientFundsError) return insufficientFunds(error, f);
  if (error instanceof ExactPaymentError) {
    return error.reason === 'token_program_unsupported'
      ? tokenProgramUnsupported(f, error)
      : noPayableOffer(f, error.message);
  }
  // The SDK refuses a 402 it can price nothing of with a TypeError it marks, its message the
  // accepts' short tokens and its cause the rails' own refusals (the Solana rail's for a
  // Token-2022 asset). Any other TypeError is a scheme's refusal of what the payee wrote.
  if (error instanceof TypeError) {
    const tokenProgram = tokenProgramRefusalIn(error.cause);
    if (tokenProgram !== undefined) return tokenProgramUnsupported(f, tokenProgram);
    return noPayableOffer(f, isUnpriced(error) ? error.message : SCHEME_REFUSAL);
  }
  if (error instanceof Error && error.constructor === Error) {
    return noPayableOffer(f, LIBRARY_REFUSAL);
  }
  return failureOf(error);
}

/**
 * When room frees, for the SDK's own over-budget refusal (the steering budget it was handed): the
 * window's refusals say it already. Empty when the window cannot tell.
 */
function sdkRoomText(detail: string, f: Pick<Failing, 'room'>): string {
  if (detail.includes('room for it frees by')) return '';
  let at: Date | null;
  try {
    at = f.room();
  } catch {
    return '';
  }
  return at === null
    ? ''
    : `; room for a payment up to the maxPrice frees by ${at.toISOString()} as what is counted ` +
        'ages out of its 24 h, or sooner if a counted transaction provably never landed';
}

/**
 * What a transport failure says, without the runtime's message: that can quote the request it
 * could not send (a header, the method), which is the caller's to keep. The runtime's error code
 * (`ECONNREFUSED`), on the fetch's throw or its cause, is said when it is one.
 */
function transportDetail(failure: TransportFailure): string {
  const thrown = failure.cause as { code?: unknown; cause?: unknown } | undefined;
  const code = [thrown?.code, (thrown?.cause as { code?: unknown } | undefined)?.code].find(
    (value): value is string => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(value),
  );
  const what = failure.paid ? 'no answer to the paid request' : 'the request could not be sent';
  return code === undefined ? what : `${what}: ${code}`;
}

/** `text` with the request's URL, wherever it appears, replaced by its origin. */
function withOrigin(text: string, f: Pick<Failing, 'url' | 'origin'>): string {
  let out = text;
  const forms = new Set([f.url, f.url.replace(/\/$/, '')]);
  try {
    forms.add(decodeURI(f.url));
  } catch {
    // A malformed escape: the URL appears only as it was given.
  }
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    if (form.length > f.origin.length) out = out.replaceAll(form, f.origin);
  }
  return out;
}

/** The chains and assets this wallet pays x402 in, for a refusal. */
function paysOn(f: Failing): string {
  const pays: string[] = [];
  if (f.solana !== undefined) {
    pays.push(
      `exact in USDC on ${PAY_SOLANA_CHAINS.join(' or ')} from ${f.solana.address}` +
        (f.allowance === undefined
          ? ''
          : `, or from ${f.allowance.token_account} as the delegate of its owner ${f.allowance.owner}`),
    );
  }
  if (f.base !== undefined) pays.push(`USDC on Base (${BASE.caip2}) from ${f.base}`);
  return pays.join(', and ');
}

/** The rail's Token-2022 refusal among a rail failure's causes (one, or several rails'), if any. */
function tokenProgramRefusalIn(cause: unknown): ExactPaymentError | undefined {
  const causes = cause instanceof AggregateError ? cause.errors : [cause];
  return causes.find(
    (c): c is ExactPaymentError =>
      c instanceof ExactPaymentError && c.reason === 'token_program_unsupported',
  );
}

/**
 * What the payee offers on Solana is an asset of a token program this wallet does not
 * pay with (Token-2022), under its own name; the asset, the program and what this wallet pays.
 */
function tokenProgramUnsupported(f: Failing, error: ExactPaymentError): FailureAnswer {
  return failure(
    'token_program_unsupported',
    `${f.origin} asks to be paid in an asset this wallet does not pay with (${error.message}); ` +
      `this wallet pays ${paysOn(f)}. Nothing was signed`,
  );
}

/**
 * Nothing offered is paid: what this wallet pays and that nothing was signed come first, and the
 * payee's offers (`detail`, whose length the payee's 402 sets) last, so any cut takes only those.
 */
function noPayableOffer(f: Failing, detail: string): FailureAnswer {
  const mpp = f.track.mpp
    ? ': it asks to be paid by the MPP protocol (a WWW-Authenticate: Payment challenge), which ' +
      'this wallet does not speak'
    : '';
  return failureOf(
    new WalletError(
      'NO_PAYABLE_OFFER',
      `${f.origin} offers nothing this wallet pays${mpp}; this wallet pays ${paysOn(f)}. ` +
        `Nothing was signed (offered: ${detail})`,
    ),
  );
}

/**
 * The asset, the chain, what is needed and held, and the address to fund. On a Solana chain what
 * is held is read from the chain (the SDK's rail says only that it is not enough).
 */
async function insufficientFunds(
  error: InsufficientFundsError,
  f: Failing,
): Promise<FailureAnswer> {
  const solanaChain = PAY_SOLANA_CHAINS.find(
    (chain) => resolveChain(chain)?.usdcMint === error.asset,
  );
  let chain: string;
  let address: string | undefined;
  let held: string;
  let drawn = '';
  if (solanaChain !== undefined && f.solana !== undefined) {
    chain = solanaChain;
    address = f.solana.address;
    try {
      held = `${(await f.tokenBalance(solanaChain, f.solana.address, error.asset)) ?? 0n}`;
    } catch {
      held = 'an amount the RPC did not answer';
    }
    drawn = allowanceText(await f.allowanceLine(), solanaChain);
  } else {
    chain = error.asset.toLowerCase() === ADDR.USDC.toLowerCase() ? BASE.caip2 : 'its chain';
    address = f.base;
    held = error.held.toString();
  }
  return failureOf(
    new WalletError(
      'INSUFFICIENT_FUNDS',
      `this wallet holds too little to pay ${f.origin}: it needs ${error.amount} units of USDC ` +
        `(${peerWord(error.asset) ?? 'an asset it could not name'}) on ${chain} and holds ${held}` +
        (address === undefined ? '' : ` at ${address}`) +
        drawn +
        (address === undefined ? '' : `; fund ${address}`) +
        '. Nothing was signed',
    ),
  );
}

/**
 * What the policy's allowance could add on `chain`, for an `insufficient_funds` refusal: how much
 * it lets the wallet move, or why it cannot pay. Empty when the policy names none.
 */
function allowanceText(line: AllowanceLine | null, chain: string): string {
  if (line === null) return '';
  const named = `the allowance on ${line.token_account} (owner ${line.owner})`;
  if (line.chain !== chain) {
    return `; ${named} is of ${line.mint}, not this chain's USDC, so it pays nothing here`;
  }
  return line.usable
    ? `; ${named} lets it move ${line.spendable} (${line.delegated_amount} delegated, ` +
        `${line.balance} held)`
    : `; ${named} cannot be drawn on: ${line.why}`;
}

/**
 * How long a signed payment stays counted. A Solana one: until its blockhash
 * lapses, when it is freed if it never landed. A Base one: until it provably never landed.
 */
function countedText(payments: readonly SentPayment[]): string {
  return payments.some((payment) => payment.network.startsWith('solana:'))
    ? 'it stays counted until its blockhash lapses, and is freed then if it never landed'
    : 'it stays counted until it provably never landed';
}

/** What becomes of a payment the payee holds and did not take. */
function heldText(f: Failing, payments: readonly SentPayment[]): string {
  return (
    `${countedText(payments)}, and ` +
    (f.keyed
      ? 'the same request with the same Idempotency-Key re-sends that payment; a new key pays again'
      : 'with no Idempotency-Key on the request nothing re-sends it: a retry pays again')
  );
}

/** The ids of `payments`, once each, in the order they were sent. */
function idsOf(payments: readonly SentPayment[]): string[] {
  return [...new Set(payments.map((payment) => payment.paymentId))];
}

/**
 * What a retry of a request whose answer never came whole does to the payment it sent, as the
 * SDK's paying fetch does it. Keyed: the payment id is derived from the Idempotency-Key (with the
 * payer, method and URL) and the signed payment is kept under it, so the same request re-sends
 * those same bytes, and a new payment is signed only if the payee then refuses that one outright.
 * Unkeyed: each call draws a fresh payment id, so nothing can re-send this one and the payee has
 * no id to match a retry to: a retry signs a new payment.
 */
function retryText(f: Pick<Failing, 'keyed'>): string {
  return f.keyed
    ? 'a retry of the same request with the same Idempotency-Key re-sends that same signed ' +
        'payment, not a new one (a new payment is signed only if the payee refuses it outright); ' +
        'a retry under a new key, or none, signs and sends a new payment'
    : 'with no Idempotency-Key on the request nothing re-sends it: a retry of the same request ' +
        'signs and sends a new payment, counted beside this one';
}

/**
 * The request got no whole answer (`what` says how, in the wallet's words): whether a payment was
 * signed and sent before that, its id, that it is counted against this wallet's limits and until
 * when, and what a retry does. Fixed words, so an agent never reads a sent payment as none.
 */
function payeeUnreachable(f: Failing, what: string): FailureAnswer {
  const payments = [...f.track.sent, ...f.track.unsettled];
  const ids = idsOf(payments);
  const paid =
    ids.length === 0
      ? 'no payment was signed'
      : `payment ${ids.join(', ')} was signed and sent before the failure and is counted against ` +
        `this wallet's limits: ${countedText(payments)}; ${retryText(f)}`;
  const line = failureOf(new WalletError('PAYEE_UNREACHABLE', `${what}; ${paid}`));
  return ids.length === 0 ? line : { ...line, payment_ids: ids };
}

/**
 * The paid request answered with a 402: the payee's code, and whether it rejected the payment
 * outright (it can never settle as signed: a retry signs a new one) or holds it, or has it pending
 * (the same Idempotency-Key re-sends that payment). Either way it stays counted. A code is a
 * rejection only as the SDK reads one (its `REFUSED_OUTRIGHT`, the Solana rail's): and never when
 * the 402 carries a PAYMENT-RESPONSE, since a settle was tried and the money may have moved.
 */
function payeeRefused(f: Failing, code: RefusalCode, settleTried: boolean): FailureAnswer {
  const ids = idsOf(f.track.unsettled);
  const rejected = !settleTried && code.kind === 'code' && refusesOutright(code.code);
  const said =
    code.kind === 'none'
      ? ' and no code'
      : code.kind === 'unrecognised'
        ? ' and an unrecognised code'
        : ` ${code.code}`;
  const what = rejected
    ? 'the payee rejected it outright, so it can never settle as signed: ' +
      `${countedText(f.track.unsettled)}, and a retry signs a new payment`
    : `the payee holds it or has it pending, not rejected: ${heldText(f, f.track.unsettled)}`;
  const line = failureOf(
    new WalletError(
      'PAYEE_REFUSED',
      `${f.origin} answered payment ${ids.join(', ')} with HTTP 402${said}; ${what}`,
    ),
  );
  return { ...line, payment_ids: ids };
}

/**
 * The code a payee's 402 gives, as a refusal may repeat it: one the SDK or the Solana rail knows,
 * or any other short token (`PEER_WORD`); a code that is neither (a sentence, a control) is only
 * said to be unrecognised.
 */
type RefusalCode = { kind: 'code'; code: string } | { kind: 'unrecognised' } | { kind: 'none' };

/** Whether `code` refuses the payment outright, as the SDK or the Solana rail reads one. */
function refusesOutright(code: string): boolean {
  return REFUSED_OUTRIGHT.has(code) || SOLANA_EXACT_REFUSED_OUTRIGHT.has(code);
}

/**
 * The code a payee's 402 gives: its PAYMENT-REQUIRED `error` (a header over
 * `PAYMENT_REQUIRED_MAX_CHARS` is not decoded), else its JSON body's `code` or `error`, the body
 * read through the capped reader (`MAX_BODY_BYTES`, a peer's deadline).
 */
async function refusalCodeOf(response: Response): Promise<RefusalCode> {
  const given = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  const header = response.headers.get('payment-required');
  let code: string | undefined;
  if (header !== null && header.length <= PAYMENT_REQUIRED_MAX_CHARS) {
    try {
      const challenge: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      code = given((challenge as { error?: unknown } | null)?.error);
    } catch {
      // No readable challenge: the body may say.
    }
  }
  try {
    if (code === undefined) {
      const read = await readCapped(response, {
        maxBytes: MAX_BODY_BYTES,
        timeoutMs: PEER_READ_TIMEOUT_MS,
      });
      if (read.kind === 'whole') {
        const body: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
        const { code: bodyCode, error } = (body ?? {}) as { code?: unknown; error?: unknown };
        code = given(bodyCode) ?? given(error);
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // No JSON body.
  }
  if (code === undefined) return { kind: 'none' };
  return refusesOutright(code) || PEER_WORD.test(code)
    ? { kind: 'code', code }
    : { kind: 'unrecognised' };
}

/** The x402 version this wallet pays: its challenge in a PAYMENT-REQUIRED header. */
const PAID_X402_VERSION = 2;

/** The accepts a refusal lists, at most; the rest are counted. */
const OFFERS_LISTED = 4;

/**
 * What a final 402 nothing was sent for offered, for `no_payable_offer`: a
 * PAYMENT-REQUIRED header the SDK could not read, an x402 challenge in the body (version 1 puts
 * it there; this wallet pays version 2 only), an MPP challenge (`mpp`: the refusal names it and
 * says this wallet does not speak MPP), or nothing it can read. The body is read for it and not answered.
 */
async function unpaidOfferOf(response: Response, mpp: boolean): Promise<string> {
  if (response.headers.has('payment-required')) {
    await response.body?.cancel();
    return `its PAYMENT-REQUIRED header is not an x402 version ${PAID_X402_VERSION} challenge this wallet can read`;
  }
  const challenge = await bodyChallengeOf(response);
  if (challenge !== undefined) {
    const offers = offersText(challenge.accepts);
    if (challenge.version === PAID_X402_VERSION) {
      return (
        `its x402 version ${PAID_X402_VERSION} challenge is in the response body, with no ` +
        `PAYMENT-REQUIRED header, which is where this wallet reads one${offers}`
      );
    }
    const version =
      challenge.version === undefined ? 'an x402 version' : `x402 version ${challenge.version}`;
    return (
      `it asks to be paid by ${version} (its challenge in the response body), a version this ` +
      `wallet does not pay: it pays x402 version ${PAID_X402_VERSION} (a PAYMENT-REQUIRED ` +
      `header)${offers}`
    );
  }
  return mpp
    ? 'the 402 carries no x402 PAYMENT-REQUIRED offer'
    : 'the 402 carries nothing this wallet can read: no x402 PAYMENT-REQUIRED offer, and no x402 ' +
        'challenge in its body';
}

/**
 * An x402 challenge in a 402's JSON body (an object with an `x402Version`): its version when it is
 * a small whole number, and its `accepts` when a list. Undefined for any other body.
 */
async function bodyChallengeOf(
  response: Response,
): Promise<{ version: number | undefined; accepts: unknown[] } | undefined> {
  let body: unknown;
  try {
    // Read as a stream up to the cap, by a peer's deadline: a body past either is no challenge.
    const read = await readCapped(response, {
      maxBytes: MAX_BODY_BYTES,
      timeoutMs: PEER_READ_TIMEOUT_MS,
    });
    if (read.kind !== 'whole') return undefined;
    body = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch (error) {
    // A body that broke off is no answer to read a challenge in: the payee gave none whole.
    if (brokenAnswerIn(error) !== undefined) throw error;
    return undefined;
  }
  if (typeof body !== 'object' || body === null || !('x402Version' in body)) return undefined;
  const { x402Version, accepts } = body as { x402Version: unknown; accepts?: unknown };
  const number =
    typeof x402Version === 'string' && /^\d{1,3}$/.test(x402Version)
      ? Number(x402Version)
      : x402Version;
  return {
    version:
      typeof number === 'number' && Number.isInteger(number) && number >= 0 && number < 1000
        ? number
        : undefined,
    accepts: Array.isArray(accepts) ? accepts : [],
  };
}

/**
 * `; it offers ...`: each accept's scheme, network and asset (an x402 version 1 accept names its
 * network by name, `base-sepolia`, and its price as `maxAmountRequired`), in the payee's words
 * only where they are short tokens. Empty for none.
 */
function offersText(accepts: readonly unknown[]): string {
  if (accepts.length === 0) return '';
  const listed = accepts.slice(0, OFFERS_LISTED).map((accept) => {
    const fields = (typeof accept === 'object' && accept !== null ? accept : {}) as Record<
      string,
      unknown
    >;
    const asset = peerWord(fields.asset);
    const amount = peerWord(fields.maxAmountRequired) ?? peerWord(fields.amount);
    return (
      `${peerWord(fields.scheme) ?? 'an unnamed scheme'} on ${peerWord(fields.network) ?? 'an unnamed network'}` +
      (asset === undefined ? '' : ` in ${asset}`) +
      (amount === undefined ? '' : ` (${amount} units)`)
    );
  });
  const more = accepts.length - listed.length;
  return `; it offers ${listed.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

// ---------------------------------------------------------------------------------------------
// The Base half

export interface BaseHalfOptions {
  /** `AGENTPAY_BASE_RPC_URL`: http(s) or ws(s). */
  rpcUrl: string;
  /** The EVM payer's address, known without unlocking. */
  address: Address;
  /** The payer's 32-byte secp256k1 key, read on its first signature; zeroed once read. */
  key: () => Promise<Uint8Array>;
}

/**
 * The Base half over `rpcUrl` for the EVM payer: its key is read on the first signature the SDK
 * asks for, not before, and held as a viem account for the rest of the call.
 */
export function baseHalf(options: BaseHalfOptions): BaseHalf {
  let url: URL;
  try {
    url = new URL(options.rpcUrl);
  } catch {
    throw new WalletError('CONFIG', `${BASE_RPC_ENV} is not a URL`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new WalletError(
      'CONFIG',
      `${BASE_RPC_ENV} must be http(s) or ws(s), not ${url.protocol}`,
    );
  }
  const transport = url.protocol.startsWith('ws')
    ? webSocket(options.rpcUrl)
    : http(options.rpcUrl);
  let opened: Promise<ChannelSigner> | undefined;
  const open = (): Promise<ChannelSigner> => {
    opened ??= options.key().then((key) => {
      try {
        const signer = fromViemAccount(privateKeyToAccount(bytesToHex(key)));
        if (signer.address.toLowerCase() !== options.address.toLowerCase()) {
          throw new WalletError('KEY_INVALID', `the key read is not ${options.address}'s`);
        }
        return signer;
      } finally {
        key.fill(0);
      }
    });
    return opened;
  };
  return {
    client: createClient({ transport }),
    signer: {
      address: options.address,
      signTypedData: async (typedData) => (await open()).signTypedData(typedData),
      signAuthorization: async (request) => (await open()).signAuthorization(request),
    },
  };
}

// ---------------------------------------------------------------------------------------------

function smaller(a: bigint, b: bigint): bigint {
  return a <= b ? a : b;
}

function larger(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}
