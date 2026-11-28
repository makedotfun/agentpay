import type {
  CliVerbFields,
  KeyMatcher,
  Recorder,
  RecorderOptions,
  Screen,
} from '@agentpay/telemetry/api';
import { afterRun, type Spawner } from '@agentpay/telemetry/flush';
import { installIdOf } from '@agentpay/telemetry/install';
import { createRecorder } from '@agentpay/telemetry/recorder';
import { ENDING_SIGNALS, type EndingSignal } from '@agentpay/telemetry/schema';
import { removeSpool, spoolSink } from '@agentpay/telemetry/spool';
import { type TelemetryEnv, telemetryMode } from '@agentpay/telemetry/switch';
import {
  envKeyNamed,
  keepEnvKeyFingerprints,
  loadHeldKeys,
  signerSocketOf,
  walletHomeOf,
} from '@agentpay/wallet/service';
import { scanBytesOverSocket } from '@agentpay/wallet/socket';
import { listenForSignal } from '@agentpay/wallet/sync-wait';
import type { CliSettled, CliTelemetry } from './frame.ts';

/**
 * The CLI's telemetry: one `cli.verb` per run, recorded at the frame once the stdout line is
 * written, and one spool write after it, holding that event and the `wallet.op` the run's wallet
 * service recorded through the same recorder (one file under `<AGENTPAY_HOME>/telemetry/spool/`). A
 * short-lived run never touches the network: the flusher posts the spool.
 *
 * - `off` (`AGENTPAY_TELEMETRY=0|false|off|no`): no recorder and no install id; once the line is
 *   written, a spool that is there is removed.
 * - `on`: a `deferred` recorder over the spool sink, surface `cli`, on every tier, made when the
 *   run records its first event (a run that records none makes none): each event is written as a
 *   RAW capture (its type, its instant, its fields as captured) under a header of what only this
 *   process knows. Nothing random is drawn, no install id is read or made, no value is tested
 *   against a pattern, nothing is checked or screened in this process: the flusher completes the
 *   file into the wire's form (this home's install id, made by the first flusher run of a home,
 *   one invocation id for the file, each event's id and time), prunes, checks and screens it before
 *   it posts, by the searches the file's own tier needs (this home's vault by its fingerprints
 *   always, a signer's scan over its socket too for a file written over one), so no vault is read
 *   here. Over a signer's socket the header's tier is pinned `separate-principal`. A run whose
 *   environment names the operator's env key (tier `plain-file`) leaves that key's fingerprints
 *   beside the vault files before it writes its capture (`keepEnvKeyFingerprints`: written once,
 *   one existence check after), so the flusher, which is never given the key, searches for it.
 * - `log`: each payload printed through `stderr` once the line is written, stamped, checked and
 *   screened here, under this home's install id: it shows what a flush would send, and stderr
 *   never shows an event a search it needs did not pass. This home's vault key fingerprints and
 *   the env key's (`loadHeldKeys`, read once) screen it at the drain, on every tier. Over a
 *   signer's socket the signer's own scan is asked too (`signerScreen`), whose vault is the signer user's: `settled`
 *   answers the recorder's `close()`, which prints once the scan answered clean, and the frame
 *   awaits it; a signer that cannot be asked prints no event and one line saying so. Nothing
 *   spooled.
 *
 * Once its file is written, a run that is `on` calls `afterRun`: one read of the flusher's state,
 * and then, unless a flusher is already running for the home (its `flush.lock` held), the
 * flusher (`agentpay telemetry flush`) started detached, never awaited, and handed that lock; the
 * runs that come while it runs start none, and it sends their events as it finds them. After a
 * failed post, until the backoff ends, the start is held to the 30 s slot (that flusher checks,
 * screens and trims, and posts nothing). A run given no `entry` (`run()` called in process)
 * starts none and trims the spool to its bounds in that slot; the flusher's own run starts none.
 * It is given this run's environment and Node flags, of which it keeps only what a flusher needs
 * (the home, the telemetry variables, the signer's socket, the network's proxy and CA settings;
 * the flags that load the entry): never an unlock route, a key or a debugger. So with a flusher
 * running an `on` run touches the disk five times for telemetry: the state read, the spool file's
 * write and its rename, the lock's failed create and its one read.
 *
 * A run that is `on` and that `SIGTERM`, `SIGINT` or `SIGHUP` ends before its line is the one
 * exception to "after the line": the bin's listeners ({@link endOnSignal}, registered when it
 * starts and doing nothing else until a signal comes) have it record one `cli.verb` with that
 * `signal` and no exit, and write its capture then, in one synchronous write of what the recorder
 * holds (a `wallet.op` still in flight is not among it); then the process dies by the same signal.
 * It starts no flusher: the next run does. `SIGKILL` cannot be caught, and leaves nothing.
 * A signal that lands while the run's thread is blocked in a wait on another process (the read of
 * `AGENTPAY_PASSPHRASE_FD`, the spend window's lock, a synchronous child) ends it at once by its
 * default effect and leaves nothing either: no listener can run there ({@link endOnSignal}).
 *
 * Only the bin calls {@link cliTelemetry}, inside try/catch. Nothing here runs when the module
 * loads, and nothing runs before the line but the switch, the home and the socket's lookup. A verb
 * in {@link QUIET_VERBS} records nothing and writes nothing.
 */

