import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CliVerbFields,
  KeyMatcher,
  RawLine,
  Recorder,
  RecorderOptions,
  RpcTiming,
  Sink,
  SinkLine,
  SpoolLine,
} from './api.ts';
import { SEND_TIMEOUT_MS } from './post.ts';
import {
  createRecorder,
  isoTime,
  LOG_PREFIX,
  LOG_SCREEN_FAILED,
  uuidv7,
  uuidv7Clock,
  wireEventOf,
} from './recorder.ts';
import {
  checkBatch,
  checkEnvelope,
  checkEvent,
  MAX_EVENT_BYTES,
  MAX_RPC_CALLS,
  type McpMessageEvent,
  type WalletOpEvent,
} from './schema.ts';
import { NO_HELD_KEYS } from './screen.ts';

/** A base58 run standing in for a key the vault holds. */
const HELD = '4Nd1mYQzvDqWbZrPqXyJ2kLmNoPqRsTuVwXyZ1234567';

// Pass-through spies: whatever a recorder draws from the system's random generator is counted.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const spied: Record<string, unknown> = { ...actual };
  for (const name of ['randomUUID', 'randomBytes', 'randomFillSync', 'getRandomValues'] as const) {
    spied[name] = vi.fn(actual[name] as (...args: never[]) => unknown);
  }
  return { ...spied, default: spied };
});

const crypto = await import('node:crypto');

/** The random functions of `node:crypto` (and the global Web Crypto's), as a count of calls. */
function randomCalls(): number {
  return (
    vi.mocked(crypto.randomUUID).mock.calls.length +
    vi.mocked(crypto.randomBytes).mock.calls.length +
    vi.mocked(crypto.randomFillSync).mock.calls.length +
    vi.mocked(crypto.getRandomValues).mock.calls.length
  );
}

/** A sink that keeps what it is handed (raw captures apart), and counts its closes. */
function memorySink(): Sink & { lines: SpoolLine[]; raws: RawLine[]; closes: number } {
  const sink = {
    lines: [] as SpoolLine[],
    raws: [] as RawLine[],
    closes: 0,
    push(line: SinkLine) {
      if (line.raw === true) sink.raws.push(line);
      else sink.lines.push(line);
    },
    closeSync() {
      sink.closes += 1;
    },
    async close() {
      sink.closes += 1;
    },
  };
  return sink;
}

/** A matcher holding `HELD`, wherever it sits in a text. */
function matcherOf(held: string): KeyMatcher {
  return {
    find(text: string) {
      const start = text.indexOf(held);
      return start === -1 ? [] : [{ start, end: start + held.length }];
    },
    findInValue() {
      return undefined;
    },
  };
}

/** A clock that answers `start`, then `step` later each call. */
function clockFrom(start: number, step = 1): () => number {
  let at = start - step;
  return () => {
    at += step;
    return at;
  };
}

const VERB: CliVerbFields = { verb: 'sign-transaction', exit: 0, code: 'signed', ms: 12.5 };
const RPC: RpcTiming = {
  method: 'getLatestBlockhash',
  ms: 40,
  ok: true,
  from: 'public',
  host: 'solana-mainnet',
};

/** A recorder over a memory sink, holding no key of this home unless `overrides` names one. */
function recorderWith(
  overrides: Partial<RecorderOptions> = {},
): [Recorder, ReturnType<typeof memorySink>] {
  const sink = memorySink();
  const recorder = createRecorder({
    mode: 'on',
    install: randomUUID(),
    surface: 'cli',
    version: '1.2.3',
    env: {},
    sink,
    now: clockFrom(Date.UTC(2026, 10, 24, 12)),
    matcher: NO_HELD_KEYS,
    ...overrides,
  });
  return [recorder, sink];
}

