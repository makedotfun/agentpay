// The timing harness's arithmetic on fixed samples and a fixed seed: the nearest-rank percentile,
// the bootstrap over rounds, the shuffled order of the arms, and the verdict (an `on` arm whose
// paired median difference has its interval wholly at or under 5 ms passes, whatever its p95
// difference; one whose interval reaches above 5 ms fails; a control whose paired median interval
// does not hold 0 voids; nothing asks for more rounds; one differing stdout byte fails; an `on`
// condition that recorded nothing fails; a run with no black-holed condition is incomplete).
// The harness itself spawns the built bin and is run by hand, never by the unit tests.
import { describe, expect, it } from 'vitest';
import {
  ADDED_LIMIT_MS,
  BLACKHOLE_KEY,
  BOOTSTRAP_RESAMPLES,
  bootstrapArms,
  boxLine,
  type Condition,
  conditionsFor,
  cpuListText,
  cpuShares,
  cpuTimesOf,
  DEFAULT_RUNS,
  EVENTS_PER_RUN,
  exitCodeOf,
  judge,
  type OnEvidence,
  ORDER_RULE,
  onDetails,
  orderRecord,
  PIN_MIN_CPUS,
  parseCpuList,
  parseOptions,
  percentile,
  type Report,
  renderMarkdown,
  roundOrder,
  seededRandom,
  seedOf,
  splitCpus,
  type TimingSample,
  timingOf,
} from './telemetry-timing.ts';

/** The signed line every run is meant to print, as the harness keeps it (base64 of the bytes). */
const LINE = Buffer.from('{"ok":true,"signature":"abc"}\n').toString('base64');

const OFF: Condition = { key: 'off', label: 'off', role: 'off', telemetry: 'off' };
const CONTROL: Condition = {
  key: 'control',
  label: 'off again',
  role: 'control',
  telemetry: 'off',
};
const ON: Condition = { key: 'sink-204', label: 'on, sink 204', role: 'on', telemetry: 'on' };
const BLACKHOLE: Condition = {
  key: BLACKHOLE_KEY,
  label: 'on, a black hole',
  role: 'on',
  telemetry: 'on',
};
/** Every condition a run that can pass measures: the black-holed one among them. */
const SET: readonly Condition[] = [OFF, CONTROL, ON, BLACKHOLE];
/** A run without `--blackhole`. */
const NO_BLACKHOLE: readonly Condition[] = [OFF, CONTROL, ON];
/** No endpoint or spool evidence: every run's own spool file was counted. */
const NO_EVIDENCE: Readonly<Record<string, OnEvidence>> = {};

/** 100 + i ms for i in 0..19: p50 109, p95 118 by nearest rank. */
const BASE: readonly number[] = Array.from({ length: 20 }, (_, i) => 100 + i);

function samples(
  condition: Condition,
  times: readonly number[],
  change: (sample: TimingSample, index: number) => TimingSample = (s) => s,
): TimingSample[] {
  return times.map((ms, round) =>
    change(
      {
        condition: condition.key,
        round,
        ms,
        exit: 0,
        signal: null,
        stdout: LINE,
        stderr: '',
        first: round === 0,
        spawned: condition.telemetry === 'on' ? round === 0 : null,
        installMade: condition.telemetry === 'on' ? round === 0 : null,
        spooled: condition.telemetry === 'on' ? 2 : null,
      },
      round,
    ),
  );
}

function shifted(by: number): number[] {
  return BASE.map((ms) => ms + by);
}

/** The order generator's seed the rendered pages here are given. */
const ORDER_SEED = 4242;

/** `timing.md` for these samples, every other part of the report empty. */
function rendered(
  all: readonly TimingSample[],
  conditions: readonly Condition[],
  extra: Partial<Report> = {},
): string {
  return renderMarkdown({
    verdict: judge(all, conditions, NO_EVIDENCE),
    conditions,
    samples: all,
    runs: BASE.length,
    orderSeed: ORDER_SEED,
    prepared: [],
    onNotes: {},
    machine: 'node v24, linux x64, 16 cpus',
    ...extra,
  });
}

