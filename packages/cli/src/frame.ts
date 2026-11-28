import {
  EXIT_NAMES,
  type FailureAnswer,
  FailureAnswerSchema,
  type FlagSpec,
  failure,
  type RuleId,
  STDIN_MAX_BYTES,
} from '@agentpay/solana/contract';
import type { Recorder } from '@agentpay/telemetry/api';
import type { EndingSignal } from '@agentpay/telemetry/schema';
import {
  type PayFailureAnswer,
  PayFailureAnswerSchema,
  type WalletService,
} from '@agentpay/wallet/api';
import type { WalletServiceOptions } from '@agentpay/wallet/service';

/**
 * The frame every `agentpay` verb answers in (the signer contract):
 *
 * - stdout is always exactly one JSON line, written once: the verb's answer or the contract's
 *   failure line, never a second line and never a stack;
 * - the exit code is the line's: 0 for `ok: true`, else the failure's `exit`;
 * - stdin, for a verb that reads it, is read whole up to `STDIN_MAX_BYTES` (more is exit 2
 *   `stdin_too_large`), and a terminal on stdin is exit 2 `stdin_tty`;
 * - anything thrown is exit 1 `internal` with no detail, since a throw may come from the key path.
 *
 * Nothing here resolves a path against the working directory or finds a file beside itself: the
 * bin is run from anywhere, and later as one bundled file.
 */

/** What a verb answers: its success line, or the contract's failure line. */
export interface Line {
  readonly ok: boolean;
}

/** Standard input as the frame reads it: chunks, and whether it is a terminal. */
export interface CliStdin extends AsyncIterable<Uint8Array | string> {
  readonly isTTY?: boolean;
}

/** Everything `run` touches outside itself; the bin passes the process's own. */
export interface CliIo {
  stdin: CliStdin;
  /** Called exactly once per run with the one line, `\n` included; the run awaits it. */
  stdout(text: string): void | Promise<void>;
  /** Notes for the owner (never a key); the line never goes here. */
  stderr(text: string): void;
  /** The process environment (`AGENTPAY_HOME`, the unlock, budget, key and RPC variables). */
  env: Readonly<Record<string, string | undefined>>;
  /** What a relative path the caller gives (`--file`, `--expect @file`, `rails add <file>`) means. */
  cwd: string;
  /** Overrides for the wallet service (tests: `fetch`, `now`, `keyring`, `userHome`). */
  service?: Partial<Omit<WalletServiceOptions, 'env' | 'envOwner' | 'cwd' | 'stderr'>>;
  /**
   * The run's telemetry (`cliTelemetry`, made by the bin only). Absent, nothing is recorded and
   * the run is exactly as it would be without it.
   */
  telemetry?: CliTelemetry;
}

/** How a run settled, as the frame hands it to telemetry once its line is written. */
export interface CliSettled {
  /** The exit the run answers. */
  exit: number;
  /** The exit's word (`EXIT_NAMES`). */
  code: string;
  /** The rule a failure line named. */
  rule?: string;
  /** Milliseconds from the frame's start to its line written. */
  ms: number;
}

/**
 * A run's telemetry, as the frame and `run` touch it. Every call is made inside try/catch: nothing
 * it does or throws reaches the line, the exit or another write.
 */
export interface CliTelemetry {
  /** The recorder the wallet service records `wallet.op` through; absent when telemetry is off. */
  readonly recorder?: Recorder;
  /** The verb the run is: a command's name, or `help`, `version`, `unknown`. */
  verb(name: string): void;
  /** Called as the frame starts, before the verb runs: the instant a signal's `ms` counts from. */
  started?(): void;
  /**
   * Called once the line is fixed, just before it is written: from then on a signal records
   * nothing, since the parent may already hold the line.
   */
  answering?(): void;
  /**
   * Called once, after the stdout line is written: records `cli.verb` and writes the spool. A
   * promise only when printing waits on something (`log` over a signer's socket, its scan): the
   * frame awaits it then, and only then.
   */
  settled(result: CliSettled): void | Promise<void>;
  /**
   * Called by the bin's signal listener only (`endOnSignal`), when `signal` ended the run: before
   * `answering`, records one `cli.verb` with that signal and the time since `started`, and writes
   * the spool, synchronously; after it, does nothing. Present only when the run records to the
   * spool (`on`): otherwise no listener is registered.
   */
  ended?(signal: EndingSignal): void;
}

