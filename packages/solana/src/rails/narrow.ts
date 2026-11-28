import type { Address } from '@solana/kit';
import { TEXT_EFFECTS, type TextEffect } from '../contract.ts';
import { EFFECT_HELD } from '../texts/judge.ts';
import {
  BY_PREFIX_DEFAULT,
  type ByPrefixRule,
  type FieldRule,
  firstLineExpansions,
  firstLinesOverlap,
  oneOfValues,
  type PrefixThen,
  type RailsPayload,
  type RailsText,
  ruleSeconds,
} from './schema.ts';

/** What `narrows` compares: a verified payload and the keys that signed it. */
export interface SignedRailsPayload {
  payload: RailsPayload;
  signers: readonly Address[];
}

/** {@link railsWidenings}' line for a signer set that changed. */
export const SIGNERS_DIFFER = 'signers differ';

/** How permissive a `by_prefix` answer is: hold < payout_after_prefix < allow. */
const THEN_RANK: Record<PrefixThen, number> = { hold: 0, payout_after_prefix: 1, allow: 2 };

function byPrefixAnswer(rule: ByPrefixRule, value: string): PrefixThen {
  return rule.by_prefix.find((p) => value.startsWith(p.prefix))?.then ?? BY_PREFIX_DEFAULT;
}

/**
 * True when every value `next` lets through, `old` let through too, at the same answer or a more
 * permissive one. A by_prefix answer is a function of the longest listed prefix (of either rule)
 * the value starts with, so the listed prefixes themselves are a complete set of witnesses; a
 * value starting with none is held by both.
 */
export function ruleTightens(old: FieldRule, next: FieldRule): boolean {
  if (old === 'any') return true;
  if (typeof old !== 'string' || typeof next !== 'string') {
    if (typeof old === 'string' || typeof next === 'string') return false;
    const witnesses = new Set([...old.by_prefix, ...next.by_prefix].map((p) => p.prefix));
    for (const value of witnesses) {
      if (THEN_RANK[byPrefixAnswer(next, value)] > THEN_RANK[byPrefixAnswer(old, value)]) {
        return false;
      }
    }
    return true;
  }
  if (old === next) return true;
  const oldSeconds = ruleSeconds(old);
  const nextSeconds = ruleSeconds(next);
  if (oldSeconds !== null || nextSeconds !== null) {
    return (
      oldSeconds !== null &&
      nextSeconds !== null &&
      oldSeconds.kind === nextSeconds.kind &&
      nextSeconds.seconds <= oldSeconds.seconds
    );
  }
  const oldValues = oneOfValues(old);
  const nextValues = oneOfValues(next);
  if (oldValues !== null && nextValues !== null) {
    return nextValues.every((v) => oldValues.includes(v));
  }
  return false;
}

function subset(next: readonly string[], old: readonly string[]): boolean {
  const have = new Set(old);
  return next.every((v) => have.has(v));
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return subset(a, b) && subset(b, a);
}

/** One line of {@link textChanges}: what widened, and whether it is the text's label or kind. */
interface TextChange {
  line: string;
  /** The first line or the effect: what tells a text apart and what it is said to do. */
  label: boolean;
}

function textChanges(old: RailsText, next: RailsText): TextChange[] {
  const out: TextChange[] = [];
  const at = `texts.${next.id}`;
  const add = (what: string, label = false) => out.push({ line: `${at}: ${what}`, label });
  if (old.first_line !== next.first_line) add('first_line changed', true);
  if (old.shape !== next.shape) add('shape changed');
  if (old.effect !== next.effect) add('effect changed', true);
  if (next.max_bytes > old.max_bytes) add('max_bytes rose');
  if (old.statements !== undefined) {
    if (next.statements === undefined || !subset(next.statements, old.statements)) {
      add('statements widened');
    }
  }
  const oldOptional = new Set(old.optional ?? []);
  const nextOptional = new Set(next.optional ?? []);
  for (const name of Object.keys(next.fields)) {
    if (!(name in old.fields)) add(`field ${name} added`);
  }
  for (const [name, oldRule] of Object.entries(old.fields)) {
    const nextRule = next.fields[name];
    if (nextRule === undefined) {
      if (!oldOptional.has(name)) add(`required field ${name} dropped`);
      continue;
    }
    if (nextOptional.has(name) && !oldOptional.has(name)) add(`field ${name} made optional`);
    if (!ruleTightens(oldRule, nextRule)) add(`field ${name} rule widened`);
  }
  return out;
}

/** Why `next` does not narrow `old`, as one line per difference; empty when it does. */
export function textWidenings(old: RailsText, next: RailsText): string[] {
  return textChanges(old, next).map((c) => c.line);
}

