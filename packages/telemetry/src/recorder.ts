/**
 * The recorder: one per process entry, made only when the mode is not `off`, so every event of a
 * process shares one invocation and one envelope.
 *
 * A call on the caller's turn only CAPTURES: a copy of the fields and one clock read. The work
 * runs in `drain()`, in capture order: each event is made into the wire's form (`wireEventOf`:
 * stamped with `id`, `at` and `invocation`, its refused optional fields pruned, checked strictly
 * against the table, serialised and sized), screened for this home's held keys by the injected
 * matcher, and only then pushed to the sink (`on`) or printed to stderr (`log`). Over a signer's
 * socket `log` also asks the signer's screen, and prints an event only once it found it clean too
 * (in `close()`), since stderr must never show an event a search it needs did not pass. An event
 * that fails any step is dropped alone. `closeSync()` and `close()` drain; with `eager` a capture
 * also drains on an unref'd `setImmediate`. Made without a matcher, a recorder that screens is
 * refused (`createRecorder` throws); once made, no method throws, whatever the sink, the matcher or
 * the clock does: telemetry never reaches a verb's answer, nor delays it with work the answer does
 * not need.
 *
 * `deferred` (a short-lived process, `on` only) does none of that work: each event is pushed as a
 * RAW capture (its type, its instant and its fields as captured, under a header of what only the
 * process knows), so the process draws nothing random, reads no install id and tests no value
 * against a pattern. Whoever flushes the sink's file completes it with `wireEventOf`, as the
 * recorder would have, then screens it, before anything is posted (`flushSpool`).
 */
import { randomUUID } from 'node:crypto';
import { detectAgent } from './agent.ts';
import type {
  CaptureHeader,
  CliVerbFields,
  KeyMatcher,
  McpMessageFields,
  OpEnd,
  OpFields,
  OpTrace,
  RawLine,
  Recorder,
  RecorderOptions,
  RpcTiming,
  Screen,
  SpoolLine,
} from './api.ts';
import { type CiName, detectCi } from './ci.ts';
import { capped, holdsKey } from './mask.ts';
import { SEND_TIMEOUT_MS } from './post.ts';
import {
  checkEnvelope,
  checkEvent,
  ENVELOPE_VERSION,
  type Envelope,
  type EventType,
  MAX_BATCH_EVENTS,
  MAX_EVENT_BYTES,
  MAX_RPC_CALLS,
  MAX_TYPED_EVENT_BYTES,
  pruneEvent,
  type TelemetryEvent,
  TIER_NAMES,
  type TierName,
  type WalletOp,
} from './schema.ts';
import { heldKeysOf, searchesOf } from './screen.ts';

/** What `log` mode prints before each payload. */
export const LOG_PREFIX = 'agentpay telemetry: ';

/** `log` mode's one line when the signer's screen threw or did not answer in time. */
export const LOG_SCREEN_FAILED: string =
  `${LOG_PREFIX}the signer could not be asked to screen the events for held keys, ` +
  'so none was printed\n';

/** `log` mode's one line when an event's tier needs the operator's env key and the matcher has none. */
export const LOG_ENV_KEY_MISSING: string =
  `${LOG_PREFIX}the operator's key is not among the keys searched for, ` +
  'so no event of its tier was printed\n';

/** Captured events waiting for a drain, at most: a capture past it is dropped. */
const MAX_PENDING = MAX_BATCH_EVENTS;

/** The largest time a UUIDv7 holds: 48 bits of milliseconds. */
const MAX_UUID_MS = 2 ** 48 - 1;
/** The sequence's room in `rand_a` (12 bits); a new millisecond starts it under half. */
const SEQ_MAX = 0xfff;
const SEQ_START_MAX = 0x7ff;

/** The variant nibble `10xx`, by the two random bits it carries. */
const VARIANT = '89ab';

