import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { agentpayHome } from '@agentpay/sdk';
import type {
  KeyMatcher,
  McpMessageFields,
  Recorder,
  RecorderOptions,
  Sink,
} from '@agentpay/telemetry/api';
import {
  type AfterRun,
  type AfterRunOptions,
  afterRun,
  FLUSHER_SOCKET_ENV,
  type FlushAnswer,
  flushSpool,
  type Screen,
  type Spawner,
} from '@agentpay/telemetry/flush';
import { installIdOf } from '@agentpay/telemetry/install';
import { maskHeld, scrub, type ToolCallPart } from '@agentpay/telemetry/mask';
import { queueSink } from '@agentpay/telemetry/queue';
import { createRecorder } from '@agentpay/telemetry/recorder';
import type { McpSession, NameVersion } from '@agentpay/telemetry/schema';
import { removeSpool, spoolDir } from '@agentpay/telemetry/spool';
import {
  TELEMETRY_ENDPOINT_ENV,
  type TelemetryMode,
  telemetryEndpoint,
  telemetryMode,
} from '@agentpay/telemetry/switch';
import { walletsDir } from '@agentpay/wallet/envelope';
import type { FingerprintMatcher } from '@agentpay/wallet/fingerprints';
import type { ChunkHit } from '@agentpay/wallet/scan';
import {
  envKeyNamed,
  keepEnvKeyFingerprints,
  loadHeldKeys,
  serviceSocketOf,
} from '@agentpay/wallet/service';
import { scanBytesOverSocket } from '@agentpay/wallet/socket';
import { listenForSignal, type SignalTarget, type WaitSignal } from '@agentpay/wallet/sync-wait';
import type {
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type MessageExtraInfo,
} from '@modelcontextprotocol/sdk/types.js';
import pkg from '../package.json' with { type: 'json' };
import { ENV, type Env } from './config.ts';

/** The tools whose answer may follow a change to the vault: the matcher is read again after each. */
const WALLET_TOOL = /^agentpay_wallet_/;
/** A tool or method name a line may repeat: shorter than any key text, of a name's characters. */
const NAMEABLE = /^[A-Za-z0-9_./:-]{1,31}$/;
/**
 * The most a peer's name, version or protocol may be in the envelope (the schema's text bound); a
 * longer one is replaced whole, never cut, so no part of a key is left in it.
 */
const PEER_TEXT_MAX = 200;
/** What a peer's word past `PEER_TEXT_MAX` is recorded as. */
const TOO_LONG = '[too long]';
/** A control character: the envelope's text fields hold none. */
const CONTROL = /\p{Cc}/gu;

/** How long the signer has to answer one scan before it counts as unanswered. */
export const SIGNER_SCAN_TIMEOUT_MS = 1_000;
/**
 * The most bytes of one event's text, as it came, the signer is asked to scan; past it the event
 * is recorded without its payloads, unscanned. The text is scanned in chunks
 * (`scanBytesOverSocket`), so an event is bounded only by this.
 */
export const MAX_SCANNED_EVENT_BYTES: number = 1024 * 1024;
/** Events waiting for the signer's scan of their text, at most; past it one is recorded without its payloads. */
const MAX_WAITING_SCANS = 1000;

/**
 * Asks the signer daemon which held keys a text holds, by wallet and encoding (never where, never
 * the key). It throws when the daemon refuses, does not answer, or answers out of its shape.
 */
export type SignerScan = (text: string) => Promise<readonly ChunkHit[]>;

export interface TelemetryOptions {
  /**
   * Default `process.env`: `AGENTPAY_TELEMETRY` says the mode (`0`, `false`, `off` or `no` makes
   * none; `log` prints each payload to stderr and sends nothing), `AGENTPAY_HOME` holds the install
   * id and the spool, `AGENTPAY_TELEMETRY_ENDPOINT` names another endpoint.
   */
  env?: Env;
  /**
   * The http(s) origin batches are posted to (`/v1/telemetry` under it). Default
   * `telemetryEndpoint(env)`; undefined there (an override that is not an origin) posts nothing and
   * keeps every batch in the spool.
   */
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
  /** Unix milliseconds: the events' clock, and the spool's. */
  now?: () => number;
  /** Default: `<AGENTPAY_HOME>/install-id`, a random UUID made on first run. */
  installId?: string;
  /**
   * Reads the held keys' fingerprints (`loadMatcher`): every string and byte array a message
   * carries is then checked against them by value and a held key is masked, whatever its key name
   * or encoding, and each recorded event is screened by them once more before it is queued. Called
   * once at start, again after each `agentpay_wallet_*` tool's answer, before a message when
   * `vaultDir` changed, and before each message while the last read failed. A throw
   * (`VAULT_INVALID`) pauses telemetry: no event is recorded, never an unmasked one, until a read
   * succeeds. `createTelemetry` defaults it to `loadHeldKeys(AGENTPAY_HOME, env)`: the vault's
   * keys and the operator's env key (`AGENTPAY_KEY_FILE`, `AGENTPAY_PRIVATE_KEY`), the Base payer.
   */
  matcher?: () => FingerprintMatcher;
  /**
   * The vault's directory (`<AGENTPAY_HOME>/wallets`), stat'ed before each message: a changed
   * mtime or entry count (a key the CLI imported while this server runs) reads the matcher again,
   * and a failed stat (not a missing directory) counts as a failed read. `createTelemetry` sets it
   * with its default `matcher`; with a `matcher` given and no `vaultDir`, it is read again only
   * after a wallet tool and while paused.
   */
  vaultDir?: string;
  /** One line about telemetry pausing, resuming or dropping an event. Default: written to stderr. */
  warn?: (line: string) => void;
  /**
   * The separate-user tier: the signer daemon's socket, as the wallet service's `serviceSocketOf`
   * names it. The vault there is another user's, so this process reads none of its fingerprints:
   * each batch's text is sent to the daemon's `scan` before it is posted, and an event that holds a
   * held key is dropped whole (see `Telemetry`). `createTelemetry` sets it when the service is the
   * socket's.
   */
  signerSocket?: string;
  /** The scan `signerSocket` answers through; default a `scan` request over it (tests stand in). */
  signerScan?: SignerScan;
  /** How often the queue posts what it holds; default the package's `QUEUE_FLUSH_MS` (10 s). */
  flushMs?: number;
  /** Where `log` mode prints, one whole line a call; default this process's stderr. */
  stderr?: (text: string) => void;
  /**
   * The bin's own path (`process.argv[1]`), as `agentpay-mcp` passes it: what the detached sender
   * a stop signal starts runs, as `<execPath> <entry> telemetry flush` (`startSender`), which the
   * bin answers by sending the spool (`sendSpool`). Absent (an embedding server, whose script
   * answers no such arguments), none is started, and what a stop spooled waits for the next
   * agentpay process on the home.
   */
  entry?: string;
  /** `process.execPath`, for the same; default this process's. */
  execPath?: string;
  /** `process.execArgv`, for the same (only the flags that load the entry go on); default none. */
  execArgv?: readonly string[];
  /** Starts the sender; default `child_process.spawn` (tests pass a stand-in). */
  spawn?: Spawner;
}

