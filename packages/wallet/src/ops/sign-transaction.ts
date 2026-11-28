import { AgentpayError, ErrorCode } from '@agentpay/core';
import {
  ALLOW_ADD,
  type EffectsLine,
  type FailureAnswer,
  failure,
  parseUsdcAmount,
  type SignTransactionAnswer,
  WIRE_ENCODINGS,
  type WireEncoding,
} from '@agentpay/solana/contract';
import {
  type DecodedTransaction,
  DecodeError,
  decodeWire,
  fillSignature,
  resolveLookups,
} from '@agentpay/solana/decode';
import {
  type ChainReader,
  type Effects,
  type GateDecision,
  type GatePolicy,
  judgeTransaction,
  type LapseReader,
  type Narrowing,
  otherMintsOut,
  type PinnedRails,
  type Placed,
  type QuoteContext,
  type SimulationResult,
  type SolOut,
  solBeyondFees,
  solCapsWhy,
} from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import { railsOriginOf } from '@agentpay/solana/rails';
import { ChainReadError, type LandingReader } from '@agentpay/solana/rpc';
import {
  createSolanaSigner,
  SignerRefusal,
  type SolanaSigner,
  type SolanaSignerJudge,
  type SolanaSignerOptions,
} from '@agentpay/solana/signer';
import type { OpTrace } from '@agentpay/telemetry/api';
import { failureOf, type Outcome, type SignTransactionInput, WalletError } from '../api.ts';
import {
  type ApprovalIntent,
  type ApprovalRecord,
  type Approvals,
  recordHold,
  withApprovalId,
} from '../approvals.ts';
import {
  BLOCKHASH_VALID_BLOCKS,
  type LapseSweep,
  SOLANA_SPEND_PREFIX,
  SWEEP_DEADLINE_MS,
  solanaSpendId,
  sweepLapsed,
} from '../lapse.ts';
import {
  budgetField,
  type LoadedPolicy,
  mintCapsFor,
  type OperatorBudget,
  OWNER_CHANGES,
  selfFeeAllowance,
  toGatePolicy,
  UNLISTED_SEND,
  usdcLimitsWhy,
} from '../policy.ts';
import {
  heldRailsWhy,
  RAILS_REFETCH_RULES,
  type RailsRefetched,
  type RailsStore,
  refetchRails,
  refusedRailsWhy,
  withRailsWhy,
} from '../rails-store.ts';
import { heldFieldsOf, phaseClock, placedFieldsOf, signedFieldsOf } from '../telemetry.ts';
import { tierLine } from '../unlock.ts';
import type { Vault } from '../vault.ts';
import {
  type Lapsing,
  type MintCaps,
  type SpendLapse,
  type SpendWindow,
  UsdcLimitsError,
  type UsdcOver,
} from '../window.ts';
import { chainOf, walletFor } from './address.ts';
import {
  collects,
  innerLegTransfers,
  legTo,
  type OwnLeg,
  ownLegs,
  type RetiredSigning,
  retiredRefusal,
  retiredSignedNote,
  sendsWalletSol,
  successorsOf,
  tokenText,
  walletTokenAccounts,
  walletTokenChange,
} from './retired.ts';

/**
 * `sign-transaction --chain C [--wallet W] [--origin U] [--encoding E] [--max-out N]
 * [--expect @F | --expect-message-sha256 H] [--allow-add L]`: the one path every
 * Solana transaction signature takes, in this order.
 *
 * 1. Resolve the wallet: `--wallet` (a name or an address), else the Solana wallet in use; none
 *    is exit 3 `no_wallet`. One rotated out goes on to the gate as any wallet,
 *    since it still signs what it is owed, its successor counted among the policy's `send_to` (a
 *    leg of its own may go there), but signs only what the gate allows outright: each token
 *    transfer it authorises (`ownLegs`), at the top level or made by a program inside its own call
 *    (the simulation's inner instructions), must go to its successor or to a destination its owner
 *    listed (`payout_wallets`, `send_to`), and it may lose no more of a mint, net, than those legs
 *    send (the gate's net change per mint). The legs are judged one by one, never by the net, over
 *    the transaction as the gate resolved it: a claim forwarded in full to anyone else by a leg of
 *    its own, itself or through a program's call, nets zero and is refused. Any other token leaving
 *    it (a delegate's transfer, a `Burn`) meets the net alone, which what the same transaction
 *    pays it masks. A simulation that does not answer the inner instructions cannot be judged:
 *    exit 6 `simulation_failed`. Anything else, or a
 *    transaction the gate would hold, is exit 3 `wallet_retired` carrying its successor
 *    (`retiredRefusal`), and no hold is recorded for it. A signed one's note (`ctx.note`) says what
 *    came in and where each leg of its own went. One retired with no successor recorded signs
 *    nothing (exit 3 `no_wallet`). The one exit 5 a retired wallet still answers is
 *    `rails_needs_owner`, about the rails file and not the transaction (a first pin of a publisher
 *    the policy does not list, or a newer file that widens what is pinned): it is lifted by the
 *    owner accepting that file for every wallet, never by an approval of this transaction, and the
 *    retired wallet's own rules still judge the bytes after it.
 * 2. Load the policy. With `--origin O` naming a rails site and nothing pinned for O on the chain,
 *    pin O's rails on first use (`ensureRails`): a publisher agentpay ships or the policy lists is
 *    fetched and pinned with no human step; anything else is exit 6 `no_rails` naming the lift.
 *    Then the rails pinned for the chain, and the chain's reader. The rails the transaction
 *    concerns (`--origin`'s, or without one those whose fee payer or program it names) are fetched
 *    again when their pin was last fetched over 6 hours ago (2 s at most).
 * 3. `judgeTransaction` on the wire, through `createSolanaSigner`, so the bytes judged are the bytes
 *    signed. When the pinned rails cannot explain it (`RAILS_REFETCH_RULES`), the rails it concerns
 *    are fetched again and, if a newer file applied, the same bytes judged once more: that answer
 *    stands. A newer file held for the owner makes such an answer exit 5
 *    `rails_needs_owner` naming it (a hold keeps its rule and names it too); a fetch that fails
 *    changes nothing. A refusal is its exit (4, 5, 6 or 8); a reader's error is exit 6. Exit 8
 *    is also the answer when the named chain's node does not know the blockhash (the
 *    gate's last step reads it on that chain's reader), so bytes made for another cluster are
 *    never signed or counted under this one. With
 *    approvals, a hold whose intent the owner approved passes that one rule and is
 *    judged again (every other rule still applies); any other hold is recorded and answers its
 *    `approval_id`.
 * 4. Reserve the allowed USDC out and the self-paid lamports in the spend window under
 *    `sol_<message sha256>` (exit 7 when a cap would be passed), with what each cap names and
 *    nothing else: the lamports paid beyond fees against `sol_per_day_lamports`, and
 *    each other mint against its `mint_caps` entry. Identical message bytes count once: a repeat
 *    reserves nothing more.
 * 5. Only then unlock and open the vault (exit 3 `locked`), sign, fill this wallet's slot and
 *    answer the contract's line with `tier` and `hijack_bound`.
 *
 * A signed transaction counts for its whole 24 h unless it provably never landed. Where this wallet
 * pays the fee, the transaction id is its own signature, and once the blockhash
 * can no longer land, the chain does not find the signature and the owner's node's complete
 * finalized history of the signer does not hold it, what it counted is released (`landing`, with
 * `lapse`'s reads). A call releases only spends recorded for the chain it names.
 * Where another key pays it (house-paid rails, x402 payments, relayed
 * sends), the spend is counted with its blockhash and the finalized slot read before it was signed
 * (`lapse`), and only when it would otherwise be over a cap are the lapsed sponsored spends swept
 * (`sweepLapsed`) and the reservation tried once more. A throw after the reservation releases it:
 * nothing left the process.
 */

