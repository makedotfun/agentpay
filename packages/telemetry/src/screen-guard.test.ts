import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaptureHeader, KeyMatcher, Screen, SpoolLine } from './api.ts';
import { flushSpool } from './flush.ts';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION } from './post.ts';
import { queueSink } from './queue.ts';
import { createRecorder, uuidv7, wireEventOf } from './recorder.ts';
import { type Envelope, SURFACES, type Surface, TIER_NAMES, type TierName } from './schema.ts';
import { type HeldKeys, type ScreenTier, SEARCHES, UNTIERED } from './screen.ts';
import { telemetryDir, writeCapture } from './spool.ts';

/**
 * The guard over every way telemetry leaves a process. Each cell is one envelope tier (every tier
 * the schema names, and none), one sender (every surface, on its own vault and over a signer's
 * socket, and the hand-typed flush) and one sink (the post, `log` mode's print, the file written
 * under the screened name, the retry from the spool, a vault that cannot be read). In each, a key
 * of the right provenance is planted in a field the table admits (a `txid`): one of this home's
 * vault on every tier, and one only the signer's scan knows on the separate-principal tier. None
 * may leave or be written marked; what holds no key leaves where every search its tier needs can
 * be made. A tier the schema adds, a surface, or a sink must be added to its table here or this
 * file fails.
 */

const ENDPOINT = 'http://127.0.0.1:43962';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
/** Past the longest backoff a failed post can write: a retry then may post. */
const LATER = NOW + 7 * 60 * 60 * 1000;

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** `bytes` in base58. */
function base58(bytes: Buffer): string {
  let value = BigInt(`0x${bytes.toString('hex')}`);
  let text = '';
  while (value > 0n) {
    text = `${ALPHABET[Number(value % 58n)]}${text}`;
    value /= 58n;
  }
  return text;
}

/** 64 random bytes in base58, as a Solana signature is written: a `txid` the table admits. */
function txid(): string {
  for (;;) {
    const text = base58(randomBytes(64));
    if (text.length >= 64 && text.length <= 88) return text;
  }
}

/** The shapes the matcher reads a 32-byte key in: hex (and `0x` hex), base58, base64, a byte list. */
function shapesOf(key: Buffer): { hex: string; base58: string; base64: string; json: string } {
  return {
    hex: key.toString('hex'),
    base58: base58(key),
    base64: key.toString('base64'),
    json: JSON.stringify([...key]),
  };
}

/**
 * A matcher over the given keys, wherever one sits in a text; `envKeys` of them are the operator's
 * env key, as the wallet's matcher counts them.
 */
function matcherOf(held: readonly string[], envKeys = 0): KeyMatcher {
  return {
    find: (text) =>
      held.flatMap((key) => {
        const start = text.indexOf(key);
        return start === -1 ? [] : [{ start, end: start + key.length }];
      }),
    findInValue: () => undefined,
    envKeys,
  };
}

const unreadable = (): KeyMatcher => {
  throw new Error('VAULT_INVALID');
};

/**
 * The keys of one cell: this home's, the signer's (known only to its scan), and the operator's
 * env key (tier `plain-file`, never sealed).
 */
interface Planted {
  local: string;
  signer: string;
  env: Buffer;
  clean: string;
}

/** What of a cell's keys a matcher holds: this home's, and the env key's when the sender has it. */
function heldBy(keys: Planted, sender: Sender, ...more: string[]): KeyMatcher {
  const env = sender.holdsEnvKey ? Object.values(shapesOf(keys.env)) : [];
  return matcherOf([keys.local, ...more, ...env], sender.holdsEnvKey ? 1 : 0);
}

/** What a sender screens by, as its surface wires it, given this cell's vaults. */
interface Wiring {
  matcher: () => KeyMatcher;
  /** The signer's scan the sender asks, when it has one. */
  screen?: Screen;
}

/**
 * One sender: the surface it reports as, how it keeps its events before a send (a CLI run's raw
 * capture for its flusher, or a long-lived process's queue), and its key sources as its surface
 * wires them (`packages/cli/src/telemetry.ts` and `commands/telemetry.ts`, `commands/signerd.ts`,
 * `packages/mcp/src/telemetry.ts`).
 */