describe('percentile (nearest rank, never interpolated)', () => {
  it('answers a value that was measured', () => {
    expect(percentile(BASE, 50)).toBe(109);
    expect(percentile(BASE, 95)).toBe(118);
    expect(percentile(BASE, 100)).toBe(119);
    expect(percentile([7], 95)).toBe(7);
  });

  it('sorts a copy and leaves the input alone', () => {
    const input = [5, 1, 4, 2, 3];
    expect(percentile(input, 50)).toBe(3);
    expect(input).toEqual([5, 1, 4, 2, 3]);
  });

  it('takes the rank upward: p95 of 200 runs is the 190th smallest', () => {
    const runs = Array.from({ length: 200 }, (_, i) => i + 1);
    expect(percentile(runs, 95)).toBe(190);
    expect(percentile(runs, 50)).toBe(100);
    // 1..19 has no 95th sample: the rank rounds up to the 19th, the slower one.
    expect(
      percentile(
        Array.from({ length: 19 }, (_, i) => i + 1),
        95,
      ),
    ).toBe(19);
  });

  it('refuses no samples, and a percentile outside (0, 100]', () => {
    expect(() => percentile([], 95)).toThrow(RangeError);
    expect(() => percentile([1], 0)).toThrow(RangeError);
    expect(() => percentile([1], 101)).toThrow(RangeError);
    expect(() => percentile([1, Number.NaN], 50)).toThrow(RangeError);
  });
});

