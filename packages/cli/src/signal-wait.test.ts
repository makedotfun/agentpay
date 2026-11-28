import { EventEmitter } from 'node:events';
import { listenForSignal, waitOutside } from '@agentpay/wallet/sync-wait';
import { describe, expect, it } from 'vitest';
import { untilSignal } from './commands/signerd.ts';
import type { CliTelemetry } from './frame.ts';
import { endOnSignal, type SignalledProcess } from './telemetry.ts';

/**
 * The bin's and the signer daemon's signal listeners go on through the wallet's
 * `listenForSignal`, so around a wait that blocks the thread (`waitOutside`) every one of them is
 * off, whoever registered it: each signal has its default effect there (the process dies by it at
 * once), and after it they are back. Driven over a stand-in for `process`.
 */

// retire: 'leaves a signal another listener also handles with it, and takes off only the rest' — the wait now takes every listener off, the daemon's too: covered by 'are off for the wait with the bin's: SIGTERM and SIGINT, each with two listeners, too'
// retire: 'runs a wait as it is with no bracket set, and through the bracket once one is' — the bin sets no bracket any more; the wallet's own rows cover waitOutside

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

function signalled(): {
  proc: SignalledProcess;
  emitter: EventEmitter;
  counts: () => Record<string, number>;
  kills: string[];
} {
  const emitter = new EventEmitter();
  const kills: string[] = [];
  const proc: SignalledProcess = {
    pid: 4242,
    on: (signal, listener) => emitter.on(signal, listener),
    off: (signal, listener) => emitter.off(signal, listener),
    listenerCount: (signal) => emitter.listenerCount(signal),
    kill: (_pid, signal) => kills.push(signal),
  };
  const counts = (): Record<string, number> =>
    Object.fromEntries(SIGNALS.map((signal) => [signal, emitter.listenerCount(signal)]));
  return { proc, emitter, counts, kills };
}

const recording = (): CliTelemetry => ({ verb: () => {}, settled: () => {}, ended: () => {} });
const ALL_ON = { SIGTERM: 1, SIGINT: 1, SIGHUP: 1 };
const ALL_OFF = { SIGTERM: 0, SIGINT: 0, SIGHUP: 0 };

describe("the bin's listeners around a blocking wait", () => {
  it('registers nothing for a run that writes no spool, and all three for one that does', () => {
    const { proc, counts } = signalled();
    endOnSignal(undefined, proc);
    endOnSignal({ verb: () => {}, settled: () => {} }, proc);
    expect(counts()).toEqual(ALL_OFF);
    endOnSignal(recording(), proc);
    expect(counts()).toEqual(ALL_ON);
  });

  it('are off for the wait and back after it, the wait answering what it answers', () => {
    const { proc, counts } = signalled();
    endOnSignal(recording(), proc);
    let inside: Record<string, number> | undefined;
    const answer = waitOutside(() => {
      inside = counts();
      return 'read';
    });
    expect(answer).toBe('read');
    expect(inside).toEqual(ALL_OFF);
    expect(counts()).toEqual(ALL_ON);
  });

  it('puts them back when the wait throws, and lets the throw through', () => {
    const { proc, counts } = signalled();
    endOnSignal(recording(), proc);
    expect(() =>
      waitOutside(() => {
        throw new Error('EAGAIN');
      }),
    ).toThrow('EAGAIN');
    expect(counts()).toEqual(ALL_ON);
  });

  it('opens once when nested: the inner wait ends with the listeners still off', () => {
    const { proc, counts } = signalled();
    endOnSignal(recording(), proc);
    let afterInner: Record<string, number> | undefined;
    waitOutside(() => {
      waitOutside(() => undefined);
      afterInner = counts();
    });
    expect(afterInner).toEqual(ALL_OFF);
    expect(counts()).toEqual(ALL_ON);
  });

  it('still record and raise a signal that comes after the wait', () => {
    const { proc, emitter, kills } = signalled();
    const seen: string[] = [];
    endOnSignal({ verb: () => {}, settled: () => {}, ended: (signal) => seen.push(signal) }, proc);
    waitOutside(() => undefined);
    emitter.emit('SIGINT');
    expect(seen).toEqual(['SIGINT']);
    expect(kills).toEqual(['SIGINT']);
  });

  it('are not put back once they have removed themselves', () => {
    const { proc, emitter, counts } = signalled();
    endOnSignal(recording(), proc);
    // Another listener takes SIGTERM: all three of the run's listeners remove themselves.
    const other = listenForSignal('SIGTERM', () => {}, { target: proc });
    emitter.emit('SIGTERM');
    expect(counts()).toEqual({ SIGTERM: 1, SIGINT: 0, SIGHUP: 0 });
    expect(waitOutside(() => 7)).toBe(7);
    expect(counts()).toEqual({ SIGTERM: 1, SIGINT: 0, SIGHUP: 0 });
    other();
  });
});

describe("the signer daemon's listeners around a blocking wait", () => {
  it("are off for the wait with the bin's: SIGTERM and SIGINT, each with two listeners, too", () => {
    const { proc, counts } = signalled();
    endOnSignal(recording(), proc);
    void untilSignal(proc);
    expect(counts()).toEqual({ SIGTERM: 2, SIGINT: 2, SIGHUP: 1 });
    let inside: Record<string, number> | undefined;
    waitOutside(() => {
      inside = counts();
    });
    expect(inside).toEqual(ALL_OFF);
    expect(counts()).toEqual({ SIGTERM: 2, SIGINT: 2, SIGHUP: 1 });
  });

  it('stop the daemon on the first of SIGTERM and SIGINT after a wait, and are gone then', async () => {
    const { proc, emitter, counts, kills } = signalled();
    endOnSignal(recording(), proc);
    const stopped = untilSignal(proc);
    waitOutside(() => undefined);
    emitter.emit('SIGINT');
    expect(await stopped).toBe('SIGINT');
    // The bin's listeners left the signal to the daemon's and removed themselves.
    expect(kills).toEqual([]);
    expect(counts()).toEqual(ALL_OFF);
    waitOutside(() => undefined);
    expect(counts()).toEqual(ALL_OFF);
  });
});