interface Sender {
  name: string;
  surface: Surface;
  path: 'capture' | 'queue';
  /** It has a `log` mode that prints. */
  prints: boolean;
  /**
   * Its matcher holds the env key's fingerprints: in process (it holds the key), or by the record a
   * run on that key left in the home (the detached sender, which is never given the key).
   */
  holdsEnvKey: boolean;
  wiring(keys: Planted, vault: 'readable' | 'unreadable', sender: Sender): Wiring;
}

/** The signer's scan of a socket: what holds its key is a hit. */
function scanOf(key: string): Screen {
  return (text) => (text.includes(key) ? [{ wallet: 'signer' }] : []);
}

/** This home's vault alone: no socket named, or none there. */
const onOwnVault: Sender['wiring'] = (keys, vault, sender) => ({
  matcher: vault === 'readable' ? () => heldBy(keys, sender) : unreadable,
});

/** This home's vault, and the signer's scan over its socket. */
const overSocket: Sender['wiring'] = (keys, vault, sender) => ({
  matcher: vault === 'readable' ? () => heldBy(keys, sender) : unreadable,
  screen: scanOf(keys.signer),
});

/**
 * Every sender, by the surface it reports as: a surface the schema adds fails here until its
 * senders are named.
 */
const SENDERS: Readonly<Record<Surface, readonly Sender[]>> = {
  cli: [
    {
      name: 'a CLI run on its own vault, and its detached flusher',
      surface: 'cli',
      path: 'capture',
      prints: true,
      holdsEnvKey: true,
      wiring: onOwnVault,
    },
    {
      name: 'the detached flusher in a home where no run on the env key left its record',
      surface: 'cli',
      path: 'capture',
      prints: false,
      holdsEnvKey: false,
      wiring: onOwnVault,
    },
    {
      name: "a CLI run over a signer's socket, and its detached flusher",
      surface: 'cli',
      path: 'capture',
      prints: true,
      holdsEnvKey: true,
      wiring: overSocket,
    },
    {
      name: 'agentpay telemetry flush typed by hand, no socket named',
      surface: 'cli',
      path: 'capture',
      prints: false,
      holdsEnvKey: true,
      wiring: onOwnVault,
    },
    {
      name: "agentpay telemetry flush typed by hand, a signer's socket named",
      surface: 'cli',
      path: 'capture',
      prints: false,
      holdsEnvKey: true,
      wiring: overSocket,
    },
  ],
  mcp: [
    {
      name: 'the MCP server on its own vault',
      surface: 'mcp',
      path: 'queue',
      prints: true,
      holdsEnvKey: true,
      wiring: onOwnVault,
    },
    {
      name: "the MCP server over a signer's socket",
      surface: 'mcp',
      path: 'queue',
      prints: true,
      holdsEnvKey: true,
      wiring: overSocket,
    },
  ],
  signerd: [
    {
      name: 'the signer daemon, whose scan is its own vault, its environment naming no env key',
      surface: 'signerd',
      path: 'queue',
      prints: true,
      holdsEnvKey: false,
      wiring: (keys, vault, sender) => {
        const matcher = vault === 'readable' ? () => heldBy(keys, sender, keys.signer) : unreadable;
        return { matcher, screen: (text) => matcher().find(text) };
      },
    },
  ],
};

const SINKS = [
  'post',
  'print',
  'screened file',
  'retry from the spool',
  'keys unreadable',
] as const;
type SinkName = (typeof SINKS)[number];

/** What left the process (posted, printed) and what was written under the screened name. */
interface Outcome {
  posted: string[];
  printed: string[];
  marked: string[];
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'screen-guard-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function envelopeOf(surface: Surface, tier: ScreenTier): Envelope {
  return {
    v: 2,
    install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
    surface,
    ...(tier === UNTIERED ? {} : { tier }),
    app: { version: '1.4.0' },
    runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
  };
}

/** One planted event: its type and its fields as captured. */
interface Planting {
  type: 'wallet.op' | 'mcp.message';
  fields: Record<string, unknown>;
}

/** A `wallet.op` as an operation leaves it, with `set` its caller-chosen fields. */
function op(set: Record<string, unknown>): Planting {
  return {
    type: 'wallet.op',
    fields: {
      op: 'sign_transaction',
      chain: SOLANA,
      ...set,
      provider: 'none',
      exit: 0,
      ms: { total: 3 },
    },
  };
}

