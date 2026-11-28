// `pnpm e2e`: the agent's feedback loop. Builds the workspace, runs each surface in manifest
// order, one at a time, and prints one PASS/FAIL/SKIP line per surface, then the metric line.
// Every artifact lands in .tmp/e2e/<YYYYMMDD-HHMMSS>-<rand>/, and .tmp/e2e/latest points at it.
//
//   pnpm e2e [--only a,b] [--require a,b | --require-all | --require-ci] [--no-build] [--show]
//            [--confirm-mainnet] [--run-dir <dir>] [--list]
//
// A skip passes the run unless the surface is required: `--require a,b` (or `--require-all`, every
// surface this pass runs; or `--require-ci`, every surface whose needs a CI runner meets) turns
// its skip, or a pass that skipped tests inline or failed one marked TODO, into a FAIL, so CI
// cannot go green on a surface that proved nothing. A custody violation in invariants.json fails
// the run whatever passed, and a custody surface that passed without merging its own check there
// is a FAIL.
// `--run-dir` writes this pass's artifacts to <dir> and leaves `latest` alone.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { childEnv, REPO_ROOT } from './lib/env.ts';
import { NO_PHASE, offLoopback, writeNet } from './lib/net-log.ts';
import { readOrigin } from './lib/origin.ts';
import {
  classify,
  custodyOutcome,
  formatLine,
  type Outcome,
  requireOutcome,
} from './lib/outcome.ts';
import { createRunDir, repointLatest } from './lib/run-dir.ts';
import {
  findSurvivors,
  type Hidden,
  killSurvivors,
  type PidRecord,
  type Survivor,
  spawnHidden,
} from './lib/spawn.ts';
import {
  type CustodySummary,
  countHumanTouches,
  INVARIANTS_FILE,
  metricLine,
  readCustody,
  type SummaryDoc,
  type SurfaceResult,
  writeSummary,
} from './lib/summary.ts';
import {
  artifactsIn,
  ciSurfaces,
  SURFACES,
  type Surface,
  type SurfaceContext,
} from './manifest.ts';

const USAGE =
  'usage: pnpm e2e [--only a,b] [--require a,b | --require-all | --require-ci] [--no-build] [--show] [--confirm-mainnet] [--run-dir <dir>] [--list]';
/**
 * Logs that may quote HUMAN_TOUCH_REQUIRED as test data (a test name, an asserted error), not as
 * an actor asking for a human: the build, vitest, and every surface's own TAP.
 */
const NOT_ACTOR_LOGS = ['build.log', 'unit-vitest.log', ...SURFACES.map((s) => `${s.name}.log`)];

interface Args {
  only: string[] | null;
  /** Surfaces whose skip fails the run. */
  require: string[] | null;
  /** Every surface this pass runs is required. */
  requireAll: boolean;
  /** Every surface whose needs a CI runner meets is required (`ciSurfaces`). */
  requireCi: boolean;
  build: boolean;
  show: boolean;
  confirmMainnet: boolean;
  runDir: string | null;
  list: boolean;
}

function names(value: string | undefined): string[] | null {
  const list = value
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list?.length ? list : null;
}

function parse(argv: string[]): Args {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      only: { type: 'string' },
      require: { type: 'string' },
      'require-all': { type: 'boolean', default: false },
      'require-ci': { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
      show: { type: 'boolean', default: false },
      'confirm-mainnet': { type: 'boolean', default: false },
      'run-dir': { type: 'string' },
      list: { type: 'boolean', default: false },
    },
  });
  const required = names(values.require);
  // An empty --only means every surface; an empty --require would silently require none.
  if (values.require !== undefined && !required) throw new Error('--require names no surface');
  const modes = [values.require !== undefined, values['require-all'], values['require-ci']];
  if (modes.filter(Boolean).length > 1) {
    throw new Error('--require, --require-all and --require-ci are alternatives: pass one');
  }
  return {
    only: names(values.only),
    require: required,
    requireAll: values['require-all'],
    requireCi: values['require-ci'],
    build: !values['no-build'],
    show: values.show,
    confirmMainnet: values['confirm-mainnet'],
    runDir: values['run-dir'] || null,
    list: values.list,
  };
}

/** `pnpm -r build` through the pnpm that runs this script, else the one on PATH. */
function pnpmCommand(env: NodeJS.ProcessEnv): { cmd: string; pre: string[] } {
  const execpath = env.npm_execpath;
  if (execpath && /\.c?js$/.test(execpath)) return { cmd: process.execPath, pre: [execpath] };
  if (execpath && basename(execpath).startsWith('pnpm')) return { cmd: execpath, pre: [] };
  return { cmd: 'pnpm', pre: [] };
}

function lastLines(file: string, n: number): string {
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !/^\[(?:spawn|exit) /.test(l))
    .slice(-n)
    .join(' | ');
}

/** Wait briefly for exiting processes to go, then report what still runs. */
async function settledSurvivors(
  run: string,
  filter: (rec: PidRecord) => boolean,
): Promise<Survivor[]> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const found = findSurvivors(run, filter);
    if (!found.length || Date.now() >= deadline) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function describeSurvivors(list: readonly Survivor[]): string {
  return list.map((s) => `${s.pid} ${s.command.slice(0, 80)}`).join(', ');
}