/** A command's spec: the contract's `VerbSpec` shape, with one positional allowed as well. */
export interface CommandSpec {
  flags: Readonly<Record<string, FlagSpec>>;
  /** Flags that may not be given together. */
  exclusive: readonly (readonly string[])[];
  /** `text` and `wire` read stdin whole (a terminal is exit 2); `none` never touches it. */
  stdin: 'none' | 'text' | 'wire';
  /** `one`: exactly one; `paths`: one or more. */
  positionals: 'none' | 'one' | 'paths';
}

/** A flag's value after parsing: a string flag's text, `true` for a boolean given, else absent. */
export type FlagValue = string | boolean | undefined;

/** What a command runs with, after the frame has checked its flags and read its stdin. */
export interface CommandCall {
  /** Each flag given, or its spec's default; absent otherwise. */
  flags: Readonly<Record<string, FlagValue>>;
  positionals: readonly string[];
  /** stdin's bytes exactly as read; empty for a verb that reads none. */
  stdin: Uint8Array;
  service: WalletService;
  /** The run's environment, as `CliIo.env`. */
  env: Readonly<Record<string, string | undefined>>;
  /** What a relative path the caller gives means. */
  cwd: string;
}

export interface Command {
  /** The verb as typed: one word, or a group and a verb (`wallet new`). */
  name: string;
  spec: CommandSpec;
  run(call: CommandCall): Promise<Line>;
}

/** The failure line for a rule (its code and exit follow from the rule). */
export function refuse(rule: RuleId, why: string): FailureAnswer {
  return failure(rule, why);
}

/** The line for anything thrown: no message, no stack. */
export const INTERNAL: FailureAnswer = failure('internal', 'internal error');

/** A string flag's value, or undefined when absent. */
export function stringFlag(call: CommandCall, name: string): string | undefined {
  const value = call.flags[name];
  return typeof value === 'string' ? value : undefined;
}

/** A string flag the spec requires: the frame has already refused its absence. */
export function requiredFlag(call: CommandCall, name: string): string {
  const value = stringFlag(call, name);
  if (value === undefined) throw new Error(`--${name} was required and is absent`);
  return value;
}

/** A boolean flag: true only when given. */
export function booleanFlag(call: CommandCall, name: string): boolean {
  return call.flags[name] === true;
}

/**
 * stdin read whole: its bytes, or exit 2 when it is a terminal (`stdin_tty`) or longer than
 * `max` bytes (`stdin_too_large`, read no further).
 */