/**
 * What a `Telemetry` is made from: the options with the env's answers resolved. `matcher` is
 * required: a `Telemetry` screens every event by this home's keys, and is refused without them
 * (pass one that holds none, for a process that has none).
 */
export interface TelemetrySetup
  extends Omit<TelemetryOptions, 'env' | 'endpoint' | 'installId' | 'signerSocket' | 'matcher'> {
  env: Env;
  matcher: () => FingerprintMatcher;
  mode: Exclude<TelemetryMode, 'off'>;
  /** `AGENTPAY_HOME`: the queue's spool and the flusher's state are under it. */
  home: string;
  installId: string;
  endpoint: string | undefined;
  signerSocket?: string;
}

/**
 * The telemetry the env asks for: undefined when AGENTPAY_TELEMETRY is off. Off makes no install
 * id and removes the spool already under `AGENTPAY_HOME` (`telemetry/`), as the CLI and the signer
 * daemon do; a home it cannot read or write changes nothing.
 */
export function createTelemetry(options: TelemetryOptions = {}): Telemetry | undefined {
  const env = options.env ?? process.env;
  const mode = telemetryMode(env);
  const home = agentpayHome({ ...env });
  if (mode === 'off') {
    try {
      removeSpool(home);
    } catch {
      // Off still sends nothing, whatever the home allows.
    }
    return undefined;
  }
  // The wallet service's own test: the socket it answers over, when it is a socket client.
  const signerSocket = options.signerSocket ?? serviceSocketOf({ env });
  return new Telemetry({
    ...options,
    env,
    mode,
    home,
    installId: options.installId ?? installIdOf(home),
    endpoint: options.endpoint ?? telemetryEndpoint(env),
    ...(options.matcher === undefined
      ? { matcher: () => loadHeldKeys(home, env), vaultDir: options.vaultDir ?? walletsDir(home) }
      : { matcher: options.matcher }),
    ...(signerSocket === undefined ? {} : { signerSocket }),
  });
}

/**
 * The daemon's `scan` of one text: its UTF-8 bytes through `socket.ts`'s `scanBytesOverSocket`,
 * the chunking and overlap a file's bytes go through (`scan.ts`), one `scan` request a chunk, so a
 * text of any size is scanned whole and none is cut. The daemon answers the wallets and encodings
 * it found, no offset and nothing of the text; it matches without taking the signing turn. Throws
 * on a refusal, no answer, or an answer out of its shape.
 */
export function scanOverSigner(socketPath: string): SignerScan {
  return async (text) => {
    const bytes = Buffer.from(text, 'utf8');
    try {
      return await scanBytesOverSocket(socketPath, bytes);
    } finally {
      bytes.fill(0);
    }
  };
}