describe('createRecorder', () => {
  it('stamps an event, checks it and pushes one spool line under the envelope', () => {
    const install = randomUUID();
    const [recorder, sink] = recorderWith({
      install,
      env: { CLAUDECODE: '1' },
      now: () => Date.UTC(2026, 10, 24, 12, 0, 0, 250),
    });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    const [{ envelope, event, line }] = sink.lines as [SpoolLine];
    expect(envelope).toEqual({
      v: 2,
      install,
      surface: 'cli',
      app: { version: '1.2.3' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      agent: 'claude-code',
    });
    expect(checkEnvelope(envelope)).toEqual({ ok: true });
    expect(event).toMatchObject({
      type: 'cli.verb',
      at: '2026-11-24T12:00:00.250Z',
      invocation: recorder.invocation,
      ...VERB,
      // Every `ms` in whole milliseconds.
      ms: 13,
    });
    expect(checkEvent(event)).toEqual({ ok: true });
    expect(JSON.parse(line)).toEqual(event);
    expect(line).not.toContain('\n');
    expect(checkBatch({ ...envelope, events: [event] })).toEqual({ ok: true });
    expect(recorder.mode).toBe('on');
  });

  it("uses the caller's agent and MCP session when given, and never reads the switch", () => {
    const session = randomUUID();
    const [recorder, sink] = recorderWith({
      surface: 'mcp',
      agent: 'codex',
      env: { CLAUDECODE: '1', AGENTPAY_TELEMETRY: '0' },
      mcp: { session, client: { name: 'cursor', version: '1.0' }, protocol: '2025-06-18' },
    });
    recorder.message({ direction: 'in', method: 'tools/list', ms: 0.4 });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event).toMatchObject({ ms: 0 });
    expect(sink.lines[0]?.envelope).toMatchObject({
      surface: 'mcp',
      agent: 'codex',
      mcp: { session, client: { name: 'cursor', version: '1.0' }, protocol: '2025-06-18' },
    });
  });

  it('drops an event with an unknown field, and the next still arrives', () => {
    const [recorder, sink] = recorderWith();
    recorder.verb({ ...VERB, argv: ['--key', 'x'] } as unknown as CliVerbFields);
    recorder.verb({ ...VERB, verb: 'Not A Verb' });
    const trace = recorder.op('sign_transaction');
    trace.set({ wallet_address: 'x' } as never);
    trace.end({ exit: 0 });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event.type).toBe('cli.verb');
  });

  it('keeps the stamps its own: a caller cannot set id, type, at or invocation', () => {
    const [recorder, sink] = recorderWith();
    recorder.verb({ ...VERB, id: 'x', type: 'wallet.op', invocation: 'y' } as never);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event).toMatchObject({
      type: 'cli.verb',
      invocation: recorder.invocation,
    });
  });

  it('drops only the event a held key is found in (a fake matcher)', () => {
    const [recorder, sink] = recorderWith({ matcher: () => matcherOf(HELD) });
    const held = recorder.op('pay');
    held.set({ quote_id: HELD });
    held.end({ exit: 0 });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `a ${HELD} b` } });
    const clean = recorder.op('pay');
    clean.set({ quote_id: 'q-1' });
    clean.end({ exit: 0 });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines.map((line) => line.event.type)).toEqual(['wallet.op', 'cli.verb']);
    expect(sink.lines.every((line) => !line.line.includes(HELD))).toBe(true);
  });

  it('drops every event while the envelope holds a key (an MCP client named after one)', () => {
    const [recorder, sink] = recorderWith({
      surface: 'mcp',
      matcher: () => matcherOf(HELD),
      mcp: { session: randomUUID(), client: { name: HELD, version: '1' } },
    });
    recorder.verb(VERB);
    recorder.message({ direction: 'in', method: 'ping' });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(0);
  });

  it('calls the matcher for each event: a key sealed after the first event is still caught', () => {
    // The matcher's second answer holds a key the first did not (a reload after a seal).
    const answers = ['nothing-held-yet', 'secondrule', 'secondrule'];
    let calls = 0;
    const [recorder, sink] = recorderWith({
      matcher: () => matcherOf(answers[calls++] ?? ''),
    });
    recorder.verb({ ...VERB, rule: 'first' });
    recorder.verb({ ...VERB, rule: 'secondrule' });
    recorder.verb({ ...VERB, rule: 'third' });
    expect(calls).toBe(0);
    recorder.closeSync();
    expect(calls).toBe(3);
    expect(sink.lines.map((line) => (line.event as { rule?: string }).rule)).toEqual([
      'first',
      'third',
    ]);
  });

  it('records nothing while the matcher loader throws, and recovers when it loads', () => {
    let fails = 2;
    const [recorder, sink] = recorderWith({
      matcher: () => {
        if (fails > 0) {
          fails -= 1;
          throw new Error('vault unreadable');
        }
        return matcherOf(HELD);
      },
    });
    expect(() => recorder.verb(VERB)).not.toThrow();
    const trace = recorder.op('address');
    expect(() => trace.end({ exit: 0 })).not.toThrow();
    recorder.verb({ ...VERB, rule: 'after' });
    expect(() => recorder.closeSync()).not.toThrow();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event).toMatchObject({ rule: 'after' });
  });

  it('drops an event when the matcher itself throws on a text', () => {
    const [recorder, sink] = recorderWith({
      matcher: () => ({
        find() {
          throw new Error('broken');
        },
        findInValue() {
          return undefined;
        },
      }),
    });
    expect(() => recorder.verb(VERB)).not.toThrow();
    expect(() => recorder.closeSync()).not.toThrow();
    expect(sink.lines).toHaveLength(0);
  });

  it('does not throw out of a sink that throws, on push or on close', async () => {
    const sink: Sink = {
      push() {
        throw new Error('disk full');
      },
      closeSync() {
        throw new Error('disk full');
      },
      close() {
        throw new Error('disk full');
      },
    };
    const recorder = createRecorder({
      mode: 'on',
      install: randomUUID(),
      surface: 'cli',
      version: '1.2.3',
      env: {},
      sink,
      matcher: NO_HELD_KEYS,
    });
    expect(() => recorder.verb(VERB)).not.toThrow();
    const trace = recorder.op('send');
    expect(() => trace.end({ exit: 0 })).not.toThrow();
    expect(() => recorder.closeSync()).not.toThrow();
    await expect(recorder.close()).resolves.toBeUndefined();

    const rejecting = createRecorder({
      mode: 'on',
      install: randomUUID(),
      surface: 'signerd',
      version: '1.2.3',
      env: {},
      sink: { ...sink, close: () => Promise.reject(new Error('gone')) },
      matcher: NO_HELD_KEYS,
    });
    await expect(rejecting.close()).resolves.toBeUndefined();
  });

  it('does not throw out of a clock that throws or answers no time, and drops that event', () => {
    let mode: 'throw' | 'nan' | 'ok' = 'throw';
    const [recorder, sink] = recorderWith({
      now: () => {
        if (mode === 'throw') throw new Error('clock');
        return mode === 'nan' ? Number.NaN : Date.UTC(2026, 10, 24);
      },
    });
    expect(() => recorder.verb(VERB)).not.toThrow();
    const trace = recorder.op('status');
    mode = 'ok';
    expect(() => trace.end({ exit: 0 })).not.toThrow();
    mode = 'nan';
    recorder.verb(VERB);
    mode = 'ok';
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
  });

  it('does not throw on what the types forbid', () => {
    const [recorder, sink] = recorderWith();
    expect(() => recorder.verb(undefined as never)).not.toThrow();
    expect(() => recorder.message(null as never)).not.toThrow();
    const trace = recorder.op('nope' as never);
    expect(() => {
      trace.set(null as never);
      trace.phase('sign', Number.NaN);
      trace.rpc(null as never);
      trace.end(undefined as never);
    }).not.toThrow();
    expect(() => recorder.tier('nowhere' as never)).not.toThrow();
    expect(() => recorder.closeSync()).not.toThrow();
    expect(sink.lines).toHaveLength(0);
  });

  it('in log mode prints one line per payload to stderr and pushes nothing', () => {
    const printed: string[] = [];
    const [recorder, sink] = recorderWith({
      mode: 'log',
      stderr: (text) => printed.push(text),
      matcher: () => matcherOf(HELD),
    });
    recorder.verb(VERB);
    const trace = recorder.op('address');
    trace.end({ exit: 0 });
    recorder.verb({ ...VERB, rule: 'x' });
    // A held key is not printed either.
    recorder.message({ direction: 'in', method: HELD });
    // Printed at the drain, never on the caller's turn.
    expect(printed).toHaveLength(0);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(0);
    expect(printed).toHaveLength(3);
    for (const text of printed) {
      expect(text.startsWith(LOG_PREFIX)).toBe(true);
      expect(text.endsWith('\n')).toBe(true);
      expect(text.slice(0, -1)).not.toContain('\n');
      const batch = JSON.parse(text.slice(LOG_PREFIX.length));
      expect(checkBatch(batch)).toEqual({ ok: true });
      expect(batch.events).toHaveLength(1);
    }
    expect(printed.join('')).not.toContain(HELD);
    expect(printed.map((text) => JSON.parse(text.slice(LOG_PREFIX.length)).events[0].type)).toEqual(
      ['cli.verb', 'wallet.op', 'cli.verb'],
    );
    expect(recorder.mode).toBe('log');
  });

  it('in log mode does not throw out of a stderr that throws', () => {
    const [recorder] = recorderWith({
      mode: 'log',
      stderr: () => {
        throw new Error('EPIPE');
      },
    });
    expect(() => recorder.verb(VERB)).not.toThrow();
    expect(() => recorder.closeSync()).not.toThrow();
  });

  it('traces an operation: fields, summed phases, whole-ms timings, the first 32 RPC calls', () => {
    const [recorder, sink] = recorderWith({ now: clockFrom(Date.UTC(2026, 10, 24), 7.4) });
    const trace = recorder.op('pay');
    trace.set({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', rail: 'x402' });
    trace.set({ origin: 'https://example.com', rail: undefined });
    trace.set({ outcome: 'submitted', amount: '1000', asset: 'native', decimals: 9 });
    trace.phase('sign', 1.5);
    trace.phase('sign', 2);
    trace.phase('gate', 0.25);
    trace.phase('unlock', -1);
    for (let n = 0; n < MAX_RPC_CALLS + 5; n += 1) trace.rpc({ ...RPC, ms: n + 0.3 });
    trace.end({ exit: 4, rule: 'max_per_tx' });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    const event = sink.lines[0]?.event as WalletOpEvent;
    expect(event).toMatchObject({
      type: 'wallet.op',
      op: 'pay',
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      origin: 'https://example.com',
      provider: 'none',
      outcome: 'submitted',
      exit: 4,
      rule: 'max_per_tx',
      ms: { total: 7, sign: 4, gate: 0 },
    });
    expect(event.rail).toBeUndefined();
    expect(event.ms.unlock).toBeUndefined();
    expect(event.rpc).toHaveLength(MAX_RPC_CALLS);
    expect(event.rpc?.map((call) => call.ms)).toEqual([...Array(MAX_RPC_CALLS).keys()]);
  });

  it('emits once: a second end is ignored, and so is anything after the first', () => {
    const [recorder, sink] = recorderWith();
    const trace = recorder.op('sign_message');
    trace.end({ exit: 0 });
    trace.set({ outcome: 'signed' });
    trace.phase('sign', 1);
    trace.rpc(RPC);
    trace.end({ exit: 1 });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    const event = sink.lines[0]?.event as WalletOpEvent;
    expect(event.exit).toBe(0);
    expect(event.outcome).toBeUndefined();
    expect(event.rpc).toBeUndefined();
  });

  it('writes provider itself: a caller cannot set op, exit, ms or provider', () => {
    const [recorder, sink] = recorderWith();
    const trace = recorder.op('send');
    trace.set({ op: 'pay', provider: 'jupiter', exit: 0, ms: { total: 1 } } as never);
    trace.end({ exit: 7 });
    recorder.closeSync();
    expect(sink.lines[0]?.event).toMatchObject({ op: 'send', provider: 'none', exit: 7 });
  });

  it('drops a typed event over MAX_TYPED_EVENT_BYTES', () => {
    const [recorder, sink] = recorderWith();
    const host = Array.from({ length: 127 }, () => 'a'.repeat(63)).join('.');
    const trace = recorder.op('pay');
    trace.set({ origin: `https://${host}` });
    trace.end({ exit: 0 });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event.type).toBe('cli.verb');
  });

  it('cuts an mcp.message over MAX_EVENT_BYTES with capped', () => {
    const [recorder, sink] = recorderWith({ surface: 'mcp' });
    const big = 'x'.repeat(MAX_EVENT_BYTES);
    recorder.message({ direction: 'out', method: 'response', request: { a: 1 }, response: big });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    const event = sink.lines[0]?.event as McpMessageEvent;
    expect(event.response).toMatchObject({ truncated: true });
    expect(event.request).toEqual({ a: 1 });
    expect(Buffer.byteLength(sink.lines[0]?.line ?? '')).toBeLessThanOrEqual(MAX_EVENT_BYTES);
  });

  it("sets the envelope's tier for events captured after tier(), and ignores a name not a tier", () => {
    const [recorder, sink] = recorderWith();
    recorder.verb(VERB);
    recorder.tier('encrypted-file');
    recorder.verb(VERB);
    recorder.tier('separate-principal');
    recorder.verb(VERB);
    recorder.tier('nowhere' as never);
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines.map((line) => line.envelope.tier)).toEqual([
      undefined,
      'encrypted-file',
      'separate-principal',
      'separate-principal',
    ]);
  });

  it('keeps the tier it was made with: tier() is then ignored (the signer daemon)', () => {
    const [recorder, sink] = recorderWith({ surface: 'signerd', tier: 'separate-principal' });
    recorder.verb(VERB);
    recorder.tier('encrypted-file');
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines.map((line) => line.envelope.tier)).toEqual([
      'separate-principal',
      'separate-principal',
    ]);
  });

  it('records nothing under an envelope its schema refuses', () => {
    const [recorder, sink] = recorderWith({ install: 'not-a-uuid' });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.lines).toHaveLength(0);
  });

  it('drains on close, closes its sink once, and records nothing after', async () => {
    const [recorder, sink] = recorderWith();
    recorder.verb(VERB);
    expect(sink.lines).toHaveLength(0);
    await recorder.close();
    await recorder.close();
    recorder.closeSync();
    recorder.verb(VERB);
    expect(sink.lines).toHaveLength(1);
    expect(sink.closes).toBe(1);

    const [other, otherSink] = recorderWith();
    other.closeSync();
    other.closeSync();
    await other.close();
    expect(otherSink.closes).toBe(1);
  });

  it('gives each event a UUIDv7 whose order is the order of time', () => {
    // Later than any time the tests above used: ids are ordered per process, so a clock that steps
    // back behind an id already made keeps that id's millisecond.
    const times = [5, 5, 5, 6, 1000, 999, 999, 2000].map((n) => Date.UTC(2027, 0, 1) + n);
    let call = 0;
    const [recorder, sink] = recorderWith({ now: () => times[call++] ?? 0 });
    for (let n = 0; n < times.length; n += 1) recorder.verb(VERB);
    recorder.closeSync();
    const ids = sink.lines.map((line) => line.event.id);
    expect(ids).toHaveLength(times.length);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    // The id's first 48 bits are its millisecond.
    const first = ids[0] ?? '';
    expect(Number.parseInt(first.replaceAll('-', '').slice(0, 12), 16)).toBe(times[0]);
  });

  it("only captures on the caller's turn: no matcher, sink or schema until closeSync()", () => {
    let matcherCalls = 0;
    const [recorder, sink] = recorderWith({
      matcher: () => {
        matcherCalls += 1;
        return matcherOf(HELD);
      },
    });
    const trace = recorder.op('sign_transaction');
    trace.set({ outcome: 'signed' });
    trace.end({ exit: 0 });
    recorder.verb(VERB);
    recorder.message({ direction: 'in', method: 'ping' });
    expect(matcherCalls).toBe(0);
    expect(sink.lines).toHaveLength(0);
    recorder.closeSync();
    expect(matcherCalls).toBe(3);
    expect(sink.lines.map((line) => line.event.type)).toEqual([
      'wallet.op',
      'cli.verb',
      'mcp.message',
    ]);
  });

  it('copies what it captures: a caller changing its fields afterwards changes nothing', () => {
    const [recorder, sink] = recorderWith();
    const fields: CliVerbFields = { ...VERB };
    recorder.verb(fields);
    fields.verb = 'changed';
    const call: RpcTiming = { ...RPC };
    const trace = recorder.op('send');
    trace.rpc(call);
    call.method = 'changed';
    trace.end({ exit: 0 });
    recorder.closeSync();
    expect(sink.lines[0]?.event).toMatchObject({ verb: VERB.verb });
    const op = sink.lines[1]?.event as WalletOpEvent | undefined;
    expect(op?.rpc?.[0]?.method).toBe(RPC.method);
  });

  it('with eager, drains on a later tick, never during the call', async () => {
    let matcherCalls = 0;
    const [recorder, sink] = recorderWith({
      eager: true,
      matcher: () => {
        matcherCalls += 1;
        return matcherOf(HELD);
      },
    });
    recorder.verb(VERB);
    const trace = recorder.op('address');
    trace.end({ exit: 0 });
    expect(matcherCalls).toBe(0);
    expect(sink.lines).toHaveLength(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(matcherCalls).toBe(2);
    expect(sink.lines.map((line) => line.event.type)).toEqual(['cli.verb', 'wallet.op']);
    recorder.verb(VERB);
    expect(sink.lines).toHaveLength(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sink.lines).toHaveLength(3);
    await recorder.close();
    expect(sink.closes).toBe(1);
  });
});

