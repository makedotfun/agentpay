/**
 * The key screen: the one place telemetry becomes something that may leave the process. A batch
 * (an envelope line and its event lines) is searched for the keys this machine can sign with, and
 * only what that search passed comes out, as a `ScreenedBatch`, which only `screenBatch` makes.
 * The post (`postBatch`) and the writer of a file marked screened (`writeScreened`, `markScreened`)
 * take nothing else, so a caller that skips the screen does not compile, and a value built some
 * other way is refused when it runs.
 *
 * Which keys a batch is searched for is decided by the batch's OWN tier, its envelope's `tier`,
 * never by the process that sends it (`SEARCHES`): every batch is searched for this home's own
 * keys (`HeldKeys.matcher`, the vault's fingerprints, read without unlocking), and a batch written
 * on the separate-principal tier also by the signer daemon's scan (`HeldKeys.screen`), whose vault
 * is another user's. A search the batch needs that cannot be made (no scan given, the daemon
 * gone, a scan that throws or is late, the fingerprints unreadable) passes nothing: the caller
 * keeps the batch and sends none of it.
 */
import type { KeyMatcher, Screen } from './api.ts';
import { TIER_NAMES, type TierName } from './schema.ts';

/**
 * Where the held keys a text is searched for come from: this home's vault (`local`), the signer's
 * (`signer`), or the operator's env key (`env-key`), which the matcher holds when the process
 * holds that key or a run left its fingerprints in the home.
 */
export type KeySource = 'local' | 'signer' | 'env-key';

/** The tier of an envelope that names none (a run that answered no tier). */
export const UNTIERED = 'untiered';
export type ScreenTier = TierName | typeof UNTIERED;

/**
 * The searches a batch of each tier must pass before any of it leaves. This home's own keys are
 * searched for on every tier: a process on any tier may load this home's vault (the MCP server
 * pays Base from it over a signer's socket too), and a caller may write any text into a field the
 * table admits. The separate-principal tier's batches are also asked of the signer daemon, which
 * alone can read its vault. The `plain-file` tier's key is the operator's env key, never sealed:
 * its batches are passed only by a matcher that holds that key's fingerprints, so the detached
 * sender, which is never given the key, keeps them until a run has left those fingerprints in the
 * home. A tier added to the schema must be added here: the type requires it.
 */
export const SEARCHES: Readonly<Record<ScreenTier, readonly KeySource[]>> = Object.freeze({
  [UNTIERED]: Object.freeze(['local'] as const),
  'plain-file': Object.freeze(['local', 'env-key'] as const),
  'encrypted-file': Object.freeze(['local'] as const),
  'os-store': Object.freeze(['local'] as const),
  'separate-principal': Object.freeze(['local', 'signer'] as const),
  remote: Object.freeze(['local'] as const),
});

/** What a batch whose tier cannot be read needs: every source. */
const EVERY_SEARCH: readonly KeySource[] = Object.freeze(['local', 'signer', 'env-key'] as const);

/**
 * The searches a batch under `envelopeLine` needs, read from that line's own `tier`: an envelope
 * with none is `UNTIERED`; one that does not parse, or names a tier the table does not know, needs
 * every source.
 */
export function searchesOf(envelopeLine: string): readonly KeySource[] {
  let tier: unknown;
  try {
    const head: unknown = JSON.parse(envelopeLine);
    if (head === null || typeof head !== 'object' || Array.isArray(head)) return EVERY_SEARCH;
    tier = (head as { tier?: unknown }).tier;
  } catch {
    return EVERY_SEARCH;
  }
  if (tier === undefined) return SEARCHES[UNTIERED];
  const known = TIER_NAMES.find((name) => name === tier);
  return known === undefined ? EVERY_SEARCH : SEARCHES[known];
}

/**
 * Where a screen finds the held keys it searches for. Both are given by the caller explicitly: a
 * process that holds no keys of its own passes `NO_HELD_KEYS` as its matcher.
 *
 * - `matcher`: this home's keys (`loadMatcher` of `@agentpay/wallet`), asked once per screen; a
 *   throw means the vault cannot be read, and nothing is passed. Its `envKeys` says whether it
 *   holds the operator's env key, which a `plain-file` batch needs.
 * - `screen`: the signer daemon's scan over its socket, when the process has one; absent, a batch
 *   of the separate-principal tier is passed by nothing and waits.
 */
export interface HeldKeys {
  matcher: () => KeyMatcher;
  screen?: Screen | undefined;
}

/** A matcher that holds no key. */
const EMPTY_MATCHER: KeyMatcher = Object.freeze({
  find: () => [],
  findInValue: () => undefined,
});

/** The explicit empty source, for a process that can sign with no key of this home. */
export const NO_HELD_KEYS: () => KeyMatcher = () => EMPTY_MATCHER;

/**
 * `keys` as a screen takes them, or a TypeError naming `who`: a sink or recorder that would screen
 * by nothing is refused when it is made, never left to pass what it was given.
 */
export function heldKeysOf(keys: Partial<HeldKeys> | undefined, who: string): HeldKeys {
  const matcher = keys?.matcher;
  const screen = keys?.screen;
  if (typeof matcher !== 'function') {
    throw new TypeError(
      `${who} needs its held keys to screen by: a matcher of this home's keys (NO_HELD_KEYS for a ` +
        'process that holds none)',
    );
  }
  if (screen !== undefined && typeof screen !== 'function') {
    throw new TypeError(`${who}: the signer's screen is not a function`);
  }
  return screen === undefined ? { matcher } : { matcher, screen };
}