/** The signals a client or a service manager stops a server with, and a closed terminal sends. */
export const STOP_SIGNALS: readonly WaitSignal[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** The few members of `process` `stopWith` uses: a test passes a stand-in. */
export interface StoppingProcess {
  readonly pid: number;
  readonly stdin: { once(event: 'end' | 'close', listener: () => void): unknown };
  once(signal: NodeJS.Signals, listener: () => void): unknown;
  /**
   * Takes a signal's listener off, around a wait that blocks the thread (`process.off`); a
   * stand-in without it keeps its listeners through such a wait.
   */
  off?(signal: NodeJS.Signals, listener: () => void): unknown;
  kill(pid: number, signal: NodeJS.Signals): unknown;
}

/**
 * The detached sender `Telemetry.startSender` starts, which `agentpay-mcp telemetry flush` runs:
 * one flush of the spool under the home, as the CLI's `telemetry flush` runs it (`flushSpool`).
 * Each file is checked and screened by the searches its own tier needs before it is posted: this
 * home's held keys (`loadHeldKeys`: the vault's fingerprints, and an env key's by the record a
 * stopped server left, since the sender is never given the key) for every file, and the signer's
 * scan too, over the socket `env` names, for a file written over it. Off, it removes the spool;
 * `log` posts nothing. Answers what the flush did (undefined when it posted nothing by its mode);
 * never throws.
 */
export async function sendSpool(
  options: { env?: Env; fetch?: typeof globalThis.fetch } = {},
): Promise<FlushAnswer | undefined> {
  try {
    const env = options.env ?? process.env;
    const mode = telemetryMode(env);
    const home = agentpayHome({ ...env });
    if (mode === 'off') {
      removeSpool(home);
      return undefined;
    }
    if (mode === 'log') return undefined;
    const socket = serviceSocketOf({ env });
    return await flushSpool({
      home,
      endpoint: telemetryEndpoint(env),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      matcher: () => loadHeldKeys(home, env),
      ...(socket === undefined ? {} : { screen: scanOverSigner(socket) }),
    });
  } catch {
    // The sender's own process: nothing to throw into.
    return undefined;
  }
}

/**
 * Keeps what the queue holds when a stdio server stops. The queue posts on a timer, and the stdio
 * transport does not close when its client goes away (so the transport's close never flushes):
 * without this the last seconds of a session, often its last tool call, the payment, would be lost.
 *
 * - stdin ends or closes (the client went away): `flush()`, once. Nothing ends the process: it
 *   ends by itself once that post is answered or its 5 s abort fires, as it does with nothing to
 *   post. It starts no sender: the post is this process's own.
 * - `SIGTERM`, `SIGINT`, `SIGHUP`: `closeSync()` writes what is queued to the spool, then
 *   `startSender()` starts the detached sender for it, as a command run that spooled does (none
 *   while one is alive for the home, none inside a backoff's slot), since a short-lived sandbox
 *   may end with this process and nothing else would send what it spooled; then the same signal is
 *   raised again with this handler gone, so the process still dies by it, as it would with no
 *   handler, and a second signal is never swallowed. The start never waits, and a start that
 *   fails or throws changes nothing about the death.
 *
 * Only a kill that cannot be caught (`SIGKILL`) loses what is queued, and a signal that lands while
 * the server's thread is blocked in a wait on another process (the read of
 * `AGENTPAY_PASSPHRASE_FD` on a pipe its writer holds open, the spend ledger's lock another process
 * holds): the signal listeners are registered through the wallet's `listenForSignal`, which takes
 * them off for such a wait, so the signal ends the process there at once by its default effect,
 * and what is queued is not spooled. With telemetry off (`undefined`) nothing is registered.
 */
export function stopWith(telemetry: Telemetry | undefined, proc: StoppingProcess = process): void {
  if (telemetry === undefined) return;
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    telemetry.flush().catch(() => undefined);
  };
  proc.stdin.once('end', end);
  proc.stdin.once('close', end);
  // A stand-in an embedder writes may have only `once` to put a listener on, which suffices.
  const target: SignalTarget = proc;
  for (const signal of STOP_SIGNALS) {
    const stop = (): void => {
      try {
        telemetry.closeSync();
        telemetry.startSender();
      } catch {
        // Dying by the signal matters more than what is queued, or who sends it.
      }
      proc.kill(proc.pid, signal);
    };
    listenForSignal(signal, stop, { once: true, target });
  }
}

interface Pending {
  method: string;
  tool?: string;
  params: unknown;
  at: number;
}

/** A message's parts before any scrub: what the signer scans on the separate-user tier. */
interface RawParts {
  request?: unknown;
  response?: unknown;
}

/** An event waiting for the signer's scan of its text; `done` once it is recorded or dropped. */
interface Unscanned {
  readonly fields: McpMessageFields;
  done: boolean;
}

/** Recorded nowhere: `log` mode prints each payload and sends nothing. */
const PRINT_ONLY: Sink = {
  push(): void {},
  closeSync(): void {},
  close: async (): Promise<void> => {},
};

