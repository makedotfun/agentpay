import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SURFACES } from '../manifest.ts';
import type { VitestReport } from '../surfaces/unit.test.ts';
import { REPO_ROOT } from './env.ts';
import {
  CUSTODY_SURFACES,
  classify,
  custodyOutcome,
  failingNames,
  formatLine,
  inlineSkips,
  type Outcome,
  requireOutcome,
  SKIP_RE,
  todoFailures,
} from './outcome.ts';
import type { ExitInfo } from './spawn.ts';

const base = { name: 'fork-ready', code: 0, out: '' };

describe('classify', () => {
  it('passes on exit 0 with no skip line', () => {
    expect(classify({ ...base, out: 'ok 1 - a\n# tests 1\n' })).toEqual({
      status: 'pass',
      reason: null,
    });
  });

  it('skips with the reason from a `SKIP:` or `# SKIP:` line', () => {
    expect(classify({ ...base, out: 'SKIP: anvil 1.7.1 not on PATH\n' })).toEqual({
      status: 'skip',
      reason: 'anvil 1.7.1 not on PATH',
    });
    expect(
      classify({ ...base, out: 'TAP version 13\n# SKIP: no upstream\n# tests 0\n' }).reason,
    ).toBe('no upstream');
  });

  it('fails a skip without a reason', () => {
    for (const out of ['SKIP:\n', '# SKIP:   \n']) {
      expect(classify({ ...base, out })).toEqual({
        status: 'fail',
        reason: 'skip without a reason (see fork-ready.log)',
      });
    }
  });

  it('never skips on a non-zero exit, even with a skip line', () => {
    const r = classify({ ...base, code: 1, out: 'SKIP: x\nnot ok 1 - boom\n' });
    expect(r.status).toBe('fail');
    expect(r.reason).toBe('exit code 1 (see fork-ready.log) — failing: boom');
  });

  it('turns a TAP stream that ran zero tests into the tapZeroSkip reason', () => {
    expect(classify({ ...base, out: '# tests 0\n', tapZeroSkip: 'ran 0 tests' })).toEqual({
      status: 'skip',
      reason: 'ran 0 tests',
    });
    expect(classify({ ...base, out: '1..0\n', tapZeroSkip: 'ran 0 tests' }).status).toBe('skip');
    expect(classify({ ...base, out: '# tests 0\n' }).status).toBe('pass');
  });

  it('quotes failing names, the timeout, the signal and the first matching hint', () => {
    expect(
      classify({ ...base, code: null, out: 'not ok 2 - slow\n', timedOutMs: 600_000 }).reason,
    ).toBe('timed out after 600s (see fork-ready.log) — failing: slow');
    expect(classify({ ...base, code: null, signal: 'SIGKILL', out: '' }).reason).toBe(
      'killed by SIGKILL (see fork-ready.log)',
    );
    const hinted = classify({
      ...base,
      code: 1,
      out: 'CODEHASH drift: USDC',
      hints: [
        { match: /nothing/, text: 'no' },
        { match: /CODEHASH drift/, text: 'pins are stale' },
      ],
    });
    expect(hinted.reason).toBe('exit code 1 (see fork-ready.log) — pins are stale');
  });

  it('clips a long failing list to 400 characters', () => {
    const out = Array.from({ length: 50 }, (_, i) => `not ok ${i} - ${'x'.repeat(20)}${i}`).join(
      '\n',
    );
    const reason = classify({ ...base, code: 1, out }).reason ?? '';
    const list = reason.split(' — failing: ')[1] ?? '';
    expect(list.length).toBe(400);
    expect(list.endsWith('…')).toBe(true);
  });
});

describe('failingNames', () => {
  it('takes nested not-ok lines, strips directives and timings, drops TODO and duplicates', () => {
    const out = [
      'not ok 1 - outer',
      '    not ok 1 - inner # time=1.2ms',
      'not ok 2 - flaky # SKIP retried',
      'not ok 3 - later # TODO not yet',
      'not ok 4 - outer',
      'ok 5 - fine',
    ].join('\n');
    expect(failingNames(out)).toEqual(['outer', 'inner', 'flaky']);
  });
});

