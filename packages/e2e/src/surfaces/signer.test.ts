// The signer surface: the built `agentpay` bin (packages/cli/dist/bin.js) and the MCP server's
// signer tools, run offline as hidden children under the net tripwire, the way another program
// runs them. Every home is a temp AGENTPAY_HOME outside the repo (the vault refuses a git
// worktree) on the file unlock tier, with a temp HOME: nothing reaches the developer's keychain or
// key files. The chain is a loopback JSON-RPC stub (lib/rpc-stub.ts) answering from each fixture's
// own reader; a loopback site serves rails files, an x402 payee on Base and one on Solana.
//
// Rows: the bin's frame (bare, --help, --version, a long stderr note read whole); `wallet new` and
// `address`; an import of each key form and a retired source; `rails add` by origin and by file,
// and a local make.fun file not signed by the key agentpay ships for it refused (exit 2 `usage`);
// Make.fun's rails from a local server the owner lists as make.fun's stand-in (only a loopback
// site may stand in for a built-in publisher), pinned by the first signature; every Make.fun text
// with its exit; the proxy cases and the Make.fun matrix
// with exits 0, 4, 5, 6, 7 and 8; every signed wire verified with kit, its other slots untouched;
// a legacy `<name>.key` sealed in place by the bin and paid from by the MCP server started
// afterwards; the same sign calls through the MCP server over stdio answering the same rail,
// effects and exit; `send` and `pay` refusals
// (`insufficient_funds` naming the address to fund, `payee_unreachable`); `scan` finding a sealed
// wallet's key; no encoding of any key used in any stdout, stderr, run-dir or home file;
// humanTouches == 0; net.json loopback only. Everything lands in signer.json; the temp homes are
// removed at the end.
//
// Later rows: a held transaction approved by intent (the built bin with no terminal refuses the
// owner's step; the owner approves at a terminal in its own process, through the CLI's run()), a
// fresh quote then signed once and the next held anew; the MCP server's built bin with telemetry
// on to a loopback sink (AGENTPAY_TELEMETRY_ENDPOINT), sent each of the ten encodings of a held
// key as a tool argument, every one arriving masked in a v2 `mcp.message`; `scan` over the run
// directory clean for every vault, and over a planted file naming it; and `agentpay signerd` on a
// temp socket as the same user (signer-signerd.log), started with budget and RPC variables it
// drops: a client whose home is empty signs through it as tier separate-principal, the signer's
// own caps hold (a loop under the per-transaction cap stops at the day cap), a held text is
// approved only by the owner in its own process, the owner's verbs are refused on the client, and
// `scan` sends the bytes of a file in the client's home, never its path.
//
// The telemetry rows. Every home runs with AGENTPAY_TELEMETRY=0 but these, and each of these
// names its endpoint on loopback: the same six runs (address, a signing sign-message, a signing
// sign-transaction, a refused one, a held one, an unknown verb) in homes sealed with one key and
// one policy answer the same stdout and exit with telemetry off, on to a sink, on to a closed
// port, on to an endpoint that takes the body and never answers, and in log mode (a held line
// past its approval id and its home's policy path, each the home's own); every body the
// sinks received is a schema-valid v2 batch holding no address, wire, text or RPC URL; the dead
// endpoints' spools are kept, 0600, and counted; `agentpay signerd` reports a client's signature
// as its own `wallet.op` while the client sends only a `cli.verb`, spooled as a raw capture
// (no install id, no id) unchecked and unscreened, completed, checked, screened and marked by its
// flusher through the daemon's scan, and kept unmarked while the daemon is down; the MCP server
// stopped at once after a call, as a client stops it (stdin ended, SIGTERM after a grace), keeps
// that call at the sink or in its spool, and one
// stopped by SIGTERM alone writes the queued call to its spool and still dies by SIGTERM. A run
// that starts the detached flusher is followed until the flusher lets go of its lock, and each row
// ends with its own `telemetry flush`: no flusher outlives the surface, and each one runs under
// the tripwire (`--import` rides its execArgv).
//
// The bin is the caller, whose environment only narrows: its AGENTPAY_SOLANA_RPC_URL is used only
// when the owner's policy lists it. The surface acts as each temp home's owner and lists the
// stub's URL under `rpc` in every home's policy.json (`ownerRpc`); one row proves the rule from
// outside: an override the policy does not list is exit 2 `usage`, naming the `rpc` field and no
// URL. Each home's owner also names the stub as its own `solana.rpc` (`ownerSolanaRpc`): the
// reads that free a lapsed spend (the finalized slot before each signature, the sweep) ask only
// an RPC the owner chose, never the caller's override, and with none named they would ask the
// public endpoint.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COMMANDS, run as runCli, usage } from '@agentpay/cli/cli';
import { ADDR } from '@agentpay/core';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  parseLine,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
  type Verb,
} from '@agentpay/solana/contract';
import {
  fakeReader,
  fixtureKeys,
  type GateCase,
  moreCases,
  PROXY_RAILS_ID,
  proxyCases,
  proxyRails,
} from '@agentpay/solana/fixtures';
import {
  claimForward,
  claimHousePaid,
  claimV0,
  entryFeeExtraInstruction,
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  entryFeeWrongMemo,
  MAKEFUN_CHAIN,
  type MakefunKeys,
  type MakefunReaderOptions,
  type MakefunTexts,
  type MakefunTransaction,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunTexts,
  makefunWorld,
  submitProposal,
  testRails,
  trade,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader, GatePolicy } from '@agentpay/solana/gate';
import { encodingsOf, type KeyEncoding, parseSolanaKey } from '@agentpay/solana/keys';
import {
  encodeRailsPayload,
  MAKE_FUN_RAILS_KEY,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  type Address,
  generateKeyPairSigner,
  getBase58Encoder,
  getBase64Encoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  type KeyPairSigner,
  type SignatureBytes,
  verifySignature,
} from '@solana/kit';
import { getAddress, type Hex, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { humanTouchCounter } from '../invariants/human-touch.ts';
import { childEnv, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { freePort } from '../lib/net.ts';
import { isLoopbackHost, writeNet } from '../lib/net-log.ts';
import { type RpcStub, startRpcStub } from '../lib/rpc-stub.ts';
import { runDir } from '../lib/run-dir.ts';
import { killTree, PIDS_FILE, type PidRecord, processTable } from '../lib/spawn.ts';
import { type RootSweep, SWEEP_CHUNK_BYTES, sweepFiles } from '../lib/sweep-files.ts';

const SURFACE = 'signer';
const BIN = join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');
const MCP_BIN = join(REPO_ROOT, 'packages', 'mcp', 'dist', 'bin.js');
/** The built telemetry schema: what a posted batch is checked against (`checkBatch`). */
const TELEMETRY_SCHEMA = join(REPO_ROOT, 'packages', 'telemetry', 'dist', 'schema.js');
/** The built telemetry post: the mark a stand-in ingest sets on its answers. */
const TELEMETRY_POST = join(REPO_ROOT, 'packages', 'telemetry', 'dist', 'post.js');
const TRIPWIRE = fileURLToPath(new URL('../lib/net-tripwire.ts', import.meta.url));
const BIN_LOG = 'signer-bin.log';
const MCP_LOG = 'signer-mcp-server.log';
const SIGNERD_LOG = 'signer-signerd.log';
/** What telemetry writes where it masked a held key (`@agentpay/telemetry/mask`'s REDACTED). */
const REDACTED = '[redacted]';
/**
 * How long a row waits for the telemetry sink, a flusher or the daemon's socket: past a long-lived
 * process's 10 s posting timer, and past a flusher's 5 s wait on an endpoint that never answers.
 */
const WAIT_MS = 30_000;
/** What `log` mode prints before each payload, on standard error. */
const TELEMETRY_LOG_PREFIX = 'agentpay telemetry: ';
/** A verb no agentpay has: its run records `cli.verb` as `unknown`, nothing of its argv. */
const UNKNOWN_VERB = 'frobnicate';
const CLI_VERSION = (
  JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8')) as {
    version: string;
  }
).version;
/** One bin run's deadline: a vault open stretches its secret with scrypt. */
const BIN_TIMEOUT_MS = 60_000;
const TOOL_TIMEOUT_MS = 60_000;
const QUIT_GRACE_MS = 3_000;
const USDC = 1_000_000n;
/** The rails id a loopback site publishes under: its hostname. */
const LOOPBACK_ID = '127.0.0.1';
const PAYEE_PATH = '/v1/echo';
/** The x402 payee's exact price: 0.01 USDC. */
const PAYEE_PRICE = 10_000n;
const PAYEE_RECEIVER = getAddress('0x00000000000000000000000000000000000000b0');
/** The Solana payee's path and its price: 0.25 USDC. */
const SOLANA_PAYEE_PATH = '/v1/report';
const SOLANA_PRICE = 250_000n;

// biome-ignore lint/suspicious/noExplicitAny: a parsed line is narrowed by the assertions
type Line = Record<string, any>;

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/** The caller's env without its AGENTPAY_* settings (a dev's real home or key), e2e markers kept. */
function inheritedEnv(): NodeJS.ProcessEnv {
  const markers: readonly string[] = Object.values(E2E_ENV);
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTPAY_') || markers.includes(k)),
  );
}

function recordPid(run: string, pid: number, label: string, log: string, command: string): void {
  const rec: PidRecord = { pid, label, surface: SURFACE, log, startedAt: Date.now(), command };
  appendFileSync(join(run, PIDS_FILE), `${JSON.stringify(rec)}\n`);
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The bin

interface Home {
  label: string;
  dir: string;
  env: NodeJS.ProcessEnv;
}

interface Ran {
  home: string;
  argv: string[];
  exit: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/**
 * `node --import <tripwire> packages/cli/dist/bin.js <argv>` as a hidden child: its own process
 * group, recorded in pids.jsonl, stdin written whole then closed, stdout and stderr read to their
 * ends, everything appended to `<run>/signer-bin.log`.
 */
async function agentpay(
  home: Home,
  argv: string[],
  stdin?: string | Uint8Array,
  cwd: string = root,
): Promise<Ran> {
  const args = ['--import', TRIPWIRE, BIN, ...argv];
  const started = Date.now();
  const logPath = join(run, BIN_LOG);
  const shown = `agentpay ${argv.join(' ')}`;
  appendFileSync(logPath, `[spawn ${new Date(started).toISOString()}] ${home.label}: ${shown}\n`);
  const child = spawn(process.execPath, args, {
    cwd,
    env: home.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const pid = child.pid;
  assert.ok(pid, 'the bin spawned without a pid');
  recordPid(run, pid, 'agentpay', logPath, [process.execPath, ...args].join(' '));
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  child.stdin?.on('error', () => {});
  child.stdin?.end(stdin === undefined ? undefined : Buffer.from(stdin));
  const timer = setTimeout(() => void killTree(pid, { graceMs: 1_000 }), BIN_TIMEOUT_MS);
  const { code, signal } = await closed;
  clearTimeout(timer);
  const ran: Ran = {
    home: home.label,
    argv,
    exit: code,
    signal,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
    ms: Date.now() - started,
  };
  appendFileSync(
    logPath,
    `${ran.stdout}${ran.stderr === '' ? '' : `[stderr]\n${ran.stderr}\n`}` +
      `[exit ${new Date().toISOString()}] ${home.label}: ${shown}: code ${code} signal ${signal}\n`,
  );
  record.bin.push(ran);
  return ran;
}

/** The one stdout line, parsed: exactly one line, newline-terminated. */
function lineOf(ran: Ran): Line {
  const parts = ran.stdout.split('\n');
  assert.equal(
    parts.length,
    2,
    `agentpay ${ran.argv.join(' ')} wrote ${parts.length - 1} lines: ${ran.stdout}${ran.stderr}`,
  );
  assert.equal(parts[1], '', 'the one line does not end in a newline');
  return JSON.parse(parts[0] ?? '') as Line;
}

/**
 * The line, with the exit it must carry (and the rule, for a refusal); a contract verb's line is
 * parsed by the contract's own `parseLine`, any other's refusal by its failure schema.
 */
function answered(ran: Ran, exit: number, rule?: string, verb?: Verb): Line {
  const line = lineOf(ran);
  assert.equal(ran.exit, exit, `agentpay ${ran.argv.join(' ')}: ${ran.stdout}${ran.stderr}`);
  if (verb !== undefined) parseLine(verb, ran.stdout.trimEnd());
  if (exit === 0) {
    assert.equal(line.ok, true);
    return line;
  }
  const failure: FailureAnswer = FailureAnswerSchema.parse(line);
  assert.equal(failure.exit, exit);
  if (rule !== undefined) assert.equal(failure.rule, rule, failure.why);
  return line;
}

/**
 * The owner's act, in the owner's own process (an act that widens what the wallet signs needs the
 * owner at a terminal): `agentpay <argv>` through the CLI's own `run()` over `home`, at a terminal
 * where the owner types `typed`. The built bin is never given one: with no terminal it refuses
 * every such verb, which the rows prove from outside.
 */
async function asOwner(home: Home, argv: string[], typed: string): Promise<Ran> {
  const started = Date.now();
  let stdout = '';
  let stderr = '';
  const exit = await runCli(argv, {
    stdin: {
      isTTY: true,
      async *[Symbol.asyncIterator]() {
        yield `${typed}\n`;
      },
    },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: home.env,
    cwd: root,
  });
  const ran: Ran = {
    home: `${home.label} (the owner at a terminal, in process)`,
    argv,
    exit,
    signal: null,
    stdout,
    stderr,
    ms: Date.now() - started,
  };
  appendFileSync(
    join(run, BIN_LOG),
    `[owner ${new Date(started).toISOString()}] ${ran.home}: agentpay ${argv.join(' ')}\n` +
      `${stdout}${stderr === '' ? '' : `[stderr]\n${stderr}\n`}[exit] code ${exit}\n`,
  );
  record.bin.push(ran);
  return ran;
}

/** Polls `probe` every 100 ms until it answers something, or fails naming `what`. */
async function waitFor<T>(what: string, probe: () => T | null | undefined): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const found = probe();
    if (found !== null && found !== undefined) return found;
    assert.ok(Date.now() < deadline, `timed out after ${WAIT_MS}ms waiting for ${what}`);
    await sleep(100);
  }
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The MCP server

type Direction = 'client→server' | 'server→client';

interface Logged {
  at: string;
  server: string;
  dir: Direction;
  message: JSONRPCMessage;
}

/**
 * The MCP stdio client transport over a hidden child (mcp.test.ts's): own process group, the pid
 * in pids.jsonl, stderr in `<run>/signer-mcp-server.log`, the group killed when this process exits.
 */
class HiddenStdio implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  child: ChildProcess | null = null;
  private readonly label: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly options: StdioOptions;
  private readonly buffer = new ReadBuffer();

  constructor(label: string, env: NodeJS.ProcessEnv, options: StdioOptions = {}) {
    this.label = label;
    this.env = env;
    this.options = options;
  }

  async start(): Promise<void> {
    const logPath = join(run, MCP_LOG);
    const args = ['--import', TRIPWIRE, this.options.entry ?? MCP_BIN];
    const command = [process.execPath, ...args].join(' ');
    appendFileSync(logPath, `[spawn ${new Date().toISOString()}] ${this.label}: ${command}\n`);
    const fd = openSync(logPath, 'a');
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: root,
        env: this.env,
        detached: true,
        stdio: ['pipe', 'pipe', fd],
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } finally {
      closeSync(fd);
    }
    const pid = child.pid;
    assert.ok(pid, 'agentpay-mcp spawned without a pid');
    recordPid(run, pid, this.label, logPath, command);
    const reap = (): void => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    process.once('exit', reap);
    child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      this.drain();
    });
    child.stdin?.on('error', (error) => this.onerror?.(error));
    child.on('error', (error) => this.onerror?.(error));
    child.once('exit', (code, signal) => {
      process.off('exit', reap);
      appendFileSync(
        logPath,
        `[exit ${new Date().toISOString()}] ${this.label}: pid ${pid} code ${code} signal ${signal}\n`,
      );
      this.onclose?.();
    });
    this.child = child;
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin?.writable) return Promise.reject(new Error('agentpay-mcp is not running'));
    this.note('client→server', message);
    return new Promise((resolve) => {
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', () => resolve());
    });
  }

  /** End stdin and let the server quit; a server still up after QUIT_GRACE_MS is killed. */
  async close(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.stdin?.end();
    const quit = await Promise.race([
      exited.then(() => true),
      sleep(QUIT_GRACE_MS).then(() => false),
    ]);
    if (!quit && child.pid) await killTree(child.pid, { graceMs: 2_000 });
    await exited;
  }

  private drain(): void {
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.buffer.readMessage();
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (!message) return;
      this.note('server→client', message);
      this.onmessage?.(message);
    }
  }

  private note(dir: Direction, message: JSONRPCMessage): void {
    const withhold = this.options.withhold;
    const kept = dir === 'client→server' && withhold ? withhold(message) : message;
    record.mcp.push({ at: new Date().toISOString(), server: this.label, dir, message: kept });
  }
}

