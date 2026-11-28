import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { humanTouchCounter, NOT_ACTOR_LOGS } from './human-touch.ts';

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'agentpay-touch-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

describe('humanTouchCounter', () => {
  it('counts HUMAN_TOUCH_REQUIRED in actor logs from its baseline', () => {
    writeFileSync(join(run, 'api.log'), 'boot\nHUMAN_TOUCH_REQUIRED: prompt in setup\n');
    const counter = humanTouchCounter({ run });
    expect(counter.total()).toBe(1);
    expect(counter.since()).toBe(0);

    appendFileSync(join(run, 'payee-b.log'), 'AgentpayError HUMAN_TOUCH_REQUIRED (readline)\n');
    appendFileSync(join(run, 'api.log'), 'HUMAN_TOUCH_REQUIRED HUMAN_TOUCH_REQUIRED\n');
    expect(counter.total()).toBe(4);
    expect(counter.since()).toBe(3);
  });

  it('skips the build, vitest and every surface TAP log, which quote the code in test names', () => {
    for (const name of [
      'build.log',
      'unit-vitest.log',
      'metric.log',
      'negative-pay.log',
      'cdp.log',
    ]) {
      writeFileSync(join(run, name), 'ok 1 - throws HUMAN_TOUCH_REQUIRED under AGENTPAY_E2E=1\n');
    }
    writeFileSync(join(run, 'notes.txt'), 'HUMAN_TOUCH_REQUIRED\n');
    expect(humanTouchCounter({ run }).total()).toBe(0);
    expect(NOT_ACTOR_LOGS).toContain('fork-ready.log');
  });

  it('takes an explicit exclude list, and reads a missing run dir as 0', () => {
    writeFileSync(join(run, 'metric.log'), 'HUMAN_TOUCH_REQUIRED\n');
    expect(humanTouchCounter({ run, exclude: [] }).total()).toBe(1);
    expect(humanTouchCounter({ run: join(run, 'nope') }).total()).toBe(0);
  });
});
