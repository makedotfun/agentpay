import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INVARIANTS_FILE } from './summary.ts';

/** A surface's verdict: pass, fail, or skip with a reason the agent can act on. */
export type Status = 'pass' | 'fail' | 'skip';

export interface Hint {
  match: RegExp;
  text: string;
}

/** The tests a passing TAP stream skipped inline (node:test's `{ skip }`, `t.skip()`). */
export interface InlineSkips {
  /** The TAP summary's count (`# skip N`, node:test's `# skipped N`), at least `tests.length`. */
  count: number;
  /** Each skipped test, `name (reason)` or the bare name, in TAP order, de-duplicated. */
  tests: string[];
}

export interface Outcome {
  status: Status;
  reason: string | null;
  /** Set on a pass whose TAP skipped tests inline: a required surface fails on it. */
  skipped?: InlineSkips;
  /**
   * Set on a pass whose TAP failed tests marked TODO (`not ok … # TODO`), each `name (reason)` or
   * the bare name: node:test exits 0 on them, so a required surface fails on it.
   */
  todo?: string[];
}

export interface ClassifyInput {
  name: string;
  /** Exit code of the first command that failed, or of the last one when all exited 0. */
  code: number | null;
  signal?: NodeJS.Signals | null;
  /** Everything the surface's commands printed. */
  out: string;
  /** Set when the orchestrator killed the surface at its deadline. */
  timedOutMs?: number;
  tapZeroSkip?: string;
  hints?: readonly Hint[];
}