/**
 * A maker of UUIDv7s (RFC 9562) for a time in milliseconds since the epoch, with its own sequence:
 * `rand_a` is a 12-bit sequence (RFC 9562 6.2, method 1), started at random under half its room
 * each new millisecond and counted up within one, so the ids one maker makes sort in the order
 * they were made, even within a millisecond or when the clock steps back (its last millisecond is
 * kept until it is passed). The random bits (11 for the sequence's start, 62 for `rand_b`) are read
 * from the random part of a `randomUUID()`, whose pool the invocation id already drew on. Each id
 * throws a RangeError for a time a UUIDv7 cannot hold.
 *
 * A process's own events share one maker (`uuidv7`); the flusher gives each spool file it
 * completes a maker of its own, as the process that wrote the file would have had.
 */
export function uuidv7Clock(): (ms: number) => string {
  let lastMs = -1;
  let seq = 0;
  return (ms: number): string => {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_UUID_MS) {
      throw new RangeError('uuidv7: the time is not 0 to 2^48 - 1 milliseconds');
    }
    // Hex digits 0-7 and 24-35 of a version 4 UUID are random: 19 of them are used here.
    const random = randomUUID();
    const start = Number.parseInt(random.slice(0, 3), 16) & SEQ_START_MAX;
    let at = Math.floor(ms);
    if (at > lastMs) {
      seq = start;
    } else {
      at = lastMs;
      seq += 1;
      if (seq > SEQ_MAX) {
        // The sequence is spent: borrow the next millisecond, as RFC 9562 allows.
        at = Math.min(lastMs + 1, MAX_UUID_MS);
        seq = start;
      }
    }
    lastMs = at;
    const time = at.toString(16).padStart(12, '0');
    const variant = VARIANT[Number.parseInt(random.charAt(3), 16) & 3];
    return `${time.slice(0, 8)}-${time.slice(8)}-7${seq.toString(16).padStart(3, '0')}-${variant}${random.slice(4, 7)}-${random.slice(24, 36)}`;
  };
}

const processIds = uuidv7Clock();

/** A UUIDv7 for `ms`, from this process's one sequence (`uuidv7Clock`). */
export function uuidv7(ms: number): string {
  return processIds(ms);
}

const DAY_MS = 86_400_000;
/** The furthest a `Date` reaches either side of the epoch, in milliseconds. */
const MAX_DATE_MS = 8.64e15;

function digits(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * `ms` milliseconds since the epoch, written exactly as `Date.prototype.toISOString` writes it
 * (`2026-11-24T12:00:00.000Z`; a year past 9999 or before 0 as `+YYYYYY` or `-YYYYYY`), by integer
 * arithmetic: a process's first `toISOString` call costs about a millisecond of time-zone set-up
 * that a UTC stamp does not need. A fraction is cut toward zero, as `new Date(ms)` cuts it. Throws
 * a RangeError for a time no `Date` holds, as `toISOString` does.
 */
export function isoTime(ms: number): string {
  const time = Math.trunc(ms) + 0;
  if (!Number.isFinite(time) || Math.abs(time) > MAX_DATE_MS) {
    throw new RangeError('isoTime: the time is outside what a Date holds');
  }
  const ofDay = ((time % DAY_MS) + DAY_MS) % DAY_MS;
  // Days since 0000-03-01, by eras of 400 years (146,097 days): the civil calendar from days.
  const days = (time - ofDay) / DAY_MS + 719_468;
  const era = Math.floor(days / 146_097);
  const ofEra = days - era * 146_097;
  const yearOfEra = Math.floor(
    (ofEra - Math.floor(ofEra / 1460) + Math.floor(ofEra / 36_524) - Math.floor(ofEra / 146_096)) /
      365,
  );
  const ofYear =
    ofEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shifted = Math.floor((5 * ofYear + 2) / 153);
  const day = ofYear - Math.floor((153 * shifted + 2) / 5) + 1;
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const yearText =
    year >= 0 && year <= 9999
      ? digits(year, 4)
      : `${year < 0 ? '-' : '+'}${digits(Math.abs(year), 6)}`;
  const hours = Math.floor(ofDay / 3_600_000);
  const minutes = Math.floor((ofDay % 3_600_000) / 60_000);
  const seconds = Math.floor((ofDay % 60_000) / 1000);
  return `${yearText}-${digits(month, 2)}-${digits(day, 2)}T${digits(hours, 2)}:${digits(minutes, 2)}:${digits(seconds, 2)}.${digits(ofDay % 1000, 3)}Z`;
}

/** The keys every event gets from the recorder, never from a caller. */
const STAMPED: ReadonlySet<string> = new Set(['id', 'type', 'at', 'invocation']);
/** The keys of a `wallet.op` the trace writes itself. */
const OP_OWN: ReadonlySet<string> = new Set([
  ...STAMPED,
  'op',
  'provider',
  'exit',
  'rule',
  'ms',
  'rpc',
]);
const PHASES = ['unlock', 'gate', 'sign'] as const;
type Phase = (typeof PHASES)[number];

/** `fields`' own entries that hold a value, minus the keys the recorder writes itself. */
function entriesOf(fields: unknown, own: ReadonlySet<string>): [string, unknown][] {
  if (fields === null || typeof fields !== 'object') return [];
  return Object.entries(fields).filter(([key, value]) => value !== undefined && !own.has(key));
}

/** A finite number rounded to whole milliseconds; anything else as it is, for the check to judge. */
function whole(ms: unknown): unknown {
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms) : ms;
}