describe('judge', () => {
  it('passes an on arm whose paired median difference lies wholly under 5 ms', () => {
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, shifted(4)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.result).toBe('PASS');
    expect(verdict.identical).toBe(true);
    expect(verdict.figures.find((f) => f.key === 'sink-204')?.p95).toBe(122);
    const on = verdict.timing.arms.find((a) => a.key === 'sink-204');
    expect(on).toMatchObject({ medianDiff: 4, decision: 'pass' });
    expect(on?.medianInterval).toEqual({ low: 4, high: 4 });
    expect(verdict.timing.arms.find((a) => a.role === 'control')?.decision).toBe('holds-zero');
  });

  it('passes an arm whose paired median interval is at or under 5 ms, though its p95 difference is far over', () => {
    // Seventeen rounds 1 ms over off, three 300 ms over: the tail is long, the typical run is not.
    const tailed = BASE.map((ms, i) => ms + (i >= 17 ? 300 : 1));
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, tailed),
      ],
      SET,
      NO_EVIDENCE,
    );
    const on = verdict.timing.arms.find((a) => a.key === 'sink-204');
    expect(on?.p95Diff).toBeGreaterThan(200);
    expect(on?.p95Interval.high).toBeGreaterThan(ADDED_LIMIT_MS);
    expect(on?.medianInterval).toEqual({ low: 1, high: 1 });
    expect(on?.decision).toBe('pass');
    expect(verdict.result).toBe('PASS');
    expect(verdict.reasons).toEqual([]);
  });

  it('fails an on arm whose paired median difference lies wholly above 5 ms', () => {
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, shifted(6)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.result).toBe('FAIL');
    expect(verdict.timing.arms.find((a) => a.key === 'sink-204')?.decision).toBe('fail');
    expect(verdict.reasons.join('\n')).toMatch(
      /on, sink 204: its paired median difference's interval \(\+6\.000 to \+6\.000 ms\) reaches above 5 ms: FAIL/,
    );
  });

  it('holds the bound itself: an interval ending at exactly 5 ms passes, anything over it fails', () => {
    expect(ADDED_LIMIT_MS).toBe(5);
    const at = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, shifted(5)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(at.result).toBe('PASS');
    const over = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, shifted(5.001)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(over.result).toBe('FAIL');
  });

  it('fails an arm whose interval reaches above 5 ms though its median is under it (+4.19, 3.31 to 5.08)', () => {
    // Twenty-one rounds whose paired differences are 3.31, 4.19 and 5.08 ms, seven each: the
    // median is 4.19, and the bootstrap's medians reach both outer values.
    const rounds = 21;
    const offTimes = Array.from({ length: rounds }, (_, i) => 400 + ((i * 37) % 23) * 3);
    const added = [3.31, 4.19, 5.08];
    const all = [
      ...samples(OFF, offTimes),
      ...samples(CONTROL, offTimes),
      ...samples(ON, offTimes),
      ...samples(
        BLACKHOLE,
        offTimes.map((ms, i) => ms + (added[i % 3] as number)),
      ),
    ];
    const verdict = judge(all, SET, NO_EVIDENCE);
    const hole = verdict.timing.arms.find((a) => a.key === BLACKHOLE_KEY);
    expect(hole?.medianDiff).toBeCloseTo(4.19, 9);
    expect(hole?.medianInterval.low).toBeCloseTo(3.31, 9);
    expect(hole?.medianInterval.high).toBeCloseTo(5.08, 9);
    expect(hole?.decision).toBe('fail');
    expect(verdict.result).toBe('FAIL');
    expect(verdict.reasons.join('\n')).toMatch(/on, a black hole: .*reaches above 5 ms: FAIL/);
  });

  it('decides on one pass: nothing asks for more rounds, and an arm 0 or 10 ms over in turn fails', () => {
    /** An arm 0 ms or 10 ms over off in turn: its paired median interval reaches past 5. */
    const split = BASE.map((ms, i) => ms + (i % 2 === 0 ? 0 : 10));
    const all = [
      ...samples(BLACKHOLE, BASE),
      ...samples(OFF, BASE),
      ...samples(CONTROL, BASE),
      ...samples(ON, split),
    ];
    const verdict = judge(all, SET, NO_EVIDENCE);
    const arm = verdict.timing.arms.find((a) => a.key === 'sink-204');
    expect(arm?.medianInterval.low).toBeLessThanOrEqual(5);
    expect(arm?.medianInterval.high).toBeGreaterThan(5);
    expect(arm?.decision).toBe('fail');
    expect(verdict.result).toBe('FAIL');
    // No result of any kind carries a request for more rounds.
    const noisyControl = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, shifted(0.5)),
        ...samples(ON, BASE),
      ],
      SET,
      NO_EVIDENCE,
    );
    const passing = judge(
      SET.flatMap((c) => samples(c, BASE)),
      SET,
      NO_EVIDENCE,
    );
    for (const v of [verdict, noisyControl, passing]) {
      expect(Object.keys(v.timing).sort()).toEqual(
        ['arms', 'reasons', 'resamples', 'result', 'seed'].sort(),
      );
      expect(v.reasons.join('\n')).not.toMatch(/doubl|again/i);
      expect(rendered(all, SET, { verdict: v })).not.toMatch(/doubl/i);
    }
  });

  it('voids the result when the control does not hold 0 inside its paired median interval', () => {
    const all = [
      ...samples(BLACKHOLE, BASE),
      ...samples(OFF, BASE),
      ...samples(CONTROL, shifted(0.5)),
      ...samples(ON, shifted(1)),
    ];
    const verdict = judge(all, SET, NO_EVIDENCE);
    expect(verdict.timing.arms.find((a) => a.role === 'control')).toMatchObject({
      decision: 'excludes-zero',
      medianInterval: { low: 0.5, high: 0.5 },
    });
    expect(verdict.result).toBe('VOID');
    expect(verdict.reasons.join('\n')).toMatch(
      /The control does not hold 0 inside its paired median difference's interval \(\+0\.500 to \+0\.500 ms\): the result is VOID \(the box, not the build\)/,
    );
    // A faster control is no better.
    const faster = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, shifted(-2.5)),
        ...samples(ON, BASE),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(faster.result).toBe('VOID');
  });

  it('judges the control by its paired median, not its p95: a long tail on the control voids nothing', () => {
    const tailed = BASE.map((ms, i) => ms + (i >= 17 ? 300 : 0));
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, tailed),
        ...samples(ON, shifted(2)),
      ],
      SET,
      NO_EVIDENCE,
    );
    const control = verdict.timing.arms.find((a) => a.role === 'control');
    expect(control?.p95Diff).toBeGreaterThan(200);
    expect(control?.p95Interval.high).toBeGreaterThan(ADDED_LIMIT_MS);
    expect(control?.medianInterval).toEqual({ low: 0, high: 0 });
    expect(control?.decision).toBe('holds-zero');
    expect(verdict.result).toBe('PASS');
  });

  it('keeps a timing failure a failure when the control does not hold 0 either', () => {
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, shifted(3)),
        ...samples(ON, shifted(9)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.result).toBe('FAIL');
    expect(verdict.reasons.join('\n')).toMatch(/control.*the failure above stands/);
  });

  it('fails one run whose stdout differs by one byte, however fast every condition is', () => {
    const other = Buffer.from(Buffer.from(LINE, 'base64'));
    other[5] = (other[5] ?? 0) ^ 1;
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, BASE, (s, i) => (i === 7 ? { ...s, stdout: other.toString('base64') } : s)),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.result).toBe('FAIL');
    expect(verdict.identical).toBe(false);
    expect(verdict.differing).toEqual([
      { condition: 'sink-204', round: 7, stdout: true, exit: false },
    ]);
  });

  it('fails a run whose exit differs, and a line that was not signed (exit other than 0)', () => {
    const exitDiffers = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE, (s, i) => (i === 3 ? { ...s, exit: 1 } : s)),
        ...samples(ON, BASE),
      ],
      SET,
      NO_EVIDENCE,
    );
    expect(exitDiffers.result).toBe('FAIL');
    expect(exitDiffers.differing).toEqual([
      { condition: 'control', round: 3, stdout: false, exit: true },
    ]);
    const refused = judge(
      SET.flatMap((c) => samples(c, BASE, (s) => ({ ...s, exit: 4 }))),
      SET,
      NO_EVIDENCE,
    );
    expect(refused.result).toBe('FAIL');
    expect(refused.reasons.join('\n')).toMatch(/exit 4/);
  });

  it('drops no sample: one slow run in twenty is the p95 when it is the 19th', () => {
    const slow = [...BASE.slice(0, 19), 400];
    const verdict = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, slow),
      ],
      SET,
      NO_EVIDENCE,
    );
    // p95 of twenty is the 19th smallest (118), so the one 400 ms run is the p100, not the p95.
    expect(verdict.figures.find((f) => f.key === 'sink-204')?.p95).toBe(118);
    const twoSlow = [...BASE.slice(0, 18), 400, 401];
    const moved = judge(
      [
        ...samples(BLACKHOLE, BASE),
        ...samples(OFF, BASE),
        ...samples(CONTROL, BASE),
        ...samples(ON, twoSlow),
      ],
      SET,
      NO_EVIDENCE,
    );
    // Told beside the verdict, deciding nothing: the typical run added nothing.
    expect(moved.timing.arms.find((a) => a.key === 'sink-204')?.p95Diff).toBe(400 - 118);
    expect(moved.result).toBe('PASS');
  });

  it('refuses a set with no off, no control, no on condition, or a condition with no runs', () => {
    expect(() => judge(samples(OFF, BASE), [OFF, CONTROL, ON], NO_EVIDENCE)).toThrow(/no runs/);
    expect(() => judge([], [OFF, ON], NO_EVIDENCE)).toThrow(/control/);
    expect(() => judge([], [OFF, CONTROL], NO_EVIDENCE)).toThrow(/on/);
  });
});