describe('SKIP_RE and formatLine', () => {
  it('matches a skip line only at the start of a line', () => {
    expect(SKIP_RE.exec('ok 1 - a # SKIP: inline')).toBeNull();
    expect(SKIP_RE.exec('x\n# SKIP: why\n')?.[1]).toBe('why');
  });

  it('prints STATUS name (ms) and the reason', () => {
    expect(formatLine('unit', { status: 'pass', reason: null }, 12)).toBe('PASS unit (12ms)');
    expect(formatLine('cdp', { status: 'skip', reason: 'needs X' }, 3)).toBe(
      'SKIP cdp (3ms): needs X',
    );
  });
});

// node 24's TAP reporter: `ok N - name # SKIP reason` (nested subtests indented), and the closing
// count as `# skipped N`.
const FORK_HALF = 'pay-anyone pays payee B exactly 1 USDC';
const CONSUMER_TAP = [
  'TAP version 13',
  '# Subtest: examples typecheck',
  'ok 1 - examples typecheck',
  '  ---',
  '  duration_ms: 812.4',
  '  ...',
  `# Subtest: ${FORK_HALF}`,
  `ok 2 - ${FORK_HALF} # SKIP anvil 1.7.1 not on PATH`,
  '1..2',
  '# tests 2',
  '# pass 1',
  '# fail 0',
  '# skipped 1',
  '# todo 0',
].join('\n');

describe('inline skips', () => {
  it('keeps a pass that skipped a test inline a pass, naming the test and why', () => {
    expect(classify({ ...base, name: 'consumer', out: CONSUMER_TAP })).toEqual({
      status: 'pass',
      reason: `skipped 1 test inline: ${FORK_HALF} (anvil 1.7.1 not on PATH)`,
      skipped: { count: 1, tests: [`${FORK_HALF} (anvil 1.7.1 not on PATH)`] },
    });
    expect(formatLine('consumer', classify({ ...base, out: CONSUMER_TAP }), 9)).toBe(
      `PASS consumer (9ms): skipped 1 test inline: ${FORK_HALF} (anvil 1.7.1 not on PATH)`,
    );
  });

  it('finds nested and reasonless skips, and ignores TODO, an escaped `\\#` and `not ok`', () => {
    const out = [
      'ok 1 - plain',
      'ok 2 - bare # SKIP',
      '    ok 1 - nested # SKIP nested why',
      'ok 3 - name with \\# SKIP in it',
      'ok 4 - later # TODO not yet',
      'not ok 5 - broke # SKIP retried',
      'ok 6 - colon # SKIP: why',
      'ok 7 - bare # SKIP',
      '# skipped 4',
    ].join('\n');
    expect(inlineSkips(out)).toEqual({
      count: 4,
      tests: ['bare', 'nested (nested why)', 'colon (why)'],
    });
  });

  it('takes the closing count when it exceeds the directives, TAP `# skip N` included', () => {
    expect(inlineSkips('ok 1 - a\n# skip 2\n')).toEqual({ count: 2, tests: [] });
    expect(classify({ ...base, out: 'ok 1 - a\n# skip 2\n' }).reason).toBe(
      'skipped 2 tests inline',
    );
  });

  it('records nothing for a stream that skipped nothing, or a surface that failed', () => {
    expect(inlineSkips('ok 1 - a\n# tests 1\n# skipped 0\n')).toBeNull();
    expect(classify({ ...base, out: 'ok 1 - a\n# skipped 0\n' })).toEqual({
      status: 'pass',
      reason: null,
    });
    const failed = classify({ ...base, code: 1, out: `${CONSUMER_TAP}\nnot ok 3 - boom\n` });
    expect(failed).toEqual({
      status: 'fail',
      reason: 'exit code 1 (see fork-ready.log) — failing: boom',
    });
  });

  it('leaves a whole-surface `SKIP:` a skip even when its TAP skipped tests too', () => {
    const out = `# SKIP: anvil 1.7.1 not on PATH\n${CONSUMER_TAP}`;
    expect(classify({ ...base, out })).toEqual({
      status: 'skip',
      reason: 'anvil 1.7.1 not on PATH',
    });
  });
});

