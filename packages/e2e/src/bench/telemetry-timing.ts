// The timing proof of telemetry: with the endpoint answering, silent, down or black-holed, a
// signing verb prints the same line with the same exit as with telemetry off, and telemetry adds
// at most 5 ms of wall time to a typical run.
//
//   node packages/e2e/src/bench/telemetry-timing.ts --runs <rounds> --out <dir> [--blackhole <origin>]
//
// `--runs` defaults to 1000 rounds.
//
// Against the built bin (`packages/cli/dist/bin.js`, build first): one Make.fun entry-fee
// transaction, self-paid as quoted, which `agentpay sign-transaction` signs with exit 0. The chain
// is the loopback JSON-RPC stub (`../lib/rpc-stub.ts`) answering from the fixture's own reader;
// the rails file is served by a loopback site each home's policy lists as make.fun's stand-in.
//
// Homes, each sealed with the same key and policy before the measured rounds, run interleaved,
// one `sign-transaction` each per round, in an order shuffled afresh every round by a seeded
// generator (a fixed rotation would put each arm always behind the same neighbour, and an arm
// behind one that starts flushers would pay for them). The seed is drawn once at the start and
// written to `timing.json` with the rule and each round's order, so the order can be recomputed:
// - `off`, and `off` again (the control: two homes that differ in nothing, so their gap is noise);
// - `on` to a loopback sink that answers 204;
// - without `--blackhole`, `on` to a loopback listener that accepts and never answers: a dead
//   endpoint's stand-in (a post that waits for its abort), not run beside a real black hole;
// - `on` to a closed loopback port, with the home's spool already filled to its bounds through the
//   spool's own writer and a `state.json` whose backoff holds posting off: the endpoint down for
//   long, where the flusher a run's slot starts (inside a backoff, once in 30 s) checks, screens
//   and trims the spool and posts nothing;
// - with `--blackhole <origin>`, `on` to an address that drops packets.
//
// Each run's wall time is taken from the spawn to the close of the child, with its exit and its
// stdout bytes. `timing.json` holds every sample of every round. The verdict: PASS only when
// stdout and exit are identical in every run (and the line is a signature, exit 0), the paired
// medians pass every `on` arm and the control holds 0, and telemetry ran: every measured `on` run
// is accounted for by the events it recorded (its own spool file counted with its `wallet.op` and
// its `cli.verb`, or, for a file a flusher took first, its condition's totals: events received
// plus events left, less what the harness wrote, two for every run). The time of a build that
// records nothing proves nothing.
//
// The statistic: for each arm (the control and each `on` condition) against `off`, the median of
// the paired differences (this run minus `off`'s run of the same round), with a 95% interval by a
// bootstrap over rounds (whole rounds drawn with replacement, the same draws for every arm, a
// generator seeded from the samples' own hash). An `on` arm passes when that interval lies wholly
// at or below 5 ms and fails otherwise. The control is judged by the same statistic and must hold
// 0 inside its interval, or the result is VOID: the box was too noisy to judge, which says nothing
// of the build. Nothing is doubled and nothing is run again. The typical run is what is judged
// because a signing run's own p95 sits far above its median on a shared box: the difference of two
// p95s between identical arms swings by more than the bound, so no round count a box can give
// decides a bound on it. Without `--blackhole` a run that would pass is INCOMPLETE: the measure
// names the black-holed endpoint, so it is run again with one. A failure outranks VOID, which
// outranks INCOMPLETE. Percentiles are nearest rank: no sample is dropped, none interpolated, no
// figure rounded before it is judged.
//
// The tail is told, never judged: beside the verdict, per arm, the p95 of it and of `off` and
// their difference with its 95% interval (the same bootstrap), and the runs that started the
// detached flusher (a run that finds one running for its home starts none) as a row of their
// own: how many, and the median, p95 and worst of their added time over `off`'s run of the same
// round. Beside those: the home's first run, the round by whose end the install id was there (a
// home's first flusher run makes it; a signing run never does), and what the sink received and
// each spool holds, in words. The harness waits, bounded, for every flusher to end before it
// exits, and names one that did not. It reaches nothing off loopback but the `--blackhole` origin.
//
// A quieter sample, the same for every arm (the rule does not move): on Linux, with `taskset` on
// the PATH and four CPUs or more allowed, the harness pins itself and the stand-ins it serves in
// its own process (the RPC stub, the rails site, the sinks) to the first half of the CPUs it may
// use, and starts every run of the bin pinned to the second half (a run's children, its flusher
// among them, inherit that half); `--no-pin` turns it off. Nothing else about a run changes: no
// priority, no warm-up, no sample dropped. `timing.md` and `timing.json` record, as facts of the
// box, whether pinning was on and the two CPU sets, the CPU count, the steal and iowait shares of
// the CPU time over the whole measurement (from `/proc/stat`, where there is one), and the load
// average at its start and end.
//
// Exit: 0 PASS, 1 FAIL, 3 VOID, 5 INCOMPLETE (no `--blackhole`: run it again with one), 2 a usage
// error, 4 the harness could not run.
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer, type Socket } from 'node:net';
import { arch, cpus, loadavg, platform, release, tmpdir, totalmem } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { MakefunKeys } from '@agentpay/solana/fixtures-makefun';
import type { KeyPairSigner } from '@solana/kit';
import { REPO_ROOT } from '../lib/env.ts';
import { isLoopbackHost } from '../lib/net-log.ts';

// ———————————————————————————————————————————————————————————————————————————————————————
// The measure

/**
 * The most wall time telemetry may add to a typical signing run, in ms: the bound on the median of
 * the paired differences. The bound is not ours.
 */
export const ADDED_LIMIT_MS = 5;
/** Rounds unless `--runs` says otherwise. */
export const DEFAULT_RUNS = 1000;
/** Resamples of whole rounds behind every 95% interval (at least 2,000). */
export const BOOTSTRAP_RESAMPLES = 4000;
/** The black-holed condition's key: a run that did not measure it can never PASS. */
export const BLACKHOLE_KEY = 'blackhole';
/** The events one measured `on` run records: its `wallet.op` and its `cli.verb`. */
export const EVENTS_PER_RUN = 2;

export type ConditionRole = 'off' | 'control' | 'on';

/** One way the bin is run: a home of its own, telemetry off or on, and where `on` sends. */
export interface Condition {
  key: string;
  label: string;
  role: ConditionRole;
  telemetry: 'off' | 'on';
}

/** The loopback listener that accepts and never answers: a dead endpoint's stand-in. */
export const SILENT_KEY = 'sink-silent';

/**
 * The conditions a run measures, in this order. With a black-holed endpoint, that arm stands for
 * a dead endpoint and its loopback stand-in (the listener that never answers: the same post that
 * waits for its abort) is not run: every arm costs rounds of box time and is one more interval
 * to judge. Without one, the stand-in runs, and the result is INCOMPLETE at best.
 */
export function conditionsFor(blackhole: boolean): Condition[] {
  const list: Condition[] = [
    { key: 'off', label: 'off', role: 'off', telemetry: 'off' },
    { key: 'control', label: 'off again (the control)', role: 'control', telemetry: 'off' },
    { key: 'sink-204', label: 'on, a sink that answers 204', role: 'on', telemetry: 'on' },
  ];
  if (!blackhole) {
    list.push({
      key: SILENT_KEY,
      label: 'on, a listener that accepts and never answers',
      role: 'on',
      telemetry: 'on',
    });
  }
  list.push({
    key: 'spool-full',
    label: 'on, the endpoint down, the spool at its bounds',
    role: 'on',
    telemetry: 'on',
  });
  if (blackhole) {
    list.push({
      key: BLACKHOLE_KEY,
      label: 'on, an endpoint that drops packets',
      role: 'on',
      telemetry: 'on',
    });
  }
  return list;
}

/** One run of the bin. */
export interface TimingSample {
  condition: string;
  /** The round, from 0. */
  round: number;
  /** Wall time from the spawn to the close of the child, in ms (from nanoseconds, unrounded). */
  ms: number;
  exit: number | null;
  signal: string | null;
  /** The stdout bytes, base64: compared byte for byte. */
  stdout: string;
  /** The stderr bytes, base64. */
  stderr: string;
  /** The home's first run. */
  first: boolean;
  /** `on`: whether this run started the flusher (`last_flush_at` in `state.json` moved). */
  spawned: boolean | null;
  /**
   * `on`: whether the home's install id was there after this run and not before it. A signing run
   * never makes it: a flusher (this run's or an earlier one's) did.
   */
  installMade: boolean | null;
  /** `on`: events in the spool file this run wrote, counted by its lines; null when not seen. */
  spooled: number | null;
  /** The run's process id (a profile's file name carries it). */
  pid?: number;
}

/**
 * The `p`th percentile of `values` by nearest rank: the `ceil(p / 100 * n)`th smallest, so the
 * answer is always a time that was measured and the rank is taken upward. Throws on no values,
 * a value that is not a number, or `p` outside (0, 100].
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new RangeError('no samples');
  if (!(p > 0 && p <= 100)) throw new RangeError(`percentile ${p} is outside (0, 100]`);
  if (values.some((v) => !Number.isFinite(v))) throw new RangeError('a sample is not a number');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

/** A condition's runs and percentiles, over every run (nothing dropped). */
export interface ConditionFigures {
  key: string;
  label: string;
  role: ConditionRole;
  runs: number;
  p50: number;
  p95: number;
}

/** What decided an arm, by its paired median difference: an `on` arm against 5 ms, the control against 0. */
export type ArmDecision = 'pass' | 'fail' | 'holds-zero' | 'excludes-zero';

/** A 95% interval: the 2.5th and 97.5th percentiles (nearest rank) of the bootstrap's values. */
export interface Interval {
  low: number;
  high: number;
}