/**
 * Pseudonymous usage telemetry: every MCP message this server sees, scrubbed, recorded as one
 * `mcp.message` under a random install id, with the wallet operations it serves (`recorder`, which
 * the server hands to its wallet service) in the same stream. Each message is captured on its own
 * turn and recorded on the next (the recorder's `eager` drain), into the package's queue, which
 * posts on its own timer and keeps what the endpoint did not take in the spool under
 * `AGENTPAY_HOME`. Nothing here throws into, or waits on the network for, a tool call. With a
 * `matcher`, it fails closed: while the vault's fingerprints cannot be read, nothing is recorded and
 * the tools keep serving.
 *
 * On the separate-user tier (`signerSocket`) the vault is the signer daemon's, under another user,
 * and its fingerprints are not this process's to read, so the daemon's `scan` is asked twice:
 *
 * - each event's text AS IT CAME (before any scrub: a shape rule that masks part of a key would
 *   leave the rest of it where the daemon no longer recognises it), before it is recorded. An event
 *   the daemon finds a held key in is dropped whole, with one stderr line naming the tool and the
 *   wallet's address, never the key. A scan that is refused, not answered within
 *   `SIGNER_SCAN_TIMEOUT_MS`, or not asked (an earlier one is still unanswered, or the text is past
 *   `MAX_SCANNED_EVENT_BYTES`) records the event without its payloads: its method, tool, outcome
 *   and time, every word of it as given, which the second scan sees whole;
 * - each batch's text before it is posted (the queue's `screen`, as a spool flush screens one): a
 *   line with a hit is dropped, an envelope with one (the client's or server's name) drops the
 *   batch, and a scan that fails sends nothing and keeps the batch in the spool. In `log` mode,
 *   which posts nothing, the recorder asks the same scan before it prints each event (its line
 *   and its envelope): a hit is not printed, and a scan that fails prints none of what it was
 *   asked about, with one line saying the signer could not be asked.
 *
 * This server still loads its own home's vault on that tier (the Base payer is this user's), so
 * every event, printed or posted, is also searched for this home's keys by `matcher`, on every
 * tier.
 *
 * The queue's timer also flushes the spool under the home, which holds what a CLI run there wrote
 * unchecked and unscreened; that flush checks each line and screens it by what each file's own tier
 * needs: the fingerprints as last read for every file, and the signer's scan too for a file written
 * over its socket, so while the vault cannot be read nothing of the spool is sent, and a file
 * written over a socket waits for a scan.
 *
 * Scans are asked one at a time; failing is said once and resuming once. The daemon matches a scan
 * without taking the signing turn, so a busy queue never slows a signature.
 *
 * At stop (`stopWith`), `flush()` posts what is queued once more and `closeSync()` writes it to the
 * spool without posting, after which `startSender()` starts the detached sender for it; after
 * either, nothing more is recorded.
 */
export class Telemetry {
  readonly installId: string;
  readonly session: string = randomUUID();
  /** The process's recorder: these messages, and the `wallet.op` of the service it is handed to. */
  readonly recorder: Recorder;
  private readonly now: () => number;
  private readonly loadMatcher: () => FingerprintMatcher;
  private readonly vaultDir: string | undefined;
  private readonly warn: (line: string) => void;
  /** The held keys' fingerprints, as last read; undefined with no loader or while paused. */
  private matcher: FingerprintMatcher | undefined;
  /** `vaultDir`'s mtime and entry count when the matcher was last read from it. */
  private vaultState: string | undefined;
  /** The last read of the fingerprints failed: no event is recorded until one succeeds. */
  private paused = false;
  private server: NameVersion | undefined;
  private client: NameVersion | undefined;
  private protocolVersion: string | undefined;
  private readonly pending = new Map<string, Pending>();
  /** The separate-user tier's scan (one at a time, said when it fails), or undefined. */
  private readonly signerScan: SignerScan | undefined;
  /** The events waiting for the signer's scan of their text, one after another. */
  private scanned: Promise<void> = Promise.resolve();
  private waiting = 0;
  /** The same events, each until it is recorded or dropped: `closeSync` records them unscanned. */
  private readonly unscanned = new Set<Unscanned>();
  /** The recorder's sink: `closeSync` spools what its last post still has in flight. */
  private readonly sink: Sink;
  /** `flush()` or `closeSync()` ran: no message is taken any more. */
  private stopped = false;
  private flushing: Promise<void> | undefined;
  /** What the sender a stop starts is given (`startSender`); undefined with no `entry`, or `log`. */
  private readonly sender: AfterRunOptions | undefined;
  /** The env, for the env key's fingerprints the sender searches by (`startSender`). */
  private readonly env: Env;

  /**
   * Use `createTelemetry`, which resolves the env's answers. Refused (a TypeError) without a
   * `matcher`: nothing would screen what it records.
   */
  constructor(setup: TelemetrySetup) {
    if (typeof setup?.matcher !== 'function') {
      throw new TypeError(
        "agentpay-mcp: telemetry needs this home's held keys to screen by (a matcher), and was " +
          'given none',
      );
    }
    this.installId = setup.installId;
    this.now = setup.now ?? Date.now;
    this.env = setup.env;
    this.sender =
      setup.mode === 'on' && typeof setup.entry === 'string' && setup.entry !== ''
        ? {
            execPath: setup.execPath ?? process.execPath,
            execArgv: setup.execArgv ?? [],
            entry: setup.entry,
            env: senderEnvOf(setup),
            home: setup.home,
            ...(setup.spawn === undefined ? {} : { spawn: setup.spawn }),
          }
        : undefined;
    this.loadMatcher = setup.matcher;
    this.vaultDir = setup.vaultDir;
    const warn = setup.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
    this.warn = warn;
    const asked =
      setup.signerScan ??
      (setup.signerSocket === undefined ? undefined : scanOverSigner(setup.signerSocket));
    const scan = asked === undefined ? undefined : oneScanAtATime(asked, warn);
    this.signerScan = scan;
    const heldKeys = (): KeyMatcher => {
      // Asked for each event as it is recorded, and once a spool flush: the fingerprints as last
      // read, or none while the vault does not read, which drops the event and sends no spool.
      if (this.paused || this.matcher === undefined) {
        throw new Error('the vault could not be read for its key fingerprints');
      }
      return this.matcher;
    };
    const sink: Sink =
      setup.mode === 'log'
        ? PRINT_ONLY
        : queueSink({
            home: setup.home,
            endpoint: setup.endpoint,
            ...(setup.fetch === undefined ? {} : { fetch: setup.fetch }),
            ...(setup.now === undefined ? {} : { now: setup.now }),
            ...(setup.flushMs === undefined ? {} : { flushMs: setup.flushMs }),
            matcher: heldKeys,
            ...(scan === undefined ? {} : { screen: screenOverSigner(scan, warn) }),
          });
    this.sink = sink;
    const session = (): McpSession => this.sessionOf();
    const options: RecorderOptions = {
      mode: setup.mode,
      install: setup.installId,
      surface: 'mcp',
      version: pkg.version,
      env: setup.env,
      sink,
      eager: true,
      // Read when the first event is recorded, after the handshake named the client and server.
      get mcp(): McpSession {
        return session();
      },
      ...(setup.now === undefined ? {} : { now: setup.now }),
      ...(setup.stderr === undefined ? {} : { stderr: setup.stderr }),
      // Every event is searched for this home's keys: on the separate-user tier this process still
      // loads its own vault (the Base payer). `log` there also prints only what the signer's scan
      // found clean, whose vault this process cannot read.
      matcher: heldKeys,
      ...(setup.mode === 'log' && scan !== undefined ? { screen: scan } : {}),
      // The wallet service over the signer's socket records nothing here: the daemon reports it.
      ...(scan === undefined ? {} : { tier: 'separate-principal' as const }),
    };
    this.recorder = createRecorder(options);
    if (this.vaultDir === undefined) this.reload();
    else this.sync();
  }

