// The built MCP server (`packages/mcp/dist/bin.js`: build it and the packages it imports first)
// with telemetry on, which holds a listener for SIGTERM, SIGINT and SIGHUP (it spools its queue on
// each, starts the detached sender for it, then dies by it). A tool call that blocks its thread in
// a wait on another process, the read of `AGENTPAY_PASSPHRASE_FD` on a pipe this test holds open
// and never writes, is ended by each of the three all the same, within 2 s, by that signal: the
// wallet takes every listener off for such a wait. Outside a wait the signal is still the
// listener's: the queue spooled, then death by it.
//
// Each run has its own temp HOME and AGENTPAY_HOME, a dead loopback endpoint and no other variable
// of this process. A preloaded module (`--import`) notes each file call on the passphrase's
// descriptor, so the test knows the call is inside its read.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const NOTES_VARIABLE = 'AGENTPAY_SIGNAL_WAIT_NOTES';
/** How soon after its signal a server blocked in a wait must be gone. */
const ENDS_WITHIN_MS = 2_000;
/** How long the server is left in its wait, once it is in it, before the signal. */
const WAIT_MS = 300;
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** The preloaded module: notes each file call on `AGENTPAY_PASSPHRASE_FD`; nothing else. */
const TRIPWIRE = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const notes = process.env.${NOTES_VARIABLE};
const fd = /^\\d+$/.test(process.env.AGENTPAY_PASSPHRASE_FD ?? '')
  ? Number(process.env.AGENTPAY_PASSPHRASE_FD)
  : undefined;
if (notes && fd !== undefined) {
  const append = fs.appendFileSync;
  for (const name of Object.keys(fs)) {
    const original = fs[name];
    if (typeof original !== 'function' || !/^[a-z]/.test(name)) continue;
    const wrapped = function (...args) {
      if (args[0] === fd) append(notes, JSON.stringify({ fs: name, fd }) + '\\n');
      return original.apply(this, args);
    };
    Object.assign(wrapped, original);
    fs[name] = wrapped;
  }
  syncBuiltinESMExports();
}
`;

let root: string;
const children = new Set<ChildProcess>();

beforeAll(() => {
  if (!existsSync(BIN)) {
    throw new Error(`${BIN} is not built: build @agentpay/mcp and the packages it imports first`);
  }
  root = mkdtempSync(join(tmpdir(), 'agentpay-mcp-signal-wait-'));
  writeFileSync(join(root, 'tripwire.mjs'), TRIPWIRE);
});

afterAll(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

/** Resolves once `test` holds, polling every 10 ms; rejects after `ms`. */
async function until(test: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Server {
  child: ChildProcess;
  agentHome: string;
  notes: string;
  /** Every line the server wrote on stdout, parsed. */
  answers: Record<string, unknown>[];
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  send(message: Record<string, unknown>): void;
}

/**
 * The built server over stdio, telemetry on, its stdin held open; with `holdFd`, a pipe on its
 * descriptor 3 (`AGENTPAY_PASSPHRASE_FD`) that this process holds open and never writes.
 */
function serve(label: string, holdFd: boolean): Server {
  const dir = mkdtempSync(join(root, `${label}-`));
  const home = join(dir, 'user');
  mkdirSync(home);
  const agentHome = join(dir, 'agentpay');
  const notes = join(dir, 'notes.ndjson');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    AGENTPAY_HOME: agentHome,
    AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9',
    [NOTES_VARIABLE]: notes,
    ...(holdFd ? { AGENTPAY_PASSPHRASE_FD: '3' } : {}),
  };
  const child = spawn(process.execPath, ['--import', join(root, 'tripwire.mjs'), BIN], {
    env,
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe', ...(holdFd ? (['pipe'] as const) : [])],
  });
  children.add(child);
  const answers: Record<string, unknown>[] = [];
  let pending = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() !== '') answers.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  child.stderr?.on('data', () => {});
  child.stdin?.on('error', () => {});
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return {
    child,
    agentHome,
    notes,
    answers,
    closed,
    send: (message) =>
      void child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
  };
}

/** The MCP handshake, answered. */
async function initialize(server: Server): Promise<void> {
  server.send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'signal-wait-test', version: '1.0.0' },
    },
  });
  await until(() => server.answers.some((answer) => answer.id === 1), 20_000, 'the handshake');
  server.send({ method: 'notifications/initialized' });
}

/** Sends `signal`; answers how the server ended and how long after, or `running` past 2 s. */
async function signalled(
  server: Server,
  signal: NodeJS.Signals,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; after: number | 'running' }> {
  const { child, closed } = server;
  const sentAt = Date.now();
  child.kill(signal);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ENDS_WITHIN_MS);
  });
  const first = await Promise.race([closed, late]);
  clearTimeout(timer);
  const ended = first === 'late' ? (child.kill('SIGKILL'), await closed) : first;
  children.delete(child);
  for (const stream of child.stdio) stream?.destroy();
  return { ...ended, after: first === 'late' ? 'running' : Date.now() - sentAt };
}

/**
 * The files the stop left under the home: in `spool/`, or in `claim/` once the detached sender the
 * stop started has taken them for its post (the dead endpoint puts them back after).
 */
function spooled(agentHome: string): string[] {
  return ['spool', 'claim'].flatMap((name) => {
    const dir = join(agentHome, 'telemetry', name);
    return existsSync(dir) ? readdirSync(dir) : [];
  });
}

describe('the built MCP server, telemetry on, blocked in the passphrase descriptor read', () => {
  it.each(SIGNALS)(
    '%s ends it within 2 s by that signal',
    async (sent) => {
      const server = serve(`fd-${sent}`, true);
      let exited = false;
      void server.closed.then(() => {
        exited = true;
      });
      await initialize(server);
      // A wallet sealed with a passphrase: its call reads the descriptor, which never ends.
      server.send({
        id: 2,
        method: 'tools/call',
        params: { name: 'agentpay_wallet_create', arguments: { name: 'held', chain: 'solana' } },
      });
      await until(
        () =>
          exited ||
          (existsSync(server.notes) && readFileSync(server.notes, 'utf8').includes('"fd":3')),
        20_000,
        'the tool call to read the descriptor',
      );
      expect(exited, 'the server ended before it entered its wait').toBe(false);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
      const ended = await signalled(server, sent);
      expect(ended.after, 'the server outlived its signal by 2 s').not.toBe('running');
      expect(ended.after).toBeLessThan(ENDS_WITHIN_MS);
      expect(ended.signal).toBe(sent);
      expect(ended.code).toBeNull();
      // The call was never answered.
      expect(server.answers.some((answer) => answer.id === 2)).toBe(false);
    },
    30_000,
  );
});

describe('the built MCP server, telemetry on, idle', () => {
  it.each(SIGNALS)(
    '%s outside a wait: the queue spooled, then death by that signal',
    async (sent) => {
      const server = serve(`idle-${sent}`, false);
      await initialize(server);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
      const ended = await signalled(server, sent);
      expect(ended.after).not.toBe('running');
      expect(ended.signal).toBe(sent);
      expect(spooled(server.agentHome).length).toBeGreaterThan(0);
    },
    30_000,
  );
});