/** One arm (the control, or an `on` condition) against `off`, round by round. */
export interface ArmFigures {
  key: string;
  label: string;
  role: 'control' | 'on';
  /** Rounds that ran both this arm and `off`. */
  rounds: number;
  /** This arm's p95 and `off`'s over those rounds, ms: the tail, told and deciding nothing. */
  p95: number;
  offP95: number;
  /** `p95 - offP95`, ms, and its 95% interval by the bootstrap over rounds: told, never judged. */
  p95Diff: number;
  p95Interval: Interval;
  /**
   * The median of (this run − `off`'s run of the same round), ms, and its 95% interval by the
   * bootstrap over rounds: the statistic the arm is judged by.
   */
  medianDiff: number;
  medianInterval: Interval;
  decision: ArmDecision;
  /** The rule that decided it, in words. */
  rule: string;
}

/** What the paired medians say of the time, before the other checks of the verdict. */
export interface TimingCall {
  arms: ArmFigures[];
  /**
   * PASS: every `on` arm's paired median interval wholly at or below 5 ms and the control's
   * holding 0. FAIL: an `on` arm's reaching above 5 ms. VOID: the control's not holding 0.
   */
  result: 'PASS' | 'FAIL' | 'VOID';
  seed: number;
  resamples: number;
  reasons: string[];
}

/** The bootstrap's draws. */
export interface TimingOptions {
  /** The generator's seed; default `seedOf(samples)`. */
  seed?: number;
  /** Default `BOOTSTRAP_RESAMPLES`. */
  resamples?: number;
}

/**
 * A seeded generator of floats in [0, 1) (mulberry32): the same seed gives the same draws, so
 * every interval can be recomputed from `timing.json`.
 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The bootstrap's seed for these samples: the first 32 bits of the SHA-256 of every sample's
 * condition, round and time, in order. The samples decide it, so the intervals are recomputed
 * from `timing.json` alone and no seed can be chosen to suit a verdict.
 */
export function seedOf(samples: readonly TimingSample[]): number {
  const hash = createHash('sha256');
  for (const s of samples) hash.update(`${s.condition}\t${s.round}\t${s.ms}\n`);
  return hash.digest().readUInt32BE(0);
}

/** The `k`th smallest (1-based) of the first `length` values, by selection; reorders them. */
function kthSmallest(values: Float64Array, length: number, k: number): number {
  let left = 0;
  let right = length - 1;
  const target = k - 1;
  while (left < right) {
    const pivot = values[(left + right) >>> 1] as number;
    let i = left;
    let j = right;
    while (i <= j) {
      while ((values[i] as number) < pivot) i += 1;
      while ((values[j] as number) > pivot) j -= 1;
      if (i <= j) {
        const swap = values[i] as number;
        values[i] = values[j] as number;
        values[j] = swap;
        i += 1;
        j -= 1;
      }
    }
    if (target <= j) right = j;
    else if (target >= i) left = i;
    else break;
  }
  return values[target] as number;
}

/** The nearest rank of percentile `p` among `n` values (1-based). */
function rankOf(p: number, n: number): number {
  return Math.min(n, Math.max(1, Math.ceil((p / 100) * n)));
}

/** The 95% interval of a bootstrap's values: their 2.5th and 97.5th percentiles by nearest rank. */
function intervalOf(values: Float64Array): Interval {
  const sorted = Float64Array.from(values).sort();
  return {
    low: sorted[rankOf(2.5, sorted.length) - 1] as number,
    high: sorted[rankOf(97.5, sorted.length) - 1] as number,
  };
}

/** Each condition's time by round. */
function byRound(samples: readonly TimingSample[], key: string): Map<number, number> {
  const times = new Map<number, number>();
  for (const s of samples) if (s.condition === key) times.set(s.round, s.ms);
  return times;
}

/**
 * Every arm but `off` against `off`, round by round: the p95 of each and their difference, and the
 * median of the paired differences (this run minus `off`'s run of the same round), each with a
 * 95% interval by a bootstrap over ROUNDS: `resamples` times, as many rounds as were run are drawn
 * with replacement (seeded, `seededRandom`), the same draws for every arm, so an arm and `off` of
 * one round always stay together; the interval is the 2.5th and 97.5th percentiles of what the
 * draws give. A constant difference gives that constant at both ends.
 */
export function bootstrapArms(
  samples: readonly TimingSample[],
  conditions: readonly Condition[],
  seed: number,
  resamples: number = BOOTSTRAP_RESAMPLES,
): Omit<ArmFigures, 'decision' | 'rule'>[] {
  const off = conditions.find((c) => c.role === 'off');
  if (off === undefined) throw new Error('no off condition');
  if (!Number.isInteger(resamples) || resamples < 1) throw new RangeError('no resamples');
  const offTimes = byRound(samples, off.key);
  const rounds = [...offTimes.keys()].sort((a, b) => a - b);
  const arms = conditions
    .filter((c) => c.role !== 'off')
    .map((c) => {
      const times = byRound(samples, c.key);
      const paired = rounds.filter((r) => times.has(r));
      if (paired.length === 0) throw new Error(`${c.label} has no round beside off`);
      // By the round's place among off's rounds; NaN where this arm has no run of it.
      const at = Float64Array.from(rounds, (r) => times.get(r) ?? Number.NaN);
      return { condition: c, times, paired, at };
    });
  const n = rounds.length;
  const offAt = Float64Array.from(rounds, (r) => offTimes.get(r) as number);
  const draw = new Int32Array(n);
  const armBuf = new Float64Array(n);
  const offBuf = new Float64Array(n);
  const diffBuf = new Float64Array(n);
  const p95Diffs = arms.map(() => new Float64Array(resamples));
  const medians = arms.map(() => new Float64Array(resamples));
  const random = seededRandom(seed);
  for (let b = 0; b < resamples; b += 1) {
    for (let i = 0; i < n; i += 1) draw[i] = Math.floor(random() * n);
    arms.forEach((arm, a) => {
      let m = 0;
      for (let i = 0; i < n; i += 1) {
        const place = draw[i] as number;
        const time = arm.at[place] as number;
        if (Number.isNaN(time)) continue;
        const base = offAt[place] as number;
        armBuf[m] = time;
        offBuf[m] = base;
        diffBuf[m] = time - base;
        m += 1;
      }
      if (m === 0) {
        // No round of this arm was drawn (only when an arm missed rounds): no difference to read.
        (p95Diffs[a] as Float64Array)[b] = Number.NaN;
        (medians[a] as Float64Array)[b] = Number.NaN;
        return;
      }
      const k95 = rankOf(95, m);
      (p95Diffs[a] as Float64Array)[b] = kthSmallest(armBuf, m, k95) - kthSmallest(offBuf, m, k95);
      (medians[a] as Float64Array)[b] = kthSmallest(diffBuf, m, rankOf(50, m));
    });
  }
  return arms.map((arm, a) => {
    const armTimes = arm.paired.map((r) => arm.times.get(r) as number);
    const offPaired = arm.paired.map((r) => offTimes.get(r) as number);
    const diffs = arm.paired.map((r) => (arm.times.get(r) as number) - (offTimes.get(r) as number));
    const p95 = percentile(armTimes, 95);
    const offP95 = percentile(offPaired, 95);
    const keep = (values: Float64Array): Float64Array =>
      values.filter((value) => !Number.isNaN(value));
    return {
      key: arm.condition.key,
      label: arm.condition.label,
      role: arm.condition.role as 'control' | 'on',
      rounds: arm.paired.length,
      p95,
      offP95,
      p95Diff: p95 - offP95,
      p95Interval: intervalOf(keep(p95Diffs[a] as Float64Array)),
      medianDiff: percentile(diffs, 50),
      medianInterval: intervalOf(keep(medians[a] as Float64Array)),
    };
  });
}

function interval(i: Interval): string {
  return `${signed(i.low)} to ${signed(i.high)} ms`;
}

/**
 * What the paired medians say (the rule the measure is decided by). An `on` arm PASSES when the
 * 95% interval of its median paired difference lies wholly at or below `ADDED_LIMIT_MS`, and FAILS
 * otherwise. The control (off against off) is judged by the same statistic and must hold 0 inside
 * its interval, or the result is VOID: the box was too noisy to judge this run, which says nothing
 * of the build. One pass decides: nothing is doubled or run again. The p95 figures are carried for
 * the report and decide nothing. A FAIL outranks a VOID. Every comparison is on the unrounded
 * values.
 */
export function timingOf(
  samples: readonly TimingSample[],
  conditions: readonly Condition[],
  options: TimingOptions = {},
): TimingCall {
  const seed = options.seed ?? seedOf(samples);
  const resamples = options.resamples ?? BOOTSTRAP_RESAMPLES;
  const reasons: string[] = [];
  const arms: ArmFigures[] = bootstrapArms(samples, conditions, seed, resamples).map((arm) => {
    const { low, high } = arm.medianInterval;
    const within = `its paired median difference's interval (${interval(arm.medianInterval)})`;
    if (arm.role === 'control') {
      const holds = low <= 0 && 0 <= high;
      return {
        ...arm,
        decision: holds ? 'holds-zero' : 'excludes-zero',
        rule: holds
          ? `holds 0 inside ${within}: the result may stand`
          : `does not hold 0 inside ${within}: the result is VOID (the box, not the build)`,
      };
    }
    return high <= ADDED_LIMIT_MS
      ? {
          ...arm,
          decision: 'pass',
          rule: `${within} lies wholly at or below ${ADDED_LIMIT_MS} ms: PASS`,
        }
      : {
          ...arm,
          decision: 'fail',
          rule: `${within} reaches above ${ADDED_LIMIT_MS} ms: FAIL`,
        };
  });
  const on = arms.filter((a) => a.role === 'on');
  const control = arms.find((a) => a.role === 'control');
  if (control === undefined) throw new Error('no control condition');
  if (on.length === 0) throw new Error('no on condition');
  let failed = false;
  for (const arm of on) {
    if (arm.decision !== 'fail') continue;
    failed = true;
    reasons.push(
      `${arm.label}: ${arm.rule}; the measure is at most ${ADDED_LIMIT_MS} ms added to a typical run.`,
    );
  }
  const voided = control.decision === 'excludes-zero';
  if (voided) {
    reasons.push(`The control ${control.rule}${failed ? '; the failure above stands.' : '.'}`);
  }
  return {
    arms,
    result: failed ? 'FAIL' : voided ? 'VOID' : 'PASS',
    seed,
    resamples,
    reasons,
  };
}

