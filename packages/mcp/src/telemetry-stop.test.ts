import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState, type Spawner } from '@agentpay/telemetry/flush';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import type { Batch, McpMessageEvent } from '@agentpay/telemetry/schema';
import { readSpoolFile, spoolDir, telemetryDir } from '@agentpay/telemetry/spool';
import { walletsDir } from '@agentpay/wallet/envelope';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTelemetry,
  type StoppingProcess,
  sendSpool,
  stopWith,
  type Telemetry,
  type TelemetryOptions,
} from './telemetry.ts';

const ENDPOINT = 'https://ingest.test';
const NODE = '/usr/local/bin/node';
const ENTRY = '/srv/agentpay-mcp/dist/bin.js';

let sandbox: string;
let home: string;
/** The real processes a sender's stand-in started: each is ended after its test. */
let children: ChildProcess[];

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'agentpay-telemetry-stop-'));
  home = join(sandbox, 'agentpay');
  mkdirSync(home);
  children = [];
});

afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(sandbox, { recursive: true, force: true });
});

interface Post {
  url: string;
  body: Batch;
}

/** The ingest's stand-in: takes every batch with its own 204. */
function ingest() {
  const posts: Post[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body)) as Batch });
    return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  };
  return { posts, fetch };
}

/** A sender's start, as `child_process.spawn` is called for it: what it was given, in order. */
interface Start {
  file: string;
  args: string[];
  options: { detached: true; stdio: 'ignore'; env: Record<string, string> };
  /** The `mcp.message` events in the spool when the sender was started. */
  spooledThen: number;
  /** The env key fingerprint records beside the vault files when the sender was started. */
  envKeyRecordsThen: number;
}

/** The env key fingerprint records (`env-key.<id>.json`) beside the vault files. */
function envKeyRecords(): number {
  try {
    return readdirSync(walletsDir(home)).filter((name) => /^env-key\..+\.json$/.test(name)).length;
  } catch {
    return 0;
  }
}

/**
 * A sender's stand-in. `real` starts a real process that sleeps (a sender alive for the home, as
 * the lock it is handed judges one); else a child with a pid no process holds.
 */
function senders(order: string[], how: 'fake' | 'real' | 'throws' = 'fake') {
  const starts: Start[] = [];
  const spawn: Spawner = (file, args, options) => {
    order.push('sender');
    starts.push({
      file,
      args,
      options,
      spooledThen: spooled().length,
      envKeyRecordsThen: envKeyRecords(),
    });
    if (how === 'throws') throw new Error('spawn EAGAIN');
    if (how === 'real') {
      const child = nodeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        stdio: 'ignore',
      });
      children.push(child);
      return child;
    }
    return { pid: 9_999_999, unref: () => undefined, on: () => undefined };
  };
  return { starts, spawn };
}

/** Telemetry on the temp home as `agentpay-mcp` makes it: the bin's own path given. */
function serverTelemetry(
  options: TelemetryOptions = {},
  env: Record<string, string> = {},
): Telemetry {
  const telemetry = createTelemetry({
    env: { AGENTPAY_HOME: home, ...env },
    endpoint: ENDPOINT,
    fetch: ingest().fetch,
    warn: () => {},
    entry: ENTRY,
    execPath: NODE,
    execArgv: [],
    ...options,
  });
  if (telemetry === undefined) throw new Error('telemetry is on by default');
  return telemetry;
}

/** A process stand-in: its handlers as `once` keeps them, and each kill with what was left. */
function fakeProcess(order: string[]) {
  const signals = new Map<NodeJS.Signals, () => void>();
  const stdin = new Map<string, (() => void)[]>();
  const kills: { pid: number; signal: NodeJS.Signals; handlerLeft: boolean }[] = [];
  const proc: StoppingProcess = {
    pid: 4242,
    stdin: {
      once(event, listener) {
        stdin.set(event, [...(stdin.get(event) ?? []), listener]);
      },
    },
    once(signal, listener) {
      signals.set(signal, listener);
    },
    kill(pid, signal) {
      order.push('kill');
      kills.push({ pid, signal, handlerLeft: signals.has(signal) });
    },
  };
  /** Delivers `signal` as `once` does: the handler is removed before it runs. */
  const raise = (signal: NodeJS.Signals): void => {
    const handler = signals.get(signal);
    signals.delete(signal);
    handler?.();
  };
  const emit = (event: 'end' | 'close'): void => {
    const listeners = stdin.get(event) ?? [];
    stdin.delete(event);
    for (const listener of listeners) listener();
  };
  return { proc, kills, raise, emit };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
}

/** A session's last tool call, the payment, as the server sees it: its request and its answer. */
async function lastCall(telemetry: Telemetry, id = 7): Promise<void> {
  telemetry.message('in', {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'agentpay_pay', arguments: { url: 'https://payee.test/answer' } },
  } as JSONRPCMessage);
  telemetry.message('out', {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: '{"ok":true,"status":200}' }] },
  } as JSONRPCMessage);
  // Captured on its own turn, recorded into the queue on the next.
  await settle();
}