describe('judge: telemetry ran', () => {
  /** Every condition's runs, all within the bound, the control quiet; `on` changed as given. */
  function runs(
    conditions: readonly Condition[],
    change: (sample: TimingSample, index: number) => TimingSample = (s) => s,
  ): TimingSample[] {
    return conditions.flatMap((c) => samples(c, BASE, c.key === ON.key ? change : (s) => s));
  }

  it('fails an on condition that spooled nothing, every time within the bound, and names it', () => {
    expect(EVENTS_PER_RUN).toBe(2);
    const verdict = judge(
      runs(SET, (s) => ({ ...s, spooled: 0 })),
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.timing.result).toBe('PASS');
    expect(verdict.result).toBe('FAIL');
    const reasons = verdict.reasons.join('\n');
    expect(reasons).toContain('on, sink 204');
    expect(reasons).toMatch(/20 of 20 run\(s\)/);
    expect(reasons).not.toContain('a black hole');
    expect(verdict.accounting.find((a) => a.key === ON.key)).toMatchObject({
      runs: 20,
      counted: 0,
      short: 20,
      accounted: false,
    });
  });

  it('fails a run that spooled its cli.verb but not its wallet.op', () => {
    const verdict = judge(
      runs(SET, (s, i) => (i === 11 ? { ...s, spooled: 1 } : s)),
      SET,
      NO_EVIDENCE,
    );
    expect(verdict.result).toBe('FAIL');
    expect(verdict.reasons.join('\n')).toMatch(/on, sink 204.*1 of 20 run\(s\)/);
  });

  it('fails a condition whose files a flusher took and whose endpoint and spool hold nothing', () => {
    const verdict = judge(
      runs(SET, (s) => ({ ...s, spooled: null })),
      SET,
      { [ON.key]: { received: 0, left: 0, prefilled: 0 } },
    );
    expect(verdict.result).toBe('FAIL');
    expect(verdict.reasons.join('\n')).toMatch(/on, sink 204.*0 received.*40 are needed/);
  });

  it('accounts for runs whose files a flusher took first when the totals close, and fails them two events short', () => {
    // Five of twenty runs' files were taken before they were counted; fifteen were counted (30
    // events). Forty events are needed, two a run: received plus left, less the harness's own.
    const taken = (s: TimingSample, i: number): TimingSample =>
      i % 4 === 1 ? { ...s, spooled: null } : s;
    const closes = judge(runs(SET, taken), SET, {
      [ON.key]: { received: 30, left: 12, prefilled: 2 },
    });
    expect(closes.result).toBe('PASS');
    expect(closes.reasons).toEqual([]);
    expect(closes.accounting.find((a) => a.key === ON.key)).toMatchObject({
      runs: 20,
      counted: 15,
      unseen: 5,
      total: 40,
      closes: true,
      accounted: true,
    });
    const short = judge(runs(SET, taken), SET, {
      [ON.key]: { received: 28, left: 12, prefilled: 2 },
    });
    expect(short.result).toBe('FAIL');
    expect(short.reasons.join('\n')).toMatch(
      /on, sink 204.*5 of 20 run\(s\).*28 received \+ 12 left − 2 written by the harness = 38.*40 are needed/,
    );
    // Without the condition's evidence, a run that was not counted is not accounted for.
    expect(judge(runs(SET, taken), SET, NO_EVIDENCE).result).toBe('FAIL');
  });

  it('is INCOMPLETE, never PASS, with no black-holed condition, and PASS with it', () => {
    const without = judge(runs(NO_BLACKHOLE), NO_BLACKHOLE, NO_EVIDENCE);
    expect(without.result).toBe('INCOMPLETE');
    expect(without.reasons.join('\n')).toMatch(/--blackhole/);
    const withIt = judge(runs(SET), SET, NO_EVIDENCE);
    expect(withIt.result).toBe('PASS');
    expect(withIt.reasons).toEqual([]);
    // A black-holed condition that recorded nothing is no proof either.
    const silentHole = judge(
      SET.flatMap((c) =>
        samples(c, BASE, c.key === BLACKHOLE_KEY ? (s) => ({ ...s, spooled: 0 }) : (s) => s),
      ),
      SET,
      NO_EVIDENCE,
    );
    expect(silentHole.result).toBe('FAIL');
    expect(silentHole.reasons.join('\n')).toContain('on, a black hole');
  });

  it('keeps a control off 0 VOID and a time over the bound FAIL with no black-holed condition', () => {
    const noisy = judge(
      [...samples(OFF, BASE), ...samples(CONTROL, shifted(3)), ...samples(ON, shifted(1))],
      NO_BLACKHOLE,
      NO_EVIDENCE,
    );
    expect(noisy.result).toBe('VOID');
    const slow = judge(
      [...samples(OFF, BASE), ...samples(CONTROL, BASE), ...samples(ON, shifted(6))],
      NO_BLACKHOLE,
      NO_EVIDENCE,
    );
    expect(slow.result).toBe('FAIL');
    expect(slow.reasons.join('\n')).toMatch(/reaches above 5 ms: FAIL/);
  });

  it('maps each result to its exit: PASS 0, FAIL 1, VOID 3, INCOMPLETE 5', () => {
    expect(exitCodeOf('PASS')).toBe(0);
    expect(exitCodeOf('FAIL')).toBe(1);
    expect(exitCodeOf('VOID')).toBe(3);
    expect(exitCodeOf('INCOMPLETE')).toBe(5);
  });

  it('says in timing.md why a run without the black hole is INCOMPLETE, and what each on condition recorded', () => {
    const text = rendered(runs(NO_BLACKHOLE), NO_BLACKHOLE);
    expect(text).toMatch(/\*\*INCOMPLETE\*\*/);
    expect(text).toMatch(/--blackhole/);
    expect(text).toMatch(/on, sink 204: 20 of 20 run\(s\) accounted for/);
  });
});

