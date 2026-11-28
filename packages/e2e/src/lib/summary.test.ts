import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordOrigin } from './origin.ts';
import { countHumanTouches, metricLine, readCustody, type SurfaceResult } from './summary.ts';

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'e2e-summary-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

const r = (status: SurfaceResult['status']): SurfaceResult => ({
  status,
  reason: null,
  artifacts: [],
  ms: 1,
});

describe('summary pieces', () => {
  it('counts passes over the surfaces this pass ran', () => {
    expect(metricLine({ a: r('pass'), b: r('skip'), c: r('fail'), d: r('pass') })).toBe(
      'surfaces agent-runnable: 2/4',
    );
    expect(metricLine({})).toBe('surfaces agent-runnable: 0/0');
  });

  it('counts HUMAN_TOUCH_REQUIRED in actor logs only', () => {
    writeFileSync(join(run, 'api.log'), 'x HUMAN_TOUCH_REQUIRED y\nHUMAN_TOUCH_REQUIRED\n');
    writeFileSync(join(run, 'unit-vitest.log'), 'ok 1 - throws HUMAN_TOUCH_REQUIRED\n');
    writeFileSync(join(run, 'notes.txt'), 'HUMAN_TOUCH_REQUIRED');
    expect(countHumanTouches(run, ['unit-vitest.log'])).toBe(2);
    expect(countHumanTouches(join(run, 'missing'))).toBe(0);
  });

  it('reads custody from invariants.json in either shape, and null when absent', () => {
    expect(readCustody(run)).toBeNull();
    writeFileSync(join(run, 'invariants.json'), JSON.stringify({ violations: [] }));
    expect(readCustody(run)).toEqual({ file: 'invariants.json', ok: true, violations: 0 });
    writeFileSync(join(run, 'invariants.json'), JSON.stringify({ ok: false, violations: 3 }));
    expect(readCustody(run)).toEqual({ file: 'invariants.json', ok: false, violations: 3 });
    writeFileSync(join(run, 'invariants.json'), '{torn');
    expect(readCustody(run)).toEqual({ file: 'invariants.json', ok: false, violations: null });
  });
});

describe('origin.json', () => {
  it('records each launched process, the fork setting the top-level origin', () => {
    const env = { AGENTPAY_E2E: '1', AGENTPAY_E2E_RUN: run, AGENTPAY_E2E_HIDDEN: '1', HOME: '/x' };
    const proc = (port: number) => ({
      origin: `http://127.0.0.1:${port}`,
      port,
      pid: port,
      log: `p${port}.log`,
      startedAt: '2026-11-06T00:00:00.000Z',
      surface: 'metric',
    });
    recordOrigin(run, 'api', proc(2), env);
    const doc = recordOrigin(run, 'fork', proc(1), env);
    expect(doc).toEqual(JSON.parse(readFileSync(join(run, 'origin.json'), 'utf8')));
    expect(doc).toMatchObject({
      origin: 'http://127.0.0.1:1',
      port: 1,
      pid: 1,
      hidden: true,
      dataDir: run,
      env: { AGENTPAY_E2E: '1', AGENTPAY_E2E_RUN: run, AGENTPAY_E2E_HIDDEN: '1' },
      artifacts: ['p2.log', 'p1.log'],
    });
    expect(Object.keys(doc.processes)).toEqual(['api', 'fork']);
    expect(doc.env).not.toHaveProperty('HOME');
  });
});