/** One event as captured: its fields, its time, and the tier it was captured under. */
interface Captured {
  readonly type: EventType;
  readonly at: number;
  readonly tier: TierName | undefined;
  readonly entries: readonly [string, unknown][];
}

/** One event in the wire's form: checked, an `mcp.message` capped, and its one NDJSON line. */
export interface WireEvent {
  event: TelemetryEvent;
  line: string;
}

/** `value`'s own entries when it is an object, else undefined. */
function objectEntries(value: unknown): [string, unknown][] | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value)
    : undefined;
}

/**
 * One captured event made into the wire's form, the one way every surface makes it: stamped (its
 * `id` from `id`, its `at` written from its instant, the `invocation` given), its milliseconds
 * whole, every optional field the table refuses removed (`pruneEvent`), checked strictly
 * (`checkEvent`), an `mcp.message` capped, serialised, and held to its type's size. A captured key
 * the recorder writes itself (`id`, `type`, `at`, `invocation`) is never taken from the fields.
 * Undefined for an event the table refuses or that is too big. Throws for an instant no id or date
 * can hold: its caller drops that event.
 *
 * The recorder runs it in its own process (`log`, the long-lived surfaces); the flusher runs it on
 * each event of a raw capture a short-lived process spooled.
 */
export function wireEventOf(
  type: EventType,
  at: number,
  entries: Iterable<readonly [string, unknown]>,
  invocation: string,
  id: (ms: number) => string,
): WireEvent | undefined {
  const stamped: [string, unknown][] = [
    ['id', id(at)],
    ['type', type],
    ['at', isoTime(at)],
    ['invocation', invocation],
  ];
  for (const [key, value] of entries) {
    if (STAMPED.has(key) || value === undefined) continue;
    if (key !== 'ms') stamped.push([key, value]);
    else if (type !== 'wallet.op') stamped.push([key, whole(value)]);
    else {
      const phases = objectEntries(value);
      if (phases === undefined) stamped.push([key, value]);
      else stamped.push([key, Object.fromEntries(phases.map(([name, ms]) => [name, whole(ms)]))]);
    }
  }
  // Own properties whatever their names, as a parse would make them (never a prototype).
  const event = pruneEvent(Object.fromEntries(stamped));
  if (!checkEvent(event).ok) return undefined;
  const checked = event as unknown as TelemetryEvent;
  const kept: TelemetryEvent = checked.type === 'mcp.message' ? capped(checked) : checked;
  const line = JSON.stringify(kept);
  const limit = kept.type === 'mcp.message' ? MAX_EVENT_BYTES : MAX_TYPED_EVENT_BYTES;
  if (Buffer.byteLength(line, 'utf8') > limit) return undefined;
  return { event: kept, line };
}