describe('onDetails', () => {
  it("counts the runs that started a flusher apart: how many, and their added time's median, p95 and worst", () => {
    const off = samples(OFF, BASE);
    // Every run started one, round i adding i + 1 ms over off's run of the same round.
    const every = samples(ON, BASE, (s, i) => ({ ...s, ms: s.ms + i + 1, spawned: true }));
    const all = onDetails([...off, ...every], ON, OFF);
    expect(all.spawning).toBe(20);
    // Nearest rank over 1..20: the 10th, the 19th, and the largest.
    expect(all.spawnMedianAdded).toBe(10);
    expect(all.spawnP95Added).toBe(19);
    expect(all.spawnWorstAdded).toBe(20);
    // Two of twenty: 140 against off's 104 at index 4, 130 against 112 at index 12.
    const on = samples(ON, BASE, (s, i) => ({
      ...s,
      ms: i === 4 ? 140 : i === 12 ? 130 : s.ms,
      spawned: i === 4 || i === 12,
    }));
    const details = onDetails([...off, ...on], ON, OFF);
    expect(details.spawning).toBe(2);
    expect(details.spawnMedianAdded).toBe(18);
    expect(details.spawnP95Added).toBe(36);
    expect(details.spawnWorstAdded).toBe(36);
    expect(details.firstMs).toBe(100);
    expect(details.firstAddedOverOffFirst).toBe(0);
    expect(details.spooled).toBe(40);
    expect(details.spooledUnseen).toBe(0);
    expect(details.installMadeRounds).toEqual([0]);
    // None started: no figure.
    const none = onDetails(
      [...off, ...samples(ON, BASE, (s) => ({ ...s, spawned: false }))],
      ON,
      OFF,
    );
    expect(none).toMatchObject({
      spawning: 0,
      spawnMedianAdded: null,
      spawnP95Added: null,
      spawnWorstAdded: null,
    });
  });
});

