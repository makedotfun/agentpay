import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { listenForSignal, type SignalTarget, WAIT_SIGNALS, waitOutside } from './sync-wait.ts';

/**
 * The one place a process puts its signal listeners: every listener registered through
 * `listenForSignal` is off for each `waitOutside` and back after it (the ones still wanted), so a
 * signal inside a wait that blocks the thread has its default effect. And the guard: no source a
 * bin loads registers a listener for one of the three signals any other way.
 */

/** A stand-in for `process`: an emitter, and how many listeners each signal has on it. */
function target(): { proc: SignalTarget; emitter: EventEmitter; counts: () => number[] } {
  const emitter = new EventEmitter();
  const proc: SignalTarget = {
    on: (signal, listener) => emitter.on(signal, listener),
    off: (signal, listener) => emitter.off(signal, listener),
  };
  const counts = (): number[] => WAIT_SIGNALS.map((signal) => emitter.listenerCount(signal));
  return { proc, emitter, counts };
}

/** What each test registered, removed after it, so no test's listener reaches the next one's waits. */
const removers: (() => void)[] = [];
function listen(...args: Parameters<typeof listenForSignal>): () => void {
  const remove = listenForSignal(...args);
  removers.push(remove);
  return remove;
}

// retire: 'runs a wait through the bracket set, inside the one that takes the listeners off' — the optional extra bracket a process could set is gone: `listenForSignal` and `waitOutside` are the one mechanism

afterEach(() => {
  for (const remove of removers.splice(0)) remove();
});

describe('listenForSignal and waitOutside', () => {
  it('puts a listener on at once, and it runs for its signal', () => {
    const { proc, emitter, counts } = target();
    const seen: string[] = [];
    listen('SIGTERM', () => seen.push('term'), { target: proc });
    expect(counts()).toEqual([1, 0, 0]);
    emitter.emit('SIGTERM');
    emitter.emit('SIGTERM');
    expect(seen).toEqual(['term', 'term']);
  });

  it('takes two listeners on one signal both off for the wait and puts both back', () => {
    const { proc, emitter, counts } = target();
    const seen: string[] = [];
    listen('SIGTERM', () => seen.push('first'), { target: proc });
    listen('SIGTERM', () => seen.push('second'), { target: proc });
    listen('SIGHUP', () => seen.push('hup'), { target: proc });
    let inside: number[] | undefined;
    const answer = waitOutside(() => {
      inside = counts();
      return 'read';
    });
    expect(answer).toBe('read');
    expect(inside).toEqual([0, 0, 0]);
    expect(counts()).toEqual([2, 0, 1]);
    emitter.emit('SIGTERM');
    expect(seen).toEqual(['first', 'second']);
  });

  it('takes off listeners of every target and of every registrant alike', () => {
    const one = target();
    const two = target();
    listen('SIGINT', () => {}, { target: one.proc });
    listen('SIGINT', () => {}, { target: two.proc });
    let inside: number[][] | undefined;
    waitOutside(() => {
      inside = [one.counts(), two.counts()];
    });
    expect(inside).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect([one.counts(), two.counts()]).toEqual([
      [0, 1, 0],
      [0, 1, 0],
    ]);
  });

  it('puts them back when the wait throws, and lets the throw through', () => {
    const { proc, counts } = target();
    listen('SIGTERM', () => {}, { target: proc });
    expect(() =>
      waitOutside(() => {
        throw new Error('EAGAIN');
      }),
    ).toThrow('EAGAIN');
    expect(counts()).toEqual([1, 0, 0]);
  });

  it('opens once when nested: the inner wait ends with the listeners still off', () => {
    const { proc, counts } = target();
    listen('SIGTERM', () => {}, { target: proc });
    listen('SIGHUP', () => {}, { target: proc });
    let afterInner: number[] | undefined;
    waitOutside(() => {
      waitOutside(() => undefined);
      afterInner = counts();
    });
    expect(afterInner).toEqual([0, 0, 0]);
    expect(counts()).toEqual([1, 0, 1]);
  });

  it('does not put back a listener removed during the wait', () => {
    const { proc, counts } = target();
    const remove = listen('SIGTERM', () => {}, { target: proc });
    listen('SIGINT', () => {}, { target: proc });
    waitOutside(() => {
      remove();
    });
    expect(counts()).toEqual([0, 1, 0]);
    remove();
    expect(counts()).toEqual([0, 1, 0]);
  });

  it('puts a listener registered inside a wait on once the wait ends', () => {
    const { proc, counts } = target();
    let inside: number[] | undefined;
    waitOutside(() => {
      listen('SIGHUP', () => {}, { target: proc });
      inside = counts();
    });
    expect(inside).toEqual([0, 0, 0]);
    expect(counts()).toEqual([0, 0, 1]);
  });

  it('runs a once listener for the first signal only, and puts it back for no later wait', () => {
    const { proc, emitter, counts } = target();
    const seen: string[] = [];
    listen('SIGINT', () => seen.push('int'), { target: proc, once: true });
    waitOutside(() => undefined);
    expect(counts()).toEqual([0, 1, 0]);
    emitter.emit('SIGINT');
    emitter.emit('SIGINT');
    expect(seen).toEqual(['int']);
    waitOutside(() => undefined);
    expect(counts()).toEqual([0, 0, 0]);
  });

  it('takes a once listener on a target with only `once`, and refuses one that would stay', () => {
    const listeners = new Map<string, () => void>();
    const onceOnly: SignalTarget = {
      once: (signal, listener) => void listeners.set(signal, listener),
    };
    const seen: string[] = [];
    listen('SIGTERM', () => seen.push('term'), { target: onceOnly, once: true });
    // With no `off`, a wait leaves it as it is.
    waitOutside(() => undefined);
    listeners.get('SIGTERM')?.();
    expect(seen).toEqual(['term']);
    expect(() => listen('SIGTERM', () => {}, { target: onceOnly })).toThrow(TypeError);
  });

  it('on `process` itself: its listener is off for the wait and back after it', () => {
    const before = process.listenerCount('SIGHUP');
    listen('SIGHUP', () => {});
    expect(process.listenerCount('SIGHUP')).toBe(before + 1);
    let inside: number | undefined;
    waitOutside(() => {
      inside = process.listenerCount('SIGHUP');
    });
    expect(inside).toBe(before);
    expect(process.listenerCount('SIGHUP')).toBe(before + 1);
  });
});