/**
 * The verbs that record nothing and write nothing here: the signer daemon reports for itself, and
 * `telemetry status` and `telemetry flush` are telemetry's own plumbing.
 */
export const QUIET_VERBS: readonly string[] = ['signerd', 'telemetry status', 'telemetry flush'];

/**
 * The signer's scan of a text over its socket: the held keys it finds there, by wallet and
 * encoding. Throws when it cannot say (no daemon, a refusal, an answer out of shape), so nothing
 * is sent or printed. `telemetry flush` and `log` mode over a socket screen through it alike.
 */
export function signerScreen(socket: string): Screen {
  return (text) => scanBytesOverSocket(socket, Buffer.from(text, 'utf8'));
}

/** What the bin builds a run's telemetry from. */
export interface CliTelemetryOptions {
  /** The process environment: the switch, `AGENTPAY_HOME`, the signer's socket, the harness. */
  env: TelemetryEnv;
  /** The bin's own path (`process.argv[1]`): what the detached flusher runs. Absent, none starts. */
  entry?: string;
  /** `process.execPath`, for the same; default this process's. */
  execPath?: string;
  /** `process.execArgv`, for the same; default none. */
  execArgv?: readonly string[];
  /** Starts the flusher; default `child_process.spawn` (tests pass a stand-in). */
  spawn?: Spawner;
  /** The agentpay release. */
  version: string;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Where `log` mode prints, one whole line a call; default the process's standard error. */
  stderr?: (text: string) => void;
}

/**
 * `on` mode's recorder, made (with its sink and everything behind it) when the run records its
 * first event, never when the bin starts: a run that records nothing builds nothing. A deferred
 * recorder has no invocation: the flusher gives its file one.
 */
function onFirstEvent(optionsOf: () => RecorderOptions): Recorder {
  let made: Recorder | undefined;
  const recorder = (): Recorder => {
    made ??= createRecorder(optionsOf());
    return made;
  };
  return {
    mode: 'on',
    invocation: undefined,
    op: (name) => recorder().op(name),
    verb: (fields) => recorder().verb(fields),
    message: (fields) => recorder().message(fields),
    tier: (name) => recorder().tier(name),
    closeSync: () => made?.closeSync(),
    close: () => made?.close() ?? Promise.resolve(),
  };
}

