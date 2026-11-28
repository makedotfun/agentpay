import {
  newPaymentId,
  PEER_DOCUMENT_MAX_BYTES,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  PeerAnswerError,
  readCappedJson,
} from '@agentpay/sdk';
import {
  type FailureAnswer,
  failure,
  parseUsdcAmount,
  resolveChain,
  type SignTransactionAnswer,
  shortTokenOf,
  transactionErrorName,
} from '@agentpay/solana/contract';
import type { QuoteContext } from '@agentpay/solana/gate';
import { base58Decode } from '@agentpay/solana/keys';
import { railsOriginOf } from '@agentpay/solana/rails';
import {
  ChainReadError,
  DEFAULT_RPC_TIMEOUT_MS,
  isRateLimitAnswer,
  PRIORITY_FEE_FLOOR_MICROLAMPORTS,
  priorityFeePrice,
  type RpcCall,
  readPriorityFees,
  refusedReadError,
  refusedStatusError,
  rpcRefusalWords,
  type SolanaChainReader,
} from '@agentpay/solana/rpc';
import type { SolanaSigner } from '@agentpay/solana/signer';
import {
  buildExactPayment,
  ExactPaymentError,
  exactComputeUnitLimit,
  type X402ExpectedLeg,
  x402ExpectedLegs,
} from '@agentpay/solana/x402';
import {
  type Outcome,
  type SendAnswer,
  type SendInput,
  type SendStatus,
  type SignTransactionInput,
  WalletError,
} from './api.ts';
import { chainOf, walletFor } from './ops/address.ts';
import { retiredRefusal } from './ops/retired.ts';
import type { SpendCaps } from './ops/sign-transaction.ts';
import { type LoadedPolicy, selfFeeAllowance, UNLISTED_SEND, usdcLimitsWhy } from './policy.ts';
import { rpcClock } from './telemetry.ts';
import type { Vault } from './vault.ts';
import { type SpendWindow, UsdcLimitsError } from './window.ts';

/**
 * `send`: USDC from a Solana wallet, as one plain `TransferChecked` to the
 * recipient's associated token account, with a `CreateIdempotent` of that account when the chain
 * does not hold it.
 *
 * - The recipient must be a payout wallet or a `send_to` entry. One the policy does not list is
 *   built and handed to the gate all the same, which holds it (exit 5 `destination_needs_owner`):
 *   `sign-transaction` records the intent and answers its `approval_id`, and the `why` says it is
 *   the wallet owner's to approve, in a terminal, and names the policy's `budget`, which would
 *   open it, as the owner's field. Once the owner approved it, the same send passes that one hold
 *   once. With an operator's budget the send must fit inside it, checked against
 *   everything the window counts, and the gate is handed, for this one call, a policy whose
 *   `send_to` holds the recipient. On the CLI the caller's budget variables are no operator's
 *   budget: there only the file's `budget` opens it.
 * - With `relay` (an origin the policy's `relays` pins), the relayer is the fee payer: its quote
 *   (`GET /agentpay/v1/solana/quote`) prices the send, the transaction is built as its relay takes
 *   it (the compute budget inside the quote's caps, a create it funds, the transfer, the fee leg to
 *   its fee wallet, the payment id as memo), the fee leg counts in the caps beside the amount, and
 *   `POST /agentpay/v1/solana/pay` lands it. A 409 means the relay has not seen it land yet: the
 *   answer says so and nothing is signed again. `settled` is the relay's receipt; the wallet read
 *   no chain.
 * - Without one, the wallet pays its own fee when it holds the SOL and the self-fee allowance, where
 *   the owner set one, has room; the transaction is sent and polled to a status. A create it would fund needs its rent
 *   (`rentExemptLamports(165)`, the chain's) inside `sol_cap_lamports` and what is left of
 *   `sol_per_day_lamports`, and the gate judges it again. An allowance or a cap that rules the fee
 *   or the rent out is exit 4 `relay_required`; too little SOL for the fee and that rent together
 *   is exit 4 `insufficient_funds`, which names a relay as the other way.
 * - Too little USDC for the amount (and a relay's fee) is exit 4 `insufficient_funds`, naming the
 *   chain, what is needed and held, and the address to fund. Nothing is signed.
 * - The compute-unit price is the policy's `solana.priority_fee`: `auto` sets it
 *   from the fees recent slots saw for the accounts the send writes, inside the relay's quoted cap
 *   (10 000 micro-lamports a unit for a self-paid send), the verifier's and 1% of the amount; a
 *   self-paid send's fee never exceeds what is left of the self-fee allowance, where one is set
 *   (with none, those three bound it alone). A fee read that fails builds at 1 micro-lamport a unit.
 * - A chain read that fails before anything is signed is exit 6 `chain_read_failed` with why: an
 *   RPC that refused or rate-limited this machine says so, naming the policy's `rpc` field.
 * - No refusal repeats an argument's value: the recipient, the amounts and the
 *   relay are named as "the --to given", never as typed.
 *
 * Every send is signed by `sign-transaction` with its intent bound, so the gate judges it and the
 * window counts it before the key is touched. `--max-out` bounds the whole send, fee included.
 */

export const RELAY_QUOTE_PATH = '/agentpay/v1/solana/quote';
export const RELAY_PAY_PATH = '/agentpay/v1/solana/pay';

/** Lamports a transaction pays per signature. */
const LAMPORTS_PER_SIGNATURE = 5_000n;
/** A token account's data bytes: the recipient's account a send creates. */
const TOKEN_ACCOUNT_BYTES = 165;
const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;
/** How often a self-paid send's status is read, and for how long at most. */
const POLL_EVERY_MS = 1_000;
const POLL_FOR_MS = 90_000;
/** A relay call gives up after this long. */
const RELAY_TIMEOUT_MS = 30_000;

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DECIMAL = /^(0|[1-9]\d*)$/;