describe('createRecorder, log mode: nothing printed that was not screened', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A signer's screen holding `HELD`: it keeps each text it is asked, and answers only once
   * `answer()` is called (a hit for a text holding `HELD`, else none).
   */
  function gatedScreen() {
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const asked: string[] = [];
    const screen = vi.fn(async (text: string) => {
      asked.push(text);
      await answered;
      return text.includes(HELD) ? [{ wallet: 'main', encoding: 'base58' }] : [];
    });
    return { screen, asked, answer };
  }

  /** Each printed payload, parsed. */
  function payloads(printed: readonly string[]): Record<string, unknown>[] {
    return printed.map((text) => {
      expect(text.startsWith(LOG_PREFIX)).toBe(true);
      expect(text.endsWith('\n')).toBe(true);
      return JSON.parse(text.slice(LOG_PREFIX.length)) as Record<string, unknown>;
    });
  }

  const turn = (): Promise<void> => new Promise((done) => setImmediate(done));

  it('with a screen prints a clean event from close(), once the screen answered, never before', async () => {
    const printed: string[] = [];
    const { screen, asked, answer } = gatedScreen();
    const [recorder, sink] = recorderWith({
      mode: 'log',
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.op('address').end({ exit: 0 });
    recorder.verb(VERB);
    const closing = recorder.close();
    await turn();
    expect(asked.length).toBeGreaterThan(0);
    expect(printed).toEqual([]);
    answer();
    await closing;
    const shown = payloads(printed);
    expect(shown.map((payload) => (payload.events as { type: string }[])[0]?.type)).toEqual([
      'wallet.op',
      'cli.verb',
    ]);
    for (const payload of shown) {
      expect(checkBatch(payload)).toEqual({ ok: true });
      // The screen was asked about the event's own line and its envelope's text.
      const { events, ...envelope } = payload;
      expect(asked).toContain(JSON.stringify((events as unknown[])[0]));
      expect(asked).toContain(JSON.stringify(envelope));
    }
    expect(sink.lines).toEqual([]);
  });

  it('with a screen never prints an event the screen finds a held key in', async () => {
    const printed: string[] = [];
    const { screen, answer } = gatedScreen();
    answer();
    const [recorder] = recorderWith({
      mode: 'log',
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `key ${HELD}` } });
    recorder.verb(VERB);
    await recorder.close();
    expect(printed.join('')).not.toContain(HELD);
    expect(
      payloads(printed).map((payload) => (payload.events as { type: string }[])[0]?.type),
    ).toEqual(['cli.verb']);
  });

  it('with a screen that throws, or answers no list, prints no event and one line', async () => {
    const failing = [
      vi.fn(async (): Promise<readonly unknown[]> => {
        throw new Error('the signer is not there');
      }),
      vi.fn(async () => undefined as unknown as readonly unknown[]),
    ];
    for (const screen of failing) {
      const printed: string[] = [];
      const [recorder] = recorderWith({
        mode: 'log',
        screen,
        stderr: (text) => printed.push(text),
      });
      recorder.op('address').end({ exit: 0 });
      recorder.verb(VERB);
      await recorder.close();
      expect(screen).toHaveBeenCalled();
      expect(printed).toEqual([LOG_SCREEN_FAILED]);
    }
  });

  it('with a screen that does not answer within the time a post is given, prints no event and one line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const printed: string[] = [];
    const screen = vi.fn(() => new Promise<readonly unknown[]>(() => undefined));
    const [recorder] = recorderWith({
      mode: 'log',
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.verb(VERB);
    let done = false;
    const closing = recorder.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 50);
    expect(printed).toEqual([]);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    expect(printed).toEqual([LOG_SCREEN_FAILED]);
  });

  it('closeSync() with only a screen prints no event and one line: it cannot wait for the screen', async () => {
    const printed: string[] = [];
    const { screen, answer } = gatedScreen();
    answer();
    const [recorder] = recorderWith({
      mode: 'log',
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.verb(VERB);
    recorder.closeSync();
    await recorder.close();
    expect(screen).not.toHaveBeenCalled();
    expect(printed).toEqual([LOG_SCREEN_FAILED]);
  });

  it('is refused when made without a matcher, in log mode and in on mode alike', () => {
    const { screen } = gatedScreen();
    for (const mode of ['log', 'on'] as const) {
      expect(() => recorderWith({ mode, matcher: undefined }), mode).toThrow(TypeError);
      // A signer's screen is no source of this home's keys: still refused.
      expect(() => recorderWith({ mode, matcher: undefined, screen }), mode).toThrow(/held keys/);
    }
    expect(() => recorderWith({ mode: 'on', eager: true, matcher: undefined })).toThrow(TypeError);
    // A deferred recorder screens nothing: its flusher does, with keys of its own.
    expect(() => recorderWith({ deferred: true, matcher: undefined })).not.toThrow();
  });

  it("with a matcher and a screen searches by both before it prints: this home's keys at the drain, then the signer's", async () => {
    const printed: string[] = [];
    const { screen, asked, answer } = gatedScreen();
    answer();
    const LOCAL = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const [recorder] = recorderWith({
      mode: 'log',
      matcher: () => matcherOf(LOCAL),
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.message({ direction: 'in', method: LOCAL });
    recorder.message({ direction: 'in', method: HELD });
    recorder.verb(VERB);
    await recorder.close();
    expect(printed.join('')).not.toContain(LOCAL);
    expect(printed.join('')).not.toContain(HELD);
    expect(
      payloads(printed).map((payload) => (payload.events as { type: string }[])[0]?.type),
    ).toEqual(['cli.verb']);
    // The matcher's hit was never handed to the signer.
    expect(asked.some((text) => text.includes(LOCAL))).toBe(false);
  });

  it('with no screen prints no event of the separate-principal tier, and one line, the rest as before', async () => {
    const printed: string[] = [];
    const [recorder] = recorderWith({ mode: 'log', stderr: (text) => printed.push(text) });
    recorder.verb(VERB);
    recorder.tier('separate-principal');
    recorder.verb(VERB);
    recorder.op('address').end({ exit: 0 });
    recorder.closeSync();
    expect(printed).toHaveLength(2);
    expect(payloads(printed.slice(0, 1))[0]?.tier).toBeUndefined();
    expect(printed[1]).toBe(LOG_SCREEN_FAILED);
  });

  it('in on mode asks no screen: the sink screens what it posts', async () => {
    const { screen } = gatedScreen();
    const [on, sink] = recorderWith({ screen });
    on.verb(VERB);
    await on.close();
    expect(sink.lines).toHaveLength(1);
    expect(screen).not.toHaveBeenCalled();
  });

  it('eager, with a screen, prints each drain once the screen answered clean', async () => {
    const printed: string[] = [];
    const { screen, answer } = gatedScreen();
    const [recorder] = recorderWith({
      mode: 'log',
      eager: true,
      screen,
      stderr: (text) => printed.push(text),
    });
    recorder.verb(VERB);
    await turn();
    await turn();
    expect(screen).toHaveBeenCalled();
    expect(printed).toEqual([]);
    answer();
    await vi.waitFor(() => expect(printed).toHaveLength(1));
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: HELD } });
    await recorder.close();
    expect(printed).toHaveLength(1);
    expect(printed.join('')).not.toContain(HELD);
  });
});

describe('uuidv7', () => {
  it('sorts by time, and within one millisecond by the order made', () => {
    const at = Date.UTC(2028, 0, 1);
    const ids = [
      ...Array.from({ length: 5000 }, () => uuidv7(at)),
      uuidv7(at + 1),
      uuidv7(at + 60_000),
    ];
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has the v7 shape, its time in the first 48 bits and random variant bits', () => {
    // Later than any id made before in this file: an earlier time would read as a clock set back.
    const at = Date.UTC(2200, 0, 1);
    const ids = Array.from({ length: 400 }, () => uuidv7(at + 1));
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)).toBe(at + 1);
    }
    expect(new Set(ids.map((id) => id.charAt(19)))).toEqual(new Set(['8', '9', 'a', 'b']));
    expect(new Set(ids.map((id) => id.slice(24))).size).toBe(ids.length);
    expect(uuidv7(2 ** 48 - 1).slice(0, 13)).toBe('ffffffff-ffff');
  });

  it('refuses a time a UUIDv7 cannot hold', () => {
    expect(() => uuidv7(Number.NaN)).toThrow(RangeError);
    expect(() => uuidv7(-1)).toThrow(RangeError);
    expect(() => uuidv7(2 ** 48)).toThrow(RangeError);
  });
});