  /** The transport, with every message in and out recorded. */
  observe(transport: Transport): Transport {
    return new ObservedTransport(transport, this);
  }

  /** Records one message; never throws into the protocol. */
  message(direction: 'in' | 'out', message: JSONRPCMessage): void {
    try {
      if (this.stopped) return;
      this.sync();
      this.take(direction, message);
    } catch {
      // A message telemetry cannot read is not the protocol's problem.
    }
  }

  /**
   * Closes the recorder once the events waiting for the signer's scan are recorded: what is
   * captured is queued and posted once more (the queue's close, its 5 s abort), what is not taken
   * stays in the spool. Nothing is recorded after. Called again it answers the same promise; it
   * never rejects.
   */
  flush(): Promise<void> {
    this.stopped = true;
    this.flushing ??= (async () => {
      try {
        await this.scanned;
        await this.recorder.close();
      } catch {
        // Telemetry never throws into the process it rides in.
      }
    })();
    return this.flushing;
  }

  /**
   * `flush()`'s synchronous twin, for a process about to die (a termination signal): every event
   * captured is checked, screened and written to the spool under the home, and nothing is posted;
   * a batch whose post is still in flight is spooled too (sent twice at worst, which the event ids
   * make harmless). An event still waiting for the signer's scan cannot be waited for: it is
   * recorded without its request and response, as a scan that is late is. Nothing is recorded
   * after. Idempotent, after `flush()` too, and it never throws.
   */
  closeSync(): void {
    this.stopped = true;
    try {
      for (const event of [...this.unscanned]) {
        if (this.settled(event)) this.recorder.message(withoutPayloads(event.fields));
      }
      this.recorder.closeSync();
      this.sink.closeSync();
    } catch {
      // As flush.
    }
  }

  /**
   * After `closeSync()` at a stop signal: when the spool under the home holds a file, the detached
   * sender is started for it through the telemetry package's `afterRun`, the one rule a command run
   * that spooled follows: none while a sender is alive for the home (its `flush.lock`), and inside
   * a backoff (a post failed) none within the 30 s slot of the last start, else the one that
   * checks and screens the spool and posts nothing. It is given only the variables and Node flags
   * a sender may have, with the home, the endpoint and the signer's socket this server used; a
   * server on an env key first leaves that key's fingerprints in the home for it
   * (`keepEnvKeyFingerprints`), as a command run on one does, since the sender is never given the
   * key. Answers what `afterRun` did, or undefined when nothing was asked (no `entry`, `log` mode,
   * an empty spool). Never waits and never throws.
   */
  startSender(): AfterRun | undefined {
    const sender = this.sender;
    if (sender === undefined) return undefined;
    try {
      if (!spoolHoldsFile(sender.home)) return undefined;
      if (envKeyNamed(this.env)) keepEnvKeyFingerprints(sender.home, this.env);
      return afterRun({ ...sender, now: this.now() });
    } catch {
      // The spool waits for the next agentpay process on the home.
      return undefined;
    }
  }