describe('the order of the arms', () => {
  const ROUNDS = 40;

  it('runs every arm once in each round', () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = roundOrder(ORDER_SEED, round, 5);
      expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    }
    expect(roundOrder(ORDER_SEED, 0, 1)).toEqual([0]);
  });

  it('differs between rounds, and puts different arms ahead of the black-holed one', () => {
    const orders = Array.from({ length: ROUNDS }, (_, r) => roundOrder(ORDER_SEED, r, 5).join());
    expect(new Set(orders).size).toBeGreaterThan(ROUNDS / 2);
    // conditionsFor(true) lists the black hole last (index 4): what runs just before it varies.
    const before = new Set(
      Array.from({ length: ROUNDS }, (_, r) => {
        const order = roundOrder(ORDER_SEED, r, 5);
        return order[order.indexOf(4) - 1] ?? 'first';
      }),
    );
    expect(before.size).toBeGreaterThan(2);
  });

  it('is the same for the same seed, and another for another seed', () => {
    const of = (seed: number): string[] =>
      Array.from({ length: ROUNDS }, (_, r) => roundOrder(seed, r, 5).join());
    expect(of(ORDER_SEED)).toEqual(of(ORDER_SEED));
    expect(of(ORDER_SEED + 1)).not.toEqual(of(ORDER_SEED));
  });

  it("records the seed, the rule and each round's order by condition key, recomputed from the seed", () => {
    const conditions = conditionsFor(true);
    const record = orderRecord(ORDER_SEED, 3, conditions);
    expect(record.seed).toBe(ORDER_SEED);
    expect(record.rule).toBe(ORDER_RULE);
    expect(record.rounds).toHaveLength(3);
    record.rounds.forEach((keys, round) => {
      expect(keys).toEqual(
        roundOrder(ORDER_SEED, round, conditions.length).map((i) => conditions[i]?.key),
      );
      expect([...keys].sort()).toEqual(conditions.map((c) => c.key).sort());
    });
  });
});

describe('parseOptions', () => {
  it('takes the runs, the output directory and an optional black-holed origin', () => {
    const options = parseOptions(['--runs', '5', '--out', 'x', '--blackhole', 'http://192.0.2.1']);
    expect(options.runs).toBe(5);
    expect(options.blackhole).toBe('http://192.0.2.1');
    expect(DEFAULT_RUNS).toBe(1000);
    expect(parseOptions(['--out', 'x']).runs).toBe(1000);
    expect(parseOptions(['--out', 'x']).pin).toBe(true);
    expect(parseOptions(['--out', 'x', '--no-pin']).pin).toBe(false);
  });

  it('refuses no --out, a run count that is not a whole number, and a black hole that is not an origin', () => {
    expect(() => parseOptions(['--runs', '5'])).toThrow(/--out/);
    expect(() => parseOptions(['--runs', '2.5', '--out', 'x'])).toThrow(/--runs/);
    expect(() => parseOptions(['--runs', '0', '--out', 'x'])).toThrow(/--runs/);
    expect(() => parseOptions(['--out', 'x', '--blackhole', 'http://192.0.2.1/v1'])).toThrow(
      /--blackhole/,
    );
    expect(() => parseOptions(['--out', 'x', '--blackhole', 'ftp://192.0.2.1'])).toThrow(
      /--blackhole/,
    );
  });
});