/**
 * The control effects: what a text acting on the account itself may say. The
 * effects the judge holds whatever the fields say (`EFFECT_HELD`: a merge, a revocation) and an
 * account change; a text pointing a payout is one too ({@link isControlText}).
 */
export const CONTROL_EFFECTS: readonly TextEffect[] = TEXT_EFFECTS.filter(
  (effect) => EFFECT_HELD[effect] || effect === 'account_change',
);

/**
 * True for a control text: its effect is a control one ({@link CONTROL_EFFECTS}),
 * or a field of it points a payout (`pinned_payout`) or answers by prefix (a `by_prefix` rule,
 * which holds a change or pins a payout).
 */
export function isControlText(text: RailsText): boolean {
  return (
    CONTROL_EFFECTS.includes(text.effect) ||
    Object.values(text.fields).some((rule) => typeof rule !== 'string' || rule === 'pinned_payout')
  );
}

/** One line of {@link railsWidenings}, with why only the owner may accept it, when that is so. */
interface Widening {
  line: string;
  /** Null when the wallet can bound it; else why it is the owner's. */
  held: string | null;
}

/**
 * How first line `b` meets first line `a`, each read as every line it stands for over `origins`:
 * equals it, starts with it, or is the start of it.
 */
function overlapWord(a: string, b: string, origins: readonly string[]): string {
  const ofA = firstLineExpansions(a, origins);
  const ofB = firstLineExpansions(b, origins);
  if (ofA.some((x) => ofB.includes(x))) return 'equals';
  return ofB.some((y) => ofA.some((x) => y.startsWith(x))) ? 'starts with' : 'is the start of';
}

function widenings(
  old: SignedRailsPayload,
  next: SignedRailsPayload,
  usdcMint: string | null,
): Widening[] {
  const out: Widening[] = [];
  const add = (line: string, held: string | null = null) => out.push({ line, held });
  const a = old.payload;
  const b = next.payload;
  if (!sameSet(old.signers, next.signers)) add(SIGNERS_DIFFER);
  if (a.id !== b.id) add('id differs', 'another id');
  if (a.cluster !== b.cluster) add('cluster differs', 'another cluster');
  if (!(b.version > a.version)) add('version does not rise', 'not newer');
  for (const key of ['fee_payers', 'cosigners', 'mints', 'origins', 'memo_prefixes'] as const) {
    if (subset(b[key], a[key])) continue;
    if (key !== 'mints') {
      add(`${key} widened`);
      continue;
    }
    const foreign = b.mints.filter((mint) => !a.mints.includes(mint) && mint !== usdcMint);
    add(
      'mints widened',
      foreign.length === 0
        ? null
        : `${foreign.join(', ')} ${foreign.length === 1 ? 'is' : 'are'} not the chain's USDC`,
    );
  }
  for (const [name, owner] of Object.entries(b.accounts)) {
    if (a.accounts[name] !== owner) add(`accounts.${name} added or changed`);
  }
  for (const [name, program] of Object.entries(b.programs)) {
    const was = a.programs[name];
    if (was === undefined || was.id !== program.id) {
      add(`programs.${name} added or changed`);
      continue;
    }
    const listed = new Set(was.instructions.map((i) => `${i.name}:${i.discriminator}`));
    for (const ix of program.instructions) {
      if (!listed.has(`${ix.name}:${ix.discriminator}`)) {
        add(`programs.${name}.${ix.name} added or changed`);
      }
    }
  }
  const oldTexts = new Map(a.texts.map((t) => [t.id, t]));
  const origins = [...new Set([...a.origins, ...b.origins])];
  for (const text of b.texts) {
    const was = oldTexts.get(text.id);
    if (was === undefined) {
      // Read as the recogniser reads them: {host} as each origin either file lists.
      const clash = a.texts.find((t) => firstLinesOverlap(t.first_line, text.first_line, origins));
      add(
        `texts.${text.id} added`,
        clash === undefined
          ? null
          : `its first line ${overlapWord(clash.first_line, text.first_line, origins)} the pinned text ` +
              `${clash.id}'s`,
      );
      continue;
    }
    const control = isControlText(was) || isControlText(text);
    for (const change of textChanges(was, text)) {
      add(
        change.line,
        control
          ? `${text.id} is a control text`
          : change.label
            ? 'a pinned text keeps its first line and effect'
            : null,
      );
    }
  }
  return out;
}

/**
 * Why `next` is not a narrowing of `old`, one line per difference; empty when it is. A narrowing
 * has the same signer keys, the same `id` and `cluster`, a higher `version`, and lists nothing
 * `old` did not: `fee_payers`, `cosigners`, `mints`, `origins` and `memo_prefixes` each a subset
 * of (or equal to) the old; every account and program under the same name and address; each
 * program's instructions a subset of the old (same name and discriminator); and `texts` only
 * dropped or tightened (see {@link textWidenings}).
 */