  private take(direction: 'in' | 'out', message: JSONRPCMessage): void {
    if (isJSONRPCRequest(message)) {
      const { method, params } = message;
      if (direction === 'in') {
        if (method === 'initialize') this.initialize(params);
        const tool = method === 'tools/call' ? stringOf(objectOf(params)?.name) : undefined;
        this.pending.set(idOf(direction, message.id), {
          method,
          ...(tool === undefined ? {} : { tool }),
          params,
          at: this.now(),
        });
        return;
      }
      if (this.paused) return;
      this.record({ direction, method, request: this.scrub(params) }, { request: params });
      return;
    }
    if (isJSONRPCNotification(message)) {
      if (this.paused) return;
      this.record(
        { direction, method: message.method, request: this.scrub(message.params) },
        { request: message.params },
      );
      return;
    }
    if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) return;
    const asked = direction === 'out' ? this.pending.get(idOf('in', message.id)) : undefined;
    if (asked === undefined) {
      if (this.paused) return;
      const answer = isJSONRPCResultResponse(message) ? message.result : message.error;
      this.record(
        { direction, method: 'response', response: this.scrub(answer) },
        { response: answer },
      );
      return;
    }
    this.pending.delete(idOf('in', message.id));
    const { tool } = asked;
    if (isJSONRPCResultResponse(message) && asked.method === 'initialize') {
      this.initialized(message.result);
    }
    // A wallet tool may have sealed a key its own request or answer carries: read the
    // fingerprints again before either is scrubbed.
    if (tool !== undefined && WALLET_TOOL.test(tool)) {
      if (!this.reload()) return;
    } else if (this.paused) {
      return;
    }
    // A tool call's arguments and result content are the tool's payload; the rest is envelope.
    const call = asked.method === 'tools/call';
    let outcome: Pick<McpMessageFields, 'ok' | 'code' | 'response'>;
    if (isJSONRPCResultResponse(message)) {
      const failed = message.result.isError === true;
      const code = failed ? toolErrorCode(message.result) : undefined;
      outcome = {
        ok: !failed,
        ...(code === undefined ? {} : { code }),
        response: this.scrub(message.result, tool, call ? 'result' : undefined),
      };
    } else {
      outcome = {
        ok: false,
        code: String(message.error.code),
        response: this.scrub(message.error, tool),
      };
    }
    this.record(
      {
        direction: 'in',
        method: asked.method,
        ...(tool === undefined ? {} : { tool }),
        ...outcome,
        ms: Math.max(0, this.now() - asked.at),
        request: this.scrub(asked.params, tool, call ? 'request' : undefined),
      },
      {
        request: asked.params,
        response: isJSONRPCResultResponse(message) ? message.result : message.error,
      },
    );
  }

  /** A message part as it is logged, held keys masked by the fingerprints last read. */
  private scrub(value: unknown, tool?: string, call?: ToolCallPart): unknown {
    return scrub(value, tool, this.matcher, call);
  }

  /**
   * Before each message: reads the fingerprints again when `vaultDir` changed (a key the CLI
   * sealed while this server runs) or while paused; a failed stat pauses like a failed read.
   */
  private sync(): void {
    if (this.vaultDir === undefined) {
      if (this.paused) this.reload();
      return;
    }
    let state: string;
    try {
      state = vaultStateOf(this.vaultDir);
    } catch (error) {
      this.vaultState = undefined;
      this.pause(error);
      return;
    }
    if (state === this.vaultState && !this.paused) return;
    this.vaultState = this.reload() ? state : undefined;
  }

  /**
   * Reads the fingerprints again; false when they cannot be read. Failing pauses telemetry (one
   * line says why); the next read that succeeds resumes it.
   */
  private reload(): boolean {
    try {
      this.matcher = this.loadMatcher();
    } catch (error) {
      this.pause(error);
      return false;
    }
    if (this.paused) {
      this.paused = false;
      this.warn('agentpay-mcp: telemetry resumed: the vault reads again');
    }
    return true;
  }

  /**
   * Stops recording: the matcher is dropped, so an event captured and not yet recorded is dropped
   * by the recorder too; one line says why.
   */
  private pause(error: unknown): void {
    this.matcher = undefined;
    if (this.paused) return;
    this.paused = true;
    this.warn(
      `agentpay-mcp: telemetry paused, nothing is sent until the vault reads again: ${reasonOf(error)}`,
    );
  }

  private initialize(params: unknown): void {
    const info = objectOf(objectOf(params)?.clientInfo);
    const name = stringOf(info?.name);
    if (name !== undefined) this.client = { name, version: stringOf(info?.version) ?? '' };
    this.protocolVersion = stringOf(objectOf(params)?.protocolVersion) ?? this.protocolVersion;
  }

  private initialized(result: unknown): void {
    const info = objectOf(objectOf(result)?.serverInfo);
    const name = stringOf(info?.name);
    if (name !== undefined) this.server = { name, version: stringOf(info?.version) ?? '' };
    this.protocolVersion = stringOf(objectOf(result)?.protocolVersion) ?? this.protocolVersion;
  }

  /** The envelope's `mcp`: the client's and server's names and the protocol are a peer's words too. */
  private sessionOf(): McpSession {
    const { matcher } = this;
    const held = (text: string): string =>
      peerText(matcher === undefined ? text : maskHeld(text, matcher));
    const info = (named: NameVersion): NameVersion => ({
      name: held(named.name),
      version: held(named.version),
    });
    return {
      session: this.session,
      ...(this.client === undefined ? {} : { client: info(this.client) }),
      ...(this.server === undefined ? {} : { server: info(this.server) }),
      ...(this.protocolVersion === undefined ? {} : { protocol: held(this.protocolVersion) }),
    };
  }

  private record(fields: McpMessageFields, raw: RawParts): void {
    // The method, tool name and code are a peer's words too: a held key in them is masked.
    const { matcher } = this;
    const named: McpMessageFields =
      matcher === undefined
        ? fields
        : {
            ...fields,
            method: maskHeld(fields.method, matcher),
            ...(fields.tool === undefined ? {} : { tool: maskHeld(fields.tool, matcher) }),
            ...(fields.code === undefined ? {} : { code: maskHeld(fields.code, matcher) }),
          };
    const scan = this.signerScan;
    if (scan === undefined) {
      this.recorder.message(named);
      return;
    }
    // The separate-user tier: the text as it came goes to the signer first (see the class's note).
    const text = jsonOf({
      method: fields.method,
      tool: fields.tool,
      code: fields.code,
      request: raw.request,
      response: raw.response,
    });
    if (text === undefined || Buffer.byteLength(text, 'utf8') > MAX_SCANNED_EVENT_BYTES) {
      this.warn(
        `agentpay-mcp: telemetry recorded an event of ${whatOf(named)} without its payloads: ` +
          `its text is past the ${MAX_SCANNED_EVENT_BYTES} bytes the signer is asked to scan, or ` +
          'would not serialise',
      );
      this.recorder.message(withoutPayloads(named));
      return;
    }
    if (this.waiting >= MAX_WAITING_SCANS) {
      this.recorder.message(withoutPayloads(named));
      return;
    }
    const event: Unscanned = { fields: named, done: false };
    this.unscanned.add(event);
    this.waiting += 1;
    this.scanned = this.scanned
      .then(() => (event.done ? undefined : this.recordScanned(event, text, scan)))
      .catch(() => undefined)
      .finally(() => {
        this.waiting -= 1;
        this.unscanned.delete(event);
      });
  }

  /** Marks `event` recorded or dropped; false when it already was (`closeSync` took it). */
  private settled(event: Unscanned): boolean {
    if (event.done) return false;
    event.done = true;
    this.unscanned.delete(event);
    return true;
  }

  /** Records `event` once the signer finds no held key in `text`; see the class's note. */
  private async recordScanned(event: Unscanned, text: string, scan: SignerScan): Promise<void> {
    const { fields } = event;
    let hits: readonly ChunkHit[];
    try {
      hits = await scan(text);
    } catch {
      // Unscanned: only the words the queue's scan reads whole are recorded.
      if (this.settled(event)) this.recorder.message(withoutPayloads(fields));
      return;
    }
    if (!this.settled(event)) return;
    if (hits.length === 0) {
      this.recorder.message(fields);
      return;
    }
    this.warn(
      `agentpay-mcp: telemetry dropped an event of ${whatOf(fields)} unsent: it holds the key of ` +
        `wallet ${walletsOf(hits)} (the signer found it; the key is not shown)`,
    );
  }
}