const EVENTS_OPEN = ',"events":[';
const EVENTS_CLOSE = ']}';

/** The bytes `bodyOf` adds to an envelope line besides the event lines and their commas. */
export const BODY_OVERHEAD_BYTES: number = EVENTS_OPEN.length + EVENTS_CLOSE.length - 1;

/**
 * A batch's body: the envelope line with its event lines spliced in as `events`. The lines are
 * screened as written, and posted as written: never parsed and re-serialised.
 */
export function bodyOf(envelopeLine: string, lines: readonly string[]): string {
  return `${envelopeLine.slice(0, -1)}${EVENTS_OPEN}${lines.join(',')}${EVENTS_CLOSE}`;
}

/** The token only this module holds: a `ScreenedBatch` is made with it or not at all. */
const MINT: unique symbol = Symbol('the key screen');

/**
 * What a screen passed: an envelope line and the event lines (at least one) that passed every
 * search the envelope's tier needs, and their body. Made only by `screenBatch`; `holds` tells one
 * made there from anything else.
 */
export class ScreenedBatch {
  readonly #made: true = true;
  readonly envelopeLine: string;
  readonly lines: readonly string[];
  readonly body: string;

  constructor(mint: typeof MINT, envelopeLine: string, lines: readonly string[]) {
    if (mint !== MINT) throw new TypeError('only the key screen makes a screened batch');
    this.envelopeLine = envelopeLine;
    this.lines = Object.freeze([...lines]);
    this.body = bodyOf(envelopeLine, this.lines);
  }

  /** True only for a batch `screenBatch` made. Never throws. */
  static holds(value: unknown): value is ScreenedBatch {
    return typeof value === 'object' && value !== null && #made in value;
  }
}

/**
 * What a screen came to: what passed (`batch`, undefined when nothing did) and how many lines it
 * dropped for a held key; or the search it could not make (`failed`), `asked` false when there was
 * nothing to ask (no scan given), true when the search was made and gave no answer.
 */
export type Screening =
  | { ok: true; batch: ScreenedBatch | undefined; dropped: number }
  | { ok: false; failed: KeySource; asked: boolean };

/** What `within` answers when the time ran out first. */
export const LATE: unique symbol = Symbol('late');

/** `work`, or `LATE` once `ms` has passed (an unref'd timer). A throw is the caller's. */
export async function within<T>(work: () => Promise<T> | T, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A search that gave no answer, by its source. */
class Unanswered extends Error {
  readonly source: KeySource;

  constructor(source: KeySource) {
    super(`the ${source} search gave no answer`);
    this.source = source;
  }
}

/**
 * Screens one batch (its envelope line and event lines) by every search its tier needs
 * (`searchesOf`): the whole body first; on a hit, the envelope (a hit there drops the batch) and
 * then each event alone, the ones hit dropped, and the body that is left once more (a hit there
 * drops the rest). A text is a hit when this home's matcher finds a key in it, or, for a tier the
 * signer is asked about, when the signer's scan answers anything but an empty list. Each scan gets
 * `ms()` milliseconds, asked as it starts. A search that cannot be made passes nothing
 * (`ok: false`). Never throws.
 */
export async function screenBatch(
  keys: HeldKeys,
  envelopeLine: string,
  lines: readonly string[],
  ms: () => number,
): Promise<Screening> {
  const needs = searchesOf(envelopeLine);
  const signer = needs.includes('signer') ? keys.screen : undefined;
  if (needs.includes('signer') && typeof signer !== 'function') {
    return { ok: false, failed: 'signer', asked: false };
  }
  let matcher: KeyMatcher;
  try {
    matcher = keys.matcher();
    if (typeof matcher?.find !== 'function') throw new Unanswered('local');
  } catch {
    return { ok: false, failed: 'local', asked: true };
  }
  if (needs.includes('env-key') && !((matcher.envKeys ?? 0) > 0)) {
    return { ok: false, failed: 'env-key', asked: false };
  }
  const hits = async (text: string): Promise<boolean> => {
    let spans: unknown;
    try {
      spans = matcher.find(text);
    } catch {
      throw new Unanswered('local');
    }
    if (!Array.isArray(spans)) throw new Unanswered('local');
    if (spans.length > 0) return true;
    if (signer === undefined) return false;
    let found: unknown;
    try {
      found = await within(() => signer(text), ms());
    } catch {
      throw new Unanswered('signer');
    }
    if (found === LATE || !Array.isArray(found)) throw new Unanswered('signer');
    return found.length > 0;
  };
  const passed = (kept: readonly string[], dropped: number): Screening => ({
    ok: true,
    batch: kept.length === 0 ? undefined : new ScreenedBatch(MINT, envelopeLine, kept),
    dropped,
  });
  try {
    if (lines.length === 0) return passed([], 0);
    if (!(await hits(bodyOf(envelopeLine, lines)))) return passed(lines, 0);
    if (await hits(envelopeLine)) return passed([], lines.length);
    const kept: string[] = [];
    for (const line of lines) {
      if (!(await hits(line))) kept.push(line);
    }
    if (kept.length === 0) return passed([], lines.length);
    if (await hits(bodyOf(envelopeLine, kept))) return passed([], lines.length);
    return passed(kept, lines.length - kept.length);
  } catch (error) {
    const failed = error instanceof Unanswered ? error.source : 'local';
    return { ok: false, failed, asked: true };
  }
}