/**
 * The rule the order of the arms in a round follows: written to `timing.json` beside the seed, so
 * any round's order is recomputed from the two.
 */
export const ORDER_RULE =
  'in round r (from 0), the conditions in their listed order shuffled by Fisher-Yates (i from the last place down to 1, swapped with place floor(u * (i + 1))), u drawn from mulberry32 seeded (seed XOR ((r + 1) * 0x9e3779b9 mod 2^32))';

/**
 * The order the arms run in, in round `round`: the places 0 to `count - 1` shuffled by a generator
 * of its own, seeded from `seed` and the round (`ORDER_RULE`). Every arm runs once in every round;
 * the same seed gives the same orders; each round is drawn apart, so its order can be recomputed
 * without the rounds before it.
 */
export function roundOrder(seed: number, round: number, count: number): number[] {
  const random = seededRandom((seed ^ Math.imul(round + 1, 0x9e3779b9)) >>> 0);
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = order[i] as number;
    order[i] = order[j] as number;
    order[j] = swap;
  }
  return order;
}

/** What `timing.json` records of the order: the seed, the rule, and each round's keys in order. */
export interface OrderRecord {
  seed: number;
  rule: string;
  rounds: string[][];
}

/** The order of `rounds` rounds of `conditions` under `seed`, by condition key. */
export function orderRecord(
  seed: number,
  rounds: number,
  conditions: readonly Condition[],
): OrderRecord {
  return {
    seed,
    rule: ORDER_RULE,
    rounds: Array.from({ length: rounds }, (_, round) =>
      roundOrder(seed, round, conditions.length).map((i) => (conditions[i] as Condition).key),
    ),
  };
}

/** A run whose stdout or exit is not the first run's. */
export interface Differing {
  condition: string;
  round: number;
  stdout: boolean;
  exit: boolean;
}

/**
 * What an `on` condition's endpoint and home hold once the rounds are over and every flusher has
 * ended: the evidence for runs whose spool file a flusher took before it was counted.
 */
export interface OnEvidence {
  /** Events its endpoint received; 0 where none can be seen (a closed port, a black hole). */
  received: number;
  /** Events left in its spool and in a flusher's claim. */
  left: number;
  /** Events the harness itself wrote into its spool before the rounds. */
  prefilled: number;
}

/** Whether an `on` condition's measured runs are each accounted for by the events they recorded. */
export interface OnAccounting {
  key: string;
  label: string;
  runs: number;
  /** Runs whose own spool file was counted with at least `EVENTS_PER_RUN` events. */
  counted: number;
  /** Runs whose own spool file was counted with fewer. */
  short: number;
  /** Runs whose spool file a flusher took before it was counted. */
  unseen: number;
  /** The condition's evidence; null when the harness gave none. */
  received: number | null;
  left: number | null;
  prefilled: number | null;
  /** `received + left - prefilled`; null without evidence. */
  total: number | null;
  /** `EVENTS_PER_RUN` for every measured run. */
  needed: number;
  /** `total` is at least `needed`. */
  closes: boolean;
  /** Runs not accounted for: every short one, and the unseen ones unless the totals close. */
  missing: number;
  accounted: boolean;
}

/** FAIL outranks VOID, which outranks INCOMPLETE; PASS is none of them. */
export type VerdictResult = 'PASS' | 'FAIL' | 'VOID' | 'INCOMPLETE';

export interface Verdict {
  result: VerdictResult;
  /**
   * Why, one sentence each: every failure, the control that did not hold 0, and a run with no
   * black-holed condition. Empty for a clean pass.
   */
  reasons: string[];
  /** Every run printed the first run's stdout bytes and exited with its exit. */
  identical: boolean;
  differing: Differing[];
  /** The first run's exit: a signature is exit 0. */
  referenceExit: number | null;
  figures: ConditionFigures[];
  /** The paired medians and what they decided, the control and every `on` arm, with the tail told. */
  timing: TimingCall;
  /** Per `on` condition, in order: whether telemetry ran in every measured run. */
  accounting: OnAccounting[];
  /** The black-holed condition was among those measured. */
  blackholed: boolean;
}

/** The process exit for a result: 0 PASS, 1 FAIL, 3 VOID, 5 INCOMPLETE. */
export function exitCodeOf(result: VerdictResult): number {
  switch (result) {
    case 'PASS':
      return 0;
    case 'FAIL':
      return 1;
    case 'VOID':
      return 3;
    case 'INCOMPLETE':
      return 5;
  }
}

/** `condition`'s measured runs against what they recorded and, for unseen runs, `evidence`. */
export function accountFor(
  samples: readonly TimingSample[],
  condition: Condition,
  evidence: OnEvidence | undefined,
): OnAccounting {
  const mine = samples.filter((s) => s.condition === condition.key);
  let counted = 0;
  let short = 0;
  let unseen = 0;
  for (const s of mine) {
    if (s.spooled === null) unseen += 1;
    else if (s.spooled >= EVENTS_PER_RUN) counted += 1;
    else short += 1;
  }
  const total =
    evidence === undefined ? null : evidence.received + evidence.left - evidence.prefilled;
  const needed = EVENTS_PER_RUN * mine.length;
  const closes = total !== null && Number.isFinite(total) && total >= needed;
  const missing = short + (closes ? 0 : unseen);
  return {
    key: condition.key,
    label: condition.label,
    runs: mine.length,
    counted,
    short,
    unseen,
    received: evidence?.received ?? null,
    left: evidence?.left ?? null,
    prefilled: evidence?.prefilled ?? null,
    total,
    needed,
    closes,
    missing,
    accounted: missing === 0,
  };
}

/** The sentence a condition with a run not accounted for fails with. */
function unaccounted(a: OnAccounting): string {
  const parts: string[] = [];
  if (a.short > 0) {
    parts.push(`${a.short} spooled fewer than ${EVENTS_PER_RUN} events in their own file`);
  }
  if (a.unseen > 0 && !a.closes) {
    const totals =
      a.total === null
        ? 'no received or left events were given'
        : `${a.received} received + ${a.left} left − ${a.prefilled} written by the harness = ${a.total}`;
    parts.push(
      `${a.unseen} whose file a flusher took before it was counted, and the totals do not close ` +
        `(${totals}, where ${a.needed} are needed)`,
    );
  }
  return (
    `${a.label}: ${a.missing} of ${a.runs} run(s) not accounted for by the events they recorded: ` +
    `${parts.join('; ')}. The time of a build that records nothing proves nothing.`
  );
}