interface StdioOptions {
  /** The script the server runs: default the built agentpay-mcp bin. */
  entry?: string;
  /** What signer.json keeps of a message the client sent, when not the message itself. */
  withhold?: (message: JSONRPCMessage) => JSONRPCMessage;
}

interface Mcp {
  client: Client;
  transport: HiddenStdio;
}

const servers: Mcp[] = [];

async function startMcp(label: string, home: Home, options: StdioOptions = {}): Promise<Mcp> {
  const transport = new HiddenStdio(label, home.env, options);
  const client = new Client({ name: 'agentpay-e2e-signer', version: '0.0.0' });
  await client.connect(transport, { timeout: TOOL_TIMEOUT_MS });
  const mcp = { client, transport };
  servers.push(mcp);
  return mcp;
}

async function stopMcp(mcp: Mcp): Promise<void> {
  await mcp.client.close().catch(() => {});
  await mcp.transport.close();
}

/** A tool's JSON body and whether the server answered it as a tool error. */
async function tool(
  mcp: Mcp,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; body: Line }> {
  const res = await mcp.client.callTool({ name, arguments: args }, undefined, {
    timeout: TOOL_TIMEOUT_MS,
  });
  const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === 'text')?.text;
  assert.ok(text !== undefined, `${name} returned no text content: ${json(res)}`);
  return { isError: res.isError === true, body: JSON.parse(text) as Line };
}

/** The MCP signer tool answers what the bin answered: the same exit and rule, or rail and effects. */
function sameAnswer(name: string, viaMcp: { isError: boolean; body: Line }, viaBin: Line): void {
  assert.equal(viaMcp.isError, viaBin.ok !== true, `${name}: ${json(viaMcp.body)}`);
  if (viaBin.ok === true) {
    for (const key of ['rail', 'effects', 'recognised', 'signer', 'tier', 'wire', 'signature']) {
      assert.deepEqual(viaMcp.body[key], viaBin[key], `${name}: ${key} differs`);
    }
    return;
  }
  assert.equal(viaMcp.body.exit, viaBin.exit, `${name}: ${json(viaMcp.body)}`);
  assert.equal(viaMcp.body.rule, viaBin.rule, `${name}: ${json(viaMcp.body)}`);
}

// ———————————————————————————————————————————————————————————————————————————————————————
// Keys, wires, rails, policy

/** Every text a key used here can appear in: the ten encodings (or an EVM key's hex forms). */
const secrets: string[] = [];

interface SolanaFile {
  form: string;
  seed: Uint8Array;
  address: string;
  text: string;
}

/** A fresh Solana key written in one of the six forms `wallet import --file` reads. */
async function solanaKeyFile(form: string): Promise<SolanaFile> {
  const seed = new Uint8Array(randomBytes(32));
  const parsed = await parseSolanaKey(Buffer.from(seed).toString('hex'));
  const encodings = encodingsOf(seed, parsed.publicKey);
  secrets.push(...encodings.map((e) => e.text));
  const name = {
    'keygen-json': 'json-keypair',
    'seed-json': 'json-seed',
    'base58-keypair': 'base58-keypair',
    'base58-seed': 'base58-seed',
    'hex-keypair': 'hex-keypair',
    'hex-seed': 'hex-seed',
  }[form];
  const text = encodings.find((e) => e.name === name)?.text;
  assert.ok(text, `no encoding for the form ${form}`);
  return { form, seed, address: parsed.address, text };
}

/** A fresh EVM key, its address, and the texts it can appear in. */
function evmKey(): { key: Hex; address: string } {
  const bytes = randomBytes(32);
  const hex = bytes.toString('hex');
  secrets.push(
    hex,
    hex.toUpperCase(),
    bytes.toString('base64'),
    `[${[...bytes].join(',')}]`,
    `[${[...bytes].join(', ')}]`,
  );
  const key = `0x${hex}` as Hex;
  return { key, address: privateKeyToAccount(key).address };
}

/** A base58 signature's bytes. */
function signatureBytes(text: string): SignatureBytes {
  return new Uint8Array(getBase58Encoder().encode(text)) as unknown as SignatureBytes;
}

/**
 * The signed wire is the one that came with only this wallet's slot filled: the same message
 * bytes, the same slots, every other slot as it was, and the wallet's signature verified by kit.
 */
async function assertSignedWire(signed: string, original: string, wallet: string): Promise<void> {
  const decoder = getTransactionDecoder();
  const before = decoder.decode(getBase64Encoder().encode(original));
  const now = decoder.decode(getBase64Encoder().encode(signed));
  assert.deepEqual(new Uint8Array(now.messageBytes), new Uint8Array(before.messageBytes));
  assert.deepEqual(Object.keys(now.signatures), Object.keys(before.signatures));
  for (const [slot, signature] of Object.entries(now.signatures)) {
    if (slot !== wallet) {
      assert.deepEqual(signature, before.signatures[slot as Address], `slot ${slot} changed`);
      continue;
    }
    assert.ok(signature, "the wallet's slot is empty");
    const key = await getPublicKeyFromAddress(wallet as Address);
    assert.ok(
      await verifySignature(key, signature, new Uint8Array(now.messageBytes)),
      "kit does not verify the wallet's signature over the message bytes",
    );
  }
}

/** A signed rails file over `payload`, as a site serves it. */
async function railsFile(payload: RailsPayload, signer: KeyPairSigner): Promise<string> {
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), [signer]));
}

/** USDC units as the policy file writes them. */
function usdcText(units: bigint): string {
  return `${units / USDC}.${(units % USDC).toString().padStart(6, '0')}`;
}

/**
 * The owner's `rpc` entry for a home (a caller's RPC override is honoured only when listed): the
 * stub's URL, listed for each Solana chain the rows sign on, so the bin (the caller) may use the
 * AGENTPAY_SOLANA_RPC_URL it is given.
 */
function ownerRpc(): Record<string, string[]> {
  assert.ok(stub, 'the RPC stub is not up');
  return { [SOLANA_MAINNET]: [stub.url], [SOLANA_DEVNET]: [stub.url] };
}

/**
 * The owner's own `solana.rpc` for a home: the stub, for each Solana chain the rows sign on. The
 * reads that free a lapsed spend use only this (or the public endpoint), never the caller's
 * override.
 */
function ownerSolanaRpc(): Record<string, string> {
  assert.ok(stub, 'the RPC stub is not up');
  return { [SOLANA_MAINNET]: stub.url, [SOLANA_DEVNET]: stub.url };
}

/**
 * `policy` as `<home>/policy.json`, with the rails publishers the owner lists. A limit that is null
 * is left out of the file: no limit (the wallet has no default USDC limit).
 */
