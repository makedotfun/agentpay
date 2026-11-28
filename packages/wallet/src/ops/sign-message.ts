import {
  type FailureAnswer,
  failure,
  type SignMessageAnswer,
  TEXT_EFFECTS,
} from '@agentpay/solana/contract';
import type { GatePolicy } from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import {
  createSolanaSigner,
  SignerRefusal,
  type SolanaSigner,
  type SolanaSignerJudge,
  type SolanaSignerOptions,
} from '@agentpay/solana/signer';
import { judgeText } from '@agentpay/solana/texts';
import type { OpTrace } from '@agentpay/telemetry/api';
import { failureOf, type Outcome, type SignMessageInput } from '../api.ts';
import {
  type ApprovalIntent,
  type ApprovalRecord,
  type Approvals,
  recordHold,
  withApprovalId,
} from '../approvals.ts';
import { type LoadedPolicy, toGatePolicy } from '../policy.ts';
import {
  heldRailsWhy,
  originsSpelledIn,
  RAILS_REFETCH_RULES,
  type RailsStore,
  refetchRails,
  refusedRailsWhy,
  withRailsWhy,
} from '../rails-store.ts';
import { phaseClock } from '../telemetry.ts';
import { tierLine } from '../unlock.ts';
import type { Vault } from '../vault.ts';
import { chainOf, walletFor } from './address.ts';
import { retiredRefusal } from './retired.ts';

/**
 * `sign-message --chain C [--wallet W] [--origin U] [--keep-trailing-newline]`: the
 * bytes are judged by `judgeText` against the rails pinned for the chain and the policy, and
 * only an allowed text unlocks the wallet, once, to sign the bytes exactly as they came. Signing
 * goes through `createSolanaSigner`, so the bytes judged are the bytes signed and the signature is
 * checked against the wallet's address before it is answered.
 *
 * `--origin` chooses the rails that judge: only those pinned for that origin,
 * and a text that names another origin, or that another pinned file claims, is exit 4
 * `assertion_mismatch` (`judgeText` decides both). It grants nothing beyond those rails.
 *
 * First use needs no human: with `--origin O` and nothing pinned for O on the chain, the rails
 * store's `ensureRails` fetches and pins O's file when O is a publisher agentpay ships or the
 * policy lists (`rails.publishers`), and the text is judged against it. Otherwise exit 6
 * `no_rails` naming the lift (or exit 5 `rails_needs_owner` for a file only the owner may pin),
 * before any unlock.
 *
 * A publisher's update reaches the wallet by itself: the rails the text concerns
 * (`--origin`'s, or without one those whose sites the text spells) are fetched again before the
 * text is judged when the pin was last fetched over 6 hours ago (2 s at most), and once more when
 * the pinned rails cannot explain it (`text_unrecognised`); a newer file that applied judges the
 * same bytes once more and that answer stands. A newer file held for the owner makes an
 * unexplained text exit 5 `rails_needs_owner` naming it. A fetch that fails changes nothing.
 *
 * With approvals, a held text (`control_text`) records its intent, the rails id,
 * the text's effect and its target (the payout it points at, else the site), and answers its
 * `approval_id`. Once the owner approves that intent, the same text passes that one hold: it is
 * judged again with its effect allowed and its target as a payout wallet, every other rule as
 * before, and the approval's use is spent when the signature is made.
 */

type TextDecision = Awaited<ReturnType<SolanaSignerJudge['message']>>;
type AllowedText = Extract<TextDecision, { kind: 'allow' }>;
type SignableMessage = Parameters<SolanaSigner['signMessages']>[0][number];

export interface SignMessageContext {
  vault: Pick<Vault, 'get' | 'active' | 'open' | 'successorOf'>;
  /** The rails store; without `refreshRails` (a test's), nothing pinned is fetched again. */
  rails: Pick<RailsStore, 'pinnedRails' | 'ensureRails'> &
    Partial<Pick<RailsStore, 'refreshRails'>>;
  /** The policy in force, read once per call (`loadPolicy(home, env)`). */
  policy: () => LoadedPolicy;
  /** Default the wall clock. */
  now?: () => Date;
  /**
   * The owner's approvals (`<AGENTPAY_HOME>/approvals/`). Absent, a hold is answered as judged,
   * with no `approval_id`, and nothing passes by approval.
   */
  approvals?: Pick<Approvals, 'hold' | 'usable' | 'spend'>;
  /**
   * The `wallet.op` in flight, so the signature counts in its operation: it takes the time the
   * judge, the vault's open and the signing took, and the rails id the text gate placed the text on
   * as its `rail`, as soon as it is placed, whether the text is then signed, held or refused.
   * Absent, nothing is timed or told.
   */
  trace?: OpTrace;
}