/** A figure in ms as printed: three decimals, after the verdict was taken on the unrounded value. */
export function ms(value: number): string {
  return value.toFixed(3);
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : '−'}${ms(Math.abs(value))}`;
}

/**
 * The verdict over every sample. FAIL when any run's stdout bytes or exit differ from the first
 * run's, when that run is not a signature (exit 0), when an `on` arm's paired median interval
 * reaches above the bound (`timingOf`), or when an `on` condition has a measured run not accounted
 * for by the events it recorded (`accountFor`, with `evidence` by condition key); else VOID when
 * the control's paired median interval does not hold 0; else INCOMPLETE when no black-holed
 * condition was measured; else PASS.
 */
export function judge(
  samples: readonly TimingSample[],
  conditions: readonly Condition[],
  evidence: Readonly<Record<string, OnEvidence>>,
  options: TimingOptions = {},
): Verdict {
  const off = conditions.find((c) => c.role === 'off');
  const control = conditions.find((c) => c.role === 'control');
  if (off === undefined) throw new Error('no off condition');
  if (control === undefined) throw new Error('no control condition');
  if (!conditions.some((c) => c.role === 'on')) throw new Error('no on condition');
  const byKey = new Map<string, number[]>();
  for (const c of conditions) byKey.set(c.key, []);
  for (const s of samples) byKey.get(s.condition)?.push(s.ms);
  for (const c of conditions) {
    if ((byKey.get(c.key) ?? []).length === 0) throw new Error(`${c.label} has no runs`);
  }
  const figures: ConditionFigures[] = conditions.map((c) => {
    const times = byKey.get(c.key) ?? [];
    return {
      key: c.key,
      label: c.label,
      role: c.role,
      runs: times.length,
      p50: percentile(times, 50),
      p95: percentile(times, 95),
    };
  });

  const reasons: string[] = [];
  let failed = false;
  const known = new Set(conditions.map((c) => c.key));
  const reference = samples.find((s) => known.has(s.condition));
  const differing: Differing[] = [];
  for (const s of samples) {
    if (reference === undefined || !known.has(s.condition)) continue;
    const stdout = s.stdout !== reference.stdout;
    const exit = s.exit !== reference.exit;
    if (stdout || exit) differing.push({ condition: s.condition, round: s.round, stdout, exit });
  }
  if (differing.length > 0) {
    failed = true;
    reasons.push(
      `${differing.length} run(s) printed other stdout bytes or exited otherwise than the first run.`,
    );
  }
  const referenceExit = reference?.exit ?? null;
  if (referenceExit !== 0) {
    failed = true;
    reasons.push(`The first run is not a signature: exit ${referenceExit}, not 0.`);
  }
  const timing = timingOf(samples, conditions, options);
  if (timing.result === 'FAIL') failed = true;
  reasons.push(...timing.reasons);
  const accounting = conditions
    .filter((c) => c.role === 'on')
    .map((c) => accountFor(samples, c, evidence[c.key]));
  for (const a of accounting) {
    if (a.accounted) continue;
    failed = true;
    reasons.push(unaccounted(a));
  }
  const voided = !failed && timing.result === 'VOID';
  const blackholed = conditions.some((c) => c.key === BLACKHOLE_KEY && c.role === 'on');
  if (!blackholed) {
    reasons.push(
      'No black-holed condition was measured (`--blackhole <origin>`): the measure names an ' +
        'endpoint that drops packets, so this run cannot pass' +
        (failed || voided ? '.' : ', and is incomplete: run it again with one.'),
    );
  }
  return {
    result: failed ? 'FAIL' : voided ? 'VOID' : blackholed ? 'PASS' : 'INCOMPLETE',
    reasons,
    identical: differing.length === 0,
    differing,
    referenceExit,
    figures,
    timing,
    accounting,
    blackholed,
  };
}

/** What one `on` condition did beside its percentiles; none of it is in the verdict. */
export interface OnDetails {
  /** Runs that started the flusher. */
  spawning: number;
  /**
   * Their added time, each run minus `off`'s run of the same round, ms: the median, the p95 and
   * the worst (nearest rank). Null when none did.
   */
  spawnMedianAdded: number | null;
  spawnP95Added: number | null;
  spawnWorstAdded: number | null;
  /** The home's first run, ms. */
  firstMs: number | null;
  /** The first run over `off`'s first run, ms (both pin the rails file; neither makes an id). */
  firstAddedOverOffFirst: number | null;
  /** Events the measured runs spooled, counted by lines. */
  spooled: number;
  /** Runs whose spool file was gone (taken by a flusher) before it could be counted. */
  spooledUnseen: number;
  /** The rounds by whose end the install id was first there (a flusher made it). */
  installMadeRounds: number[];
}

/** `condition`'s details against `off`: the flusher runs, the first run, the events spooled. */
export function onDetails(
  samples: readonly TimingSample[],
  condition: Condition,
  off: Condition,
): OnDetails {
  const mine = samples.filter((s) => s.condition === condition.key);
  const offRuns = samples.filter((s) => s.condition === off.key);
  const offByRound = byRound(samples, off.key);
  const spawningRuns = mine.filter((s) => s.spawned === true);
  const added = spawningRuns
    .filter((s) => offByRound.has(s.round))
    .map((s) => s.ms - (offByRound.get(s.round) as number));
  const first = mine.find((s) => s.first);
  const offFirst = offRuns.find((s) => s.first);
  let spooled = 0;
  let spooledUnseen = 0;
  for (const s of mine) {
    if (s.spooled === null) spooledUnseen += 1;
    else spooled += s.spooled;
  }
  return {
    spawning: spawningRuns.length,
    spawnMedianAdded: added.length === 0 ? null : percentile(added, 50),
    spawnP95Added: added.length === 0 ? null : percentile(added, 95),
    spawnWorstAdded: added.length === 0 ? null : percentile(added, 100),
    firstMs: first?.ms ?? null,
    firstAddedOverOffFirst:
      first === undefined || offFirst === undefined ? null : first.ms - offFirst.ms,
    spooled,
    spooledUnseen,
    installMadeRounds: mine.filter((s) => s.installMade === true).map((s) => s.round),
  };
}

/** What `timing.md` is written from. */
export interface Report {
  verdict: Verdict;
  conditions: readonly Condition[];
  samples: readonly TimingSample[];
  /** Rounds run (`--runs`). */
  runs: number;
  /** The seed of the generator that shuffled the order of the arms each round. */
  orderSeed: number;
  /** How the homes were prepared before the measured rounds, one sentence each. */
  prepared: readonly string[];
  /** Per `on` condition: the events received, the spool left, the flusher's end. */
  onNotes: Readonly<Record<string, readonly string[]>>;
  /** The machine in one line: Node, platform, architecture, CPUs. */
  machine: string;
  /** The box's facts over the measurement: the CPU sets, steal and iowait, the load. */
  box?: BoxFacts;
}

function signedOrNone(value: number | null): string {
  return value === null ? '—' : signed(value);
}

/** `timing.md`. */
export function renderMarkdown(report: Report): string {
  const { verdict } = report;
  const { timing } = verdict;
  const off = report.conditions.find((c) => c.role === 'off');
  const lines: string[] = [
    '# Telemetry timing: `agentpay sign-transaction`',
    '',
    `**${verdict.result}**: ${
      verdict.result === 'PASS'
        ? `stdout and exit identical in every run; the 95% interval of every \`on\` arm's paired median difference lies wholly at or below ${ADDED_LIMIT_MS} ms; the control's holds 0; telemetry recorded every \`on\` run, the black-holed one's included.`
        : verdict.result === 'VOID'
          ? "the control (off against off) did not hold 0 inside its paired median difference's interval: the box was too noisy to judge this run, which says nothing of the build. Not a pass; nothing is run again to make one."
          : verdict.result === 'INCOMPLETE'
            ? 'no black-holed condition was measured, so this run cannot pass: run it again with `--blackhole <origin>`.'
            : 'the measure is not met.'
    }`,
    '',
  ];
  for (const reason of verdict.reasons) lines.push(`- ${reason}`);
  if (verdict.reasons.length > 0) lines.push('');
  lines.push(
    `${report.runs} round(s), one run of each condition per round, the order of the conditions ` +
      `shuffled each round (the generator's seed ${report.orderSeed}, drawn at the start; the rule ` +
      "and each round's order are in `timing.json`). Wall time from the spawn to the close of " +
      'the child; nothing dropped, nothing rounded before it is judged.',
    '',
    `The rule: an \`on\` arm passes when the 95% interval of the median of its paired differences (its run minus \`off\`'s run of the same round) lies wholly at or below ${ADDED_LIMIT_MS} ms, and fails otherwise; the control (off against off) is judged by the same statistic and must hold 0 inside its interval, or the result is void. One pass decides. ` +
      `Each interval is a bootstrap over rounds: ${timing.resamples} resamples of as many rounds as were run, drawn with replacement, an arm and \`off\` of one round kept together, the same draws for every arm; the 2.5th and 97.5th percentiles by nearest rank. ` +
      `The generator is mulberry32, seeded ${timing.seed} from the SHA-256 of the samples themselves (their condition, round and time, in order), so \`timing.json\` recomputes every interval.`,
    '',
    report.conditions.some((c) => c.key === BLACKHOLE_KEY)
      ? 'A dead endpoint is the black-holed one here: the loopback listener that never answers, its stand-in, is not run beside it.'
      : 'A dead endpoint is the loopback listener that never answers here: no black-holed endpoint was given.',
    '',
    `Machine: ${report.machine}.`,
    '',
    ...(report.box === undefined ? [] : [boxLine(report.box), '']),
    '| condition | runs | p50 ms | p95 ms |',
    '|---|---:|---:|---:|',
  );
  for (const f of verdict.figures) {
    lines.push(`| ${f.label} | ${f.runs} | ${ms(f.p50)} | ${ms(f.p95)} |`);
  }
  lines.push(
    '',
    '| arm | rounds | paired median difference ms | its 95% interval | decided by |',
    '|---|---:|---:|---|---|',
  );
  for (const arm of timing.arms) {
    lines.push(
      `| ${arm.label} | ${arm.rounds} | ${signed(arm.medianDiff)} | ${interval(arm.medianInterval)} | ${arm.rule} |`,
    );
  }
  lines.push(
    '',
    `Identical stdout and exit: ${verdict.identical ? 'yes, in every run' : `NO, ${verdict.differing.length} run(s) differ`}` +
      ` (first run's exit: ${verdict.referenceExit}).`,
  );
  for (const d of verdict.differing.slice(0, 20)) {
    lines.push(
      `- ${d.condition}, round ${d.round}: ${[d.stdout ? 'stdout' : '', d.exit ? 'exit' : '']
        .filter(Boolean)
        .join(' and ')} differ`,
    );
  }
  if (verdict.differing.length > 20) lines.push(`- and ${verdict.differing.length - 20} more`);
  lines.push(
    '',
    `Telemetry ran (in the verdict): each measured \`on\` run is accounted for by its own spool ` +
      `file holding ${EVENTS_PER_RUN} events or more, or, for a file a flusher took first, by its ` +
      `condition's totals (events received plus events left, less what the harness wrote, ` +
      `${EVENTS_PER_RUN} for every run).`,
  );
  for (const a of verdict.accounting) {
    const unseen =
      a.unseen === 0
        ? ''
        : `; ${a.unseen} whose file a flusher took first, the totals ${a.closes ? 'closing' : 'NOT closing'} ` +
          `(${a.total === null ? 'none given' : a.total} of ${a.needed} events)`;
    const short = a.short === 0 ? '' : `; ${a.short} spooled fewer than ${EVENTS_PER_RUN} events`;
    lines.push(
      `- ${a.label}: ${a.runs - a.missing} of ${a.runs} run(s) accounted for: ${a.counted} by ` +
        `their own spool file${short}${unseen}.`,
    );
  }
  lines.push(
    verdict.blackholed
      ? '- The black-holed condition was measured.'
      : '- No black-holed condition was measured (`--blackhole <origin>`): the result is at best INCOMPLETE.',
  );
  lines.push(
    '',
    '## The tail (told, not judged)',
    '',
    "Per arm, the p95 of its runs and of `off`'s over the same rounds, and their difference with its 95% interval by the same bootstrap. None of it decides the result.",
    '',
    '| arm | p95 ms | off p95 ms | p95 difference ms | its 95% interval |',
    '|---|---:|---:|---:|---|',
  );
  for (const arm of timing.arms) {
    lines.push(
      `| ${arm.label} | ${ms(arm.p95)} | ${ms(arm.offP95)} | ${signed(arm.p95Diff)} | ${interval(arm.p95Interval)} |`,
    );
  }
  if (off !== undefined) {
    lines.push(
      '',
      "The runs that started the detached flusher, a row of their own per `on` condition: a run's added time is its time minus `off`'s run of the same round.",
      '',
      '| condition | runs that started it | median added ms | p95 added ms | worst added ms |',
      '|---|---:|---:|---:|---:|',
    );
    for (const c of report.conditions) {
      if (c.role !== 'on') continue;
      const d = onDetails(report.samples, c, off);
      lines.push(
        `| ${c.label} | ${d.spawning} | ${signedOrNone(d.spawnMedianAdded)} | ` +
          `${signedOrNone(d.spawnP95Added)} | ${signedOrNone(d.spawnWorstAdded)} |`,
      );
    }
  }
  lines.push('', '## How the homes were prepared', '');
  for (const sentence of report.prepared) lines.push(`- ${sentence}`);
  lines.push('', '## Beside the verdict (not in the verdict)', '');
  for (const c of report.conditions) {
    if (c.role !== 'on' || off === undefined) continue;
    const d = onDetails(report.samples, c, off);
    lines.push(`### ${c.label}`, '');
    lines.push(
      d.firstMs === null
        ? '- First run: none.'
        : `- First run: ${ms(d.firstMs)} ms (${signed(d.firstAddedOverOffFirst ?? 0)} ms over ` +
            `\`off\`'s first run).`,
    );
    lines.push(
      `- Install id first there after round(s) (a flusher makes it, never the signing run): ${d.installMadeRounds.length === 0 ? 'none' : d.installMadeRounds.join(', ')}.`,
    );
    lines.push(
      `- Events spooled by the measured runs: ${d.spooled}` +
        (d.spooledUnseen === 0
          ? '.'
          : `, and ${d.spooledUnseen} run(s) whose spool file a flusher took before it was counted.`),
    );
    for (const note of report.onNotes[c.key] ?? []) lines.push(`- ${note}`);
    lines.push('');
  }
  lines.push('Every sample is in `timing.json`.', '');
  return lines.join('\n');
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The box