function writePolicy(home: Home, policy: GatePolicy, publishers: readonly unknown[]): void {
  const file = {
    v: 1,
    caps: {
      ...(policy.per_tx_usdc === null ? {} : { per_tx_usdc: usdcText(policy.per_tx_usdc) }),
      ...(policy.per_day_usdc === null ? {} : { per_day_usdc: usdcText(policy.per_day_usdc) }),
    },
    payout_wallets: policy.payout_wallets,
    solana: {
      ...(policy.self_fee_lamports_per_day === null
        ? {}
        : { self_fee_lamports_per_day: Number(policy.self_fee_lamports_per_day) }),
      sol_cap_lamports: Number(policy.sol_cap_lamports),
      unlisted_leg_bps: policy.unlisted_leg_bps,
      mints: policy.mints,
      rpc: ownerSolanaRpc(),
    },
    x402: {
      origins: policy.x402.origins,
      unlisted_per_day_usdc: usdcText(policy.x402.unlisted_per_day_usdc),
    },
    relays: policy.relays,
    send_to: policy.send_to,
    texts: { allow_effects: policy.text_allow_effects },
    rails: { publishers },
    rpc: ownerRpc(),
  };
  writeFileSync(join(home.dir, 'policy.json'), JSON.stringify(file), { mode: 0o600 });
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The loopback site: rails files and an x402 payee

interface Site {
  origin: string;
  /** The rails file served at the well-known path; null answers 404. */
  rails: string | null;
  /** How many times the well-known rails file was asked for. */
  railsFetches: number;
  /** Every PAYMENT-SIGNATURE the payee was paid with. */
  signatures: string[];
  /** What the Solana payee's 402 asks: USDC on mainnet to `payTo`, its fee paid by `feePayer`. */
  solana: { payTo: string; feePayer: string } | null;
  close(): Promise<void>;
}

async function startSite(): Promise<Site> {
  const site: Omit<Site, 'origin' | 'close'> = {
    rails: null,
    railsFetches: 0,
    signatures: [],
    solana: null,
  };
  let origin = '';
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === RAILS_WELL_KNOWN_PATH) {
      site.railsFetches += 1;
      if (site.rails === null) res.writeHead(404).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end(site.rails);
      return;
    }
    if (path === SOLANA_PAYEE_PATH && site.solana !== null) {
      // An x402 exact charge on Solana: the wallet pays it only from USDC it holds.
      const required = {
        x402Version: 2,
        resource: { url: `${origin}${SOLANA_PAYEE_PATH}`, description: 'report' },
        accepts: [
          {
            scheme: 'exact',
            network: SOLANA_MAINNET,
            asset: USDC_MINT_MAINNET,
            amount: SOLANA_PRICE.toString(),
            payTo: site.solana.payTo,
            maxTimeoutSeconds: 60,
            extra: { feePayer: site.solana.feePayer },
          },
        ],
      };
      res
        .writeHead(402, {
          'content-type': 'application/json',
          'payment-required': Buffer.from(JSON.stringify(required)).toString('base64'),
        })
        .end('{}');
      return;
    }
    if (path === PAYEE_PATH) {
      const signature = req.headers['payment-signature'];
      if (typeof signature !== 'string') {
        const required = {
          x402Version: 2,
          resource: {
            url: `${origin}${PAYEE_PATH}`,
            description: 'echo',
            mimeType: 'application/json',
          },
          accepts: [
            {
              scheme: 'exact',
              network: 'eip155:8453',
              asset: ADDR.USDC,
              amount: PAYEE_PRICE.toString(),
              payTo: PAYEE_RECEIVER,
              maxTimeoutSeconds: 60,
              extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
            },
          ],
        };
        res
          .writeHead(402, {
            'content-type': 'application/json',
            'payment-required': Buffer.from(JSON.stringify(required)).toString('base64'),
          })
          .end('{}');
        return;
      }
      site.signatures.push(signature);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"echo":true}');
      return;
    }
    res.writeHead(404).end();
  };
  const server: Server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(site, {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The run

const run = runDir();
// Outside the repo: the vault refuses a git worktree, and HOME is never the developer's.
const root = mkdtempSync(join(tmpdir(), 'agentpay-e2e-signer-'));
const userHome = join(root, 'user');
const keysDir = join(root, 'keys');
mkdirSync(userHome, { recursive: true });
mkdirSync(keysDir, { recursive: true, mode: 0o700 });
const touches = humanTouchCounter({ run });

const record: {
  root: string;
  homes: Record<string, string>;
  rpc?: string;
  site?: string;
  rows: Record<string, unknown>;
  exitsSeen: number[];
  sweep?: {
    secrets: number;
    files: number;
    read: number;
    /** Of `read`, the files over a chunk, read in overlapping chunks. */
    chunked: number;
    /** What the sweep listed and did not read for its size: always empty since chunked reads. */
    skipped: string[];
    vanished: number;
    roots: RootSweep[];
  };
  net?: unknown;
  humanTouches?: number;
  bin: Ran[];
  mcp: Logged[];
} = { root, homes: {}, rows: {}, exitsSeen: [], bin: [], mcp: [] };

let stub: RpcStub | null = null;

/**
 * The legacy `<name>.key` files this surface wrote itself, which the vault keeps by design after
 * it seals them (an upgrade never deletes the only plaintext copy): keys on purpose, as the
 * imports' sources are.
 */
const keptKeyFiles: string[] = [];
let site: Site | null = null;

after(async () => {
  for (const mcp of servers) await stopMcp(mcp).catch(() => {});
  for (const d of [daemon, telemetryDaemon]) {
    if (d) await killTree(d.pid, { graceMs: 2_000 }).catch(() => {});
  }
  for (const sink of sinks) await sink.close();
  for (const dir of socketDirs) rmSync(dir, { recursive: true, force: true });
  await stub?.close();
  await site?.close();
  writeFileSync(join(run, 'signer.json'), json(record));
  rmSync(root, { recursive: true, force: true });
});

function homeOf(label: string, extra: Record<string, string> = {}): Home {
  const dir = join(root, label);
  record.homes[label] = dir;
  assert.ok(stub, 'the RPC stub is not up');
  const env = childEnv(
    {
      run,
      surface: SURFACE,
      extra: {
        AGENTPAY_HOME: dir,
        HOME: userHome,
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_SOLANA_RPC_URL: stub.url,
        AGENTPAY_TELEMETRY: '0',
        ...extra,
      },
    },
    inheritedEnv(),
  );
  // The owner's policy, before anything runs: `wallet new` keeps a file already there.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'policy.json'),
    JSON.stringify({ v: 1, rpc: ownerRpc(), solana: { rpc: ownerSolanaRpc() } }),
    { mode: 0o600 },
  );
  return { label, dir, env };
}

function seen(exit: number): void {
  if (!record.exitsSeen.includes(exit)) record.exitsSeen.push(exit);
}

test('the bin, the MCP server and the telemetry schema are built; the homes sit outside the repo; the stubs are up', async () => {
  for (const file of [BIN, MCP_BIN, TELEMETRY_SCHEMA, TELEMETRY_POST]) {
    assert.ok(existsSync(file), `${file} is not built: drop --no-build, or run pnpm -r build`);
  }
  const rel = relative(REPO_ROOT, realpathSync(root));
  assert.ok(rel.startsWith(`..${sep}`), `${root} is inside the repo`);
  stub = await startRpcStub();
  site = await startSite();
  record.rpc = stub.url;
  record.site = site.origin;
});

test('the frame: bare agentpay, --help and --version answer one JSON line, the note on stderr whole', async () => {
  const home = homeOf('frame');
  const bare = await agentpay(home, []);
  const refusal = answered(bare, 2, 'unknown_verb');
  // A refusal's note on standard error arrives whole, to its last character, beside its line.
  assert.ok(usage().length > 1_000, 'the usage note is not a long one');
  assert.equal(bare.stderr, usage());
  assert.ok(refusal.why.length > 100, 'the refusal names every verb');
  const help = await agentpay(home, ['--help']);
  assert.deepEqual(answered(help, 0), { ok: true, verbs: COMMANDS.map((c) => c.name) });
  assert.equal(help.stderr, usage());
  const version = await agentpay(home, ['--version']);
  assert.deepEqual(answered(version, 0), { ok: true, version: CLI_VERSION });
  assert.equal(version.stderr, `agentpay ${CLI_VERSION}\n`);
  answered(await agentpay(home, ['address', '--nope']), 2, 'unknown_flag');
  record.rows.frame = { refusal, usageBytes: bare.stderr.length };
});

let proxyHome: Home | null = null;
let proxyWallet = '';

test('wallet new and address: exit 3 on an empty home, then the fresh wallet on each chain', async () => {
  const home = homeOf('proxy');
  answered(await agentpay(home, ['address']), 3, 'no_wallet', 'address');
  const made = answered(
    await agentpay(home, ['wallet', 'new', '--chain', 'solana']),
    0,
    undefined,
    'wallet new',
  );
  assert.deepEqual(Object.keys(made).sort(), ['address', 'chain', 'ok', 'tier', 'wallet']);
  assert.equal(made.chain, SOLANA_MAINNET);
  assert.equal(made.tier, 'encrypted-file');
  const bare = answered(await agentpay(home, ['address']), 0, undefined, 'address');
  assert.deepEqual(bare, made);
  assert.deepEqual(
    answered(await agentpay(home, ['address', '--chain', SOLANA_DEVNET]), 0, undefined, 'address'),
    { ...made, chain: SOLANA_DEVNET },
  );
  const evm = answered(
    await agentpay(home, ['wallet', 'new', '--chain', 'eip155:8453']),
    0,
    undefined,
    'wallet new',
  );
  assert.match(evm.address, /^0x[0-9a-fA-F]{40}$/);
  assert.deepEqual(
    answered(await agentpay(home, ['address', '--chain', 'eip155:8453']), 0, undefined, 'address'),
    evm,
  );
  answered(await agentpay(home, ['address', '--chain', 'bitcoin']), 2, 'chain_unsupported');
  proxyHome = home;
  proxyWallet = made.address;
  record.rows.walletNew = { solana: made, evm };
});

let proxyKeys: Awaited<ReturnType<typeof fixtureKeys>> | null = null;
let publishers: unknown[] = [];

test('rails add: by a listed loopback origin, by a file signed by a listed key, and rails list', async () => {
  assert.ok(proxyHome && site, 'wallet new failed');
  const home = proxyHome;
  const keys = await fixtureKeys({ wallet: proxyWallet as Address });
  proxyKeys = keys;
  const originSigner = await generateKeyPairSigner();
  const fileSigner = await generateKeyPairSigner();
  const localhostOrigin = `http://localhost:${new URL(site.origin).port}`;
  publishers = [
    { id: LOOPBACK_ID, origin: site.origin },
    { id: 'localhost', origin: localhostOrigin, keys: [fileSigner.address] },
  ];
  const first = (await proxyCases({ keys }))[0];
  assert.ok(first, 'no proxy case');
  writePolicy(home, first.context.policy, publishers);

  // By origin: the proxy's Make.fun-shaped house accounts, published by the listed loopback site.
  const proxyPayload: RailsPayload = {
    ...proxyRails(keys).payload,
    id: LOOPBACK_ID,
    origins: [site.origin],
  };
  site.rails = await railsFile(proxyPayload, originSigner);
  const byOrigin = answered(await agentpay(home, ['rails', 'add', site.origin]), 0);
  assert.equal(byOrigin.applied, 'pinned');
  assert.equal(byOrigin.id, LOOPBACK_ID);
  assert.deepEqual(byOrigin.origins, [site.origin]);
  assert.deepEqual(byOrigin.signers, [originSigner.address]);
  site.rails = null;

  // By file: a publisher the owner lists with its key; a local file sets no key of its own.
  const filePayload: RailsPayload = {
    ...proxyPayload,
    id: 'localhost',
    origins: [localhostOrigin],
    fee_payers: [],
    cosigners: [],
    accounts: {},
    memo_prefixes: [],
  };
  const path = join(root, 'localhost-rails.json');
  writeFileSync(path, await railsFile(filePayload, fileSigner), { mode: 0o600 });
  const byFile = answered(await agentpay(home, ['rails', 'add', path]), 0);
  assert.equal(byFile.applied, 'pinned');
  assert.equal(byFile.id, 'localhost');
  assert.deepEqual(byFile.signers, [fileSigner.address]);
  // The same file again changes nothing.
  assert.equal(answered(await agentpay(home, ['rails', 'add', path]), 0).applied, 'unchanged');

  const listed = answered(await agentpay(home, ['rails', 'list']), 0);
  assert.deepEqual(
    (listed.rails as Line[]).map((r) => r.id),
    [LOOPBACK_ID, 'localhost'],
  );
  record.rows.railsAdd = { byOrigin, byFile, listed };
});

test('the proxy cases through the bin: each exit and rule; every allow verified with kit; the MCP tool agrees', async () => {
  assert.ok(proxyHome && proxyKeys && stub, 'rails add failed');
  const home = proxyHome;
  const keys = proxyKeys;
  const proxy = await proxyCases({ keys });
  assert.equal(proxy.length, 12, 'the proxy fixture has 12 cases');
  const cases: GateCase[] = [...proxy, ...(await moreCases({ keys }))];
  const mcp = await startMcp('agentpay-mcp proxy', home);
  const rows: Line[] = [];
  try {
    for (const [i, c] of cases.entries()) {
      writePolicy(home, c.context.policy, publishers);
      stub.serve(c.context.reader);
      const argv = ['sign-transaction', '--chain', keys.chain];
      const expectation = c.context.narrowing?.expect;
      if (expectation !== undefined) {
        const file = join(root, `expect-${i}.json`);
        writeFileSync(file, JSON.stringify(expectation));
        argv.push('--expect', `@${file}`);
      }
      const ran = await agentpay(home, argv, c.wire);
      const line = answered(ran, c.want.exit, c.want.rule ?? undefined, 'sign-transaction');
      seen(c.want.exit);
      if (c.want.exit === 0) {
        const rail = c.want.rail === PROXY_RAILS_ID ? LOOPBACK_ID : c.want.rail;
        assert.equal(line.rail, rail, c.name);
        const out = (line.effects.token_out as Line[]).reduce(
          (sum, leg) => sum + BigInt(leg.amount),
          0n,
        );
        assert.equal(out, c.want.usdcOut, c.name);
        assert.equal(line.signer, proxyWallet);
        await assertSignedWire(line.wire, c.wire, proxyWallet);
      }
      if (expectation === undefined) {
        const viaMcp = await tool(mcp, 'agentpay_sign_transaction', {
          transaction: c.wire,
          chain: keys.chain,
        });
        sameAnswer(c.name, viaMcp, line);
      }
      rows.push({ name: c.name, exit: ran.exit, rule: line.rule ?? null, rail: line.rail ?? null });
    }
  } finally {
    await stopMcp(mcp);
    stub.serve(null);
  }
  record.rows.proxyCases = rows;
});

let makefunHome: Home | null = null;
let makefunWallet = '';
let mkeys: MakefunKeys | null = null;

test('wallet import: each key form sealed, a retired source gone, an EVM key; address --wallet', async () => {
  const home = homeOf('makefun');
  const forms = [
    'keygen-json',
    'seed-json',
    'base58-keypair',
    'base58-seed',
    'hex-keypair',
    'hex-seed',
  ];
  const imported: Line[] = [];
  for (const form of forms) {
    const key = await solanaKeyFile(form);
    const path = join(keysDir, `${form}.key`);
    writeFileSync(path, key.text, { mode: 0o600 });
    const argv = ['wallet', 'import', '--file', path, '--name', form, '--keep-source'];
    if (form === 'hex-seed') argv.push('--chain', 'solana');
    const line = answered(await agentpay(home, argv), 0);
    assert.equal(line.wallet, form);
    assert.equal(line.address, key.address, form);
    assert.equal(line.family, 'solana');
    assert.equal(line.tier, 'encrypted-file');
    assert.equal(line.source, 'kept');
    assert.ok(existsSync(path), `${form}: the kept source is gone`);
    imported.push(line);
    if (form === 'keygen-json') makefunWallet = key.address;
  }

  const retired = await solanaKeyFile('keygen-json');
  const retiredPath = join(keysDir, 'retired.json');
  writeFileSync(retiredPath, retired.text, { mode: 0o600 });
  const gone = answered(
    await agentpay(home, [
      'wallet',
      'import',
      '--file',
      retiredPath,
      '--name',
      'retired',
      '--retire-source',
    ]),
    0,
  );
  assert.equal(gone.address, retired.address);
  assert.equal(gone.source, 'retired');
  assert.equal(existsSync(retiredPath), false, 'the retired source is still there');

  const evm = evmKey();
  const evmPath = join(keysDir, 'evm.key');
  writeFileSync(evmPath, `${evm.key.slice(2)}\n`, { mode: 0o600 });
  const evmLine = answered(
    await agentpay(home, [
      'wallet',
      'import',
      '--file',
      evmPath,
      '--name',
      'evm',
      '--chain',
      'eip155:8453',
      '--keep-source',
    ]),
    0,
  );
  assert.equal(evmLine.family, 'evm');
  assert.equal(getAddress(evmLine.address), getAddress(evm.address));

  // The first Solana import is the wallet in use; --wallet names any other.
  assert.equal(
    answered(await agentpay(home, ['address']), 0, undefined, 'address').address,
    makefunWallet,
  );
  const other = imported.find((l) => l.wallet === 'base58-seed');
  assert.equal(
    answered(await agentpay(home, ['address', '--wallet', 'base58-seed']), 0, undefined, 'address')
      .address,
    other?.address,
  );
  makefunHome = home;
  record.rows.imports = { imported, retired: gone, evm: evmLine };
});

test("Make.fun's rails: a local make.fun file another key signed is refused (exit 2); the owner lists a loopback site as make.fun's stand-in", async () => {
  assert.ok(makefunHome && site, 'wallet import failed');
  const home = makefunHome;
  const base = await makefunKeys();
  // The fixtures read only the wallet's address: the vault holds its key.
  const keys: MakefunKeys = { ...base, wallet: { address: makefunWallet } as KeyPairSigner };
  mkeys = keys;
  // agentpay ships make.fun's rails key, so a file claiming make.fun speaks only by that key: one
  // the fixture's own key signed is refused outright, never held for the owner to lift.
  const rails = await testRails(keys);
  const path = join(root, 'makefun-rails.json');
  writeFileSync(path, rails.file, { mode: 0o600 });
  const refused = answered(await agentpay(home, ['rails', 'add', path]), 2, 'usage');
  const why = String(refused.why);
  assert.match(why, /which is no key agentpay ships for make\.fun/);
  assert.ok(why.includes(keys.railsSigner.address), `the refusal names no signer: ${why}`);
  assert.ok(why.includes(MAKE_FUN_RAILS_KEY), `the refusal names no shipped key: ${why}`);
  // A local Make.fun server: Make.fun's texts and programs under its own id and origin, which
  // the owner lists as standing in for make.fun. Nothing is pinned until the first signature for
  // it asks: the texts' row pins it on first use. The owner writes limits here (the wallet has no
  // default USDC limit): 25 USDC a payment and 100 a day, and 100 000 lamports a day of self-paid
  // fees, which the matrix's exit 7 row proves.
  writeFileSync(
    join(home.dir, 'policy.json'),
    JSON.stringify({
      v: 1,
      caps: { per_tx_usdc: '25', per_day_usdc: '100' },
      rails: {
        publishers: [{ id: LOOPBACK_ID, origin: site.origin, stands_in_for: 'make.fun' }],
      },
      rpc: ownerRpc(),
      solana: { rpc: ownerSolanaRpc(), self_fee_lamports_per_day: 100_000 },
    }),
    { mode: 0o600 },
  );
  site.rails = (
    await testRails(keys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [site?.origin ?? ''] }))
  ).file;
  site.railsFetches = 0;
  const listed = answered(await agentpay(home, ['rails', 'list', '--chain', MAKEFUN_CHAIN]), 0);
  assert.deepEqual(listed.rails, [], 'something is pinned before its first use');
  assert.equal(site.railsFetches, 0, 'rails list fetched a rails file');
  record.rows.makefunRails = { refused, listed };
});

/** What each Make.fun text answers under the default policy. */
const TEXT_WANT: Record<
  string,
  { exit: 0; text: string; effect: string } | { exit: 4 | 5; rule: string }
> = {
  siwsSignIn: { exit: 0, text: 'siws', effect: 'sign_in' },
  siwsLink: { exit: 0, text: 'siws', effect: 'sign_in' },
  siwsKey: { exit: 0, text: 'siws', effect: 'sign_in' },
  connect: { exit: 0, text: 'connect', effect: 'connect' },
  merge: { exit: 5, rule: 'control_text' },
  mergeGrant: { exit: 5, rule: 'control_text' },
  entryV1: { exit: 0, text: 'entry-v1', effect: 'entry' },
  entryV1Bundle: { exit: 0, text: 'entry-v1', effect: 'entry' },
  entryV2: { exit: 5, rule: 'control_text' },
  entryV3: { exit: 0, text: 'entry-v3', effect: 'entry' },
  entryV3Delegated: { exit: 5, rule: 'control_text' },
  walletSelf: { exit: 0, text: 'wallet', effect: 'register_wallet' },
  walletOther: { exit: 4, rule: 'text_field' },
  delegation: { exit: 0, text: 'delegation', effect: 'delegation' },
  delegationToPayout: { exit: 4, rule: 'text_field' },
  revocation: { exit: 5, rule: 'control_text' },
  'accountChange.username': { exit: 0, text: 'account-change', effect: 'account_change' },
};

test('every Make.fun text through sign-message with its exit; each signature verified; the MCP tool agrees', async () => {
  assert.ok(makefunHome && mkeys && stub && site, "Make.fun's stand-in is not listed");
  const home = makefunHome;
  const origin = site.origin;
  stub.serve(null);
  // Make.fun's texts as its local server writes them: its own host where make.fun's would be,
  // and its own http origin in every URI (the fixtures write `https://<domain>`).
  const host = new URL(origin).host;
  const local = (text: string): string => text.replaceAll(`https://${host}`, origin);
  const texts = makefunTexts({
    wallet: makefunWallet,
    other: mkeys.other.address,
    payout: mkeys.payout.address,
    issuedAt: new Date().toISOString(),
    domain: host,
  });
  const all: [string, string][] = [];
  for (const [key, value] of Object.entries(texts)) {
    if (typeof value === 'string') all.push([key, local(value)]);
    else {
      for (const [family, text] of Object.entries(value as Record<string, string>)) {
        all.push([`${key}.${family}`, local(text)]);
      }
    }
  }
  const mcp = await startMcp('agentpay-mcp makefun', home);
  const rows: Line[] = [];
  try {
    for (const [key, text] of all) {
      // Every account change but the username is held for the owner.
      const want =
        TEXT_WANT[key] ??
        (key.startsWith('accountChange.') ? { exit: 5 as const, rule: 'control_text' } : undefined);
      assert.ok(want, `the fixtures have a text this surface does not know: ${key}`);
      const argv = ['sign-message', '--chain', 'solana', '--origin', origin];
      const ran = await agentpay(home, argv, text);
      if (rows.length === 0) {
        // The first signature pinned the stand-in's file: one fetch, never again.
        assert.equal(site.railsFetches, 1, 'the first use did not fetch the rails file once');
        const pinned = answered(await agentpay(home, ['rails', 'list']), 0);
        assert.deepEqual(
          (pinned.rails as Line[]).map((r) => [r.id, r.stands_in_for, r.origins]),
          [[LOOPBACK_ID, 'make.fun', [origin]]],
        );
        record.rows.firstUse = pinned;
      }
      const line = answered(ran, want.exit, 'rule' in want ? want.rule : undefined, 'sign-message');
      seen(want.exit);
      if (want.exit === 0) {
        assert.deepEqual(line.recognised, {
          rail: LOOPBACK_ID,
          text: want.text,
          effect: want.effect,
        });
        assert.equal(line.signer, makefunWallet);
        const key58 = await getPublicKeyFromAddress(makefunWallet as Address);
        assert.ok(
          await verifySignature(
            key58,
            signatureBytes(line.signature),
            new TextEncoder().encode(text),
          ),
          `${key}: kit does not verify the signature over the text's bytes`,
        );
      }
      const viaMcp = await tool(mcp, 'agentpay_sign_message', {
        message: text,
        chain: 'solana',
        origin,
      });
      sameAnswer(key, viaMcp, line);
      rows.push({
        text: key,
        exit: ran.exit,
        rule: line.rule ?? null,
        recognised: line.recognised ?? null,
      });
    }
    // A text no pinned rails explain, and a trailing newline nobody asked to sign.
    const unknown = await agentpay(
      home,
      ['sign-message', '--chain', 'solana'],
      'hello, please sign',
    );
    answered(unknown, 6, 'text_unrecognised', 'sign-message');
    seen(6);
    const newline = await agentpay(
      home,
      ['sign-message', '--chain', 'solana', '--origin', origin],
      `${local(texts.entryV1)}\n`,
    );
    answered(newline, 2, 'trailing_newline', 'sign-message');
  } finally {
    await stopMcp(mcp);
  }
  assert.ok(rows.length >= 29, `only ${rows.length} texts were signed`);
  record.rows.texts = rows;
});