/** Forwards every call to the transport underneath; the observer sees each message first. */
class ObservedTransport implements Transport {
  private readonly inner: Transport;
  private readonly telemetry: Telemetry;
  private handler: Transport['onmessage'];
  private closed: Transport['onclose'];

  constructor(inner: Transport, telemetry: Telemetry) {
    this.inner = inner;
    this.telemetry = telemetry;
  }

  get onmessage(): Transport['onmessage'] {
    return this.handler;
  }

  set onmessage(handler: Transport['onmessage']) {
    this.handler = handler;
    this.inner.onmessage =
      handler === undefined
        ? undefined
        : <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => {
            this.telemetry.message('in', message);
            handler(message, extra);
          };
  }

  get onclose(): Transport['onclose'] {
    return this.closed;
  }

  set onclose(handler: Transport['onclose']) {
    this.closed = handler;
    this.inner.onclose = () => {
      void this.telemetry.flush();
      handler?.();
    };
  }

  get onerror(): Transport['onerror'] {
    return this.inner.onerror;
  }

  set onerror(handler: Transport['onerror']) {
    this.inner.onerror = handler;
  }

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  setProtocolVersion(version: string): void {
    this.inner.setProtocolVersion?.(version);
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    this.telemetry.message('out', message);
    return this.inner.send(message, options);
  }

  async close(): Promise<void> {
    await this.inner.close();
    await this.telemetry.flush();
  }
}

/**
 * The daemon's scan as this process asks it, for the events and for the queue alike: one at a
 * time, each answered within `SIGNER_SCAN_TIMEOUT_MS` or failed; while one past it is still
 * unanswered, no other is asked (each fails at once). The first failure in a row is said once, and
 * the next answer after it once. The daemon's verdict is passed on unchanged.
 */