/**
 * Pin on first use, judge, then unlock and sign. Exits: 2 for a chain that is not Solana's, an
 * `--origin` that is no origin or a trailing newline not kept; 3 for no wallet, a locked one, or
 * one rotated out (`wallet_retired`, carrying its successor: `retiredRefusal`); 4 for a field out
 * of place or an `--origin` that disagrees; 5 for a text held for the owner (its `why` names the
 * policy field that lifts it) or rails only the owner may pin; 6 for bytes that are a
 * transaction, unreadable, no pinned text, or nothing pinned for the origin (naming the lift).
 * Nothing is unlocked unless the text is allowed.
 */
export async function signMessage(
  ctx: SignMessageContext,
  input: SignMessageInput,
): Promise<Outcome<SignMessageAnswer>> {
  // A holder, not a `let`: the judge sets it inside the signer, out of the flow analysis's sight.
  const held: { approvalId?: string } = {};
  try {
    const chain = chainOf(input.chain);
    if (chain.family !== 'solana') {
      return failure(
        'chain_unsupported',
        `sign-message signs Solana texts only, not on ${chain.id}: pass --chain solana or a ` +
          'solana:<genesis> CAIP-2 id',
      );
    }
    const envelope = walletFor(ctx.vault, chain, input.wallet);
    if (envelope.retired !== undefined) {
      return retiredRefusal(ctx.vault, envelope, { kind: 'text' });
    }
    const policy = toGatePolicy(ctx.policy());
    if (input.origin !== undefined) {
      const ensured = await ctx.rails.ensureRails(input.origin, chain.id);
      if (!ensured.ok) return failure(ensured.rule, ensured.why);
    }
    let rails = ctx.rails.pinnedRails(chain.id);
    const now = (ctx.now ?? (() => new Date()))();
    // The rails this text concerns, fetched again when their pin is stale.
    const concerned =
      input.origin !== undefined
        ? [input.origin]
        : originsSpelledIn(new TextDecoder().decode(input.bytes), rails);
    if ((await refetchRails(ctx.rails, concerned, chain.id, true)).updated) {
      rails = ctx.rails.pinnedRails(chain.id);
    }

    const approvals = ctx.approvals;
    const judged: { allowed?: AllowedText; approved?: ApprovedText } = {};
    const phases = phaseClock(ctx.trace);
    const { trace } = ctx;
    /** The rails id the text gate placed the text on, on the trace at once, whatever it answers. */
    const onPlaced = (placed: { rail: string }): void => {
      if (trace === undefined) return;
      try {
        trace.set({ rail: placed.rail });
      } catch {
        // A trace's failure is never the signature's.
      }
    };
    const gate: SolanaSignerJudge = {
      async transaction() {
        return {
          kind: 'unexplained',
          rule: 'transaction_as_text',
          why: 'sign-message signs no transaction: use sign-transaction',
        };
      },
      async message({ bytes }) {
        const judgeWith = (under: GatePolicy) =>
          judgeText({
            bytes,
            wallet: envelope.address,
            rails,
            policy: under,
            now,
            ...(input.keepTrailingNewline === undefined
              ? {}
              : { keepTrailingNewline: input.keepTrailingNewline }),
            ...(input.origin === undefined ? {} : { origin: input.origin }),
            ...(trace === undefined ? {} : { onPlaced }),
          });
        let decision = judgeWith(policy);
        // The refused rails sentence: added to the answer's words last (`withRailsWhy`).
        let railsWhy: string | undefined;
        if (refetches(decision)) {
          // The pinned rails cannot explain it, so the rails it concerns are
          // fetched again; a newer file that applied judges the same bytes once more.
          const refetched = await refetchRails(ctx.rails, concerned, chain.id, false);
          if (refetched.updated) {
            rails = ctx.rails.pinnedRails(chain.id);
            decision = judgeWith(policy);
          }
          if (refetches(decision) && refetched.held.length > 0) {
            throw new SignerRefusal(
              failure('rails_needs_owner', heldRailsWhy(decision.rule, refetched.held)),
            );
          }
          if (refetches(decision) && refetched.refused.length > 0) {
            // No newer file applied or waits: the answer says why the publisher's was refused.
            railsWhy = refusedRailsWhy(refetched.refused);
          }
        }
        if (decision.kind === 'allow') {
          judged.allowed = decision;
          return decision;
        }
        if (decision.kind !== 'hold' || approvals === undefined) {
          return { ...decision, why: withRailsWhy(decision.why, railsWhy) };
        }

        // The effect the hold is about: the same text judged with every effect allowed and its
        // target a payout wallet. Every other rule is judged as before.
        const target = decision.intent.counterparty;
        const probe = judgeWith(lifting(policy, target, TEXT_EFFECTS));
        const effect = probe.kind === 'allow' ? probe.effect : undefined;
        const intent: ApprovalIntent = {
          kind: 'text',
          rule: decision.rule,
          rail: decision.intent.rail ?? null,
          counterparty: target,
          ...(effect === undefined ? {} : { effect }),
          mint: null,
          ceiling: null,
          wallet: envelope.address,
          chain: chain.id,
        };
        const approval = effect === undefined ? undefined : approvals.usable(intent);
        if (approval !== undefined && effect !== undefined) {
          // Only the approved effect and target lifted.
          const passed = judgeWith(lifting(policy, target, [effect]));
          if (passed.kind === 'allow') {
            judged.allowed = passed;
            judged.approved = { record: approval, intent, why: decision.why, rails: railsWhy };
            return passed;
          }
        }
        const id =
          approval?.id ?? recordHold(approvals, intent, withRailsWhy(decision.why, railsWhy));
        if (id === undefined) return { ...decision, why: withRailsWhy(decision.why, railsWhy) };
        held.approvalId = id;
        return { ...decision, why: withRailsWhy(withApprovalId(decision.why, id), railsWhy) };
      },
    };
    // The judge is the `gate` phase, the vault's open the `unlock`: the time to decide apart from
    // the time to reach the key.
    const judge: SolanaSignerJudge = {
      transaction: (request) => gate.transaction(request),
      message: (request) => phases.time('gate', () => gate.message(request)),
    };
    const signer = createSolanaSigner({
      address: envelope.address as SolanaSignerOptions['address'],
      judge,
      unseal: () => phases.time('unlock', async () => (await ctx.vault.open(envelope.name)).key),
    });
    const message: SignableMessage = { content: input.bytes, signatures: {} };
    const [signed] = await phases.sign(() => signer.signMessages([message]));
    const signature = signed?.[signer.address];
    const allowed = judged.allowed;
    if (signature === undefined || allowed === undefined) {
      return failure('internal', 'internal error');
    }
    // The signature is made: the approval it passed by spends a use. One another sign spent
    // meanwhile is held again, and this signature is never answered.
    const used = judged.approved;
    if (used !== undefined && approvals?.spend(used.record.id) !== true) {
      const id =
        approvals === undefined
          ? undefined
          : recordHold(approvals, used.intent, withRailsWhy(used.why, used.rails));
      const why = id === undefined ? used.why : withApprovalId(used.why, id);
      return failure(used.intent.rule, withRailsWhy(why, used.rails), id);
    }
    if (ctx.trace !== undefined) {
      try {
        ctx.trace.set({ rail: allowed.rail });
      } catch {
        // A trace's failure is never the signature's.
      }
    }
    return {
      ok: true,
      signature: base58Encode(signature),
      signer: envelope.address,
      recognised: { rail: allowed.rail, text: allowed.text, effect: allowed.effect },
      ...tierLine(envelope.unlock),
    };
  } catch (error) {
    const answer = refusalOf(error);
    return held.approvalId !== undefined && answer.exit === 5 && answer.approval_id === undefined
      ? { ...answer, approval_id: held.approvalId }
      : answer;
  }
}

/** The approval a text passed its hold by, to spend once the signature is made. */
interface ApprovedText {
  record: ApprovalRecord;
  intent: ApprovalIntent;
  /** The hold's `why`, for answering it again when the use is gone. */
  why: string;
  /** The refused rails sentence that hold's answer added last, if any (`withRailsWhy`). */
  rails: string | undefined;
}

/** The policy with `effects` allowed and `target` a payout wallet: what an approval lifts. */
function lifting(
  policy: GatePolicy,
  target: string,
  effects: GatePolicy['text_allow_effects'],
): GatePolicy {
  return {
    ...policy,
    payout_wallets: policy.payout_wallets.includes(target)
      ? policy.payout_wallets
      : [...policy.payout_wallets, target],
    text_allow_effects: [...new Set([...policy.text_allow_effects, ...effects])],
  };
}

/** True for an answer the pinned rails gave for want of a newer file. */
function refetches(decision: TextDecision): decision is Exclude<TextDecision, { kind: 'allow' }> {
  return decision.kind !== 'allow' && RAILS_REFETCH_RULES.has(decision.rule);
}

function refusalOf(error: unknown): FailureAnswer {
  if (error instanceof SignerRefusal) return error.failure;
  return failureOf(error);
}