describe('renderMarkdown', () => {
  it('writes the verdict, one row per condition, and keeps the flusher runs out of the verdict', () => {
    const all = [
      ...samples(OFF, BASE),
      ...samples(CONTROL, shifted(3)),
      ...samples(ON, BASE),
      ...samples(BLACKHOLE, BASE),
    ];
    const text = rendered(all, SET, {
      prepared: ['Each home was sealed before the measured rounds.'],
      onNotes: { 'sink-204': ['received by the sink: 40 events'] },
    });
    expect(text).toMatch(/^# /);
    expect(text).toMatch(/\*\*VOID\*\*/);
    expect(text).toMatch(/the box, not the build/);
    for (const condition of SET) expect(text).toContain(condition.label);
    expect(text).toContain('received by the sink: 40 events');
    expect(text).toContain('Each home was sealed before the measured rounds.');
    expect(text).toMatch(/not in the verdict/);
  });

  it('names every condition the harness runs, the black hole only when asked', () => {
    expect(conditionsFor(false).map((c) => c.key)).toEqual([
      'off',
      'control',
      'sink-204',
      'sink-silent',
      'spool-full',
    ]);
    expect(conditionsFor(true).map((c) => c.key)).toContain('blackhole');
  });

  it('runs no silent listener beside a black-holed endpoint: the black hole stands for a dead one', () => {
    expect(conditionsFor(true).map((c) => c.key)).toEqual([
      'off',
      'control',
      'sink-204',
      'spool-full',
      'blackhole',
    ]);
    expect(conditionsFor(true).map((c) => c.key)).not.toContain('sink-silent');
  });

  it('says in timing.md which arm stands for a dead endpoint', () => {
    for (const blackhole of [true, false]) {
      const conditions = conditionsFor(blackhole);
      const text = rendered(
        conditions.flatMap((c) => samples(c, BASE)),
        conditions,
      );
      expect(text).toContain(
        blackhole
          ? 'A dead endpoint is the black-holed one here: the loopback listener that never answers, its stand-in, is not run beside it.'
          : 'A dead endpoint is the loopback listener that never answers here: no black-holed endpoint was given.',
      );
    }
  });
});

describe('the bootstrap over rounds', () => {
  /** Off spread wide round to round, as a busy machine spreads it. */
  const WIDE = BASE.map((ms, i) => ms + ((i * 37) % 23) * 3);

  it('gives a constant difference as both ends of each interval: an arm and off of a round stay together', () => {
    const [arm] = bootstrapArms(
      [
        ...samples(OFF, WIDE),
        ...samples(
          ON,
          WIDE.map((ms) => ms + 3.25),
        ),
      ],
      [OFF, ON],
      7,
    );
    expect(arm).toMatchObject({
      rounds: 20,
      p95Diff: 3.25,
      p95Interval: { low: 3.25, high: 3.25 },
      medianDiff: 3.25,
      medianInterval: { low: 3.25, high: 3.25 },
    });
  });

  it('gives the same intervals for the same seed, and draws otherwise for another', () => {
    const all = [...samples(OFF, WIDE), ...samples(ON, SPLIT_OF(WIDE)), ...samples(CONTROL, BASE)];
    const conditions = [OFF, CONTROL, ON];
    const once = bootstrapArms(all, conditions, 12_345);
    const again = bootstrapArms(all, conditions, 12_345);
    expect(again).toEqual(once);
    // Other seeds draw other rounds: over a few small bootstraps, the ends do not all agree.
    const ends = new Set(
      [1, 2, 3, 4, 5, 6, 7, 8].map((seed) =>
        JSON.stringify(bootstrapArms(all, conditions, seed, 40).map((a) => a.medianInterval)),
      ),
    );
    expect(ends.size).toBeGreaterThan(1);
    // The same generator, the same draws.
    const a = seededRandom(99);
    const b = seededRandom(99);
    const draws = Array.from({ length: 5 }, () => a());
    expect(Array.from({ length: 5 }, () => b())).toEqual(draws);
    for (const x of draws) expect(x >= 0 && x < 1).toBe(true);
  });

  it('is seeded from the samples themselves, so timing.json recomputes it and no seed is chosen', () => {
    const all = [...samples(OFF, WIDE), ...samples(CONTROL, BASE), ...samples(ON, shifted(1))];
    expect(seedOf(all)).toBe(seedOf(all.map((s) => ({ ...s }))));
    const touched = all.map((s, i) => (i === 3 ? { ...s, ms: s.ms + 0.001 } : s));
    expect(seedOf(touched)).not.toBe(seedOf(all));
    const call = timingOf(all, [OFF, CONTROL, ON]);
    expect(call.seed).toBe(seedOf(all));
    expect(call.resamples).toBe(BOOTSTRAP_RESAMPLES);
    expect(BOOTSTRAP_RESAMPLES).toBeGreaterThanOrEqual(2000);
  });

  it('pairs by round whatever order the samples came in, and leaves out a round off did not run', () => {
    const off = samples(OFF, BASE).filter((s) => s.round !== 7);
    const on = samples(ON, shifted(2)).reverse();
    const [arm] = bootstrapArms([...on, ...off], [OFF, ON], 1);
    expect(arm?.rounds).toBe(19);
    expect(arm?.medianInterval).toEqual({ low: 2, high: 2 });
  });
});

/** The given times, 10 ms more in every other round. */
function SPLIT_OF(times: readonly number[]): number[] {
  return times.map((ms, i) => ms + (i % 2 === 0 ? 0 : 10));
}

describe('timing.md', () => {
  it('gives the verdict by the paired median, the tail apart, the flusher starts as their own row, and the order seed', () => {
    const all = [
      ...samples(OFF, BASE),
      ...samples(CONTROL, BASE),
      ...samples(ON, shifted(2)),
      ...samples(BLACKHOLE, BASE),
    ];
    const verdict = judge(all, SET, NO_EVIDENCE);
    const text = rendered(all, SET);
    expect(verdict.result).toBe('PASS');
    expect(text).toContain(`shuffled each round (the generator's seed ${ORDER_SEED}`);
    expect(text).toContain(`${BOOTSTRAP_RESAMPLES} resamples`);
    expect(text).toContain(`seeded ${seedOf(all)}`);
    // The verdict's table: the paired median difference and its interval, and what decided it.
    expect(text).toContain(
      '| on, sink 204 | 20 | +2.000 | +2.000 to +2.000 ms | ' +
        "its paired median difference's interval (+2.000 to +2.000 ms) lies wholly at or below 5 ms: PASS |",
    );
    expect(text).toMatch(
      /\| off again \| 20 \|.*holds 0 inside its paired median difference's interval/,
    );
    // The tail, told after the verdict and deciding nothing: p95 of each, their difference, its interval.
    const tail = text.indexOf('## The tail (told, not judged)');
    expect(tail).toBeGreaterThan(text.indexOf('**PASS**'));
    expect(text.slice(tail)).toContain(
      '| on, sink 204 | 120.000 | 118.000 | +2.000 | +2.000 to +2.000 ms |',
    );
    // The runs that started the flusher, a row of their own: the first round only, 2 ms over off's.
    expect(text.slice(tail)).toContain('| on, sink 204 | 1 | +2.000 | +2.000 | +2.000 |');
    expect(text.slice(tail)).toContain('| on, a black hole | 1 | +0.000 | +0.000 | +0.000 |');
    // The first runs and the install id stay beside the verdict.
    expect(text.indexOf('## Beside the verdict (not in the verdict)')).toBeGreaterThan(tail);
    expect(text).not.toMatch(/doubl|rotated/i);
  });
});

describe('the box: the CPU split and /proc/stat', () => {
  const ids = (count: number): number[] => Array.from({ length: count }, (_, n) => n);

  it('splits 4 and 16 CPUs into two halves, the harness first, and leaves 3 unsplit', () => {
    expect(PIN_MIN_CPUS).toBe(4);
    expect(splitCpus(ids(4))).toEqual({ harness: [0, 1], runs: [2, 3] });
    const sixteen = splitCpus(ids(16));
    expect(sixteen && cpuListText(sixteen.harness)).toBe('0-7');
    expect(sixteen && cpuListText(sixteen.runs)).toBe('8-15');
    expect(splitCpus(ids(3))).toBeUndefined();
    // An odd count gives the runs the larger half; ids as the process may use them, in order.
    expect(splitCpus([9, 2, 4, 3, 8])).toEqual({ harness: [2, 3], runs: [4, 8, 9] });
  });

  it('reads and writes CPU lists as taskset does', () => {
    expect(parseCpuList('0-3,8,10-11\n')).toEqual([0, 1, 2, 3, 8, 10, 11]);
    expect(parseCpuList('5')).toEqual([5]);
    for (const bad of ['', 'x', '3-1', '0-', '1,,2']) {
      expect(parseCpuList(bad), bad).toBeUndefined();
    }
    expect(cpuListText([0, 1, 2, 3, 8, 10, 11])).toBe('0-3,8,10-11');
    expect(cpuListText([4])).toBe('4');
  });

  it("takes steal and iowait as shares of all CPU time between two readings of /proc/stat's cpu line", () => {
    const at = (user: number, idle: number, iowait: number, steal: number): string =>
      `cpu  ${user} 0 100 ${idle} ${iowait} 0 0 ${steal} 50 0\ncpu0 1 2 3 4 5 6 7 8 9 10\nintr 1\n`;
    const before = cpuTimesOf(at(1000, 5000, 100, 40));
    const after = cpuTimesOf(at(1600, 8000, 250, 190));
    // Guest time is counted in user already: the total is the first eight counters.
    expect(before).toEqual({ total: 1000 + 100 + 5000 + 100 + 40, steal: 40, iowait: 100 });
    const shares = before && after ? cpuShares(before, after) : undefined;
    // 600 user + 3000 idle + 150 iowait + 150 steal = 3900 ticks.
    expect(shares?.steal).toBeCloseTo(150 / 3900, 12);
    expect(shares?.iowait).toBeCloseTo(150 / 3900, 12);
    expect(cpuTimesOf('intr 1\n')).toBeUndefined();
    expect(cpuTimesOf('cpu  1 2 3\n')).toBeUndefined();
    expect(before && cpuShares(before, before)).toBeUndefined();
  });

  it('writes the box as one line of facts, pinned or not', () => {
    const facts = {
      cpus: 16,
      steal: 0.0123,
      iowait: 0.0004,
      loadStart: [1, 0.5, 0.25],
      loadEnd: [2, 1, 0.5],
    };
    expect(boxLine({ ...facts, pinned: true, harnessCpus: '0-7', runCpus: '8-15' })).toBe(
      'The box: 16 CPU(s); pinned: the harness and its stand-ins to CPUs 0-7, every run to CPUs 8-15; over the measurement, steal 1.23% and iowait 0.04% of the CPU time; load average 1.00 0.50 0.25 at the start, 2.00 1.00 0.50 at the end.',
    );
    expect(
      boxLine({
        ...facts,
        pinned: false,
        unpinned: 'darwin: pinning is for Linux',
        harnessCpus: null,
        runCpus: null,
        steal: null,
        iowait: null,
      }),
    ).toContain('not pinned (darwin: pinning is for Linux); over the measurement, steal not read');
  });
});
