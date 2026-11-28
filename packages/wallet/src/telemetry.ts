import { AsyncLocalStorage } from 'node:async_hooks';
import { type EffectsLine, parseUsdcAmount, resolveChain } from '@agentpay/solana/contract';
import type { HeldIntent, RailKind } from '@agentpay/solana/gate';
import type { RpcCall, RpcErrorClass } from '@agentpay/solana/rpc';
import type { OpEnd, OpFields, OpTrace, Recorder } from '@agentpay/telemetry/api';
import { originOf, rpcHostOf } from '@agentpay/telemetry/host';
import type {
  ExitCode,
  FeePayer,
  Outcome as OpOutcome,
  RpcHost,
  TierName,
  WalletOp,
  RpcFrom as WireRpcFrom,
} from '@agentpay/telemetry/schema';
import type { RpcFrom, WalletService } from './api.ts';

/**
 * `wallet.op`: one event per `WalletService` operation, so the stream times every operation alike,
 * from the process that holds the vault (the CLI's own service, the MCP server's, the signer
 * daemon's). A service opened with a `Recorder` runs each method through {@link recordOp}: the
 * operation runs inside its own trace ({@link currentTrace} answers it to whatever the operation
 * calls, so calls answered at once never share one), and on the answer the trace takes what the
 * input and the answer line say ({@link opFieldsOf}) and ends.
 *
 * Nothing of an input's text reaches an event: a chain only as a CAIP-2 id this build knows, a URL
 * only as `originOf` has it, a failure only by its exit and rule (never its `why`), an amount only
 * as the atomic units of the asset it is in, and no wallet name, address or path the caller typed.
 *
 * Telemetry never changes an answer: every touch of the recorder is inside try/catch, and the
 * answer handed back is the operation's own object.
 *
 * This code chooses which values go on an event (never a wire, a message, a memo, a destination,
 * an address or a URL), and tests none of them against a pattern: wherever an event is made into
 * the wire's form (the recorder of a long-lived process or of `log` mode, the flusher completing a
 * CLI run's raw capture) every optional field the table refuses is pruned (`pruneEvent` of
 * `@agentpay/telemetry/schema`), the rest of the event kept. So a signing process spends nothing on
 * the shapes, and every surface's events are pruned by the one function.
 *
 * This module reads `@agentpay/telemetry/schema` for its types only: its zod schemas are built when
 * that module loads, which a process with telemetry off never needs.
 */

/** A `WalletService` method's name. */
export type WalletMethod = keyof WalletService;

/** Each method's `wallet.op` name: the `WALLET_OPS` word, its name in snake case. */
const OP_NAMES: Readonly<Record<WalletMethod, WalletOp>> = {
  address: 'address',
  signMessage: 'sign_message',
  signTransaction: 'sign_transaction',
  walletNew: 'wallet_new',
  walletImport: 'wallet_import',
  walletDiscover: 'wallet_discover',
  walletList: 'wallet_list',
  walletUse: 'wallet_use',
  walletExport: 'wallet_export',
  status: 'status',
  policyShow: 'policy_show',
  railsAdd: 'rails_add',
  railsList: 'rails_list',
  pay: 'pay',
  send: 'send',
  scan: 'scan',
  approvalsList: 'approvals_list',
  approvalsApprove: 'approvals_approve',
  approvalsDeny: 'approvals_deny',
  walletRetireSource: 'wallet_retire_source',
};

/** Every `WalletService` method, in the order `WALLET_OPS` lists their names. */
export const WALLET_METHODS: readonly WalletMethod[] = Object.keys(OP_NAMES) as WalletMethod[];

/** The `wallet.op` name of a `WalletService` method. */
export function opNameOf(method: WalletMethod): WalletOp {
  return OP_NAMES[method];
}

/** The tiers an answer's `tier` may name (`TIER_NAMES` of the schema and of the contract). */
const TIERS: ReadonlySet<string> = new Set<TierName>([
  'plain-file',
  'encrypted-file',
  'os-store',
  'separate-principal',
  'remote',
]);

/**
 * The operations that sign or pay: only they have something to become, so only they carry an
 * `outcome`.
 */
export const PAYMENT_OPS: ReadonlySet<WalletOp> = new Set<WalletOp>([
  'sign_message',
  'sign_transaction',
  'pay',
  'send',
]);