/** The fewest CPUs the harness splits: below it a half would be a single CPU or none. */
export const PIN_MIN_CPUS = 4;

/** The two halves of the CPUs a process may use: the harness's and its stand-ins', and the runs'. */
export interface CpuSplit {
  harness: number[];
  runs: number[];
}

/**
 * `cpus` (CPU ids, as the process may use them) split in two: the first half for the harness, the
 * second for the runs (the larger, for an odd count). Undefined below `PIN_MIN_CPUS`.
 */
export function splitCpus(cpus: readonly number[]): CpuSplit | undefined {
  const ids = [...new Set(cpus)].sort((a, b) => a - b);
  if (ids.length < PIN_MIN_CPUS) return undefined;
  const half = Math.floor(ids.length / 2);
  return { harness: ids.slice(0, half), runs: ids.slice(half) };
}

/**
 * A CPU list as `taskset` and `/proc` write it (`0-3,8,10-11`), as ids in order; undefined for
 * text that is not one.
 */
export function parseCpuList(text: string): number[] | undefined {
  const ids = new Set<number>();
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  for (const part of trimmed.split(',')) {
    const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part.trim());
    if (range === null) return undefined;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (to < from) return undefined;
    for (let id = from; id <= to; id += 1) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

/** `cpus` as a CPU list (`0-3,8`): each run of consecutive ids as one range. */
export function cpuListText(cpus: readonly number[]): string {
  const ids = [...new Set(cpus)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let at = 0; at < ids.length; ) {
    let end = at;
    while (end + 1 < ids.length && (ids[end + 1] as number) === (ids[end] as number) + 1) end += 1;
    parts.push(end === at ? String(ids[at]) : `${ids[at]}-${ids[end]}`);
    at = end + 1;
  }
  return parts.join(',');
}

/** The aggregate `cpu` line of `/proc/stat`, in ticks: all CPU time, and its steal and iowait. */
export interface CpuTimes {
  total: number;
  steal: number;
  iowait: number;
}

/**
 * The aggregate `cpu` line of a `/proc/stat` text (`cpu  user nice system idle iowait irq softirq
 * steal guest guest_nice`): the total is the first eight counters (guest time is already counted
 * in user and nice). Undefined for text with no such line.
 */
export function cpuTimesOf(procStat: string): CpuTimes | undefined {
  const line = procStat.split('\n').find((l) => /^cpu\s/.test(l));
  if (line === undefined) return undefined;
  const counters = line.trim().split(/\s+/).slice(1).map(Number);
  if (counters.length < 8 || counters.slice(0, 8).some((n) => !Number.isSafeInteger(n) || n < 0)) {
    return undefined;
  }
  const [user, nice, system, idle, iowait, irq, softirq, steal] = counters as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return { total: user + nice + system + idle + iowait + irq + softirq + steal, steal, iowait };
}

/**
 * The steal and iowait shares (0 to 1) of all CPU time between two readings; undefined when no
 * time passed between them, or a counter went back.
 */
export function cpuShares(
  before: CpuTimes,
  after: CpuTimes,
): { steal: number; iowait: number } | undefined {
  const total = after.total - before.total;
  const steal = after.steal - before.steal;
  const iowait = after.iowait - before.iowait;
  if (total <= 0 || steal < 0 || iowait < 0) return undefined;
  return { steal: steal / total, iowait: iowait / total };
}

/** The box over the measurement, recorded beside the figures: facts, never in the verdict. */
export interface BoxFacts {
  pinned: boolean;
  /** Why the runs were not pinned, in words; absent when they were. */
  unpinned?: string;
  /** The CPU lists the harness (and its stand-ins) and the runs were pinned to; null unpinned. */
  harnessCpus: string | null;
  runCpus: string | null;
  /** The CPUs the harness may use (its affinity where it can be read, else the machine's). */
  cpus: number;
  /** Shares of all CPU time over the measured rounds, from `/proc/stat`; null without one. */
  steal: number | null;
  iowait: number | null;
  loadStart: number[];
  loadEnd: number[];
}

function share(value: number | null): string {
  return value === null ? 'not read (no /proc/stat)' : `${(value * 100).toFixed(2)}%`;
}

/** `timing.md`'s line on the box. */
export function boxLine(box: BoxFacts): string {
  const pinning = box.pinned
    ? `pinned: the harness and its stand-ins to CPUs ${box.harnessCpus}, every run to CPUs ${box.runCpus}`
    : `not pinned (${box.unpinned ?? 'off'})`;
  return (
    `The box: ${box.cpus} CPU(s); ${pinning}; over the measurement, steal ${share(box.steal)} and ` +
    `iowait ${share(box.iowait)} of the CPU time; load average ` +
    `${box.loadStart.map((n) => n.toFixed(2)).join(' ')} at the start, ` +
    `${box.loadEnd.map((n) => n.toFixed(2)).join(' ')} at the end.`
  );
}

/** How the runs are pinned, or why they are not. */
type Pinning = { on: true; split: CpuSplit; allowed: number[] } | { on: false; why: string };

/** The CPUs this process may use, as `taskset` reads them; undefined without `taskset`. */
function allowedCpus(): number[] | undefined {
  const read = spawnSync('taskset', ['-p', '-c', String(process.pid)], { encoding: 'utf8' });
  if (read.error !== undefined || read.status !== 0) return undefined;
  const list = /:\s*([0-9,\-\s]+)\s*$/.exec(read.stdout ?? '')?.[1];
  return list === undefined ? undefined : parseCpuList(list);
}

/**
 * Pins this process (every thread) to the first half of the CPUs it may use, so the runs can be
 * started on the second (`Pinning.split.runs`), where the box allows it: Linux, `taskset` there,
 * `PIN_MIN_CPUS` CPUs or more. Answers why not, otherwise.
 */
function pinHarness(wanted: boolean): Pinning {
  if (!wanted) return { on: false, why: '`--no-pin`' };
  if (platform() !== 'linux') return { on: false, why: `${platform()}: pinning is for Linux` };
  const allowed = allowedCpus();
  if (allowed === undefined) return { on: false, why: 'no `taskset` to read or set the CPUs' };
  const split = splitCpus(allowed);
  if (split === undefined) {
    return { on: false, why: `${allowed.length} CPU(s) allowed: fewer than ${PIN_MIN_CPUS}` };
  }
  const pinned = spawnSync('taskset', [
    '-a',
    '-p',
    '-c',
    cpuListText(split.harness),
    String(process.pid),
  ]);
  if (pinned.error !== undefined || pinned.status !== 0) {
    return { on: false, why: '`taskset` could not pin the harness' };
  }
  return { on: true, split, allowed };
}

/** All CPU time so far from `/proc/stat`, or undefined where there is none. */
function cpuTimesNow(): CpuTimes | undefined {
  try {
    return cpuTimesOf(readFileSync('/proc/stat', 'utf8'));
  } catch {
    return undefined;
  }
}

// ———————————————————————————————————————————————————————————————————————————————————————
// Options

export interface Options {
  runs: number;
  out: string;
  /** An http(s) origin that drops packets; absent, that condition is not run. */
  blackhole?: string;
  /** The built bin; default `packages/cli/dist/bin.js`. */
  bin: string;
  /** Pin the harness and the runs to two halves of the CPUs where the box allows it (`--no-pin`). */
  pin: boolean;
}

const ORIGIN = /^https?:\/\/[^/?#@\\\s]+\/?$/i;

/** The command line; throws an Error naming the flag on anything else. */
export function parseOptions(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      runs: { type: 'string' },
      out: { type: 'string' },
      blackhole: { type: 'string' },
      bin: { type: 'string' },
      'no-pin': { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  const runsText = values.runs ?? String(DEFAULT_RUNS);
  if (!/^\d{1,6}$/.test(runsText) || Number(runsText) < 1) {
    throw new Error('--runs takes a whole number of rounds, 1 or more');
  }
  if (values.out === undefined || values.out === '') throw new Error('--out <dir> is required');
  const options: Options = {
    runs: Number(runsText),
    out: values.out,
    bin: values.bin ?? join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js'),
    pin: values['no-pin'] !== true,
  };
  if (values.blackhole !== undefined) {
    const text = values.blackhole.trim();
    let origin: string | undefined;
    try {
      origin = ORIGIN.test(text) ? new URL(text).origin : undefined;
    } catch {
      origin = undefined;
    }
    if (origin === undefined || origin === 'null') {
      throw new Error('--blackhole takes an http(s) origin: a scheme, a host and a port at most');
    }
    options.blackhole = origin;
  }
  return options;
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The run

/** One run's deadline: a vault open stretches its secret with scrypt; a hung run is killed. */
const RUN_TIMEOUT_MS = 120_000;
/** How long after the last flusher start the harness waits for every flusher to end. */
const FLUSHER_WAIT_MS = 60_000;
/** A flusher just started may not hold its lock yet: no end is believed before this. */
const FLUSHER_START_GRACE_MS = 3_000;
/** The backoff written into the full spool's `state.json`: within the longest the flusher honours. */
const SPOOL_FULL_BACKOFF_MS = 5 * 60 * 60 * 1000;
/** The rails id a loopback site publishes under: its hostname. */
const LOOPBACK_ID = '127.0.0.1';
/** A spool file's name, marked (checked and screened by a flusher) or not. */
const SPOOL_NAME =
  /^(\d{1,15})-(\d{1,10})-([0-9a-f]{8})-(\d{1,9})-(\d{1,12})(\.screened)?\.ndjson$/;

/** What the harness uses of the spool module, loaded from the built telemetry package. */
/** What the harness calls of the built `@agentpay/telemetry/post`: the ingest's mark. */
interface PostModule {
  INGEST_HEADER: string;
  INGEST_VERSION: string;
}

interface SpoolModule {
  SPOOL_BOUNDS: Readonly<{ events: number; bytes: number; ageMs: number }>;
  trimSpool(home: string, now?: number): void;
  writeCapture(
    home: string,
    header: string,
    lines: readonly string[],
    now?: number,
  ): string | undefined;
  spoolStats(home: string): {
    files: number;
    events: number;
    bytes: number;
    oldestAt: number | null;
  };
}

interface Ran {
  ms: number;
  exit: number | null;
  signal: string | null;
  stdout: Buffer;
  stderr: Buffer;
  pid: number;
}

/**
 * The command a run is started under: `taskset -c <runs>` when the runs are pinned (it execs
 * `node`, so the run's process id is node's), else nothing.
 */
let runWrap: readonly string[] = [];

/** `node <bin> <argv>` with `stdin` written whole, timed from the spawn to the close. */
function runBin(
  bin: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  stdin: string,
): Promise<Ran> {
  return new Promise<Ran>((resolveRun, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const started = process.hrtime.bigint();
    let child: ChildProcessWithoutNullStreams;
    try {
      const [wrap, ...wrapArgs] = runWrap;
      child =
        wrap === undefined
          ? spawn(process.execPath, [bin, ...argv], { cwd, env })
          : spawn(wrap, [...wrapArgs, process.execPath, bin, ...argv], { cwd, env });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.stdin.on('error', () => undefined);
    child.once('close', (code, signal) => {
      const ended = process.hrtime.bigint();
      clearTimeout(timer);
      resolveRun({
        ms: Number(ended - started) / 1e6,
        exit: code,
        signal,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        pid: child.pid ?? -1,
      });
    });
    child.stdin.end(stdin);
  });
}

function listen(server: Server | ReturnType<typeof createNetServer>): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
  });
}

function closeServer(server: Server | ReturnType<typeof createNetServer>): Promise<void> {
  return new Promise((done) => {
    server.close(() => done());
    if ('closeAllConnections' in server) server.closeAllConnections();
  });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((done, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => done(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Events in a posted batch, counted from its `events` list; nothing is validated. */
function eventsIn(body: Buffer): number | undefined {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { events?: unknown };
    return Array.isArray(parsed.events) ? parsed.events.length : undefined;
  } catch {
    return undefined;
  }
}

/** A sink's tally: bodies posted, events in them, and bodies that could not be counted. */
interface Tally {
  posts: number;
  events: number;
  uncounted: number;
  connections: number;
}

/**
 * The loopback sink that answers every post 204 as the ingest does, with its mark: an answer
 * without it is none of the ingest's, and the client would keep the batch and try again.
 */
async function startSink(
  tally: Tally,
  mark: PostModule,
): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createHttpServer((req, res) => {
    readBody(req)
      .then((body) => {
        if (req.method === 'POST') {
          tally.posts += 1;
          const events = eventsIn(body);
          if (events === undefined) tally.uncounted += 1;
          else tally.events += events;
          res.writeHead(204, { [mark.INGEST_HEADER]: mark.INGEST_VERSION }).end();
        } else res.writeHead(404).end();
      })
      .catch(() => res.destroy());
  });
  server.on('connection', () => {
    tally.connections += 1;
  });
  const port = await listen(server);
  return { origin: `http://127.0.0.1:${port}`, close: () => closeServer(server) };
}

/**
 * The loopback listener that accepts and never answers. It reads each request whole (a
 * `content-length` body) to count the events it was sent, and writes nothing back.
 */
async function startSilent(tally: Tally): Promise<{ origin: string; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    tally.connections += 1;
    sockets.add(socket);
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const head = buffered.indexOf('\r\n\r\n');
        if (head < 0) return;
        const headers = buffered.subarray(0, head).toString('latin1');
        const length = /\r\ncontent-length:\s*(\d+)/i.exec(headers);
        if (length === null) {
          tally.posts += 1;
          tally.uncounted += 1;
          buffered = Buffer.alloc(0);
          return;
        }
        const end = head + 4 + Number(length[1]);
        if (buffered.length < end) return;
        tally.posts += 1;
        const events = eventsIn(buffered.subarray(head + 4, end));
        if (events === undefined) tally.uncounted += 1;
        else tally.events += events;
        buffered = buffered.subarray(end);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
  });
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return closeServer(server);
    },
  };
}