/** What a self-paid send is submitted and followed with. */
export interface SolanaSubmitter {
  /** `sendTransaction` of a signed base64 wire; answers its signature. */
  send(wireBase64: string): Promise<string>;
  /** The signature's status at any commitment, searched in history; null when none is held. */
  status(signature: string): Promise<{
    confirmation: 'processed' | 'confirmed' | 'finalized' | null;
    err: unknown;
  } | null>;
  /** The block height at `finalized`. */
  blockHeight(): Promise<bigint>;
}

export interface SendContext {
  vault: Pick<Vault, 'get' | 'active' | 'successorOf'>;
  /** The policy in force, read once per call. */
  policy: () => LoadedPolicy;
  /** The wallet's `sign-transaction` under `policy` (the gate, the window, then the key). */
  signTransaction: (
    input: SignTransactionInput,
    policy: () => LoadedPolicy,
  ) => Promise<Outcome<SignTransactionAnswer>>;
  /**
   * The chain's reader (CAIP-2): accounts, balances, a recent blockhash, the rent of an account,
   * and the recent prioritization fees of the accounts a send writes.
   */
  reader: (
    chain: string,
    policy: LoadedPolicy,
  ) => Pick<
    SolanaChainReader,
    | 'accountOwners'
    | 'balance'
    | 'latestBlockhash'
    | 'tokenBalance'
    | 'rentExemptLamports'
    | 'recentPrioritizationFees'
  >;
  /** The one spend window, opened with these caps. */
  window: (caps: SpendCaps) => Pick<SpendWindow, 'lamportsLeft' | 'solLeft' | 'check'>;
  /** A self-paid send's submitter on a chain. */
  submitter: (chain: string, policy: LoadedPolicy) => SolanaSubmitter;
  /**
   * The sweep of the sponsored spends that may have lapsed (`sweepLapsed`), run once
   * before a check of the day's counters here would refuse, which is then made again. Absent,
   * nothing is swept here (`sign-transaction` still sweeps at its cap).
   */
  sweep?: () => Promise<unknown>;
  /** The relay's fetch. */
  fetch: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long a self-paid send's status is polled for; default 90 s. */
  pollForMs?: number;
  /** A relayed send's payment id; default the SDK's `newPaymentId`. */
  paymentId?: () => string;
}

/** The relay's quote, read off its wire. */
interface RelayQuote {
  network: string;
  asset: string;
  to: string;
  toTokenAccount: string;
  amount: bigint;
  fee: bigint;
  createAccount: boolean;
  feeTo: string;
  feeToTokenAccount: string;
  feePayer: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
  maxComputeUnits: number;
  maxPriorityFeeMicroLamports: number;
}

interface Sending {
  chain: string;
  mint: string;
  to: string;
  amount: bigint;
  maxOut: bigint | null;
  wallet: { name: string; address: string };
  loaded: LoadedPolicy;
  /** The policy the gate is handed: the one in force, or with the recipient opened by the operator. */
  policy: () => LoadedPolicy;
  /** Checks a total against the operator's budget, for a recipient it opened; else nothing. */
  /** The operator's budget check for an unlisted recipient, swept once before it refuses. */
  operatorCheck: (total: bigint) => Promise<FailureAnswer | null>;
}