/** A kit transaction, as `SolanaSigner.signTransactions` takes it. */
type SignableTransaction = Parameters<SolanaSigner['signTransactions']>[0][number];
type WalletAddress = SolanaSignerOptions['address'];
type AllowedTransaction = Extract<GateDecision, { kind: 'allow' }>;
type HeldTransaction = Extract<GateDecision, { kind: 'hold' }>;

/**
 * The caps a spend window is opened with, in the window's own option names. Null is no limit: the
 * setting is absent, never a number standing in for it.
 */
export interface SpendCaps {
  /** USDC units one transaction may send out (`caps.per_tx_usdc`, narrowed), or null for none. */
  perCall: bigint | null;
  /** USDC units over any rolling 24 h (`caps.per_day_usdc`, narrowed), or null for none. */
  perDay: bigint | null;
  /**
   * Lamports a day the wallet may pay itself in fees (`solana.self_fee_lamports_per_day`), or null
   * for no daily limit.
   */
  selfFeeLamportsPerDay: bigint | null;
  /**
   * USDC units a day x402 origins the policy does not list may take (the gate policy's
   * `x402.unlisted_per_day_usdc`). Absent, the window allows them none.
   */
  unlistedPerDay?: bigint;
  /**
   * Lamports a day the wallet may pay beyond network fees (`solana.sol_per_day_lamports`).
   * Absent, the window allows none.
   */
  solPerDayLamports?: bigint;
  /** How a payment over the USDC limits is told (`usdcLimitsWhy`); absent, the numbers alone. */
  limits?: (over: UsdcOver) => string;
  /** Caps on mints other than the chain's USDC, by mint (`solana.mint_caps.<chain>`). */
  mintCaps?: Readonly<Record<string, MintCaps>>;
}

/** What this operation does with the spend window. */
export type TransactionWindow = Pick<
  SpendWindow,
  | 'perCall'
  | 'left'
  | 'unlistedLeft'
  | 'solLeft'
  | 'mintLeft'
  | 'reserveTransaction'
  | 'selfPaid'
  | 'lapsed'
  | 'finalizedHeightSeen'
  | 'release'
>;

export interface SignTransactionContext {
  vault: Pick<Vault, 'get' | 'active' | 'open' | 'successorOf'>;
  /**
   * The verified rails pinned for a chain, the first-use pin of an origin's, and the refetch of a
   * pinned one's (a `RailsStore`; without `refreshRails`, nothing pinned is fetched again).
   */
  rails: {
    pinnedRails(chain: string): readonly PinnedRails[];
    ensureRails: RailsStore['ensureRails'];
    refreshRails?: RailsStore['refreshRails'];
  };
  /** The policy in force, read once per call (`loadPolicy(home, env)`). */
  policy: () => LoadedPolicy;
  /**
   * The gate's reader for a chain (CAIP-2): `createChainReader` over `rpcUrlFor(chain, policy.file,
   * env)`. A `ChainReadError` it throws is exit 6.
   */
  reader: (chain: string, policy: LoadedPolicy) => ChainReader;
  /** The one spend window (`<AGENTPAY_HOME>/wallets/mcp-spend.json`), opened with these caps. */
  window: (caps: SpendCaps) => TransactionWindow;
  /**
   * The release reads for a chain. Absent, nothing is released and nothing is marked: every
   * signed transaction counts its whole 24 h. A landing read that fails is skipped the same way.
   */
  landing?: (chain: string, policy: LoadedPolicy) => LandingReader;
  /**
   * The sweep of lapsed sponsored spends, over an RPC the wallet's owner chose. Absent, no spend
   * is counted with its lapse (so with no chain) and nothing is freed early, sponsored or
   * self-paid (a missing signature status alone proves nothing): it counts its whole 24 h. A slot
   * read that fails leaves this spend without its lapse the same way.
   */
  lapse?: (policy: LoadedPolicy) => LapseSweep;
  /**
   * The owner's approvals (`<AGENTPAY_HOME>/approvals/`). Absent, a hold is answered as the gate
   * gave it, with no `approval_id`, and nothing passes by approval.
   */
  approvals?: Pick<Approvals, 'hold' | 'usable' | 'spend' | 'pins'>;
  /**
   * Where the note beside a retired wallet's signed transaction goes (the service's stderr). The
   * strict line is unchanged; absent, no note is written.
   */
  note?: (line: string) => void;
  /**
   * The operator's budget, when it opened this call's recipient (a send to an address the policy
   * does not list): the transaction must fit it as well as the caps, checked and
   * counted in the window's one locked step, so two sends at once cannot both pass it.
   */
  operatorBudget?: OperatorBudget;
  /**
   * The `wallet.op` in flight: the service's `currentTrace()`, so the signature inside a `pay` or a
   * `send` reports into that operation's event. It takes the time the gate, the unseal and the
   * signing took; the rail as soon as the gate places the transaction on one, and the asset and
   * amount and the fee payer once the gate decoded them, whatever it then answers (a hold the gate
   * made before placing it, what its intent names); and the transaction id once signed, when one is
   * known. Nothing of a refused transaction's bytes, memo, destination or signer. Absent, nothing
   * is timed or told.
   */
  trace?: OpTrace;
}

/** The quotes the gate judged a transaction under, so a payer can tell its quote got there. */
const judgedQuotes = new WeakSet<QuoteContext>();

/**
 * True once the gate has judged a transaction under this very `quote`: `pay`'s
 * signer refuses a signature whose quote never reached the pre-sign checks.
 */
export function quoteReachedGate(quote: QuoteContext): boolean {
  return judgedQuotes.has(quote);
}

/**
 * Judge, reserve, then unlock and sign. Exits: 2 for a chain that is not Solana's or a flag that
 * does not parse; 3 for no wallet, a locked one, or a retired one asked to move a token out or be
 * held (`wallet_retired`); 4, 5, 6 and 8 as the gate answers (a reader's error is 6); 7 over a
 * cap; 1 for anything unexpected, with no detail.
 * Nothing is unlocked unless the transaction is allowed and counted.
 */