/** A loopback port nothing listens on: bound by the OS, then closed. */
async function closedPort(): Promise<string> {
  const server = createNetServer();
  const port = await listen(server);
  await closeServer(server);
  return `http://127.0.0.1:${port}`;
}

/** The loopback site: the rails file at the well-known path, nothing else. */
async function startSite(path: string): Promise<{
  origin: string;
  fetches: () => number;
  serve(file: string): void;
  close(): Promise<void>;
}> {
  let rails: string | null = null;
  let fetches = 0;
  const server = createHttpServer((req, res) => {
    const at = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && at === path && rails !== null) {
      fetches += 1;
      res.writeHead(200, { 'content-type': 'application/json' }).end(rails);
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    fetches: () => fetches,
    serve: (file) => {
      rails = file;
    },
    close: () => closeServer(server),
  };
}

/** `state.json`'s `last_flush_at` and `next_attempt_at`, each null when there is none. */
function flushStateOf(home: string): { lastFlushAt: number | null; nextAttemptAt: number | null } {
  try {
    const state = JSON.parse(readFileSync(join(home, 'telemetry', 'state.json'), 'utf8')) as {
      last_flush_at?: unknown;
      next_attempt_at?: unknown;
    };
    return {
      lastFlushAt: typeof state.last_flush_at === 'number' ? state.last_flush_at : null,
      nextAttemptAt: typeof state.next_attempt_at === 'number' ? state.next_attempt_at : null,
    };
  } catch {
    return { lastFlushAt: null, nextAttemptAt: null };
  }
}

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The spool file names in `spool/` and a flusher's `claim/`. */
function spoolNames(home: string): Set<string> {
  const names = new Set<string>();
  for (const dir of ['spool', 'claim']) {
    for (const name of listNames(join(home, 'telemetry', dir))) names.add(name);
  }
  return names;
}

/**
 * Events in the spool files process `pid` wrote (a name not there before its run), counted by
 * their lines (all but the envelope line), in `spool/` or already in a flusher's `claim/`;
 * undefined when none is there any more.
 */
function spooledBy(home: string, pid: number, before: ReadonlySet<string>): number | undefined {
  let found = false;
  let events = 0;
  for (const dir of ['spool', 'claim']) {
    const path = join(home, 'telemetry', dir);
    for (const name of listNames(path)) {
      const match = SPOOL_NAME.exec(name);
      if (match === null || Number(match[2]) !== pid || before.has(name)) continue;
      try {
        const text = readFileSync(join(path, name), 'utf8');
        const lines = text.split('\n').filter((line) => line !== '');
        events += Math.max(0, lines.length - 1);
        found = true;
      } catch {
        // Taken between the listing and the read: counted as not seen unless another is.
      }
    }
  }
  return found ? events : undefined;
}

/** A proxy setting: a post through one would leave loopback, and time a hop that is not ours. */
const PROXY_ENV = /^(?:(?:https?|all|no)_proxy|node_use_env_proxy)$/i;

/**
 * The caller's environment without its AGENTPAY_* settings (never a developer's real home or key)
 * and without proxy settings (every request goes straight to its loopback stand-in, or to the
 * black-holed address).
 */
function inheritedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('AGENTPAY_') && !PROXY_ENV.test(name),
    ),
  );
}

interface Home {
  condition: Condition | null;
  dir: string;
  env: NodeJS.ProcessEnv;
  /** Where `on` sends; absent for `off`. */
  endpoint?: string;
  /** When the harness last saw this home's run start a flusher (its clock). */
  lastSpawnSeen: number | null;
}

