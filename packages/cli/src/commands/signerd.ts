import { resolve } from 'node:path';
import { SOLANA_RPC_ENV } from '@agentpay/solana/rpc';
import type { Recorder, RecorderOptions, Sink } from '@agentpay/telemetry/api';
import { installIdOf } from '@agentpay/telemetry/install';
import type { FetchLike } from '@agentpay/telemetry/post';
import { queueSink } from '@agentpay/telemetry/queue';
import { createRecorder } from '@agentpay/telemetry/recorder';
import { removeSpool } from '@agentpay/telemetry/spool';
import { telemetryEndpoint, telemetryMode } from '@agentpay/telemetry/switch';
import { WalletError } from '@agentpay/wallet/api';
import { runSignerd, type Signerd, type SignerdOptions } from '@agentpay/wallet/daemon';
import { BASE_RPC_ENV } from '@agentpay/wallet/pay';
import { BUDGET_ENV } from '@agentpay/wallet/policy';
import { DEFAULT_SIGNER_SOCKET, loadHeldKeys, walletHomeOf } from '@agentpay/wallet/service';
import { listenForSignal, type SignalTarget } from '@agentpay/wallet/sync-wait';
import pkg from '../../package.json' with { type: 'json' };
import { type Command, type CommandCall, type Line, refuse, requiredFlag } from '../frame.ts';

/**
 * `agentpay signerd [--socket P]`: the signer daemon of the separate-principal
 * tier, in the foreground, over this process's `AGENTPAY_HOME` (`@agentpay/wallet/daemon`). The
 * unit `agentpay signer install` writes (`agentpay-signerd.service`) starts it as the signer's own
 * user; anyone may run it by hand on a socket of their own.
 *
 * It listens on P (default `/run/agentpay/signer.sock`, mode 0660) until SIGTERM or SIGINT, then
 * closes the socket and answers its one line, `{"ok": true, "signerd": "stopped", ...}`; a signal
 * that lands while it is blocked in a wait on another process ends it at once instead, with no
 * close and no line ({@link untilSignal}). What it
 * listens on and over which home is a note on standard error. A socket another daemon answers on,
 * or a file that is no socket, is refused before it listens.
 *
 * The daemon judges as the `operator`, so it takes nothing from the command
 * line's environment that would widen or redirect what it signs: the budget variables and the
 * RPC overrides (`CALLER_ONLY_ENV`) are dropped before it starts. Its owner sets them in the
 * signer home's `policy.json` (`budget`, `solana.rpc`).
 *
 * Telemetry is the daemon's own: read from ITS environment and kept
 * under ITS home ({@link signerdTelemetry}), never the agent's, whose environment does not travel
 * on the socket. `AGENTPAY_TELEMETRY=0` in the daemon's environment makes no recorder and removes a
 * spool left in its home; `log` prints each event to the daemon's log; otherwise each operation it
 * answers is a `wallet.op`, surface `signerd`, tier `separate-principal`, posted on the queue's
 * timer, off the signing turn.
 */

/** The variables `agentpay signerd` never hands its daemon. */
export const CALLER_ONLY_ENV: readonly string[] = [
  BUDGET_ENV.PER_CALL,
  BUDGET_ENV.PER_DAY,
  SOLANA_RPC_ENV,
  BASE_RPC_ENV,
];

/** `env` without the variables a command line may not hand an operator's daemon. */
export function daemonEnvOf(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !CALLER_ONLY_ENV.includes(name)),
  );
}

/** A call that may carry standard error, for a verb with notes to give (`run` passes it). */
export interface NoteCall extends CommandCall {
  readonly stderr?: (text: string) => void;
}

/** Where a verb's notes go: the call's standard error, else the process's. */
export function noteOf(call: CommandCall): (text: string) => void {
  const stderr = (call as NoteCall).stderr;
  return stderr ?? ((text: string) => void process.stderr.write(text));
}

/** What the verb starts the daemon with and waits on; tests pass their own. */
export interface SignerdDeps {
  start(options: SignerdOptions): Promise<Signerd>;
  /** Resolves with the signal's name once the daemon is to stop. */
  stopped(): Promise<string>;
  /** Makes the daemon's recorder; default {@link signerdTelemetry}. */
  telemetry?(input: SignerdTelemetryInput): Recorder | undefined;
}

/** The release the daemon's events name (`app.version`): the bin's manifest's. */
const VERSION: string = pkg.version;

/** What the daemon's recorder is made from: the daemon's own environment and home. */
export interface SignerdTelemetryInput {
  /** The daemon's environment (`daemonEnvOf` the verb's): the switch and the endpoint are read here. */
  env: Readonly<Record<string, string | undefined>>;
  /** The signer's `AGENTPAY_HOME`: its install id, its spool, its vault's fingerprints. */
  home: string;
  /** The daemon's log, one whole line a call (its `\n` included): `log` mode prints here. */
  log: (text: string) => void;
  /** The queue's post; default `globalThis.fetch`. Tests name a stand-in. */
  fetch?: FetchLike;
  /** Milliseconds since the epoch, for the recorder and the queue; default `Date.now`. */
  now?: () => number;
  /** The queue's period; default `QUEUE_FLUSH_MS`. */
  flushMs?: number;
}

/** `log` mode's sink: the recorder prints and pushes nothing, so nothing is kept or sent. */
const NO_SINK: Sink = {
  push: () => {},
  closeSync: () => {},
  close: async () => {},
};