/** One USDC send; every refusal is the contract's failure line. */
export async function send(ctx: SendContext, input: SendInput): Promise<Outcome<SendAnswer>> {
  const chain = chainOf(input.chain);
  if (chain.family !== 'solana') {
    return failure(
      'chain_unsupported',
      `send moves USDC on Solana, not on ${chain.id}: pass --chain solana or a solana:<genesis> id`,
    );
  }
  const mint = chain.usdcMint;
  if (mint === null) {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      `send moves USDC, and ${chain.id} has no known USDC`,
    );
  }
  if (!BASE58_ADDRESS.test(input.to)) {
    throw new WalletError('USAGE', 'the --to given is not a base58 Solana address');
  }
  const amount = parseUsdcAmount(input.amount);
  if (amount === null || amount === 0n) {
    throw new WalletError(
      'USAGE',
      'the --amount given is not a USDC amount above 0 like 1.5 (at most 6 decimals)',
    );
  }
  const maxOut = input.maxOut === undefined ? null : parseUsdcAmount(input.maxOut);
  if (maxOut === null && input.maxOut !== undefined) {
    throw new WalletError(
      'USAGE',
      'the --max-out given is not a USDC amount like 1.5 (at most 6 decimals)',
    );
  }
  const envelope = walletFor(ctx.vault, chain, input.wallet);
  if (envelope.retired !== undefined) {
    // A retired wallet: exit 3 `wallet_retired` naming the successor (no successor recorded:
    // `no_wallet`). The rotation's own sweep signs through a view where the wallet is not retired.
    return retiredRefusal(ctx.vault, envelope, { kind: 'send' });
  }
  if (input.to === envelope.address) {
    throw new WalletError('USAGE', 'the --to given is the sending wallet itself');
  }

  const loaded = ctx.policy();
  const listed =
    loaded.file.payout_wallets.includes(input.to) || loaded.file.send_to.includes(input.to);
  let policy = (): LoadedPolicy => loaded;
  let operatorCheck = async (_total: bigint): Promise<FailureAnswer | null> => null;
  const { operator } = loaded;
  // With no operator budget, an unlisted recipient is the gate's to hold, and the owner's to
  // approve: the hold is recorded with its intent.
  if (!listed && operator !== null) {
    // The operator's budget opens it, for this call only.
    const opened: LoadedPolicy = {
      ...loaded,
      file: { ...loaded.file, send_to: [...loaded.file.send_to, input.to] },
    };
    policy = () => opened;
    const check = (total: bigint): FailureAnswer | null => {
      try {
        ctx
          .window({
            perCall: operator.perTxUsdc,
            perDay: operator.perDayUsdc,
            selfFeeLamportsPerDay: selfFeeAllowance(loaded.file),
            // Every limit of the operator's budget the send is over, and whose it is.
            limits: (over) =>
              usdcLimitsWhy(over, {
                kind: 'budget',
                from: operator.from,
                path: loaded.path,
                what: UNLISTED_SEND,
              }),
          })
          .check(total);
        return null;
      } catch (error) {
        if (!(error instanceof UsdcLimitsError)) throw error;
        return failure('over_budget', error.detail);
      }
    };
    // Before it refuses, free what provably never landed, then check again.
    operatorCheck = async (total) => {
      const refusal = check(total);
      if (refusal === null || ctx.sweep === undefined) return refusal;
      await ctx.sweep();
      return check(total);
    };
  }

  const sending: Sending = {
    chain: chain.id,
    mint,
    to: input.to,
    amount,
    maxOut,
    wallet: { name: envelope.name, address: envelope.address },
    loaded,
    policy,
    operatorCheck,
  };
  try {
    return input.relay === undefined
      ? await selfPaid(ctx, sending)
      : await relayed(ctx, sending, input.relay);
  } catch (error) {
    // A read before the signature (or its own submit's) that failed: nothing was signed.
    if (error instanceof ChainReadError) return failure('chain_read_failed', error.message);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Self-paid

async function selfPaid(ctx: SendContext, s: Sending): Promise<Outcome<SendAnswer>> {
  const { loaded } = s;
  const reader = ctx.reader(s.chain, loaded);
  const wallet = s.wallet.address;
  const [source, destination] = await Promise.all([
    tokenAccountOf(wallet, s.mint, s.chain),
    tokenAccountOf(s.to, s.mint, s.chain),
  ]);
  const short = await usdcShort(reader, s, source, s.amount);
  if (short !== null) return short;
  const owners = await reader.accountOwners([destination]);
  const create = (owners.get(destination) ?? null) === null;
  const limit = exactComputeUnitLimit(create ? 1 : 0, 0);

  const selfFee = selfFeeAllowance(loaded.file);
  const solCap = BigInt(loaded.file.solana.sol_cap_lamports);
  const solPerDay = BigInt(loaded.file.solana.sol_per_day_lamports);
  const window = ctx.window({
    perCall: loaded.caps.perTxUsdc,
    perDay: loaded.caps.perDayUsdc,
    selfFeeLamportsPerDay: selfFee,
    solPerDayLamports: solPerDay,
  });
  // The price is set before the gate judges the bytes, and the whole fee stays
  // inside what is left of the self-fee allowance (the floor still pays 1, and is refused below
  // when even that does not fit). With no allowance set the builder's own caps
  // bound it: 10 000 micro-lamports a unit, the verifier's cap and 1% of the amount.
  const auto = loaded.file.solana.priority_fee === 'auto';
  const writes = [wallet as typeof source, source, destination];
  const fees = auto ? await readPriorityFees(reader, writes) : null;
  const feeLeft = window.lamportsLeft();
  const price = auto
    ? priorityFeePrice(fees, {
        computeUnitLimit: limit,
        amount: s.amount,
        ...(feeLeft === null ? {} : { maxFeeLamports: positive(feeLeft - LAMPORTS_PER_SIGNATURE) }),
      })
    : PRIORITY_FEE_FLOOR_MICROLAMPORTS;
  const fee =
    LAMPORTS_PER_SIGNATURE +
    (price * BigInt(limit) + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;

  // The recipient's account the send creates is funded by the wallet: its rent is the chain's.
  const rent = create ? await reader.rentExemptLamports(TOKEN_ACCOUNT_BYTES) : 0n;
  const needs = fee + rent;

  const lamports = await reader.balance(wallet as Parameters<typeof reader.balance>[0]);
  // What the policy rules out, which more SOL would not change: a relay is the way. `byDay` is
  // what the day's counters rule out, which a spend that provably never landed may free.
  const ruledOut = (): { ruled: string[]; byDay: boolean } => {
    const ruled: string[] = [];
    let byDay = false;
    const left = window.lamportsLeft();
    if (left !== null && fee > left) {
      byDay = true;
      ruled.push(
        `its ${fee}-lamport fee is above the ${left} left of self_fee_lamports_per_day ${selfFee}`,
      );
    }
    const solLeft = window.solLeft();
    if (create && solCap === 0n) {
      ruled.push('the recipient has no token account, and sol_cap_lamports 0 lets it fund none');
    } else if (create && rent > solCap) {
      ruled.push(
        `the recipient has no token account, and its ${rent}-lamport rent is above sol_cap_lamports ${solCap}`,
      );
    } else if (create && rent > solLeft) {
      byDay = true;
      ruled.push(
        `the recipient has no token account, and its ${rent}-lamport rent is above the ${solLeft} left of sol_per_day_lamports ${solPerDay}`,
      );
    }
    return { ruled, byDay };
  };
  let verdict = ruledOut();
  if (verdict.byDay && ctx.sweep !== undefined) {
    // Before the day's counters refuse, free what provably never landed, then again.
    await ctx.sweep();
    verdict = ruledOut();
  }
  const { ruled } = verdict;
  if (ruled.length > 0) {
    if (lamports < needs) {
      ruled.push(
        `it holds ${lamports} lamports, and the send needs ${needs}${rent === 0n ? '' : ` (its ${fee}-lamport fee and ${rent} of rent)`}`,
      );
    }
    // What is refused and the step first, what rules the fee out after.
    return failure(
      'relay_required',
      `this wallet cannot pay its own fee, so this send is refused: ${relayHint(loaded)}; or ` +
        "the wallet's owner raises the policy field named below, and the policy file is the " +
        `wallet owner's to change. Ruled out: ${ruled.join('; ')}`,
    );
  }
  if (lamports < needs) {
    const what =
      rent === 0n
        ? `to pay its own fee: the send needs ${fee} lamports`
        : `to pay its own fee and the recipient's new token account: the send needs ${needs} lamports (its ${fee}-lamport fee and ${rent} of rent)`;
    return failure(
      'insufficient_funds',
      `this wallet holds too little SOL ${what} on ` +
        `${s.chain} and it holds ${lamports}; fund ${wallet} with SOL, or ${relayHint(loaded)}. ` +
        'Nothing was signed',
    );
  }
  const over = overMaxOut(s, s.amount, 0n);
  if (over !== null) return over;
  const operator = await s.operatorCheck(s.amount);
  if (operator !== null) return operator;

  const latest = await reader.latestBlockhash();
  const wire = compileSend({
    wallet,
    source,
    destination,
    to: s.to,
    mint: s.mint,
    amount: s.amount,
    create,
    computeUnitLimit: limit,
    computeUnitPriceMicroLamports: price,
    blockhash: latest.blockhash,
  });
  const quote: QuoteContext = { kind: 'send', to: s.to, mint: s.mint, amount: s.amount };
  const signed = await ctx.signTransaction(
    {
      transaction: wire,
      chain: s.chain,
      encoding: 'base64',
      wallet: s.wallet.name,
      quote,
      ...(s.maxOut === null ? {} : { maxOut: usdcText(s.maxOut) }),
      expect: {
        fee_payer: wallet,
        to: [{ token_account: destination, amount: s.amount.toString() }],
      },
    },
    s.policy,
  );
  if (!signed.ok) return signed;

  const submitter = ctx.submitter(s.chain, loaded);
  let signature: string;
  try {
    signature = await submitter.send(signed.wire);
  } catch (error) {
    if (error instanceof ChainReadError && error.kind === 'rpc') {
      return failure(
        'chain_read_failed',
        `the RPC refused the signed send: ${error.message}; it counts until its blockhash lapses`,
      );
    }
    return answer(s, signed, {
      status: 'pending',
      signature: signed.signature,
      why: `the RPC did not answer the send (${messageOf(error)}): it may still land until block ${latest.lastValidBlockHeight}; read its signature's status, never send it again`,
    });
  }
  const { status, why } = await follow(ctx, submitter, signature, latest.lastValidBlockHeight);
  return answer(s, signed, { status, signature, why });
}

/** Polls a sent transaction until it is seen, failed or expired, or the poll runs out. */
async function follow(
  ctx: SendContext,
  submitter: SolanaSubmitter,
  signature: string,
  lastValidBlockHeight: bigint,
): Promise<{ status: SendStatus; why: string | null }> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = ctx.pollForMs ?? POLL_FOR_MS;
  for (let waited = 0; ; waited += POLL_EVERY_MS) {
    try {
      // The height first: a signature found missing after it was already past landing.
      const height = await submitter.blockHeight();
      const seen = await submitter.status(signature);
      if (seen !== null && seen.err !== null && seen.err !== undefined) {
        return {
          status: 'failed',
          why: `it landed and failed (${transactionErrorName(seen.err)}): the fee was paid, no USDC moved`,
        };
      }
      if (seen?.confirmation === 'finalized') return { status: 'finalized', why: null };
      if (seen?.confirmation === 'confirmed') return { status: 'confirmed', why: null };
      if (seen === null && height > lastValidBlockHeight) {
        return {
          status: 'expired',
          why: `its blockhash lapsed at block ${lastValidBlockHeight} and the chain does not hold it: it never lands, and what it counted is released`,
        };
      }
    } catch {
      // A read that failed is tried again; the poll's end says pending.
    }
    if (waited >= until) {
      return {
        status: 'pending',
        why: `not confirmed within ${Math.round(until / 1000)} s: it may still land until block ${lastValidBlockHeight}; read its signature's status, never send it again`,
      };
    }
    await sleep(POLL_EVERY_MS);
  }
}

// ---------------------------------------------------------------------------------------------
// Relayed

async function relayed(ctx: SendContext, s: Sending, relay: string): Promise<Outcome<SendAnswer>> {
  const { loaded } = s;
  const origin = railsOriginOf(relay) ?? relay;
  const pin = loaded.file.relays.find(
    (each) => (railsOriginOf(each.origin) ?? each.origin) === origin,
  );
  if (pin === undefined) {
    return failure(
      'fee_payer_not_pinned',
      `the --relay given is not one of the policy's relays: pin its origin, fee_payer and fee_to under relays in ${loaded.path}`,
    );
  }
  const quote = await relayQuote(ctx, pin.origin, s);
  const mismatch = quoteMismatch(quote, s, pin);
  if (mismatch !== null) return failure('assertion_mismatch', `the relay's quote ${mismatch}`);
  if (quote.fee <= 0n) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} quoted no fee leg, which its send needs`,
    );
  }
  const over = overMaxOut(s, s.amount, quote.fee);
  if (over !== null) return over;
  const operator = await s.operatorCheck(s.amount + quote.fee);
  if (operator !== null) return operator;
  const reader = ctx.reader(s.chain, loaded);
  const source = await tokenAccountOf(s.wallet.address, s.mint, s.chain);
  const short = await usdcShort(reader, s, source, s.amount + quote.fee);
  if (short !== null) return short;

  const paymentId = (ctx.paymentId ?? newPaymentId)();
  let payment: Awaited<ReturnType<typeof buildExactPayment>>;
  try {
    payment = await buildExactPayment({
      requirements: {
        scheme: 'exact',
        network: s.chain,
        asset: s.mint,
        amount: (s.amount + quote.fee).toString(),
        payTo: s.to,
        extra: {
          feePayer: quote.feePayer,
          memo: paymentId,
          splits: [{ payTo: quote.feeTo, amount: quote.fee.toString() }],
          ...(quote.createAccount ? { ataCreationRequired: true } : {}),
          recentBlockhash: quote.blockhash,
          lastValidBlockHeight: quote.lastValidBlockHeight.toString(),
        },
      },
      payer: s.wallet.address,
      reader,
      priorityFee: loaded.file.solana.priority_fee,
      priorityFeeCap: BigInt(quote.maxPriorityFeeMicroLamports),
    });
  } catch (error) {
    if (error instanceof ExactPaymentError) {
      throw new WalletError(
        'RELAY_FAILED',
        `the relay's quote does not make a send: ${error.message}`,
      );
    }
    throw error;
  }
  const [primary, feeLeg] = payment.legs;
  const built =
    payment.computeUnitLimit > quote.maxComputeUnits
      ? `sets ${payment.computeUnitLimit} compute units, above the relay's ${quote.maxComputeUnits}`
      : payment.computeUnitPriceMicroLamports > BigInt(quote.maxPriorityFeeMicroLamports)
        ? `sets ${payment.computeUnitPriceMicroLamports} micro-lamports a unit, above the relay's ${quote.maxPriorityFeeMicroLamports}`
        : payment.created.length !== (quote.createAccount ? 1 : 0)
          ? `creates ${payment.created.length} accounts where the quote says ${quote.createAccount ? 'one' : 'none'}: quote again`
          : primary?.destination !== quote.toTokenAccount
            ? `pays ${primary?.destination}, not the quote's ${quote.toTokenAccount}`
            : feeLeg?.destination !== quote.feeToTokenAccount
              ? `pays its fee to ${feeLeg?.destination}, not the quote's ${quote.feeToTokenAccount}`
              : null;
  if (built !== null) {
    throw new WalletError('RELAY_FAILED', `the send built for relay ${pin.origin} ${built}`);
  }

  const intent: QuoteContext = {
    kind: 'send',
    to: s.to,
    mint: s.mint,
    amount: s.amount,
    relay: pin.origin,
  };
  const signed = await ctx.signTransaction(
    {
      transaction: wireBase64Of(payment.transaction),
      chain: s.chain,
      encoding: 'base64',
      wallet: s.wallet.name,
      quote: intent,
      ...(s.maxOut === null ? {} : { maxOut: usdcText(s.maxOut) }),
      expect: {
        fee_payer: quote.feePayer,
        memo: paymentId,
        to: [
          { token_account: quote.toTokenAccount, amount: s.amount.toString() },
          { token_account: quote.feeToTokenAccount, amount: quote.fee.toString() },
        ],
      },
    },
    s.policy,
  );
  if (!signed.ok) return signed;

  const relayed = { relay: pin.origin, fee: quote.fee, feePayer: quote.feePayer, paymentId };
  let response: Response;
  try {
    response = await ctx.fetch(new URL(RELAY_PAY_PATH, pin.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ transaction: signed.wire, paymentId }),
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
  } catch (error) {
    return answer(s, signed, {
      status: 'pending',
      signature: signed.signature,
      why: `relay ${pin.origin} did not answer (${messageOf(error)}): the send may still land until block ${quote.lastValidBlockHeight}; never sign ${paymentId} again`,
      ...relayed,
    });
  }
  if (response.status === 409) {
    await response.body?.cancel();
    return answer(s, signed, {
      status: 'pending',
      signature: signed.signature,
      why: `relay ${pin.origin} has not seen payment ${paymentId} land yet (409): its reconcile resolves it within 120 s; it is never signed again`,
      ...relayed,
    });
  }
  const { body, unread } = await relayAnswer(response);
  // What a signed send counted is freed once it provably never landed.
  const counted = lapseText(quote.lastValidBlockHeight);
  if (!response.ok) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} refused payment ${paymentId} (${relayRefusal(response, body, unread)}); ${counted}`,
    );
  }
  const receipt = (body ?? {}) as { paymentId?: unknown; status?: unknown; signature?: unknown };
  if (
    receipt.paymentId !== paymentId ||
    receipt.status !== 'settled' ||
    typeof receipt.signature !== 'string'
  ) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} answered payment ${paymentId} with no settled receipt for it${unread === null ? '' : ` (${unread})`}; ${counted}`,
    );
  }
  if (!isSignature(receipt.signature)) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} settled payment ${paymentId} with a receipt that names no signature; ${counted}`,
    );
  }
  // `settled` is the relay's receipt; the wallet read no chain.
  return answer(s, signed, {
    status: 'settled',
    signature: receipt.signature,
    why: null,
    ...relayed,
  });
}

/**
 * What becomes of a relayed send signed and not settled: it stays counted until
 * its blockhash lapses, and is freed then if it never landed.
 */
function lapseText(lastValidBlockHeight: bigint): string {
  return (
    'the signed send stays counted until its blockhash lapses (after block ' +
    `${lastValidBlockHeight} at the latest), and is freed then if it never landed`
  );
}

/** `GET <relay>/agentpay/v1/solana/quote?to=&amount=`, read and checked. */
async function relayQuote(ctx: SendContext, origin: string, s: Sending): Promise<RelayQuote> {
  const url = new URL(RELAY_QUOTE_PATH, origin);
  url.searchParams.set('to', s.to);
  url.searchParams.set('amount', s.amount.toString());
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${origin} could not be reached: ${messageOf(error)}`,
    );
  }
  const { body, unread } = await relayAnswer(response);
  if (!response.ok) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${origin} quoted nothing (${relayRefusal(response, body, unread)})`,
    );
  }
  const quote = readQuote(body);
  if (quote === null) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${origin} answered no quote${unread === null ? '' : ` (${unread})`}`,
    );
  }
  return quote;
}

