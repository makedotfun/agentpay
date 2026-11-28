// The `unit` surface: `vitest run` over every package, reported twice: tap-flat into
// unit-vitest.log, json into unit-vitest.json. Each vitest test that failed becomes a failing test
// here under the same name, so the orchestrator's FAIL line quotes it. Each one vitest skipped
// (`skip`, `skipIf`, `ctx.skip()`) becomes a skipped test here, so this surface's TAP counts it as
// an inline skip and `--require unit` fails on it; a vitest `todo` stays a todo.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../lib/env.ts';
import { runDir } from '../lib/run-dir.ts';
import { type ExitInfo, spawnHidden } from '../lib/spawn.ts';

const LOG = 'unit-vitest.log';
const REPORT = 'unit-vitest.json';

/** What this surface reads of vitest's json reporter. */
export interface VitestReport {
  testResults: {
    /** The test file, absolute. */
    name: string;
    assertionResults: { ancestorTitles: string[]; title: string; status: string }[];
  }[];
}

/** A test vitest did not run, named `<file> > <describe…> > <title>`, the file from the repo root. */
interface UnrunTest {
  name: string;
  todo: boolean;
}

/** Every test vitest skipped (`skipped`, or still `pending` when the run ended) or left `todo`. */
function unrunTests(report: VitestReport): UnrunTest[] {
  const out: UnrunTest[] = [];
  for (const file of report.testResults) {
    for (const t of file.assertionResults) {
      if (t.status !== 'skipped' && t.status !== 'pending' && t.status !== 'todo') continue;
      const name = [relative(REPO_ROOT, file.name), ...t.ancestorTitles, t.title].join(' > ');
      out.push({ name, todo: t.status === 'todo' });
    }
  }
  return out;
}

/**
 * This surface's tests for one vitest run: a failing test per `not ok` in vitest's TAP, a skipped
 * (or todo) one per test the json report did not run, then the exit check. A run that exited 0
 * without a readable json report fails: its skips would go uncounted.
 */
export function reportVitest(exit: ExitInfo, tap: string, report: VitestReport | null): void {
  const results = [...tap.matchAll(/^(not )?ok \d+ - (.+?)(?:\s+# .*)?$/gm)].map((m) => ({
    ok: !m[1],
    name: m[2] ?? '',
  }));
  const failed = results.filter((r) => !r.ok);
  if (exit.code === 0 && results.length === 0) {
    console.log(`SKIP: vitest ran 0 tests (see ${LOG})`);
    return;
  }
  for (const f of failed) {
    test(f.name, () => assert.fail(`failed under vitest (see ${LOG})`));
  }
  const unrun = report ? unrunTests(report) : [];
  for (const u of unrun) test(u.name, u.todo ? { todo: true } : { skip: true });
  if (exit.code === 0 && !report) {
    test(`vitest run wrote ${REPORT}`, () => {
      assert.fail(`no readable ${REPORT}: the tests vitest skipped went uncounted (see ${LOG})`);
    });
  }
  test('vitest run exits 0', (t) => {
    const skipped = unrun.filter((u) => !u.todo).length;
    t.diagnostic(
      `${results.length - failed.length}/${results.length} vitest tests ok, ${skipped} of them skipped, ${unrun.length - skipped} todo`,
    );
    assert.equal(
      exit.code,
      0,
      `vitest exited with code ${exit.code} signal ${exit.signal} (see ${LOG})`,
    );
  });
}

/** The json report, or null when vitest wrote none or a torn one. */
function readReport(file: string): VitestReport | null {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<VitestReport>;
    return Array.isArray(doc.testResults) ? (doc as VitestReport) : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const run = runDir();
  for (const name of [LOG, REPORT]) rmSync(join(run, name), { force: true });
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  // node --test marks this file its child; inherited, the mark turns any `node --test` a vitest
  // test spawns into a no-op that runs no file
  delete env.NODE_TEST_CONTEXT;
  const vitest = spawnHidden(
    join(REPO_ROOT, 'node_modules', '.bin', 'vitest'),
    ['run', '--reporter=tap-flat', '--reporter=json', `--outputFile.json=${join(run, REPORT)}`],
    { run, log: LOG, cwd: REPO_ROOT, label: 'vitest run', env },
  );
  const exit = await vitest.exited;
  reportVitest(exit, readFileSync(vitest.logPath, 'utf8'), readReport(join(run, REPORT)));
}

// Run by node --test it runs vitest; imported (outcome.test.ts does), it only lends reportVitest.
if (import.meta.main) await main();