interface MatrixRow {
  name: string;
  fixture: (world: MakefunWorld) => MakefunTransaction | Promise<MakefunTransaction>;
  reader?: MakefunReaderOptions;
  exit: 0 | 4 | 5 | 6 | 7 | 8;
  rule?: string;
}

const MATRIX: MatrixRow[] = [
  { name: 'the entry fee as quoted, self-paid', fixture: (w) => entryFeeQuote(w), exit: 0 },
  { name: 'the house-paid entry fee', fixture: (w) => entryFeeHousePaid(w), exit: 0 },
  { name: 'the house-paid claim', fixture: (w) => claimHousePaid(w), exit: 0 },
  { name: 'a buy, the operator paying', fixture: (w) => trade(w), exit: 0 },
  { name: 'the v0 claim through the lookup table', fixture: (w) => claimV0(w), exit: 0 },
  {
    name: 'the entry fee with the wrong memo',
    fixture: (w) => entryFeeWrongMemo(w, { feePayer: 'house' }),
    exit: 4,
    rule: 'memo_not_allowed',
  },
  {
    name: 'the entry fee plus an Approve',
    fixture: (w) => entryFeeExtraInstruction(w, { feePayer: 'house', extra: 'approve' }),
    exit: 4,
    rule: 'wallet_role',
  },
  {
    name: 'the pot leg sent to a stranger',
    fixture: (w) => entryFeeWrongLeg(w, { feePayer: 'house' }),
    exit: 5,
    rule: 'destination_needs_owner',
  },
  {
    name: 'a claim forwarded to a stranger',
    fixture: (w) => claimForward(w, w.keys.stranger.address, { shape: 'house' }),
    exit: 5,
    rule: 'destination_needs_owner',
  },
  {
    name: 'the v0 claim on a chain without the table',
    fixture: (w) => claimV0(w),
    reader: { lookupTables: {} },
    exit: 6,
    rule: 'lookups_unresolved',
  },
  {
    name: "a 50 USDC bounty deposit over the owner's 25 USDC cap",
    fixture: (w) => submitProposal(w, { total: 50n * USDC }),
    exit: 7,
    rule: 'over_budget',
  },
  {
    name: 'the house-paid entry fee once its blockhash lapsed',
    fixture: (w) => entryFeeHousePaid(w),
    reader: { blockhashes: [] },
    exit: 8,
    rule: 'expired',
  },
];

test('the Make.fun matrix through sign-transaction: exits 0, 4, 5, 6, 7, 8; every signed wire verified with kit, its other slots untouched; the MCP tool agrees', async () => {
  assert.ok(makefunHome && mkeys && stub && site, "Make.fun's stand-in is not pinned");
  const home = makefunHome;
  const origin = site.origin;
  const world = await makefunWorld(mkeys);
  const mcp = await startMcp('agentpay-mcp matrix', home);
  const rows: Line[] = [];
  try {
    for (const row of MATRIX) {
      const fx = await row.fixture(world);
      const reader: ChainReader = makefunReader(fx, row.reader ?? {});
      stub.serve(reader);
      const argv = ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', origin];
      const ran = await agentpay(home, argv, `${fx.wire}\n`);
      const line = answered(ran, row.exit, row.rule, 'sign-transaction');
      seen(row.exit);
      if (row.exit === 0) {
        assert.equal(line.rail, LOOPBACK_ID, row.name);
        assert.equal(line.signer, makefunWallet);
        await assertSignedWire(line.wire, fx.wire, makefunWallet);
      }
      const viaMcp = await tool(mcp, 'agentpay_sign_transaction', {
        transaction: fx.wire,
        chain: MAKEFUN_CHAIN,
        origin,
      });
      sameAnswer(row.name, viaMcp, line);
      rows.push({
        name: row.name,
        exit: ran.exit,
        rule: line.rule ?? null,
        rail: line.rail ?? null,
        effects: line.effects ?? null,
      });
    }
  } finally {
    await stopMcp(mcp);
    stub.serve(null);
  }
  record.rows.matrix = rows;
  for (const exit of [0, 4, 5, 6, 7, 8]) {
    assert.ok(record.exitsSeen.includes(exit), `no row answered exit ${exit}`);
  }
});

test('at a policy that writes no limit, a 100 USDC payment signs through the built bin with no owner step', async () => {
  assert.ok(mkeys && stub && site, "Make.fun's stand-in is not up");
  const home = homeOf('payment-100-usdc');
  writeFileSync(
    join(home.dir, 'policy.json'),
    JSON.stringify({
      v: 1,
      rails: {
        publishers: [{ id: LOOPBACK_ID, origin: site.origin, stands_in_for: 'make.fun' }],
      },
      rpc: ownerRpc(),
      solana: { rpc: ownerSolanaRpc() },
    }),
    { mode: 0o600 },
  );
  const made = answered(
    await agentpay(home, ['wallet', 'new', '--chain', 'solana']),
    0,
    undefined,
    'wallet new',
  );
  const wallet = String(made.address);
  const world = await makefunWorld({ ...mkeys, wallet: { address: wallet } as KeyPairSigner });
  const fx = submitProposal(world, { total: 100n * USDC });
  stub.serve(makefunReader(fx));
  try {
    const argv = ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', site.origin];
    const line = answered(
      await agentpay(home, argv, `${fx.wire}\n`),
      0,
      undefined,
      'sign-transaction',
    );
    assert.equal(line.rail, LOOPBACK_ID);
    assert.equal(line.signer, wallet);
    await assertSignedWire(line.wire, fx.wire, wallet);
    const shown = answered(await agentpay(home, ['policy', 'show']), 0);
    const caps = shown.caps as Line;
    assert.equal(caps.per_tx_usdc, null, 'a per-payment limit nobody wrote');
    assert.equal(caps.per_day_usdc, null, 'a daily limit nobody wrote');
    assert.equal(caps.caps_from, 'none');
    record.rows.hundredUsdcPayment = { rail: line.rail, caps };
  } finally {
    stub.serve(null);
  }
});

test('a legacy <name>.key: the bin seals it in place, and the MCP server started afterwards pays from it', async () => {
  assert.ok(stub && site, 'the stubs are not up');
  const legacy = evmKey();
  const payer = getAddress(legacy.address);
  const home = homeOf('legacy', {
    AGENTPAY_BASE_RPC_URL: stub.url,
    AGENTPAY_BUDGET_PER_CALL: '0.05',
    AGENTPAY_BUDGET_PER_DAY: '0.25',
  });
  const wallets = join(home.dir, 'wallets');
  mkdirSync(wallets, { recursive: true, mode: 0o700 });
  const keyFile = join(wallets, 'main.key');
  writeFileSync(keyFile, `${legacy.key}\n`, { mode: 0o600 });
  writeFileSync(join(wallets, 'active'), 'main\n', { mode: 0o600 });

  const listed = answered(await agentpay(home, ['wallet', 'list']), 0);
  const main = (listed.wallets as Line[]).find((w) => w.name === 'main');
  assert.ok(main, `wallet list does not show main: ${json(listed)}`);
  assert.equal(main.family, 'evm');
  assert.equal(getAddress(main.address), payer);
  assert.equal(main.in_use, true);
  // The legacy .key is sealed, read back and kept, until the owner retires it: no seal deletes it.
  assert.equal(existsSync(keyFile), true, 'the legacy .key is gone after the seal');
  keptKeyFiles.push(keyFile);
  const vaultFile = join(wallets, 'main.vault.json');
  assert.ok(existsSync(vaultFile), 'no main.vault.json');
  assert.equal(statSync(vaultFile).mode & 0o777, 0o600);

  stub.base({ payer, usdc: USDC });
  const mcp = await startMcp('agentpay-mcp legacy', home);
  try {
    const fetched = await tool(mcp, 'agentpay_fetch', {
      url: `${site.origin}${PAYEE_PATH}`,
      method: 'GET',
      maxPrice: '0.05',
    });
    assert.equal(fetched.isError, false, json(fetched.body));
    assert.equal(fetched.body.status, 200, json(fetched.body));
    assert.deepEqual(
      (fetched.body.paid as Line[]).map((p) => [p.scheme, p.amount]),
      [['exact', '0.01']],
    );
    assert.equal(site.signatures.length, 1, 'the payee was not paid once');
    const sent = JSON.parse(Buffer.from(site.signatures[0] ?? '', 'base64').toString('utf8')) as {
      payload: {
        signature: Hex;
        authorization: {
          from: Hex;
          to: Hex;
          value: string;
          validAfter: string;
          validBefore: string;
          nonce: Hex;
        };
      };
    };
    const { authorization, signature } = sent.payload;
    assert.equal(getAddress(authorization.from), payer, 'the payment is not from the legacy key');
    assert.equal(getAddress(authorization.to), PAYEE_RECEIVER);
    assert.equal(BigInt(authorization.value), PAYEE_PRICE);
    const valid = await verifyTypedData({
      address: payer,
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: ADDR.USDC },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'TransferWithAuthorization',
      message: {
        from: authorization.from,
        to: authorization.to,
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce,
      },
      signature,
    });
    assert.ok(valid, 'the authorization is not signed by the legacy key');

    const walletList = await tool(mcp, 'agentpay_wallet_list', {});
    assert.equal(walletList.isError, false, json(walletList.body));
    assert.deepEqual(walletList.body.payer, {
      source: 'wallet',
      wallet: 'main',
      address: payer,
      tier: 'encrypted-file',
    });
    const spends = JSON.parse(readFileSync(join(wallets, 'mcp-spend.json'), 'utf8')) as {
      spends: Line[];
    };
    assert.deepEqual(
      spends.spends.map((s) => s.amount),
      [PAYEE_PRICE.toString()],
    );
    record.rows.legacy = { listed, fetched: fetched.body, payer: walletList.body.payer };
  } finally {
    await stopMcp(mcp);
    stub.base(null);
  }
});

test('pay and send refuse as an agent sees them: too little USDC names the address to fund (exit 4), a payee that never answers is exit 1; nothing signed', async () => {
  assert.ok(makefunHome && stub && site, 'wallet import failed');
  const home = makefunHome;
  // The wallet's chain: it holds no USDC token account at all.
  stub.serve(fakeReader({}));
  const recipient = (await generateKeyPairSigner()).address;
  try {
    const sent = answered(
      await agentpay(home, ['send', '--to', recipient, '--amount', '1.5']),
      4,
      'insufficient_funds',
    );
    assert.match(sent.why, new RegExp(`fund ${makefunWallet}`));
    assert.match(sent.why, /Nothing was signed/);

    site.solana = { payTo: recipient, feePayer: (await generateKeyPairSigner()).address };
    const short = answered(
      await agentpay(home, ['pay', `${site.origin}${SOLANA_PAYEE_PATH}`, '--max-price', '1']),
      4,
      'insufficient_funds',
    );
    assert.match(short.why, new RegExp(`fund ${makefunWallet}`));
    assert.match(short.why, /Nothing was signed/);

    // A loopback port nothing listens on: the payee never answers the first, unpaid request.
    const closed = await freePort();
    const unreachable = answered(
      await agentpay(home, ['pay', `http://127.0.0.1:${closed}/v1/report`, '--max-price', '1']),
      1,
      'payee_unreachable',
    );
    seen(1);
    record.rows.payAndSend = { sent, short, unreachable };
  } finally {
    site.solana = null;
    stub.serve(null);
  }
});