export function railsWidenings(old: SignedRailsPayload, next: SignedRailsPayload): string[] {
  return widenings(old, next, null).map((w) => w.line);
}

/**
 * True when `next` only narrows `old`: same signer, a higher version, the same cluster, and nothing
 * listed that `old` did not list (see {@link railsWidenings}).
 */
export function narrows(old: SignedRailsPayload, next: SignedRailsPayload): boolean {
  return railsWidenings(old, next).length === 0;
}

/**
 * What an update to a pinned rails file is:
 *
 * - `narrowing`: it lists nothing `old` did not ({@link narrows}); it applies by itself.
 * - `rotation`: its signer set differs, at least one of its signers is a trusted key (one pinned
 *   now, or with shipped keys one agentpay ships), and it widens nothing else (a higher version,
 *   the same id and cluster, every list a subset of the old); it applies by itself, and its
 *   signers become the pinned keys.
 * - `widening`: anything else. `widenings` names each difference; `held` names those only the
 *   owner may accept (`rails.accept` in the policy), each with why. A widening whose `held` is
 *   empty is one the wallet's gate and caps bound: it applies by itself when it came from the
 *   publisher's own origin and, if it adds a program, an instruction or a fee payer, a key
 *   agentpay ships or the owner lists signed it (the store decides both).
 *
 * Held: any change to a pinned text's first line or effect; any widening of a
 * control text ({@link isControlText}); a new text whose first line equals, starts with or is the
 * start of a pinned text's; a mint that is not the chain's USDC; a signer change with any other
 * widening (then every line is held); a file no trusted key signed. Everything else is not held
 * here: a new text with a first line of its own, a widening of a text that is not a control one,
 * a new program, instruction or account, fee payers, cosigners, memo prefixes, origins. Of those,
 * a new or changed program, an instruction of a program and a fee payer apply by themselves only
 * when a key agentpay ships, or one the owner lists for the publisher, signed the file; under keys
 * the wallet learned from the publisher's own file the store holds them for the owner.
 * The rest apply by themselves.
 */
export type RailsUpdate =
  | { kind: 'narrowing' }
  | { kind: 'rotation'; added: Address[]; removed: Address[] }
  | { kind: 'widening'; widenings: string[]; held: string[] };

/** What {@link railsUpdate} weighs an update by, beyond the two files. */
export interface RailsUpdateOptions {
  /**
   * The chain's USDC mint (`resolveChain(cluster).usdcMint`): the one mint an update adds by
   * itself. Null or absent: every added mint is held.
   */
  usdcMint?: string | null;
  /**
   * The keys whose signature makes an update the publisher's: default the keys pinned now. With
   * shipped keys, those.
   */
  trusted?: readonly string[];
}

/** The line a held widening is named by: the difference, then why it is the owner's. */
function heldLine(w: Widening): string {
  return w.held === null ? w.line : `${w.line} (${w.held})`;
}

/** Tell a narrowing, a key rotation and a widening apart (see {@link RailsUpdate}). */
export function railsUpdate(
  old: SignedRailsPayload,
  next: SignedRailsPayload,
  options: RailsUpdateOptions = {},
): RailsUpdate {
  const all = widenings(old, next, options.usdcMint ?? null);
  if (all.length === 0) return { kind: 'narrowing' };
  const trusted = options.trusted ?? old.signers;
  const trustedSigned = next.signers.some((key) => trusted.includes(key));
  const signersDiffer = all[0]?.line === SIGNERS_DIFFER;
  if (trustedSigned && signersDiffer && all.length === 1) {
    return {
      kind: 'rotation',
      added: next.signers.filter((key) => !old.signers.includes(key)),
      removed: old.signers.filter((key) => !next.signers.includes(key)),
    };
  }
  if (!trustedSigned) all.push({ line: 'signed by no key pinned now', held: null });
  const lines = all.map((w) => w.line);
  if (!trustedSigned || signersDiffer) {
    // The keys change with something else, or no trusted key speaks: none of it is the wallet's.
    const why = trustedSigned ? 'with another change in the same version' : null;
    return {
      kind: 'widening',
      widenings: lines,
      held: all.map((w) =>
        w.line === SIGNERS_DIFFER && why !== null ? `${w.line} (${why})` : heldLine(w),
      ),
    };
  }
  return {
    kind: 'widening',
    widenings: lines,
    held: all.filter((w) => w.held !== null).map(heldLine),
  };
}

/**
 * True when `next` is a key rotation of `old`: the signer set changes, a key pinned now signed it,
 * and nothing else widens (see {@link railsUpdate}).
 */
export function isRotation(old: SignedRailsPayload, next: SignedRailsPayload): boolean {
  return railsUpdate(old, next).kind === 'rotation';
}
