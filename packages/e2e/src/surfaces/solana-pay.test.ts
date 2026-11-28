// The `solana-pay` surface: agentpay pays on Solana from a wallet holding 0 lamports, on
// solana-test-validator 3.1.10 booted for the run from a genesis made for it. The genesis mint
// sits at devnet USDC's address (`4zMMC9sr…`), so the chain the validator stands in for
// (devnet's CAIP-2 id, the only cluster id serve's `solana.network` and the wallet's x402 rail
// take beside mainnet's) has its USDC there: the x402 rail pays only the chain's USDC. A second
// mint, made on chain by the surface, is a token that is not USDC (a cap counts the chain's USDC
// alone, so a fee in it is held).
//
// Actors, each a hidden child under the net tripwire: `solana-payee` (serve() with a `solana`
// block, SPONSOR its fee payer, `ataCreationSponsored`, relay mode off), `solana-relay` (the same
// with relay mode on: RELAY its fee payer, the 0-SOL send relay), and `solana-house` (a Make.fun-
// shaped stand-in built from agentpay's fixtures: the house-paid entry fee, an x402 door for that
// fee, a door that refuses a signed payment, HOUSE its fee payer). The wallet is the built
// `agentpay` bin and the built MCP server over stdio, each home a temp AGENTPAY_HOME outside the
// repo on the file unlock tier with a temp HOME, the run's PAYER key imported into it and its
// source retired.
// Every home's policy is written by the surface as the wallet's owner: the validator's RPC under
// `rpc` and `solana.rpc` (the URLs a caller may name, and the owner's own RPC), the payees it
// pins, the stand-in publisher.
//
// Rows, the PAYER at 0 lamports in every transaction it is in:
// - x402 `exact`: through the SDK (`createAgentpayFetch` with `solanaExact`, its signer behind
//   agentpay's gate), through `agentpay pay` and through the MCP server's `agentpay_fetch`. The
//   payee has no token account at first and `ataCreationSponsored`: the sponsor pays its rent
//   once, read from the chain, and no call after pays any.
// - The house-paid entry fee signed by `agentpay sign-transaction --origin <house>`, the rails
//   pinned on first use from the house's signed test rails file; the wallet-signed wire sent as it
//   is (the fee payer's slot empty) is refused by the node and moves nothing; with the house's
//   signature it lands once, the house first and the wallet second; a second send of the landed
//   wire moves nothing more.
//   That home pins the house's rails AND its door's x402 pin, the same fee payer in both: the
//   fee, bound to no quote, is judged by the rails, the door by its pin.
// - A loop of entry fees stops at the day cap with exit 7.
// - The x402 door with splits, paid from that same home: the escrow's vault, the fund's and the
//   creator's legs exact.
// - A fee in the second mint is held (exit 5 `mint_needs_owner`) until the owner names it under
//   `solana.mint_caps`; then the same payment signs and lands.
// - `agentpay send` self-paid from a second wallet that holds SOL, and relayed from the 0-SOL
//   wallet; a relay-off payee answers 404 on both relay routes.
// - A failed payment says what happened, from the built bin: a wallet short of USDC is exit 4
//   `insufficient_funds` naming the address to fund; a payee that is down is exit 1
//   `payee_unreachable`.
// - A spend is freed only once it provably never landed, proven against finality on the chain,
//   the lapse waited for (never warped): landed payments are counted right after they land; a
//   payment the payee refused after the wallet signed it stays counted, and `status` frees it
//   only once the finalized block height passed the height read at `processed` when it was
//   signed plus 150; a relayed send the relay refused (a relay stand-in in this process that
//   forwards the quote to `solana-relay` and refuses the signed send) is freed the same way; the
//   landed payments, the house-paid fee among them (the house's signature first, the wallet's
//   second), are still counted after the same wait.
// - The delegate allowance, from an agent wallet made by `agentpay wallet new` that holds
//   0 USDC and 0 lamports: the OWNER role signs `agentpay allowance request`'s unsigned approve
//   with its own key in this process (its fee payer and only signer) and lands it, approving the
//   agent as the SPL delegate of the OWNER's USDC account for 2 USDC; the surface, as the wallet's
//   owner, records the allowance in the home's policy. `agentpay pay` then pays the payee from the
//   OWNER's account through the in-process facilitator (the stock layout: two compute-budget
//   instructions, one TransferChecked whose authority is the agent, the memo; no create, no split;
//   SPONSOR the fee payer) until the 2 USDC is spent. The next payment is refused before anything
//   is signed: by the gate itself (the payment built from the allowance and judged on the home's
//   policy: `wallet_role`, the account has no delegate) and by the bin (exit 4
//   `insufficient_funds` naming the allowance, nothing counted). The OWNER approves again (the
//   gate allows the same payment) and revokes in its own wallet; the gate refuses the next
//   payment, the delegation gone, and the bin signs nothing.
// After the rows: solana-funds holds for both mints, and for the allowance's delegate, which owns
// no token account and never the source it paid from; humanTouches == 0; net.json loopback only;
// no encoding of any key used here in any stdout, stderr, MCP message, home or run-dir file
// (`solana-keys.json` and the solana-keygen files the actors read are keys by design). Every
// signature with its fee and balance changes lands in `solana-pay.json`.
//
// Not on the validator, and not claimed here: claims and bets (Make.fun's programs, which this
// validator does not hold; proved offline by the gate's own tests and on Make.fun's side), and
// transaction v1 (Agave 3.1.10 has no v1). Skips with the reason when solana-test-validator
// 3.1.10 is not on PATH.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAgentpayFetch } from '@agentpay/sdk';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  parseLine,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  USDC_MINT_DEVNET,
  type Verb,
} from '@agentpay/solana/contract';
import { type GatePolicy, judgeTransaction } from '@agentpay/solana/gate';
import { encodingsOf, parseSolanaKey } from '@agentpay/solana/keys';
import { createChainReader } from '@agentpay/solana/rpc';
import { createSolanaSigner } from '@agentpay/solana/signer';
import {
  buildExactPayment,
  EXACT_MEMO_PROGRAM,
  type ExactRequirementsInput,
  solanaExact,
} from '@agentpay/solana/x402';
import { loadPolicy, toGatePolicy } from '@agentpay/wallet/policy';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  type Address,
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  type Blockhash,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isSolanaError,
  type KeyPairSigner,
  partiallySignTransaction,
  pipe,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__SIGNATURE_FAILURE,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  unwrapOption,
  verifySignature,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import { getCreateAccountInstruction } from '@solana-program/system';
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction,
  getMintToCheckedInstruction,
  getRevokeInstruction,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import {
  ata,
  DOOR_PATH,
  type HouseEvent,
  QUOTE_PATH,
  REFUSE_PATH,
  REFUSED_ERROR,
  type SolanaHouse,
  SUBMIT_PATH,
  startSolanaHouse,
} from '../actors/solana-house.ts';
import {
  RELAY_PAY_PATH,
  RELAY_QUOTE_PATH,
  SOLANA_PAYEE_PRICE,
  type SolanaPayee,
  startSolanaPayee,
  writeKeygenFile,
} from '../actors/solana-payee.ts';
import { LAMPORTS_PER_SOL, PAYER_USDC, SPONSOR_LAMPORTS } from '../fixtures/solana-genesis.ts';
import { readSolanaKeys, SOLANA_KEYS_FILE, signerFromSeed } from '../fixtures/solana-keys.ts';
import { humanTouchCounter } from '../invariants/human-touch.ts';
import { checkSolanaFunds, fundsReaderOf, SOLANA_FUNDS_FILE } from '../invariants/solana-funds.ts';
import { childEnv, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { freePort } from '../lib/net.ts';
import { isLoopbackHost, writeNet } from '../lib/net-log.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';
import { killTree, PIDS_FILE, type PidRecord } from '../lib/spawn.ts';
import { type RootSweep, SWEEP_CHUNK_BYTES, sweepFiles } from '../lib/sweep-files.ts';
import {
  type SocketReport,
  type Validator,
  validatorOrSkip,
  validatorSockets,
} from '../lib/validator.ts';

const SURFACE = 'solana-pay';
const BIN = join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');
const MCP_BIN = join(REPO_ROOT, 'packages', 'mcp', 'dist', 'bin.js');
const TRIPWIRE = fileURLToPath(new URL('../lib/net-tripwire.ts', import.meta.url));
const BIN_LOG = 'solana-pay-bin.log';
const MCP_LOG = 'solana-pay-mcp-server.log';
/** One bin run's deadline: a vault open stretches its secret with scrypt. */
const BIN_TIMEOUT_MS = 90_000;
const TOOL_TIMEOUT_MS = 90_000;
const QUIT_GRACE_MS = 3_000;
const USDC = 1_000_000n;
/** The second wallet's USDC and SOL at genesis: it pays its own fees. */
const SELF_USDC = 100n * USDC;
const SELF_LAMPORTS = LAMPORTS_PER_SOL;
/** The OWNER's USDC and SOL at genesis: what it approves the agent to draw on, and its fees. */
const OWNER_USDC = 10n * USDC;
const OWNER_LAMPORTS = LAMPORTS_PER_SOL;
/** What the OWNER approves the agent wallet to move: eight of the payee's 0.25 USDC calls. */
const ALLOWANCE_USDC = 2n * USDC;
/** What the surface mints to the PAYER in the mint that is not USDC. */
const TEST_MINT_SUPPLY = 50n * USDC;
/** The relay's fee schedule: 25 bps, at least 0.01 USDC. */
const RELAY_BPS = 25;
const RELAY_MIN = 10_000n;
/** How long a lapse may take: 150 blocks, then finalized (about 16 s at 8 ticks a slot here). */
const LAPSE_TIMEOUT_MS = 180_000;
/** Every field of the relay's quote, the whole wire: no field missing, none extra. */
const QUOTE_FIELDS = [
  'network',
  'asset',
  'to',
  'toTokenAccount',
  'amount',
  'fee',
  'rent',
  'createAccount',
  'feeTo',
  'feeToTokenAccount',
  'feePayer',
  'blockhash',
  'lastValidBlockHeight',
  'payEndpoint',
  'maxComputeUnits',
  'maxPriorityFeeMicroLamports',
].sort();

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

function recordPid(pid: number, label: string, log: string, command: string): void {
  const rec: PidRecord = { pid, label, surface: SURFACE, log, startedAt: Date.now(), command };
  appendFileSync(join(run, PIDS_FILE), `${JSON.stringify(rec)}\n`);
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The run's record

/** One landed transaction: its signature, fee, signers and every balance it changed. */
interface LandedTx {
  label: string;
  signature: string;
  slot: string;
  fee: string;
  feePayer: string;
  signers: string[];
  lamports: { account: string; pre: string; post: string }[];
  tokens: { account: string; owner: string | null; mint: string; pre: string; post: string }[];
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

interface Logged {
  at: string;
  server: string;
  dir: 'client→server' | 'server→client';
  message: JSONRPCMessage;
}

const run = runDir();
// Outside the repo: the vault refuses a git worktree, and HOME is never the developer's.
const root = mkdtempSync(join(tmpdir(), 'agentpay-e2e-solana-pay-'));
const userHome = join(root, 'user');
/** The solana-keygen files the actors read and the import sources: keys by design, unswept. */
const keysDir = join(root, 'keys');
mkdirSync(userHome, { recursive: true });
mkdirSync(keysDir, { recursive: true, mode: 0o700 });
const touches = humanTouchCounter({ run });

const record: {
  root: string;
  rpcUrl?: string;
  mint: string;
  testMint?: string;
  roles: Record<string, string>;
  actors: Record<string, unknown>;
  homes: Record<string, string>;
  rows: Record<string, unknown>;
  transactions: LandedTx[];
  exitsSeen: number[];
  houseLog?: HouseEvent[];
  sockets?: SocketReport;
  funds?: unknown;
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
    byDesign: string[];
  };
  net?: unknown;
  humanTouches?: number;
  bin: Ran[];
  mcp: Logged[];
} = {
  root,
  mint: USDC_MINT_DEVNET,
  roles: {},
  actors: {},
  homes: {},
  rows: {},
  transactions: [],
  exitsSeen: [],
  bin: [],
  mcp: [],
};

/** Every text a key used here can appear in: the ten encodings of each Solana seed, an EVM key. */
const secrets: string[] = [];

async function noteSecret(seed: Uint8Array): Promise<void> {
  const parsed = await parseSolanaKey(Buffer.from(seed).toString('hex'));
  secrets.push(...encodingsOf(seed, parsed.publicKey).map((e) => e.text));
}

function seen(exit: number): void {
  if (!record.exitsSeen.includes(exit)) record.exitsSeen.push(exit);
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The bin

interface Home {
  label: string;
  dir: string;
  env: NodeJS.ProcessEnv;
}

/**
 * `node --import <tripwire> packages/cli/dist/bin.js <argv>` as a hidden child: its own process
 * group, recorded in pids.jsonl, stdin written whole then closed, everything appended to
 * `<run>/solana-pay-bin.log`.
 */
async function agentpay(home: Home, argv: string[], stdin?: string): Promise<Ran> {
  const args = ['--import', TRIPWIRE, BIN, ...argv];
  const started = Date.now();
  const logPath = join(run, BIN_LOG);
  const shown = `agentpay ${argv.join(' ')}`;
  appendFileSync(logPath, `[spawn ${new Date(started).toISOString()}] ${home.label}: ${shown}\n`);
  const child = spawn(process.execPath, args, {
    cwd: root,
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
  recordPid(pid, 'agentpay', BIN_LOG, [process.execPath, ...args].join(' '));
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
  if (code !== null) seen(code);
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

/** The line with the exit it must carry (and the rule, for a refusal); a contract verb's by its schema. */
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

// ———————————————————————————————————————————————————————————————————————————————————————
// The MCP server

/** The MCP stdio client transport over a hidden child (signer.test.ts's), its stderr logged. */
class HiddenStdio implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  child: ChildProcess | null = null;
  private readonly buffer = new ReadBuffer();

  private readonly label: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(label: string, env: NodeJS.ProcessEnv) {
    this.label = label;
    this.env = env;
  }

  async start(): Promise<void> {
    const logPath = join(run, MCP_LOG);
    const args = ['--import', TRIPWIRE, MCP_BIN];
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
    recordPid(pid, this.label, MCP_LOG, command);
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

  private note(dir: Logged['dir'], message: JSONRPCMessage): void {
    record.mcp.push({ at: new Date().toISOString(), server: this.label, dir, message });
  }
}

interface Mcp {
  client: Client;
  transport: HiddenStdio;
}

const servers: Mcp[] = [];

async function startMcp(label: string, home: Home): Promise<Mcp> {
  const transport = new HiddenStdio(label, home.env);
  const client = new Client({ name: 'agentpay-e2e-solana-pay', version: '0.0.0' });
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

// ———————————————————————————————————————————————————————————————————————————————————————
// The validator, its genesis, and what the surface reads of it

/** The second wallet, which holds SOL and pays its own fees: a key made here, never a role. */
const selfSeed = new Uint8Array(randomBytes(32));
const self: KeyPairSigner = await signerFromSeed(Uint8Array.from(selfSeed));

let validator: Validator | null = null;
let launchError: unknown = null;
try {
  validator = await validatorOrSkip({
    run,
    // The run's mint at devnet USDC's address: the chain's USDC, which the x402 rail pays.
    genesis: (roles) => ({
      mint: USDC_MINT_DEVNET as Address,
      tokens: [
        { owner: roles.PAYER.address, amount: PAYER_USDC },
        { owner: roles.OWNER.address, amount: OWNER_USDC },
        { owner: self.address, amount: SELF_USDC },
      ],
      lamports: [
        ...[roles.SPONSOR, roles.HOUSE, roles.RELAY].map((r) => ({
          address: r.address,
          lamports: SPONSOR_LAMPORTS,
        })),
        { address: self.address, lamports: SELF_LAMPORTS },
        // The OWNER signs and pays for its own approve and revoke, in its own wallet.
        { address: roles.OWNER.address, lamports: OWNER_LAMPORTS },
      ],
    }),
  });
} catch (err) {
  launchError = err;
}

if (launchError) {
  // `#` would come out TAP-escaped in the name the orchestrator quotes
  const message = (
    launchError instanceof Error ? launchError.message : String(launchError)
  ).replaceAll('#', '');
  test(`validator launch: ${message}`, () => {
    throw launchError;
  });
} else if (validator) {
  const v = validator;
  const { rpc, roles, genesis } = v;
  const MINT = genesis.mint;
  const PAYER = roles.PAYER.address;
  const SPONSOR = roles.SPONSOR.address;
  const PAYEE = roles.PAYEE.address;
  const HOUSE = roles.HOUSE.address;
  const RELAY = roles.RELAY.address;
  const OWNER = roles.OWNER.address;
  const SELF = self.address;
  const payerAta = genesis.tokenAccounts[PAYER] as Address;
  record.rpcUrl = v.rpcUrl;
  record.roles = { PAYER, SPONSOR, PAYEE, HOUSE, RELAY, OWNER, SELF };

  /** The run's seeds, read back from solana-keys.json (the set whose PAYER is this run's). */
  const set = readSolanaKeys(run)?.sets.find((s) => s.roles.PAYER.address === PAYER);
  assert.ok(set, `no key set in ${SOLANA_KEYS_FILE} for ${PAYER}`);
  const seedOf = (role: 'PAYER' | 'SPONSOR' | 'HOUSE' | 'RELAY' | 'OWNER'): Uint8Array =>
    new Uint8Array(Buffer.from(set.roles[role].seed, 'hex'));
  for (const role of ['PAYER', 'SPONSOR', 'HOUSE', 'RELAY', 'OWNER'] as const)
    await noteSecret(seedOf(role));
  await noteSecret(selfSeed);

  let payee: SolanaPayee | null = null;
  let relay: SolanaPayee | null = null;
  let house: SolanaHouse | null = null;
  let proxy: RefusingRelay | null = null;
  let testMint: Address | null = null;
  let tokenAccountRent = 0n;
  const homes: Record<string, Home> = {};

  after(async () => {
    for (const mcp of servers) await stopMcp(mcp).catch(() => {});
    if (house) record.houseLog = await house.log().catch(() => undefined);
    await Promise.all([payee?.stop(), relay?.stop(), house?.stop(), proxy?.close()]);
    writeFileSync(join(run, 'solana-pay.json'), json(record));
    rmSync(root, { recursive: true, force: true });
    await v.stop();
  });

  // —— chain reads ——

  /** A token account's balance, or null when it does not exist. */
  const tokenBalance = async (account: Address): Promise<bigint | null> => {
    const { value } = await rpc
      .getAccountInfo(account, { commitment: 'confirmed', encoding: 'base64' })
      .send();
    if (value === null) return null;
    return BigInt(
      (await rpc.getTokenAccountBalance(account, { commitment: 'confirmed' }).send()).value.amount,
    );
  };
  const lamportsOf = async (address: Address): Promise<bigint> =>
    (await rpc.getBalance(address, { commitment: 'confirmed' }).send()).value;

  interface RawTx {
    slot: bigint | number;
    transaction: {
      message: { accountKeys: readonly string[]; header: { numRequiredSignatures: number } };
    };
    meta: {
      fee: bigint | number;
      err: unknown;
      preBalances: readonly (bigint | number)[];
      postBalances: readonly (bigint | number)[];
      preTokenBalances?: readonly RawTokenBalance[];
      postTokenBalances?: readonly RawTokenBalance[];
    } | null;
  }
  interface RawTokenBalance {
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: { amount: string };
  }

  /**
   * The landed transaction `signature`, read at `confirmed`: its fee, signers and every balance it
   * changed, in the record. The PAYER held 0 lamports before and after, wherever it is.
   */
  const landed = async (label: string, signature: string): Promise<LandedTx> => {
    const tx = (await poll(
      async () =>
        (await rpc
          .getTransaction(signature as Signature, {
            commitment: 'confirmed',
            encoding: 'json',
            maxSupportedTransactionVersion: 0,
          })
          .send()) as unknown as RawTx | null,
      (t) => t !== null && t.meta !== null,
      { what: `${label} ${signature} at confirmed`, timeoutMs: 60_000, intervalMs: 200 },
    )) as RawTx;
    const meta = tx.meta as NonNullable<RawTx['meta']>;
    assert.equal(meta.err, null, `${label} failed on chain: ${json(meta.err)}`);
    const keys = tx.transaction.message.accountKeys;
    const signers = keys.slice(0, tx.transaction.message.header.numRequiredSignatures);
    const lamports = keys
      .map((account, i) => ({
        account,
        pre: BigInt(meta.preBalances[i] ?? 0).toString(),
        post: BigInt(meta.postBalances[i] ?? 0).toString(),
      }))
      .filter((l, i) => l.pre !== l.post || i < signers.length);
    const tokens = new Map<number, LandedTx['tokens'][number]>();
    for (const [side, list] of [
      ['pre', meta.preTokenBalances ?? []],
      ['post', meta.postTokenBalances ?? []],
    ] as const) {
      for (const b of list) {
        const entry = tokens.get(b.accountIndex) ?? {
          account: keys[b.accountIndex] ?? '',
          owner: b.owner ?? null,
          mint: b.mint,
          pre: '0',
          post: '0',
        };
        entry[side] = b.uiTokenAmount.amount;
        tokens.set(b.accountIndex, entry);
      }
    }
    const rec: LandedTx = {
      label,
      signature,
      slot: String(tx.slot),
      fee: String(meta.fee),
      feePayer: keys[0] ?? '',
      signers,
      lamports,
      tokens: [...tokens.values()],
    };
    record.transactions.push(rec);
    const p = keys.indexOf(PAYER);
    if (p >= 0) {
      assert.equal(BigInt(meta.preBalances[p] ?? -1), 0n, `${label}: the PAYER held lamports`);
      assert.equal(BigInt(meta.postBalances[p] ?? -1), 0n, `${label}: the PAYER holds lamports`);
    }
    return rec;
  };
  const tokenDelta = (tx: LandedTx, account: string): bigint => {
    const t = tx.tokens.find((x) => x.account === account);
    return t === undefined ? 0n : BigInt(t.post) - BigInt(t.pre);
  };
  const lamportDelta = (tx: LandedTx, account: string): bigint => {
    const l = tx.lamports.find((x) => x.account === account);
    return l === undefined ? 0n : BigInt(l.post) - BigInt(l.pre);
  };
  /** The block height the validator sees at `commitment`. */
  const heightAt = async (commitment: 'processed' | 'finalized'): Promise<bigint> =>
    rpc.getBlockHeight({ commitment }).send();
  /** A home's spend `sol_<sha256>` as its ledger holds it: its lapse's signing height, if any. */
  const signedHeightOf = (home: Home, id: string): bigint | null => {
    const file = join(home.dir, 'wallets', 'mcp-spend.json');
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as {
      spends: { paymentId: string; lapse?: { signedHeight?: string } }[];
    };
    const height = ledger.spends.find((s) => s.paymentId === id)?.lapse?.signedHeight;
    return height === undefined ? null : BigInt(height);
  };

  /**
   * `sendTransaction` of a wire as it is, preflight on: what the node answered, a refusal's code
   * and its context (the simulation's error) kept for the record.
   */
  const sendRaw = async (
    wire: string,
  ): Promise<{
    refused: boolean;
    code: unknown;
    message: string;
    detail: string;
    signature: string | null;
    /** The transaction error a preflight failure carries as its cause, by kit's code. */
    cause: unknown;
  }> => {
    try {
      const signature = await rpc
        .sendTransaction(wire as Base64EncodedWireTransaction, {
          encoding: 'base64',
          preflightCommitment: 'confirmed',
        })
        .send();
      return { refused: false, code: null, message: 'taken', detail: '', signature, cause: null };
    } catch (error) {
      const context = isSolanaError(error) ? error.context : {};
      return {
        refused: true,
        code: (context as { __code?: unknown }).__code ?? null,
        message: error instanceof Error ? error.message : String(error),
        detail: JSON.stringify(context, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
        signature: null,
        cause:
          error instanceof Error && isSolanaError(error.cause) ? error.cause.context.__code : null,
      };
    }
  };

  // —— homes and policy ——

  /** The validator under every Solana chain an RPC list names, as the owner writes it. */
  const rpcEntries = (): Record<string, unknown> => ({
    rpc: { [SOLANA_DEVNET]: [v.rpcUrl], [SOLANA_MAINNET]: [v.rpcUrl] },
  });
  const solanaRpc = (): Record<string, string> => ({
    [SOLANA_DEVNET]: v.rpcUrl,
    [SOLANA_MAINNET]: v.rpcUrl,
  });

  /** `<home>/policy.json` as the wallet's owner writes it: the validator's RPC and `fields`. */
  const writePolicy = (home: Home, fields: Record<string, unknown> = {}): void => {
    const { solana, ...rest } = fields as { solana?: Record<string, unknown> };
    const file = {
      v: 1,
      ...rest,
      solana: { rpc: solanaRpc(), ...(solana ?? {}) },
      ...rpcEntries(),
    };
    writeFileSync(join(home.dir, 'policy.json'), JSON.stringify(file, null, 2), { mode: 0o600 });
  };

  const homeOf = (label: string): Home => {
    const dir = join(root, label);
    record.homes[label] = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = childEnv(
      {
        run,
        surface: SURFACE,
        extra: {
          AGENTPAY_HOME: dir,
          HOME: userHome,
          AGENTPAY_UNLOCK: 'file',
          AGENTPAY_SOLANA_RPC_URL: v.rpcUrl,
          AGENTPAY_TELEMETRY: '0',
        },
      },
      inheritedEnv(),
    );
    const home = { label, dir, env };
    homes[label] = home;
    writePolicy(home);
    return home;
  };

  /** Seals `seed`'s key into `home` from a key file it then retires: no plaintext copy is left. */
  const importKey = async (home: Home, seed: Uint8Array, name: string): Promise<Line> => {
    const parsed = await parseSolanaKey(Buffer.from(seed).toString('hex'));
    const text = encodingsOf(seed, parsed.publicKey).find((e) => e.name === 'base58-keypair');
    assert.ok(text, 'no base58-keypair encoding');
    const path = join(keysDir, `${home.label}-${name}.key`);
    writeFileSync(path, `${text.text}\n`, { mode: 0o600 });
    const line = answered(
      await agentpay(home, ['wallet', 'import', '--file', path, '--name', name, '--retire-source']),
      0,
    );
    assert.equal(line.address, parsed.address);
    assert.equal(existsSync(path), false, 'the import left its source behind');
    return line;
  };

  /**
   * The limits the owner writes in each home whose rows read what is left of the day: 25 USDC a
   * payment and 100 a day (the wallet has no default limit, so a row that counts proves an
   * owner's limit).
   */
  const OWNER_CAPS = { caps: { per_tx_usdc: '25', per_day_usdc: '100' } };

  /** What `status` says is left of the day's USDC, its lapse sweep run first. */
  const leftToday = async (home: Home): Promise<bigint> => {
    const line = answered(await agentpay(home, ['status']), 0);
    assert.notEqual(line.caps.left_today_usdc, null, `${home.label} has no daily limit written`);
    return BigInt(line.caps.left_today_usdc as string);
  };

  // —— the house ——

  /** The house home's policy: the stand-in publisher and the door's x402 pin, and `solana`. */
  const housePolicy = (solana: Record<string, unknown> = {}): Record<string, unknown> => {
    assert.ok(house, 'the house is not up');
    return {
      ...OWNER_CAPS,
      rails: {
        publishers: [{ id: house.setup.railsId, origin: house.url, stands_in_for: 'make.fun' }],
      },
      x402: {
        origins: [
          {
            origin: house.url,
            network: SOLANA_DEVNET,
            pay_to: house.setup.escrow,
            fee_payer: HOUSE,
          },
        ],
      },
      solana,
    };
  };

  const houseQuote = async (body: Record<string, unknown>): Promise<Line> => {
    assert.ok(house, 'the house is not up');
    const res = await fetch(`${house.url}${QUOTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wallet: PAYER, ...body }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Line;
  };
  const houseSubmit = async (wire: string): Promise<{ status: number; body: Line }> => {
    assert.ok(house, 'the house is not up');
    const res = await fetch(`${house.url}${SUBMIT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wire }),
    });
    return { status: res.status, body: (await res.json()) as Line };
  };
  const signFee = (home: Home, wire: string): Promise<Ran> => {
    assert.ok(house, 'the house is not up');
    return agentpay(
      home,
      ['sign-transaction', '--chain', SOLANA_DEVNET, '--origin', house.url],
      `${wire}\n`,
    );
  };
  /** The settled payment's signature from a PAYMENT-RESPONSE header. */
  const settledSignature = (header: string | undefined | null): string => {
    assert.ok(header, 'no PAYMENT-RESPONSE header');
    const settled = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Line;
    assert.equal(settled.success, true, json(settled));
    assert.equal(typeof settled.transaction, 'string');
    return settled.transaction as string;
  };
  /**
   * The signed wire is the one that came with only the wallet's slot filled: the same message
   * bytes, the same slots in their order, every other slot as it was, the wallet's verified by kit.
   */
  const assertSignedWire = async (signed: string, original: string): Promise<void> => {
    const decoder = getTransactionDecoder();
    const before = decoder.decode(getBase64Encoder().encode(original));
    const now = decoder.decode(getBase64Encoder().encode(signed));
    assert.deepEqual(new Uint8Array(now.messageBytes), new Uint8Array(before.messageBytes));
    assert.deepEqual(Object.keys(now.signatures), Object.keys(before.signatures));
    for (const [slot, signature] of Object.entries(now.signatures)) {
      if (slot !== PAYER) {
        assert.deepEqual(signature, before.signatures[slot as Address], `slot ${slot} changed`);
        continue;
      }
      assert.ok(signature, "the wallet's slot is empty");
      assert.ok(
        await verifySignature(
          await getPublicKeyFromAddress(PAYER),
          signature,
          new Uint8Array(now.messageBytes),
        ),
        "kit does not verify the wallet's signature over the message bytes",
      );
    }
  };

  // ———————————————————————————————————————————————————————————————————————————————————
  // The rows

  test('the bin and the MCP server are built; a second mint is made on chain; the payee, the relay and the house are up', async () => {
    for (const file of [BIN, MCP_BIN]) {
      assert.ok(existsSync(file), `${file} is not built: drop --no-build, or run pnpm -r build`);
    }
    const rel = relative(REPO_ROOT, realpathSync(root));
    assert.ok(rel.startsWith(`..${sep}`), `${root} is inside the repo`);
    tokenAccountRent = await rpc.getMinimumBalanceForRentExemption(165n).send();

    // A 6-decimal token that is not USDC: SPONSOR pays, a key made here mints it to the PAYER.
    const mintAccount = await generateKeyPairSigner();
    const authority = await generateKeyPairSigner();
    const payerTestAta = await ata(PAYER, mintAccount.address);
    const mintRent = await rpc.getMinimumBalanceForRentExemption(82n).send();
    const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const made = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(roles.SPONSOR, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
        (m) =>
          appendTransactionMessageInstructions(
            [
              getCreateAccountInstruction({
                payer: roles.SPONSOR,
                newAccount: mintAccount,
                lamports: mintRent,
                space: 82,
                programAddress: TOKEN_PROGRAM_ADDRESS,
              }),
              getInitializeMint2Instruction({
                mint: mintAccount.address,
                decimals: 6,
                mintAuthority: authority.address,
              }),
              getCreateAssociatedTokenIdempotentInstruction({
                payer: roles.SPONSOR,
                ata: payerTestAta,
                owner: PAYER,
                mint: mintAccount.address,
              }),
              getMintToCheckedInstruction({
                mint: mintAccount.address,
                token: payerTestAta,
                mintAuthority: authority,
                amount: TEST_MINT_SUPPLY,
                decimals: 6,
              }),
            ],
            m,
          ),
      ),
    );
    const madeSignature = getSignatureFromTransaction(made);
    // the validator's first transaction waits for fees to stabilize: poll, never assume a fast one
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(made), {
        encoding: 'base64',
        preflightCommitment: 'confirmed',
      })
      .send();
    await landed('the second mint, made and minted to the PAYER', madeSignature);
    testMint = mintAccount.address;
    record.testMint = testMint;
    assert.equal(await tokenBalance(payerTestAta), TEST_MINT_SUPPLY);

    const sponsorKey = writeKeygenFile(keysDir, 'sponsor', seedOf('SPONSOR'), SPONSOR);
    const relayKey = writeKeygenFile(keysDir, 'relay', seedOf('RELAY'), RELAY);
    const houseKey = writeKeygenFile(keysDir, 'house', seedOf('HOUSE'), HOUSE);
    [payee, relay, house] = await Promise.all([
      startSolanaPayee(run, {
        name: 'solana-payee',
        rpcUrl: v.rpcUrl,
        network: SOLANA_DEVNET,
        payTo: PAYEE,
        feePayerKeyFile: sponsorKey,
        feePayer: SPONSOR,
        ataCreationSponsored: true,
      }),
      startSolanaPayee(run, {
        name: 'solana-relay',
        rpcUrl: v.rpcUrl,
        network: SOLANA_DEVNET,
        payTo: PAYEE,
        feePayerKeyFile: relayKey,
        feePayer: RELAY,
        relay: { bps: RELAY_BPS, minAmount: RELAY_MIN },
      }),
      startSolanaHouse(run, {
        rpcUrl: v.rpcUrl,
        chain: SOLANA_DEVNET,
        keyFile: houseKey,
        house: HOUSE,
        mints: [MINT, mintAccount.address],
      }),
    ]);
    for (const actor of [payee, relay]) secrets.push(...actor.secrets);
    proxy = await refusingRelay(relay.url);
    record.actors = {
      payee: { url: payee.url, doc: payee.doc },
      relay: { url: relay.url, doc: relay.doc },
      house: house.setup,
      refusingRelay: proxy.url,
    };
    await landed(
      'the house opens the vault, fund and creator accounts',
      house.setup.setupSignature,
    );
    assert.equal(payee.doc.asset, MINT, "the payee's mint is not the chain's USDC");
    assert.equal(relay.doc.relay?.feeTo, PAYEE);
  });

  test('the SDK: createAgentpayFetch with solanaExact pays the payee from the 0-SOL wallet, behind the gate; the sponsor pays the payee account rent once', async () => {
    assert.ok(payee, 'the payee is not up');
    const payeeAta = await ata(PAYEE, MINT);
    assert.equal(await tokenBalance(payeeAta), null, 'the payee has a token account already');
    const policy: GatePolicy = {
      self_fee_lamports_per_day: 0n,
      sol_cap_lamports: 0n,
      unlisted_leg_bps: 0,
      mints: {},
      payout_wallets: [],
      x402: {
        origins: [{ origin: payee.url, network: SOLANA_DEVNET, pay_to: PAYEE, fee_payer: SPONSOR }],
        unlisted_per_day_usdc: 0n,
      },
      relays: [],
      send_to: [],
      text_allow_effects: [],
      per_tx_usdc: USDC,
      per_day_usdc: 5n * USDC,
    };
    const reader = createChainReader({ rpcUrl: v.rpcUrl });
    const decisions: Line[] = [];
    const signer = createSolanaSigner({
      address: PAYER,
      judge: {
        async transaction(request) {
          const decision = await judgeTransaction({
            wire: request.wire,
            encoding: request.encoding,
            wallet: PAYER,
            chain: SOLANA_DEVNET,
            rails: [],
            policy,
            reader,
            ...(request.quote === undefined ? {} : { quote: request.quote }),
          });
          decisions.push({ kind: decision.kind, rail: 'rail' in decision ? decision.rail : null });
          return decision;
        },
        message() {
          throw new Error('the SDK row signs no message');
        },
      },
      unseal: async () => seedOf('PAYER'),
    });
    const paid = createAgentpayFetch({
      rails: [solanaExact({ signer, reader, chains: [SOLANA_DEVNET] })],
      budget: { perCall: USDC, perDay: 5n * USDC },
    });
    const sponsorBefore = await lamportsOf(SPONSOR);
    const res = await paid(payee.routeUrl);
    const body = (await res.json()) as Line;
    assert.equal(res.status, 200, json(body));
    assert.equal(body.report, 'paid');
    assert.deepEqual(decisions, [{ kind: 'allow', rail: payee.url }]);
    const tx = await landed(
      'the SDK pays the payee',
      settledSignature(res.headers.get('payment-response')),
    );
    assert.equal(tx.feePayer, SPONSOR);
    assert.deepEqual(tx.signers, [SPONSOR, PAYER]);
    assert.equal(tokenDelta(tx, payeeAta), SOLANA_PAYEE_PRICE);
    assert.equal(tokenDelta(tx, payerAta), -SOLANA_PAYEE_PRICE);
    // The rent read from the chain (6 960 lamports a byte here, 5 080 on mainnet: never a constant).
    assert.equal(
      lamportDelta(tx, SPONSOR),
      -(BigInt(tx.fee) + tokenAccountRent),
      'the sponsor paid the fee and the payee account rent, no more',
    );
    assert.equal(await lamportsOf(SPONSOR), sponsorBefore - BigInt(tx.fee) - tokenAccountRent);
    assert.equal(await tokenBalance(payeeAta), SOLANA_PAYEE_PRICE);
    record.rows.sdk = { decisions, signature: tx.signature, rent: tokenAccountRent.toString() };
  });

  test('a relay-off payee answers 404 on both relay routes; the relay-mode payee quotes the wire', async () => {
    assert.ok(payee && relay, 'the payees are not up');
    const query = `?to=${OWNER}&amount=${USDC}`;
    const offQuote = await fetch(`${payee.url}${RELAY_QUOTE_PATH}${query}`);
    const offPay = await fetch(`${payee.url}${RELAY_PAY_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction: 'AQID', paymentId: randomUUID() }),
    });
    await Promise.all([offQuote.body?.cancel(), offPay.body?.cancel()]);
    assert.equal(offQuote.status, 404);
    assert.equal(offPay.status, 404);
    const quoted = await fetch(`${relay.url}${RELAY_QUOTE_PATH}${query}`);
    const quote = (await quoted.json()) as Line;
    assert.equal(quoted.status, 200, json(quote));
    assert.deepEqual(Object.keys(quote).sort(), QUOTE_FIELDS);
    assert.equal(quote.network, SOLANA_DEVNET);
    assert.equal(quote.asset, MINT);
    assert.equal(quote.feePayer, RELAY);
    assert.equal(quote.feeTo, PAYEE);
    assert.equal(quote.createAccount, false);
    assert.equal(quote.fee, RELAY_MIN.toString(), '25 bps of 1 USDC is under the 0.01 floor');
    record.rows.relayRoutes = { off: [offQuote.status, offPay.status], quote };
  });

  test('agentpay pay: the same call through the built bin, from the 0-SOL wallet; no rent this time', async () => {
    assert.ok(payee && house, 'the actors are not up');
    const home = homeOf('x402');
    writePolicy(home, {
      ...OWNER_CAPS,
      x402: {
        origins: [
          { origin: payee.url, network: SOLANA_DEVNET, pay_to: PAYEE, fee_payer: SPONSOR },
          {
            origin: house.url,
            network: SOLANA_DEVNET,
            pay_to: house.setup.escrow,
            fee_payer: HOUSE,
          },
        ],
      },
    });
    await importKey(home, seedOf('PAYER'), 'payer');
    const line = answered(await agentpay(home, ['pay', payee.routeUrl, '--max-price', '1']), 0);
    assert.equal(line.status, 200, json(line));
    assert.deepEqual(
      (line.paid as Line[]).map((p) => [p.scheme, p.network, p.amount]),
      [['exact', SOLANA_DEVNET, SOLANA_PAYEE_PRICE.toString()]],
    );
    const tx = await landed(
      'agentpay pay pays the payee',
      settledSignature(line.headers['payment-response']),
    );
    assert.equal(tx.feePayer, SPONSOR);
    assert.equal(tokenDelta(tx, await ata(PAYEE, MINT)), SOLANA_PAYEE_PRICE);
    assert.equal(lamportDelta(tx, SPONSOR), -BigInt(tx.fee), 'the sponsor paid a rent again');
    record.rows.pay = { paid: line.paid, signature: tx.signature };
  });

  test('agentpay_fetch: the same call through the MCP server over stdio', async () => {
    assert.ok(payee, 'the payee is not up');
    const home = homes.x402;
    assert.ok(home, 'the x402 home is not made');
    const mcp = await startMcp('agentpay-mcp x402', home);
    try {
      const fetched = await tool(mcp, 'agentpay_fetch', {
        url: payee.routeUrl,
        method: 'GET',
        maxPrice: '1',
      });
      assert.equal(fetched.isError, false, json(fetched.body));
      assert.equal(fetched.body.status, 200, json(fetched.body));
      assert.deepEqual(
        (fetched.body.paid as Line[]).map((p) => [p.network, p.amount]),
        // the MCP tool answers USDC in decimal, the CLI in base units
        [[SOLANA_DEVNET, '0.25']],
      );
      const headers = fetched.body.headers as Record<string, string>;
      const tx = await landed(
        'agentpay_fetch pays the payee',
        settledSignature(headers['payment-response']),
      );
      assert.equal(tx.feePayer, SPONSOR);
      assert.equal(lamportDelta(tx, SPONSOR), -BigInt(tx.fee));
      assert.equal(tokenDelta(tx, payerAta), -SOLANA_PAYEE_PRICE);
      record.rows.mcpFetch = { paid: fetched.body.paid, signature: tx.signature };
    } finally {
      await stopMcp(mcp);
    }
  });

  test('a failed payment says what happened, from the built bin: too little USDC is exit 4 naming the address to fund; a payee that is down is exit 1', async () => {
    assert.ok(payee, 'the payee is not up');
    const home = homeOf('empty');
    writePolicy(home, {
      x402: {
        origins: [{ origin: payee.url, network: SOLANA_DEVNET, pay_to: PAYEE, fee_payer: SPONSOR }],
      },
    });
    const made = answered(
      await agentpay(home, ['wallet', 'new', '--chain', SOLANA_DEVNET]),
      0,
      undefined,
      'wallet new',
    );
    const short = answered(
      await agentpay(home, ['pay', payee.routeUrl, '--max-price', '1']),
      4,
      'insufficient_funds',
    );
    assert.match(String(short.why), new RegExp(`fund ${made.address}`));
    assert.match(String(short.why), /Nothing was signed/);
    const closed = await freePort();
    const x402 = homes.x402;
    assert.ok(x402, 'the x402 home is not made');
    const down = answered(
      await agentpay(x402, ['pay', `http://127.0.0.1:${closed}/v1/report`, '--max-price', '1']),
      1,
      'payee_unreachable',
    );
    record.rows.failuresSayWhy = { short, down };
  });

  let refusedX402: {
    amount: bigint;
    leftBefore: bigint;
    id: string;
    signedHeight: bigint | null;
  } | null = null;

  test('a refused spend stays counted (1): a payment the payee refuses after the wallet signed it is exit 4 payee_refused, never lands, and stays counted', async () => {
    assert.ok(house, 'the house is not up');
    const home = homes.x402;
    assert.ok(home, 'the x402 home is not made');
    const amount = USDC;
    const before = await leftToday(home);
    // The CLI's and the MCP's payments landed moments ago: both still counted.
    assert.equal(before, 100n * USDC - 2n * SOLANA_PAYEE_PRICE, 'a landed payment was freed');
    const url = `${house.url}${REFUSE_PATH}/closed-bounty?amount=${amount}&fund=0`;
    const refused = answered(
      await agentpay(home, [
        'pay',
        url,
        '--max-price',
        '2',
        '--header',
        `Idempotency-Key:${randomUUID()}`,
      ]),
      4,
      'payee_refused',
    );
    const events = (await house.log()).filter(
      (e) => e.route === REFUSE_PATH && e.kind === 'refused',
    );
    // What the wallet's sweep reads of the payment's blockhash at once (the sweep reads at
    // `finalized`): a blockhash newer than the finalized bank is not in its queue yet.
    const blockhash = events[0]?.blockhash as string;
    const valid = async (commitment: 'finalized' | 'confirmed'): Promise<boolean> =>
      (await rpc.isBlockhashValid(blockhash as Blockhash, { commitment }).send()).value;
    const justAfter = { finalized: await valid('finalized'), confirmed: await valid('confirmed') };
    const after = await leftToday(home);
    const id = `sol_${events[0]?.messageSha256}`;
    const signedHeight = signedHeightOf(home, id);
    refusedX402 = { amount, leftBefore: after, id, signedHeight };
    record.rows.refusedX402 = {
      refused,
      before: before.toString(),
      after: after.toString(),
      event: events[0],
      blockhashJustAfter: justAfter,
      signedHeight: signedHeight?.toString() ?? null,
      finalizedHeightJustAfter: (await heightAt('finalized')).toString(),
    };
    assert.match(String(refused.why), new RegExp(REFUSED_ERROR));
    assert.equal(events.length, 1, 'the house did not get exactly one signed payment');
    assert.equal(events[0]?.wallet, PAYER);
    // never on chain: the escrow's vault holds nothing in the USDC mint
    assert.equal(await tokenBalance(await ata(house.setup.escrow, MINT)), 0n);
    assert.equal(
      before - after,
      amount,
      `the refused payment is not counted: status freed it at once (its blockhash, valid at ` +
        `confirmed: ${justAfter.confirmed}, at finalized: ${justAfter.finalized})`,
    );
    assert.ok(signedHeight !== null, 'the refused payment was counted with no signing height');
  });

  let houseFee: { signature: string; leftAfter: bigint | null } | null = null;

  test('the house-paid entry fee: sign-transaction against the pinned stand-in rails; the wallet-signed wire alone is refused by the node and moves nothing; the house lands it once, first signer; a second send of the landed wire moves nothing more', async () => {
    assert.ok(house, 'the house is not up');
    const home = homeOf('house');
    // One origin, two pins: the house's rails AND its door's x402 pin, with the same fee payer.
    // The fee, bound to no quote, is judged by the rails; the door by the pin.
    writePolicy(home, housePolicy());
    await importKey(home, seedOf('PAYER'), 'payer');
    const accounts = house.setup.accounts.find((a) => a.mint === MINT);
    assert.ok(accounts, 'the house opened no accounts in the USDC mint');
    const quote = await houseQuote({
      slug: 'paid-bounty',
      amount: '5000000',
      fund: '750000',
      creator: '500000',
    });
    const signedRan = await signFee(home, quote.wire as string);
    const signed = answered(signedRan, 0, undefined, 'sign-transaction');
    assert.equal(signed.rail, house.setup.railsId);
    assert.equal(signed.signer, PAYER);
    assert.equal(signed.message_sha256, quote.message_sha256);
    await assertSignedWire(signed.wire, quote.wire as string);
    const pinned = answered(await agentpay(home, ['rails', 'list']), 0);
    assert.deepEqual(
      (pinned.rails as Line[]).map((r) => [r.id, r.stands_in_for, r.origins]),
      [[house.setup.railsId, 'make.fun', [house.url]]],
    );

    // The wallet-signed wire as it is, the fee payer's slot empty: the node refuses it.
    const balances = async (): Promise<(bigint | null)[]> =>
      Promise.all([payerAta, accounts.vault, accounts.fund, accounts.creator].map(tokenBalance));
    const before = await balances();
    const alone = await sendRaw(signed.wire as string);
    assert.equal(alone.refused, true, 'the node took a wire the fee payer never signed');
    // Agave 3.1.10 refuses it in preflight: signature verification (-32003), or the simulation's
    // own signature check (-32002 with SignatureFailure).
    assert.ok(
      alone.code ===
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE ||
        (alone.code === SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE &&
          alone.cause === SOLANA_ERROR__TRANSACTION_ERROR__SIGNATURE_FAILURE),
      `the node refused it for another reason: ${alone.message} ${String(alone.cause)} ${alone.detail}`,
    );
    await sleep(1_000);
    assert.deepEqual(await balances(), before, 'the unsigned-by-the-house wire moved something');

    // The same wire with the house's signature lands once.
    const submitted = await houseSubmit(signed.wire as string);
    assert.equal(submitted.status, 200, json(submitted.body));
    const tx = await landed('the house-paid entry fee', submitted.body.signature as string);
    assert.deepEqual(tx.signers, [HOUSE, PAYER], 'the house is not first and the wallet second');
    const q = quote.quote as Line;
    assert.equal(tokenDelta(tx, accounts.vault), BigInt(q.pot));
    assert.equal(tokenDelta(tx, accounts.fund), BigInt(q.fund));
    assert.equal(tokenDelta(tx, accounts.creator), BigInt(q.creator));
    assert.equal(tokenDelta(tx, payerAta), -5n * USDC);
    assert.equal(lamportDelta(tx, HOUSE), -BigInt(tx.fee), 'the house paid more than the fee');

    // Once landed, nothing lands it again: the node, then the house.
    const landedBalances = await balances();
    const again = await sendRaw(submitted.body.wire as string);
    if (!again.refused)
      assert.equal(again.signature, tx.signature, 'a resend answered another one');
    await sleep(1_000);
    assert.deepEqual(await balances(), landedBalances, 'the landed wire moved something twice');
    const statuses = await rpc.getSignatureStatuses([tx.signature as Signature]).send();
    assert.equal(statuses.value[0]?.err ?? null, null);
    const houseAgain = await houseSubmit(signed.wire as string);
    assert.equal(houseAgain.status, 409);
    assert.equal(houseAgain.body.error, 'already_landed');
    // Landed moments ago, the house's signature first: counted.
    const leftNow = await leftToday(home);
    assert.equal(leftNow, 95n * USDC, 'the landed house-paid fee was freed right after landing');
    houseFee = { signature: tx.signature, leftAfter: null };
    record.rows.houseFee = {
      quote: q,
      signed: { rail: signed.rail, message_sha256: signed.message_sha256 },
      alone,
      again,
      houseAgain: houseAgain.body,
      pinned: pinned.rails,
    };
  });

  test('the x402 door with splits: agentpay pay pays the escrow, the fund and the creator, each leg exact, the house the fee payer', async () => {
    assert.ok(house, 'the house is not up');
    // the house home pins the door beside the house's rails: one origin, two pins
    const home = homes.house;
    assert.ok(home, 'the house home is not made');
    const accounts = house.setup.accounts.find((a) => a.mint === MINT);
    assert.ok(accounts, 'the house opened no accounts in the USDC mint');
    const url = `${house.url}${DOOR_PATH}/door-bounty?amount=5000000&fund=750000&creator=500000`;
    const challenge = await fetch(url);
    const required = JSON.parse(
      Buffer.from(challenge.headers.get('payment-required') ?? '', 'base64').toString('utf8'),
    ) as Line;
    await challenge.body?.cancel();
    assert.equal(challenge.status, 402);
    const accept = (required.accepts as Line[])[0] as Line;
    assert.deepEqual(accept.extra.splits, [
      { payTo: house.setup.fundWallet, amount: '750000' },
      { payTo: house.setup.creatorWallet, amount: '500000' },
    ]);
    assert.equal(accept.payTo, house.setup.escrow);
    assert.equal(accept.extra.feePayer, HOUSE);
    assert.deepEqual(accept.extra.transactionVersions, [0]);
    const line = answered(await agentpay(home, ['pay', url, '--max-price', '6']), 0);
    assert.equal(line.status, 200, json(line));
    const tx = await landed(
      'the x402 door with splits',
      settledSignature(line.headers['payment-response']),
    );
    assert.deepEqual(tx.signers, [HOUSE, PAYER]);
    assert.equal(
      tokenDelta(tx, accounts.vault),
      3_750_000n,
      'the escrow is not paid the remainder',
    );
    assert.equal(tokenDelta(tx, accounts.fund), 750_000n);
    assert.equal(tokenDelta(tx, accounts.creator), 500_000n);
    assert.equal(tokenDelta(tx, payerAta), -5n * USDC);
    assert.equal(lamportDelta(tx, HOUSE), -BigInt(tx.fee));
    record.rows.door = { accept, paid: line.paid, signature: tx.signature };
  });

  test('a cap counts what it names: a fee in a mint that is not USDC is held (exit 5 mint_needs_owner) until the owner caps it in solana.mint_caps; then the same payment signs and lands', async () => {
    assert.ok(house && testMint, 'the house or the second mint is not up');
    const home = homes.house;
    assert.ok(home, 'the house home is not made');
    const accounts = house.setup.accounts.find((a) => a.mint === testMint);
    assert.ok(accounts, 'the house opened no accounts in the second mint');
    const terms = { slug: 'token-bounty', mint: testMint, amount: '2000000', fund: '300000' };
    const first = await houseQuote(terms);
    const held = answered(
      await signFee(home, first.wire as string),
      5,
      'mint_needs_owner',
      'sign-transaction',
    );
    assert.match(String(held.why), /solana\.mint_caps/);
    // The owner names the mint's cap in the policy, as the hold says.
    writePolicy(
      home,
      housePolicy({
        mint_caps: { [SOLANA_DEVNET]: { [testMint]: { per_tx: '5000000', per_day: '10000000' } } },
      }),
    );
    const quote = await houseQuote(terms);
    const signed = answered(
      await signFee(home, quote.wire as string),
      0,
      undefined,
      'sign-transaction',
    );
    await assertSignedWire(signed.wire, quote.wire as string);
    const submitted = await houseSubmit(signed.wire as string);
    assert.equal(submitted.status, 200, json(submitted.body));
    const tx = await landed('the fee in the second mint', submitted.body.signature as string);
    assert.equal(tokenDelta(tx, accounts.vault), 1_700_000n);
    assert.equal(tokenDelta(tx, accounts.fund), 300_000n);
    assert.equal(tokenDelta(tx, await ata(PAYER, testMint)), -2_000_000n);
    record.rows.mintCaps = { held, signature: tx.signature };
  });

  test('a loop of house-paid entry fees stops at the day cap with exit 7, nothing signed past it', async () => {
    assert.ok(house, 'the house is not up');
    const home = homeOf('budget');
    writePolicy(home, {
      caps: { per_tx_usdc: '5', per_day_usdc: '12' },
      rails: {
        publishers: [{ id: house.setup.railsId, origin: house.url, stands_in_for: 'make.fun' }],
      },
    });
    await importKey(home, seedOf('PAYER'), 'payer');
    const landedFees: string[] = [];
    let stop: Line | null = null;
    for (let i = 0; i < 6 && stop === null; i++) {
      const quote = await houseQuote({ slug: `loop-${i}`, amount: '4000000', fund: '600000' });
      const ran = await signFee(home, quote.wire as string);
      if (ran.exit === 0) {
        const signed = answered(ran, 0, undefined, 'sign-transaction');
        const submitted = await houseSubmit(signed.wire as string);
        assert.equal(submitted.status, 200, json(submitted.body));
        landedFees.push(
          (await landed(`loop fee ${i}`, submitted.body.signature as string)).signature,
        );
      } else {
        stop = answered(ran, 7, 'over_budget', 'sign-transaction');
      }
    }
    record.rows.dayCap = { landed: landedFees, stop };
    assert.ok(
      stop,
      `the loop never met the day cap: ${landedFees.length} fees of 4 USDC landed under a 12 USDC day`,
    );
    assert.equal(landedFees.length, 3, '3 fees of 4 USDC fit a 12 USDC day');
  });

  let sendFee = 0n;

  test('agentpay send: relayed from the 0-SOL wallet (the relay pays the fee, its fee leg counted), and self-paid from a wallet that holds SOL', async () => {
    assert.ok(relay && proxy, 'the relay is not up');
    const home = homeOf('send');
    writePolicy(home, {
      ...OWNER_CAPS,
      relays: [
        { origin: relay.url, fee_payer: RELAY, fee_to: PAYEE },
        { origin: proxy.url, fee_payer: RELAY, fee_to: PAYEE },
      ],
      send_to: [OWNER],
    });
    await importKey(home, seedOf('PAYER'), 'payer');
    const ownerAta = genesis.tokenAccounts[OWNER] as Address;
    const relayed = answered(
      await agentpay(home, [
        'send',
        '--to',
        OWNER,
        '--amount',
        '1',
        '--chain',
        SOLANA_DEVNET,
        '--relay',
        relay.url,
      ]),
      0,
    );
    assert.equal(relayed.status, 'settled', json(relayed));
    assert.equal(relayed.relay, relay.url);
    assert.equal(relayed.fee_payer, RELAY);
    sendFee = BigInt(relayed.fee as string);
    assert.equal(sendFee, RELAY_MIN);
    const tx = await landed('the relayed send', relayed.signature as string);
    assert.equal(tx.feePayer, RELAY);
    assert.deepEqual(tx.signers, [RELAY, PAYER]);
    assert.equal(tokenDelta(tx, ownerAta), USDC);
    assert.equal(tokenDelta(tx, await ata(PAYEE, MINT)), sendFee);
    assert.equal(tokenDelta(tx, payerAta), -(USDC + sendFee));
    assert.equal(lamportDelta(tx, RELAY), -BigInt(tx.fee));

    const selfHome = homeOf('self');
    writePolicy(selfHome, { send_to: [OWNER] });
    await importKey(selfHome, selfSeed, 'self');
    const selfPaid = answered(
      await agentpay(selfHome, ['send', '--to', OWNER, '--amount', '1', '--chain', SOLANA_DEVNET]),
      0,
    );
    assert.equal(selfPaid.relay, null);
    assert.equal(selfPaid.fee_payer, SELF);
    const own = await landed('the self-paid send', selfPaid.signature as string);
    assert.equal(own.feePayer, SELF);
    assert.deepEqual(own.signers, [SELF]);
    assert.equal(lamportDelta(own, SELF), -BigInt(own.fee), 'the wallet paid more than its fee');
    assert.equal(tokenDelta(own, ownerAta), USDC);
    record.rows.send = { relayed, selfPaid };
  });

  let refusedSend: {
    leftBefore: bigint;
    amount: bigint;
    id: string;
    signedHeight: bigint | null;
  } | null = null;

  test('a refused spend stays counted (3): a relayed send the relay refuses is signed, never lands, and stays counted', async () => {
    assert.ok(proxy, 'the refusing relay is not up');
    const home = homes.send;
    assert.ok(home, 'the send home is not made');
    const ownerAta = genesis.tokenAccounts[OWNER] as Address;
    const ownerBefore = await tokenBalance(ownerAta);
    const before = await leftToday(home);
    const refused = answered(
      await agentpay(home, [
        'send',
        '--to',
        OWNER,
        '--amount',
        '1',
        '--chain',
        SOLANA_DEVNET,
        '--relay',
        proxy.url,
      ]),
      1,
      'internal',
    );
    const after = await leftToday(home);
    const posted = proxy.refused[0] as { transaction?: string } | undefined;
    const message = getTransactionDecoder().decode(
      getBase64Encoder().encode(String(posted?.transaction)),
    ).messageBytes;
    const id = `sol_${createHash('sha256').update(Uint8Array.from(message)).digest('hex')}`;
    const signedHeight = signedHeightOf(home, id);
    refusedSend = { leftBefore: after, amount: USDC + sendFee, id, signedHeight };
    record.rows.refusedSend = {
      refused,
      before: before.toString(),
      after: after.toString(),
      signedHeight: signedHeight?.toString() ?? null,
    };
    assert.match(String(refused.why), /refused payment/);
    assert.match(String(refused.why), /stays counted until its blockhash lapses/);
    assert.equal(proxy.refused.length, 1, 'the relay was not handed the signed send');
    await sleep(1_000);
    assert.equal(await tokenBalance(ownerAta), ownerBefore, 'the refused send moved something');
    assert.equal(
      before - after,
      USDC + sendFee,
      'the refused send is not counted: status freed it at once',
    );
    assert.ok(signedHeight !== null, 'the refused send was counted with no signing height');
  });

  test('a refused spend, after the lapse (waited for, never warped): each refused spend is freed only once the finalized height passed its signing height + 150; the landed ones stay counted', async () => {
    assert.ok(refusedX402 && refusedSend && houseFee, 'a refused-spend row did not run');
    const x402 = homes.x402;
    const send = homes.send;
    const houseHome = homes.house;
    assert.ok(x402 && send && houseHome, 'a home is not made');
    // What each home counts once every refused spend is freed and every landed one is not: the
    // owner's 100 USDC a day less what landed. x402: the CLI's and the MCP's payments; send: the
    // relayed send and its fee; house: the house-paid fee and the door (the second mint's fee
    // counts against its own cap, never the USDC one).
    const want = {
      x402: 100n * USDC - 2n * SOLANA_PAYEE_PRICE,
      send: 100n * USDC - USDC - sendFee,
      house: 90n * USDC,
    };
    const watched = [
      { label: 'x402', home: x402, spend: refusedX402, want: want.x402 },
      { label: 'send', home: send, spend: refusedSend, want: want.send },
    ];
    const t0 = Date.now();
    // Watched by `status` itself, never warped: a status read whose run ended at or below a
    // spend's bound (the finalized height read after it) must still count it; the first that
    // frees it says at which finalized height it was seen freed.
    const seenFreed: Record<string, { finalizedAfter: string; bound: string; ms: number }> = {};
    const keptBelowBound: Record<string, number> = { x402: 0, send: 0 };
    for (;;) {
      for (const w of watched) {
        if (seenFreed[w.label] !== undefined) continue;
        assert.ok(w.spend.signedHeight !== null, `${w.label}: no signing height`);
        const bound = w.spend.signedHeight + 150n;
        const left = await leftToday(w.home);
        const finalizedAfter = await heightAt('finalized');
        const freed = left === w.want;
        if (!freed) {
          assert.equal(left, w.want - w.spend.amount, `${w.label}: counted something else`);
          if (finalizedAfter <= bound) keptBelowBound[w.label] = (keptBelowBound[w.label] ?? 0) + 1;
          continue;
        }
        assert.ok(
          finalizedAfter > bound,
          `${w.label}: freed while finality (${finalizedAfter}) had not passed its bound ${bound}`,
        );
        seenFreed[w.label] = {
          finalizedAfter: finalizedAfter.toString(),
          bound: bound.toString(),
          ms: Date.now() - t0,
        };
      }
      if (watched.every((w) => seenFreed[w.label] !== undefined)) break;
      assert.ok(Date.now() - t0 < LAPSE_TIMEOUT_MS, `not freed within ${LAPSE_TIMEOUT_MS} ms`);
      await sleep(1_000);
    }
    const after = {
      x402: await leftToday(x402),
      send: await leftToday(send),
      house: await leftToday(houseHome),
    };
    record.rows.lapse = {
      want: Object.fromEntries(Object.entries(want).map(([k, x]) => [k, x.toString()])),
      after: Object.fromEntries(Object.entries(after).map(([k, x]) => [k, x.toString()])),
      seenFreed,
      keptBelowBound,
      refused: {
        x402: { id: refusedX402.id, signedHeight: String(refusedX402.signedHeight) },
        send: { id: refusedSend.id, signedHeight: String(refusedSend.signedHeight) },
      },
      houseFee: houseFee.signature,
    };
    assert.equal(after.x402, want.x402, 'a landed x402 payment was freed');
    assert.equal(after.send, want.send, 'the landed relayed send was freed');
    assert.equal(after.house, want.house, 'the landed house-paid fee or the door was freed');
    houseFee.leftAfter = after.house;
  });

  // —— the delegate allowance ——

  /** The OWNER's USDC account: the allowance's source, owned by the OWNER throughout. */
  const ownerAta = genesis.tokenAccounts[OWNER] as Address;
  const tokenDecoder = getTokenDecoder();
  /** A token account as the Token program holds it, read at `confirmed`. */
  const tokenAccountOf = async (
    account: Address,
  ): Promise<{
    owner: Address;
    amount: bigint;
    delegate: Address | null;
    delegatedAmount: bigint;
    closeAuthority: Address | null;
  }> => {
    const { value } = await rpc
      .getAccountInfo(account, { commitment: 'confirmed', encoding: 'base64' })
      .send();
    assert.ok(value, `the token account ${account} does not exist`);
    const token = tokenDecoder.decode(getBase64Encoder().encode(value.data[0]));
    return {
      owner: token.owner,
      amount: token.amount,
      delegate: unwrapOption(token.delegate),
      delegatedAmount: token.delegatedAmount,
      closeAuthority: unwrapOption(token.closeAuthority),
    };
  };
  /** How many spends a home's window holds: each one a payment the wallet signed. */
  const spendsOf = (home: Home): number => {
    const file = join(home.dir, 'wallets', 'mcp-spend.json');
    if (!existsSync(file)) return 0;
    return (JSON.parse(readFileSync(file, 'utf8')) as { spends: unknown[] }).spends.length;
  };

  /**
   * The OWNER, in its own wallet: signs a transaction it was handed (its slot the only one, empty)
   * with its key in this process, and sends it.
   */
  const ownerSignsAndSends = async (label: string, wire: string): Promise<LandedTx> => {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    assert.deepEqual(Object.keys(tx.signatures), [OWNER], `${label}: a signer besides the OWNER`);
    assert.equal(tx.signatures[OWNER], null, `${label}: the OWNER's slot came filled`);
    const signed = await partiallySignTransaction([roles.OWNER.keyPair], tx);
    const sent = await sendRaw(getBase64EncodedWireTransaction(signed));
    assert.equal(
      sent.refused,
      false,
      `${label}: the node refused it: ${sent.message} ${sent.detail}`,
    );
    assert.equal(sent.signature, getSignatureFromTransaction(signed));
    return landed(label, getSignatureFromTransaction(signed));
  };

  /** The OWNER takes the allowance back with the Token program's Revoke, in its own wallet. */
  const ownerRevokes = async (): Promise<LandedTx> => {
    const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(roles.OWNER, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
        (m) =>
          appendTransactionMessageInstructions(
            [getRevokeInstruction({ source: ownerAta, owner: roles.OWNER })],
            m,
          ),
      ),
    );
    const sent = await sendRaw(getBase64EncodedWireTransaction(signed));
    assert.equal(sent.refused, false, `the revoke was refused: ${sent.message} ${sent.detail}`);
    return landed('the OWNER revokes the allowance', getSignatureFromTransaction(signed));
  };

  /** The payee's 402 offer of `exact` on the validator's chain, read as any payer reads it. */
  const solanaOffer = async (): Promise<ExactRequirementsInput> => {
    assert.ok(payee, 'the payee is not up');
    const challenge = await fetch(payee.routeUrl);
    const header = challenge.headers.get('payment-required');
    await challenge.body?.cancel();
    assert.equal(challenge.status, 402);
    const required = JSON.parse(Buffer.from(header ?? '', 'base64').toString('utf8')) as Line;
    const accept = (required.accepts as Line[]).find(
      (a) => a.scheme === 'exact' && a.network === SOLANA_DEVNET,
    );
    assert.ok(accept, `the payee offers no exact on ${SOLANA_DEVNET}: ${json(required)}`);
    return accept as ExactRequirementsInput;
  };

  /**
   * The gate's verdict on the agent's next payment from the allowance: the payment the allowance
   * rail builds for the payee's offer, judged on the home's own policy as the wallet loads it,
   * bound to its x402 quote. Nothing is signed: the gate is what stands before the key.
   */
  const gateOnAllowanceDraw = async (
    home: Home,
    agent: Address,
  ): Promise<Awaited<ReturnType<typeof judgeTransaction>>> => {
    assert.ok(payee, 'the payee is not up');
    const policy = toGatePolicy(loadPolicy(home.dir, home.env));
    assert.ok(policy.allowance, "the home's policy names no allowance");
    const reader = createChainReader({ rpcUrl: v.rpcUrl });
    const payment = await buildExactPayment({
      requirements: await solanaOffer(),
      payer: agent,
      reader,
      source: 'allowance',
      allowance: policy.allowance,
    });
    assert.equal(payment.source, ownerAta, 'the payment does not draw on the allowance');
    return judgeTransaction({
      wire: getBase64EncodedWireTransaction(payment.transaction),
      encoding: 'base64',
      wallet: agent,
      chain: SOLANA_DEVNET,
      rails: [],
      policy,
      reader,
      quote: { kind: 'x402', origin: payee.url, requirement: payment.terms.requirement },
    });
  };
  const verdict = (decision: Awaited<ReturnType<typeof judgeTransaction>>): Line =>
    decision.kind === 'allow'
      ? { kind: decision.kind, rail: decision.rail, usdcOut: decision.usdcOut.toString() }
      : { kind: decision.kind, rule: decision.rule, why: decision.why };

  /** A landed payment's programs in order, and its one TransferChecked's accounts. */
  const layoutOf = async (
    signature: string,
  ): Promise<{ programs: (string | undefined)[]; transfer: (string | undefined)[] }> => {
    const tx = (await rpc
      .getTransaction(signature as Signature, {
        commitment: 'confirmed',
        encoding: 'json',
        maxSupportedTransactionVersion: 0,
      })
      .send()) as unknown as {
      transaction: {
        message: {
          accountKeys: readonly string[];
          instructions: readonly { programIdIndex: number; accounts: readonly number[] }[];
        };
      };
    } | null;
    assert.ok(tx, `${signature} is not at confirmed`);
    const { accountKeys: keys, instructions } = tx.transaction.message;
    const transfers = instructions.filter(
      (ix) => keys[ix.programIdIndex] === TOKEN_PROGRAM_ADDRESS,
    );
    assert.equal(transfers.length, 1, 'not one token instruction');
    return {
      programs: instructions.map((ix) => keys[ix.programIdIndex]),
      // TransferChecked: source, mint, destination, authority
      transfer: (transfers[0]?.accounts ?? []).map((i) => keys[i]),
    };
  };

  let allowanceHome: Home | null = null;
  let agent: Address | null = null;
  const allowanceRow: Record<string, unknown> = {};
  record.rows.allowance = allowanceRow;
  /** The payee's calls the allowance pays for. */
  const ALLOWANCE_CALLS = Number(ALLOWANCE_USDC / SOLANA_PAYEE_PRICE);

  /**
   * `agentpay allowance request` for 2 USDC, its transaction signed and landed by the OWNER: the
   * agent is the delegate, never a signer; the account the OWNER's, its USDC unmoved.
   */
  const approveFromRequest = async (home: Home, label: string): Promise<Line> => {
    assert.ok(agent, 'the agent wallet is not made');
    const request = answered(
      await agentpay(home, [
        'allowance',
        'request',
        '--owner',
        OWNER,
        '--amount',
        '2',
        '--chain',
        SOLANA_DEVNET,
      ]),
      0,
    );
    assert.equal(request.delegate, agent);
    assert.equal(request.owner, OWNER);
    assert.equal(request.mint, MINT);
    assert.equal(request.token_account, ownerAta);
    assert.equal(request.amount, ALLOWANCE_USDC.toString());
    assert.equal(request.decimals, 6);
    assert.equal(request.chain, SOLANA_DEVNET);
    assert.equal(request.encoding, 'base64');
    assert.equal(request.policy_field, 'allowance');
    assert.deepEqual(request.allowance, { owner: OWNER, mint: MINT, token_account: ownerAta });
    const before = await tokenAccountOf(ownerAta);
    const tx = await ownerSignsAndSends(label, request.transaction as string);
    assert.equal(tx.feePayer, OWNER);
    assert.deepEqual(tx.signers, [OWNER], 'the approve has a signer besides the OWNER');
    assert.equal(lamportDelta(tx, OWNER), -BigInt(tx.fee), 'the OWNER paid more than its fee');
    const now = await tokenAccountOf(ownerAta);
    assert.equal(now.owner, OWNER);
    assert.equal(now.delegate, agent, 'the agent is not the delegate');
    assert.equal(now.delegatedAmount, ALLOWANCE_USDC);
    assert.equal(now.amount, before.amount, 'the approve moved USDC');
    return {
      signature: tx.signature,
      request: { ...request, transaction: `${String(request.transaction).length} base64 chars` },
      delegatedAmount: now.delegatedAmount.toString(),
    };
  };

  /** The bin's next payment from the allowance home: refused, nothing signed, counted or moved. */
  const binSignsNothing = async (home: Home): Promise<Line> => {
    assert.ok(payee, 'the payee is not up');
    const before = {
      owner: await tokenBalance(ownerAta),
      payee: await tokenBalance(await ata(PAYEE, MINT)),
      spends: spendsOf(home),
      left: await leftToday(home),
    };
    const refused = answered(
      await agentpay(home, ['pay', payee.routeUrl, '--max-price', '1']),
      4,
      'insufficient_funds',
    );
    const why = String(refused.why);
    assert.match(why, /Nothing was signed/);
    assert.ok(why.includes(ownerAta), 'the refusal does not name the allowance');
    assert.match(why, /cannot be drawn on/);
    assert.match(why, /no delegate/);
    await sleep(1_000);
    const after = {
      owner: await tokenBalance(ownerAta),
      payee: await tokenBalance(await ata(PAYEE, MINT)),
      spends: spendsOf(home),
      left: await leftToday(home),
    };
    assert.deepEqual(after, before, 'the refused payment signed, counted or moved something');
    return refused;
  };

  test("allowance: the OWNER approves an agent wallet holding 0 USDC and 0 SOL as its delegate for 2 USDC, signing allowance request's transaction with its own key", async () => {
    assert.ok(payee, 'the payee is not up');
    const home = homeOf('allowance');
    const pin = { origin: payee.url, network: SOLANA_DEVNET, pay_to: PAYEE, fee_payer: SPONSOR };
    writePolicy(home, { ...OWNER_CAPS, x402: { origins: [pin] } });
    const made = answered(
      await agentpay(home, ['wallet', 'new', '--chain', SOLANA_DEVNET]),
      0,
      undefined,
      'wallet new',
    );
    const a = made.address as Address;
    agent = a;
    allowanceHome = home;
    record.roles.AGENT = a;
    assert.equal(await lamportsOf(a), 0n, 'the agent holds lamports');
    assert.equal(await tokenBalance(await ata(a, MINT)), null, 'the agent has a USDC account');
    const none = answered(await agentpay(home, ['allowance', 'show']), 0);
    assert.equal(none.allowance, null, 'an allowance shows before the policy names one');

    const approved = await approveFromRequest(home, 'the OWNER approves the agent for 2 USDC');
    // The wallet's owner records it, as the request says. `policy set allowance` is that owner's
    // verb on an interactive terminal: the surface writes the file as the owner.
    writePolicy(home, {
      ...OWNER_CAPS,
      x402: { origins: [pin] },
      allowance: (approved.request as Line).allowance,
    });
    const shown = answered(await agentpay(home, ['allowance', 'show']), 0);
    const line = shown.allowance as Line;
    const held = (await tokenAccountOf(ownerAta)).amount;
    assert.deepEqual(
      [line.usable, line.chain, line.delegate, line.delegated_amount, line.balance, line.spendable],
      [
        true,
        SOLANA_DEVNET,
        a,
        ALLOWANCE_USDC.toString(),
        held.toString(),
        ALLOWANCE_USDC.toString(),
      ],
      json(line),
    );
    allowanceRow.approve = approved;
    allowanceRow.shown = line;
  });

  test("allowance: agentpay pay pays the payee from the OWNER's account through the in-process facilitator until the 2 USDC is spent: the stock layout, no create, no split, the agent at 0 SOL", async () => {
    assert.ok(payee && allowanceHome && agent, 'the allowance row did not run');
    const home = allowanceHome;
    const a = agent;
    const payeeAta = await ata(PAYEE, MINT);
    const leftBefore = await leftToday(home);
    const payments: Line[] = [];
    allowanceRow.payments = payments;
    for (let i = 1; i <= ALLOWANCE_CALLS; i++) {
      const ran = await agentpay(home, ['pay', payee.routeUrl, '--max-price', '1']);
      if (ran.exit !== 0) {
        // The exit that refused a delegate source, word for word, for the record.
        allowanceRow.refusal = {
          payment: i,
          exit: ran.exit,
          stdout: ran.stdout,
          stderr: ran.stderr,
        };
      }
      const line = answered(ran, 0);
      assert.equal(line.status, 200, json(line));
      assert.deepEqual(
        (line.paid as Line[]).map((p) => [
          p.scheme,
          p.network,
          p.amount,
          p.source,
          p.allowance_owner,
        ]),
        [['exact', SOLANA_DEVNET, SOLANA_PAYEE_PRICE.toString(), 'allowance', OWNER]],
      );
      const tx = await landed(
        `allowance payment ${i}`,
        settledSignature(line.headers['payment-response']),
      );
      assert.equal(tx.feePayer, SPONSOR);
      assert.deepEqual(tx.signers, [SPONSOR, a], 'not the sponsor first and the agent second');
      assert.equal(tokenDelta(tx, ownerAta), -SOLANA_PAYEE_PRICE);
      assert.equal(tokenDelta(tx, payeeAta), SOLANA_PAYEE_PRICE);
      assert.deepEqual(
        tx.tokens
          .filter((t) => t.pre !== t.post)
          .map((t) => t.account)
          .sort(),
        [ownerAta, payeeAta].sort(),
        'a token moved besides the one leg to the payee',
      );
      assert.equal(tx.tokens.find((t) => t.account === ownerAta)?.owner, OWNER);
      assert.equal(lamportDelta(tx, SPONSOR), -BigInt(tx.fee), 'the sponsor paid a rent');
      const agentLamports = tx.lamports.find((l) => l.account === a);
      assert.deepEqual([agentLamports?.pre, agentLamports?.post], ['0', '0'], 'the agent held SOL');
      const layout = await layoutOf(tx.signature);
      assert.deepEqual(
        layout.programs,
        [
          COMPUTE_BUDGET_PROGRAM_ADDRESS,
          COMPUTE_BUDGET_PROGRAM_ADDRESS,
          TOKEN_PROGRAM_ADDRESS,
          EXACT_MEMO_PROGRAM,
        ],
        'not the stock layout: limit, price, one TransferChecked, the memo',
      );
      assert.deepEqual(layout.transfer, [ownerAta, MINT, payeeAta, a]);
      const now = await tokenAccountOf(ownerAta);
      const left = ALLOWANCE_USDC - SOLANA_PAYEE_PRICE * BigInt(i);
      assert.equal(now.owner, OWNER);
      assert.equal(now.delegatedAmount, left);
      // The Token program clears the delegate once the delegated amount is spent.
      assert.equal(now.delegate, left === 0n ? null : a);
      payments.push({ signature: tx.signature, delegatedAfter: left.toString(), paid: line.paid });
    }
    assert.equal(await lamportsOf(a), 0n);
    assert.equal(await tokenBalance(await ata(a, MINT)), null, 'the agent has a USDC account');
    assert.equal(
      leftBefore - (await leftToday(home)),
      ALLOWANCE_USDC,
      "the allowance's payments are not counted in the wallet's caps",
    );
    const spent = answered(await agentpay(home, ['allowance', 'show']), 0).allowance as Line;
    assert.equal(spent.usable, false, json(spent));
    assert.match(String(spent.why), /no delegate/);
    allowanceRow.spent = spent;
  });

  test('allowance: with the 2 USDC spent the next payment is refused before signing: by the gate (wallet_role, no delegate) and by the bin (exit 4 insufficient_funds naming the allowance), nothing counted or moved', async () => {
    assert.ok(allowanceHome && agent, 'the allowance row did not run');
    const decision = await gateOnAllowanceDraw(allowanceHome, agent);
    allowanceRow.gateWhenSpent = verdict(decision);
    assert.ok(decision.kind === 'refuse', json(verdict(decision)));
    assert.equal(decision.rule, 'wallet_role');
    assert.ok(decision.why.includes(ownerAta), decision.why);
    assert.match(decision.why, /no delegate/);
    allowanceRow.binWhenSpent = await binSignsNothing(allowanceHome);
  });

  test('allowance: the OWNER approves again (the gate allows the next payment) and revokes in its own wallet; the gate then refuses the next payment, the delegation gone, and the bin signs nothing', async () => {
    assert.ok(payee && allowanceHome && agent, 'the allowance row did not run');
    const home = allowanceHome;
    allowanceRow.approveAgain = await approveFromRequest(
      home,
      'the OWNER approves the agent again',
    );
    const live = await gateOnAllowanceDraw(home, agent);
    allowanceRow.gateWhenLive = verdict(live);
    assert.ok(live.kind === 'allow', json(verdict(live)));
    assert.equal(live.rail, payee.url);
    assert.equal(live.usdcOut, SOLANA_PAYEE_PRICE, "the allowance's draw is not counted as USDC");

    const revoked = await ownerRevokes();
    assert.equal(revoked.feePayer, OWNER);
    assert.deepEqual(revoked.signers, [OWNER]);
    const now = await tokenAccountOf(ownerAta);
    assert.deepEqual(
      [now.owner, now.delegate, now.delegatedAmount],
      [OWNER, null, 0n],
      'the revoke left a delegation',
    );
    const gone = await gateOnAllowanceDraw(home, agent);
    allowanceRow.gateWhenRevoked = verdict(gone);
    assert.ok(gone.kind === 'refuse', json(verdict(gone)));
    assert.equal(gone.rule, 'wallet_role');
    assert.match(gone.why, /no delegate/);
    allowanceRow.binWhenRevoked = await binSignsNothing(home);
    const shown = answered(await agentpay(home, ['allowance', 'show']), 0).allowance as Line;
    assert.equal(shown.usable, false, json(shown));
    assert.equal(shown.spendable, '0');
    allowanceRow.revoke = { signature: revoked.signature, shown };
  });

  test('the validator holds no socket off loopback (lsof, where installed)', (t) => {
    const sockets = validatorSockets(v.pid);
    record.sockets = sockets;
    if (!sockets.available) {
      t.diagnostic('lsof is not available here: the validator sockets were not listed');
      return;
    }
    assert.ok(sockets.sockets.length > 0, 'lsof listed no socket of the validator');
    assert.deepEqual(sockets.offLoopback, []);
  });

  test('solana-funds holds for both mints: no sponsor holds them or any authority over the payer, the payer at 0 lamports', async () => {
    assert.ok(testMint, 'the second mint was not made');
    const reports = [];
    for (const mint of [MINT, testMint]) {
      const report = await checkSolanaFunds({
        reader: fundsReaderOf(rpc),
        run,
        payer: PAYER,
        sponsors: { SPONSOR, HOUSE, RELAY },
        mint,
        payerTokenAccounts: [payerAta, await ata(PAYER, testMint)],
        surface: SURFACE,
      });
      reports.push({
        mint,
        ok: report.ok,
        violations: report.violations,
        payerSigned: report.payerSigned.length,
      });
      assert.deepEqual(report.violations, [], `solana-funds for ${mint}`);
      assert.ok(
        report.payerSigned.length >= 8,
        'the payer signed fewer transactions than the rows landed',
      );
    }
    record.funds = reports;
  });

  test("solana-funds holds for the allowance's delegate: it owns no token account, held 0 lamports in every transaction it signed, and never owned the source it paid from", async () => {
    assert.ok(agent, 'the allowance row did not run');
    const report = await checkSolanaFunds({
      reader: fundsReaderOf(rpc),
      run,
      payer: agent,
      sponsors: { SPONSOR, HOUSE, RELAY },
      mint: MINT,
      surface: SURFACE,
    });
    const source = await tokenAccountOf(ownerAta);
    // Every landed transaction that moved the source's USDC: the OWNER owned it before and after.
    const drawn = record.transactions.filter((tx) =>
      tx.tokens.some((t) => t.account === ownerAta && t.pre !== t.post),
    );
    allowanceRow.funds = {
      ok: report.ok,
      violations: report.violations,
      payerSigned: report.payerSigned,
      payerTokenAccounts: report.payerTokenAccounts,
      source: {
        account: ownerAta,
        owner: source.owner,
        delegate: source.delegate,
        closeAuthority: source.closeAuthority,
      },
      drawnFrom: drawn.map((tx) => tx.signature),
    };
    assert.deepEqual(report.violations, [], 'solana-funds for the delegate');
    assert.deepEqual(report.payerTokenAccounts, [], 'the delegate owns a token account');
    assert.equal(
      report.payerSigned.length,
      ALLOWANCE_CALLS,
      'the delegate signed other than its payments',
    );
    assert.equal(source.owner, OWNER);
    assert.notEqual(source.owner, agent);
    assert.equal(source.delegate, null, 'a delegation outlived the revoke');
    assert.equal(source.closeAuthority, null);
    assert.ok(drawn.length >= ALLOWANCE_CALLS, 'fewer draws on the source than payments');
    for (const tx of drawn) {
      assert.equal(tx.tokens.find((t) => t.account === ownerAta)?.owner, OWNER, tx.signature);
    }
  });

  test('no encoding of any key used appears in any stdout, stderr, MCP message, home or run-dir file', () => {
    // ten encodings of each of six Solana seeds (PAYER, SPONSOR, HOUSE, RELAY, OWNER, the second
    // wallet), and two forms of each payee's EVM executor key
    assert.ok(secrets.length >= 64, `only ${secrets.length} key texts to look for`);
    const leaks: string[] = [];
    const needles = secrets.map((s) => Buffer.from(s, 'latin1'));
    const look = (where: string, haystack: Buffer): void => {
      for (const needle of needles) if (haystack.indexOf(needle) >= 0) leaks.push(where);
    };
    for (const ran of record.bin) {
      look(`stdout of agentpay ${ran.argv.join(' ')}`, Buffer.from(ran.stdout));
      look(`stderr of agentpay ${ran.argv.join(' ')}`, Buffer.from(ran.stderr));
    }
    for (const m of record.mcp)
      look(`an MCP message of ${m.server}`, Buffer.from(JSON.stringify(m.message)));
    look('solana-pay.json as it stands', Buffer.from(json(record)));
    // solana-keys.json holds the run's seeds by design (fixtures/solana-keys.ts), 0600.
    const byDesign = [join(run, SOLANA_KEYS_FILE)];
    // The run dir holds the live validator's ledger (it stops in `after`), which makes and removes
    // accounts/run/<slot>.<n> as it goes: it stays swept, and a file gone before its read is
    // counted as vanished, not read and not failed. A file over a chunk (the ledger's rocksdb
    // write-ahead log, where the run's transactions sit) is read in chunks that overlap by the
    // longest needle less one byte, so a key across a boundary is still whole in one of them.
    const homes = Object.values(record.homes);
    const sweep = sweepFiles([run, ...homes, userHome], look, {
      maxBytes: SWEEP_CHUNK_BYTES,
      overlap: Math.max(...needles.map((n) => n.length)) - 1,
      exclude: byDesign,
    });
    record.sweep = {
      secrets: secrets.length,
      files: sweep.files,
      read: sweep.read,
      chunked: sweep.chunked,
      skipped: sweep.skipped.map((f) => relative(run, f)),
      vanished: sweep.vanished.length,
      roots: sweep.roots,
      byDesign: byDesign.map((f) => relative(run, f)),
    };
    assert.deepEqual([...new Set(leaks)], [], 'a key encoding leaked');
    // A walk that read nothing cannot pass as clean: the run dir and every AGENTPAY_HOME hold
    // files by construction (solana-funds.json, each home's policy.json). HOME is swept, but
    // nothing this surface runs is bound to write there.
    assert.ok(homes.length > 0, 'no AGENTPAY_HOME to sweep');
    for (const r of sweep.roots.filter((r) => r.root !== userHome))
      assert.ok(r.read > 0, `the sweep read no file under ${r.root}: ${json(r)}`);
    assert.ok(existsSync(join(run, SOLANA_FUNDS_FILE)));
  });

  test('humanTouches == 0, and net.json shows the solana-pay surface reached loopback only', () => {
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
      'the solana-pay surface left loopback',
    );
    assert.deepEqual(
      net.refused.filter((r) => r.surface === SURFACE),
      [],
      'the tripwire refused a request',
    );
  });
}

// ———————————————————————————————————————————————————————————————————————————————————————
// A relay that refuses

/**
 * A relay that quotes as the relay-mode payee does (it forwards GET quote there) and refuses every
 * signed send it is handed (422), landing nothing: what the sweep frees once the send lapsed.
 */
interface RefusingRelay {
  url: string;
  /** Each POST body it refused. */
  refused: unknown[];
  close(): Promise<void>;
}

async function refusingRelay(upstream: string): Promise<RefusingRelay> {
  const refused: unknown[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === RELAY_QUOTE_PATH) {
      const answer = await fetch(`${upstream}${url.pathname}${url.search}`);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(await answer.text());
      return;
    }
    if (req.method === 'POST' && url.pathname === RELAY_PAY_PATH) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      refused.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'RELAY_REFUSED', detail: 'this relay lands nothing' }));
      return;
    }
    res.writeHead(404).end();
  };
  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    refused,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
