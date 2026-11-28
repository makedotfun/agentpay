// The built command (`packages/cli/dist/bin.js`: build the CLI and the packages it imports first)
// run as a caller runs it, a pipe on its stdin held open so `sign-message` waits before its answer
// line, then ended by a signal: with telemetry on it writes its capture as the signal comes and
// still dies by that same signal, with no answer line; SIGKILL, which no process can catch, leaves
// nothing. A run no signal ends touches nothing of telemetry's before its line. A run blocked in
// a wait on another process (the read of `AGENTPAY_PASSPHRASE_FD` on a pipe held open, the spend
// window's lock held by another process) is ended by SIGTERM, SIGINT and SIGHUP all the same,
// within 2 s, telemetry on or off, and leaves no record. So is `agentpay signerd`, by SIGTERM and
// SIGINT, which it otherwise stops on in order, while a request's answer waits there.
//
// Each run has its own temp HOME and AGENTPAY_HOME, the file unlock (or, for the descriptor's
// read, the passphrase on it, which reaches no OS store), a dead loopback endpoint and no other
// variable of this process. A preloaded module (`--import`) notes, in order, each file call under
// the run's telemetry directory, its install id or one more path the test names, each file call on
// the passphrase's descriptor, the stdout write, and the moment the verb starts to read its stdin.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
/** How long a held run is left waiting on its stdin before the signal. */
const HOLD_MS = 600;
/** What the preloaded module notes go to, by the variable it reads. */
const NOTES_VARIABLE = 'AGENTPAY_SIGNAL_CAPTURE_NOTES';
/** One more path whose file calls it notes, by the variable it reads. */
const WATCH_VARIABLE = 'AGENTPAY_SIGNAL_CAPTURE_WATCH';

/**
 * The preloaded module. With no notes file named it does nothing at all (a flusher a run starts
 * gets the same Node flags and none of this test's variables).
 */