describe('requireOutcome', () => {
  it('fails a required skip, naming why', () => {
    expect(requireOutcome('cdp', { status: 'skip', reason: 'needs CDP_API_KEY_ID' })).toEqual({
      outcome: { status: 'fail', reason: 'required surface skipped: needs CDP_API_KEY_ID' },
      missed: 'cdp (needs CDP_API_KEY_ID)',
    });
  });

  it('fails a required pass that skipped tests inline, naming each skipped test', () => {
    const passed = classify({ ...base, name: 'consumer', out: CONSUMER_TAP });
    const why = `skipped 1 test inline: ${FORK_HALF} (anvil 1.7.1 not on PATH)`;
    expect(requireOutcome('consumer', passed)).toEqual({
      outcome: { status: 'fail', reason: `required surface ${why}`, skipped: passed.skipped },
      missed: `consumer (${why})`,
    });
  });

  it('leaves a clean pass and a fail as they were', () => {
    const pass = { status: 'pass', reason: null } as const;
    expect(requireOutcome('unit', pass)).toEqual({ outcome: pass, missed: null });
    const fail = { status: 'fail', reason: 'exit code 1' } as const;
    expect(requireOutcome('unit', fail)).toEqual({ outcome: fail, missed: null });
  });
});

// node:test's TAP for a test that failed under `{ todo }`: `not ok N - name # TODO [reason]`, at any
// depth, and the run still exits 0 (`# fail 0`, `# todo N`).
const TODO_TAP = [
  'TAP version 13',
  '# Subtest: pays',
  'ok 1 - pays',
  '# Subtest: x',
  'not ok 2 - x # TODO',
  '# Subtest: outer',
  '    # Subtest: inner',
  '    not ok 1 - inner # TODO not yet',
  'ok 3 - outer',
  '1..3',
  '# tests 4',
  '# pass 2',
  '# fail 0',
  '# skipped 0',
  '# todo 2',
].join('\n');

describe('tests that failed under TODO', () => {
  it('finds every `not ok # TODO` at any depth, never a passing todo or an escaped `\\#`', () => {
    const out = [
      'not ok 1 - bare # TODO',
      '    not ok 1 - nested # TODO nested why',
      'not ok 2 - colon # TODO: why',
      'ok 3 - passing todo # TODO',
      'not ok 4 - name with \\# TODO in it',
      'not ok 5 - flaky # SKIP retried',
      'not ok 6 - bare # TODO',
    ].join('\n');
    expect(todoFailures(out)).toEqual(['bare', 'nested (nested why)', 'colon (why)']);
    expect(todoFailures(CONSUMER_TAP)).toEqual([]);
  });

  it('keeps an exit-0 stream with a TODO failure a pass, naming each', () => {
    expect(classify({ ...base, out: TODO_TAP })).toEqual({
      status: 'pass',
      reason: 'failed 2 tests marked TODO: x; inner (not yet)',
      todo: ['x', 'inner (not yet)'],
    });
  });

  it('fails a required surface that hid a failing test under TODO', () => {
    const passed = classify({ ...base, name: 'sdk-pay', out: TODO_TAP });
    const why = 'failed 2 tests marked TODO: x; inner (not yet)';
    expect(requireOutcome('sdk-pay', passed)).toEqual({
      outcome: { status: 'fail', reason: `required surface ${why}`, todo: passed.todo },
      missed: `sdk-pay (${why})`,
    });
  });

  it('names inline skips and TODO failures together', () => {
    const out = `${CONSUMER_TAP}\nnot ok 3 - later # TODO`;
    const passed = classify({ ...base, name: 'consumer', out });
    const why = `skipped 1 test inline: ${FORK_HALF} (anvil 1.7.1 not on PATH) — failed 1 test marked TODO: later`;
    expect(passed).toEqual({
      status: 'pass',
      reason: why,
      skipped: { count: 1, tests: [`${FORK_HALF} (anvil 1.7.1 not on PATH)`] },
      todo: ['later'],
    });
    expect(requireOutcome('consumer', passed).missed).toBe(`consumer (${why})`);
  });

  it('leaves a failed surface to its failing names', () => {
    expect(classify({ ...base, code: 1, out: `${TODO_TAP}\nnot ok 5 - boom` })).toEqual({
      status: 'fail',
      reason: 'exit code 1 (see fork-ready.log) — failing: boom',
    });
  });
});

