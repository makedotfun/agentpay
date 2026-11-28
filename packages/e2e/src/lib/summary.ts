import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NetSummary } from './net-log.ts';
import type { OriginDoc } from './origin.ts';
import type { Status } from './outcome.ts';
import type { Survivor } from './spawn.ts';

export const SUMMARY_FILE = 'summary.json';
/** Written by the custody invariant check after each fork surface (fixtures). */
export const INVARIANTS_FILE = 'invariants.json';
/** The string an actor logs when it needed a human: the metric counts these. */
export const HUMAN_TOUCH = 'HUMAN_TOUCH_REQUIRED';

export interface SurfaceResult {
  status: Status;
  reason: string | null;
  /** Run-dir file names this surface left behind (its log first). */
  artifacts: string[];
  ms: number;
}

export interface CustodySummary {
  file: string;
  /** False when any custody invariant broke, null when the file says neither. */
  ok: boolean | null;
  violations: number | null;
}

/**
 * `<run>/summary.json`: the run's summary (startedAt, finishedAt, mode, hidden, origin, metric,
 * manifest, surfaces) plus `humanTouches`, `custody`, `net` and `survivors`.
 */
export interface SummaryDoc {
  startedAt: string;
  finishedAt: string;
  mode: 'local' | 'live';
  hidden: boolean;
  origin: OriginDoc | null;
  /** Surfaces that passed. */
  metric: number;
  metricLine: string;
  /** Every surface name in manifest order, run or not. */
  manifest: string[];
  surfaces: Record<string, SurfaceResult>;
  humanTouches: number;
  custody: CustodySummary | null;
  net: NetSummary;
  /** Processes an e2e spawn left running; a non-empty list fails the run. */
  survivors: Survivor[];
  build: { status: 'pass' | 'fail' | 'skipped'; ms: number; reason: string | null };
}

/** `surfaces agent-runnable: N/M`: N passed out of the M this pass ran. */
export function metricLine(results: Record<string, SurfaceResult>): string {
  const all = Object.values(results);
  return `surfaces agent-runnable: ${all.filter((r) => r.status === 'pass').length}/${all.length}`;
}

/**
 * How often an actor asked for a human: `HUMAN_TOUCH_REQUIRED` occurrences across the run-dir
 * logs, minus `exclude` (the unit and build logs quote the error code in test names).
 */
export function countHumanTouches(run: string, exclude: readonly string[] = []): number {
  if (!existsSync(run)) return 0;
  let n = 0;
  for (const name of readdirSync(run)) {
    if (!name.endsWith('.log') || exclude.includes(name)) continue;
    n += readFileSync(join(run, name), 'utf8').split(HUMAN_TOUCH).length - 1;
  }
  return n;
}

/** The custody verdict from `<run>/invariants.json`, or null when no surface checked custody. */
export function readCustody(run: string): CustodySummary | null {
  const file = join(run, INVARIANTS_FILE);
  if (!existsSync(file)) return null;
  let doc: { ok?: unknown; violations?: unknown };
  try {
    doc = JSON.parse(readFileSync(file, 'utf8')) as typeof doc;
  } catch {
    return { file: INVARIANTS_FILE, ok: false, violations: null };
  }
  const violations = Array.isArray(doc.violations)
    ? doc.violations.length
    : typeof doc.violations === 'number'
      ? doc.violations
      : null;
  const ok = typeof doc.ok === 'boolean' ? doc.ok : violations === null ? null : violations === 0;
  return { file: INVARIANTS_FILE, ok, violations };
}

export function writeSummary(run: string, doc: SummaryDoc): string {
  const file = join(run, SUMMARY_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}