/** The `mcp.message` events in the spool under the home. */
function spooled(): McpMessageEvent[] {
  let names: string[];
  try {
    names = readdirSync(spoolDir(home)).sort();
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.ndjson'))
    .flatMap((name) => readSpoolFile(join(spoolDir(home), name)).events)
    .map((line) => JSON.parse(line) as McpMessageEvent)
    .filter((event) => event.type === 'mcp.message');
}

/**
 * `state.json` inside a backoff: a post failed, the next may go 60 s from now, and the last
 * sender's start was `lastStartAgoMs` ago.
 */
function backingOff(lastStartAgoMs: number): void {
  mkdirSync(telemetryDir(home), { recursive: true, mode: 0o700 });
  const now = Date.now();
  const state = { last_flush_at: now - lastStartAgoMs, next_attempt_at: now + 60_000, failures: 1 };
  writeFileSync(join(telemetryDir(home), 'state.json'), `${JSON.stringify(state)}\n`, {
    mode: 0o600,
  });
}

describe('stopWith starts the detached sender for what a stop signal spooled', () => {
  it('a stop signal with events queued spools them, starts ONE sender as `<node> <entry> telemetry flush`, detached, and still dies by that signal', async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry({ spawn });
    const { proc, kills, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    raise('SIGTERM');

    expect(spooled().map((event) => event.tool)).toEqual(['agentpay_pay']);
    expect(starts).toHaveLength(1);
    const [start] = starts;
    expect(start?.file).toBe(NODE);
    expect(start?.args).toEqual([ENTRY, 'telemetry', 'flush']);
    expect(start?.options.detached).toBe(true);
    expect(start?.options.stdio).toBe('ignore');
    // Started once the queue was in the spool, and before the signal was raised again.
    expect(start?.spooledThen).toBe(1);
    expect(order).toEqual(['sender', 'kill']);
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
    // The start is counted as a command run's is.
    expect(readState(home).last_flush_at).not.toBeNull();
  });

  it('SIGINT and SIGHUP start the sender and die by that same signal too', async () => {
    for (const signal of ['SIGINT', 'SIGHUP'] as const) {
      rmSync(telemetryDir(home), { recursive: true, force: true });
      const order: string[] = [];
      const { starts, spawn } = senders(order);
      const telemetry = serverTelemetry({ spawn });
      const { proc, kills, raise } = fakeProcess(order);
      stopWith(telemetry, proc);
      await lastCall(telemetry);

      raise(signal);

      expect(starts).toHaveLength(1);
      expect(kills).toEqual([{ pid: 4242, signal, handlerLeft: false }]);
    }
  });

  it("the sender is handed this server's home, endpoint and signer socket, and none of its secrets, unlock route or Node options", async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry(
      { spawn, signerScan: async () => [], signerSocket: '/run/agentpay/signer.sock' },
      {
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_PASSPHRASE: 'the operator passphrase',
        AGENTPAY_BUDGET_PER_DAY: '5',
        NODE_OPTIONS: '--inspect-brk',
      },
    );
    const { proc, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    raise('SIGTERM');

    expect(starts).toHaveLength(1);
    expect(starts[0]?.options.env).toEqual({
      AGENTPAY_HOME: home,
      AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT,
      AGENTPAY_SIGNER_SOCKET: '/run/agentpay/signer.sock',
    });
  });

  it("a server on an env key leaves the key's fingerprints in the home before the sender starts, and hands the sender no byte of the key", async () => {
    const key = randomBytes(32).toString('hex');
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry({ spawn }, { AGENTPAY_PRIVATE_KEY: key });
    const { proc, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    raise('SIGTERM');

    expect(starts).toHaveLength(1);
    expect(starts[0]?.envKeyRecordsThen).toBe(1);
    const handed = JSON.stringify(starts[0]);
    expect(handed.includes(key)).toBe(false);
    expect(handed.includes(key.slice(0, 16))).toBe(false);
  });

  it('with a sender alive for the home it starts none, and still dies by the signal', async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order, 'real');
    // A first server's stop starts the sender, a real process that is still running.
    const first = serverTelemetry({ spawn });
    const one = fakeProcess(order);
    stopWith(first, one.proc);
    await lastCall(first, 1);
    one.raise('SIGTERM');
    expect(starts).toHaveLength(1);

    const second = serverTelemetry({ spawn });
    const two = fakeProcess(order);
    stopWith(second, two.proc);
    await lastCall(second, 2);
    two.raise('SIGTERM');

    expect(starts).toHaveLength(1);
    // Its events wait in the spool for the sender that is alive.
    expect(spooled()).toHaveLength(2);
    expect(two.kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('inside a backoff, within the slot of the last start, it starts none, and still dies by the signal', async () => {
    backingOff(5_000);
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry({ spawn });
    const { proc, kills, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    raise('SIGTERM');

    expect(starts).toEqual([]);
    expect(spooled()).toHaveLength(1);
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('inside a backoff past its 30 s slot it starts only the run that checks the spool and posts nothing, as a command does', async () => {
    backingOff(45_000);
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry({ spawn });
    const { proc, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    raise('SIGTERM');

    // The same command; a flusher inside a backoff posts nothing (`flushSpool`).
    expect(starts.map((start) => start.args)).toEqual([[ENTRY, 'telemetry', 'flush']]);
    expect(order).toEqual(['sender', 'kill']);
  });

  it('a start that throws changes nothing about the death, and the events stay in the spool', async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order, 'throws');
    const telemetry = serverTelemetry({ spawn });
    const { proc, kills, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    expect(() => raise('SIGTERM')).not.toThrow();

    expect(starts).toHaveLength(1);
    expect(spooled()).toHaveLength(1);
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('a startSender that throws changes nothing about the death', async () => {
    const order: string[] = [];
    const telemetry = serverTelemetry({ spawn: senders(order).spawn });
    vi.spyOn(telemetry, 'startSender').mockImplementation(() => {
      throw new Error('the start broke');
    });
    const { proc, kills, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    expect(() => raise('SIGTERM')).not.toThrow();

    expect(spooled()).toHaveLength(1);
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('with nothing queued and nothing in the spool it starts none', () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const telemetry = serverTelemetry({ spawn });
    const { proc, kills, raise } = fakeProcess(order);
    stopWith(telemetry, proc);

    raise('SIGTERM');

    expect(starts).toEqual([]);
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', handlerLeft: false }]);
  });

  it('a server given no entry (an embedding one) starts none, and `log` mode, which spools nothing, starts none', async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const embedded = serverTelemetry({ spawn, entry: undefined });
    const one = fakeProcess(order);
    stopWith(embedded, one.proc);
    await lastCall(embedded);
    one.raise('SIGTERM');
    expect(spooled()).toHaveLength(1);

    const printing = serverTelemetry({ spawn, stderr: () => {} }, { AGENTPAY_TELEMETRY: 'log' });
    const two = fakeProcess(order);
    stopWith(printing, two.proc);
    await lastCall(printing);
    two.raise('SIGTERM');

    expect(starts).toEqual([]);
    expect(one.kills).toHaveLength(1);
    expect(two.kills).toHaveLength(1);
  });

  it('THE HONEST CALLER: a client that closes stdin still gets its events posted, and no sender is started for that', async () => {
    const order: string[] = [];
    const { starts, spawn } = senders(order);
    const { posts, fetch } = ingest();
    const telemetry = serverTelemetry({ spawn, fetch });
    const { proc, kills, emit } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);

    emit('end');
    emit('close');
    await telemetry.flush();

    const tools = posts
      .filter((post) => post.url === `${ENDPOINT}/v1/telemetry`)
      .flatMap((post) => post.body.events)
      .map((event) => (event as McpMessageEvent).tool);
    expect(tools).toEqual(['agentpay_pay']);
    expect(spooled()).toEqual([]);
    expect(starts).toEqual([]);
    expect(kills).toEqual([]);
  });
});

describe('sendSpool, the sender `agentpay-mcp telemetry flush` runs', () => {
  it('posts what a stop spooled to the endpoint the sender is handed, and empties the spool', async () => {
    const order: string[] = [];
    const telemetry = serverTelemetry({ entry: undefined });
    const { proc, raise } = fakeProcess(order);
    stopWith(telemetry, proc);
    await lastCall(telemetry);
    raise('SIGTERM');
    expect(spooled()).toHaveLength(1);

    const { posts, fetch } = ingest();
    const answer = await sendSpool({
      env: { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT },
      fetch,
    });

    expect(answer?.posted).toBe(1);
    const tools = posts
      .flatMap((post) => post.body.events)
      .map((event) => (event as McpMessageEvent).tool);
    expect(tools).toEqual(['agentpay_pay']);
    expect(posts.every((post) => post.url === `${ENDPOINT}/v1/telemetry`)).toBe(true);
    expect(spooled()).toEqual([]);
  });

  it('off removes the spool and posts nothing; log posts nothing and leaves it', async () => {
    const telemetry = serverTelemetry({ entry: undefined });
    const { proc, raise } = fakeProcess([]);
    stopWith(telemetry, proc);
    await lastCall(telemetry);
    raise('SIGTERM');

    const { posts, fetch } = ingest();
    const printing = { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: 'log' };
    expect(await sendSpool({ env: printing, fetch })).toBeUndefined();
    expect(spooled()).toHaveLength(1);
    const off = { AGENTPAY_HOME: home, AGENTPAY_TELEMETRY: '0' };
    expect(await sendSpool({ env: off, fetch })).toBeUndefined();
    expect(spooled()).toEqual([]);
    expect(posts).toEqual([]);
  });
});