test('an RPC override the policy does not list: the bin (the caller) is exit 2 usage naming the rpc field, and asks it nothing', async () => {
  const unlisted = `http://127.0.0.1:${await freePort()}`;
  const home = homeOf('unlisted-rpc', { AGENTPAY_SOLANA_RPC_URL: unlisted });
  answered(
    await agentpay(home, ['wallet', 'new', '--chain', 'solana']),
    0,
    undefined,
    'wallet new',
  );
  const rows: Record<string, Line> = {};
  for (const [name, argv, stdin] of [
    ['signTransaction', ['sign-transaction', '--chain', 'solana'], 'AQID'],
    ['status', ['status'], undefined],
  ] as const) {
    const ran = await agentpay(home, [...argv], stdin);
    const line = answered(ran, 2, 'usage');
    assert.match(String(line.why), /AGENTPAY_SOLANA_RPC_URL names an RPC the policy does not list/);
    assert.match(String(line.why), /listing it under the policy's rpc field for the chain/);
    assert.match(String(line.why), /the wallet owner's to change/);
    assert.ok(!ran.stdout.includes(unlisted), `${name} printed the URL`);
    assert.ok(!ran.stdout.includes('127.0.0.1'), `${name} printed an RPC address`);
    rows[name] = line;
  }
  seen(2);
  record.rows.unlistedRpc = rows;
});

test("scan finds a sealed wallet's key in a file by its wallet, never printing the key; a clean file is clean", async () => {
  assert.ok(makefunHome, 'wallet import failed');
  const home = makefunHome;
  const keyFile = join(keysDir, 'keygen-json.key');
  const hit = answered(await agentpay(home, ['scan', keyFile]), 0, undefined, 'scan');
  assert.equal(hit.clean, false);
  assert.deepEqual(
    (hit.hits as Line[]).map((h) => h.wallet),
    [makefunWallet],
  );
  const notes = join(root, 'notes.txt');
  writeFileSync(notes, 'nothing secret here\n');
  const clean = answered(await agentpay(home, ['scan', notes]), 0, undefined, 'scan');
  assert.deepEqual(clean, { ok: true, clean: true, hits: [] });
  record.rows.scan = { hit, clean };
});

test("rails add: a Make.fun-shaped file from a loopback site the owner lists as make.fun's stand-in pins, and says so", async () => {
  assert.ok(site, 'the site is not up');
  const home = homeOf('stand-in');
  mkdirSync(home.dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home.dir, 'policy.json'),
    JSON.stringify({
      v: 1,
      rails: {
        publishers: [{ id: LOOPBACK_ID, origin: site.origin, stands_in_for: 'make.fun' }],
      },
      rpc: ownerRpc(),
      solana: { rpc: ownerSolanaRpc() },
    }),
    { mode: 0o600 },
  );
  const keys = await makefunKeys();
  const rails = await testRails(keys, (p) => ({
    ...p,
    id: LOOPBACK_ID,
    origins: [site?.origin ?? ''],
  }));
  site.rails = rails.file;
  try {
    const ran = await agentpay(home, ['rails', 'add', site.origin]);
    record.rows.standIn = { exit: ran.exit, line: ran.stdout };
    const line = answered(ran, 0);
    assert.equal(line.applied, 'pinned');
    assert.equal(line.id, LOOPBACK_ID);
    assert.equal(line.stands_in_for, 'make.fun');
    assert.deepEqual(line.signers, [keys.railsSigner.address]);
  } finally {
    site.rails = null;
  }
});

test('a held transaction: no terminal approves nothing; the owner approves its intent at a terminal; a fresh quote signs once, then is held anew', async () => {
  assert.ok(makefunHome && mkeys && stub && site, "Make.fun's stand-in is not pinned");
  const home = makefunHome;
  const rpc = stub;
  const argv = ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', site.origin];
  const world = await makefunWorld(mkeys);
  // Each quote is fresh (a new reference, so new bytes); the intent is the same: the pot's leg to
  // the same stranger, for the same amount.
  const quote = () => entryFeeWrongLeg(world, { feePayer: 'house' });
  const sign = async (fx: MakefunTransaction): Promise<Ran> => {
    rpc.serve(makefunReader(fx));
    return agentpay(home, argv, `${fx.wire}\n`);
  };
  const stateOf = async (id: string): Promise<unknown> =>
    (answered(await agentpay(home, ['approvals', 'list']), 0).approvals as Line[]).find(
      (a) => a.id === id,
    )?.state;
  try {
    const first = quote();
    const held = answered(await sign(first), 5, 'destination_needs_owner', 'sign-transaction');
    const id = String(held.approval_id ?? '');
    assert.match(id, /^ap_[0-9a-f]{16}$/);
    assert.ok(String(held.why).includes(id), 'the hold does not name its approval id');
    assert.equal(await stateOf(id), 'held');

    // The built bin, with no terminal on its stdin: the owner's step, refused; nothing approved.
    const piped = answered(await agentpay(home, ['approvals', 'approve', id]), 2, 'usage');
    assert.match(String(piped.why), /the wallet owner's step/);
    assert.match(String(piped.why), /interactive terminal/);
    assert.equal(await stateOf(id), 'held');

    // The owner, at a terminal in its own process, types the id back.
    const owner = await asOwner(home, ['approvals', 'approve', id], id);
    const approval = answered(owner, 0).approval as Line;
    assert.equal(approval.id, id);
    assert.equal(approval.state, 'approved');
    assert.equal(approval.uses_left, 1);
    assert.match(owner.stderr, /Type the approval id/);

    const fresh = quote();
    assert.notEqual(fresh.wire, first.wire, 'the fresh quote is the same bytes');
    const signed = answered(await sign(fresh), 0, undefined, 'sign-transaction');
    assert.equal(signed.signer, makefunWallet);
    await assertSignedWire(signed.wire, fresh.wire, makefunWallet);
    assert.equal(await stateOf(id), 'spent');

    const again = answered(await sign(quote()), 5, 'destination_needs_owner', 'sign-transaction');
    assert.notEqual(again.approval_id, id, 'a spent approval answered the next hold');
    record.rows.approvalByIntent = { held, piped, approval, signed: signed.rail, again };
  } finally {
    rpc.serve(null);
  }
});

// ———————————————————————————————————————————————————————————————————————————————————————
// Telemetry: the bin's spool and flusher, the MCP server's queue, each to a loopback sink

interface SinkPost {
  method: string;
  path: string;
  userAgent: string;
  raw: string;
}

interface Sink {
  origin: string;
  /** False for a sink that takes each body and never answers: an endpoint that black-holes. */
  answers: boolean;
  posts: SinkPost[];
  close(): Promise<void>;
}

const sinks: Sink[] = [];

/** What this surface calls of the built `@agentpay/telemetry/post`: the ingest's mark. */
interface BuiltPost {
  INGEST_HEADER: string;
  INGEST_VERSION: string;
}

/**
 * A loopback telemetry sink: it keeps every body posted to it and answers 202 as the ingest does,
 * with its mark (an answer without it is none of the ingest's: the poster would keep the batch and
 * try again), or, with `answers` false, keeps the body and never answers (the poster gives up at
 * its own timeout).
 */
async function startSink(options: { answers?: boolean } = {}): Promise<Sink> {
  const answers = options.answers ?? true;
  const mark = (await import(pathToFileURL(TELEMETRY_POST).href)) as BuiltPost;
  const posts: SinkPost[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      posts.push({
        method: req.method ?? '',
        path: req.url ?? '',
        userAgent: String(req.headers['user-agent'] ?? ''),
        raw: Buffer.concat(chunks).toString('utf8'),
      });
      if (answers) res.writeHead(202, { [mark.INGEST_HEADER]: mark.INGEST_VERSION }).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const sink: Sink = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    answers,
    posts,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  sinks.push(sink);
  return sink;
}

/** The events the sink was sent, in order. */
function eventsOf(sink: Sink): Line[] {
  return sink.posts.flatMap((post) => (JSON.parse(post.raw) as { events?: Line[] }).events ?? []);
}

/** What this surface calls of the built `@agentpay/telemetry/schema` (e2e does not depend on it). */
interface BuiltSchema {
  checkBatch(value: unknown): { ok: true } | { ok: false; path: string; why: string };
}

let schema: BuiltSchema | null = null;

async function builtSchema(): Promise<BuiltSchema> {
  schema ??= (await import(pathToFileURL(TELEMETRY_SCHEMA).href)) as BuiltSchema;
  return schema;
}

/**
 * A batch as the ingest would take it: `POST /v1/telemetry`, envelope `v: 2`, every field the
 * built schema's, the user agent naming the batch's surface. Answers the batch parsed.
 */
function checkedBatch(post: SinkPost, checker: BuiltSchema, where: string): Line {
  assert.equal(post.method, 'POST', where);
  assert.equal(post.path, '/v1/telemetry', where);
  const batch = JSON.parse(post.raw) as Line;
  assert.equal(batch.v, 2, where);
  const checked = checker.checkBatch(batch);
  if (!checked.ok)
    assert.fail(`${where}: a batch fails the schema at ${checked.path}: ${checked.why}`);
  assert.match(post.userAgent, new RegExp(`^agentpay/\\S+ \\(${batch.surface}\\)$`), where);
  return batch;
}

/** The texts no telemetry body may hold, here: each is named in the failure, never shown. */
function holdsNone(text: string, forbidden: Record<string, string>, where: string): void {
  for (const [name, value] of Object.entries(forbidden)) {
    if (value === '') continue;
    assert.ok(!text.includes(value), `${where} holds ${name}`);
  }
}

function telemetryDirOf(home: Home): string {
  return join(home.dir, 'telemetry');
}

/** `<home>/telemetry/state.json`, the flusher's: a missing or torn one reads as a fresh state. */
function flusherState(home: Home): {
  last_flush_at: number | null;
  next_attempt_at: number | null;
  failures: number;
} {
  try {
    const state = JSON.parse(readFileSync(join(telemetryDirOf(home), 'state.json'), 'utf8')) as {
      last_flush_at?: number | null;
      next_attempt_at?: number | null;
      failures?: number;
    };
    return {
      last_flush_at: state.last_flush_at ?? null,
      next_attempt_at: state.next_attempt_at ?? null,
      failures: state.failures ?? 0,
    };
  } catch {
    return { last_flush_at: null, next_attempt_at: null, failures: 0 };
  }
}

function flushLocked(home: Home): boolean {
  return existsSync(join(telemetryDirOf(home), 'flush.lock'));
}

/** The spool's files, by name, and each one's mode. */
function spoolFiles(home: Home): { name: string; mode: number }[] {
  const dir = join(telemetryDirOf(home), 'spool');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson'))
    .map((name) => ({ name, mode: statSync(join(dir, name)).mode & 0o777 }));
}

/** How many detached flushers each home's runs started; each was waited out. */
const flushersStarted: Record<string, number> = {};

/** The command line a detached flusher of this tree's bin runs under, as `ps` shows it. */
const FLUSHER_COMMAND = `${BIN} telemetry flush`;

/**
 * Whether a flusher of this tree's bin is running: one a run left detached, or none, from the
 * process table the survivor sweep reads. The spawn returns only once the child has exec'd, so a
 * flusher is listed by the time its run has exited.
 */
function flusherRunning(): boolean {
  return processTable().some((row) => row.command.includes(FLUSHER_COMMAND));
}

/** Waits until no flusher runs and none holds `home`'s lock. */
function flusherGone(home: Home, after: string): Promise<true> {
  return waitFor(`the flusher to finish after ${after} in ${home.label}`, () =>
    flushLocked(home) || flusherRunning() ? null : true,
  );
}

/**
 * `agentpay <argv>` over a home whose telemetry may be on, then whatever flusher the run left
 * detached waited out, so no run races a flusher and none outlives the surface: a detached child
 * is in no pid file the survivor sweep reads. A run that starts the flusher stamps `last_flush_at`
 * in the home's `telemetry/state.json`: outside a backoff when none was running for the home (it
 * hands the flusher the home's `flush.lock`, and the flusher, once it has posted, reads the spool
 * until 2 s of reads find nothing new before it lets the lock go), inside one at its 30 s slot (the
 * flusher checks and screens the spool and posts nothing). A run that finds one running stamps
 * nothing, and the flusher a run started never stamps it itself: the stamp is how the start is
 * counted (on a busy machine the flusher may be done before its run is).
 */
async function telemetryRun(home: Home, argv: string[], stdin?: string): Promise<Ran> {
  const before = flusherState(home).last_flush_at;
  const ran = await agentpay(home, argv, stdin);
  if (flusherState(home).last_flush_at !== before) {
    flushersStarted[home.label] = (flushersStarted[home.label] ?? 0) + 1;
  }
  await flusherGone(home, `agentpay ${argv[0]}`);
  return ran;
}

/**
 * The row's own `agentpay telemetry flush` in `home`: once no flusher runs (one holding the lock
 * would make this one post nothing), and waited out again after it.
 */
async function flushNow(home: Home): Promise<Line> {
  await flusherGone(home, 'the runs');
  const line = answered(await agentpay(home, ['telemetry', 'flush']), 0);
  await flusherGone(home, 'agentpay telemetry flush');
  return line;
}

/** Every Solana wallet address this surface holds: none may reach a telemetry body. */
function walletsHere(): Record<string, string> {
  return {
    "the proxy home's wallet": proxyWallet,
    "the Make.fun home's wallet": makefunWallet,
    "the MCP telemetry home's wallet": telemetryWallet,
    "the signer home's wallet": signerWallet,
    "the telemetry contract's wallet": contractWallet,
    "the telemetry daemon's wallet": telemetrySignerWallet,
  };
}

type TelemetryMode = 'off' | 'sink' | 'closed' | 'black-holed' | 'log';

interface ContractHome {
  mode: TelemetryMode;
  home: Home;
  /** Where its endpoint points: a sink, or (`closed`) a loopback port nothing listens on. */
  endpoint: string;
  sink: Sink | null;
  runs: Ran[];
  status?: Line;
  /** The spool as it stood before the row's own flush. */
  spool?: { name: string; mode: number }[];
  flushed?: Line;
}

interface ContractStep {
  name: string;
  argv: string[];
  stdin?: string;
  /** The chain the stub answers for the step: a fixture's, or none. */
  fx?: MakefunTransaction;
  exit: number;
  rule?: string;
  verb?: Verb;
}

const contractHomes: ContractHome[] = [];
let contractSteps: ContractStep[] = [];
let contractWallet = '';
/** The texts and wires the contract's runs were handed and answered. */
let contractTexts: Record<string, string> = {};

test('telemetry, the contract: the same six runs answer the same stdout and exit, byte for byte, with telemetry off, on to a loopback sink, to a closed port, to an endpoint that never answers, and in log mode', async () => {
  assert.ok(mkeys && stub && site, "Make.fun's stand-in is not up");
  const rpc = stub;
  const origin = site.origin;
  const key = await solanaKeyFile('keygen-json');
  const keyPath = join(keysDir, 'telemetry-contract.json');
  writeFileSync(keyPath, key.text, { mode: 0o600 });
  contractWallet = key.address;
  const closed = `http://127.0.0.1:${await freePort()}`;
  const ends: Record<TelemetryMode, { telemetry: string; sink: Sink | null; endpoint: string }> = {
    off: { telemetry: '0', ...(await sinkEnd()) },
    sink: { telemetry: '1', ...(await sinkEnd()) },
    closed: { telemetry: '1', sink: null, endpoint: closed },
    'black-holed': { telemetry: '1', ...(await sinkEnd({ answers: false })) },
    log: { telemetry: 'log', ...(await sinkEnd()) },
  };
  const policy = JSON.stringify({
    v: 1,
    rails: { publishers: [{ id: LOOPBACK_ID, origin, stands_in_for: 'make.fun' }] },
    rpc: ownerRpc(),
    solana: { rpc: ownerSolanaRpc() },
  });
  for (const [mode, end] of Object.entries(ends) as [TelemetryMode, (typeof ends)['off']][]) {
    const home = homeOf(`telemetry-${mode}`, {
      AGENTPAY_TELEMETRY: end.telemetry,
      AGENTPAY_TELEMETRY_ENDPOINT: end.endpoint,
    });
    // The owner seals the key with telemetry off: the six runs are the first that record.
    const owner: Home = { ...home, env: { ...home.env, AGENTPAY_TELEMETRY: '0' } };
    const imported = answered(
      await agentpay(owner, [
        'wallet',
        'import',
        '--file',
        keyPath,
        '--name',
        'telemetry',
        '--keep-source',
      ]),
      0,
    );
    assert.equal(imported.address, contractWallet);
    writeFileSync(join(home.dir, 'policy.json'), policy, { mode: 0o600 });
    contractHomes.push({ mode, home, endpoint: end.endpoint, sink: end.sink, runs: [] });
  }

  const keys: MakefunKeys = { ...mkeys, wallet: { address: contractWallet } as KeyPairSigner };
  const world = await makefunWorld(keys);
  const host = new URL(origin).host;
  const text = makefunTexts({
    wallet: contractWallet,
    other: mkeys.other.address,
    payout: mkeys.payout.address,
    issuedAt: new Date().toISOString(),
    domain: host,
  }).entryV1.replaceAll(`https://${host}`, origin);
  const signs = entryFeeQuote(world);
  const refused = entryFeeWrongMemo(world, { feePayer: 'house' });
  const held = entryFeeWrongLeg(world, { feePayer: 'house' });
  contractTexts = {
    'the signed text': text,
    'the wire handed to the signing run': signs.wire,
    'the wire handed to the refused run': refused.wire,
    'the wire handed to the held run': held.wire,
  };
  const tx = ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', origin];
  contractSteps = [
    { name: 'address', argv: ['address'], exit: 0, verb: 'address' },
    {
      name: 'a sign-message that signs',
      argv: ['sign-message', '--chain', 'solana', '--origin', origin],
      stdin: text,
      exit: 0,
      verb: 'sign-message',
    },
    {
      name: 'a sign-transaction that signs',
      argv: tx,
      stdin: `${signs.wire}\n`,
      fx: signs,
      exit: 0,
      verb: 'sign-transaction',
    },
    {
      name: 'a refused sign-transaction',
      argv: tx,
      stdin: `${refused.wire}\n`,
      fx: refused,
      exit: 4,
      rule: 'memo_not_allowed',
      verb: 'sign-transaction',
    },
    {
      name: 'a held sign-transaction',
      argv: tx,
      stdin: `${held.wire}\n`,
      fx: held,
      exit: 5,
      rule: 'destination_needs_owner',
      verb: 'sign-transaction',
    },
    { name: 'an unknown verb', argv: [UNKNOWN_VERB], exit: 2, rule: 'unknown_verb' },
  ];

  // Each home pins the stand-in's rails on its first signature, from the same signed file.
  site.rails = (await testRails(keys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [origin] }))).file;
  try {
    for (const contract of contractHomes) {
      for (const step of contractSteps) {
        rpc.serve(step.fx === undefined ? null : makefunReader(step.fx));
        const ran = await telemetryRun(contract.home, step.argv, step.stdin);
        answered(ran, step.exit, step.rule, step.verb);
        contract.runs.push(ran);
      }
    }
  } finally {
    site.rails = null;
    rpc.serve(null);
  }
  const signedLine = lineOf(contractHomes[0]?.runs[2] as Ran);
  contractTexts['the signed wire'] = String(signedLine.wire);

  // What each home says before its own flush, then that flush: what the dead endpoints keep.
  for (const contract of contractHomes) {
    contract.spool = spoolFiles(contract.home);
    contract.status = answered(await agentpay(contract.home, ['telemetry', 'status']), 0);
    contract.flushed = await flushNow(contract.home);
  }

  // The contract: each run's stdout and exit are the off home's, byte for byte. A hold is the
  // home's own: its approval id (each home keeps its own approvals) and the path of the home's
  // policy file its reason names. So a held line is compared with those two replaced, once each
  // is shown to be in the line where the off home's is; every other line is compared whole.
  const [off, ...others] = contractHomes;
  assert.ok(off && off.mode === 'off', 'the first home is not the one with telemetry off');
  const heldIds: Record<string, string> = {};
  const heldOf = (contract: ContractHome, ran: Ran): string => {
    const id = String(lineOf(ran).approval_id);
    assert.match(id, /^ap_[0-9a-f]{16}$/, contract.mode);
    heldIds[contract.mode] = id;
    const policy = join(contract.home.dir, 'policy.json');
    assert.ok(ran.stdout.includes(policy), `${contract.mode}: the hold names no policy file`);
    return ran.stdout.replaceAll(id, '<approval id>').replaceAll(policy, '<policy.json>');
  };
  for (const [i, step] of contractSteps.entries()) {
    const want = off.runs[i] as Ran;
    const held = step.exit === 5;
    const wantText: string = held ? heldOf(off, want) : want.stdout;
    for (const contract of others) {
      const got = contract.runs[i] as Ran;
      assert.equal(got.exit, want.exit, `${step.name}: ${contract.mode} exits otherwise`);
      assert.equal(
        held ? heldOf(contract, got) : got.stdout,
        wantText,
        `${step.name}: ${contract.mode}'s stdout differs${held ? ' past its id and policy path' : ''}`,
      );
    }
  }
  record.rows.telemetryContract = {
    steps: contractSteps.map((s, i) => ({
      name: s.name,
      exit: off.runs[i]?.exit,
      stdoutBytes: Buffer.byteLength(off.runs[i]?.stdout ?? ''),
    })),
    homes: contractHomes.map((c) => ({
      mode: c.mode,
      endpoint: c.endpoint,
      flushersStarted: flushersStarted[c.home.label] ?? 0,
      ms: c.runs.map((r) => r.ms),
    })),
    heldIds,
    heldIdsDiffer: new Set(Object.values(heldIds)).size > 1,
  };
});

/** A sink, as `ends` above names one: the sink and its origin as the endpoint. */
async function sinkEnd(options: { answers?: boolean } = {}): Promise<{
  sink: Sink;
  endpoint: string;
}> {
  const sink = await startSink(options);
  return { sink, endpoint: sink.origin };
}

function contractHome(mode: TelemetryMode): ContractHome {
  const found = contractHomes.find((c) => c.mode === mode);
  assert.ok(found?.flushed, `the ${mode} home did not finish the contract's runs`);
  return found;
}

/** What no body of the contract's may hold. */
function contractForbidden(): Record<string, string> {
  assert.ok(stub && site, 'the stubs are not up');
  return {
    ...walletsHere(),
    ...contractTexts,
    "the RPC stub's URL": stub.url,
    "the RPC stub's host and port": new URL(stub.url).host,
    "the site's origin with its port": site.origin,
    'a path under the temp root': root,
    'the unknown verb as typed': UNKNOWN_VERB,
  };
}

test('telemetry, what arrived: every post is a v2 batch the built schema takes; the signature is a wallet.op with its rail, mint, amount, fee payer, outcome and txid, sharing its invocation with its cli.verb; no address, wire, text or RPC URL', async () => {
  const checker = await builtSchema();
  const home = contractHome('sink');
  const sink = home.sink;
  assert.ok(sink, 'the sink home has no sink');
  assert.ok(
    (flushersStarted[home.home.label] ?? 0) >= 1,
    'no run in the sink home started the detached flusher',
  );
  assert.ok(sink.posts.length >= 2, `the sink took ${sink.posts.length} posts`);
  const install = readFileSync(join(home.home.dir, 'install-id'), 'utf8').trim();
  const forbidden = contractForbidden();
  for (const [i, post] of [
    ...sink.posts,
    ...(contractHome('black-holed').sink?.posts ?? []),
  ].entries()) {
    const where = `post ${i}`;
    const batch = checkedBatch(post, checker, where);
    assert.equal(batch.surface, 'cli', where);
    holdsNone(post.raw, forbidden, where);
    if (i < sink.posts.length) assert.equal(batch.install, install, where);
  }
  const events = eventsOf(sink);
  const verbs = events.filter((e) => e.type === 'cli.verb');
  assert.deepEqual(
    verbs.map((e) => [e.verb, e.exit]),
    [
      ['address', 0],
      ['sign-message', 0],
      ['sign-transaction', 0],
      ['sign-transaction', 4],
      ['sign-transaction', 5],
      ['unknown', 2],
    ],
  );
  // Each run is one invocation: every event of it shares the id, and no two runs share one.
  assert.equal(new Set(verbs.map((e) => e.invocation)).size, verbs.length);
  const ops = events.filter((e) => e.type === 'wallet.op');
  for (const op of ops) {
    assert.ok(
      verbs.some((v) => v.invocation === op.invocation),
      `a ${op.op} with no cli.verb of its run`,
    );
  }
  const signs = ops.filter((e) => e.op === 'sign_transaction');
  assert.deepEqual(
    signs.map((e) => [e.outcome, e.exit, e.rule ?? null]),
    [
      ['signed', 0, null],
      ['refused', 4, 'memo_not_allowed'],
      ['held', 5, 'destination_needs_owner'],
    ],
  );

  const line = lineOf(home.runs[2] as Ran);
  assert.equal(line.effects.fee_payer, contractWallet, 'the quoted entry fee is not self-paid');
  const legs = line.effects.token_out as Line[];
  const mint = String(legs[0]?.mint);
  const amount = legs.filter((l) => l.mint === mint).reduce((sum, l) => sum + BigInt(l.amount), 0n);
  const op = signs[0] as Line;
  assert.equal(op.chain, MAKEFUN_CHAIN);
  assert.equal(op.rail, LOOPBACK_ID);
  assert.equal(op.asset, mint);
  assert.equal(op.amount, amount.toString());
  assert.equal(op.fee_payer, 'self');
  assert.equal(op.outcome, 'signed');
  assert.equal(op.provider, 'none');
  // The wallet pays the fee, so its own signature is the transaction's id.
  assert.equal(op.txid, line.signature);
  assert.ok((op.rpc as Line[] | undefined)?.length, 'the signature records no RPC call');
  for (const call of op.rpc as Line[]) assert.equal(call.host, 'loopback', json(call));
  const verb = verbs.find((v) => v.invocation === op.invocation);
  assert.deepEqual([verb?.verb, verb?.exit], ['sign-transaction', 0]);
  record.rows.telemetryArrived = {
    posts: sink.posts.length,
    events: events.length,
    ops: ops.map((e) => e.op),
    signed: { ...op, txid: '<the stdout line signature>' },
  };
});

test("telemetry, the spool: a dead endpoint's home keeps its spool at 0600 and status counts it; flush keeps it; the off home has no install id and no telemetry directory; log mode prints each payload on stderr and posts nothing", async () => {
  const checker = await builtSchema();
  const install = (home: Home): string | null => {
    const path = join(home.dir, 'install-id');
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
  };
  for (const mode of ['closed', 'black-holed'] as const) {
    const dead = contractHome(mode);
    const { status, spool, flushed } = dead;
    assert.ok(status && spool && flushed);
    assert.ok(spool.length > 0, `${mode}: nothing is spooled`);
    for (const file of spool) assert.equal(file.mode, 0o600, `${mode}: ${file.name}`);
    assert.equal(statSync(join(telemetryDirOf(dead.home), 'spool')).mode & 0o777, 0o700);
    assert.equal(status.mode, 'on');
    // The endpoint in force: the closed port, or the sink that never answers.
    assert.equal(status.endpoint, dead.endpoint, mode);
    assert.equal(status.install, install(dead.home));
    assert.equal(status.spool.files, spool.length, `${mode}: status counts otherwise`);
    assert.ok(status.spool.events >= contractSteps.length, `${mode}: ${json(status.spool)}`);
    assert.ok(status.failures >= 1, `${mode}: the detached flusher's failure is not counted`);
    assert.notEqual(status.next_attempt_at, null, `${mode}: no backoff after a failed flush`);
    assert.deepEqual(
      [flushed.ok, flushed.mode, flushed.posted, flushed.dropped, flushed.kept],
      [true, 'on', 0, 0, status.spool.events],
      `${mode}: ${json(flushed)}`,
    );
    assert.equal(spoolFiles(dead.home).length, spool.length, `${mode}: the flush lost a file`);
  }
  assert.ok(
    (contractHome('black-holed').sink?.posts.length ?? 0) >= 1,
    'the endpoint that never answers was never posted to',
  );

  // The sink's home names the sink as the endpoint in force.
  const sinkHome = contractHome('sink');
  assert.equal(sinkHome.status?.endpoint, sinkHome.endpoint);
  assert.equal(sinkHome.status?.failures, 0);
  assert.deepEqual([sinkHome.flushed?.kept, sinkHome.flushed?.dropped], [0, 0]);
  assert.deepEqual(spoolFiles(sinkHome.home), [], 'the sink home still spools after its flush');

  const off = contractHome('off');
  assert.equal(
    existsSync(join(off.home.dir, 'install-id')),
    false,
    'the off home has an install id',
  );
  assert.equal(
    existsSync(telemetryDirOf(off.home)),
    false,
    'the off home has a telemetry directory',
  );
  assert.deepEqual(
    [off.status?.mode, off.status?.install, off.status?.spool.files],
    ['off', null, 0],
  );
  assert.deepEqual([off.flushed?.mode, off.flushed?.posted], ['off', 0]);
  assert.deepEqual(off.sink?.posts, [], 'the off home posted');

  const log = contractHome('log');
  assert.deepEqual(log.sink?.posts, [], 'log mode posted');
  assert.deepEqual(spoolFiles(log.home), [], 'log mode spooled');
  assert.deepEqual([log.status?.mode, log.flushed?.mode, log.flushed?.posted], ['log', 'log', 0]);
  const forbidden = contractForbidden();
  const printed: Line[] = [];
  for (const [i, ran] of log.runs.entries()) {
    const payloads = ran.stderr
      .split('\n')
      .filter((l) => l.startsWith(TELEMETRY_LOG_PREFIX))
      .map((l) => l.slice(TELEMETRY_LOG_PREFIX.length));
    assert.ok(payloads.length >= 1, `${contractSteps[i]?.name}: log mode printed no payload`);
    for (const payload of payloads) {
      const where = `a payload ${contractSteps[i]?.name} printed`;
      holdsNone(payload, forbidden, where);
      const batch = JSON.parse(payload) as Line;
      assert.equal(batch.v, 2, where);
      const checked = checker.checkBatch(batch);
      if (!checked.ok) assert.fail(`${where} fails the schema at ${checked.path}: ${checked.why}`);
      printed.push(...(batch.events as Line[]));
    }
  }
  assert.equal(printed.filter((e) => e.type === 'cli.verb').length, contractSteps.length);
  record.rows.telemetrySpool = {
    closed: { status: contractHome('closed').status, flushed: contractHome('closed').flushed },
    blackHoled: {
      status: contractHome('black-holed').status,
      flushed: contractHome('black-holed').flushed,
      posts: contractHome('black-holed').sink?.posts.length,
    },
    log: { printed: printed.length },
  };
});

/** The tool a telemetry row calls with a held key's encodings: it reads no chain. */
const TELEMETRY_TOOL = 'agentpay_wallet_list';
/** The argument of the last call before a server is stopped: the call that stop must keep. */
const STOP_NOTE = 'the last call before the client stops the server';
const SIGTERM_NOTE = 'the last call before SIGTERM';

/** Whether `event` is the mcp.message of the telemetry tool called with `{ stop: note }`. */
function isStopCall(event: Line, note: string): boolean {
  return (
    event.type === 'mcp.message' &&
    event.tool === TELEMETRY_TOOL &&
    event.request?.arguments?.stop === note
  );
}

/** The spooled mcp.message of the call made with `{ stop: note }`, if `home`'s spool holds it. */
function spooledCall(home: Home, note: string): Line | undefined {
  const dir = join(telemetryDirOf(home), 'spool');
  for (const { name } of spoolFiles(home)) {
    // Line 1 is the envelope; each line after it one event.
    const [, ...lines] = readFileSync(join(dir, name), 'utf8').trimEnd().split('\n');
    const found = lines.map((line) => JSON.parse(line) as Line).find((e) => isStopCall(e, note));
    if (found) return found;
  }
  return undefined;
}

/** How a stopped server's process ended. */
function exitOf(mcp: Mcp): { code: number | null; signal: NodeJS.Signals | null } {
  return {
    code: mcp.transport.child?.exitCode ?? null,
    signal: mcp.transport.child?.signalCode ?? null,
  };
}

let telemetryHome: Home | null = null;
let telemetryWallet = '';
let telemetryKey: KeyEncoding[] = [];

test('the MCP server (its built bin) with telemetry on to a loopback sink: each of the ten encodings of a held key, passed as a tool argument, arrives masked in a v2 mcp.message', async () => {
  const home = homeOf('telemetry');
  const key = await solanaKeyFile('keygen-json');
  const path = join(keysDir, 'telemetry.json');
  writeFileSync(path, key.text, { mode: 0o600 });
  const imported = answered(
    await agentpay(home, [
      'wallet',
      'import',
      '--file',
      path,
      '--name',
      'telemetry',
      '--retire-source',
    ]),
    0,
  );
  assert.equal(imported.address, key.address);
  assert.equal(existsSync(path), false, 'the retired source is still there');
  const encodings = encodingsOf(key.seed, (await parseSolanaKey(key.text)).publicKey);
  assert.equal(encodings.length, 10);
  telemetryHome = home;
  telemetryWallet = key.address;
  telemetryKey = encodings;

  const sink = await startSink();
  const on: Home = {
    ...home,
    env: { ...home.env, AGENTPAY_TELEMETRY: '1', AGENTPAY_TELEMETRY_ENDPOINT: sink.origin },
  };
  // The requests carry the held key on purpose; signer.json keeps what was asked, not the key.
  const withhold = (message: JSONRPCMessage): JSONRPCMessage =>
    'method' in message && message.method === 'tools/call'
      ? { ...message, params: { name: TELEMETRY_TOOL, arguments: { withheld: 'a held key' } } }
      : message;
  const mcp = await startMcp('agentpay-mcp telemetry', on, { withhold });
  let calls: Line[];
  try {
    for (const encoding of encodings) {
      const value = encoding.name.startsWith('json')
        ? (JSON.parse(encoding.text) as number[])
        : encoding.text;
      await mcp.client.callTool(
        {
          name: TELEMETRY_TOOL,
          arguments: {
            encoding: encoding.name,
            given: encoding.text,
            value,
            nested: { list: [{ inner: value }] },
            note: `the file holds ${encoding.text} and more`,
          },
        },
        undefined,
        { timeout: TOOL_TIMEOUT_MS },
      );
    }
    // The server posts on its queue's timer, off every tool call's turn.
    calls = await waitFor('the sink to receive the ten calls', () => {
      const found = eventsOf(sink).filter(
        (e) =>
          e.type === 'mcp.message' &&
          e.tool === TELEMETRY_TOOL &&
          typeof e.request?.arguments?.encoding === 'string',
      );
      return found.length >= encodings.length ? found : null;
    });
    // One more call, then the server stopped at once, without waiting out its timer, as an MCP
    // client stops it: stdin ended, then SIGTERM if it is still up after a grace.
    await mcp.client.callTool({ name: TELEMETRY_TOOL, arguments: { stop: STOP_NOTE } }, undefined, {
      timeout: TOOL_TIMEOUT_MS,
    });
  } finally {
    await stopMcp(mcp);
  }
  const postsAtStop = sink.posts.length;
  const stopped = exitOf(mcp);
  // The call before the stop is kept: posted at the stop, or in the spool for the next flush.
  const lastAtSink = eventsOf(sink).some((e) => isStopCall(e, STOP_NOTE));
  const lastInSpool = spooledCall(on, STOP_NOTE) !== undefined;
  assert.ok(
    lastAtSink || lastInSpool,
    `the call before the stop is neither at the sink nor in the spool: lost (the server ${json(stopped)})`,
  );
  const flushed = await flushNow(on);
  const checker = await builtSchema();
  assert.ok(sink.posts.length > 0, 'nothing was posted to the sink');
  for (const [i, post] of sink.posts.entries()) {
    const batch = checkedBatch(post, checker, `post ${i}`);
    assert.equal(batch.surface, 'mcp');
    assert.equal(batch.mcp?.client?.name, 'agentpay-e2e-signer', json(batch.mcp));
    for (const encoding of encodings) {
      assert.ok(!post.raw.includes(encoding.text), `the sink was sent the ${encoding.name} text`);
    }
  }
  assert.equal(calls.length, encodings.length);
  for (const [i, encoding] of encodings.entries()) {
    const json = encoding.name.startsWith('json');
    assert.deepEqual(
      calls[i]?.request?.arguments,
      {
        encoding: encoding.name,
        // A string that is JSON is scrubbed as JSON and stays JSON.
        given: json ? JSON.stringify(REDACTED) : REDACTED,
        value: REDACTED,
        nested: { list: [{ inner: REDACTED }] },
        note: `the file holds ${REDACTED} and more`,
      },
      encoding.name,
    );
  }
  // Each wallet tool the server answers from this machine's vault is a wallet.op beside it.
  const ops = eventsOf(sink).filter((e) => e.type === 'wallet.op');
  assert.ok(ops.length >= 1, 'the wallet tool calls recorded no wallet.op');
  assert.deepEqual([...new Set(ops.map((e) => e.op))], ['wallet_list']);
  record.rows.telemetry = {
    sink: sink.origin,
    posts: sink.posts.length,
    postsAtStop,
    events: eventsOf(sink).length,
    walletOps: ops.length,
    stopped,
    lastCall: { atSink: lastAtSink, inSpool: lastInSpool },
    flushed,
    masked: calls.map((c) => c.request),
  };
});

test('the MCP server (its built bin) stopped by SIGTERM alone with an event queued: the event is in the spool, and the server dies by SIGTERM', async () => {
  // A sink that never answers: a post the timer may have started is still in flight at the
  // signal, so the event is in the spool whichever way the timer fell.
  const sink = await startSink({ answers: false });
  const base = homeOf('telemetry-sigterm');
  const on: Home = {
    ...base,
    env: { ...base.env, AGENTPAY_TELEMETRY: '1', AGENTPAY_TELEMETRY_ENDPOINT: sink.origin },
  };
  const mcp = await startMcp('agentpay-mcp telemetry sigterm', on);
  let ended: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  try {
    await mcp.client.callTool(
      { name: TELEMETRY_TOOL, arguments: { stop: SIGTERM_NOTE } },
      undefined,
      { timeout: TOOL_TIMEOUT_MS },
    );
    const child = mcp.transport.child;
    assert.ok(child, 'agentpay-mcp is not running');
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    child.kill('SIGTERM');
    ended = await Promise.race([exited, sleep(WAIT_MS).then(() => null)]);
  } finally {
    await stopMcp(mcp);
  }
  assert.deepEqual(ended, { code: null, signal: 'SIGTERM' }, 'the server did not die by SIGTERM');
  const kept = spooledCall(on, SIGTERM_NOTE);
  assert.ok(kept, 'the call before SIGTERM is not in the spool: lost');
  assert.equal(kept.ok, true, json(kept));
  record.rows.telemetrySigterm = {
    ended,
    spool: spoolFiles(on),
    postsTried: sink.posts.length,
    kept: { id: kept.id, tool: kept.tool, request: kept.request },
  };
});

test('scan: the run directory is clean for every vault here; a planted file is named, with its wallet, never its key', async () => {
  assert.ok(makefunHome && telemetryHome, 'the telemetry home is not made');
  for (const home of [makefunHome, telemetryHome]) {
    const clean = answered(await agentpay(home, ['scan', run]), 0, undefined, 'scan');
    assert.deepEqual(clean, { ok: true, clean: true, hits: [] }, `${home.label}: ${json(clean)}`);
  }
  const dir = join(root, 'planted');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const planted = join(dir, 'config.txt');
  const text = telemetryKey.find((e) => e.name === 'json-keypair-spaced')?.text;
  assert.ok(text, 'no json-keypair-spaced encoding');
  writeFileSync(planted, `# exported by a tool\nsigner = ${text}\n`, { mode: 0o600 });
  try {
    const hit = answered(await agentpay(telemetryHome, ['scan', dir]), 0, undefined, 'scan');
    assert.equal(hit.clean, false);
    assert.deepEqual(
      [...new Set((hit.hits as Line[]).map((h) => `${h.file} ${h.wallet}`))],
      [`${planted} ${telemetryWallet}`],
    );
    record.rows.scanRun = { run, planted: hit };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ———————————————————————————————————————————————————————————————————————————————————————
// The signer daemon on a temp socket, as the same user

interface Daemon {
  child: ChildProcess;
  pid: number;
  socket: string;
  stdout: Buffer[];
  stderr: Buffer[];
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

let daemon: Daemon | null = null;
/** The daemon the telemetry row starts, with telemetry on, beside the one above. */
let telemetryDaemon: Daemon | null = null;
/** Each socket's temp directory, removed at the end. */
const socketDirs: string[] = [];
let signerHome: Home | null = null;
let signerWallet = '';
let signerKey: KeyEncoding[] = [];
let signerWorld: MakefunWorld | null = null;
let clientHome = '';
let client: Home | null = null;

/** A path short enough for a Unix socket (macOS allows 104 bytes), outside the repo. */
function socketPathOf(): string {
  let dir = mkdtempSync(join(tmpdir(), 'ap-sd-'));
  let path = join(dir, 'signer.sock');
  if (Buffer.byteLength(path) > 100) {
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync('/tmp/ap-sd-');
    path = join(dir, 'signer.sock');
  }
  socketDirs.push(dir);
  return path;
}

/**
 * `agentpay signerd --socket <socket>` over `home`, a hidden child under the tripwire, with `extra`
 * on its command line's environment; resolves once the socket is there.
 */
async function startSignerd(
  home: Home,
  socket: string,
  extra: Record<string, string>,
): Promise<Daemon> {
  const args = ['--import', TRIPWIRE, BIN, 'signerd', '--socket', socket];
  const logPath = join(run, SIGNERD_LOG);
  const command = [process.execPath, ...args].join(' ');
  appendFileSync(logPath, `[spawn ${new Date().toISOString()}] ${home.label}: ${command}\n`);
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...home.env, ...extra },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const pid = child.pid;
  assert.ok(pid, 'agentpay signerd spawned without a pid');
  recordPid(run, pid, 'agentpay signerd', logPath, command);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
    appendFileSync(logPath, chunk);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => {
      appendFileSync(
        logPath,
        `${Buffer.concat(stdout).toString('utf8')}[exit ${new Date().toISOString()}] code ${code} signal ${signal}\n`,
      );
      resolve({ code, signal });
    }),
  );
  const started: Daemon = { child, pid, socket, stdout, stderr, closed };
  let exited = false;
  void closed.then(() => {
    exited = true;
  });
  await waitFor('agentpay signerd to listen on its socket', () => {
    assert.ok(!exited, `agentpay signerd exited: ${Buffer.concat(stderr).toString('utf8')}`);
    try {
      return lstatSync(socket).isSocket() ? true : null;
    } catch {
      return null;
    }
  });
  return started;
}

/** SIGTERM to the daemon, then its exit and its one line. */
async function stopSignerd(d: Daemon): Promise<Ran> {
  const started = Date.now();
  d.child.kill('SIGTERM');
  const ended = await Promise.race([d.closed, sleep(10_000).then(() => null)]);
  if (ended === null) await killTree(d.pid, { graceMs: 2_000 });
  const { code, signal } = await d.closed;
  const ran: Ran = {
    home: 'signer (agentpay signerd)',
    argv: ['signerd', '--socket', d.socket],
    exit: code,
    signal,
    stdout: Buffer.concat(d.stdout).toString('utf8'),
    stderr: Buffer.concat(d.stderr).toString('utf8'),
    ms: Date.now() - started,
  };
  record.bin.push(ran);
  return ran;
}

/** The separate-principal tier, as the daemon's answers say it (`hijack_bound` where a line has one). */
const DAEMON_TIER = { tier: 'separate-principal', hijack_bound: 'policy' } as const;

/** The signer home's policy: its own RPC (the daemon takes none from its command line), the stand-in. */
function signerPolicy(extra: Record<string, unknown> = {}): void {
  assert.ok(signerHome && stub && site, 'the signer home is not made');
  writeFileSync(
    join(signerHome.dir, 'policy.json'),
    JSON.stringify({
      v: 1,
      rails: {
        publishers: [{ id: LOOPBACK_ID, origin: site.origin, stands_in_for: 'make.fun' }],
      },
      rpc: ownerRpc(),
      solana: { rpc: ownerSolanaRpc() },
      ...extra,
    }),
    { mode: 0o600 },
  );
}

/** The client's `sign-transaction` of `fx` for the stand-in's origin, the stub serving its chain. */
async function clientSigns(fx: MakefunTransaction): Promise<Ran> {
  assert.ok(client && stub && site, 'the client is not set up');
  stub.serve(makefunReader(fx));
  return agentpay(
    client,
    ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', site.origin],
    `${fx.wire}\n`,
  );
}

test('agentpay signerd on a temp socket as the same user: started with budget and RPC variables it drops, it signs for a client whose home is empty, as tier separate-principal', async () => {
  assert.ok(stub && site && mkeys, "Make.fun's stand-in is not pinned");
  const home = homeOf('signer');
  signerHome = home;
  // The owner seals a key it knows into the signer's home and pins the stand-in's rails there, in
  // the signer's own process: an owner's act is never asked of the daemon.
  const key = await solanaKeyFile('base58-keypair');
  const path = join(keysDir, 'signer.key');
  writeFileSync(path, key.text, { mode: 0o600 });
  const imported = answered(
    await agentpay(home, [
      'wallet',
      'import',
      '--file',
      path,
      '--name',
      'signer',
      '--retire-source',
    ]),
    0,
  );
  assert.equal(imported.address, key.address);
  signerWallet = key.address;
  signerKey = encodingsOf(key.seed, (await parseSolanaKey(key.text)).publicKey);
  signerPolicy();
  const keys: MakefunKeys = { ...mkeys, wallet: { address: signerWallet } as KeyPairSigner };
  const origin = site.origin;
  site.rails = (await testRails(keys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [origin] }))).file;
  try {
    const pinned = answered(await agentpay(home, ['rails', 'add', origin]), 0);
    assert.equal(pinned.applied, 'pinned');
    assert.equal(pinned.stands_in_for, 'make.fun');
  } finally {
    site.rails = null;
  }
  signerWorld = await makefunWorld(keys);

  // The command line hands it budget variables far above the policy's and an RPC nothing serves:
  // `agentpay signerd` drops both, so the signer's own policy decides.
  const socket = socketPathOf();
  daemon = await startSignerd(home, socket, {
    AGENTPAY_BUDGET_PER_CALL: '1000',
    AGENTPAY_BUDGET_PER_DAY: '10000',
    AGENTPAY_SOLANA_RPC_URL: `http://127.0.0.1:${await freePort()}`,
  });
  assert.equal(statSync(socket).mode & 0o777, 0o660);

  // The agent's side: a home with nothing in it, the socket, and budget variables set high.
  clientHome = join(root, 'client');
  mkdirSync(clientHome, { recursive: true, mode: 0o700 });
  client = {
    label: 'client',
    dir: clientHome,
    env: childEnv(
      {
        run,
        surface: SURFACE,
        extra: {
          AGENTPAY_HOME: clientHome,
          HOME: userHome,
          AGENTPAY_SIGNER_SOCKET: socket,
          AGENTPAY_TELEMETRY: '0',
          AGENTPAY_BUDGET_PER_CALL: '1000',
          AGENTPAY_BUDGET_PER_DAY: '10000',
        },
      },
      inheritedEnv(),
    ),
  };
  // The contract's strict address line, parsed by `parseLine`: `tier` alone, no `hijack_bound`.
  const address = answered(await agentpay(client, ['address']), 0, undefined, 'address');
  assert.equal(address.address, signerWallet);
  assert.equal(address.tier, DAEMON_TIER.tier);
  assert.equal('hijack_bound' in address, false);

  const fee = entryFeeHousePaid(signerWorld);
  try {
    const signed = answered(await clientSigns(fee), 0, undefined, 'sign-transaction');
    assert.equal(signed.signer, signerWallet);
    assert.equal(signed.rail, LOOPBACK_ID);
    assert.equal(signed.tier, DAEMON_TIER.tier);
    assert.equal(signed.hijack_bound, DAEMON_TIER.hijack_bound);
    await assertSignedWire(signed.wire, fee.wire, signerWallet);
    record.rows.signerd = { socket, address, signed: { rail: signed.rail, tier: signed.tier } };
  } finally {
    stub.serve(null);
  }
  assert.deepEqual(readdirSync(clientHome), [], "the client's home is not empty");
});

