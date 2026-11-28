// `humanTouches == 0`: with AGENTPAY_E2E=1 every interactive path throws HUMAN_TOUCH_REQUIRED,
// and an actor that hit one says so in its run-dir log. A surface takes a counter before it
// starts its actors and asserts `since() === 0` at the end.

import { runDir } from '../lib/run-dir.ts';
import { countHumanTouches } from '../lib/summary.ts';
import { SURFACES } from '../manifest.ts';

/** Logs that quote the code without an actor asking: the build, vitest, and every surface's TAP. */
export const NOT_ACTOR_LOGS: readonly string[] = [
  'build.log',
  'unit-vitest.log',
  ...SURFACES.map((s) => `${s.name}.log`),
];

export interface HumanTouchCounter {
  /** HUMAN_TOUCH_REQUIRED occurrences across the run-dir actor logs now. */
  total(): number;
  /** Occurrences since this counter was taken. */
  since(): number;
}

export interface HumanTouchCounterOptions {
  /** Default: runDir(). */
  run?: string;
  /** Default: NOT_ACTOR_LOGS. */
  exclude?: readonly string[];
}

/** Scan `<run>/*.log` for HUMAN_TOUCH_REQUIRED, from a baseline taken now. */
export function humanTouchCounter(opts: HumanTouchCounterOptions = {}): HumanTouchCounter {
  const run = opts.run ?? runDir();
  const exclude = opts.exclude ?? NOT_ACTOR_LOGS;
  const total = (): number => countHumanTouches(run, exclude);
  const baseline = total();
  return { total, since: () => total() - baseline };
}