export async function signTransaction(
  ctx: SignTransactionContext,
  input: SignTransactionInput,
): Promise<Outcome<SignTransactionAnswer>> {
  // Holders, not `let`s: the signer's callbacks set them, out of the flow analysis's sight.
  const held: { reservation?: { window: TransactionWindow; id: string }; approvalId?: string } = {};
  const judged: {
    allowed?: AllowedTransaction;
    approved?: readonly Approved[];
    quote?: QuoteContext;
    retired?: RetiredSigning;
  } = {};
  try {
    const chain = chainOf(input.chain);
    if (chain.family !== 'solana') {
      return failure(
        'chain_unsupported',
        `sign-transaction signs Solana transactions only, not on ${chain.id}: pass --chain solana ` +
          'or a solana:<genesis> CAIP-2 id',
      );
    }
    const encoding = encodingOf(input.encoding);
    const narrowing = narrowingOf(input);
    const envelope = walletFor(ctx.vault, chain, input.wallet);
    // A wallet rotated out still signs what the gate allows outright when every
    // token transfer of its own goes to its successor or a destination its owner listed (a claim,
    // a deposit coming back); one with no successor signs nothing.
    const retired = envelope.retired !== undefined;
    if (retired && !collects(ctx.vault, envelope)) {
      return retiredRefusal(ctx.vault, envelope, { kind: 'tokens_out' });
    }
    const wallet = envelope.address as WalletAddress;
    const loaded = ctx.policy();
    const successors = retired ? successorsOf(ctx.vault, envelope) : [];
    const policy = withSuccessors(toGatePolicy(loaded), successors);
    if (narrowing?.origin !== undefined && needsRails(narrowing.origin, loaded, input.quote)) {
      const ensured = await ctx.rails.ensureRails(narrowing.origin, chain.id);
      // An origin the policy also pins for x402 may publish no rails file; with
      // none pinned, the gate judges its transactions by that pin as before.
      if (!ensured.ok && !x402Pinned(narrowing.origin, chain.id, loaded)) {
        return failure(ensured.rule, ensured.why);
      }
    }
    let rails = ctx.rails.pinnedRails(chain.id);
    // A retired wallet's own legs are read over what the gate's reader answered it: the lookup
    // tables it resolved the transaction by, and its simulation (which its note says came in).
    const gateReads: GateReads = {};
    const reader = retired
      ? recordingReads(ctx.reader(chain.id, loaded), gateReads)
      : ctx.reader(chain.id, loaded);
    const operator = ctx.operatorBudget;
    const window = ctx.window({
      perCall: lower(loaded.caps.perTxUsdc, operator?.perTxUsdc),
      perDay: lower(loaded.caps.perDayUsdc, operator?.perDayUsdc),
      selfFeeLamportsPerDay: selfFeeAllowance(loaded.file),
      unlistedPerDay: policy.x402.unlisted_per_day_usdc,
      solPerDayLamports: BigInt(loaded.file.solana.sol_per_day_lamports),
      mintCaps: mintCapsFor(loaded.file, chain.id),
    });

    let decoded: DecodedTransaction;
    try {
      decoded = decodeWire(input.transaction, encoding);
    } catch (error) {
      if (error instanceof DecodeError) return failure(error.rule, error.message);
      throw error;
    }

    // The rails this transaction concerns, fetched again when their pin is stale.
    const concerned =
      narrowing?.origin === undefined
        ? originsNamedBy(decoded, rails)
        : needsRails(narrowing.origin, loaded, input.quote)
          ? [narrowing.origin]
          : [];
    if ((await refetchRails(ctx.rails, concerned, chain.id, true)).updated) {
      rails = ctx.rails.pinnedRails(chain.id);
    }

    // Release what can no longer land, and read the height a self-paid one is marked with,
    // before the gate. That is the height at `processed`, the newest the node knows, so a
    // blockhash the transaction carries lapses within 150 blocks of it. Only spends recorded for
    // this chain, each proved never landed by the owner's lapse reads.
    const lapse = ctx.lapse?.(loaded);
    const landing = ctx.landing?.(chain.id, loaded);
    const height =
      landing === undefined ? null : await releaseLapsed(window, landing, lapse, chain.id);
    // The finalized slot and the processed height, read before anything is
    // signed, alongside the gate.
    const signedAfter = lapse === undefined ? null : signingPoint(lapse, chain.id);

    const approvals = ctx.approvals;
    const phases = phaseClock(ctx.trace);
    const { trace } = ctx;
    /** Where the gate placed the transaction, on the trace at once: the attempt's own fields. */
    const tellPlaced = (placed: Placed): void => {
      if (trace === undefined) return;
      traceSet(
        trace,
        placedFieldsOf({
          chain: chain.id,
          wallet,
          rail: placed.rail,
          railKind: placed.railKind,
          ...(placed.effects === undefined ? {} : { effects: effectsLineOf(placed.effects) }),
        }),
      );
    };
    const gate: SolanaSignerJudge = {
      async transaction(request) {
        // A hold the owner approved passes that one rule: the gate judges again with only it
        // lifted, until it allows or answers something no approval covers.
        let call: CallPins = {
          policy:
            approvals === undefined
              ? policy
              : keyChangeHeld(policy, request.quote, decoded.feePayer, chain.id, approvals),
          rails,
        };
        const approved: Approved[] = [];
        let refetched: RailsRefetched | undefined;
        for (;;) {
          gateReads.simulation = undefined;
          gateReads.tables = undefined;
          // A holder: the gate's listener sets it, out of the flow analysis's sight.
          const placement = { told: false };
          const decision = await judgeTransaction({
            wire: request.wire,
            encoding: request.encoding,
            wallet,
            chain: chain.id,
            rails: call.rails,
            policy: call.policy,
            reader,
            ...(request.quote === undefined ? {} : { quote: request.quote }),
            ...(narrowing === undefined ? {} : { narrowing }),
            ...(trace === undefined
              ? {}
              : {
                  onPlaced: (placed: Placed) => {
                    placement.told = true;
                    tellPlaced(placed);
                  },
                }),
          });
          if (request.quote !== undefined) judgedQuotes.add(request.quote);
          // The held or refused rails sentence: added to the answer's words last (`withRailsWhy`).
          let railsWhy: string | undefined;
          if (refetches(decision) && approved.length === 0) {
            // The pinned rails cannot explain it, so the rails it concerns are
            // fetched again; a newer file that applied judges the same bytes once more.
            if (refetched === undefined) {
              refetched = await refetchRails(ctx.rails, concerned, chain.id, false);
              if (refetched.updated) {
                rails = ctx.rails.pinnedRails(chain.id);
                call = { ...call, rails };
                continue;
              }
            }
            if (refetched.held.length > 0) {
              railsWhy = heldRailsWhy(decision.rule, refetched.held);
              if (decision.kind !== 'hold') {
                throw new SignerRefusal(failure('rails_needs_owner', railsWhy));
              }
            } else if (refetched.refused.length > 0) {
              // No newer file applied or waits: the answer says why the publisher's was refused.
              railsWhy = refusedRailsWhy(refetched.refused);
            }
          }
          if (trace !== undefined && decision.kind === 'hold' && !placement.told) {
            // A hold made before any rail was named: what its intent names, in the schema's shape.
            traceSet(trace, heldFieldsOf(chain.id, decision.intent));
          }
          if (retired && (decision.kind === 'allow' || decision.kind === 'hold')) {
            // A retired wallet's own legs, leg by leg, before anything else (those a
            // program makes inside its call too), over the transaction as the gate resolved it;
            // then a hold is refused, and an allow is signed only if it loses no more of a mint,
            // net, than its own legs send.
            const own = await retiredLegs(decoded, wallet, successors, loaded, reader, gateReads);
            if (!own.ok) throw new SignerRefusal(failure('simulation_failed', own.why));
            const stray = own.legs.find((leg) => leg.allowedBy === null);
            if (stray !== undefined) {
              throw new SignerRefusal(
                retiredRefusal(ctx.vault, envelope, {
                  kind: 'own_leg',
                  sends: tokenText(stray.mint, stray.amount, chain.usdcMint),
                  to: stray.owner ?? stray.to,
                  repays: sendsWalletSol(own.decoded, wallet),
                }),
              );
            }
            if (decision.kind === 'allow') {
              if (outBeyondLegs(decision, own.legs)) {
                throw new SignerRefusal(
                  retiredRefusal(ctx.vault, envelope, { kind: 'tokens_out' }),
                );
              }
              judged.retired = signingOf(own, gateReads.simulation, wallet, chain.usdcMint, (leg) =>
                legTo(ctx.vault, envelope, leg),
              );
            }
          }
          if (decision.kind === 'allow') {
            judged.allowed = decision;
            judged.approved = approved;
            judged.quote = request.quote;
            // The allow's own fields, before the spend window counts it: an answer over a cap
            // carries them too.
            tellPlaced(decision);
            return decision;
          }
          if (decision.kind === 'expired') {
            // The gate's last step read the blockhash on the named chain's node.
            return { ...decision, why: unknownBlockhashWhy(chain.id) };
          }
          if (decision.kind === 'refuse' && decision.solOut !== undefined) {
            return { ...decision, why: solOutWhy(decision.solOut, window, loaded) };
          }
          if (decision.kind !== 'hold') {
            return { ...decision, why: withRailsWhy(decision.why, railsWhy) };
          }
          if (retired) {
            // Nothing lifts a hold for a retired wallet: it is refused, and no intent is recorded
            // (its own legs were judged above, so this hold is about something else).
            throw new SignerRefusal(
              retiredRefusal(ctx.vault, envelope, { kind: 'held', rule: decision.rule }),
            );
          }
          const lifted = withLift(decision, loaded, request.quote);
          /** The hold as answered: its approval id said, if any, and the rails sentence last. */
          const answered = (id: string | undefined): HeldTransaction => ({
            ...lifted,
            why: heldTransactionWhy(decision, loaded, request.quote, id, railsWhy),
          });
          if (approvals === undefined) return answered(undefined);
          const intent = intentOf(decision, request.quote, decoded.feePayer, wallet, chain.id);
          const approval = approvals.usable(intent);
          const widened =
            approval === undefined || approved.some((a) => a.record.id === approval.id)
              ? null
              : await widen(call, decision, intent, decoded, reader);
          if (approval === undefined || widened === null) {
            const id =
              approval?.id ?? recordHold(approvals, intent, withRailsWhy(lifted.why, railsWhy));
            if (id === undefined) return answered(undefined);
            held.approvalId = id;
            return answered(id);
          }
          approved.push({ record: approval, intent, why: lifted.why, rails: railsWhy });
          call = widened;
        }
      },
      async message() {
        return {
          kind: 'unexplained',
          rule: 'text_unrecognised',
          why: 'sign-transaction signs no text: use sign-message',
        };
      },
    };
    // The judge is the `gate` phase, the reserve and the vault's open the `unlock`: the time to
    // decide apart from the time to reach the key.
    const judge: SolanaSignerJudge = {
      transaction: (request) => phases.time('gate', () => gate.transaction(request)),
      message: (request) => gate.message(request),
    };
    const signer = createSolanaSigner({
      address: wallet,
      judge,
      // Called once, only after the gate allowed the transaction: count it, then unlock.
      unseal: () =>
        phases.time('unlock', async () => {
          const allowed = judged.allowed;
          if (allowed === undefined) throw new Error('unseal before an allow');
          // A transaction bound to a quote is signed only as judged under it: a quote the judge
          // never saw must not reach a signature.
          if (input.quote !== undefined && judged.quote !== input.quote) {
            throw new SignerRefusal(
              failure(
                'internal',
                'the quote this transaction was bound to did not reach the pre-sign checks, so ' +
                  'nothing was signed',
              ),
            );
          }
          const id = `${SOLANA_SPEND_PREFIX}${allowed.messageSha256}`;
          const point = signedAfter === null ? null : await signedAfter;
          const counted = await reserve(window, id, allowed, loaded, operator, chain.id, {
            lapse: lapseOf(decoded, point, chain.id, wallet),
            sweep: lapse,
          });
          if (counted) held.reservation = { window, id };
          return (await ctx.vault.open(envelope.name)).key;
        }),
    });
    const bound = input.quote === undefined ? signer : signer.bound(input.quote);
    const [slots] = await phases.sign(() => bound.signTransactions([transactionOf(decoded)]));
    const signature = slots?.[wallet];
    const allowed = judged.allowed;
    if (signature === undefined || allowed === undefined) {
      throw new Error('the signer answered no signature for this wallet');
    }
    // The signature is made: each approval it passed by spends a use. One another sign spent
    // meanwhile is held again, and this signature is never answered.
    for (const used of judged.approved ?? []) {
      if (ctx.approvals?.spend(used.record.id) === true) continue;
      const id =
        ctx.approvals === undefined
          ? undefined
          : recordHold(ctx.approvals, used.intent, withRailsWhy(used.why, used.rails));
      if (id !== undefined) held.approvalId = id;
      const why = id === undefined ? used.why : withApprovalId(used.why, id);
      throw new SignerRefusal(failure(used.intent.rule, withRailsWhy(why, used.rails), id));
    }
    const signatureText = base58Encode(signature);
    const wire = fillSignature(decoded, wallet, signature, encoding);
    if (height !== null && allowed.effects.fee_payer === wallet) {
      window.selfPaid(`${SOLANA_SPEND_PREFIX}${allowed.messageSha256}`, {
        signature: signatureText,
        lastValidBlockHeight: height + BLOCKHASH_VALID_BLOCKS,
      });
    }
    // The strict line is unchanged; the note says what the retired wallet signed.
    if (retired && judged.retired !== undefined) {
      ctx.note?.(retiredSignedNote(ctx.vault, envelope, judged.retired));
    }
    const effects = effectsLineOf(allowed.effects);
    if (trace !== undefined) {
      // The transaction id when it is known; the allow's fields were set when the gate allowed.
      const firstSlot = decoded.signers[0];
      traceSet(
        trace,
        signedFieldsOf({
          wallet,
          feePayer: allowed.effects.fee_payer,
          signature: signatureText,
          firstSigner: () =>
            firstSlot === undefined || firstSlot.signature === null
              ? undefined
              : base58Encode(firstSlot.signature),
        }),
      );
    }
    return {
      ok: true,
      wire,
      signature: signatureText,
      signer: wallet,
      message_sha256: allowed.messageSha256,
      rail: allowed.rail,
      effects,
      ...tierLine(envelope.unlock),
    };
  } catch (error) {
    const reservation = held.reservation;
    if (reservation !== undefined) {
      try {
        reservation.window.release(reservation.id);
      } catch {
        // A ledger that cannot be written keeps the reservation: it counts its 24 h.
      }
    }
    const answer = refusalOf(error);
    return held.approvalId !== undefined && answer.exit === 5 && answer.approval_id === undefined
      ? { ...answer, approval_id: held.approvalId }
      : answer;
  }
}