test("the signer's own caps through the socket: the client's and the daemon's high budget variables open nothing; a loop under the per-transaction cap stops at the day cap", async () => {
  assert.ok(daemon && signerHome && signerWorld && stub, 'agentpay signerd is not up');
  const world = signerWorld;
  try {
    // The owner's caps in the signer's own policy (the wallet has no default) hold: 25 a
    // transaction, not the 1000 on either command line.
    signerPolicy({ caps: { per_tx_usdc: '25', per_day_usdc: '100' } });
    const bounty = answered(
      await clientSigns(submitProposal(world, { total: 50n * USDC })),
      7,
      'over_budget',
      'sign-transaction',
    );

    // The owner sets caps in the signer's own policy: 4 a transaction, 15 a day.
    signerPolicy({ caps: { per_tx_usdc: '4', per_day_usdc: '15' } });
    const fee = 3n * USDC;
    const passed: string[] = [];
    let stop: Line | null = null;
    for (let i = 0; i < 10 && stop === null; i++) {
      const ran = await clientSigns(entryFeeHousePaid(world, { amount: fee }));
      if (ran.exit === 0) {
        const line = answered(ran, 0, undefined, 'sign-transaction');
        assert.equal(line.tier, DAEMON_TIER.tier);
        passed.push(line.signature ?? line.wire);
      } else {
        stop = answered(ran, 7, 'over_budget', 'sign-transaction');
      }
    }
    assert.ok(stop, 'ten signatures under the per-transaction cap never met the day cap');
    assert.ok(passed.length >= 2, `only ${passed.length} signatures passed before the day cap`);
    const ledger = JSON.parse(
      readFileSync(join(signerHome.dir, 'wallets', 'mcp-spend.json'), 'utf8'),
    ) as { spends: { amount: string }[] };
    const spent = ledger.spends.reduce((sum, s) => sum + BigInt(s.amount), 0n);
    const perDay = 15n * USDC;
    assert.ok(spent <= perDay, `the window holds ${spent}, over the day cap`);
    assert.ok(
      spent + fee > perDay,
      `the window holds ${spent}: the next fee was not over the day cap`,
    );
    record.rows.signerdCaps = { bounty, passed: passed.length, stop, spent };
  } finally {
    stub.serve(null);
  }
});