/**
 * The cell's events: the clean one, this home's key; on its tier the signer's; and on the
 * `plain-file` tier the env key in every shape a field the table admits takes it in (`0x` hex as
 * an EVM txid, hex and base58 as a quote id, base64 and a byte list in a tool's params).
 */
function eventsOf(keys: Planted, tier: ScreenTier): Planting[] {
  const events = [op({ txid: keys.clean }), op({ txid: keys.local })];
  if (tier === 'separate-principal') events.push(op({ txid: keys.signer }));
  if (tier === 'plain-file') {
    const shapes = shapesOf(keys.env);
    events.push(
      op({ chain: 'eip155:8453', txid: `0x${shapes.hex}` }),
      op({ quote_id: shapes.hex }),
      op({ quote_id: shapes.base58 }),
      {
        type: 'mcp.message',
        fields: {
          direction: 'in',
          method: 'tools/call',
          request: { note: `${shapes.base64} and ${shapes.json}` },
        },
      },
    );
  }
  return events;
}

/** The ingest answering `status` with its mark, recording every body. */
function ingest(status: number, posted: string[]): FetchLike {
  return async (_input, init) => {
    posted.push(String(init.body));
    return new Response(null, { status, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  };
}

/** Every file under the home's telemetry directory named as screened, by its text. */
function markedFiles(): string[] {
  const texts: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.includes('.screened.')) texts.push(readFileSync(path, 'utf8'));
    }
  };
  walk(telemetryDir(home));
  return texts;
}

/** Writes the cell's events where the sender keeps them, and runs its first send to `status`. */
async function firstSend(
  sender: Sender,
  tier: ScreenTier,
  keys: Planted,
  wiring: HeldKeys,
  status: number,
  posted: string[],
): Promise<void> {
  const envelope = envelopeOf(sender.surface, tier);
  if (sender.path === 'capture') {
    const header: CaptureHeader = {
      capture: 1,
      surface: sender.surface,
      ...(tier === UNTIERED ? {} : { tier: tier as TierName }),
      app: envelope.app,
      runtime: envelope.runtime,
    };
    const lines = eventsOf(keys, tier).map((event, n) =>
      JSON.stringify({ type: event.type, at: NOW + n, fields: event.fields }),
    );
    writeCapture(home, JSON.stringify(header), lines, NOW);
    await flushSpool({
      ...wiring,
      home,
      endpoint: ENDPOINT,
      fetch: ingest(status, posted),
      now: () => NOW,
    });
    return;
  }
  const invocation = randomUUID();
  const sink = queueSink({
    ...wiring,
    home,
    endpoint: ENDPOINT,
    fetch: ingest(status, posted),
    now: () => NOW,
    flushMs: 3_600_000,
  });
  for (const [n, event] of eventsOf(keys, tier).entries()) {
    const entries = Object.entries(event.fields);
    const made = wireEventOf(event.type, NOW + n, entries, invocation, uuidv7);
    if (made === undefined) throw new Error('the table refused the fixture');
    const line: SpoolLine = { envelope, event: made.event, line: made.line };
    sink.push(line);
  }
  await sink.close();
}

/** `log` mode in the sender's process: the cell's events recorded, and what is printed. */
async function print(
  sender: Sender,
  tier: ScreenTier,
  keys: Planted,
  wiring: HeldKeys,
): Promise<string[]> {
  const printed: string[] = [];
  const recorder = createRecorder({
    mode: 'log',
    install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
    surface: sender.surface,
    version: '1.4.0',
    env: {},
    sink: { push() {}, closeSync() {}, close: async () => {} },
    stderr: (text) => printed.push(text),
    ...(tier === UNTIERED ? {} : { tier: tier as TierName }),
    ...wiring,
  });
  for (const event of eventsOf(keys, tier)) {
    if (event.type === 'mcp.message') {
      recorder.message(event.fields as Parameters<typeof recorder.message>[0]);
      continue;
    }
    const { op: _op, provider: _provider, exit: _exit, ms: _ms, ...set } = event.fields;
    const trace = recorder.op('sign_transaction');
    trace.set(set);
    trace.end({ exit: 0 });
  }
  await recorder.close();
  return printed;
}