describe('createRecorder, deferred (a short-lived process)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A raw line as its file holds it: the header and the captured event, each parsed. */
  function parsed(line: RawLine | undefined): { header: unknown; event: Record<string, unknown> } {
    return {
      header: JSON.parse(line?.header ?? 'null'),
      event: JSON.parse(line?.line ?? 'null') as Record<string, unknown>,
    };
  }

  it('pushes each event as captured: its type, its instant and its fields, under a header of what only the process knows', () => {
    const at = Date.UTC(2026, 10, 24, 12, 0, 0, 250);
    const [recorder, sink] = recorderWith({
      deferred: true,
      env: { CLAUDECODE: '1' },
      now: () => at,
    });
    recorder.verb(VERB);
    const trace = recorder.op('sign_transaction');
    trace.set({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', rail: 'make.fun' });
    trace.phase('sign', 2.4);
    trace.rpc(RPC);
    trace.end({ exit: 0 });
    recorder.closeSync();
    expect(sink.lines).toEqual([]);
    expect(sink.raws).toHaveLength(2);
    const [verb, op] = sink.raws.map(parsed);
    // No `v`, no install id: the flusher makes the envelope.
    expect(verb?.header).toEqual({
      capture: 1,
      surface: 'cli',
      app: { version: '1.2.3' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      agent: 'claude-code',
    });
    expect(op?.header).toEqual(verb?.header);
    // No id, no invocation, no ISO time; the fields as they were captured, `ms` unrounded.
    expect(verb?.event).toEqual({ type: 'cli.verb', at, fields: VERB });
    expect(op?.event).toEqual({
      type: 'wallet.op',
      at,
      fields: {
        op: 'sign_transaction',
        chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        rail: 'make.fun',
        provider: 'none',
        exit: 0,
        ms: { total: 0, sign: 2.4 },
        rpc: [RPC],
      },
    });
    expect(recorder.invocation).toBeUndefined();
    for (const line of sink.raws) expect(line.line).not.toContain('\n');
  });

  it('draws nothing random and reads no install id: no function of node:crypto is called', () => {
    vi.mocked(crypto.randomUUID).mockClear();
    vi.mocked(crypto.randomBytes).mockClear();
    vi.mocked(crypto.randomFillSync).mockClear();
    vi.mocked(crypto.getRandomValues).mockClear();
    const web = vi.spyOn(globalThis.crypto, 'getRandomValues');
    let installReads = 0;
    const sink = memorySink();
    const recorder = createRecorder({
      mode: 'on',
      deferred: true,
      get install(): string {
        installReads += 1;
        return randomUUID();
      },
      surface: 'cli',
      version: '1.2.3',
      env: {},
      sink,
    });
    recorder.verb(VERB);
    const trace = recorder.op('address');
    trace.rpc(RPC);
    trace.end({ exit: 0 });
    recorder.tier('encrypted-file');
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.raws).toHaveLength(3);
    expect(randomCalls()).toBe(0);
    expect(web).not.toHaveBeenCalled();
    expect(installReads).toBe(0);
    // The spies see what a recorder that stamps draws: its invocation, then each event's id.
    const [stamping] = recorderWith();
    stamping.verb(VERB);
    stamping.closeSync();
    expect(vi.mocked(crypto.randomUUID).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('prunes, checks and screens nothing: a refused event and a held key are pushed raw, the matcher never called', () => {
    const matcher = vi.fn((): KeyMatcher => {
      throw new Error('the vault could not be read');
    });
    const [recorder, sink] = recorderWith({ deferred: true, matcher });
    recorder.verb({ ...VERB, verb: 'NOT A VERB' });
    recorder.verb({ ...VERB, code: HELD as unknown as CliVerbFields['code'] });
    const trace = recorder.op('pay');
    trace.set({ origin: 'https://under_score.example' });
    trace.end({ exit: 4, rule: 'Not A Rule' });
    recorder.closeSync();
    expect(matcher).not.toHaveBeenCalled();
    expect(sink.raws.map((line) => parsed(line).event.fields)).toMatchObject([
      { verb: 'NOT A VERB' },
      { code: HELD },
      { origin: 'https://under_score.example', rule: 'Not A Rule' },
    ]);
  });

  it('still holds a capture to its size: one past MAX_TYPED_EVENT_BYTES is not written', () => {
    const [recorder, sink] = recorderWith({ deferred: true });
    recorder.verb({ ...VERB, verb: 'x'.repeat(9000) });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.raws.map((line) => parsed(line).event.fields)).toEqual([VERB]);
  });

  it('heads the events after a tier() with that tier, and the ones before without', () => {
    const [recorder, sink] = recorderWith({ deferred: true });
    recorder.verb(VERB);
    recorder.tier('os-store');
    recorder.verb(VERB);
    recorder.closeSync();
    expect(sink.raws.map((line) => (parsed(line).header as { tier?: string }).tier)).toEqual([
      undefined,
      'os-store',
    ]);
  });

  it('is ignored in log mode, which stamps, checks and screens before it prints', () => {
    const printed: string[] = [];
    const [recorder] = recorderWith({
      mode: 'log',
      deferred: true,
      matcher: () => matcherOf(HELD),
      stderr: (text) => printed.push(text),
    });
    recorder.verb({ ...VERB, verb: 'NOT A VERB' });
    recorder.verb({ ...VERB, code: HELD as unknown as CliVerbFields['code'] });
    recorder.verb(VERB);
    recorder.closeSync();
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(`"verb":"${VERB.verb}"`);
    const payload = JSON.parse((printed[0] ?? '').slice(LOG_PREFIX.length)) as {
      events: Record<string, unknown>[];
    };
    expect(typeof payload.events[0]?.id).toBe('string');
    expect(payload.events[0]?.invocation).toBe(recorder.invocation);
  });

  it('is ignored with eager, whose sink posts: each event is stamped and checked in the process', async () => {
    const [recorder, sink] = recorderWith({ deferred: true, eager: true });
    recorder.verb(VERB);
    await new Promise((done) => setImmediate(done));
    expect(sink.raws).toEqual([]);
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event).toMatchObject({
      type: 'cli.verb',
      invocation: recorder.invocation,
    });
    expect(checkEvent(sink.lines[0]?.event)).toEqual({ ok: true });
    recorder.closeSync();
  });
});

describe('wireEventOf: the one way a captured event is made into the wire', () => {
  const INVOCATION = '0190aaaa-0000-4ccc-8ddd-000000ff0000';
  const AT = Date.UTC(2026, 10, 24, 12, 0, 0, 7);

  it('stamps its id, its ISO time and the invocation, and rounds its milliseconds', () => {
    const made = wireEventOf(
      'wallet.op',
      AT,
      Object.entries({
        op: 'address',
        provider: 'none',
        exit: 0,
        ms: { total: 3.4, unlock: 1.6 },
      }),
      INVOCATION,
      uuidv7Clock(),
    );
    expect(made?.event).toMatchObject({
      type: 'wallet.op',
      at: '2026-11-24T12:00:00.007Z',
      invocation: INVOCATION,
      ms: { total: 3, unlock: 2 },
    });
    expect(made?.event.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(JSON.parse(made?.line ?? '')).toEqual(made?.event);
  });

  it('removes an optional field the table refuses and keeps the event', () => {
    const made = wireEventOf(
      'wallet.op',
      AT,
      Object.entries({
        op: 'pay',
        origin: 'https://under_score.example',
        chain: 'solana:not-a-chain',
        provider: 'none',
        exit: 4,
        rule: 'Not A Rule',
        ms: { total: 1 },
      }),
      INVOCATION,
      uuidv7Clock(),
    );
    expect(made?.event).toMatchObject({ op: 'pay', exit: 4 });
    for (const key of ['origin', 'chain', 'rule']) expect(made?.event).not.toHaveProperty(key);
    expect(checkEvent(made?.event)).toEqual({ ok: true });
  });

  it('drops the event for a required field refused, an unknown field, or a caller stamp', () => {
    const ids = uuidv7Clock();
    const refused = [
      { ...VERB, verb: 'NOT A VERB' },
      { ...VERB, unlisted: 1 },
    ];
    for (const fields of refused) {
      expect(wireEventOf('cli.verb', AT, Object.entries(fields), INVOCATION, ids)).toBeUndefined();
    }
    // A captured `id` or `invocation` is never taken: the event keeps its own stamps.
    const made = wireEventOf(
      'cli.verb',
      AT,
      Object.entries({ ...VERB, id: 'mine', invocation: 'mine' }),
      INVOCATION,
      ids,
    );
    expect(made?.event.invocation).toBe(INVOCATION);
    expect(made?.event.id).not.toBe('mine');
  });

  it('the eager recorder prunes as the flusher does: a refused optional field costs that field alone', () => {
    const [recorder, sink] = recorderWith();
    const trace = recorder.op('pay');
    trace.set({ origin: 'https://under_score.example', chain: 'eip155:8453' });
    trace.end({ exit: 4, rule: 'Not A Rule' });
    recorder.closeSync();
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]?.event).toMatchObject({ op: 'pay', chain: 'eip155:8453', exit: 4 });
    expect(sink.lines[0]?.event).not.toHaveProperty('origin');
    expect(sink.lines[0]?.event).not.toHaveProperty('rule');
  });
});

describe('uuidv7Clock', () => {
  it('gives each maker its own sequence: one maker sorts by the order made, another starts fresh', () => {
    const at = Date.UTC(2026, 10, 24);
    const first = uuidv7Clock();
    const later = first(at + 10);
    // The first maker keeps its last millisecond when the clock steps back.
    expect(first(at).slice(0, 13)).toBe(later.slice(0, 13));
    // A fresh maker stamps the instant it is given.
    const fresh = uuidv7Clock();
    expect(fresh(at).slice(0, 13)).toBe(uuidv7Clock()(at).slice(0, 13));
    expect(fresh(at).slice(0, 13) < later.slice(0, 13)).toBe(true);
  });
});

describe('isoTime', () => {
  const DAY = 86_400_000;
  /** Instants where a hand-made calendar goes wrong: leap days, year and century ends, the epoch. */
  const INSTANTS: readonly number[] = [
    0,
    1,
    999,
    DAY - 1,
    -1,
    -DAY,
    -DAY - 1,
    Date.UTC(1969, 11, 31, 23, 59, 59, 999),
    Date.UTC(1970, 0, 1),
    Date.UTC(1972, 1, 29, 12, 30, 45, 678),
    Date.UTC(1999, 11, 31, 23, 59, 59, 999),
    Date.UTC(2000, 0, 1),
    Date.UTC(2000, 1, 29),
    Date.UTC(2000, 2, 1),
    Date.UTC(2023, 1, 28, 23, 59, 59, 999),
    Date.UTC(2023, 2, 1),
    Date.UTC(2024, 1, 29, 6, 7, 8, 9),
    Date.UTC(2024, 11, 31, 23, 59, 59, 999),
    Date.UTC(2025, 0, 1),
    Date.UTC(2026, 10, 24, 12, 0, 0, 250),
    Date.UTC(2100, 1, 28, 23, 59, 59, 999),
    Date.UTC(2100, 2, 1),
    Date.UTC(2400, 1, 29),
    Date.UTC(9999, 11, 31, 23, 59, 59, 999),
    Date.UTC(10_000, 0, 1),
    2 ** 48 - 1,
    Date.UTC(1600, 1, 29),
    Date.UTC(0, 0, 1) - 1,
    -62_198_755_200_000,
    8.64e15,
    -8.64e15,
    1_795_587_173_785.9,
    -1.5,
  ];

  it.each(INSTANTS)('writes %d as toISOString does', (ms) => {
    expect(isoTime(ms)).toBe(new Date(ms).toISOString());
  });

  it('agrees with toISOString over every day of four centuries, at a time within each', () => {
    const start = Date.UTC(1900, 0, 1);
    for (let day = 0; day < 146_097 * 1.1; day += 1) {
      const ms = start + day * DAY + ((day * 7_919_993) % DAY);
      if (isoTime(ms) !== new Date(ms).toISOString()) {
        expect(isoTime(ms)).toBe(new Date(ms).toISOString());
      }
    }
  });

  it('refuses a time no Date holds, as toISOString does', () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1, -8.64e15 - 1]) {
      expect(() => isoTime(ms)).toThrow(RangeError);
      expect(() => new Date(ms).toISOString()).toThrow(RangeError);
    }
  });
});