/**
 * A relay's refusal as the wallet repeats it: the HTTP status, the body's `code` when it is a
 * short token, and why the body was not read when it was too large or too slow. Its `detail`, or
 * a `code` that is a sentence, is the relay's own text and never repeated.
 */
function relayRefusal(response: Response, body: unknown, unread: string | null): string {
  const code = shortTokenOf((body as { code?: unknown } | null)?.code);
  return `HTTP ${response.status}${code === undefined ? '' : ` ${code}`}${unread === null ? '' : `, ${unread}`}`;
}

function readQuote(body: unknown): RelayQuote | null {
  if (typeof body !== 'object' || body === null) return null;
  const q = body as Record<string, unknown>;
  const text = (key: string): string | null =>
    typeof q[key] === 'string' ? (q[key] as string) : null;
  const units = (key: string): bigint | null => {
    const value = text(key);
    return value !== null && DECIMAL.test(value) ? BigInt(value) : null;
  };
  const count = (key: string): number | null => {
    const value = q[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const addresses = ['asset', 'to', 'toTokenAccount', 'feeTo', 'feeToTokenAccount', 'feePayer'];
  if (addresses.some((key) => !BASE58_ADDRESS.test(text(key) ?? ''))) return null;
  const amount = units('amount');
  const fee = units('fee');
  const height = units('lastValidBlockHeight');
  const network = text('network');
  const blockhash = text('blockhash');
  const maxComputeUnits = count('maxComputeUnits');
  const maxPriorityFeeMicroLamports = count('maxPriorityFeeMicroLamports');
  if (
    amount === null ||
    fee === null ||
    height === null ||
    network === null ||
    !isSolanaChainId(network) ||
    blockhash === null ||
    !BASE58_ADDRESS.test(blockhash) ||
    typeof q.createAccount !== 'boolean' ||
    maxComputeUnits === null ||
    maxPriorityFeeMicroLamports === null
  ) {
    return null;
  }
  return {
    network,
    asset: text('asset') as string,
    to: text('to') as string,
    toTokenAccount: text('toTokenAccount') as string,
    amount,
    fee,
    createAccount: q.createAccount,
    feeTo: text('feeTo') as string,
    feeToTokenAccount: text('feeToTokenAccount') as string,
    feePayer: text('feePayer') as string,
    blockhash,
    lastValidBlockHeight: height,
    maxComputeUnits,
    maxPriorityFeeMicroLamports,
  };
}

/**
 * Whether a quote's `network` is a Solana CAIP-2 id as written: a mismatch repeats it, so a quote
 * naming anything else is no quote.
 */
function isSolanaChainId(network: string): boolean {
  const resolved = resolveChain(network);
  return resolved?.family === 'solana' && resolved.id === network;
}

/** Where the quote is not the send asked, or not the pinned relay's; null when it is both. */
function quoteMismatch(
  quote: RelayQuote,
  s: Sending,
  pin: { origin: string; fee_payer: string; fee_to: string },
): string | null {
  if (quote.network !== s.chain) return `is for ${quote.network}, not ${s.chain}`;
  if (quote.asset !== s.mint) return `moves ${quote.asset}, not ${s.mint}`;
  if (quote.to !== s.to) return `pays ${quote.to}, not the --to given`;
  if (quote.amount !== s.amount) return `sends ${quote.amount}, not ${s.amount}`;
  if (quote.feePayer !== pin.fee_payer) {
    return `names the fee payer ${quote.feePayer}, not the fee_payer ${pin.fee_payer} the policy pins for ${pin.origin}`;
  }
  if (quote.feeTo !== pin.fee_to) {
    return `pays its fee to ${quote.feeTo}, not the fee_to ${pin.fee_to} the policy pins for ${pin.origin}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Shared

/**
 * Exit 4 `insufficient_funds` when the wallet's token account holds less than `needed` of the
 * mint: the chain, what is needed and held, and the address to fund; else null.
 */
async function usdcShort(
  reader: Pick<SolanaChainReader, 'tokenBalance'>,
  s: Sending,
  source: string,
  needed: bigint,
): Promise<FailureAnswer | null> {
  const held =
    (await reader.tokenBalance(source as Parameters<typeof reader.tokenBalance>[0])) ?? 0n;
  if (held >= needed) return null;
  return failure(
    'insufficient_funds',
    `this wallet holds too little USDC (${s.mint}) for the send: it needs ${needed} units on ` +
      `${s.chain} and holds ${held}; fund ${s.wallet.address}. Nothing was signed`,
  );
}

/**
 * `owner`'s associated token account of `mint`, as the gate derives it (the x402 layout's
 * destination of a one-leg payment to `owner`).
 */
export async function tokenAccountOf(
  owner: string,
  mint: string,
  network: string,
): Promise<X402ExpectedLeg['destination']> {
  const [leg] =
    (await x402ExpectedLegs({ network, asset: mint, amount: '1', payTo: owner, extra: {} })) ?? [];
  if (leg === undefined) throw new Error(`no token account of ${mint} derives for ${owner}`);
  return leg.destination;
}

/** `--max-out` against the whole send: exit 4, before anything is signed. */
function overMaxOut(s: Sending, amount: bigint, fee: bigint): FailureAnswer | null {
  if (s.maxOut === null || amount + fee <= s.maxOut) return null;
  const what =
    fee === 0n
      ? `the send takes ${amount}`
      : `the relay's fee of ${fee} brings the send to ${amount + fee}`;
  return failure('assertion_mismatch', `${what} USDC units, above --max-out ${s.maxOut}`);
}

function relayHint(loaded: LoadedPolicy): string {
  const relays = loaded.file.relays.map((pin) => pin.origin);
  return relays.length === 0
    ? `a 0-SOL send needs a relay: the wallet's owner pins one under relays in ${loaded.path}, ` +
        'then --relay <origin> names it'
    : `a 0-SOL send needs a relay: pass --relay with one of ${relays.join(', ')}`;
}

function answer(
  s: Sending,
  signed: SignTransactionAnswer,
  how: {
    status: SendStatus;
    signature: string;
    why: string | null;
    relay?: string;
    fee?: bigint;
    feePayer?: string;
    paymentId?: string;
  },
): SendAnswer {
  return {
    ok: true,
    status: how.status,
    chain: s.chain,
    signature: how.signature,
    signer: signed.signer,
    to: s.to,
    mint: s.mint,
    amount: s.amount.toString(),
    fee: (how.fee ?? 0n).toString(),
    relay: how.relay ?? null,
    fee_payer: how.feePayer ?? signed.effects.fee_payer,
    payment_id: how.paymentId ?? null,
    message_sha256: signed.message_sha256,
    effects: signed.effects,
    why: how.why,
    tier: signed.tier,
    hijack_bound: signed.hijack_bound,
  };
}

/** USDC units as `parseUsdcAmount` reads them back. */
function usdcText(units: bigint): string {
  const whole = units / 1_000_000n;
  const fraction = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

/** A base58 transaction signature. */
function isSignature(text: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(text);
}

/**
 * A relay's JSON answer, read through the capped reader: a document (a quote, a receipt) up to
 * `PEER_DOCUMENT_MAX_BYTES`, an error up to `PEER_ERROR_MAX_BYTES`, within `PEER_READ_TIMEOUT_MS`;
 * past either the read stops and the rest is never pulled. `body` is null when it was not read;
 * `unread` is the reader's fixed words when it was too large or too slow (a body that is not JSON
 * is just no body), never any of the relay's text.
 */
async function relayAnswer(response: Response): Promise<{ body: unknown; unread: string | null }> {
  try {
    const body = await readCappedJson(response, {
      maxBytes: response.ok ? PEER_DOCUMENT_MAX_BYTES : PEER_ERROR_MAX_BYTES,
      timeoutMs: PEER_READ_TIMEOUT_MS,
    });
    return { body, unread: null };
  } catch (error) {
    if (error instanceof PeerAnswerError && error.reason !== 'not_json') {
      return { body: null, unread: error.message };
    }
    return { body: null, unread: null };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------------------------
// The wire

type KitTransaction = Parameters<SolanaSigner['signTransactions']>[0][number];

/** A compact-u16 (Solana's short vector length). */
function shortVec(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  for (;;) {
    const low = rest & 0x7f;
    rest >>= 7;
    if (rest === 0) {
      out.push(low);
      return out;
    }
    out.push(low | 0x80);
  }
}

/**
 * A kit transaction as its base64 wire: the slot count, each slot in the map's order (an empty
 * one as 64 zero bytes), then the message bytes as they are.
 */
export function wireBase64Of(transaction: KitTransaction): string {
  const slots = Object.values(transaction.signatures) as (Uint8Array | null)[];
  const parts: Uint8Array[] = [Uint8Array.from(shortVec(slots.length))];
  for (const slot of slots) parts.push(slot ?? new Uint8Array(64));
  parts.push(Uint8Array.from(transaction.messageBytes));
  return Buffer.concat(parts).toString('base64');
}

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

interface SelfPaidSend {
  wallet: string;
  source: string;
  destination: string;
  to: string;
  mint: string;
  amount: bigint;
  create: boolean;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  blockhash: string;
}

interface CompiledInstruction {
  program: string;
  accounts: string[];
  data: number[];
}

function u32le(n: number): number[] {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return [...b];
}

function u64le(n: bigint): number[] {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return [...b];
}

/**
 * The self-paid send as an unsigned version-0 wire, its one slot (the wallet's: the fee payer and
 * the token authority) empty: `SetComputeUnitLimit`, `SetComputeUnitPrice`, a `CreateIdempotent`
 * of the recipient's account the wallet funds when it is missing, then the `TransferChecked`
 * (USDC's 6 decimals). No lookup table. The gate reads it back like any wire before it is signed.
 */
export function compileSend(send: SelfPaidSend): string {
  const instructions: CompiledInstruction[] = [
    { program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [2, ...u32le(send.computeUnitLimit)] },
    {
      program: COMPUTE_BUDGET_PROGRAM,
      accounts: [],
      data: [3, ...u64le(send.computeUnitPriceMicroLamports)],
    },
    ...(send.create
      ? [
          {
            program: ASSOCIATED_TOKEN_PROGRAM,
            accounts: [
              send.wallet,
              send.destination,
              send.to,
              send.mint,
              SYSTEM_PROGRAM,
              TOKEN_PROGRAM,
            ],
            data: [1],
          },
        ]
      : []),
    {
      program: TOKEN_PROGRAM,
      accounts: [send.source, send.mint, send.destination, send.wallet],
      data: [12, ...u64le(send.amount), 6],
    },
  ];
  // The wallet signs and is written to; the token accounts are written to; the rest only read.
  const writable = new Set([send.wallet, send.source, send.destination]);
  const keys: string[] = [send.wallet];
  for (const ix of instructions) {
    for (const key of [...ix.accounts, ix.program]) if (!keys.includes(key)) keys.push(key);
  }
  const ordered = [
    send.wallet,
    ...keys.filter((key) => key !== send.wallet && writable.has(key)),
    ...keys.filter((key) => !writable.has(key)),
  ];
  const readonlyUnsigned = ordered.filter((key) => !writable.has(key)).length;
  const index = (key: string): number => ordered.indexOf(key);
  const message: number[] = [
    0x80,
    1,
    0,
    readonlyUnsigned,
    ...shortVec(ordered.length),
    ...ordered.flatMap((key) => [...base58Decode(key)]),
    ...base58Decode(send.blockhash),
    ...shortVec(instructions.length),
    ...instructions.flatMap((ix) => [
      index(ix.program),
      ...shortVec(ix.accounts.length),
      ...ix.accounts.map(index),
      ...shortVec(ix.data.length),
      ...ix.data,
    ]),
    ...shortVec(0),
  ];
  return Buffer.concat([
    Uint8Array.from(shortVec(1)),
    new Uint8Array(64),
    Uint8Array.from(message),
  ]).toString('base64');
}

/** `value`, or 0 when it is below 0. */
function positive(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

/**
 * The submitter over a Solana RPC's JSON-RPC: `sendTransaction` (base64, preflight at
 * `confirmed`), `getSignatureStatuses` searched in history, `getBlockHeight` at `finalized`. An
 * RPC error answer is a `ChainReadError` of kind `rpc`; no answer, of kind `transport`.
 *
 * With `onCall`, so the operation in flight can count it, each call is timed from its request sent
 * to its answer read and told once, with its failure's class (`RpcErrorClass`) when it failed, as
 * the readers of `@agentpay/solana/rpc` tell theirs; what the submitter answers or throws does not
 * depend on it.
 */
export function rpcSubmitter(
  rpcUrl: string,
  fetchFn: typeof globalThis.fetch,
  onCall?: (call: RpcCall) => void,
): SolanaSubmitter {
  let id = 0;
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const clock = rpcClock(method, onCall);
    const signal = AbortSignal.timeout(DEFAULT_RPC_TIMEOUT_MS * 3);
    let response: Response;
    try {
      response = await fetchFn(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal,
      });
    } catch (cause) {
      clock.end(signal.aborted ? 'timeout' : 'transport');
      throw new ChainReadError('transport', method, `${method}: the RPC could not be reached`, {
        cause,
      });
    }
    const refused = refusedStatusError(method, rpcUrl, response.status);
    if (refused !== null) {
      clock.end(response.status === 403 ? 'refused' : 'rate_limited');
      throw refused;
    }
    if (!response.ok) {
      clock.end('http');
      throw new ChainReadError(
        'transport',
        method,
        `${method}: the RPC answered HTTP ${response.status}`,
      );
    }
    let text: string;
    let body: { result?: unknown; error?: { code?: unknown; data?: unknown } | null };
    let read = false;
    try {
      text = await response.text();
      read = true;
      body = JSON.parse(text) as typeof body;
    } catch (cause) {
      clock.end(read ? 'malformed' : signal.aborted ? 'timeout' : 'transport');
      throw new ChainReadError('malformed', method, `${method}: the RPC answered no JSON`, {
        cause,
      });
    }
    if (body === null || typeof body !== 'object') {
      clock.end('malformed');
      throw new ChainReadError('malformed', method, `${method}: the RPC answered no JSON object`);
    }
    if (body.error !== undefined) {
      if (isRateLimitAnswer(text)) {
        clock.end('rate_limited');
        const limited = refusedReadError(method, rpcUrl, 'rate-limited', null);
        throw new ChainReadError('rpc', method, limited.message);
      }
      clock.end('rpc');
      // The numeric code and, for a refused preflight, the transaction error's variant: the
      // node's message is never repeated.
      const data = body.error?.data;
      const err =
        data !== null && typeof data === 'object' ? (data as { err?: unknown }).err : undefined;
      throw new ChainReadError('rpc', method, rpcRefusalWords(method, body.error?.code, err));
    }
    clock.end();
    return body.result;
  };
  return {
    async send(wireBase64) {
      const result = await call('sendTransaction', [
        wireBase64,
        { encoding: 'base64', preflightCommitment: 'confirmed' },
      ]);
      if (typeof result !== 'string') {
        throw new ChainReadError(
          'malformed',
          'sendTransaction',
          'sendTransaction answered no signature',
        );
      }
      return result;
    },
    async status(signature) {
      const result = (await call('getSignatureStatuses', [
        [signature],
        { searchTransactionHistory: true },
      ])) as { value?: unknown[] } | null;
      const [status] = result?.value ?? [];
      if (status === undefined) {
        throw new ChainReadError(
          'malformed',
          'getSignatureStatuses',
          'getSignatureStatuses answered no status',
        );
      }
      if (status === null) return null;
      const { confirmationStatus, err } = status as { confirmationStatus?: unknown; err?: unknown };
      const confirmation =
        confirmationStatus === 'processed' ||
        confirmationStatus === 'confirmed' ||
        confirmationStatus === 'finalized'
          ? confirmationStatus
          : null;
      return { confirmation, err: err ?? null };
    },
    async blockHeight() {
      const result = await call('getBlockHeight', [{ commitment: 'finalized' }]);
      if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0) {
        throw new ChainReadError(
          'malformed',
          'getBlockHeight',
          'getBlockHeight answered no height',
        );
      }
      return BigInt(result);
    },
  };
}