describe('custodyOutcome', () => {
  let run: string;
  beforeEach(() => {
    run = mkdtempSync(join(tmpdir(), 'e2e-custody-outcome-'));
  });
  afterEach(() => {
    rmSync(run, { recursive: true, force: true });
  });

  const SINCE = '2026-11-06T17:00:00.000Z';
  const PASS: Outcome = { status: 'pass', reason: null };
  const check = (surface: string, checkedAt: string) => ({
    surface,
    from: '53746401',
    to: '53746420',
    blocks: 20,
    ok: true,
    violations: 0,
    checkedAt,
  });
  const invariants = (...checks: ReturnType<typeof check>[]): void =>
    writeFileSync(
      join(run, 'invariants.json'),
      JSON.stringify({ ok: true, violations: [], checks }),
    );

  it('names every surface whose file checks custody, in run order', () => {
    const checking = SURFACES.filter((s) => {
      const file = join(REPO_ROOT, s.file);
      return existsSync(file) && /\bcheckCustody\(/.test(readFileSync(file, 'utf8'));
    }).map((s) => s.name);
    expect(CUSTODY_SURFACES).toEqual(checking);
  });

  it('fails a custody surface that passed with no invariants.json in the run dir', () => {
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE)).toEqual({
      status: 'fail',
      reason: 'passed without a custody check: no invariants.json in the run dir',
    });
  });

  it('fails one whose check is missing, from an earlier pass, or unreadable', () => {
    invariants(check('channel', '2026-11-06T17:00:05.000Z'));
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE)).toEqual({
      status: 'fail',
      reason:
        'passed without a custody check: invariants.json holds none by sdk-pay from this pass',
    });
    invariants(check('sdk-pay', '2026-11-06T16:59:59.999Z'));
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE).status).toBe('fail');
    writeFileSync(join(run, 'invariants.json'), '{torn');
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE).reason).toBe(
      'passed without a custody check: invariants.json is not valid JSON',
    );
    writeFileSync(join(run, 'invariants.json'), 'null');
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE).status).toBe('fail');
  });

  it('keeps the reason a pass already carried', () => {
    const passed: Outcome = { status: 'pass', reason: 'skipped 1 test inline: x' };
    expect(custodyOutcome(run, 'relay', passed, SINCE).reason).toBe(
      'passed without a custody check: no invariants.json in the run dir; skipped 1 test inline: x',
    );
  });

  it('passes a custody surface that merged its own check during the pass', () => {
    invariants(check('channel', SINCE), check('sdk-pay', '2026-11-06T17:03:12.000Z'));
    expect(custodyOutcome(run, 'sdk-pay', PASS, SINCE)).toBe(PASS);
    expect(custodyOutcome(run, 'channel', PASS, SINCE)).toBe(PASS);
  });

  it('leaves another surface, a skip and a fail as they were', () => {
    expect(custodyOutcome(run, 'fork-ready', PASS, SINCE)).toBe(PASS);
    expect(custodyOutcome(run, 'cdp', PASS, SINCE)).toBe(PASS);
    const skip: Outcome = { status: 'skip', reason: 'anvil 1.7.1 not on PATH' };
    expect(custodyOutcome(run, 'sdk-pay', skip, SINCE)).toBe(skip);
    const fail: Outcome = { status: 'fail', reason: 'exit code 1' };
    expect(custodyOutcome(run, 'metric', fail, SINCE)).toBe(fail);
  });
});

// The unit surface reports a recorded vitest run (tap-flat in unit-vitest.log, the json report)
// through node --test, the way the manifest runs it; its TAP is what the orchestrator classifies.
const UNIT_SURFACE = new URL('../surfaces/unit.test.ts', import.meta.url).href;
const ACTORS = 'packages/e2e/src/actors/actors.test.ts';
const ON_FORK = 'actors on a fork (skipped: anvil 1.7.1 not on PATH)';
const OUTCOME = 'packages/e2e/src/lib/outcome.test.ts';