function refusalOf(error: unknown): FailureAnswer {
  if (error instanceof SignerRefusal) return error.failure;
  if (error instanceof ChainReadError) return failure('chain_read_failed', error.message);
  return failureOf(error);
}

/** Sets `fields` on a trace a caller handed in, which may throw: telemetry never fails a sign. */
function traceSet(trace: OpTrace, fields: Parameters<OpTrace['set']>[0]): void {
  try {
    trace.set(fields);
  } catch {
    // A trace's failure is never the signature's.
  }
}

// ---------------------------------------------------------------------------------------------
// Flags: a refusal names the flag and what it takes, never the value given.

function encodingOf(encoding: string | undefined): WireEncoding {
  const value = encoding ?? 'base64';
  if (!(WIRE_ENCODINGS as readonly string[]).includes(value)) {
    throw new WalletError('USAGE', `--encoding takes one of ${WIRE_ENCODINGS.join(', ')}`);
  }
  return value as WireEncoding;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What the caller asserted, for the gate's narrowing step; anything malformed is exit 2. */
function narrowingOf(input: SignTransactionInput): Narrowing | undefined {
  const n: Narrowing = {};
  if (input.maxOut !== undefined) {
    const units = parseUsdcAmount(input.maxOut);
    if (units === null) {
      throw new WalletError(
        'USAGE',
        '--max-out takes a USDC amount like 1.5 (at most 6 decimals), and the value given is not one',
      );
    }
    n.maxOut = units;
  }
  if (input.expect !== undefined && input.expectMessageSha256 !== undefined) {
    throw new WalletError(
      'USAGE',
      '--expect and --expect-message-sha256 may not be given together',
    );
  }
  if (input.expect !== undefined) n.expect = input.expect;
  if (input.expectMessageSha256 !== undefined) {
    if (!SHA256_HEX.test(input.expectMessageSha256)) {
      throw new WalletError(
        'USAGE',
        '--expect-message-sha256 is not a lowercase hex SHA-256 (64 characters)',
      );
    }
    n.expectMessageSha256 = input.expectMessageSha256;
  }
  if (input.origin !== undefined) n.origin = input.origin;
  for (const add of input.allowAdd ?? []) {
    if (!(ALLOW_ADD as readonly string[]).includes(add)) {
      throw new WalletError(
        'USAGE',
        `--allow-add takes a comma-separated list of ${ALLOW_ADD.join(', ')}`,
      );
    }
  }
  return Object.keys(n).length === 0 ? undefined : n;
}

/** Whether two origins are the same site, as the rails store names them. */
function sameOrigin(a: string, b: string | undefined): boolean {
  return b !== undefined && (railsOriginOf(b) ?? b) === (railsOriginOf(a) ?? a);
}

/** Whether the policy pins `origin` as an x402 origin on `chain`. */
function x402Pinned(origin: string, chain: string, loaded: LoadedPolicy): boolean {
  return loaded.file.x402.origins.some(
    (pin) => sameOrigin(origin, pin.origin) && pin.network === chain,
  );
}

/**
 * Whether `--origin` names a rails site, so a first use pins its rails: every
 * origin does except a relay the policy pins, or the x402 quote's or the send relay's own, which
 * the gate judges by the policy, never by rails. An origin the policy pins for x402 is a rails site
 * too when nothing binds the transaction to its quote (Make.fun's house-paid fee
 * beside its door).
 */
function needsRails(
  origin: string,
  loaded: LoadedPolicy,
  quote: QuoteContext | undefined,
): boolean {
  const same = (other: string | undefined) => sameOrigin(origin, other);
  const { relays } = loaded.file;
  if (relays.some((pin) => same(pin.origin))) return false;
  if (quote?.kind === 'x402' && same(quote.origin)) return false;
  if (quote?.kind === 'send' && same(quote.relay)) return false;
  return true;
}

/**
 * The origins of the pinned rails a transaction without `--origin` concerns: those
 * listing its fee payer or a program it calls, which the store's no-sharing rule keeps to one per
 * key or program.
 */
function originsNamedBy(decoded: DecodedTransaction, rails: readonly PinnedRails[]): string[] {
  const programs = new Set<string>(decoded.instructions.map((ix) => ix.programAddress));
  return rails.flatMap((r) => {
    const named =
      r.payload.fee_payers.includes(decoded.feePayer) ||
      Object.values(r.payload.programs).some((p) => programs.has(p.id));
    const origin = r.payload.origins[0];
    return named && origin !== undefined ? [origin] : [];
  });
}

/** True for an answer the pinned rails gave for want of a newer file. */
function refetches(decision: GateDecision): decision is Exclude<GateDecision, { kind: 'allow' }> {
  return decision.kind !== 'allow' && RAILS_REFETCH_RULES.has(decision.rule);
}

// ---------------------------------------------------------------------------------------------
// The gate's answer

/**
 * The answer for a blockhash the chain does not know (exit 8): a transaction is signed for the
 * chain named only when that chain's node knows its blockhash. The gate's last step asks the
 * named chain's own reader (`isBlockhashValid`), so bytes made for another cluster are refused
 * there, before anything is unlocked or counted. It names the chain and no blockhash, command or URL.
 */
function unknownBlockhashWhy(chain: string): string {
  return (
    `${chain} does not know this transaction's blockhash: it expired, or the transaction was ` +
    'made for another chain. Nothing was signed or counted; ask for a fresh transaction made ' +
    `for ${chain}`
  );
}

/**
 * A hold's `why` with the policy file it names a field of, and whose that file is.
 * For an unlisted x402 origin or a send to an unlisted address with no operator budget, it also
 * names the policy's `budget`, which would open them. It names no variable, prints no
 * line to run and no JSON to paste.
 */
function withLift(
  decision: HeldTransaction,
  loaded: LoadedPolicy,
  quote: QuoteContext | undefined,
): HeldTransaction {
  switch (decision.rule) {
    case 'x402_origin_unlisted':
      return {
        ...decision,
        why: `${decision.why} (in ${loaded.path})${budgetOpens(loaded)}; ${OWNER_CHANGES}`,
      };
    case 'destination_needs_owner': {
      // A send to an address the policy does not list is also opened by an operator's budget.
      const budget = quote?.kind === 'send' ? budgetOpens(loaded) : '';
      return { ...decision, why: `${decision.why} (in ${loaded.path})${budget}; ${OWNER_CHANGES}` };
    }
    default:
      return decision;
  }
}

/**
 * A hold's `why` as the signing answer gives it: the gate's words, the owner's lift
 * ({@link withLift}: the policy file, the budget that would open it, whose file it is), the approval
 * sentence once the hold is recorded, and only then the held or refused rails sentence
 * ({@link withRailsWhy}), whose lines a publisher's file sets the number of: a cut keeps the start.
 */
export function heldTransactionWhy(
  decision: HeldTransaction,
  loaded: LoadedPolicy,
  quote: QuoteContext | undefined,
  approvalId: string | undefined,
  rails: string | undefined,
): string {
  const lifted = withLift(decision, loaded, quote).why;
  const approved = approvalId === undefined ? lifted : withApprovalId(lifted, approvalId);
  return withRailsWhy(approved, rails);
}

/** With no operator budget: that the policy's `budget` would open it, inside that budget. */
function budgetOpens(loaded: LoadedPolicy): string {
  return loaded.operator === null
    ? `; ${budgetField(loaded.path)} would open it too, inside that budget`
    : '';
}

// ---------------------------------------------------------------------------------------------
// A retired wallet

/**
 * The gate's policy with a retired wallet's successors among `send_to`, so a leg of its own to its
 * successor is pinned as the owner's own; unchanged for a wallet in use (no successors).
 */
function withSuccessors(policy: GatePolicy, successors: readonly string[]): GatePolicy {
  const added = successors.filter((s) => !policy.send_to.includes(s));
  return added.length === 0 ? policy : { ...policy, send_to: [...policy.send_to, ...added] };
}

/** A lookup-tables answer, as `ChainReader.lookupTables` gives it. */
type TablesAnswer = Awaited<ReturnType<ChainReader['lookupTables']>>;

/**
 * What the reader answered the gate in one judging, kept for a retired wallet's own legs, so they
 * are read over the transaction the gate judged and never over a second read of the chain.
 */
interface GateReads {
  /** The last simulation the reader answered. */
  simulation?: SimulationResult;
  /**
   * The first lookup-tables answer: the gate's resolution of the transaction's lookups, its first
   * read of the chain (its step 2). Later lookup-tables reads (the wallet's own tables' rent) are
   * not kept.
   */
  tables?: TablesAnswer;
}

/**
 * The reader with what it answered the gate kept in `seen` (`GateReads`); every read is answered
 * as it was. The simulation asks for its inner instructions for every wallet alike (the reader's
 * request is the same bytes in use or retired); only a retired wallet's own legs read them.
 */
function recordingReads(reader: ChainReader, seen: GateReads): ChainReader {
  return new Proxy(reader, {
    get(target, property) {
      if (property === 'simulate') {
        return async (...args: Parameters<ChainReader['simulate']>) => {
          const answer = await target.simulate(...args);
          seen.simulation = answer;
          return answer;
        };
      }
      if (property === 'lookupTables') {
        return async (...args: Parameters<ChainReader['lookupTables']>) => {
          const answer = await target.lookupTables(...args);
          if (seen.tables === undefined) seen.tables = answer;
          return answer;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A retired wallet's own legs over the transaction with its lookups resolved. */
interface RetiredLegs {
  ok: true;
  decoded: DecodedTransaction;
  legs: readonly OwnLeg[];
}

/**
 * Each token transfer the retired wallet authorises, with where it goes (`ownLegs`): its
 * successors, and the owner's own `payout_wallets` and `send_to` from the policy file (never an
 * approval or the operator's budget, which a retired wallet is not judged under). Where the gate
 * simulated the transaction, those a program made inside its call (`innerLegTransfers`) are among
 * them; a simulation whose answer does not carry the inner instructions is not `ok`, with why.
 *
 * A transaction with lookup tables is read as the gate judged it: resolved by the lookup-tables
 * answer the gate's own read got (`reads.tables`), never by a second read, which could answer
 * otherwise and leave its top-level legs unread.
 */
async function retiredLegs(
  decoded: DecodedTransaction,
  wallet: string,
  successors: readonly string[],
  loaded: LoadedPolicy,
  reader: ChainReader,
  reads: GateReads,
): Promise<RetiredLegs | { ok: false; why: string }> {
  const resolved = decoded.unresolved ? await asTheGateResolved(decoded, reader, reads) : decoded;
  const simulation = reads.simulation;
  const inner = simulation?.ok === true ? innerLegTransfers(simulation, resolved, wallet) : null;
  if (inner !== null && !inner.ok) return inner;
  const legs = await ownLegs({
    decoded: resolved,
    wallet,
    successors,
    payoutWallets: loaded.file.payout_wallets,
    sendTo: loaded.file.send_to,
    reader,
    ...(inner === null ? {} : { inner: inner.transfers }),
  });
  return { ok: true, decoded: resolved, legs };
}

/**
 * `decoded` resolved by the lookup-tables answer the gate's own read got, read through nothing
 * else (`resolveLookups` asks the reader for the tables alone). The gate allows or holds only a
 * transaction it resolved, so that answer resolves it; one that does not is a fault, and nothing
 * is signed.
 */
async function asTheGateResolved(
  decoded: DecodedTransaction,
  reader: ChainReader,
  reads: GateReads,
): Promise<DecodedTransaction> {
  const { tables } = reads;
  const resolved =
    tables === undefined
      ? decoded
      : await resolveLookups(decoded, { ...reader, lookupTables: async () => tables });
  if (resolved.unresolved) {
    throw new Error(
      "the lookup tables the gate resolved this transaction by were not kept for a retired wallet's own legs",
    );
  }
  return resolved;
}

/**
 * True when the allow loses more of a mint than the wallet's own legs send: on the simulated path
 * `token_out` is the net loss per mint of the token accounts the wallet owns, which catches a
 * transfer out of it that is no leg of its own (an entry fee, a delegate's transfer, a `Burn`)
 * only when nothing the same transaction pays it covers it; on a payment it is the legs themselves.
 */
function outBeyondLegs(allowed: AllowedTransaction, legs: readonly OwnLeg[]): boolean {
  const sent = new Map<string, bigint>();
  for (const leg of legs) sent.set(leg.mint, (sent.get(leg.mint) ?? 0n) + leg.amount);
  const out = new Map<string, bigint>();
  for (const leg of allowed.effects.token_out) {
    out.set(leg.mint, (out.get(leg.mint) ?? 0n) + leg.amount);
  }
  for (const [mint, amount] of out) if (amount > (sent.get(mint) ?? 0n)) return true;
  return false;
}

/**
 * What a retired wallet's signed transaction did, for its note: per mint, what came in to its
 * token accounts (the simulated change plus what its own legs sent on from them), each leg of its
 * own, and whether USDC stays in it for the sweep. A transaction the gate read without a
 * simulation (a payment, the wallet's own lookup tables) brings nothing in, and nothing stays.
 */
function signingOf(
  own: RetiredLegs,
  simulation: SimulationResult | undefined,
  wallet: string,
  usdcMint: string | null,
  to: (leg: OwnLeg) => string,
): RetiredSigning {
  const legs = own.legs.map((leg) => ({
    sends: tokenText(leg.mint, leg.amount, usdcMint),
    to: to(leg),
  }));
  if (simulation === undefined || !simulation.ok) return { cameIn: [], legs, stays: false };
  const change = walletTokenChange(simulation, wallet);
  const accounts = walletTokenAccounts(simulation, own.decoded, wallet);
  const came = new Map(change);
  for (const leg of own.legs) {
    if (accounts.has(leg.source)) came.set(leg.mint, (came.get(leg.mint) ?? 0n) + leg.amount);
  }
  const cameIn = [...came]
    .filter(([, amount]) => amount > 0n)
    .map(([mint, amount]) => tokenText(mint, amount, usdcMint));
  const kept = usdcMint === null ? 0n : (change.get(usdcMint) ?? 0n);
  return { cameIn, legs, stays: kept > 0n };
}

/** The contract's `effects` line of the gate's effects (an allow's, or those it placed). */
function effectsLineOf(effects: Effects): EffectsLine {
  return {
    token_out: effects.token_out.map((leg) => ({
      mint: leg.mint,
      amount: leg.amount.toString(),
      ...(leg.to === undefined ? {} : { to: leg.to }),
    })),
    lamports_out: effects.lamports_out.toString(),
    fee_payer: effects.fee_payer,
  };
}

/**
 * The decoded wire as the kit transaction the signer takes: the message bytes as they came and the
 * slots in slot order (kit writes the map's values in key order). The brand casts are kit's types
 * over bytes `decodeWire` already read.
 */
function transactionOf(decoded: DecodedTransaction): SignableTransaction {
  return {
    messageBytes: decoded.messageBytes as unknown as SignableTransaction['messageBytes'],
    signatures: Object.fromEntries(
      decoded.signers.map((slot) => [slot.address, slot.signature]),
    ) as SignableTransaction['signatures'],
  };
}

// ---------------------------------------------------------------------------------------------
// Approvals

/** What one call is judged against: the policy and rails, with any approved rule lifted. */
interface CallPins {
  policy: GatePolicy;
  rails: readonly PinnedRails[];
}

/** An approval a call passed a hold by, with the hold, to spend once the signature is made. */
interface Approved {
  record: ApprovalRecord;
  intent: ApprovalIntent;
  /** The hold's `why`, for answering it again when the use is gone. */
  why: string;
  /** The held or refused rails sentence that hold's answer added last, if any (`withRailsWhy`). */
  rails: string | undefined;
}

/**
 * The intent a transaction hold derives: the gate's (rule, rail, counterparty, mint, amount),
 * with an x402 origin's `payTo` and the transaction's fee payer, the wallet and the chain.
 */
function intentOf(
  decision: HeldTransaction,
  quote: QuoteContext | undefined,
  feePayer: string,
  wallet: string,
  chain: string,
): ApprovalIntent {
  const { rule, intent } = decision;
  const x402 =
    rule === 'x402_origin_unlisted' && quote?.kind === 'x402'
      ? { pay_to: quote.requirement.payTo, fee_payer: feePayer }
      : {};
  return {
    kind: 'transaction',
    rule,
    rail: intent.rail ?? null,
    counterparty: intent.counterparty,
    ...x402,
    mint: intent.mint ?? null,
    ceiling: intent.ceiling ?? null,
    wallet,
    chain,
  };
}

/**
 * The call's pins with the one approved hold lifted, or null when nothing can lift it (the judge
 * then answers the hold): an x402 origin pinned with the approved payee and fee payer; an
 * unlisted destination's owner as a `send_to` entry; an uncapped mint capped at what this call
 * sends of it (`mintApproved`, which the window does not count); an unlisted program's instructions in this
 * transaction listed in the rail's own rails file. Nothing else changes, so every other rule is
 * judged as before.
 */
async function widen(
  call: CallPins,
  decision: HeldTransaction,
  intent: ApprovalIntent,
  decoded: DecodedTransaction,
  reader: ChainReader,
): Promise<CallPins | null> {
  const { policy } = call;
  switch (decision.rule) {
    case 'x402_origin_unlisted': {
      if (intent.pay_to === undefined || intent.fee_payer === undefined) return null;
      const pin = {
        origin: intent.counterparty,
        network: intent.chain,
        pay_to: intent.pay_to,
        fee_payer: intent.fee_payer,
      };
      return {
        ...call,
        policy: { ...policy, x402: { ...policy.x402, origins: [...policy.x402.origins, pin] } },
      };
    }
    case 'mint_needs_owner':
      // A mint with no cap, held with the mint as its counterparty.
      return mintApproved(call, intent);
    case 'destination_needs_owner':
      if (policy.send_to.includes(intent.counterparty)) return null;
      return { ...call, policy: { ...policy, send_to: [...policy.send_to, intent.counterparty] } };
    case 'unlisted_program_instruction': {
      const rails = await railsListing(call.rails, intent, decoded, reader);
      return rails === null ? null : { ...call, rails };
    }
    default:
      return null;
  }
}

/**
 * The call's policy with the approved mint capped at the approval's ceiling for this one call, or
 * null when the intent names no ceiling or the mint is capped already (the hold was not for it).
 */
function mintApproved(call: CallPins, intent: ApprovalIntent): CallPins | null {
  const { policy } = call;
  const mint = intent.mint;
  const onChain = policy.mint_caps?.[intent.chain] ?? {};
  if (mint === null || intent.ceiling === null || Object.hasOwn(onChain, mint)) return null;
  const cap = { per_tx: intent.ceiling, per_day: intent.ceiling };
  return {
    ...call,
    policy: {
      ...policy,
      mint_caps: { ...policy.mint_caps, [intent.chain]: { ...onChain, [mint]: cap } },
    },
  };
}

/**
 * The rails with the rail's own file listing every instruction of the approved program this
 * transaction carries (by discriminator, as the classifier reads it), or null when the rail names
 * no rails file holding the program or the transaction carries no instruction of it.
 */
async function railsListing(
  rails: readonly PinnedRails[],
  intent: ApprovalIntent,
  decoded: DecodedTransaction,
  reader: ChainReader,
): Promise<PinnedRails[] | null> {
  const program = intent.counterparty;
  const owner = rails.find(
    (r) =>
      r.payload.id === intent.rail &&
      Object.values(r.payload.programs).some((p) => p.id === program),
  );
  if (owner === undefined) return null;
  const resolved = decoded.unresolved ? await resolveLookups(decoded, reader) : decoded;
  const discriminators = [
    ...new Set(
      resolved.instructions
        .filter((ix) => ix.programAddress === program)
        .map((ix) => Buffer.from(ix.data.subarray(0, 8)).toString('hex')),
    ),
  ];
  if (discriminators.length === 0) return null;
  const programs = Object.fromEntries(
    Object.entries(owner.payload.programs).map(([name, p]) => {
      if (p.id !== program) return [name, p];
      const listed = new Set(p.instructions.map((i) => i.discriminator));
      const added = discriminators
        .filter((d) => !listed.has(d))
        .map((d) => ({ name: `approved_${d}`, discriminator: d }));
      return [name, { ...p, instructions: [...p.instructions, ...added] }];
    }),
  );
  return rails.map((r) => (r === owner ? { ...r, payload: { ...r.payload, programs } } : r));
}

/**
 * An x402 quote from an origin an approval pinned, whose payee or fee payer is no longer what the
 * policy pins for it: the gate judges it with that origin unpinned and no unlisted allowance, so
 * it is held again (a new intent, so a new id) instead of passing or being refused as a mismatch.
 */
function keyChangeHeld(
  policy: GatePolicy,
  quote: QuoteContext | undefined,
  feePayer: string,
  chain: string,
  approvals: Pick<Approvals, 'pins'>,
): GatePolicy {
  if (quote?.kind !== 'x402') return policy;
  const { origin } = quote;
  if (!approvals.pins(chain).some((pin) => pin.origin === origin)) return policy;
  const onOrigin = (pin: GatePolicy['x402']['origins'][number]) =>
    pin.origin === origin && pin.network === chain;
  const same = policy.x402.origins.some(
    (pin) => onOrigin(pin) && pin.pay_to === quote.requirement.payTo && pin.fee_payer === feePayer,
  );
  if (same) return policy;
  return {
    ...policy,
    x402: {
      origins: policy.x402.origins.filter((pin) => !onOrigin(pin)),
      unlisted_per_day_usdc: 0n,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The spend window

/**
 * Counts an allowed transaction, with its `lapse` when there is one: true when this call counted
 * it, false when the same message bytes already count. Where it would be over a cap, the sponsored
 * spends that may have lapsed are swept once and, if any was freed, it is tried
 * again. Over a cap still it throws the contract's exit 7: `over_budget` for the USDC
 * caps and for an unlisted x402 origin's allowance, `self_fee_over_budget` for the self-paid
 * fee's. The SOL the wallet pays beyond fees counts against `solana.sol_per_day_lamports`, and each
 * other mint the policy caps against its `solana.mint_caps` entry (`over_budget`, naming the
 * field); an uncapped one reached here only by the owner's approval, which is its own bound.
 */
async function reserve(
  window: TransactionWindow,
  id: string,
  allowed: AllowedTransaction,
  loaded: LoadedPolicy,
  operator: OperatorBudget | undefined,
  chain: string,
  lapsed: { lapse: SpendLapse | undefined; sweep: LapseSweep | undefined },
): Promise<boolean> {
  const unlisted = allowed.railKind === 'x402-unlisted';
  const solLamports = solBeyondFees(allowed);
  const caps = mintCapsFor(loaded.file, chain);
  const tokens = [...otherMintsOut(allowed.effects.token_out, chain)]
    .filter(([mint]) => Object.hasOwn(caps, mint))
    .map(([mint, amount]) => ({ mint, amount }));
  const spend = {
    amount: allowed.usdcOut,
    lamports: allowed.selfFeeLamports,
    unlisted,
    solLamports,
    tokens,
    ...(lapsed.lapse === undefined ? {} : { lapse: lapsed.lapse }),
  };
  try {
    try {
      return window.reserveTransaction(id, spend);
    } catch (error) {
      const { sweep } = lapsed;
      if (!isOverBudget(error) || sweep === undefined) throw error;
      const swept = await sweepLapsed(sweep);
      if (swept.freed.length === 0) throw error;
      return window.reserveTransaction(id, spend);
    }
  } catch (error) {
    if (!isOverBudget(error)) throw error;
    // Every USDC limit it is over, each under whoever set it, the owner's step first.
    if (error instanceof UsdcLimitsError) {
      throw new SignerRefusal(failure('over_budget', usdcRefusal(error.over, loaded, operator)));
    }
    if (unlisted && allowed.usdcOut > window.unlistedLeft()) {
      throw new SignerRefusal(
        failure('over_budget', `${error.detail}, in ${loaded.path}${operatorWhy(loaded)}`),
      );
    }
    const field = capFieldOver(window, solLamports, tokens, caps);
    if (field !== null) {
      throw new SignerRefusal(
        failure(
          'over_budget',
          `${field} in ${loaded.path} sets this cap, and ${OWNER_CHANGES}: ${error.detail}`,
        ),
      );
    }
    throw new SignerRefusal(failure('self_fee_over_budget', `${error.detail}, in ${loaded.path}`));
  }
}

/**
 * The gate's `sol_out` in the policy file's words, the owner's step first, naming the
 * daily SOL budget too (`solana.sol_per_day_lamports`) when what is left of it is also below what
 * the transaction would pay: one answer for every SOL cap it is over.
 */
function solOutWhy(over: SolOut, window: TransactionWindow, loaded: LoadedPolicy): string {
  const left = window.solLeft();
  const perDay = BigInt(loaded.file.solana.sol_per_day_lamports);
  return solCapsWhy(
    over.lamports > left ? { ...over, daily: { left, perDay } } : over,
    loaded.path,
  );
}

function isOverBudget(error: unknown): error is AgentpayError {
  return error instanceof AgentpayError && error.code === ErrorCode.BUDGET_EXCEEDED;
}

/** Where on the chain a spend was signed: the finalized slot and the processed block height. */
interface SigningPoint {
  slot: bigint;
  signedHeight: bigint;
}

/**
 * The finalized slot and the block height at `processed` on `chain`, read before
 * anything is signed, or null when either cannot be read (the spend then counts its whole 24 h).
 * Never rejects.
 */
function signingPoint(sweep: LapseSweep, chain: string): Promise<SigningPoint | null> {
  let reader: LapseReader;
  try {
    reader = sweep.reader(chain);
  } catch {
    return Promise.resolve(null);
  }
  return Promise.all([reader.finalizedSlot(), reader.blockHeight('processed')]).then(
    ([slot, signedHeight]) => ({ slot, signedHeight }),
    () => null,
  );
}

/**
 * What a spend is recorded with for its release once it provably never landed, or nothing
 * without its signing point or a blockhash.
 */
function lapseOf(
  decoded: DecodedTransaction,
  point: SigningPoint | null,
  chain: string,
  signer: string,
): SpendLapse | undefined {
  if (point === null || decoded.lifetime.kind !== 'blockhash') return undefined;
  return {
    chain,
    signer,
    blockhash: decoded.lifetime.blockhash,
    slot: point.slot,
    signedHeight: point.signedHeight,
  };
}

/** The smaller of a cap (null: none) and the operator's, when there is one. */
function lower(cap: bigint | null, operator: bigint | undefined): bigint | null {
  if (operator === undefined) return cap;
  return cap === null || operator < cap ? operator : cap;
}

/**
 * Whether the operator's budget, not the caps, is the cap a refused amount passed: where the caps
 * set no such limit, it is the budget's.
 */
function operatorBinds(operator: OperatorBudget, loaded: LoadedPolicy, overCall: boolean): boolean {
  const cap = overCall ? loaded.caps.perTxUsdc : loaded.caps.perDayUsdc;
  return cap === null || (overCall ? operator.perTxUsdc : operator.perDayUsdc) < cap;
}

/**
 * A USDC payment over the window's limits, told by `usdcLimitsWhy`. Each limit it is
 * over is named under whoever set it: the operator's budget for a send to a recipient the policy
 * does not list, where that budget is the lower or the caps set none; the caps otherwise.
 */
function usdcRefusal(
  over: UsdcOver,
  loaded: LoadedPolicy,
  operator: OperatorBudget | undefined,
): string {
  const call = over.overCall && operator !== undefined && operatorBinds(operator, loaded, true);
  const day = over.overDay && operator !== undefined && operatorBinds(operator, loaded, false);
  const parts: string[] = [];
  if (operator !== undefined && (call || day)) {
    const byOperator = { ...over, overCall: call, overDay: day, room: day ? over.room : '' };
    parts.push(
      usdcLimitsWhy(byOperator, {
        kind: 'budget',
        from: operator.from,
        path: loaded.path,
        what: UNLISTED_SEND,
      }),
    );
  }
  const byCaps = {
    ...over,
    overCall: over.overCall && !call,
    overDay: over.overDay && !day,
    room: over.overDay && !day ? over.room : '',
  };
  if (byCaps.overCall || byCaps.overDay) {
    parts.push(usdcLimitsWhy(byCaps, { kind: 'caps', loaded }));
  }
  return parts.join('; and ');
}

/** The SOL or mint cap a refused reservation passed, as its policy field, or null for neither. */
function capFieldOver(
  window: TransactionWindow,
  solLamports: bigint,
  tokens: readonly { mint: string; amount: bigint }[],
  caps: Readonly<Record<string, MintCaps>>,
): string | null {
  if (solLamports > window.solLeft()) return 'solana.sol_per_day_lamports';
  const over = tokens.find(
    ({ mint, amount }) => amount > (caps[mint]?.perCall ?? 0n) || amount > window.mintLeft(mint),
  );
  return over === undefined ? null : `solana.mint_caps for ${over.mint}`;
}

/**
 * For a spent unlisted allowance with no operator budget: the policy's `budget`, which opens
 * unlisted origins up to its day, and whose it is.
 */
function operatorWhy(loaded: LoadedPolicy): string {
  return loaded.operator === null
    ? `; ${budgetField(loaded.path)} would open more, inside that budget; ${OWNER_CHANGES}`
    : `; ${OWNER_CHANGES}`;
}

/**
 * The self-paid release, proven against finality and read on one chain only: the finalized
 * block height on `chain` first, then the signatures of the self-paid transactions recorded for
 * `chain` whose last valid height it passed. A spend recorded for another chain, or with no chain,
 * is never looked at. A missing status alone frees nothing (a node that pruned a landed transaction
 * answers null for it too): each one the chain does not find is released only when the owner's
 * lapse reads on `chain` (`sweep`, under its own guards) answer, within one sweep deadline, its
 * signer's complete finalized history from its signing slot on, which reaches back past the spend,
 * and that history holds no transaction with its message. Without `sweep`, or on a history cut
 * short, a read that fails or a late answer, nothing is released. A finalized height below one
 * read before releases nothing. Answers the block height at `processed` a self-paid transaction
 * signed now is marked with, or null when it could not be read (then that one counts its 24 h).
 */
async function releaseLapsed(
  window: TransactionWindow,
  landing: LandingReader,
  sweep: LapseSweep | undefined,
  chain: string,
): Promise<bigint | null> {
  const processed = landing.blockHeight('processed').catch(() => null);
  let finalized: bigint | null;
  try {
    finalized = await landing.blockHeight('finalized');
  } catch {
    finalized = null;
  }
  if (finalized === null || !window.finalizedHeightSeen(chain, finalized)) return processed;
  const lapsing = window.lapsed(chain, finalized);
  if (lapsing.length === 0 || sweep === undefined) return processed;
  let found: readonly boolean[] | null;
  try {
    found = await landing.signaturesFound(lapsing.map((each) => each.signature));
  } catch {
    found = null;
  }
  const missing = lapsing.filter((_, i) => found?.[i] === false);
  if (missing.length === 0) return processed;
  for (const paymentId of await neverLanded(sweep, chain, missing)) window.release(paymentId);
  return processed;
}

/**
 * Of self-paid spends on `chain` whose signature the chain did not find, the ids the owner's node
 * proves never landed (under the sweep's own guards): one history per signer, at
 * finalized, from the earliest signing slot of its spends, complete (the node's ledger reaches back
 * past them) and holding no transaction with the spend's message. Everything under one
 * `SWEEP_DEADLINE_MS` deadline; a late answer proves nothing. Never rejects.
 */
async function neverLanded(
  sweep: LapseSweep,
  chain: string,
  spends: readonly Lapsing[],
): Promise<string[]> {
  let reader: LapseReader;
  try {
    reader = sweep.reader(chain);
  } catch {
    return [];
  }
  const bySigner = new Map<string, Lapsing[]>();
  for (const spend of spends) {
    bySigner.set(spend.signer, [...(bySigner.get(spend.signer) ?? []), spend]);
  }
  const proving = Promise.all(
    [...bySigner].map(async ([signer, group]) => {
      // The earliest slot of the group (slots are bigints, which `Math.min` does not take).
      let from = group[0]?.slot ?? 0n;
      for (const spend of group) if (spend.slot < from) from = spend.slot;
      try {
        const history = await reader.history(signer, from);
        if (!history.complete) return [];
        const held = new Set(history.transactions.map((tx) => solanaSpendId(tx.messageSha256)));
        return group.filter((spend) => !held.has(spend.paymentId)).map((spend) => spend.paymentId);
      } catch {
        return [];
      }
    }),
  ).then((ids) => ids.flat());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string[]>((resolve) => {
    timer = setTimeout(() => resolve([]), SWEEP_DEADLINE_MS);
  });
  try {
    return await Promise.race([proving, late]);
  } finally {
    clearTimeout(timer);
  }
}