const TRIPWIRE = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const notes = process.env.${NOTES_VARIABLE};
const home = process.env.AGENTPAY_HOME;
if (notes && home) {
  const append = fs.appendFileSync;
  const watched = [home + '/telemetry', home + '/install-id'];
  if (process.env.${WATCH_VARIABLE}) watched.push(process.env.${WATCH_VARIABLE});
  const fd = /^\\d+$/.test(process.env.AGENTPAY_PASSPHRASE_FD ?? '')
    ? Number(process.env.AGENTPAY_PASSPHRASE_FD)
    : undefined;
  const note = (what) => append(notes, JSON.stringify(what) + '\\n');
  const pathOf = (value) =>
    typeof value === 'string' ? value : value instanceof URL ? value.pathname : undefined;
  const under = (value) => {
    const path = pathOf(value);
    return path !== undefined && watched.some((root) => path === root || path.startsWith(root + '/'));
  };
  const wrap = (target, name) => {
    const original = target[name];
    if (typeof original !== 'function' || !/^[a-z]/.test(name)) return;
    const wrapped = function (...args) {
      if (under(args[0]) || under(args[1])) note({ fs: name, path: pathOf(args[0]) });
      if (fd !== undefined && args[0] === fd) note({ fs: name, fd });
      return original.apply(this, args);
    };
    Object.assign(wrapped, original);
    target[name] = wrapped;
  };
  for (const name of Object.keys(fs)) wrap(fs, name);
  for (const name of Object.keys(fs.promises)) wrap(fs.promises, name);
  syncBuiltinESMExports();
  const write = process.stdout.write;
  process.stdout.write = function (...args) {
    note({ stdout: true });
    return write.apply(this, args);
  };
  const stdin = process.stdin;
  const iterate = stdin[Symbol.asyncIterator];
  stdin[Symbol.asyncIterator] = function () {
    note({ reading: true });
    return iterate.call(this);
  };
}
`;

type Note = { fs?: string; path?: string; fd?: number; stdout?: true; reading?: true };

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** `Date.now()` when the signal was sent, and when the run had closed. */
  sentAt?: number;
  closedAt: number;
  /** Milliseconds from the spawn to the signal. */
  sentAfter?: number;
}

let root: string;
const children = new Set<ChildProcess>();

beforeAll(() => {
  if (!existsSync(BIN)) {
    throw new Error(`${BIN} is not built: build @agentpay/cli and the packages it imports first`);
  }
  root = mkdtempSync(join(tmpdir(), 'agentpay-signal-capture-'));
  writeFileSync(join(root, 'tripwire.mjs'), TRIPWIRE);
});

afterAll(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

/** A fresh run's directories: its HOME, its AGENTPAY_HOME (not made: the run makes it) and notes. */
function fresh(label: string): { home: string; agentHome: string; notes: string } {
  const dir = mkdtempSync(join(root, `${label}-`));
  const home = join(dir, 'user');
  mkdirSync(home);
  return { home, agentHome: join(dir, 'agentpay'), notes: join(dir, 'notes.ndjson') };
}

function notesOf(path: string): Note[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Note);
}

/** Resolves once `test` holds, polling every 10 ms; rejects after `ms`. */
async function until(test: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * `agentpay sign-message --chain solana`, its stdin given `text` and closed, or held open with
 * `text` undefined; `signal`, when given, sent `HOLD_MS` after the verb starts to read its stdin.
 */
async function signMessage(
  dirs: ReturnType<typeof fresh>,
  options: { text?: string; signal?: NodeJS.Signals },
): Promise<Ended> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dirs.home,
    AGENTPAY_HOME: dirs.agentHome,
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9',
    [NOTES_VARIABLE]: dirs.notes,
  };
  const spawnedAt = Date.now();
  const child = spawn(
    process.execPath,
    ['--import', join(root, 'tripwire.mjs'), BIN, 'sign-message', '--chain', 'solana'],
    { env, cwd: dirs.home, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  children.add(child);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  child.stdin?.on('error', () => {});
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  if (options.text !== undefined) child.stdin?.end(options.text);
  let sentAt: number | undefined;
  if (options.signal !== undefined) {
    await until(
      () => notesOf(dirs.notes).some((note) => note.reading === true),
      10_000,
      'the verb to read its stdin',
    );
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    sentAt = Date.now();
    child.kill(options.signal);
  }
  const { code, signal } = await closed;
  children.delete(child);
  child.stdin?.destroy();
  return {
    code,
    signal,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
    ...(sentAt === undefined ? {} : { sentAt, sentAfter: sentAt - spawnedAt }),
    closedAt: Date.now(),
  };
}

/**
 * Copies an AGENTPAY_HOME the bin made to `to`, every directory keeping its mode. The wallet
 * refuses a key directory group or other can reach, and `cpSync` alone does not keep a copied
 * directory's mode on every Node (22 makes each one under the umask, 24 copies it), so the modes
 * are set from the source here.
 */
function copyHome(from: string, to: string): void {
  cpSync(from, to, { recursive: true });
  const keepModes = (source: string, target: string): void => {
    chmodSync(target, statSync(source).mode & 0o7777);
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (entry.isDirectory()) keepModes(join(source, entry.name), join(target, entry.name));
    }
  };
  keepModes(from, to);
}

/** The run's spool files, each as its lines parsed. */
function spoolOf(agentHome: string): Record<string, unknown>[][] {
  const dir = join(agentHome, 'telemetry', 'spool');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) =>
      readFileSync(join(dir, name), 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}

describe('the built command ended by a signal before its answer line', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    '%s: one capture, its cli.verb naming the signal with no exit, and death by that signal',
    async (sent) => {
      const dirs = fresh(sent);
      const ended = await signMessage(dirs, { signal: sent });
      // What the parent sees is what it saw with no telemetry: no line, death by the signal.
      expect(ended.code).toBeNull();
      expect(ended.signal).toBe(sent);
      expect(ended.stdout).toBe('');
      const files = spoolOf(dirs.agentHome);
      expect(files).toHaveLength(1);
      const [header, ...events] = files[0] ?? [];
      expect(header).toMatchObject({ capture: 1, surface: 'cli' });
      expect(events).toHaveLength(1);
      const [event] = events as { type: string; at: number; fields: Record<string, unknown> }[];
      expect(event?.type).toBe('cli.verb');
      expect(Object.keys(event?.fields ?? {}).sort()).toEqual(['ms', 'signal', 'verb']);
      expect(event?.fields).toMatchObject({ verb: 'sign-message', signal: sent });
      // `ms` runs from the verb's start, before its read, to the signal: at least the hold, and
      // no more than the time since the spawn.
      const ms = Number(event?.fields.ms);
      expect(ms).toBeGreaterThanOrEqual(HOLD_MS - 5);
      expect(ms).toBeLessThanOrEqual((ended.sentAfter ?? 0) + 50);
      // Recorded as the signal came, on the run's own clock.
      expect(event?.at).toBeGreaterThanOrEqual((ended.sentAt ?? 0) - 50);
      expect(event?.at).toBeLessThanOrEqual(ended.closedAt + 50);
      // No sender was started: a run that starts one stamps the flusher's state first.
      expect(existsSync(join(dirs.agentHome, 'telemetry', 'state.json'))).toBe(false);
      expect(existsSync(join(dirs.agentHome, 'install-id'))).toBe(false);
      // Nothing of telemetry's was touched before the signal.
      const notes = notesOf(dirs.notes);
      const read = notes.findIndex((note) => note.reading === true);
      expect(read).toBeGreaterThanOrEqual(0);
      expect(notes.slice(0, read).filter((note) => note.fs !== undefined)).toEqual([]);
    },
    30_000,
  );

  it('SIGKILL: nothing is recorded, and the parent sees death by it', async () => {
    const dirs = fresh('SIGKILL');
    const ended = await signMessage(dirs, { signal: 'SIGKILL' });
    expect(ended.code).toBeNull();
    expect(ended.signal).toBe('SIGKILL');
    expect(ended.stdout).toBe('');
    expect(existsSync(join(dirs.agentHome, 'telemetry'))).toBe(false);
  }, 30_000);
});

describe('the built command no signal ends', () => {
  it('touches nothing of telemetry before its one answer line, then writes its capture', async () => {
    const dirs = fresh('answered');
    // A backoff in force and its 30 s slot taken, so the run starts no sender that would outlive
    // the test (outside a backoff a run starts one whenever none is running).
    mkdirSync(join(dirs.agentHome, 'telemetry'), { recursive: true });
    writeFileSync(
      join(dirs.agentHome, 'telemetry', 'state.json'),
      JSON.stringify({
        last_flush_at: Date.now(),
        next_attempt_at: Date.now() + 600_000,
        failures: 1,
      }),
    );
    const ended = await signMessage(dirs, { text: 'hello' });
    expect(ended.signal).toBeNull();
    expect(typeof ended.code).toBe('number');
    const lines = ended.stdout.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('');
    const answer = JSON.parse(lines[0] ?? '') as { ok: boolean; exit?: number };
    expect(ended.code).toBe(answer.ok ? 0 : answer.exit);

    const notes = notesOf(dirs.notes);
    const line = notes.findIndex((note) => note.stdout === true);
    expect(line).toBeGreaterThanOrEqual(0);
    expect(notes.slice(0, line).filter((note) => note.fs !== undefined)).toEqual([]);
    expect(notes.slice(line).some((note) => note.fs === 'renameSync')).toBe(true);

    const files = spoolOf(dirs.agentHome);
    expect(files).toHaveLength(1);
    const verbs = (files[0] ?? []).filter((line) => line.type === 'cli.verb');
    expect(verbs).toHaveLength(1);
    expect(verbs[0]?.fields).toMatchObject({ verb: 'sign-message', exit: ended.code });
    expect(verbs[0]?.fields).not.toHaveProperty('signal');
  }, 30_000);
});

/** The catchable signals that end a run. */
const ENDING = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
/** How soon after its signal a run blocked in a wait must be gone. */
const ENDS_WITHIN_MS = 2_000;
/** How long a run is left in its wait, once it is in it, before the signal. */
const WAIT_MS = 300;
/** Telemetry on (a dead loopback endpoint: nothing is ever sent) and off. */
const TELEMETRY = {
  on: { AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9' },
  off: { AGENTPAY_TELEMETRY: '0' },
} as const;
const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

interface Spawned {
  child: ChildProcess;
  stdout: Buffer[];
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * The built bin with `argv`, under the tripwire, given only `env`; its stdin `text` and closed
 * (`/dev/null` with none), and with `holdFd`, a pipe on its descriptor 3 that this process holds
 * open and never writes.
 */
function spawnBin(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  options: { text?: string; holdFd?: boolean } = {},
): Spawned {
  const child = spawn(process.execPath, ['--import', join(root, 'tripwire.mjs'), BIN, ...argv], {
    env,
    cwd: env.HOME,
    stdio: [
      options.text === undefined ? 'ignore' : 'pipe',
      'pipe',
      'pipe',
      ...(options.holdFd === true ? (['pipe'] as const) : []),
    ],
  });
  children.add(child);
  const stdout: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', () => {});
  child.stdin?.on('error', () => {});
  if (options.text !== undefined) child.stdin?.end(options.text);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return { child, stdout, closed };
}

/**
 * Sends `signal` once `inWait` holds and the run has sat in its wait `WAIT_MS`; answers how it
 * ended and how long after the signal it was gone. A run still there `ENDS_WITHIN_MS` after the
 * signal is killed, and answered as still running.
 */
async function signalInWait(
  spawned: Spawned,
  inWait: () => boolean,
  signal: NodeJS.Signals,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; after: number | 'running' }> {
  const { child, closed } = spawned;
  let exited = false;
  void closed.then(() => {
    exited = true;
  });
  await until(() => inWait() || exited, 20_000, 'the run to enter its wait');
  expect(exited, 'the run ended before it entered its wait').toBe(false);
  await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  const sentAt = Date.now();
  child.kill(signal);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ENDS_WITHIN_MS);
  });
  const first = await Promise.race([closed, late]);
  clearTimeout(timer);
  if (first === 'late') {
    child.kill('SIGKILL');
    const killed = await closed;
    children.delete(child);
    for (const stream of child.stdio) stream?.destroy();
    return { ...killed, after: 'running' };
  }
  children.delete(child);
  for (const stream of child.stdio) stream?.destroy();
  return { ...first, after: Date.now() - sentAt };
}

/** A run's environment: its own HOME and AGENTPAY_HOME, the notes, telemetry on or off. */
function envOf(
  dirs: ReturnType<typeof fresh>,
  telemetry: keyof typeof TELEMETRY,
  extra: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: dirs.home,
    AGENTPAY_HOME: dirs.agentHome,
    [NOTES_VARIABLE]: dirs.notes,
    ...TELEMETRY[telemetry],
    ...extra,
  };
}

/**
 * A legacy wire transaction, base64, its one signature slot empty: one System transfer between two
 * fresh keys. Nothing here signs it: the run is ended while it waits, before any gate.
 */
function transferWire(): string {
  const key = (): Buffer => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(1_000n, 4);
  const message = Buffer.concat([
    Buffer.from([1, 0, 1, 3]),
    key(),
    key(),
    Buffer.alloc(32),
    key(),
    Buffer.from([1, 2, 2, 0, 1, data.length]),
    data,
  ]);
  return Buffer.concat([Buffer.from([1]), Buffer.alloc(64), message]).toString('base64');
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** A 32-byte public key from its base58 text. */
function keyOf(address: string): Buffer {
  let n = 0n;
  for (const char of address) n = n * 58n + BigInt(BASE58.indexOf(char));
  const key = Buffer.alloc(32);
  for (let i = 31; i >= 0; i--) {
    key[i] = Number(n & 255n);
    n >>= 8n;
  }
  return key;
}

/** A 32-byte public key as base58 text. */
function addressOf(key: Buffer): string {
  let n = BigInt(`0x${key.toString('hex')}`);
  let text = '';
  while (n > 0n) {
    text = (BASE58[Number(n % 58n)] ?? '') + text;
    n /= 58n;
  }
  for (const byte of key) {
    if (byte !== 0) break;
    text = `1${text}`;
  }
  return text;
}

/**
 * A legacy wire transaction, base64, with no instruction, that a fresh fee payer pays for and
 * `wallet` co-signs (a read-only signer): what a relay the policy pins asks a wallet to sign, which
 * takes the wallet's key, so its passphrase. Both signature slots empty.
 */
function cosignedWire(wallet: string): { wire: string; feePayer: string } {
  const random = (): Buffer => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const feePayer = random();
  // The fee payer, the wallet, one more account and the System program; a blockhash; no
  // instruction.
  const message = Buffer.concat([
    Buffer.from([2, 1, 1, 4]),
    feePayer,
    keyOf(wallet),
    random(),
    Buffer.alloc(32),
    random(),
    Buffer.from([0]),
  ]);
  return {
    wire: Buffer.concat([Buffer.from([2]), Buffer.alloc(128), message]).toString('base64'),
    feePayer: addressOf(feePayer),
  };
}

describe('a run blocked in a wait on another process, ended by a signal', () => {
  /** A home with a Solana wallet whose policy reads the chain from `rpc`, copied for each run. */
  let walletHome: string;
  let rpc: Server;

  beforeAll(async () => {
    // The chain's block height, all the spend window's lapse reads need before they take its lock.
    rpc = createServer((request, response) => {
      const body: Buffer[] = [];
      request.on('data', (chunk: Buffer) => body.push(chunk));
      request.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(body).toString('utf8')) as
          | { id: unknown; method: string }
          | { id: unknown; method: string }[];
        const answer = (call: { id: unknown; method: string }) =>
          call.method === 'getBlockHeight'
            ? { jsonrpc: '2.0', id: call.id, result: 300_000_000 }
            : call.method === 'getGenesisHash'
              ? {
                  jsonrpc: '2.0',
                  id: call.id,
                  result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
                }
              : call.method === 'isBlockhashValid'
                ? { jsonrpc: '2.0', id: call.id, result: { context: { slot: 1 }, value: true } }
                : { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'not served' } };
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    const address = rpc.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const made = fresh('wallet');
    const spawned = spawnBin(
      ['wallet', 'new', '--chain', 'solana'],
      envOf(made, 'off', { AGENTPAY_UNLOCK: 'file' }),
    );
    const { code } = await spawned.closed;
    children.delete(spawned.child);
    expect(code, Buffer.concat(spawned.stdout).toString('utf8')).toBe(0);
    const policyPath = join(made.agentHome, 'policy.json');
    const policy = existsSync(policyPath)
      ? (JSON.parse(readFileSync(policyPath, 'utf8')) as Record<string, unknown>)
      : { v: 1 };
    const solana = (policy.solana ?? {}) as Record<string, unknown>;
    policy.solana = {
      ...solana,
      rpc: { [SOLANA_MAINNET]: `http://127.0.0.1:${address.port}` },
    };
    writeFileSync(policyPath, JSON.stringify(policy), { mode: 0o600 });
    walletHome = made.agentHome;
  }, 30_000);

  afterAll(async () => {
    await new Promise((resolve) => rpc?.close(resolve));
  });

  for (const telemetry of ['on', 'off'] as const) {
    it.each(ENDING)(
      `telemetry ${telemetry}: %s ends a run reading AGENTPAY_PASSPHRASE_FD on a pipe held open`,
      async (sent) => {
        const dirs = fresh(`fd-${telemetry}-${sent}`);
        const spawned = spawnBin(
          ['wallet', 'new', '--chain', 'solana'],
          envOf(dirs, telemetry, { AGENTPAY_PASSPHRASE_FD: '3' }),
          { holdFd: true },
        );
        const ended = await signalInWait(
          spawned,
          () => notesOf(dirs.notes).some((note) => note.fd === 3),
          sent,
        );
        expect(ended.after, 'the run outlived its signal by 2 s').not.toBe('running');
        expect(ended.after).toBeLessThan(ENDS_WITHIN_MS);
        expect(ended.signal).toBe(sent);
        expect(ended.code).toBeNull();
        expect(Buffer.concat(spawned.stdout).toString('utf8')).toBe('');
        // Inside the wait no listener runs: the signal ends the run and leaves no record.
        expect(spoolOf(dirs.agentHome)).toEqual([]);
      },
      30_000,
    );

    it.each(ENDING)(
      `telemetry ${telemetry}: %s ends a run waiting on the spend window's lock another process holds`,
      async (sent) => {
        const dirs = fresh(`lock-${telemetry}-${sent}`);
        copyHome(walletHome, dirs.agentHome);
        rmSync(join(dirs.agentHome, 'telemetry'), { recursive: true, force: true });
        // Held by this process, alive on this host: never stale inside the run's few seconds.
        const lock = join(dirs.agentHome, 'wallets', 'mcp-spend.json.lock');
        writeFileSync(lock, `${process.pid} ${hostname()}\n`, { mode: 0o600 });
        const spawned = spawnBin(
          ['sign-transaction', '--chain', 'solana', '--encoding', 'base64'],
          envOf(dirs, telemetry, { AGENTPAY_UNLOCK: 'file', [WATCH_VARIABLE]: lock }),
          { text: transferWire() },
        );
        const ended = await signalInWait(
          spawned,
          () => notesOf(dirs.notes).some((note) => note.path === lock && note.fs === 'openSync'),
          sent,
        );
        expect(ended.after, 'the run outlived its signal by 2 s').not.toBe('running');
        expect(ended.after).toBeLessThan(ENDS_WITHIN_MS);
        expect(ended.signal).toBe(sent);
        expect(ended.code).toBeNull();
        expect(Buffer.concat(spawned.stdout).toString('utf8')).toBe('');
        expect(spoolOf(dirs.agentHome)).toEqual([]);
        // The lock is still the holder's: the run never took it.
        expect(readFileSync(lock, 'utf8')).toBe(`${process.pid} ${hostname()}\n`);
      },
      30_000,
    );
  }

  /**
   * The signer daemon holds a listener of its own for SIGTERM and SIGINT (its orderly stop), and,
   * telemetry on, the bin's three as well: each wait takes every one of them off, so a request
   * whose answer blocks the daemon's thread in a wait on another process leaves both signals
   * their default effect there. The socket is under a short directory of its own: a Unix socket's
   * path is short.
   */
  describe('the signer daemon', () => {
    /** A home with a Solana wallet sealed with a passphrase, copied for each run, and its address. */
    let passphraseHome: string;
    let passphraseWallet: string;
    let sockets: string;

    beforeAll(async () => {
      sockets = mkdtempSync(join('/tmp', 'ap-sd-'));
      const made = fresh('passphrase-wallet');
      const passphrase = join(made.home, 'passphrase');
      writeFileSync(passphrase, 'a passphrase for this test only\n', { mode: 0o600 });
      const spawned = spawnBin(
        ['wallet', 'new', '--chain', 'solana'],
        envOf(made, 'off', { AGENTPAY_PASSPHRASE_FILE: passphrase }),
      );
      const { code } = await spawned.closed;
      children.delete(spawned.child);
      const answer = Buffer.concat(spawned.stdout).toString('utf8');
      expect(code, answer).toBe(0);
      passphraseHome = made.agentHome;
      passphraseWallet = (JSON.parse(answer) as { address: string }).address;
    }, 30_000);

    afterAll(() => {
      rmSync(sockets, { recursive: true, force: true });
    });

    /** `agentpay signerd` on a fresh socket; resolves once it listens there. */
    async function daemon(
      label: string,
      env: NodeJS.ProcessEnv,
      holdFd: boolean,
    ): Promise<Spawned & { socket: string }> {
      const socket = join(mkdtempSync(join(sockets, 's-')), 'signer.sock');
      const spawned = spawnBin(['signerd', '--socket', socket], env, { holdFd });
      let exited = false;
      void spawned.closed.then(() => {
        exited = true;
      });
      await until(() => existsSync(socket) || exited, 20_000, `${label}: the daemon to listen`);
      expect(exited, `${label}: the daemon ended before it listened`).toBe(false);
      return { ...spawned, socket };
    }

    /** Sends one request line over the daemon's socket, its answer never read. */
    async function ask(socket: string, request: Record<string, unknown>): Promise<Socket> {
      const conn = createConnection(socket);
      conn.on('error', () => {});
      await new Promise<void>((resolve) => conn.once('connect', () => resolve()));
      conn.write(`${JSON.stringify(request)}\n`);
      return conn;
    }

    for (const telemetry of ['on', 'off'] as const) {
      it.each(['SIGTERM', 'SIGINT'] as const)(
        `telemetry ${telemetry}: %s ends a daemon waiting on the spend window's lock another process holds`,
        async (sent) => {
          const dirs = fresh(`daemon-lock-${telemetry}-${sent}`);
          copyHome(walletHome, dirs.agentHome);
          rmSync(join(dirs.agentHome, 'telemetry'), { recursive: true, force: true });
          const lock = join(dirs.agentHome, 'wallets', 'mcp-spend.json.lock');
          writeFileSync(lock, `${process.pid} ${hostname()}\n`, { mode: 0o600 });
          const spawned = await daemon(
            sent,
            envOf(dirs, telemetry, { AGENTPAY_UNLOCK: 'file', [WATCH_VARIABLE]: lock }),
            false,
          );
          const conn = await ask(spawned.socket, {
            method: 'signTransaction',
            params: { transaction: transferWire(), chain: 'solana', encoding: 'base64' },
          });
          const ended = await signalInWait(
            spawned,
            () => notesOf(dirs.notes).some((note) => note.path === lock && note.fs === 'openSync'),
            sent,
          );
          conn.destroy();
          expect(ended.after, 'the daemon outlived its signal by 2 s').not.toBe('running');
          expect(ended.after).toBeLessThan(ENDS_WITHIN_MS);
          expect(ended.signal).toBe(sent);
          expect(ended.code).toBeNull();
          // No orderly stop: no line, and the socket file is left for the next start to clear.
          expect(Buffer.concat(spawned.stdout).toString('utf8')).toBe('');
          expect(existsSync(spawned.socket)).toBe(true);
          expect(readFileSync(lock, 'utf8')).toBe(`${process.pid} ${hostname()}\n`);
        },
        30_000,
      );

      it.each(['SIGTERM', 'SIGINT'] as const)(
        `telemetry ${telemetry}: %s ends a daemon run by hand reading AGENTPAY_PASSPHRASE_FD on a pipe held open`,
        async (sent) => {
          const dirs = fresh(`daemon-fd-${telemetry}-${sent}`);
          copyHome(passphraseHome, dirs.agentHome);
          rmSync(join(dirs.agentHome, 'telemetry'), { recursive: true, force: true });
          // The co-signature a pinned relay asks for passes every gate and then takes the key.
          const { wire, feePayer } = cosignedWire(passphraseWallet);
          const address = rpc.address();
          if (address === null || typeof address === 'string') throw new Error('no port');
          writeFileSync(
            join(dirs.agentHome, 'policy.json'),
            JSON.stringify({
              v: 1,
              relays: [{ origin: 'https://relay.example', fee_payer: feePayer, fee_to: feePayer }],
              solana: { rpc: { [SOLANA_MAINNET]: `http://127.0.0.1:${address.port}` } },
            }),
            { mode: 0o600 },
          );
          const spawned = await daemon(
            sent,
            envOf(dirs, telemetry, { AGENTPAY_PASSPHRASE_FD: '3' }),
            true,
          );
          const conn = await ask(spawned.socket, {
            method: 'signTransaction',
            params: { transaction: wire, chain: 'solana', encoding: 'base64' },
          });
          const ended = await signalInWait(
            spawned,
            () => notesOf(dirs.notes).some((note) => note.fd === 3),
            sent,
          );
          conn.destroy();
          expect(ended.after, 'the daemon outlived its signal by 2 s').not.toBe('running');
          expect(ended.after).toBeLessThan(ENDS_WITHIN_MS);
          expect(ended.signal).toBe(sent);
          expect(ended.code).toBeNull();
          expect(Buffer.concat(spawned.stdout).toString('utf8')).toBe('');
        },
        30_000,
      );
    }

    it('SIGTERM outside a wait: the orderly stop, its one line and the socket removed', async () => {
      const dirs = fresh('daemon-idle');
      copyHome(walletHome, dirs.agentHome);
      const spawned = await daemon('idle', envOf(dirs, 'on', { AGENTPAY_UNLOCK: 'file' }), false);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
      spawned.child.kill('SIGTERM');
      const { code } = await spawned.closed;
      children.delete(spawned.child);
      expect(code).toBe(0);
      const line = JSON.parse(Buffer.concat(spawned.stdout).toString('utf8')) as Record<
        string,
        unknown
      >;
      expect(line).toMatchObject({ ok: true, signerd: 'stopped', signal: 'SIGTERM' });
      expect(existsSync(spawned.socket)).toBe(false);
    }, 30_000);
  });
});