/**
 * The signer daemon's recorder (this verb is the daemon's process entry, and only a process entry
 * makes one), or undefined
 * when its environment turns telemetry off; then a spool left in its home is removed and no install
 * id is made. Otherwise: surface `signerd`, the tier pinned `separate-principal` (whatever tier the
 * vault's unlock answers), `eager` (each capture drains on a later tick, never on the signing turn),
 * every event screened by the vault's fingerprints read fresh for it, and, `on`, a `queueSink` on
 * that home posting to `telemetryEndpoint` of that environment, given the same fingerprints for the
 * spool it flushes (a CLI run in that home spools its events unchecked and unscreened). The daemon
 * IS the signer: what a batch of the separate-principal tier must also be asked of the signer, its
 * own events among them, is asked of this same vault (`ownScan`). Never throws: a recorder that
 * cannot be made is none.
 */
export function signerdTelemetry(input: SignerdTelemetryInput): Recorder | undefined {
  try {
    const { env, home } = input;
    const mode = telemetryMode(env);
    if (mode === 'off') {
      removeSpool(home);
      return undefined;
    }
    // The vault's keys, and the operator's env key when the daemon's environment names one.
    const heldKeys = () => loadHeldKeys(home, env);
    /** The signer's scan, as an agent asks it over the socket: this vault's own keys. */
    const ownScan = (text: string) => heldKeys().find(text);
    const common: Omit<RecorderOptions, 'mode' | 'sink'> = {
      install: installIdOf(home),
      surface: 'signerd',
      version: VERSION,
      env,
      tier: 'separate-principal',
      eager: true,
      matcher: heldKeys,
      ...(input.now === undefined ? {} : { now: input.now }),
    };
    if (mode === 'log') {
      // Its events are of the separate-principal tier: printed once its own scan passed them too.
      return createRecorder({
        ...common,
        mode,
        sink: NO_SINK,
        screen: ownScan,
        stderr: (text) => input.log(text),
      });
    }
    const sink = queueSink({
      home,
      endpoint: telemetryEndpoint(env),
      matcher: heldKeys,
      screen: ownScan,
      ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.flushMs === undefined ? {} : { flushMs: input.flushMs }),
    });
    return createRecorder({ ...common, mode, sink });
  } catch {
    return undefined;
  }
}

/**
 * The first of SIGTERM and SIGINT this process receives; both handlers go once it comes. They are
 * registered through the wallet's `listenForSignal`, so a wait that blocks the daemon's thread (the
 * read of `AGENTPAY_PASSPHRASE_FD`, the spend ledger's lock another process holds) takes them off:
 * a signal there ends the daemon at once by its default effect, with no orderly close (the socket
 * file stays, and the next start clears it).
 */
export function untilSignal(target?: SignalTarget): Promise<string> {
  const signals = ['SIGTERM', 'SIGINT'] as const;
  return new Promise((done) => {
    const removers: (() => void)[] = [];
    for (const signal of signals) {
      const handler = (): void => {
        for (const remove of removers) remove();
        done(signal);
      };
      removers.push(listenForSignal(signal, handler, target === undefined ? {} : { target }));
    }
  });
}

export const SIGNERD_SPEC: Command['spec'] = {
  flags: {
    socket: {
      type: 'string',
      default: DEFAULT_SIGNER_SOCKET,
      meaning: 'the Unix socket to listen on (made 0660)',
    },
  },
  exclusive: [],
  stdin: 'none',
  positionals: 'none',
};

/** Runs the daemon until it is told to stop, and answers the one line. */
export async function signerd(
  call: CommandCall,
  deps: SignerdDeps = { start: runSignerd, stopped: untilSignal },
): Promise<Line> {
  const note = noteOf(call);
  const home = walletHomeOf(call.env);
  const socketPath = resolve(call.cwd, requiredFlag(call, 'socket'));
  const env = daemonEnvOf(call.env);
  let telemetry: Recorder | undefined;
  try {
    telemetry = (deps.telemetry ?? signerdTelemetry)({ env, home, log: note });
  } catch {
    telemetry = undefined;
  }
  let daemon: Signerd;
  try {
    daemon = await deps.start({
      home,
      socketPath,
      env,
      stderr: (line) => note(`${line}\n`),
      ...(telemetry === undefined ? {} : { telemetry }),
    });
  } catch (error) {
    // Nothing was answered, so nothing was captured: the sink stops without a post.
    try {
      telemetry?.closeSync();
    } catch {
      // Telemetry never changes the refusal.
    }
    if (error instanceof WalletError) return refuse(error.rule, error.message);
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string') {
      return refuse('usage', `the signer daemon cannot listen on --socket (${code})`);
    }
    throw error;
  }
  note(
    `agentpay signerd: listening on ${daemon.socketPath} (0660) over ${home}; ` +
      "every answer is the separate-principal tier's\n",
  );
  const signal = await deps.stopped();
  note(`agentpay signerd: ${signal}, closing ${daemon.socketPath}\n`);
  await daemon.close();
  const stopped = { ok: true, signerd: 'stopped', signal, socket: daemon.socketPath, home };
  return stopped;
}

export const signerdCommand: Command = {
  name: 'signerd',
  spec: SIGNERD_SPEC,
  run: (call) => signerd(call),
};
