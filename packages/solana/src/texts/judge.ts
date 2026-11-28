import { isAddress } from '@solana/kit';
import type { TextEffect } from '../contract.ts';
import { looksLikeTransaction } from '../decode.ts';
import { pinRailsStep } from '../gate/rules.ts';
import type {
  GatePolicy,
  HoldRule,
  PinnedRails,
  TextDecision,
  UnexplainedRule,
} from '../gate/types.ts';
import { railsForOrigin, railsOriginOf } from '../rails/publishers.ts';
import {
  BY_PREFIX_DEFAULT,
  type FieldRule,
  oneOfValues,
  type PrefixThen,
  type RailsPayload,
  type RailsText,
  ruleSeconds,
} from '../rails/schema.ts';
import {
  asciiLower,
  clip,
  hostOf,
  leadOf,
  matchFirstLine,
  parseText,
  SEGMENT_SEPARATOR,
} from './parse.ts';

/**
 * The text gate of `sign-message`: recognise the bytes as one of the pinned rails'
 * `texts[]` and judge it by the entry's field rules and its effect, before any key is touched.
 * Nothing about a counterparty is written here: every first line, field and rule comes from the
 * rails, and the effects are the contract's.
 */

/** The policy fields the text gate reads. */
export type TextPolicy = Pick<GatePolicy, 'payout_wallets' | 'text_allow_effects'>;

export interface JudgeTextInput {
  /** The exact bytes asked to be signed. */
  bytes: Uint8Array;
  /** The signing wallet's base58 address. */
  wallet: string;
  /**
   * The verified rails pinned for the chain. Which of them may judge the text is chosen by origin:
   * see {@link judgeText}.
   */
  rails: readonly PinnedRails[];
  policy: TextPolicy;
  now: Date;
  /** `--keep-trailing-newline`: sign text ending in one newline, judged without it. */
  keepTrailingNewline?: boolean;
  /**
   * `--origin`: the site the text comes from. Given, only the rails whose `origins` list it judge
   * the text, and the text may name no other origin.
   */
  origin?: string;
  /**
   * Told the rails id a text is placed on as soon as a pinned entry is chosen to judge it, before
   * that entry's rules run, so a record of the attempt names its rail whatever the answer. Never
   * told for a text no pinned rails claims. Called inside try/catch: a listener that throws
   * changes no answer.
   */
  onPlaced?: (placed: { rail: string }) => void;
}

/**
 * Seconds a time in a text may run ahead of the wallet's clock (`fresh_s`), so a server clock a
 * little ahead of the agent's does not refuse a text it just made.
 */
export const TEXT_CLOCK_SKEW_S = 60;

/** The field whose time a `max_ttl_s` rule counts from (the rails schema's word). */
export const ISSUED_AT_FIELD = 'Issued At';

/**
 * Which effects are held for the owner whatever their fields say: a merge and a
 * revocation. A held effect is lifted only by the owner listing it in `texts.allow_effects`.
 * The others are allowed once every field passes: `account_change` by what its `by_prefix` rule
 * answers, and any field under `pinned_payout` only toward this wallet or a pinned payout wallet.
 */