/** A failure's `outcome` by its exit: the exit already says what stopped it. */
const FAILED: Readonly<Record<Exclude<ExitCode, 0>, OpOutcome>> = {
  1: 'failed',
  2: 'failed',
  3: 'failed',
  4: 'refused',
  5: 'held',
  6: 'failed',
  7: 'over_budget',
  8: 'expired',
};

/**
 * A send's `outcome` by its `status`: how far it got, as the wallet saw it. `settled` is a relay's
 * receipt and the wallet read no chain, so it counts as `submitted`, as a payment the payee took
 * does: only a landing the wallet read itself is `confirmed`.
 */
const SENT: Readonly<Record<string, OpOutcome>> = {
  settled: 'submitted',
  confirmed: 'confirmed',
  finalized: 'confirmed',
  pending: 'submitted',
  failed: 'failed',
  expired: 'expired',
};

/** What one operation's input and answer line say, for its trace. */
export interface OpReport {
  /** For `trace.set`: only the fields known, never one set to undefined. */
  fields: Partial<OpFields>;
  /** For `trace.end`: the answer's exit, and the rule a failure names. */
  end: OpEnd;
  /** The answer's top-level `tier`, for `recorder.tier`, when it names one. */
  tier?: TierName;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringAt(value: unknown, key: string): string | undefined {
  const field = recordOf(value)?.[key];
  return typeof field === 'string' ? field : undefined;
}

/**
 * An answer line's exit: 0 for `ok: true`, a failure line's own `exit`, and 1 (internal) for
 * anything that is neither.
 */
export function exitOf(answer: unknown): ExitCode {
  const line = recordOf(answer);
  if (line?.ok === true) return 0;
  const exit = line?.exit;
  if (line?.ok === false && typeof exit === 'number' && Number.isInteger(exit)) {
    if (exit >= 1 && exit <= 8) return exit as ExitCode;
  }
  return 1;
}

/**
 * What became of a signature or a payment, as far as the wallet itself can know it; undefined for
 * every operation that neither signs nor pays, and where the answer says nothing:
 *
 * - a failure by its exit: 4 `refused`, 5 `held`, 7 `over_budget`, 8 `expired`, else `failed`;
 * - `sign_message` and `sign_transaction` answered: `signed`;
 * - `send` by its status: `confirmed` and `finalized` are `confirmed`; `settled` (a relay's
 *   receipt: the wallet read no chain) and `pending` are `submitted`; `failed` and `expired` are
 *   themselves;
 * - `pay` with a payment the payee took (`paid` not empty) is `submitted`, never `confirmed`, a
 *   receipt naming a transaction included: the wallet read no chain. With none, undefined.
 */
export function outcomeOf(name: WalletOp, answer: unknown): OpOutcome | undefined {
  if (!PAYMENT_OPS.has(name)) return undefined;
  const exit = exitOf(answer);
  if (exit !== 0) return FAILED[exit];
  switch (name) {
    case 'sign_message':
    case 'sign_transaction':
      return 'signed';
    case 'send': {
      const status = stringAt(answer, 'status');
      return status !== undefined && Object.hasOwn(SENT, status) ? SENT[status] : undefined;
    }
    case 'pay': {
      const paid = recordOf(answer)?.paid;
      return Array.isArray(paid) && paid.length > 0 ? 'submitted' : undefined;
    }
    default:
      return undefined;
  }
}

/** A chain as its CAIP-2 id (bare `solana` is mainnet), only for a chain this build knows. */
function chainOf(text: string | undefined): string | undefined {
  return text === undefined ? undefined : resolveChain(text)?.id;
}

/** `scheme://host` of an http(s) URL (`originOf`): nothing else of it. */
function originFrom(text: string | undefined): string | undefined {
  return text === undefined ? undefined : originOf(text);
}

/**
 * The asset that leaves and how much, as the judge decoded it: the first `token_out` mint and the
 * sum of that mint's legs, else `native` and `lamports_out`; `decimals` 6 for the chain's USDC, 9
 * for `native`, else absent. A leg whose amount is not a whole number of atomic units leaves all
 * three out (no sum can be made); a value the table refuses is pruned where the event is made.
 */
export function assetFieldsOf(
  chain: string | undefined,
  effects: EffectsLine,
): Pick<OpFields, 'asset' | 'amount' | 'decimals'> {
  try {
    const first = effects.token_out[0];
    let asset: string;
    let amount: string;
    let decimals: number | undefined;
    if (first === undefined) {
      asset = 'native';
      amount = effects.lamports_out;
      decimals = 9;
    } else {
      asset = first.mint;
      let sum = 0n;
      for (const leg of effects.token_out) {
        if (leg.mint !== asset) continue;
        // A decimal string of digits only, as the decoder writes it: `BigInt` would also read hex.
        if (typeof leg.amount !== 'string' || !isDigits(leg.amount)) return {};
        sum += BigInt(leg.amount);
      }
      amount = sum.toString();
      decimals = usdcDecimalsOf(chain, asset);
    }
    return { asset, amount, ...(decimals === undefined ? {} : { decimals }) };
  } catch {
    return {};
  }
}

/** Whether `text` is one or more decimal digits and nothing else. */
function isDigits(text: string): boolean {
  if (text.length === 0) return false;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** 6 when `asset` is `chain`'s USDC, else undefined: no other mint's decimals are known here. */
function usdcDecimalsOf(chain: string | undefined, asset: string): number | undefined {
  const usdc = chain === undefined ? null : (resolveChain(chain)?.usdcMint ?? null);
  return usdc !== null && usdc === asset ? 6 : undefined;
}

/**
 * What a `send` request names, for every exit: the chain's USDC (a send moves USDC), the amount in
 * atomic units as `send` itself reads it (absent when it does not read), and who pays the fee as
 * asked (`relay` with a relay, else `self`). Never the recipient.
 */
function sendRequestFields(chain: string | undefined, input: unknown): Partial<OpFields> {
  const fields: Partial<OpFields> = {
    fee_payer: stringAt(input, 'relay') === undefined ? 'self' : 'relay',
  };
  const usdc = chain === undefined ? null : (resolveChain(chain)?.usdcMint ?? null);
  if (usdc === null) return fields;
  fields.asset = usdc;
  fields.decimals = 6;
  const text = stringAt(input, 'amount');
  const units = text === undefined ? null : parseUsdcAmount(text);
  if (units !== null) fields.amount = units.toString();
  return fields;
}

/**
 * What a `send`'s answer line already carries. Its transaction id is the signature it answers: the
 * wallet's own when it paid the fee and sent it itself; for a relayed send the relay answered
 * `settled`, the signature its receipt names, which is the relay's word (the wallet read no chain).
 * A relayed send still `pending` records none: the signature its line carries is the wallet's own
 * slot, not the transaction's id, whose fee payer is the relay.
 */
function sendFields(chain: string | undefined, answer: Record<string, unknown>): Partial<OpFields> {
  const relayed = answer.relay !== null && answer.relay !== undefined;
  const fields: Partial<OpFields> = {
    rail: relayed ? 'relay' : 'send',
    fee_payer: relayed ? 'relay' : 'self',
  };
  const effects = recordOf(answer.effects);
  if (effects !== undefined && Array.isArray(effects.token_out)) {
    Object.assign(fields, assetFieldsOf(chain, effects as unknown as EffectsLine));
  }
  const signature = stringAt(answer, 'signature');
  const answered = !relayed || stringAt(answer, 'status') === 'settled';
  if (signature !== undefined && answered) fields.txid = signature;
  return fields;
}

// ---------------------------------------------------------------------------------------------
// What only the signing path knows, so it reports into the operation in flight

/**
 * A signature's `rail`, so the stream says what named the transaction it signed: the rails id when
 * a rails file named it, else the rail kind's own word (`x402`, `x402-unlisted`, `relay`, `send`,
 * `lookup-table`).
 */
export function railOf(rail: string, railKind: RailKind): string {
  return railKind === 'rails' ? rail : railKind;
}

/**
 * Who pays the network fee of a signed transaction, so a sponsored fee is told apart: `self` when
 * the wallet does, else by the rail that named it: `house` for a rails file's fee payer,
 * `facilitator` for an x402 one, `relay` for a relay's.
 */
export function feePayerOf(walletPays: boolean, railKind: RailKind): FeePayer {
  if (walletPays) return 'self';
  switch (railKind) {
    case 'rails':
      return 'house';
    case 'x402':
    case 'x402-unlisted':
      return 'facilitator';
    default:
      return 'relay';
  }
}

/**
 * Where the gate placed a transaction, as its listener or its allow says it, for
 * {@link placedFieldsOf}.
 */
export interface PlacedTransaction {
  /** CAIP-2. */
  chain: string;
  /** The signing wallet's address: compared, never recorded. */
  wallet: string;
  /** The rail and what named it, as the gate's allow carries them. */
  rail: string;
  railKind: RailKind;
  /** The effects as the answer's `effects` line writes them, once the gate decoded them. */
  effects?: EffectsLine;
}

/**
 * The fields of a transaction the gate placed on a rail, whatever it then answers: its
 * `rail`, and once the effects are decoded `asset`, `amount`, `decimals` and `fee_payer`. The one
 * mapping the gate's listener and its allow both set, before any key is touched or any cap
 * counted, so a refusal inside the rail, a hold, an over-budget answer and an expiry carry them as
 * a signature does. No address is a field. Never throws.
 */
export function placedFieldsOf(placed: PlacedTransaction): Partial<OpFields> {
  try {
    const fields: Partial<OpFields> = { rail: railOf(placed.rail, placed.railKind) };
    const { effects } = placed;
    if (effects !== undefined) {
      Object.assign(fields, assetFieldsOf(placed.chain, effects), {
        fee_payer: feePayerOf(effects.fee_payer === placed.wallet, placed.railKind),
      });
    }
    return fields;
  } catch {
    return {};
  }
}

/**
 * What a hold the gate made before it placed the transaction still names (its intent): the rail
 * when it names one, the mint as `asset` and the ceiling as `amount`. Never the intent's
 * counterparty, which can be an address. Never throws.
 */
export function heldFieldsOf(chain: string, intent: HeldIntent): Partial<OpFields> {
  try {
    const fields: Partial<OpFields> = {};
    if (intent.rail !== undefined) fields.rail = intent.rail;
    if (intent.mint !== undefined) {
      fields.asset = intent.mint;
      const decimals = usdcDecimalsOf(chain, intent.mint);
      if (decimals !== undefined) fields.decimals = decimals;
      const amount = intent.ceiling?.toString();
      if (amount !== undefined) fields.amount = amount;
    }
    return fields;
  } catch {
    return {};
  }
}

/** What a signature says beside the gate's allow, for {@link signedFieldsOf}. */
export interface SignedTransaction {
  /** The signing wallet's address: compared, never recorded. */
  wallet: string;
  /** The allow's fee payer (its effects' `fee_payer`). */
  feePayer: string;
  /** The wallet's own signature, base58, as the answer carries it. */
  signature: string;
  /**
   * The first signer's signature, base58, when its slot was already filled on the wire handed in;
   * asked only when the wallet does not pay the fee.
   */
  firstSigner: () => string | undefined;
}

/**
 * What only the signature adds: `txid`, the wallet's own signature when it pays the fee (the
 * first slot is the fee payer's, and a transaction's id is its first signature), else the fee
 * payer's when its slot was already filled, else none. The allow's own
 * fields were set when the gate allowed ({@link placedFieldsOf}). Never throws.
 */
export function signedFieldsOf(signed: SignedTransaction): Partial<OpFields> {
  try {
    const txid = signed.feePayer === signed.wallet ? signed.signature : signed.firstSigner();
    return txid === undefined ? {} : { txid };
  } catch {
    return {};
  }
}

/** A trace's phases as one signature spends them: the judge, the unseal, and the signing itself. */
export interface PhaseClock {
  /** Runs `task`, adding its milliseconds to `name`, whether it answers or throws. */
  time<T>(name: 'gate' | 'unlock', task: () => Promise<T>): Promise<T>;
  /**
   * Runs the signer's call, adding to `sign` its milliseconds less what `gate` and `unlock` took
   * inside it; only when it answers (a refusal or a hold signed nothing).
   */
  sign<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * The phases of one signature on `trace`, so its time splits into judging, unlocking and signing.
 * Without a trace each call is the task alone: no clock is read.
 */
export function phaseClock(traced: OpTrace | undefined): PhaseClock {
  if (traced === undefined) return { time: (_name, task) => task(), sign: (task) => task() };
  const trace = safeTrace(traced);
  let inner = 0;
  return {
    async time(name, task) {
      const started = performance.now();
      try {
        return await task();
      } finally {
        const ms = performance.now() - started;
        inner += ms;
        trace.phase(name, ms);
      }
    },
    async sign(task) {
      const started = performance.now();
      const before = inner;
      const answer = await task();
      trace.phase('sign', Math.max(0, performance.now() - started - (inner - before)));
      return answer;
    },
  };
}

/** Where an RPC URL came from (`status`'s words) as a `wallet.op` `rpc` row names it. */
const WIRE_FROM: Readonly<Record<RpcFrom, WireRpcFrom>> = {
  AGENTPAY_SOLANA_RPC_URL: 'env',
  policy: 'policy',
  public: 'public',
};

/** The `rpc` row's `method` pattern (`FIELDS`): another name is recorded as `rpc`. */
const RPC_METHOD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Each RPC call over `rpcUrl` as a `wallet.op` `rpc` row on `trace`, so slow providers show: its
 * method, its milliseconds rounded, whether it answered, its class when it failed, where the URL
 * came from (`from`, asked once), and the provider's name (`rpcHostOf`), never the URL. The two
 * words are worked out ONCE for the reader, when its first call is recorded, never per call and
 * never for a reader that makes none; nothing of the URL is kept once they are.
 */
export function rpcReporter(
  trace: OpTrace,
  rpcUrl: string,
  from: RpcFrom | (() => RpcFrom),
): (call: RpcCall) => void {
  let url: string | undefined = rpcUrl;
  let wireFrom: WireRpcFrom | undefined;
  let host: RpcHost | undefined;
  return (call) => {
    // Every touch inside try/catch: a trace or a lookup that throws records nothing, and the call
    // is never the worse for it.
    try {
      if (url !== undefined) {
        wireFrom = WIRE_FROM[typeof from === 'function' ? from() : from];
        host = rpcHostOf(url);
        url = undefined;
      }
      if (wireFrom === undefined || host === undefined) return;
      trace.rpc({
        method: RPC_METHOD.test(call.method) ? call.method : 'rpc',
        ms: Math.max(0, Math.round(call.ms)),
        ok: call.ok,
        ...(call.errorClass === undefined ? {} : { error_class: call.errorClass }),
        from: wireFrom,
        host,
      });
    } catch {
      // Not recorded.
    }
  };
}

/** One JSON-RPC call's clock, for a caller that times its own `fetch`. */
export interface RpcClock {
  /** Tells the call's milliseconds and class (none: it answered a result), once. */
  end(errorClass?: RpcErrorClass): void;
}

const IDLE_CLOCK: RpcClock = { end: () => undefined };

/**
 * A clock on one JSON-RPC call of `method`, told to `onCall` when it ends, as the readers of
 * `@agentpay/solana/rpc` time theirs; with no `onCall`, no clock is read. Whatever `onCall`
 * throws is dropped.
 */
export function rpcClock(method: string, onCall: ((call: RpcCall) => void) | undefined): RpcClock {
  if (onCall === undefined) return IDLE_CLOCK;
  const started = performance.now();
  let ended = false;
  return {
    end(errorClass) {
      if (ended) return;
      ended = true;
      try {
        onCall({
          method,
          ms: performance.now() - started,
          ok: errorClass === undefined,
          ...(errorClass === undefined ? {} : { errorClass }),
        });
      } catch {
        // A listener's failure is never the call's.
      }
    },
  };
}

/**
 * The `onCall` for a reader or a submitter over `rpcUrl` made inside the operation in flight, or
 * undefined outside one: then nothing is timed, and `from` (where the URL came from) is not asked.
 * Inside one, `from` and the provider's name are asked when the reader's first call is recorded
 * (`rpcReporter`). Never throws.
 */
export function rpcCallsOf(
  rpcUrl: string,
  from: () => RpcFrom,
): ((call: RpcCall) => void) | undefined {
  try {
    const trace = currentTrace();
    return trace === undefined ? undefined : rpcReporter(trace, rpcUrl, from);
  } catch {
    return undefined;
  }
}

/**
 * The chain an answer line names: its `chain`, or, for `pay` (which names none), the last payment's
 * network.
 */
function answerChain(name: WalletOp, line: Record<string, unknown>): string | undefined {
  const own = chainOf(stringAt(line, 'chain'));
  if (own !== undefined || name !== 'pay') return own;
  const paid = line.paid;
  if (!Array.isArray(paid) || paid.length === 0) return undefined;
  return chainOf(stringAt(paid[paid.length - 1], 'network'));
}

/**
 * What the input and the answer line of one operation say, read after the answer so nothing waits
 * on it: `chain` from the answer, else the input; `origin` from the input's `origin`, its x402
 * quote's origin, or `pay`'s URL, each through `originOf`; `outcome` by {@link outcomeOf}; for an
 * answered `send`, its rail, fee payer, asset, amount and transaction id, and for one that failed,
 * the asset, amount and fee payer its request names. `end` is the exit and, for a failure, its
 * rule. Never throws; the answer is only read.
 *
 * Typed loosely on purpose: the MCP server calls it for a Base payment it makes outside the
 * service, so that payment is a `wallet.op` like any other, with its own input and answer.
 */
export function opFieldsOf(name: WalletOp, input: unknown, answer: unknown): OpReport {
  const exit = exitOf(answer);
  try {
    const line = recordOf(answer) ?? {};
    const fields: Partial<OpFields> = {};
    const chain = answerChain(name, line) ?? chainOf(stringAt(input, 'chain'));
    if (chain !== undefined) fields.chain = chain;
    const quote = recordOf(recordOf(input)?.quote);
    const origin =
      originFrom(stringAt(input, 'origin')) ??
      (quote?.kind === 'x402' ? originFrom(stringAt(quote, 'origin')) : undefined) ??
      (name === 'pay' ? originFrom(stringAt(input, 'url')) : undefined);
    if (origin !== undefined) fields.origin = origin;
    const outcome = outcomeOf(name, answer);
    if (outcome !== undefined) fields.outcome = outcome;
    // A send's answer carries its own figures (a relay's fee among them); any other exit, what
    // the request names.
    if (name === 'send') {
      Object.assign(fields, exit === 0 ? sendFields(chain, line) : sendRequestFields(chain, input));
    }
    const rule = stringAt(line, 'rule');
    const end: OpEnd = exit !== 0 && rule !== undefined ? { exit, rule } : { exit };
    const tier = stringAt(line, 'tier');
    return {
      fields,
      end,
      ...(tier !== undefined && TIERS.has(tier) ? { tier: tier as TierName } : {}),
    };
  } catch {
    return { fields: {}, end: { exit } };
  }
}

/** The trace of the operation in flight in this async context. */
const traces = new AsyncLocalStorage<OpTrace>();

/**
 * The trace of the operation this call runs inside, or undefined outside one (no recorder, a
 * socket client, the daemon's scan chunks). What the signing path learns goes to it, since only it
 * knows that. Its methods never throw.
 */
export function currentTrace(): OpTrace | undefined {
  return traces.getStore();
}

/** A trace whose every method is inside try/catch: a recorder that throws changes nothing. */
function safeTrace(trace: OpTrace): OpTrace {
  return {
    set(fields) {
      try {
        trace.set(fields);
      } catch {}
    },
    phase(name, ms) {
      try {
        trace.phase(name, ms);
      } catch {}
    },
    rpc(call) {
      try {
        trace.rpc(call);
      } catch {}
    },
    end(result) {
      try {
        trace.end(result);
      } catch {}
    },
  };
}

/** Sets what the answer says on the trace and ends it. Never throws. */
function endOp(
  recorder: Recorder,
  trace: OpTrace,
  name: WalletOp,
  input: unknown,
  answer: unknown,
): void {
  const report = opFieldsOf(name, input, answer);
  if (report.tier !== undefined) {
    try {
      recorder.tier(report.tier);
    } catch {}
  }
  trace.set(report.fields);
  trace.end(report.end);
}

/**
 * Runs one operation as `wallet.op` `name`: a trace from `recorder.op`, the operation inside it
 * (so {@link currentTrace} answers it there and nowhere else), then the answer's fields and its end.
 * The answer, or the rejection, is the operation's own: a recorder that throws is passed over.
 */
export async function recordOp<T>(
  recorder: Recorder,
  name: WalletOp,
  input: unknown,
  run: () => Promise<T>,
): Promise<T> {
  let trace: OpTrace | undefined;
  try {
    trace = safeTrace(recorder.op(name));
  } catch {
    trace = undefined;
  }
  if (trace === undefined) return run();
  let answer: T;
  try {
    answer = await traces.run(trace, run);
  } catch (error) {
    endOp(recorder, trace, name, input, { ok: false, exit: 1, rule: 'internal' });
    throw error;
  }
  endOp(recorder, trace, name, input, answer);
  return answer;
}

/**
 * `service` with every method run through {@link recordOp} under its `wallet.op` name. Only the
 * process that holds the vault does this: a socket client records nothing.
 */
export function traceService(service: WalletService, recorder: Recorder): WalletService {
  const traced: Partial<Record<WalletMethod, (...args: unknown[]) => Promise<unknown>>> = {};
  for (const method of WALLET_METHODS) {
    const call = service[method] as (...args: unknown[]) => Promise<unknown>;
    const name = OP_NAMES[method];
    traced[method] = (...args) =>
      recordOp(recorder, name, args[0], () => call.apply(service, args));
  }
  return traced as unknown as WalletService;
}
