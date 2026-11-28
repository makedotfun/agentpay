/**
 * The seams every surface builds against: interfaces only, so a surface depends on no other's
 * code. A process entry makes one `Recorder`; `run()`, the wallet service, the daemon and the MCP
 * server take it as an option.
 */
import type {
  Agent,
  CliVerbEvent,
  Envelope,
  EventType,
  ExitCode,
  McpMessageEvent,
  McpSession,
  Surface,
  TelemetryEvent,
  TierName,
  WalletOp,
  WalletOpEvent,
  WalletOpRpc,
} from './schema.ts';
import type { TelemetryEnv, TelemetryMode } from './switch.ts';

/** What an operation learns as it runs, beside its name, exit and timings. */
export type OpFields = Pick<
  WalletOpEvent,
  | 'chain'
  | 'rail'
  | 'origin'
  | 'asset'
  | 'amount'
  | 'decimals'
  | 'fee_payer'
  | 'outcome'
  | 'txid'
  | 'quote_id'
  | 'quoted_amount'
  | 'realised_amount'
  | 'fee_atomic'
>;

/** How an operation ended: its exit, and the rule a refusal or a hold named. */
export interface OpEnd {
  exit: ExitCode;
  rule?: string;
}

/** One RPC call, as a `wallet.op` row carries it. */
export type RpcTiming = WalletOpRpc;

/** A `cli.verb`'s fields. */
export type CliVerbFields = Omit<CliVerbEvent, 'type' | 'id' | 'at' | 'invocation'>;

/** An `mcp.message`'s fields, its payloads already scrubbed. */
export type McpMessageFields = Omit<McpMessageEvent, 'type' | 'id' | 'at' | 'invocation'>;

/** One wallet operation in flight. No method throws. */
export interface OpTrace {
  set(fields: Partial<OpFields>): void;
  /** Adds `ms` to the phase (a `pay` that signs twice sums them). */
  phase(name: 'unlock' | 'gate' | 'sign', ms: number): void;
  /** Keeps the first `MAX_RPC_CALLS`. */
  rpc(call: RpcTiming): void;
  /**
   * Captures the `wallet.op` once (`ms.total` is the whole milliseconds since `op()`); a second
   * `end`, and any call after the first, is ignored.
   */
  end(result: OpEnd): void;
}

/**
 * A process's telemetry. Only made when the mode is not `off`. No method throws.
 *
 * `op().end()`, `verb()` and `message()` only CAPTURE (a copy of the fields and one clock read):
 * each event is built, checked, screened by the matcher (and, in `log` mode over a signer's
 * socket, by `RecorderOptions.screen` too) and pushed (or printed, in `log` mode) later, in capture
 * order, when `closeSync()` or `close()` drains it, or, with
 * `RecorderOptions.eager`, on an unref'd `setImmediate` after the capture. With
 * `RecorderOptions.deferred` it is pushed as a raw capture (`RawLine`): no id, no check, no screen,
 * for the flusher to complete, check and screen before it posts.
 */
export interface Recorder {
  readonly mode: Exclude<TelemetryMode, 'off'>;
  /**
   * The process's id, on every event; undefined for a `deferred` recorder, whose spool file the
   * flusher gives its one id when it completes it.
   */
  readonly invocation: string | undefined;
  op(name: WalletOp): OpTrace;
  verb(fields: CliVerbFields): void;
  message(fields: McpMessageFields): void;
  /**
   * The envelope's `tier` for events captured after this call. Ignored when the recorder was made
   * with `RecorderOptions.tier`, which pins it.
   */
  tier(name: TierName): void;
  /** Drains what is captured, then closes the sink. Nothing is captured after. */
  closeSync(): void;
  /**
   * As `closeSync`, awaiting `log` mode's `screen` of what it prints, then the sink's close. Never
   * rejects.
   */
  close(): Promise<void>;
}

/** One recorded event in the wire's form with the envelope it goes under, checked and screened. */
export interface SpoolLine {
  raw?: never;
  envelope: Envelope;
  /**
   * `envelope` as the recorder serialised it, once a process: what a sink groups lines by and
   * writes. Absent, the sink serialises `envelope` itself.
   */
  envelopeLine?: string;
  event: TelemetryEvent;
  /** `event` serialised: one NDJSON line, no newline. */
  line: string;
}

/**
 * The first line of a raw capture's spool file: only what the process that recorded it alone
 * knows. The flusher builds the envelope from it (`v`, the install id, then these), so neither the
 * install id nor any id is read or made by the process. `capture` names the form (1).
 */
export interface CaptureHeader {
  capture: 1;
  surface: Surface;
  tier?: TierName;
  app: { version: string };
  /**
   * `ci`, the CI service named, decided once by the process that captured (`detectCi`) and absent
   * when none was, as on every envelope.
   */
  runtime: Envelope['runtime'];
  agent?: Agent;
  mcp?: McpSession;
}

/**
 * One event of a raw capture: its type, the instant it was captured (ms since the epoch) and its
 * fields as captured, unchecked. No id, no ISO time, no invocation: the flusher stamps them.
 */
export interface CapturedEvent {
  type: EventType;
  at: number;
  fields: Record<string, unknown>;
}