// ——— the guard ———

/** The packages a bin loads: the CLI's, the MCP server's, and every package they import. */
const BIN_PACKAGES = ['cli', 'mcp', 'wallet', 'solana', 'telemetry', 'core', 'sdk'] as const;
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
/** The one file that may put a signal listener on. */
const REGISTRY = join(PACKAGES, 'wallet', 'src', 'sync-wait.ts');
const SOURCE = /\.(?:[cm]?ts|[cm]?js)$/;

/** Every source file under `dir`, tests and their support left out. */
function sourcesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'test-support', '__snapshots__', '__fixtures__'].includes(entry.name)) {
        continue;
      }
      found.push(...sourcesUnder(path));
    } else if (SOURCE.test(entry.name) && !/\.(?:test|spec)\.[cm]?[jt]s$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

/** `text` with its whole-line `//` comments and its block comments blanked, its lines kept. */
function withoutComments(text: string): string {
  const blank = (part: string): string => part.replace(/[^\n]/g, ' ');
  return text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, blank).replace(/^[ \t]*\/\/.*$/gm, blank);
}

const SIGNAL_LITERAL = /^(['"`])SIG(?:TERM|INT|HUP)\1$/;
const LISTEN_CALL =
  /([\w$.\])]*)\s*\.\s*(on|once|addListener|prependListener|prependOnceListener)\s*(?:\?\.)?\s*\(\s*([^,)]*)/g;

/**
 * The lines in `text` that may put a listener for `SIGTERM`, `SIGINT` or `SIGHUP` on: a listening
 * call (`on`, `once`, `addListener`, `prependListener`, `prependOnceListener`) whose event is one
 * of the three by name, or one named by a variable that says it holds a signal, or any event
 * `process` is given that is not a string (it could hold one).
 */
function signalListenersIn(text: string): { line: number; call: string }[] {
  const found: { line: number; call: string }[] = [];
  const code = withoutComments(text);
  for (const match of code.matchAll(LISTEN_CALL)) {
    const receiver = match[1] ?? '';
    const event = (match[3] ?? '').trim();
    const literal = /^(['"`]).*\1$/.test(event);
    const caught =
      SIGNAL_LITERAL.test(event) ||
      (!literal && /sig/i.test(event)) ||
      (!literal && /(?:^|\.)process$/.test(receiver));
    if (!caught) continue;
    const at = match.index ?? 0;
    found.push({
      line: code.slice(0, at).split('\n').length,
      call: match[0].replace(/\s+/g, ' ').trim(),
    });
  }
  return found;
}

describe('the guard: no signal listener outside listenForSignal', () => {
  it('finds a listener put on by name, by a signal variable, and on `process` by any variable', () => {
    const sample = [
      "process.on('SIGTERM', stop);",
      'process.once(',
      '  "SIGINT",',
      '  stop,',
      ');',
      'emitter.addListener(`SIGHUP`, stop);',
      'proc.on?.(signal, listener);',
      'for (const sig of SIGNALS) process.prependListener(sig, stop);',
      'process.on(name, stop);',
      "process.on('exit', done);",
      "child.on('close', (code, signal) => done(signal));",
      "stream.once('data', read);",
      "// process.on('SIGTERM', stop);",
      '/**',
      " * process.on('SIGINT', stop);",
      ' */',
    ].join('\n');
    expect(signalListenersIn(sample).map((hit) => hit.line)).toEqual([1, 2, 6, 7, 8, 9]);
  });

  it('reads every source of the packages a bin loads, and finds none but the registry', () => {
    const files = BIN_PACKAGES.flatMap((name) => sourcesUnder(join(PACKAGES, name, 'src')));
    // Each package is there, and the registry is among what is read.
    for (const name of BIN_PACKAGES) {
      expect(files.some((file) => file.startsWith(join(PACKAGES, name, 'src')))).toBe(true);
    }
    expect(files).toContain(REGISTRY);
    expect(signalListenersIn(readFileSync(REGISTRY, 'utf8')).length).toBeGreaterThan(0);
    const outside = files
      .filter((file) => file !== REGISTRY)
      .flatMap((file) =>
        signalListenersIn(readFileSync(file, 'utf8')).map(
          (hit) => `${relative(PACKAGES, file)}:${hit.line}: ${hit.call}`,
        ),
      );
    expect(outside, 'register these through listenForSignal (wallet/src/sync-wait.ts)').toEqual([]);
  });
});