/**
 * Every custody violation `<run>/invariants.json` holds, one line each, or none when custody held
 * or no surface checked it. A file that breaks custody without listing a violation is one line.
 */
function custodyBreaches(run: string, custody: CustodySummary | null): string[] {
  if (!custody || (custody.ok !== false && !custody.violations)) return [];
  let listed: unknown;
  try {
    listed = (
      JSON.parse(readFileSync(join(run, INVARIANTS_FILE), 'utf8')) as { violations?: unknown }
    ).violations;
  } catch {
    return [`${INVARIANTS_FILE} is not valid JSON`];
  }
  if (!Array.isArray(listed) || !listed.length) {
    return [`ok ${custody.ok}, violations ${custody.violations ?? 'unknown'}, none listed`];
  }
  return listed.map((v: { surface?: string; block?: string; rule?: string; detail?: string }) =>
    v.rule
      ? `${v.surface ?? '?'} block ${v.block ?? '?'} ${v.rule}: ${v.detail ?? ''}`
      : JSON.stringify(v),
  );
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parse(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (args.list) {
    for (const s of SURFACES) console.log(`${s.name.padEnd(17)} ${s.proves}`);
    return 0;
  }
  const known = new Set(SURFACES.map((s) => s.name));
  const unknown = [...new Set([...(args.only ?? []), ...(args.require ?? [])])].filter(
    (n) => !known.has(n),
  );
  if (unknown.length) {
    console.error(
      `unknown surface: ${unknown.join(', ')}; known: ${[...known].join(', ')}\n${USAGE}`,
    );
    return 2;
  }
  const only = args.only;
  const selected = only ? SURFACES.filter((s) => only.includes(s.name)) : [...SURFACES];
  const named = args.requireCi ? ciSurfaces() : args.require;
  const notRun = named?.filter((n) => !selected.some((s) => s.name === n)) ?? [];
  if (notRun.length) {
    const flag = args.requireCi ? '--require-ci' : '--require';
    console.error(`${flag} names a surface --only leaves out: ${notRun.join(', ')}\n${USAGE}`);
    return 2;
  }
  const required = new Set(args.requireAll ? selected.map((s) => s.name) : (named ?? []));

  const hidden = !args.show;
  const run = args.runDir ? resolve(args.runDir) : createRunDir();
  mkdirSync(run, { recursive: true });
  repointLatest(run); // refused for a --run-dir outside .tmp/e2e/
  const startedAt = new Date().toISOString();
  const envFor = (surface?: string): NodeJS.ProcessEnv =>
    childEnv({ run, surface, hidden, confirmMainnet: args.confirmMainnet });
  const ctx: SurfaceContext = { env: envFor(), hidden, confirmMainnet: args.confirmMainnet };
  console.log(`e2e run dir: ${relative(REPO_ROOT, run)}`);
  if (required.size) console.log(`required: ${[...required].join(', ')}`);

  // Installed before the first spawn, so these own the signals; children stop through `current`.
  let current: Hidden | null = null;
  let interrupted: NodeJS.Signals | null = null;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      if (interrupted) process.exit(130); // a second signal: the exit hook SIGKILLs what is left
      interrupted = sig;
      console.error(
        `[e2e] ${sig}: stopping ${current?.label ?? 'the run'}, then writing the summary`,
      );
      void current?.stop(10_000);
    });
  }

  let build: SummaryDoc['build'] = { status: 'skipped', ms: 0, reason: null };
  if (args.build) {
    const t0 = Date.now();
    const pnpm = pnpmCommand(process.env);
    const h = spawnHidden(pnpm.cmd, [...pnpm.pre, '-r', 'build'], {
      run,
      log: 'build.log',
      cwd: REPO_ROOT,
      env: envFor(),
      label: 'pnpm -r build',
      surface: null,
    });
    current = h;
    const exit = await h.exited;
    current = null;
    const ok = exit.code === 0 && !interrupted;
    build = {
      status: ok ? 'pass' : 'fail',
      ms: Date.now() - t0,
      reason: ok
        ? null
        : `pnpm -r build failed with exit code ${exit.code} (see build.log): ${lastLines(h.logPath, 2)}`,
    };
    if (!ok) console.log(`FAIL build (${build.ms}ms): ${build.reason}`);
  }

  const results: Record<string, SurfaceResult> = {};
  const leftovers: Survivor[] = [];

  type Ran = SurfaceResult & Pick<Outcome, 'skipped' | 'todo'>;

  async function runSurface(s: Surface): Promise<Ran> {
    const t0 = Date.now();
    const log = `${s.name}.log`;
    rmSync(join(run, log), { force: true });
    const finish = (outcome: Outcome): Ran => ({
      status: outcome.status,
      reason: outcome.reason,
      artifacts: artifactsIn(run, s),
      ms: Date.now() - t0,
      ...(outcome.skipped ? { skipped: outcome.skipped } : {}),
      ...(outcome.todo ? { todo: outcome.todo } : {}),
    });
    if (s.needsDisplay && hidden) {
      return finish({ status: 'skip', reason: 'needs a visible window: rerun with --show' });
    }
    const reason = s.check(ctx);
    if (reason) return finish({ status: 'skip', reason });
    if (build.status === 'fail') return finish({ status: 'fail', reason: build.reason });

    let code: number | null = 0;
    let signal: NodeJS.Signals | null = null;
    let timedOutMs: number | undefined;
    for (const c of s.commands) {
      const h = spawnHidden(c.cmd, c.args, {
        run,
        log,
        cwd: c.cwd,
        env: envFor(s.name),
        label: s.name,
        surface: s.name,
      });
      current = h;
      const timer = setTimeout(() => {
        timedOutMs = s.timeoutMs;
        void h.stop(10_000);
      }, s.timeoutMs);
      const exit = await h.exited;
      clearTimeout(timer);
      current = null;
      ({ code, signal } = exit);
      if (code !== 0 || signal || interrupted) break;
    }

    const out = readFileSync(join(run, log), 'utf8');
    let outcome: Outcome = interrupted
      ? { status: 'fail', reason: `interrupted by ${interrupted} (see ${log})` }
      : classify({
          name: s.name,
          code,
          signal,
          out,
          timedOutMs,
          tapZeroSkip: s.tapZeroSkip,
          hints: s.hints,
        });

    const survivors = await settledSurvivors(run, (rec) => rec.surface === s.name);
    if (survivors.length) {
      killSurvivors(survivors);
      leftovers.push(...survivors);
      const left = `teardown left ${survivors.length} process(es) running: ${describeSurvivors(survivors)}`;
      outcome = { status: 'fail', reason: outcome.reason ? `${left}; ${outcome.reason}` : left };
    }
    return finish(outcome);
  }

  const requiredSkips: string[] = [];
  for (const s of selected) {
    if (interrupted) break;
    const since = new Date().toISOString();
    const { skipped, todo, ...ran } = await runSurface(s);
    let outcome: Outcome = { status: ran.status, reason: ran.reason, skipped, todo };
    if (required.has(s.name)) {
      const verdict = requireOutcome(s.name, outcome);
      if (verdict.missed) requiredSkips.push(verdict.missed);
      outcome = verdict.outcome;
    }
    outcome = custodyOutcome(run, s.name, outcome, since);
    const result: SurfaceResult = { ...ran, status: outcome.status, reason: outcome.reason };
    results[s.name] = result;
    console.log(formatLine(s.name, result, result.ms));
  }

  const strays = (await settledSurvivors(run, () => true)).filter(
    (s) => !leftovers.some((l) => l.pid === s.pid),
  );
  if (strays.length) {
    killSurvivors(strays);
    leftovers.push(...strays);
  }
  if (leftovers.length) console.log(`SURVIVORS (killed): ${describeSurvivors(leftovers)}`);
  if (requiredSkips.length) console.log(`REQUIRED SKIPPED: ${requiredSkips.join(', ')}`);
  const net = writeNet(run);
  // An install phase may reach a registry; anything else that left loopback fails the run.
  const offNet = offLoopback(net);
  if (offNet.length) {
    const list = offNet.map((o) => `${o.host} (by ${o.phases.join(', ')})`);
    console.log(`NET NOT LOOPBACK: ${list.join(', ')}`);
  }
  if (net.refused.length) {
    const list = new Set(net.refused.map((r) => `${r.origin} (by ${r.surface ?? NO_PHASE})`));
    console.log(`NET REFUSED: ${[...list].join(', ')}`);
  }
  // Each surface asserts custody itself; this gates on the merged file, whatever passed.
  const custody = readCustody(run);
  const breaches = custodyBreaches(run, custody);
  if (breaches.length) {
    console.log(
      `CUSTODY VIOLATED (${INVARIANTS_FILE}):\n${breaches.map((b) => `  ${b}`).join('\n')}`,
    );
  }

  const metric = metricLine(results);
  const summary: SummaryDoc = {
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: selected.length > 0 && selected.every((s) => s.name === 'live-smoke') ? 'live' : 'local',
    hidden,
    origin: readOrigin(run),
    metric: Object.values(results).filter((r) => r.status === 'pass').length,
    metricLine: metric,
    manifest: SURFACES.map((s) => s.name),
    surfaces: results,
    humanTouches: countHumanTouches(run, NOT_ACTOR_LOGS),
    custody,
    net,
    survivors: leftovers,
    build,
  };
  const file = writeSummary(run, summary);
  console.log(metric);
  console.log(`summary: ${relative(REPO_ROOT, file)}`);

  if (interrupted) return 130;
  const failed =
    build.status === 'fail' ||
    Object.values(results).some((r) => r.status === 'fail') ||
    leftovers.length > 0 ||
    net.refused.length > 0 ||
    offNet.length > 0 ||
    breaches.length > 0;
  return failed ? 1 : 0;
}

process.exitCode = await main();