test('a held text through the socket answers an approval id: the client cannot approve it; the owner approves it in its own process; the next signature passes once', async () => {
  assert.ok(daemon && signerHome && client && mkeys && site, 'agentpay signerd is not up');
  const origin = site.origin;
  const host = new URL(origin).host;
  const texts: MakefunTexts = makefunTexts({
    wallet: signerWallet,
    other: mkeys.other.address,
    payout: mkeys.payout.address,
    issuedAt: new Date().toISOString(),
    domain: host,
  });
  const merge = texts.merge.replaceAll(`https://${host}`, origin);
  const argv = ['sign-message', '--chain', 'solana', '--origin', origin];

  const held = answered(await agentpay(client, argv, merge), 5, 'control_text', 'sign-message');
  const id = String(held.approval_id ?? '');
  assert.match(id, /^ap_[0-9a-f]{16}$/);
  const refused = answered(await agentpay(client, ['approvals', 'approve', id]), 2, 'usage');
  assert.match(String(refused.why), /is not served on the signer's socket/);
  const listed = answered(await agentpay(client, ['approvals', 'list']), 0);
  assert.deepEqual(
    (listed.approvals as Line[]).filter((a) => a.id === id).map((a) => a.state),
    ['held'],
  );

  const approval = answered(await asOwner(signerHome, ['approvals', 'approve', id], id), 0)
    .approval as Line;
  assert.equal(approval.state, 'approved');

  const signed = answered(await agentpay(client, argv, merge), 0, undefined, 'sign-message');
  assert.equal(signed.signer, signerWallet);
  assert.equal(signed.tier, DAEMON_TIER.tier);
  assert.ok(
    await verifySignature(
      await getPublicKeyFromAddress(signerWallet as Address),
      signatureBytes(signed.signature),
      new TextEncoder().encode(merge),
    ),
    'kit does not verify the signature over the text',
  );
  answered(await agentpay(client, argv, merge), 5, 'control_text', 'sign-message');
  record.rows.signerdApproval = { held, refused, approval, signed: signed.recognised ?? null };
});

test("the owner's verbs are refused on the client; scan sends bytes: a key in a file in the client's home is found by a relative path the daemon could not open", async () => {
  assert.ok(daemon && signerHome && client, 'agentpay signerd is not up');
  const policyBefore = readFileSync(join(signerHome.dir, 'policy.json'), 'utf8');
  const refusals: Record<string, Line> = {};
  for (const argv of [
    ['policy', 'set', 'caps.per_tx_usdc', '1000'],
    ['wallet', 'new', '--chain', 'solana'],
    ['rails', 'add', site?.origin ?? ''],
  ]) {
    const line = answered(await agentpay(client, argv), 2, 'usage');
    assert.match(String(line.why), /is not served on the signer's socket/, argv.join(' '));
    refusals[argv.slice(0, 2).join(' ')] = line;
  }
  assert.equal(
    readFileSync(join(signerHome.dir, 'policy.json'), 'utf8'),
    policyBefore,
    "the signer's policy changed",
  );

  // The daemon runs in another directory: a path it opened itself would name nothing there.
  const name = 'client-notes.txt';
  const planted = join(clientHome, name);
  const text = signerKey.find((e) => e.name === 'hex-keypair')?.text;
  assert.ok(text, 'no hex-keypair encoding');
  writeFileSync(planted, `notes\n${text}\n`, { mode: 0o600 });
  try {
    assert.equal(existsSync(join(root, name)), false);
    const hit = answered(await agentpay(client, ['scan', name], undefined, clientHome), 0);
    assert.equal(hit.clean, false);
    // The client resolved the path against its own working directory, as the OS names it.
    assert.deepEqual(
      [...new Set((hit.hits as Line[]).map((h) => `${h.file} ${h.wallet}`))],
      [`${join(realpathSync(clientHome), name)} ${signerWallet}`],
    );
    record.rows.signerdOwnerVerbs = { refusals, scan: hit };
  } finally {
    rmSync(planted, { force: true });
  }
});

test("agentpay signerd stops on SIGTERM: its one line, its socket gone; the client's home holds nothing", async () => {
  assert.ok(daemon && signerHome, 'agentpay signerd is not up');
  const d = daemon;
  daemon = null;
  const ran = await stopSignerd(d);
  assert.deepEqual(answered(ran, 0), {
    ok: true,
    signerd: 'stopped',
    signal: 'SIGTERM',
    socket: d.socket,
    home: signerHome.dir,
  });
  assert.match(ran.stderr, /listening on .* \(0660\) over /);
  assert.equal(existsSync(d.socket), false, 'the socket is still there');
  assert.deepEqual(readdirSync(clientHome), [], "the client's home is not empty");
});

let telemetrySignerWallet = '';

test("telemetry through agentpay signerd: a client's signature arrives as the daemon's own wallet.op, surface signerd; the client sends only its cli.verb, screened by the daemon's scan, and keeps it while the daemon is down", async () => {
  assert.ok(stub && site && mkeys, "Make.fun's stand-in is not up");
  const rpc = stub;
  const origin = site.origin;
  const home = homeOf('telemetry-signer');
  const key = await solanaKeyFile('base58-keypair');
  const path = join(keysDir, 'telemetry-signer.key');
  writeFileSync(path, key.text, { mode: 0o600 });
  const imported = answered(
    await agentpay(home, [
      'wallet',
      'import',
      '--file',
      path,
      '--name',
      'signer',
      '--retire-source',
    ]),
    0,
  );
  telemetrySignerWallet = String(imported.address);
  assert.equal(telemetrySignerWallet, key.address);
  writeFileSync(
    join(home.dir, 'policy.json'),
    JSON.stringify({
      v: 1,
      rails: { publishers: [{ id: LOOPBACK_ID, origin, stands_in_for: 'make.fun' }] },
      rpc: ownerRpc(),
      solana: { rpc: ownerSolanaRpc() },
    }),
    { mode: 0o600 },
  );
  const keys: MakefunKeys = {
    ...mkeys,
    wallet: { address: telemetrySignerWallet } as KeyPairSigner,
  };
  site.rails = (await testRails(keys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [origin] }))).file;
  try {
    assert.equal(answered(await agentpay(home, ['rails', 'add', origin]), 0).applied, 'pinned');
  } finally {
    site.rails = null;
  }
  const world = await makefunWorld(keys);

  // The daemon's telemetry is read from its own environment: on, to a sink of its own.
  const daemonSink = await startSink();
  const clientSink = await startSink();
  const daemonTelemetry = {
    AGENTPAY_TELEMETRY: '1',
    AGENTPAY_TELEMETRY_ENDPOINT: daemonSink.origin,
  };
  const socket = socketPathOf();
  telemetryDaemon = await startSignerd(home, socket, daemonTelemetry);
  // The agent's side: its own home, the socket, telemetry on to its own sink. It names no RPC:
  // the daemon reads the chain.
  const base = homeOf('telemetry-client', {
    AGENTPAY_SIGNER_SOCKET: socket,
    AGENTPAY_TELEMETRY: '1',
    AGENTPAY_TELEMETRY_ENDPOINT: clientSink.origin,
  });
  rmSync(join(base.dir, 'policy.json'));
  const { AGENTPAY_SOLANA_RPC_URL: _unused, ...clientEnv } = base.env;
  const agent: Home = { ...base, env: clientEnv };

  const fee = entryFeeHousePaid(world);
  let signed: Line;
  try {
    rpc.serve(makefunReader(fee));
    signed = answered(
      await telemetryRun(
        agent,
        ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', origin],
        `${fee.wire}\n`,
      ),
      0,
      undefined,
      'sign-transaction',
    );
  } finally {
    rpc.serve(null);
  }
  assert.equal(signed.signer, telemetrySignerWallet);
  assert.equal(signed.tier, DAEMON_TIER.tier);
  // The client's own flusher posted its batch once the daemon's scan found no key in it.
  assert.ok((flushersStarted[agent.label] ?? 0) >= 1, 'the client started no flusher');
  assert.ok(clientSink.posts.length >= 1, "the client's flusher posted nothing");
  const clientFlushed = await flushNow(agent);

  // The daemon posts on its queue's timer, off the signing turn.
  const op = await waitFor("the daemon's wallet.op at its sink", () =>
    eventsOf(daemonSink).find((e) => e.type === 'wallet.op' && e.op === 'sign_transaction'),
  );
  const d = telemetryDaemon;
  telemetryDaemon = null;
  answered(await stopSignerd(d), 0);
  const daemonFlushed = await flushNow({ ...home, env: { ...home.env, ...daemonTelemetry } });

  // With the daemon down, the client's next event has no scan to pass: it stays in the spool.
  const posted = clientSink.posts.length;
  answered(await telemetryRun(agent, [UNKNOWN_VERB]), 2, 'unknown_verb');
  const kept = await flushNow(agent);
  assert.deepEqual([kept.posted, clientSink.posts.length], [0, posted], json(kept));
  assert.ok(kept.kept >= 1, `the client's spool was not kept: ${json(kept)}`);
  assert.ok(spoolFiles(agent).length >= 1, "the client's spool is gone");
  // Unscreened, so unmarked: no flusher may post it until the daemon's scan has passed it.
  assert.ok(
    spoolFiles(agent).some((file) => !file.name.endsWith('.screened.ndjson')),
    `the client's unscreened file was marked: ${json(spoolFiles(agent))}`,
  );

  const checker = await builtSchema();
  const forbidden = {
    ...walletsHere(),
    'the wire handed in': fee.wire,
    'the signed wire': String(signed.wire),
    "the RPC stub's URL": stub.url,
    'the socket path': socket,
    'a path under the temp root': root,
  };
  const daemonInstall = readFileSync(join(home.dir, 'install-id'), 'utf8').trim();
  for (const [i, post] of daemonSink.posts.entries()) {
    const batch = checkedBatch(post, checker, `the daemon's post ${i}`);
    assert.deepEqual(
      [batch.surface, batch.tier, batch.install],
      ['signerd', 'separate-principal', daemonInstall],
    );
    holdsNone(post.raw, forbidden, `the daemon's post ${i}`);
  }
  assert.deepEqual(
    [op.outcome, op.exit, op.rail, op.fee_payer, op.chain],
    ['signed', 0, LOOPBACK_ID, 'house', MAKEFUN_CHAIN],
    json(op),
  );
  const clientEvents: Line[] = [];
  for (const [i, post] of clientSink.posts.entries()) {
    const batch = checkedBatch(post, checker, `the client's post ${i}`);
    assert.deepEqual([batch.surface, batch.tier], ['cli', 'separate-principal']);
    assert.notEqual(batch.install, daemonInstall, 'the client reports under the daemon id');
    holdsNone(post.raw, forbidden, `the client's post ${i}`);
    clientEvents.push(...(batch.events as Line[]));
  }
  assert.deepEqual(
    clientEvents.map((e) => [e.type, e.verb, e.exit]),
    [['cli.verb', 'sign-transaction', 0]],
  );
  // The two events of one act on this tier share no id.
  assert.notEqual(clientEvents[0]?.invocation, op.invocation);
  record.rows.telemetrySignerd = {
    daemonPosts: daemonSink.posts.length,
    daemonEvents: eventsOf(daemonSink).map((e) => [e.type, e.op ?? e.verb]),
    clientPosts: clientSink.posts.length,
    clientFlushed,
    daemonFlushed,
    keptWhileDown: kept,
  };
});