export async function readStdin(
  stdin: CliStdin,
  max: number = STDIN_MAX_BYTES,
): Promise<Uint8Array | FailureAnswer> {
  if (stdin.isTTY === true) {
    return refuse(
      'stdin_tty',
      'stdin is a terminal: pipe the bytes to sign into this command (it never prompts)',
    );
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > max) {
      return refuse('stdin_too_large', `stdin holds more than ${max} bytes`);
    }
    chunks.push(bytes);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** True for the contract's failure line. */
export function isFailure(line: Line | FailureAnswer): line is FailureAnswer {
  return line.ok === false;
}

/**
 * The line to print and its exit: an `ok: true` line exits 0; a failure line that is the
 * contract's exits with its `exit`; anything else, a malformed failure included, is `INTERNAL`.
 */
export function settle(line: unknown): { text: string; exit: number } {
  const { text, exit } = settled(line);
  return { text, exit };
}

/**
 * The mark of a failure line `pay` answered. A symbol key: a copy of the line made by spreading it
 * (the dispatch's, which scrubs `why`) keeps it, and no JSON line ever carries it, so nothing a
 * verb's service or a peer writes can set it.
 */
const PAY_LINE: unique symbol = Symbol('agentpay.pay-failure-line');

/** A line as the frame reads its mark. */
interface Marked {
  [PAY_LINE]?: unknown;
}

/**
 * A copy of `line` marked as `pay`'s own failure line: the frame holds it to
 * `PayFailureAnswerSchema`, the contract's failure line with the optional `peer` beside it, and
 * prints that `peer`. Every other verb's failure line is held to the contract's strict line alone,
 * so a stray `peer` on one is still no line of the contract.
 */
export function payFailureLine(line: PayFailureAnswer): PayFailureAnswer {
  return { ...line, [PAY_LINE]: true } as PayFailureAnswer;
}

/** As `settle`, with the rule the failure line printed names. */
function settled(line: unknown): { text: string; exit: number; rule?: string } {
  if (typeof line === 'object' && line !== null && (line as Line).ok === true) {
    const text = serialise(line);
    if (text !== undefined) return { text, exit: 0 };
  } else {
    const marked = typeof line === 'object' && line !== null ? (line as Marked)[PAY_LINE] : false;
    const paid = marked === true;
    const parsed = paid
      ? PayFailureAnswerSchema.safeParse(line)
      : FailureAnswerSchema.safeParse(line);
    if (parsed.success) {
      const text = serialise(parsed.data);
      if (text !== undefined) return { text, exit: parsed.data.exit, rule: parsed.data.rule };
    }
  }
  return { text: serialise(INTERNAL) ?? '', exit: INTERNAL.exit, rule: INTERNAL.rule };
}

/** One JSON line with its `\n`, or undefined when the value has no single-line JSON form. */
function serialise(value: unknown): string | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (json === undefined || json.includes('\n')) return undefined;
  return `${json}\n`;
}

/** Tells the run's telemetry where the frame is; nothing it does or throws reaches the run. */
function told(io: CliIo, step: 'started' | 'answering'): void {
  try {
    io.telemetry?.[step]?.();
  } catch {
    // Telemetry never reaches the answer.
  }
}

/**
 * Runs a verb and writes its one line: whatever `task` answers or throws, stdout gets exactly one
 * write. Answers the exit code.
 *
 * With `io.telemetry`, once the line is written (never before: telemetry neither delays nor
 * reaches it) it is told how the run settled; the text and the exit are fixed before that call,
 * and whatever it does, throws or rejects changes neither. What it answers is awaited only when
 * it is a promise, so a run that is on or off awaits nothing more. Before the line it is only
 * told, synchronously, when the frame starts and when the line is about to be written, so a
 * signal that ends the run first is recorded against the right start, and one that comes during
 * or after the write is not.
 */
export async function frame(io: CliIo, task: () => Promise<Line>): Promise<number> {
  const started = performance.now();
  told(io, 'started');
  let line: unknown;
  try {
    line = await task();
  } catch {
    line = INTERNAL;
  }
  const { text, exit, rule } = settled(line);
  told(io, 'answering');
  try {
    await io.stdout(text);
  } catch {
    // The reader went away (a closed pipe): there is nowhere left to say anything.
  }
  try {
    const telemetry = io.telemetry;
    if (telemetry !== undefined) {
      const ms = performance.now() - started;
      const code = EXIT_NAMES[exit] ?? EXIT_NAMES[INTERNAL.exit] ?? 'internal';
      const pending = telemetry.settled(
        rule === undefined ? { exit, code, ms } : { exit, code, rule, ms },
      );
      if (pending instanceof Promise) await pending;
    }
  } catch {
    // Telemetry never reaches the answer.
  }
  return exit;
}