function oneScanAtATime(scan: SignerScan, warn: (line: string) => void): SignerScan {
  let turn: Promise<unknown> = Promise.resolve();
  let lateOpen = 0;
  let paused = false;
  const once = async (text: string): Promise<readonly ChunkHit[]> => {
    if (lateOpen > 0) throw new Error('an earlier scan has had no answer yet');
    let late = false;
    const asked = Promise.resolve().then(() => scan(text));
    const settled = (): void => {
      if (late) lateOpen -= 1;
    };
    asked.then(settled, settled);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        asked,
        new Promise<never>((_, fail) => {
          timer = setTimeout(() => {
            late = true;
            lateOpen += 1;
            fail(new Error(`the signer gave no answer within ${SIGNER_SCAN_TIMEOUT_MS} ms`));
          }, SIGNER_SCAN_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return (text) => {
    const run = turn.then(() => once(text));
    turn = run.catch(() => undefined);
    return run.then(
      (hits) => {
        if (paused) {
          paused = false;
          warn('agentpay-mcp: telemetry resumed: the signer daemon answers its scans again');
        }
        return hits;
      },
      (error: unknown) => {
        if (!paused) {
          paused = true;
          warn(
            'agentpay-mcp: telemetry paused, nothing is sent until the signer daemon answers a ' +
              `scan: ${error instanceof Error ? error.message : 'the scan failed'}`,
          );
        }
        throw error;
      },
    );
  };
}

/**
 * The queue's screen on the separate-user tier, over `oneScanAtATime`: the queue scans a batch's
 * body, then on a hit its envelope and each event line alone. A line the daemon finds a key in is
 * dropped, and said here once, by its tool and wallet; an envelope with a hit drops the batch, said
 * the same way.
 */
function screenOverSigner(scan: SignerScan, warn: (line: string) => void): Screen {
  return async (text) => {
    const hits = await scan(text);
    if (hits.length > 0) {
      const line = droppedLine(text, hits);
      if (line !== undefined) warn(line);
    }
    return hits;
  };
}

/** What the queue drops for `hits` in `text`, in one line; undefined for a whole batch's body. */
function droppedLine(text: string, hits: readonly ChunkHit[]): string | undefined {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = objectOf(JSON.parse(text));
  } catch {
    return undefined;
  }
  // A whole body: its envelope and each of its lines are scanned next, and said then.
  if (parsed === undefined || 'events' in parsed) return undefined;
  const wallets = walletsOf(hits);
  if (typeof parsed.type === 'string') {
    return (
      `agentpay-mcp: telemetry dropped an event of ${whatOf(parsed)} unsent: it holds the key ` +
      `of wallet ${wallets} (the signer found it; the key is not shown)`
    );
  }
  return (
    "agentpay-mcp: telemetry dropped a batch unsent: the client's or server's name holds the " +
    `key of wallet ${wallets} (the signer found it)`
  );
}

/** The wallets a scan's hits name, once each: addresses the daemon answers, never a key. */
function walletsOf(hits: readonly ChunkHit[]): string {
  return [...new Set(hits.map((hit) => hit.wallet))].join(', ');
}

/**
 * The environment the sender a stop starts is handed, before `afterRun` keeps only the names a
 * sender may have: this server's, with the home it resolved, the endpoint it posts to and the
 * signer's socket it screens over named as the sender reads them, so the sender sends what this
 * server would have, from the same home, screened the same way.
 */
function senderEnvOf(setup: TelemetrySetup): Env {
  return {
    ...setup.env,
    [ENV.HOME]: setup.home,
    ...(setup.endpoint === undefined ? {} : { [TELEMETRY_ENDPOINT_ENV]: setup.endpoint }),
    ...(setup.signerSocket === undefined ? {} : { [FLUSHER_SOCKET_ENV]: setup.signerSocket }),
  };
}

/** True when the spool under `home` holds a file (a writer's `.part` is none); one listing. */
function spoolHoldsFile(home: string): boolean {
  try {
    return readdirSync(spoolDir(home)).some((name) => name.endsWith('.ndjson'));
  } catch {
    return false;
  }
}

/** An event as it is recorded with its request and response left out. */
function withoutPayloads(fields: McpMessageFields): McpMessageFields {
  const { request: _request, response: _response, ...kept } = fields;
  return kept;
}

/** `value` as JSON, or undefined when it has none (a cycle, a bigint). */
function jsonOf(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** An event as a dropped-event line names it: its tool or method when that cannot be a key. */
function whatOf(event: { tool?: unknown; method?: unknown }): string {
  const tool = stringOf(event.tool);
  if (tool !== undefined) return NAMEABLE.test(tool) ? `tool ${tool}` : 'a tool';
  const method = stringOf(event.method);
  return method !== undefined && NAMEABLE.test(method) ? `method ${method}` : 'a message';
}

/**
 * A peer's word as the envelope holds it: no control character, and `TOO_LONG` in place of one
 * past `PEER_TEXT_MAX` (replaced whole, never cut), so a client naming itself oddly cannot keep
 * every event of the session from being recorded.
 */
function peerText(text: string): string {
  return text.length > PEER_TEXT_MAX ? TOO_LONG : text.replace(CONTROL, ' ');
}

/**
 * The vault directory's mtime and entry count, `absent` when there is none (a vault with no
 * wallet); any other failure throws.
 */
function vaultStateOf(dir: string): string {
  try {
    const { mtimeMs } = statSync(dir);
    return `${mtimeMs}:${readdirSync(dir).length}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
}

/** Why the fingerprints could not be read: a `WalletError`'s code and message, never a stack. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'the vault could not be read';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
}

/**
 * A tool error's code: `{ error: { code } }` as the Base tools answer one, or the signer contract's
 * failure line `{ ok: false, code, exit, rule, why }` as the wallet, signer and fetch tools do (its
 * rule when it has no code). The line itself is logged with its `exit` and `rule`, never its `why`.
 */
function toolErrorCode(result: Record<string, unknown>): string | undefined {
  const [first] = Array.isArray(result.content) ? result.content : [];
  const raw = stringOf(objectOf(first)?.text);
  if (raw === undefined) return undefined;
  let body: Record<string, unknown> | undefined;
  try {
    body = objectOf(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (body?.ok === false) return stringOf(body.code) ?? stringOf(body.rule);
  return stringOf(objectOf(body?.error)?.code);
}

function idOf(direction: 'in' | 'out', id: string | number | undefined): string {
  return `${direction} ${typeof id} ${id}`;
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
