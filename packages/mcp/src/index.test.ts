import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import * as entry from './index.ts';
import { PACKAGE_NAME } from './index.ts';
import { STOP_SIGNALS, stopWith } from './telemetry.ts';

describe('@agentpay/mcp', () => {
  it('exports the name its manifest declares', () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
  });

  it('exports the stop wiring, so an embedding server keeps its queued telemetry when it stops', () => {
    expect(entry.stopWith).toBe(stopWith);
    expect(entry.STOP_SIGNALS).toBe(STOP_SIGNALS);
    // The process type an embedder's stand-in is written against.
    const proc: entry.StoppingProcess = {
      pid: 1,
      stdin: { once: () => undefined },
      once: () => undefined,
      kill: () => undefined,
    };
    expect(() => entry.stopWith(undefined, proc)).not.toThrow();
  });
});