export const EFFECT_HELD: Readonly<Record<TextEffect, boolean>> = {
  sign_in: false,
  connect: false,
  entry: false,
  register_wallet: false,
  account_change: false,
  delegation: false,
  revocation: true,
  merge: true,
};

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** An RFC 3339 time (upper-case `T` and `Z`, no leap second) as epoch milliseconds, or null. */
export function parseRfc3339(value: string): number | null {
  const m = RFC3339.exec(value);
  if (m === null) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

// ---------------------------------------------------------------------------------------------
// One field against its rule

interface FieldContext {
  wallet: string;
  payload: RailsPayload;
  policy: TextPolicy;
  /** Epoch milliseconds. */
  now: number;
  /** The text's `Issued At`, when it has one that reads. */
  issuedAt: number | null;
}

type FieldOutcome =
  | { kind: 'pass' }
  | { kind: 'refuse'; why: string }
  /** An address that is neither this wallet nor a pinned payout wallet. */
  | { kind: 'payout'; address: string }
  /** A `by_prefix` answer of `hold` (the matched prefix, or null for no match). */
  | { kind: 'held'; prefix: string | null };

const PASS: FieldOutcome = { kind: 'pass' };

function refuse(why: string): FieldOutcome {
  return { kind: 'refuse', why };
}

function isPinnedPayout(address: string, ctx: FieldContext): boolean {
  return address === ctx.wallet || ctx.policy.payout_wallets.includes(address);
}

/** An absolute URL on one of `origins`: the origin as written, then a path, query or fragment. */
function isOriginUrl(value: string, origins: readonly string[]): boolean {
  if (/\s/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || !origins.includes(url.origin)) return false;
  if (!value.startsWith(url.origin)) return false;
  const next = value.charAt(url.origin.length);
  return next === '' || next === '/' || next === '?' || next === '#';
}

function judgeField(rule: FieldRule, value: string, ctx: FieldContext): FieldOutcome {
  if (typeof rule !== 'string') {
    const match = rule.by_prefix.find((p) => value.startsWith(p.prefix));
    const answer: PrefixThen = match?.then ?? BY_PREFIX_DEFAULT;
    if (answer === 'allow') return PASS;
    if (answer === 'hold') return { kind: 'held', prefix: match?.prefix ?? null };
    const after = value.slice(match?.prefix.length ?? 0);
    const space = after.indexOf(' ');
    const address = space < 0 ? after : after.slice(0, space);
    if (!isAddress(address)) return { kind: 'held', prefix: match?.prefix ?? null };
    return isPinnedPayout(address, ctx) ? PASS : { kind: 'payout', address };
  }
  switch (rule) {
    case 'any':
      return PASS;
    case 'self':
      return value === ctx.wallet ? PASS : refuse('is not this wallet');
    case 'not_self':
      if (!isAddress(value)) return refuse('is not a Solana address');
      return value === ctx.wallet ? refuse('is this wallet, which it may not be') : PASS;
    case 'origin_host':
      return ctx.payload.origins.some((o) => hostOf(o) === asciiLower(value))
        ? PASS
        : refuse("is not the host of the rails' origins");
    case 'origin_url':
      return isOriginUrl(value, ctx.payload.origins)
        ? PASS
        : refuse("is not a URL on the rails' origins");
    case 'cluster':
      return value === ctx.payload.cluster ? PASS : refuse(`is not ${ctx.payload.cluster}`);
    case 'pinned_payout':
      if (!isAddress(value)) return refuse('is not a Solana address');
      return isPinnedPayout(value, ctx) ? PASS : { kind: 'payout', address: value };
  }
  const alternatives = oneOfValues(rule);
  if (alternatives !== null) {
    return alternatives.includes(value) ? PASS : refuse(`is not one of ${alternatives.join(', ')}`);
  }
  const seconds = ruleSeconds(rule);
  if (seconds === null) return refuse(`has a rule this wallet does not know (${rule})`);
  const at = parseRfc3339(value);
  if (at === null) return refuse('is not an RFC 3339 time');
  if (seconds.kind === 'fresh_s') {
    if (at > ctx.now + TEXT_CLOCK_SKEW_S * 1000) return refuse('is ahead of the clock');
    if (at < ctx.now - seconds.seconds * 1000) {
      return refuse(`is more than ${seconds.seconds} s old`);
    }
    return PASS;
  }
  if (at <= ctx.now) return refuse('has passed');
  const from = ctx.issuedAt ?? ctx.now;
  if (at > from + seconds.seconds * 1000) {
    return refuse(
      `is more than ${seconds.seconds} s after ${ctx.issuedAt === null ? 'now' : ISSUED_AT_FIELD}`,
    );
  }
  return PASS;
}

// ---------------------------------------------------------------------------------------------
// The text gate

function unexplained(rule: UnexplainedRule, why: string): TextDecision {
  return { kind: 'unexplained', rule, why };
}

interface Found {
  payload: RailsPayload;
  entry: RailsText;
  /** The origin the first line's host stood for, or '' when it names none. */
  origin: string;
}

/** The entry that judges the text, or the decision when none may. */
type Choice = { kind: 'found'; found: Found } | { kind: 'none'; decision: TextDecision };

/**
 * Every value of the fields `names` lists, read loosely (each `<Name>: <value>` line, or segment,
 * after the first), so a text whose fields are out of place still says which origin it names.
 */
function looseValues(text: string, entry: RailsText, names: ReadonlySet<string>): string[] {
  const items =
    entry.shape === 'lines' ? text.split('\n').slice(1) : text.split(SEGMENT_SEPARATOR).slice(1);
  const values: string[] = [];
  for (const item of items) {
    const sep = item.indexOf(': ');
    if (sep > 0 && names.has(item.slice(0, sep))) values.push(item.slice(sep + 2));
  }
  return values;
}

/**
 * The origins a text names when laid over `entry`: the one its first line's host stands for, the
 * origin of each `origin_url` field and each `origin_host` field's host (as the payload's origin
 * of that host, else as `https://<host>`).
 */
export function namedOrigins(text: string, entry: RailsText, payload: RailsPayload): string[] {
  const named = new Set<string>();
  const lead = matchFirstLine(entry, payload.origins, leadOf(text, entry.shape));
  if (lead !== null && lead !== '') named.add(lead);
  const byRule = (rule: FieldRule) =>
    new Set(
      Object.entries(entry.fields)
        .filter(([, r]) => r === rule)
        .map(([name]) => name),
    );
  for (const value of looseValues(text, entry, byRule('origin_url'))) {
    try {
      const { origin } = new URL(value.trim());
      if (origin !== 'null') named.add(origin);
    } catch {
      // Not a URL: its rule refuses it; it names nothing.
    }
  }
  for (const value of looseValues(text, entry, byRule('origin_host'))) {
    const host = asciiLower(value.trim());
    if (host === '') continue;
    named.add(payload.origins.find((o) => hostOf(o) === host) ?? `https://${host}`);
  }
  return [...named];
}

function entryOf(text: string, payload: RailsPayload): Found | null {
  for (const entry of payload.texts) {
    const origin = matchFirstLine(entry, payload.origins, leadOf(text, entry.shape));
    if (origin !== null) return { payload, entry, origin };
  }
  return null;
}

/** How the pinned rails read a text: each file's first entry that claims it, and the rest. */
interface Reading {
  /**
   * Per rails file, its first entry whose first line matches and under which the text names one
   * of the file's origins.
   */
  claims: Found[];
  /** A first-line match under which the text names no origin at all. */
  unnamed: Found | null;
  /** An origin a first-line match names that is none of its own file's. */
  elsewhere: string | undefined;
}

function readText(text: string, rails: readonly PinnedRails[]): Reading {
  const reading: Reading = { claims: [], unnamed: null, elsewhere: undefined };
  for (const { payload } of rails) {
    for (const entry of payload.texts) {
      const origin = matchFirstLine(entry, payload.origins, leadOf(text, entry.shape));
      if (origin === null) continue;
      const named = namedOrigins(text, entry, payload);
      if (named.some((o) => payload.origins.includes(o))) {
        reading.claims.push({ payload, entry, origin });
        break;
      }
      if (named.length === 0) reading.unnamed ??= { payload, entry, origin };
      else reading.elsewhere ??= named[0];
    }
  }
  return reading;
}

/**
 * Which pinned entry judges the text. A rails file *claims* a text when one of its
 * entries' first line matches and the text, laid over that entry, names one of the file's origins.
 *
 * - With `--origin`: only the rails whose origins list it judge, by their first entry whose first
 *   line matches; nothing pinned for the origin is exit 6 `no_rails`, naming whose step it is to
 *   pin it (`pinRailsStep`: no command). A text another pinned file claims is that file's, never
 *   the asserted origin's (exit 4 `assertion_mismatch`), so no file relabels another site's text.
 * - Without one: the one file that claims it judges it. None claiming it: exit 6 `no_rails` when it
 *   names an origin nothing pinned lists, `origin_needed` when it names none, `text_unrecognised`
 *   otherwise; two files claiming it is `origin_needed` too.
 */
function chooseEntry(text: string, input: JudgeTextInput): Choice {
  const lead = clip(leadOf(text, 'lines'));
  const reading = readText(text, input.rails);
  if (input.origin !== undefined) {
    const asserted = railsOriginOf(input.origin) ?? input.origin;
    const selected = railsForOrigin(asserted, input.rails);
    if (selected.length === 0) {
      return none(
        'no_rails',
        `no rails are pinned for ${asserted} on this chain: ${pinRailsStep()}`,
      );
    }
    if (selected.length > 1) {
      return none(
        'text_unrecognised',
        `${selected.map((r) => r.payload.id).join(' and ')} are all pinned for ${asserted}, which only one rails file may speak for: keep one of them`,
      );
    }
    const other = reading.claims.find((c) => !selected.some((r) => r.payload === c.payload));
    if (other !== undefined) {
      return {
        kind: 'none',
        decision: {
          kind: 'refuse',
          rule: 'assertion_mismatch',
          why: `the text is the ${other.payload.id} text ${other.entry.id} (it names ${namedOrigins(text, other.entry, other.payload).join(', ')}), not one of --origin ${asserted}`,
        },
      };
    }
    for (const { payload } of selected) {
      const found = entryOf(text, payload);
      if (found !== null) return { kind: 'found', found };
    }
    return none(
      'text_unrecognised',
      `the rails pinned for ${asserted} (${selected.map((r) => r.payload.id).join(', ')}) name no text whose first line is "${lead}"${NEWER_FETCHED}`,
    );
  }
  const [claim, second] = reading.claims;
  if (claim !== undefined && second === undefined) return { kind: 'found', found: claim };
  if (claim !== undefined && second !== undefined) {
    return none(
      'origin_needed',
      `the ${claim.payload.id} and ${second.payload.id} rails both name this text: pass --origin <the site's origin>`,
    );
  }
  if (reading.elsewhere !== undefined) {
    const site = reading.elsewhere;
    return railsForOrigin(site, input.rails).length === 0
      ? none(
          'no_rails',
          `no rails are pinned for ${site}, which the text names, on this chain: ${pinRailsStep()}`,
        )
      : none(
          'text_unrecognised',
          `the text names ${site}, whose pinned rails name no text whose first line is "${lead}"${NEWER_FETCHED}`,
        );
  }
  if (reading.unnamed !== null) {
    const { payload, entry } = reading.unnamed;
    return none(
      'origin_needed',
      `the text names no origin, so the ${payload.id} text ${entry.id} cannot claim it: pass --origin <the site's origin>`,
    );
  }
  return none(
    'text_unrecognised',
    input.rails.length === 0
      ? "no rails are pinned on this chain, so no text is recognised: pass --origin <the site's " +
          'origin>, and the rails of a publisher agentpay ships or the policy lists are pinned on ' +
          'first use'
      : `no pinned rails names the first line "${lead}"${NEWER_FETCHED}; a text from another ` +
          "site needs --origin <the site's origin>",
  );
}

/**
 * What a `text_unrecognised` refusal says of a newer file: the signing
 * operation fetched the site's rails again before answering, so it names no command to run.
 */
const NEWER_FETCHED =
  ', and a newer rails file from the site would have been fetched on its own if it had one';

function none(rule: UnexplainedRule, why: string): Choice {
  return { kind: 'none', decision: unexplained(rule, why) };
}

/**
 * Judge text bytes for `sign-message`, in this order: transaction bytes are exit 6
 * `transaction_as_text`; bytes that are not UTF-8, or longer than the entry's `max_bytes`, exit 6
 * `text_unreadable`; a trailing newline exit 2 `trailing_newline` unless kept; no entry that may
 * judge the text (see {@link chooseEntry}) exit 6 `no_rails` (naming the owner's step, no command),
 * `origin_needed` or `text_unrecognised` (naming no command: a newer file is fetched on its own);
 * a text naming another origin than `--origin` exit 4 `assertion_mismatch`; a field out of place or
 * failing its rule exit 4 `text_field`. A text that passes is allowed, or held (exit 5
 * `control_text`) when it points a payout at a wallet the policy does not pin, or when its effect
 * or its `by_prefix` rule holds it and the owner has not listed the effect in
 * `texts.allow_effects`.
 */
export function judgeText(input: JudgeTextInput): TextDecision {
  const { bytes } = input;
  if (looksLikeTransaction(bytes)) {
    return unexplained(
      'transaction_as_text',
      'the bytes are a Solana transaction, which sign-message never signs: use sign-transaction',
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return unexplained('text_unreadable', 'the bytes are not valid UTF-8 text');
  }
  const trailing = text.endsWith('\n');
  const body = trailing ? text.slice(0, -1) : text;
  const choice = chooseEntry(body, input);
  const found = choice.kind === 'found' ? choice.found : null;
  if (found !== null && input.onPlaced !== undefined) {
    try {
      const told: unknown = input.onPlaced({ rail: found.payload.id });
      if (told instanceof Promise) told.catch(() => {});
    } catch {
      // A listener's failure is never the gate's.
    }
  }
  if (found !== null && bytes.length > found.entry.max_bytes) {
    return unexplained(
      'text_unreadable',
      `the text is ${bytes.length} bytes, over the ${found.entry.max_bytes} its entry ${found.payload.id} ${found.entry.id} allows`,
    );
  }
  if (trailing && input.keepTrailingNewline !== true) {
    return {
      kind: 'usage',
      rule: 'trailing_newline',
      why: 'the text ends in a newline: pass --keep-trailing-newline to sign those exact bytes',
    };
  }
  if (choice.kind === 'none') return choice.decision;
  const decision = judgeEntry(body, choice.found, input);
  if (input.origin === undefined || (decision.kind !== 'allow' && decision.kind !== 'hold')) {
    return decision;
  }
  // Every field passed its rule, so what it names is one of the rails' origins: it must be the
  // asserted one, not another origin of the same rails.
  const asserted = railsOriginOf(input.origin) ?? input.origin;
  const { payload, entry } = choice.found;
  const other = namedOrigins(body, entry, payload).find((o) => o !== asserted);
  if (other !== undefined) {
    return {
      kind: 'refuse',
      rule: 'assertion_mismatch',
      why: `the ${payload.id} text ${entry.id} names ${other}, not the --origin ${asserted}`,
    };
  }
  return decision;
}

function judgeEntry(body: string, found: Found, input: JudgeTextInput): TextDecision {
  const { payload, entry } = found;
  const label = `the ${payload.id} text ${entry.id}`;
  const parsed = parseText(body, entry);
  if (!parsed.ok) return { kind: 'refuse', rule: 'text_field', why: `${label}: ${parsed.why}` };

  const issuedAtValue = parsed.values.get(ISSUED_AT_FIELD);
  const ctx: FieldContext = {
    wallet: input.wallet,
    payload,
    policy: input.policy,
    now: input.now.getTime(),
    issuedAt: issuedAtValue === undefined ? null : parseRfc3339(issuedAtValue),
  };
  const payouts: { field: string; address: string }[] = [];
  const heldBy: { field: string; prefix: string | null }[] = [];
  for (const [field, rule] of Object.entries(entry.fields)) {
    const value = parsed.values.get(field);
    if (value === undefined) continue;
    const outcome = judgeField(rule, value, ctx);
    if (outcome.kind === 'refuse') {
      return { kind: 'refuse', rule: 'text_field', why: `${label}: ${field} ${outcome.why}` };
    }
    if (outcome.kind === 'payout') payouts.push({ field, address: outcome.address });
    if (outcome.kind === 'held') heldBy.push({ field, prefix: outcome.prefix });
  }

  const effect = entry.effect;
  const lifted = input.policy.text_allow_effects.includes(effect);
  // The owner's step first (each field named, and whose the file is), why after.
  const steps: string[] = [];
  const reasons: string[] = [];
  if (!lifted && (EFFECT_HELD[effect] || heldBy.length > 0)) {
    steps.push(`add "${effect}" to the policy's texts.allow_effects`);
    reasons.push(
      EFFECT_HELD[effect]
        ? `is a ${effect}, which is held for the owner`
        : heldBy
            .map(
              (h) =>
                `has a ${h.field} its rails hold for the owner ("${clip(parsed.values.get(h.field) ?? '')}")`,
            )
            .join(' and '),
    );
  }
  for (const p of payouts) {
    steps.push(`add ${p.address} to the policy's payout_wallets`);
    reasons.push(
      `points ${p.field} at ${p.address}, neither this wallet nor a payout wallet the policy pins`,
    );
  }
  if (reasons.length > 0) {
    const rule: HoldRule = 'control_text';
    return {
      kind: 'hold',
      rule,
      why:
        `${label} is held for the wallet's owner, whose step is to ${steps.join(' and ')} to ` +
        `allow it (the policy file is the wallet owner's to change): it ${reasons.join('; and it ')}`,
      intent: {
        rail: payload.id,
        counterparty: payouts[0]?.address ?? (found.origin || (payload.origins[0] ?? payload.id)),
      },
    };
  }
  return { kind: 'allow', rail: payload.id, text: entry.id, effect };
}
