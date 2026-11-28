/**
 * A wait that blocks the thread on something outside the process: the read of a descriptor whose
 * writer still holds it open (`AGENTPAY_PASSPHRASE_FD`), the spin on a lock another process holds,
 * a synchronous child process. While the thread is blocked, no signal listener the process
 * registered can run, since a listener runs only when the event loop turns; a process that
 * listens for a signal would ignore it until the wait returns, which may be never.
 *
 * So this module is the one place a process entry (the `agentpay` bin, the signer daemon, the MCP
 * server) puts a listener for `SIGTERM`, `SIGINT` or `SIGHUP` ({@link listenForSignal}, which adds
 * it and records it), and each such wait runs through {@link waitOutside}, which takes EVERY
 * recorded listener off for the wait and puts back after it the ones still wanted. With no
 * listener left for it, a signal has its default effect inside the wait and ends the process at
 * once: what a listener would have done for it (a record written, a socket closed, a queue
 * spooled) is not done for that signal. A signal that lands in the instant before a wait, while
 * its listener has not yet run, is dropped when the listener is taken off: the run goes on.
 *
 * A signal's disposition is the process's, one for all of it, so a listener registered anywhere
 * else (`process.on('SIGTERM', ...)`) would keep its signal caught through every wait: a test reads
 * the sources a bin loads and fails on one.
 */

/** The signals a process entry may listen for, each of which a blocking wait gives back its default. */
export const WAIT_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
export type WaitSignal = (typeof WAIT_SIGNALS)[number];

/**
 * Where a listener goes: `process`, or a stand-in a test passes. A listener goes on by `on` (or,
 * on a target with no `on`, by `once`, for a `once` listener only) and comes off by `off`; a
 * target with no `off` keeps its listeners through a wait.
 */
export interface SignalTarget {
  on?(signal: WaitSignal, listener: () => void): unknown;
  once?(signal: WaitSignal, listener: () => void): unknown;
  off?(signal: WaitSignal, listener: () => void): unknown;
}

export interface ListenOptions {
  /** Runs for the first signal only, and is then no longer recorded. */
  once?: boolean;
  /** Default `process`. */
  target?: SignalTarget;
}

/** One recorded listener: what is on its target (`run`), and whether it is on now. */
interface Recorded {
  readonly target: SignalTarget;
  readonly signal: WaitSignal;
  readonly run: () => void;
  readonly byOnce: boolean;
  on: boolean;
}

/** Every listener registered and not removed, in the order it was registered. */
const recorded = new Set<Recorded>();
/** How many waits are open: only the outermost one takes the listeners off and puts them back. */
let depth = 0;

function putOn(entry: Recorded): void {
  if (entry.byOnce) entry.target.once?.(entry.signal, entry.run);
  else entry.target.on?.(entry.signal, entry.run);
  entry.on = true;
}

function takeOff(entry: Recorded): void {
  if (entry.target.off === undefined) return;
  entry.target.off(entry.signal, entry.run);
  entry.on = false;
}

/**
 * Adds `listener` for `signal` and records it, so that every {@link waitOutside} takes it off for
 * the wait. Answers what removes it (and keeps a wait from putting it back); removing it twice does
 * nothing. Registered inside a wait, it goes on once the wait ends.
 */
export function listenForSignal(
  signal: WaitSignal,
  listener: () => void,
  options: ListenOptions = {},
): () => void {
  const target = options.target ?? process;
  const once = options.once === true;
  const byOnce = target.on === undefined;
  if (byOnce && (!once || target.once === undefined)) {
    throw new TypeError(`no way to listen for ${signal} on this target`);
  }
  let entry: Recorded | undefined;
  const remove = (): void => {
    if (entry === undefined || !recorded.delete(entry)) return;
    if (entry.on) takeOff(entry);
  };
  // A function of its own for each registration, so `off` takes this one off and no other.
  const run = once
    ? (): void => {
        remove();
        listener();
      }
    : (): void => listener();
  entry = { target, signal, run, byOnce, on: false };
  recorded.add(entry);
  if (depth === 0) putOn(entry);
  return remove;
}

/** Runs `wait`, a synchronous wait on something outside the process, with every listener off. */
export function waitOutside<T>(wait: () => T): T {
  if (depth === 0) for (const entry of recorded) if (entry.on) takeOff(entry);
  depth++;
  try {
    return wait();
  } finally {
    depth--;
    if (depth === 0) for (const entry of recorded) if (!entry.on) putOn(entry);
  }
}