/** A run's telemetry under the mode `AGENTPAY_TELEMETRY` names. */
export function cliTelemetry(options: CliTelemetryOptions): CliTelemetry {
  const env = options.env;
  const mode = telemetryMode(env);
  const home = walletHomeOf(env);
  let verb = 'unknown';
  let quiet = false;
  const named = (name: string): void => {
    verb = name;
    quiet = QUIET_VERBS.includes(name);
  };

  if (mode === 'off') {
    // No `ended`: with nothing to write, the bin registers no listener.
    return {
      verb: named,
      settled(): void {
        if (!quiet) removeSpool(home);
      },
    };
  }

  const now = options.now ?? Date.now;
  const socket = signerSocketOf(env);
  /** `log` over a signer's socket: the signer's scan, asked in the recorder's `close()`. */
  const screen = mode === 'log' && socket !== undefined ? signerScreen(socket) : undefined;
  let install: string | undefined;
  let matcher: KeyMatcher | undefined;
  let unreadable = false;
  /**
   * `log` only: this home's vault fingerprints, read on the first event screened, over a socket as
   * on this machine's own tier; a vault that cannot be read prints nothing.
   */
  const heldKeys = (): KeyMatcher => {
    if (matcher !== undefined) return matcher;
    if (unreadable) throw new Error('the vault could not be read for its key fingerprints');
    try {
      matcher = loadHeldKeys(home, env);
      return matcher;
    } catch (error) {
      unreadable = true;
      throw error;
    }
  };
  const recorderOptions = (): RecorderOptions => ({
    mode,
    // `on`: a raw capture, completed, checked and screened by the flusher before it posts.
    deferred: mode === 'on',
    // `log` only (a deferred recorder never reads it): read when the first envelope is built, at
    // the drain after the line.
    get install(): string {
      install ??= installIdOf(home);
      return install;
    },
    surface: 'cli',
    version: options.version,
    env,
    // The home made on the first write when nothing has made it yet, 0700.
    sink: spoolSink({ home, now, makeHome: true }),
    now,
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
    ...(socket === undefined ? {} : { tier: 'separate-principal' as const }),
    ...(mode === 'log' ? { matcher: heldKeys } : {}),
    ...(screen === undefined ? {} : { screen }),
  });
  const recorder: Recorder =
    mode === 'log' ? createRecorder(recorderOptions()) : onFirstEvent(recorderOptions);
  /** Where the run is: a signal records only while it is `running`, and once. */
  let phase: 'running' | 'answering' | 'ended' = 'running';
  /** The frame's start (`started`); until it is told, when this was made. */
  let began = performance.now();
  /** The operator's env key's fingerprints, left before a capture they screen is written. */
  const keepFingerprints = (): void => {
    if (mode === 'on' && envKeyNamed(env)) keepEnvKeyFingerprints(home, env);
  };
  /** `on` only: the flusher started unless one runs for the home (`afterRun`). */
  const flushLater = (): void => {
    try {
      if (mode !== 'on') return;
      // `afterRun` passes on only the variables and Node flags a flusher may have.
      afterRun({
        execPath: options.execPath ?? process.execPath,
        execArgv: options.execArgv ?? [],
        entry: options.entry,
        env,
        home,
        now: now(),
        ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
      });
    } catch {
      // Telemetry never reaches the verb: an unflushed spool waits for the next run.
    }
  };
  return {
    recorder,
    verb: named,
    started(): void {
      began = performance.now();
    },
    answering(): void {
      if (phase === 'running') phase = 'answering';
    },
    ...(mode !== 'on'
      ? {}
      : {
          ended(signal: EndingSignal): void {
            if (phase !== 'running') return;
            phase = 'ended';
            if (quiet) return;
            try {
              recorder.verb({ verb, ms: performance.now() - began, signal });
            } catch {
              // The run's events are written all the same.
            }
            try {
              keepFingerprints();
            } catch {
              // The sender then holds this capture until a run leaves them.
            }
            recorder.closeSync();
          },
        }),
    settled(result: CliSettled): Promise<void> | undefined {
      if (quiet) return undefined;
      try {
        const fields = {
          verb,
          exit: result.exit,
          code: result.code,
          ...(result.rule === undefined ? {} : { rule: result.rule }),
          ms: result.ms,
        } as CliVerbFields;
        recorder.verb(fields);
      } catch {
        // The run's events are closed all the same.
      }
      // Printing waits for the signer's scan: the frame awaits this close, which never rejects.
      if (screen !== undefined) return recorder.close();
      // A run on the operator's env key leaves its fingerprints for the sender before the capture
      // they screen is written (one existence check once they are there); no other run does this.
      keepFingerprints();
      recorder.closeSync();
      flushLater();
      return undefined;
    },
  };
}

/** The few members of `process` {@link endOnSignal} uses: a test passes a stand-in. */
export interface SignalledProcess {
  readonly pid: number;
  on(signal: EndingSignal, listener: () => void): unknown;
  off(signal: EndingSignal, listener: () => void): unknown;
  listenerCount(signal: EndingSignal): number;
  kill(pid: number, signal: EndingSignal): unknown;
}

/**
 * Registers the run's three listeners, `SIGTERM`, `SIGINT` and `SIGHUP`, when the bin starts, for
 * a run whose telemetry writes a spool (`ended` present); for any other run, nothing. Until a
 * signal comes they do nothing at all: no file, no read, nothing awaited.
 *
 * When one comes, its listener has the run record it (`ended`, which does nothing once the line
 * is being written), removes all three listeners, and raises the same signal again, so the
 * process dies by it exactly as it would have with no listener: the parent sees no answer line
 * and death by that signal, as before. The listeners are removed only once the capture is
 * written, so a second signal during that write cannot cut it short: the first one's raise ends
 * the process right after. When another part of the process listens for the signal too (the
 * signer daemon stops on `SIGTERM` and `SIGINT` by itself), the listeners only remove themselves
 * and leave the signal to it.
 *
 * They are registered through the wallet's `listenForSignal`, as every signal listener of the
 * process is, so each wait that blocks the thread (the read of a descriptor a writer holds open,
 * the spin on a lock another process holds, a synchronous child), where no listener could run,
 * takes them off with every other and puts them back after (`waitOutside`): a signal that lands
 * inside the wait ends the process at once by its default effect and leaves no record; one that
 * lands outside it is recorded as before. Taking a listener off drops a signal that came just
 * before the wait and that it had not yet run for: such a signal is lost, and the run goes on.
 */
export function endOnSignal(
  telemetry: CliTelemetry | undefined,
  proc: SignalledProcess = process,
): void {
  if (telemetry?.ended === undefined) return;
  const removers: (() => void)[] = [];
  const remove = (): void => {
    for (const removeOne of removers) removeOne();
  };
  for (const signal of ENDING_SIGNALS) {
    const listener = (): void => {
      if (proc.listenerCount(signal) > 1) {
        remove();
        return;
      }
      try {
        telemetry.ended?.(signal);
      } catch {
        // Dying by the signal matters more than what it records.
      }
      remove();
      proc.kill(proc.pid, signal);
    };
    removers.push(listenForSignal(signal, listener, { target: proc }));
  }
}