/** A skip line a surface prints: `SKIP: <reason>`, or the `# SKIP: <reason>` TAP diagnostic. */
export const SKIP_RE: RegExp = /^(?:# )?SKIP: (.+)$/m;
const BARE_SKIP_RE = /^(?:# )?SKIP:\s*$/m;
/** A TAP stream that ran nothing: node:test's `# tests 0`, or a bare `1..0` plan. */
const TAP_ZERO_RE = /^(?:# tests 0|1\.\.0)\s*$/m;
const NOT_OK_RE = /^\s*not ok \d+ - (.+)$/gm;
/** A test's `# SKIP [reason]` directive; a `#` inside a node:test name comes out as `\#`. */
const SKIP_DIRECTIVE_RE = /^[ \t]*ok \d+ - (.*?)[ \t]*(?<!\\)# SKIP\b:?[ \t]*(.*)$/gim;
/** The TAP stream's closing count: `# skip N`, or node:test's `# skipped N`. */
const SKIP_COUNT_RE = /^# skip(?:ped)? (\d+)[ \t]*$/gm;
/** A failed test's `# TODO [reason]` directive, at any depth, `\#` in a name escaped as for SKIP. */
const TODO_FAILURE_RE = /^[ \t]*not ok \d+ - (.*?)[ \t]*(?<!\\)# TODO\b:?[ \t]*(.*)$/gim;
const NAME_LIMIT = 400;

/** The names of every `not ok` line, TAP directives and timings stripped, de-duplicated. */
export function failingNames(out: string): string[] {
  const names = new Set<string>();
  for (const m of out.matchAll(NOT_OK_RE)) {
    const line = m[1] ?? '';
    if (/\s#\s*TODO\b/i.test(line)) continue; // it did not fail the exit: todoFailures names it
    const name = line.replace(/\s+#\s*(?:SKIP|TODO|time=).*$/i, '').trim();
    if (name) names.add(name);
  }
  return [...names];
}

/**
 * The tests a TAP stream skipped inline, or null when it skipped none: every `ok … # SKIP` line
 * at any depth, counted against each stream's closing `# skip(ped) N`, whichever is larger.
 */
export function inlineSkips(out: string): InlineSkips | null {
  const tests = new Set<string>();
  for (const m of out.matchAll(SKIP_DIRECTIVE_RE)) {
    const name = (m[1] ?? '').trim();
    const why = (m[2] ?? '').trim();
    tests.add(why ? `${name} (${why})` : name);
  }
  let counted = 0;
  for (const m of out.matchAll(SKIP_COUNT_RE)) counted += Number(m[1]);
  const count = Math.max(counted, tests.size);
  return count > 0 ? { count, tests: [...tests] } : null;
}

/**
 * Every test a TAP stream failed under a TODO directive (`not ok … # TODO [reason]`), at any depth,
 * `name (reason)` or the bare name, de-duplicated. A todo that passed (`ok … # TODO`, which is how
 * the unit surface reports a vitest `todo`) hides no failure, so it is not one.
 */
export function todoFailures(out: string): string[] {
  const tests = new Set<string>();
  for (const m of out.matchAll(TODO_FAILURE_RE)) {
    const name = (m[1] ?? '').trim();
    const why = (m[2] ?? '').trim();
    tests.add(why ? `${name} (${why})` : name);
  }
  return [...tests];
}

/**
 * The verdict for one surface. A skip counts only when every command exited 0 and printed a
 * reason; a reasonless `SKIP:` is a fail. A TAP stream that ran zero tests is the surface's
 * `tapZeroSkip`. A fail quotes the `not ok` names, so the summary line alone points at the test.
 * A pass that skipped tests inline, or failed tests marked TODO, stays a pass, its reason naming
 * them, with `skipped` or `todo` set.
 */
export function classify(input: ClassifyInput): Outcome {
  const { name, code, out } = input;
  const exitedZero = code === 0 && !input.signal && input.timedOutMs === undefined;
  if (exitedZero) {
    const skip = SKIP_RE.exec(out)?.[1]?.trim();
    if (skip) return { status: 'skip', reason: skip };
    if (skip !== undefined || BARE_SKIP_RE.test(out)) {
      return { status: 'fail', reason: `skip without a reason (see ${name}.log)` };
    }
  }
  if (input.tapZeroSkip && input.timedOutMs === undefined && TAP_ZERO_RE.test(out)) {
    return { status: 'skip', reason: input.tapZeroSkip };
  }
  if (exitedZero) {
    const skipped = inlineSkips(out);
    const todo = todoFailures(out);
    if (!skipped && !todo.length) return { status: 'pass', reason: null };
    const left = unproven(skipped, todo);
    return { status: 'pass', reason: unprovenReason(left), ...left };
  }

  let reason: string;
  if (input.timedOutMs !== undefined) {
    reason = `timed out after ${Math.round(input.timedOutMs / 1000)}s (see ${name}.log)`;
  } else if (input.signal) {
    reason = `killed by ${input.signal} (see ${name}.log)`;
  } else {
    reason = `exit code ${code} (see ${name}.log)`;
  }
  const names = failingNames(out);
  if (names.length) reason += ` — failing: ${clip(names.join('; '), NAME_LIMIT)}`;
  const hint = input.hints?.find((h) => h.match.test(out));
  if (hint) reason += ` — ${hint.text}`;
  return { status: 'fail', reason };
}

/**
 * A required surface's verdict, and its `name (reason)` entry for REQUIRED SKIPPED (a test that
 * failed under TODO counts there with the skips: the surface proved less than it runs).
 */
export interface RequiredVerdict {
  outcome: Outcome;
  /** Null when the surface proved all it runs. */
  missed: string | null;
}

/**
 * The verdict once the surface is required: a skip, or a pass that skipped tests inline or failed
 * tests marked TODO, proved nothing or only part of it, so it fails, naming why or those tests.
 */
export function requireOutcome(name: string, outcome: Outcome): RequiredVerdict {
  if (outcome.status === 'skip') {
    return {
      outcome: { status: 'fail', reason: `required surface skipped: ${outcome.reason}` },
      missed: `${name} (${outcome.reason})`,
    };
  }
  if (outcome.status === 'pass' && (outcome.skipped || outcome.todo?.length)) {
    const left = unproven(outcome.skipped, outcome.todo);
    const why = unprovenReason(left);
    return {
      outcome: { status: 'fail', reason: `required surface ${why}`, ...left },
      missed: `${name} (${why})`,
    };
  }
  return { outcome, missed: null };
}

/**
 * The surfaces that check custody over every block they mine (`checkCustody`), each merging its
 * check into `<run>/invariants.json`, in run order.
 */
export const CUSTODY_SURFACES: readonly string[] = [
  'sdk-pay',
  'channel',
  'metric',
  'negative-pay',
  'negative-channel',
  'relay',
  'mcp',
];

/**
 * The verdict once a custody surface's pass is held to `<run>/invariants.json`: a pass that merged
 * no check of its own at or after `since` (the ISO time it started) never proved custody, and a
 * violation the run gates on could have gone elsewhere, so it fails. Any other verdict, and any
 * other surface, stands.
 */
export function custodyOutcome(
  run: string,
  name: string,
  outcome: Outcome,
  since: string,
): Outcome {
  if (outcome.status !== 'pass' || !CUSTODY_SURFACES.includes(name)) return outcome;
  const missing = uncheckedCustody(run, name, since);
  if (!missing) return outcome;
  const reason = `passed without a custody check: ${missing}`;
  return {
    ...outcome,
    status: 'fail',
    reason: outcome.reason ? `${reason}; ${outcome.reason}` : reason,
  };
}

/** Why `<run>/invariants.json` holds no check by `name` from `since` on, or null when it does. */
function uncheckedCustody(run: string, name: string, since: string): string | null {
  const file = join(run, INVARIANTS_FILE);
  if (!existsSync(file)) return `no ${INVARIANTS_FILE} in the run dir`;
  let checks: unknown;
  try {
    checks = (JSON.parse(readFileSync(file, 'utf8')) as { checks?: unknown } | null)?.checks;
  } catch {
    return `${INVARIANTS_FILE} is not valid JSON`;
  }
  const own =
    Array.isArray(checks) &&
    checks.some(
      (c: { surface?: unknown; checkedAt?: unknown } | null) =>
        c?.surface === name && typeof c.checkedAt === 'string' && c.checkedAt >= since,
    );
  return own ? null : `${INVARIANTS_FILE} holds none by ${name} from this pass`;
}

/** One summary line: `PASS name (1234ms)`, `SKIP name (5ms): reason`, `FAIL name (9ms): reason`. */
export function formatLine(name: string, outcome: Outcome, ms: number): string {
  const head = `${outcome.status.toUpperCase()} ${name} (${ms}ms)`;
  return outcome.reason ? `${head}: ${outcome.reason}` : head;
}

/**
 * What a pass left unproven: `skipped 2 tests inline: a (why); b — failed 1 test marked TODO: c`.
 */
export function unprovenReason(unproven: Pick<Outcome, 'skipped' | 'todo'>): string {
  const parts = unproven.skipped ? [skippedReason(unproven.skipped)] : [];
  if (unproven.todo?.length) parts.push(todoReason(unproven.todo));
  return parts.join(' — ');
}

/** The `skipped` and `todo` fields of an outcome, each only when it holds a test. */
function unproven(
  skipped: InlineSkips | null | undefined,
  todo: string[] | undefined,
): Pick<Outcome, 'skipped' | 'todo'> {
  return { ...(skipped ? { skipped } : {}), ...(todo?.length ? { todo } : {}) };
}

/** `failed 2 tests marked TODO: a (why); b`. */
function todoReason(todo: readonly string[]): string {
  const head = `failed ${todo.length} test${todo.length === 1 ? '' : 's'} marked TODO`;
  return `${head}: ${clip(todo.join('; '), NAME_LIMIT)}`;
}

/** `skipped 2 tests inline: a (why); b`: the count, then the names the TAP gave. */
export function skippedReason(skipped: InlineSkips): string {
  const head = `skipped ${skipped.count} test${skipped.count === 1 ? '' : 's'} inline`;
  return skipped.tests.length ? `${head}: ${clip(skipped.tests.join('; '), NAME_LIMIT)}` : head;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