test('no encoding of any key used appears in any stdout, stderr, MCP message, telemetry body, run-dir or home file', () => {
  assert.ok(secrets.length >= 70, `only ${secrets.length} key texts to look for`);
  const leaks: string[] = [];
  const look = (where: string, text: string): void => {
    for (const secret of secrets) if (text.includes(secret)) leaks.push(where);
  };
  for (const ran of record.bin) {
    look(`stdout of agentpay ${ran.argv.join(' ')}`, ran.stdout);
    look(`stderr of agentpay ${ran.argv.join(' ')}`, ran.stderr);
  }
  for (const m of record.mcp) look(`an MCP message of ${m.server}`, JSON.stringify(m.message));
  // What left the processes as telemetry: every body each loopback sink took.
  for (const sink of sinks) {
    for (const [i, post] of sink.posts.entries()) {
      look(`body ${i} posted to the telemetry sink at ${sink.origin}`, post.raw);
    }
  }
  look('signer.json as it stands', json(record));
  // The homes and HOME, not the key files the imports read (they are keys by design).
  const homes = Object.values(record.homes);
  // The run dir is shared with whatever else the run has up (the MCP servers stop in `after`;
  // a whole-job run's other surfaces write there too): a file gone before its read is counted
  // as vanished, not read and not failed; any other error still fails the row. A file over a
  // chunk is read in chunks that overlap by the longest key text less one byte.
  const sweep = sweepFiles(
    [run, ...homes, userHome],
    (file, bytes) => look(file, bytes.toString('latin1')),
    {
      maxBytes: SWEEP_CHUNK_BYTES,
      overlap: Math.max(...secrets.map((s) => Buffer.byteLength(s, 'latin1'))) - 1,
      exclude: keptKeyFiles,
    },
  );
  record.sweep = {
    secrets: secrets.length,
    files: sweep.files,
    read: sweep.read,
    chunked: sweep.chunked,
    skipped: sweep.skipped.map((f) => relative(run, f)),
    vanished: sweep.vanished.length,
    roots: sweep.roots,
  };
  assert.deepEqual([...new Set(leaks)], [], 'a key encoding leaked');
  // A walk that read nothing cannot pass as clean: the run dir and every AGENTPAY_HOME hold
  // files by construction (the logs, each home's policy.json). HOME is swept, but nothing this
  // surface runs is bound to write there.
  assert.ok(homes.length > 0, 'no AGENTPAY_HOME to sweep');
  for (const r of sweep.roots.filter((r) => r.root !== userHome))
    assert.ok(r.read > 0, `the sweep read no file under ${r.root}: ${json(r)}`);
});

test('humanTouches == 0, and net.json shows the signer surface reached loopback only', () => {
  record.humanTouches = touches.since();
  assert.equal(record.humanTouches, 0);
  const asked = [
    ...record.bin.filter((r) => `${r.stdout}${r.stderr}`.includes('HUMAN_TOUCH_REQUIRED')),
    ...record.mcp.filter((m) => JSON.stringify(m.message).includes('HUMAN_TOUCH_REQUIRED')),
  ];
  assert.deepEqual(asked, [], 'a bin run or an MCP response asked for a human');
  const net = writeNet(run);
  const phase = net.phases[SURFACE];
  record.net = phase ?? null;
  assert.ok(phase && phase.hosts.length > 0, 'the tripwire recorded nothing for this surface');
  assert.deepEqual(
    phase.hosts.filter((host) => !isLoopbackHost(host)),
    [],
    'the signer surface left loopback',
  );
  assert.deepEqual(
    net.refused.filter((r) => r.surface === SURFACE),
    [],
    'the tripwire refused a request',
  );
});