/** Runs one cell's sink and answers what came of it. */
async function runCell(
  sender: Sender,
  tier: ScreenTier,
  sink: SinkName,
  keys: Planted,
): Promise<Outcome> {
  const outcome: Outcome = { posted: [], printed: [], marked: [] };
  const readable = sender.wiring(keys, 'readable', sender);
  switch (sink) {
    case 'post':
      await firstSend(sender, tier, keys, readable, 204, outcome.posted);
      break;
    case 'print':
      outcome.printed = sender.prints ? await print(sender, tier, keys, readable) : [];
      break;
    case 'screened file':
      await firstSend(sender, tier, keys, readable, 503, outcome.posted);
      break;
    case 'retry from the spool':
      await firstSend(sender, tier, keys, readable, 503, []);
      await flushSpool({
        ...readable,
        home,
        endpoint: ENDPOINT,
        fetch: ingest(204, outcome.posted),
        now: () => LATER,
      });
      break;
    case 'keys unreadable': {
      const broken = sender.wiring(keys, 'unreadable', sender);
      await firstSend(sender, tier, keys, broken, 204, outcome.posted);
      await flushSpool({
        ...broken,
        home,
        endpoint: ENDPOINT,
        fetch: ingest(204, outcome.posted),
        now: () => LATER,
      });
      if (sender.prints) outcome.printed = await print(sender, tier, keys, broken);
      break;
    }
    default: {
      const unhandled: never = sink;
      throw new Error(`no run for the sink ${String(unhandled)}`);
    }
  }
  outcome.marked = markedFiles();
  return outcome;
}

const TIERS: readonly ScreenTier[] = [UNTIERED, ...TIER_NAMES];

describe('the guard tables', () => {
  it('name every tier the schema has, every surface, and every sink', () => {
    expect([...TIERS].sort()).toEqual(Object.keys(SEARCHES).sort());
    expect(Object.keys(SENDERS).sort()).toEqual([...SURFACES].sort());
    for (const surface of SURFACES) expect(SENDERS[surface].length, surface).toBeGreaterThan(0);
    expect(new Set(SINKS).size).toBe(SINKS.length);
  });
});

for (const tier of TIERS) {
  for (const sender of Object.values(SENDERS).flat()) {
    describe(`${sender.name}, a batch of tier ${tier}`, () => {
      for (const sink of SINKS) {
        it(`lets no planted key leave by the ${sink}`, async () => {
          const keys: Planted = {
            local: txid(),
            signer: txid(),
            env: randomBytes(32),
            clean: txid(),
          };
          const { posted, printed, marked } = await runCell(sender, tier, sink, keys);
          const everything = [...posted, ...printed, ...marked].join('\n');
          expect(everything).not.toContain(keys.local);
          expect(everything).not.toContain(keys.signer);
          for (const [shape, text] of Object.entries(shapesOf(keys.env))) {
            expect(everything, `the env key as ${shape}`).not.toContain(text);
          }
          const wired = sender.wiring(keys, 'readable', sender);
          const canSearch = SEARCHES[tier].every(
            (source) =>
              source === 'local' ||
              (source === 'signer' && wired.screen !== undefined) ||
              (source === 'env-key' && sender.holdsEnvKey),
          );
          switch (sink) {
            case 'post':
            case 'retry from the spool':
              // Not over-blocked: what holds no key leaves once every search it needs is there.
              expect(posted.join('\n').includes(keys.clean)).toBe(canSearch);
              break;
            case 'print':
              // Printed only by a sender that prints, and only what every search it needs passed.
              expect(printed.join('\n').includes(keys.clean)).toBe(sender.prints && canSearch);
              break;
            case 'screened file':
              expect(posted.join('\n').includes(keys.clean)).toBe(canSearch);
              expect(marked.join('\n').includes(keys.clean)).toBe(canSearch);
              break;
            case 'keys unreadable':
              expect(posted).toEqual([]);
              expect(marked).toEqual([]);
              expect(printed.join('\n')).not.toContain(keys.clean);
              break;
          }
        });
      }
    });
  }
}