/** The envelope as it stands under one tier, checked once. */
interface EnvelopeState {
  readonly tier: TierName | undefined;
  /** Undefined when the envelope fails its check: then nothing is recorded under it. */
  readonly envelope: Envelope | undefined;
  readonly json: string;
}

/** Hands one captured event on: its type, its time and its entries. Throws to drop it. */
type Capture = (type: EventType, at: number | undefined, entries: [string, unknown][]) => void;

/** Milliseconds since the epoch from `now`, or undefined when it throws or answers no time. */
function clockOf(now: () => number): () => number | undefined {
  return () => {
    try {
      const at = now();
      return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * One wallet operation's trace, the same for every recorder: fields set, phases summed, the first
 * `MAX_RPC_CALLS` RPC rows, and on its one `end` a `wallet.op` handed to `capture` (its `ms.total`
 * the time since the trace began). No method throws.
 */
function opTrace(name: WalletOp, clock: () => number | undefined, capture: Capture): OpTrace {
  const start = clock();
  const fields = new Map<string, unknown>();
  const phases = new Map<Phase, number>();
  const rpc: RpcTiming[] = [];
  let ended = false;
  return {
    set(update: Partial<OpFields>): void {
      try {
        if (ended) return;
        for (const [key, value] of Object.entries(update ?? {})) {
          if (OP_OWN.has(key)) continue;
          if (value === undefined) fields.delete(key);
          else fields.set(key, value);
        }
      } catch {
        // Ignored.
      }
    },
    phase(phase: Phase, ms: number): void {
      try {
        if (ended || !PHASES.includes(phase)) return;
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
        phases.set(phase, (phases.get(phase) ?? 0) + ms);
      } catch {
        // Ignored.
      }
    },
    rpc(call: RpcTiming): void {
      try {
        if (ended || rpc.length >= MAX_RPC_CALLS || call === null || typeof call !== 'object') {
          return;
        }
        rpc.push({ ...call, ms: whole(call.ms) as number });
      } catch {
        // Ignored.
      }
    },
    end(result: OpEnd): void {
      if (ended) return;
      ended = true;
      try {
        const stop = clock();
        if (start === undefined || stop === undefined) return;
        const ms: Record<string, number> = { total: Math.max(0, stop - start) };
        for (const phase of PHASES) {
          const value = phases.get(phase);
          if (value !== undefined) ms[phase] = value;
        }
        const rule = result?.rule;
        capture('wallet.op', stop, [
          ['op', name],
          ...fields,
          ['provider', 'none'],
          ['exit', result?.exit],
          ...(rule === undefined ? [] : [['rule', rule] as [string, unknown]]),
          ['ms', ms],
          ...(rpc.length === 0 ? [] : [['rpc', rpc] as [string, unknown]]),
        ]);
      } catch {
        // Dropped.
      }
    },
  };
}

/** The harness `options` names, else the one `detectAgent` finds; undefined when it throws. */
function agentOf(options: RecorderOptions): RecorderOptions['agent'] {
  try {
    return options.agent ?? detectAgent(options.env);
  } catch {
    return undefined;
  }
}

/**
 * The envelope's `runtime`: this Node.js, and the CI service the environment says the run is an
 * automated run of (`detectCi`), which each recorder decides once, as it is made, so every batch of
 * a process says the same whatever its environment does after. No `ci` when none was named.
 */
function runtimeOf(ci: CiName | undefined): Envelope['runtime'] {
  const runtime = { node: process.version, platform: process.platform, arch: process.arch };
  return ci === undefined ? runtime : { ...runtime, ci };
}

/** The CI service `options.env` names; undefined when it names none or cannot be read. */
function ciOf(options: RecorderOptions): CiName | undefined {
  try {
    return detectCi(options.env);
  } catch {
    return undefined;
  }
}

/**
 * A recorder over `options.sink` (`on`) or `options.stderr` (`log`). A `deferred` one (`on`, not
 * `eager`) is a capture recorder: it pushes raw captures and does nothing else, and its file is
 * screened by whoever flushes it. Any other screens each event before it leaves, so it is refused
 * (a TypeError) without `options.matcher`: a process that holds no key of this home passes
 * `NO_HELD_KEYS` explicitly. Once made, nothing it does throws.
 */
export function createRecorder(options: RecorderOptions): Recorder {
  const deferred = options.deferred === true && options.mode === 'on' && options.eager !== true;
  if (deferred) return captureRecorder(options);
  heldKeysOf(options, `a recorder in ${String(options?.mode)} mode`);
  return fullRecorder(options);
}

/**
 * The deferred recorder: each event serialised as it is captured (its type, its instant, its
 * fields: the copy) under the header of the tier it was captured under, and handed to the sink as
 * a `RawLine` (the spool's sink only buffers it: its one write is at `closeSync`). No id, no
 * install id, no check, no screen, nothing random: the flusher completes the file (`wireEventOf`)
 * before anything is posted. Never throws.
 */
function captureRecorder(options: RecorderOptions): Recorder {
  const clock = clockOf(options.now ?? Date.now);
  const pinned = options.tier !== undefined;
  let tier: TierName | undefined = options.tier;
  const headers = new Map<TierName | undefined, string>();
  const ci = ciOf(options);
  let captured = 0;
  let closed = false;

  /** The header under `under`, serialised once: a later change to `options.mcp` reaches none. */
  const headerUnder = (under: TierName | undefined): string => {
    let header = headers.get(under);
    if (header !== undefined) return header;
    const agent = agentOf(options);
    const raw: CaptureHeader = {
      capture: 1,
      surface: options.surface,
      ...(under === undefined ? {} : { tier: under }),
      app: { version: options.version },
      runtime: runtimeOf(ci),
      ...(agent === undefined ? {} : { agent }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    };
    header = JSON.stringify(raw);
    headers.set(under, header);
    return header;
  };

  const captureFields = (type: EventType, at: number | undefined, fields: unknown): void => {
    try {
      if (closed || at === undefined || captured >= MAX_PENDING) return;
      const line = JSON.stringify({ type, at, fields });
      // The flusher holds the completed line to its type's size; a capture past it is past it
      // too (completing only adds), so it is not written. A short line is never measured.
      const limit = type === 'mcp.message' ? MAX_EVENT_BYTES : MAX_TYPED_EVENT_BYTES;
      if (line.length * 3 > limit && Buffer.byteLength(line, 'utf8') > limit) return;
      const raw: RawLine = { raw: true, header: headerUnder(tier), line };
      captured += 1;
      options.sink.push(raw);
    } catch {
      // Dropped: a value no JSON holds, a clock that answers nothing.
    }
  };

  const capture: Capture = (type, at, entries) => {
    captureFields(type, at, Object.fromEntries(entries));
  };

  const closeSync = (): void => {
    if (closed) return;
    closed = true;
    try {
      options.sink.closeSync();
    } catch {
      // A sink that cannot close loses its lines, never the caller's answer.
    }
  };

  return {
    mode: 'on',
    invocation: undefined,
    op: (name) => opTrace(name, clock, capture),
    verb: (fields) => captureFields('cli.verb', clock(), fields),
    message: (fields) => captureFields('mcp.message', clock(), fields),
    tier(name: TierName): void {
      try {
        if (!pinned && (TIER_NAMES as readonly unknown[]).includes(name)) tier = name;
      } catch {
        // Ignored.
      }
    },
    closeSync,
    close(): Promise<void> {
      closeSync();
      return Promise.resolve();
    },
  };
}

/** One `log` payload waiting for the screen: the text to print and the texts to ask about. */
interface Unscreened {
  readonly print: string;
  readonly texts: readonly string[];
}

/** Whether `screen` finds a held key in `text` within `ms`; throws when it cannot say. */
async function hitIn(screen: Screen, text: string, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([
      Promise.resolve().then(() => screen(text)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
      }),
    ]);
    if (!Array.isArray(found)) throw new Error('the screen gave no answer in time');
    return found.length > 0;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The full recorder (`log`, the long-lived surfaces): each event made into the wire's form
 * (`wireEventOf`) in this process, screened by the matcher, and pushed or printed. In `log` mode
 * nothing is printed that was not screened by every source the process has: the matcher at the
 * drain, and the screen too when there is one (see `RecorderOptions.screen`). Never throws.
 */
function fullRecorder(options: RecorderOptions): Recorder {
  const mode = options.mode;
  const invocation = randomUUID();
  const clock = clockOf(options.now ?? Date.now);
  const stderr = options.stderr ?? ((text: string): unknown => process.stderr.write(text));
  const pinned = options.tier !== undefined;
  let agentKnown = false;
  let agent: RecorderOptions['agent'];
  const ci = ciOf(options);
  let tier: TierName | undefined = options.tier;
  const pending: Captured[] = [];
  const envelopes = new Map<TierName | undefined, EnvelopeState>();
  let scheduled = false;
  let closed = false;
  let sinkClosed = false;
  let closing: Promise<void> | undefined;
  /** `log` mode's second search, the signer's: asked after the matcher found an event clean. */
  const logScreen = mode === 'log' ? options.screen : undefined;
  /** `log` payloads drained and not yet screened. */
  const unscreened: Unscreened[] = [];
  /** The screens asked so far, one group after another; it never rejects. */
  let screening: Promise<void> = Promise.resolve();
  let said = false;

  /** Writes to stderr; a stderr that throws loses that line alone. */
  const write = (text: string): void => {
    try {
      stderr(text);
    } catch {
      // Nowhere to print: telemetry never throws into its caller.
    }
  };
  /** Says why nothing was printed, once for the recorder. */
  const sayOnce = (text: string): void => {
    if (said) return;
    said = true;
    write(text);
  };

  const envelopeUnder = (under: TierName | undefined): EnvelopeState => {
    const known = envelopes.get(under);
    if (known !== undefined) return known;
    if (!agentKnown) {
      agentKnown = true;
      agent = agentOf(options);
    }
    const raw: Envelope = {
      v: ENVELOPE_VERSION,
      install: options.install,
      surface: options.surface,
      ...(under === undefined ? {} : { tier: under }),
      app: { version: options.version },
      runtime: runtimeOf(ci),
      ...(agent === undefined ? {} : { agent }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    };
    let state: EnvelopeState = { tier: under, envelope: undefined, json: '' };
    if (checkEnvelope(raw).ok) {
      // A copy, as the schema's parse made one: a caller's later change to `options.mcp` reaches
      // neither the envelope nor the text the matcher screened.
      const json = JSON.stringify(raw);
      state = { tier: under, envelope: JSON.parse(json) as Envelope, json };
    }
    envelopes.set(under, state);
    return state;
  };

  /**
   * Whether the matcher, called now for this event, finds no held key in these texts; throws (the
   * event is dropped) when it cannot say.
   */
  const screened = (texts: readonly string[], needsEnvKey = false): boolean => {
    const load = options.matcher;
    if (typeof load !== 'function') throw new Error('no held keys to screen by');
    const matcher: KeyMatcher = load();
    if (needsEnvKey && !((matcher.envKeys ?? 0) > 0)) {
      sayOnce(LOG_ENV_KEY_MISSING);
      return false;
    }
    return texts.every((text) => !holdsKey(text, matcher));
  };

  /** Builds, checks, screens and hands on one captured event; throws to drop it. */
  const emit = (captured: Captured): void => {
    const { envelope, json: envelopeJson } = envelopeUnder(captured.tier);
    if (envelope === undefined) return;
    const made = wireEventOf(captured.type, captured.at, captured.entries, invocation, uuidv7);
    if (made === undefined) return;
    const { event: kept, line } = made;
    if (mode === 'log') {
      const needs = searchesOf(envelopeJson);
      if (!screened([line, envelopeJson], needs.includes('env-key'))) return;
      const print = `${LOG_PREFIX}${JSON.stringify({ ...envelope, events: [kept] })}\n`;
      if (logScreen !== undefined) unscreened.push({ print, texts: [line, envelopeJson] });
      // A tier whose events the signer must also search, and no signer to ask: nothing printed.
      else if (needs.includes('signer')) sayOnce(LOG_SCREEN_FAILED);
      else stderr(print);
      return;
    }
    if (!screened([line, envelopeJson])) return;
    const spoolLine: SpoolLine = { envelope, envelopeLine: envelopeJson, event: kept, line };
    options.sink.push(spoolLine);
  };

  /**
   * Asks the screen about every text of `group`, all within one `SEND_TIMEOUT_MS`, and only then
   * prints each payload whose every text was found clean. A screen that throws, or does not answer
   * in time, prints nothing of the group, and says so once. Never rejects.
   */
  const screenGroup = async (screen: Screen, group: readonly Unscreened[]): Promise<void> => {
    const verdicts = new Map<string, boolean>();
    try {
      const started = performance.now();
      for (const held of group) {
        for (const text of held.texts) {
          if (verdicts.has(text)) continue;
          const left = SEND_TIMEOUT_MS - (performance.now() - started);
          if (left <= 0) throw new Error('the screen gave no answer in time');
          verdicts.set(text, await hitIn(screen, text, left));
        }
      }
    } catch {
      sayOnce(LOG_SCREEN_FAILED);
      return;
    }
    for (const held of group) {
      if (held.texts.every((text) => verdicts.get(text) === false)) write(held.print);
    }
  };

  /** Hands what was drained unscreened to the screen, after the groups before it. */
  const screenHeld = (): Promise<void> => {
    if (logScreen !== undefined && unscreened.length > 0) {
      const group = unscreened.splice(0);
      screening = screening.then(() => screenGroup(logScreen, group));
    }
    return screening;
  };

  /** Hands on everything captured, in order; each event that fails is dropped alone. */
  const drain = (): void => {
    for (let captured = pending.shift(); captured !== undefined; captured = pending.shift()) {
      try {
        emit(captured);
      } catch {
        // Dropped: telemetry never throws into its caller.
      }
    }
  };

  const capture: Capture = (type, at, entries) => {
    if (closed || at === undefined || pending.length >= MAX_PENDING) return;
    pending.push({ type, at, tier, entries });
    if (options.eager !== true || scheduled) return;
    scheduled = true;
    try {
      setImmediate(() => {
        scheduled = false;
        drain();
        void screenHeld();
      }).unref();
    } catch {
      scheduled = false;
    }
  };

  const captureNow = (type: EventType, fields: unknown): void => {
    try {
      capture(type, clock(), entriesOf(fields, STAMPED));
    } catch {
      // Dropped.
    }
  };

  return {
    mode,
    invocation,
    op(name: WalletOp): OpTrace {
      return opTrace(name, clock, capture);
    },
    verb(fields: CliVerbFields): void {
      captureNow('cli.verb', fields);
    },
    message(fields: McpMessageFields): void {
      captureNow('mcp.message', fields);
    },
    tier(name: TierName): void {
      try {
        if (!pinned && (TIER_NAMES as readonly unknown[]).includes(name)) tier = name;
      } catch {
        // Ignored.
      }
    },
    closeSync(): void {
      closed = true;
      drain();
      if (unscreened.length > 0) {
        // The screen cannot be waited for here: what it was not asked about is not printed.
        unscreened.length = 0;
        sayOnce(LOG_SCREEN_FAILED);
      }
      if (sinkClosed) return;
      sinkClosed = true;
      try {
        options.sink.closeSync();
      } catch {
        // A sink that cannot close loses its lines, never the caller's answer.
      }
    },
    close(): Promise<void> {
      closed = true;
      closing ??= (async () => {
        drain();
        await screenHeld();
        if (sinkClosed) return;
        sinkClosed = true;
        try {
          await options.sink.close();
        } catch {
          // As closeSync.
        }
      })();
      return closing;
    },
  };
}