async function unitSurface(
  exit: ExitInfo,
  tap: string[],
  report: VitestReport | null,
): Promise<{ code: number; out: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-unit-surface-'));
  const script = join(dir, 'unit.test.mjs');
  writeFileSync(
    script,
    `import { reportVitest } from ${JSON.stringify(UNIT_SURFACE)};\n` +
      `reportVitest(${JSON.stringify(exit)}, ${JSON.stringify(tap.join('\n'))}, ${JSON.stringify(report)});\n`,
  );
  // under the e2e unit surface this runs inside a node --test child, whose mark would no-op this one
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--test', '--test-reporter=tap', script],
      { env },
    );
    return { code: 0, out: stdout };
  } catch (err) {
    const e = err as { code: number; stdout: string };
    return { code: e.code, out: e.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function vitestReport(
  ...files: [file: string, tests: [ancestors: string[], title: string, status: string][]][]
): VitestReport {
  return {
    testResults: files.map(([file, tests]) => ({
      name: join(REPO_ROOT, file),
      assertionResults: tests.map(([ancestorTitles, title, status]) => ({
        ancestorTitles,
        title,
        status,
      })),
    })),
  };
}

const CLEAN = { code: 0, signal: null } as const;

describe('the unit surface over vitest', () => {
  it('counts each test vitest skipped as an inline skip, so a required unit fails', {
    timeout: 30_000,
  }, async () => {
    const r = await unitSurface(
      CLEAN,
      [
        'TAP version 13',
        '1..3',
        'ok 1 - src/lib/outcome.test.ts > classify > passes # time=1.39ms',
        `ok 2 - src/actors/actors.test.ts > ${ON_FORK} > answers health # SKIP`,
        `ok 3 - src/actors/actors.test.ts > ${ON_FORK} > drains on stop() # SKIP`,
      ],
      vitestReport(
        [OUTCOME, [[['classify'], 'passes', 'passed']]],
        [
          ACTORS,
          [
            [[ON_FORK], 'answers health', 'skipped'],
            [[ON_FORK], 'drains on stop()', 'skipped'],
          ],
        ],
      ),
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^# 3\/3 vitest tests ok, 2 of them skipped, 0 todo$/m);
    const tests = [
      `${ACTORS} > ${ON_FORK} > answers health`,
      `${ACTORS} > ${ON_FORK} > drains on stop()`,
    ];
    const why = `skipped 2 tests inline: ${tests.join('; ')}`;
    const passed = classify({ name: 'unit', code: r.code, out: r.out });
    expect(passed).toEqual({ status: 'pass', reason: why, skipped: { count: 2, tests } });
    expect(requireOutcome('unit', passed)).toEqual({
      outcome: { status: 'fail', reason: `required surface ${why}`, skipped: passed.skipped },
      missed: `unit (${why})`,
    });
  });

  it('passes a run that skipped nothing, a vitest todo staying a todo', {
    timeout: 30_000,
  }, async () => {
    const r = await unitSurface(
      CLEAN,
      [
        'ok 1 - src/lib/outcome.test.ts > classify > passes # time=1.39ms',
        'ok 2 - src/lib/outcome.test.ts > later # TODO',
      ],
      vitestReport([
        OUTCOME,
        [
          [['classify'], 'passes', 'passed'],
          [[], 'later', 'todo'],
        ],
      ]),
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatch(new RegExp(`^ok \\d+ - ${OUTCOME} > later # TODO$`, 'm'));
    // a vitest todo has no body to fail: it never reaches the TODO failures
    expect(todoFailures(r.out)).toEqual([]);
    const passed = classify({ name: 'unit', code: r.code, out: r.out });
    expect(passed).toEqual({ status: 'pass', reason: null });
    expect(requireOutcome('unit', passed).missed).toBeNull();
  });

  it('fails a clean exit that left no json report: its skips would go uncounted', {
    timeout: 30_000,
  }, async () => {
    const r = await unitSurface(CLEAN, ['ok 1 - src/a.test.ts > a # SKIP'], null);
    expect(r.code).toBe(1);
    expect(classify({ name: 'unit', code: r.code, out: r.out })).toEqual({
      status: 'fail',
      reason: 'exit code 1 (see unit.log) — failing: vitest run wrote unit-vitest.json',
    });
  });

  it('still quotes each vitest failure, and skips a run of zero tests', {
    timeout: 30_000,
  }, async () => {
    const failed = await unitSurface(
      { code: 1, signal: null },
      ['ok 1 - src/a.test.ts > fine # time=1ms', 'not ok 2 - src/a.test.ts > boom # time=2ms'],
      vitestReport([
        'packages/e2e/src/a.test.ts',
        [
          [[], 'fine', 'passed'],
          [[], 'boom', 'failed'],
        ],
      ]),
    );
    expect(failed.code).toBe(1);
    expect(classify({ name: 'unit', code: failed.code, out: failed.out }).reason).toBe(
      'exit code 1 (see unit.log) — failing: src/a.test.ts > boom; vitest run exits 0',
    );
    const none = await unitSurface(CLEAN, ['TAP version 13', '1..0'], vitestReport());
    expect(classify({ name: 'unit', code: none.code, out: none.out })).toEqual({
      status: 'skip',
      reason: 'vitest ran 0 tests (see unit-vitest.log)',
    });
  });
});