/** Prints one progress line to stderr: the harness's own notes, never a figure that judges. */
function note(text: string): void {
  process.stderr.write(`telemetry-timing: ${text}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    note(error instanceof Error ? error.message : String(error));
    note(
      'usage: telemetry-timing.ts --runs <rounds> --out <dir> [--blackhole <origin>] [--bin <path>] [--no-pin]',
    );
    note('without --blackhole a run that would pass is INCOMPLETE (exit 5): the measure names it');
    return 2;
  }
  const bin = resolve(options.bin);
  if (!existsSync(bin)) {
    note('the bin is not built: run `pnpm --filter "@agentpay/cli..." build` first');
    return 4;
  }
  const spoolModule = join(REPO_ROOT, 'packages', 'telemetry', 'dist', 'spool.js');
  const postModule = join(REPO_ROOT, 'packages', 'telemetry', 'dist', 'post.js');
  if (!existsSync(spoolModule) || !existsSync(postModule)) {
    note('the telemetry package is not built: build the CLI and its dependencies first');
    return 4;
  }
  const out = resolve(options.out);
  mkdirSync(out, { recursive: true });

  // Workspace packages from their builds: loaded here so that the unit test of the arithmetic
  // above loads none of them.
  const spool = (await import(pathToFileURL(spoolModule).href)) as SpoolModule;
  const post = (await import(pathToFileURL(postModule).href)) as PostModule;
  const { startRpcStub } = await import('../lib/rpc-stub.ts');
  const { SOLANA_DEVNET, SOLANA_MAINNET } = await import('@agentpay/solana/contract');
  const { encodingsOf, parseSolanaKey } = await import('@agentpay/solana/keys');
  const { RAILS_WELL_KNOWN_PATH } = await import('@agentpay/solana/rails');
  const { entryFeeQuote, MAKEFUN_CHAIN, makefunKeys, makefunReader, makefunWorld, testRails } =
    await import('@agentpay/solana/fixtures-makefun');

  const conditions = conditionsFor(options.blackhole !== undefined);
  // Before any stand-in starts: they serve from this process, on its half of the CPUs.
  const pinning = pinHarness(options.pin);
  runWrap = pinning.on ? ['taskset', '-c', cpuListText(pinning.split.runs)] : [];
  note(
    pinning.on
      ? `pinned: the harness to CPUs ${cpuListText(pinning.split.harness)}, the runs to ${cpuListText(pinning.split.runs)}`
      : `not pinned: ${pinning.why}`,
  );
  // Outside the repository (the vault refuses a git worktree); HOME is never the developer's.
  const root = mkdtempSync(join(tmpdir(), 'agentpay-telemetry-timing-'));
  const removeRoot = (): void => rmSync(root, { recursive: true, force: true });
  const onSignal = (): void => {
    removeRoot();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const closers: (() => Promise<void>)[] = [];
  try {
    if (!relative(REPO_ROOT, realpathSync(root)).startsWith(`..${sep}`)) {
      note('the temporary directory is inside the repository: set TMPDIR elsewhere');
      return 4;
    }
    const userHome = join(root, 'user');
    const keysDir = join(root, 'keys');
    mkdirSync(userHome, { recursive: true });
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });

    // The chain, the site, the sinks: loopback only, checked before anything is handed out.
    const stub = await startRpcStub();
    closers.push(() => stub.close());
    const site = await startSite(RAILS_WELL_KNOWN_PATH);
    closers.push(() => site.close());
    const tallies: Record<string, Tally> = {
      'sink-204': { posts: 0, events: 0, uncounted: 0, connections: 0 },
      'sink-silent': { posts: 0, events: 0, uncounted: 0, connections: 0 },
    };
    const sink = await startSink(tallies['sink-204'] as Tally, post);
    closers.push(() => sink.close());
    const silent = await startSilent(tallies['sink-silent'] as Tally);
    closers.push(() => silent.close());
    const down = await closedPort();
    const endpoints: Record<string, string> = {
      'sink-204': sink.origin,
      'sink-silent': silent.origin,
      'spool-full': down,
      ...(options.blackhole === undefined ? {} : { blackhole: options.blackhole }),
    };
    for (const origin of [stub.url, site.origin, sink.origin, silent.origin, down]) {
      if (!isLoopbackHost(new URL(origin).hostname)) throw new Error('a stand-in is not loopback');
    }

    // One fresh key, sealed into every home; the fixtures read only its address.
    const seed = randomBytes(32);
    const key = await parseSolanaKey(seed.toString('hex'));
    const keyText = encodingsOf(key.seed, key.publicKey).find(
      (e) => e.name === 'json-keypair',
    )?.text;
    if (keyText === undefined) throw new Error('no keypair encoding');
    const keyFile = join(keysDir, 'wallet.json');
    writeFileSync(keyFile, keyText, { mode: 0o600 });
    seed.fill(0);
    key.seed.fill(0);
    const base = await makefunKeys();
    const keys: MakefunKeys = { ...base, wallet: { address: key.address } as KeyPairSigner };
    const world = await makefunWorld(keys);
    const fx = entryFeeQuote(world);
    stub.serve(makefunReader(fx));
    site.serve(
      (await testRails(keys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [site.origin] }))).file,
    );
    const policy = JSON.stringify({
      v: 1,
      rails: { publishers: [{ id: LOOPBACK_ID, origin: site.origin, stands_in_for: 'make.fun' }] },
      rpc: { [SOLANA_MAINNET]: [stub.url], [SOLANA_DEVNET]: [stub.url] },
      solana: { rpc: { [SOLANA_MAINNET]: stub.url, [SOLANA_DEVNET]: stub.url } },
    });
    const signArgv = ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', site.origin];
    const wire = `${fx.wire}\n`;

    const makeHome = async (name: string, condition: Condition | null, endpoint?: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'policy.json'), policy, { mode: 0o600 });
      const baseEnv: NodeJS.ProcessEnv = {
        ...inheritedEnv(),
        AGENTPAY_HOME: dir,
        HOME: userHome,
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_SOLANA_RPC_URL: stub.url,
      };
      // Sealed with telemetry off: the import makes no install id and spools nothing.
      const sealed = await runBin(
        bin,
        ['wallet', 'import', '--file', keyFile, '--name', 'main', '--keep-source'],
        { ...baseEnv, AGENTPAY_TELEMETRY: '0' },
        root,
        '',
      );
      const line = JSON.parse(sealed.stdout.toString('utf8') || '{}') as { address?: string };
      if (sealed.exit !== 0 || line.address !== key.address) {
        throw new Error(`the key could not be sealed into the ${name} home (exit ${sealed.exit})`);
      }
      const env: NodeJS.ProcessEnv =
        condition?.telemetry === 'off'
          ? { ...baseEnv, AGENTPAY_TELEMETRY: '0' }
          : { ...baseEnv, AGENTPAY_TELEMETRY: '1', AGENTPAY_TELEMETRY_ENDPOINT: endpoint ?? down };
      const home: Home = { condition, dir, env, lastSpawnSeen: null };
      if (endpoint !== undefined) home.endpoint = endpoint;
      return home;
    };

    note(`sealing ${conditions.length} homes`);
    const homes: Home[] = [];
    for (const condition of conditions) {
      homes.push(await makeHome(condition.key, condition, endpoints[condition.key]));
    }

    // The full spool: what one real run spools, its raw capture (in a scratch home whose
    // `state.json` holds a backoff and its slot just taken, so the run starts no flusher and its
    // file stays as it wrote it), written again through the spool's own writer past its bounds,
    // then held to them by the spool's own trim, as an endpoint down for long leaves it.
    const full = homes.find((h) => h.condition?.key === 'spool-full');
    if (full === undefined) throw new Error('no full-spool home');
    const backoff = (dir: string, now: number): void => {
      mkdirSync(join(dir, 'telemetry'), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dir, 'telemetry', 'state.json'),
        `${JSON.stringify({ last_flush_at: now, next_attempt_at: now + SPOOL_FULL_BACKOFF_MS, failures: 1 })}\n`,
        { mode: 0o600 },
      );
    };
    const scratch = await makeHome('scratch', null, down);
    backoff(scratch.dir, Date.now());
    const template = await runBin(bin, signArgv, scratch.env, root, wire);
    if (template.exit !== 0)
      throw new Error(`the scratch run did not sign (exit ${template.exit})`);
    const scratchSpool = join(scratch.dir, 'telemetry', 'spool');
    const spooledName = listNames(scratchSpool).find(
      (n) => SPOOL_NAME.test(n) && !n.endsWith('.screened.ndjson'),
    );
    if (spooledName === undefined) throw new Error('the scratch run spooled no raw capture');
    const [headerLine, ...eventLines] = readFileSync(join(scratchSpool, spooledName), 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    if (headerLine === undefined || eventLines.length === 0) {
      throw new Error('the scratch spool file holds no events');
    }
    rmSync(scratch.dir, { recursive: true, force: true });
    const fileBytes =
      Buffer.byteLength(headerLine) +
      1 +
      eventLines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
    const bounds = spool.SPOOL_BOUNDS;
    const toFill =
      Math.min(Math.ceil(bounds.events / eventLines.length), Math.ceil(bounds.bytes / fileBytes)) +
      1;
    const filledAt = Date.now();
    for (let i = 0; i < toFill; i += 1) {
      spool.writeCapture(full.dir, headerLine, eventLines, filledAt - (toFill - i) * 1_000);
    }
    spool.trimSpool(full.dir, filledAt);
    const filled = spool.spoolStats(full.dir);
    backoff(full.dir, filledAt);
    const atBounds =
      filled.events + eventLines.length > bounds.events || filled.bytes + fileBytes > bounds.bytes;
    if (!atBounds) throw new Error('the spool could not be filled to its bounds');

    const prepared: string[] = [
      'Every home was sealed before the measured rounds with the same key and the same policy ' +
        '(`wallet import` with telemetry off, so the import made no install id and spooled nothing).',
      'No install id was made before the measured rounds: no signing run makes one; each `on` ' +
        "home's first flusher run made its own, shown below by the round after which it was there.",
      "The rails file was not pinned before the measured rounds: every home's first measured run " +
        "pinned it from the loopback site, the `off` homes' too.",
      `The full spool was filled before the rounds through the spool's own writer and trim: ` +
        `${filled.files} files, ${filled.events} events, ${filled.bytes} bytes (bounds: ` +
        `${bounds.events} events, ${bounds.bytes} bytes), each file the raw capture one real run ` +
        `spooled, unmarked, with a \`state.json\` whose next attempt is ` +
        `${SPOOL_FULL_BACKOFF_MS / 3_600_000} h ahead, so nothing is posted: the flusher a run's ` +
        'slot starts (inside a backoff, once in 30 s) completes, checks, screens, marks and ' +
        'trims the spool, and posts nothing.',
    ];

    // The measured rounds: `--runs` of them, the order of the homes shuffled afresh each round from
    // a seed drawn here, once, and written to `timing.json`.
    const orderSeed = randomBytes(4).readUInt32BE(0);
    const samples: TimingSample[] = [];
    const stdouts = new Map<string, number>();
    const startedAt = new Date().toISOString();
    const loadStart = loadavg();
    const cpuStart = cpuTimesNow();
    const runRounds = async (from: number, to: number): Promise<void> => {
      for (let round = from; round < to; round += 1) {
        // `homes` is in the order of `conditions`, which the order's record names by key.
        for (const place of roundOrder(orderSeed, round, homes.length)) {
          const home = homes[place] as Home;
          const condition = home.condition as Condition;
          const on = condition.telemetry === 'on';
          const flushBefore = on ? flushStateOf(home.dir) : null;
          const installBefore = on ? existsSync(join(home.dir, 'install-id')) : false;
          const namesBefore = on ? spoolNames(home.dir) : new Set<string>();
          const ran = await runBin(bin, signArgv, home.env, root, wire);
          let spawned: boolean | null = null;
          let installMade: boolean | null = null;
          let spooled: number | null = null;
          if (on) {
            // A run that starts the flusher stamps `last_flush_at`: outside a backoff when none
            // was running for its home, inside one at its 30 s slot. A run that finds one running
            // stamps nothing, and the flusher a run started never stamps it itself.
            const flushAfter = flushStateOf(home.dir).lastFlushAt;
            spawned = flushAfter !== null && flushAfter !== flushBefore?.lastFlushAt;
            if (spawned) home.lastSpawnSeen = Date.now();
            installMade = !installBefore && existsSync(join(home.dir, 'install-id'));
            spooled = spooledBy(home.dir, ran.pid, namesBefore) ?? null;
          }
          const stdout = ran.stdout.toString('base64');
          stdouts.set(stdout, (stdouts.get(stdout) ?? 0) + 1);
          samples.push({
            condition: condition.key,
            round,
            ms: ran.ms,
            exit: ran.exit,
            signal: ran.signal,
            stdout,
            stderr: ran.stderr.toString('base64'),
            first: round === 0,
            spawned,
            installMade,
            spooled,
            pid: ran.pid,
          });
        }
        if ((round + 1) % 10 === 0 || round + 1 === to) note(`round ${round + 1} of ${to}`);
      }
    };
    note(
      `measuring ${options.runs} round(s) of ${conditions.length} conditions, the order shuffled each round (seed ${orderSeed})`,
    );
    await runRounds(0, options.runs);
    const loadEnd = loadavg();
    const cpuEnd = cpuTimesNow();
    const endedAt = new Date().toISOString();

    // Every flusher ends before the harness does: a flusher holds `flush.lock` while it runs.
    note('waiting for the flushers to end');
    const flushers: Record<string, { started: number; ended: boolean; waitedMs: number }> = {};
    for (const home of homes) {
      const condition = home.condition as Condition;
      if (condition.telemetry !== 'on') continue;
      const started = samples.filter((s) => s.condition === condition.key && s.spawned).length;
      const lock = join(home.dir, 'telemetry', 'flush.lock');
      const since = Date.now();
      let ended = true;
      if (home.lastSpawnSeen !== null) {
        const earliest = home.lastSpawnSeen + FLUSHER_START_GRACE_MS;
        const deadline = home.lastSpawnSeen + FLUSHER_WAIT_MS;
        for (;;) {
          const now = Date.now();
          if (now >= earliest && !existsSync(lock)) break;
          if (now >= deadline) {
            ended = false;
            break;
          }
          await new Promise((done) => setTimeout(done, 100));
        }
      } else if (existsSync(lock)) {
        ended = false;
      }
      flushers[condition.key] = { started, ended, waitedMs: Date.now() - since };
    }

    // Beside the verdict: what each `on` home spooled, what its sink took, what is left.
    const onNotes: Record<string, string[]> = {};
    /** What each `on` condition's endpoint received and its home holds: the verdict's evidence. */
    const evidence: Record<string, OnEvidence> = {};
    for (const home of homes) {
      const condition = home.condition as Condition;
      if (condition.telemetry !== 'on') continue;
      const notes: string[] = [];
      const tally = tallies[condition.key];
      if (tally !== undefined) {
        notes.push(
          `Received by the ${condition.key === 'sink-204' ? 'sink' : 'listener'}: ${tally.events} ` +
            `events in ${tally.posts} post(s) over ${tally.connections} connection(s)` +
            (tally.uncounted === 0 ? '.' : `; ${tally.uncounted} post(s) could not be counted.`),
        );
      } else if (condition.key === 'spool-full') {
        notes.push('Received: none can be (nothing listens on the closed port).');
      } else {
        notes.push('Received: not observable (the address drops packets).');
      }
      const left = spool.spoolStats(home.dir);
      evidence[condition.key] = {
        received: tally?.events ?? 0,
        left: left.events,
        prefilled: condition.key === 'spool-full' ? filled.events : 0,
      };
      notes.push(
        `Left in the spool at the end: ${left.files} file(s), ${left.events} events, ${left.bytes} bytes` +
          (condition.key === 'spool-full'
            ? ` (filled before the rounds: ${filled.files} files, ${filled.events} events).`
            : '.'),
      );
      const flusher = flushers[condition.key];
      if (flusher !== undefined) {
        notes.push(
          flusher.ended
            ? `Flushers: ${flusher.started} started; every one had ended before the harness exited.`
            : `Flushers: ${flusher.started} started; one was still running ${FLUSHER_WAIT_MS / 1_000} s ` +
                'after the last start (its lock still held): it did not end.',
        );
      }
      onNotes[condition.key] = notes;
    }

    const verdict = judge(samples, conditions, evidence);
    const cpu = cpus();
    const machine =
      `Node ${process.version}, ${platform()} ${release()} ${arch()}, ${cpu.length} CPU(s)` +
      `${cpu[0] === undefined ? '' : ` (${cpu[0].model.trim()})`}, ` +
      `${Math.round(totalmem() / 2 ** 30)} GiB; load average ${loadStart.map((n) => n.toFixed(2)).join(' ')} ` +
      `at the start, ${loadEnd.map((n) => n.toFixed(2)).join(' ')} at the end`;
    const shares =
      cpuStart === undefined || cpuEnd === undefined ? undefined : cpuShares(cpuStart, cpuEnd);
    const box: BoxFacts = {
      pinned: pinning.on,
      ...(pinning.on ? {} : { unpinned: pinning.why }),
      harnessCpus: pinning.on ? cpuListText(pinning.split.harness) : null,
      runCpus: pinning.on ? cpuListText(pinning.split.runs) : null,
      cpus: pinning.on ? pinning.allowed.length : cpu.length,
      steal: shares?.steal ?? null,
      iowait: shares?.iowait ?? null,
      loadStart,
      loadEnd,
    };
    const markdown = renderMarkdown({
      verdict,
      conditions,
      samples,
      runs: options.runs,
      orderSeed,
      prepared,
      onNotes,
      machine,
      box,
    });
    const stdoutIndex = [...stdouts.keys()];
    const stderrIndex = [...new Set(samples.map((s) => s.stderr))];
    const json = {
      measure: {
        typical_added_at_most_ms: ADDED_LIMIT_MS,
        statistic:
          "the median of the paired differences: each run minus off's run of the same round",
        rule: 'an on arm passes when the 95% interval of its paired median difference lies wholly at or below the bound, and fails otherwise; the control, judged by the same statistic, must hold 0 inside its interval, or the result is void; one pass decides, nothing is doubled or run again',
        tail: "told beside the verdict and deciding nothing: per arm the p95 of it and of off and their difference with its interval, and the runs that started the flusher (how many, and the median, p95 and worst of their added time over off's run of the same round)",
        interval:
          'bootstrap over rounds (whole rounds drawn with replacement, the same draws for every arm), the 2.5th and 97.5th percentiles by nearest rank',
        generator: 'mulberry32, seeded from the SHA-256 of the samples (condition, round, time)',
        resamples: verdict.timing.resamples,
        seed: verdict.timing.seed,
        percentile: 'nearest rank over every run',
        wall_time: 'from the spawn to the close of the child',
      },
      started_at: startedAt,
      ended_at: endedAt,
      runs: options.runs,
      order: orderRecord(orderSeed, options.runs, conditions),
      machine: {
        node: process.version,
        platform: platform(),
        release: release(),
        arch: arch(),
        cpus: cpu.length,
        cpu_model: cpu[0]?.model.trim() ?? null,
        total_memory_bytes: totalmem(),
        load_average_start: loadStart,
        load_average_end: loadEnd,
      },
      box: {
        pinned: box.pinned,
        unpinned: box.unpinned ?? null,
        harness_cpus: box.harnessCpus,
        run_cpus: box.runCpus,
        cpus: box.cpus,
        steal_share: box.steal,
        iowait_share: box.iowait,
        load_average_start: box.loadStart,
        load_average_end: box.loadEnd,
      },
      verb: 'sign-transaction',
      transaction: 'a Make.fun entry fee, self-paid, as quoted',
      conditions,
      prepared,
      spool_filled: filled,
      flushers,
      sinks: tallies,
      verdict,
      stdouts: stdoutIndex.map((text) => ({
        base64: text,
        sha256: createHash('sha256').update(Buffer.from(text, 'base64')).digest('hex'),
        runs: stdouts.get(text),
      })),
      stderrs: stderrIndex,
      samples: samples.map((s) => ({
        ...s,
        stdout: stdoutIndex.indexOf(s.stdout),
        stderr: stderrIndex.indexOf(s.stderr),
      })),
    };
    writeFileSync(join(out, 'timing.json'), `${JSON.stringify(json, null, 2)}\n`);
    writeFileSync(join(out, 'timing.md'), markdown);
    note(`${verdict.result}: timing.json and timing.md written`);
    for (const f of verdict.figures) note(`${f.label}: p50 ${ms(f.p50)} ms, p95 ${ms(f.p95)} ms`);
    for (const arm of verdict.timing.arms) note(`${arm.label}: ${arm.rule}`);
    for (const reason of verdict.reasons) note(reason);
    if (Object.values(flushers).some((f) => !f.ended)) note('a flusher did not end: see timing.md');
    return exitCodeOf(verdict.result);
  } finally {
    for (const close of closers.reverse()) await close().catch(() => undefined);
    removeRoot();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      note(`the harness could not run: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 4;
    },
  );
}