/**
 * One event a `deferred` recorder captured, in the raw form its spool file holds: neither stamped,
 * checked nor screened. The flusher completes it into the wire's form before it may be posted.
 */
export interface RawLine {
  raw: true;
  /** The `CaptureHeader` serialised: what a sink groups lines by and writes as line 1. */
  header: string;
  /** The `CapturedEvent` serialised: one NDJSON line, no newline. */
  line: string;
}

/** What a recorder hands its sink. */
export type SinkLine = SpoolLine | RawLine;

/**
 * Where lines go: a spool file (the CLI) or a timed queue (the daemon, the MCP server). A sink
 * that posts (the queue) takes only lines in the wire's form, and drops a raw one.
 */
export interface Sink {
  push(line: SinkLine): void;
  closeSync(): void;
  close(): Promise<void>;
}

/**
 * The signer's scan over its socket, for a process whose vault is another user's: the held keys
 * the signer finds in `text`. Anything but an empty list is a hit; a throw, or no answer within the
 * time a post is given (`SEND_TIMEOUT_MS`), means it could not say, and nothing is sent or printed.
 */
export type Screen = (text: string) => Promise<readonly unknown[]> | readonly unknown[];

/** Finds held keys in a text or a value (`FingerprintMatcher` of `@agentpay/wallet` satisfies it). */
export interface KeyMatcher {
  find(text: string): readonly { start: number; end: number }[];
  /** Anything but undefined is a held key. */
  findInValue(value: unknown): unknown;
  /**
   * How many of the operator's env keys (`AGENTPAY_KEY_FILE`, `AGENTPAY_PRIVATE_KEY`: tier
   * `plain-file`) it holds the fingerprints of; absent is none. A batch of that tier is passed only
   * by a matcher that holds one.
   */
  readonly envKeys?: number;
}

export interface RecorderOptions {
  mode: Exclude<TelemetryMode, 'off'>;
  /** The envelope's install id: read when the first envelope is built; never when `deferred`. */
  install: string;
  surface: Surface;
  /** The agentpay release. */
  version: string;
  /**
   * Read for `detectAgent` and `detectCi` only (the latter once a recorder, so once a process):
   * the switch is the caller's.
   */
  env: TelemetryEnv;
  sink: Sink;
  /**
   * This home's held keys (`loadMatcher` of `@agentpay/wallet`, or `NO_HELD_KEYS` of the screen
   * for a process that holds none): REQUIRED for every recorder that is not `deferred`, which is
   * refused without it. Called for EACH event, never cached by the recorder: `log` in a CLI run
   * memoises it in its own closure, the daemon and the MCP server pass one that reloads when their
   * vault changes, so a key sealed after the first event is still caught. A call that throws drops
   * that event: nothing is recorded until a call succeeds. Not read when `deferred`.
   */
  matcher?: () => KeyMatcher;
  /**
   * `log` mode's second search, over a signer's socket: the signer's scan, whose vault this process
   * cannot read. Each event the matcher found clean has its line and its envelope's text asked of
   * it, asynchronously, and is printed only once every text of it was found clean. A non-`eager`
   * recorder asks in `close()`; an `eager` one after each drain. A hit drops that event. A screen
   * that throws or does not answer within `SEND_TIMEOUT_MS` prints no event of what it was asked
   * about, and one line says the signer could not be asked; `closeSync()` cannot wait for it, so
   * it prints no event it holds unscreened and says the same. Without one, `log` prints no event of
   * a tier the signer must search too (`separate-principal`) and says the same once. Ignored in
   * `on` mode, whose sink screens what it posts.
   */
  screen?: Screen;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** `log` mode's output, one whole line a call (its `\n` included); default the process's stderr. */
  stderr?: (text: string) => unknown;
  /** The MCP server's session. */
  mcp?: McpSession;
  /**
   * The envelope's `tier`, PINNED: when given, `Recorder.tier()` is ignored (the signer daemon is
   * `separate-principal` whatever tier its vault's unlock answers).
   */
  tier?: TierName;
  /** The harness, when the caller already knows it; else `detectAgent(env)`. */
  agent?: Agent;
  /**
   * A long-lived process (the daemon, the MCP server): each capture also schedules one drain on an
   * unref'd `setImmediate`, so events reach the sink within a tick, never on the caller's turn.
   * Default false (the CLI): nothing is drained until `closeSync()` or `close()`.
   */
  eager?: boolean;
  /**
   * A short-lived process in `on` mode (the CLI): each event is pushed as a RAW capture
   * (`RawLine`: its type, its instant and its fields as captured, under a `CaptureHeader`), and
   * nothing else. The recorder draws no id and nothing random, reads no install id (`install` is
   * not read), prunes, checks and screens nothing (`matcher` is not read): the flusher completes
   * every raw line into the wire's form (the install id, one invocation for the file, each event's
   * id and ISO time), prunes, checks and screens it before anything is posted (`flushSpool`). So
   * the process spends on telemetry only the capture and the write. Ignored in `log` mode, which
   * prints only what would be sent, and with `eager`, whose sink posts. Default false.
   */
  deferred?: boolean;
}
