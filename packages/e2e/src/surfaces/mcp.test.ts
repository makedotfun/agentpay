// The mcp surface: `agentpay-mcp` over stdio as a hidden child with a fresh A key file, driven by
// a scripted MCP client (no LLM, so it costs nothing): initialize → tools/list (the thirteen tool
// names) → agentpay_status → agentpay_fetch on the api's /v1/echo at maxPrice 0.01, paid by
// opening a channel → agentpay_channel_close, where the api claims its 0.001 and refunds the rest.
// Every JSON-RPC message both ways lands in mcp.json; custody holds over the blocks it touched
// and no actor asked for a human. The server runs on the file unlock tier with a temp
// AGENTPAY_HOME and HOME outside the repo: it never reaches the developer's OS keychain or files.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ADDR } from '@agentpay/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { type Address, erc20Abi, type Hex, isAddressEqual, isHex, parseUnits } from 'viem';
import { type Actor, NET_TRIPWIRE, roleKey, startApi } from '../actors/index.ts';
import { type ForkContext, fundEth, fundUsdc } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { humanTouchCounter } from '../invariants/human-touch.ts';
import { childEnv, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { runDir } from '../lib/run-dir.ts';
import { killTree, PIDS_FILE, type PidRecord } from '../lib/spawn.ts';

const SURFACE = 'mcp';
const MCP_BIN = join(REPO_ROOT, 'packages', 'mcp', 'dist', 'bin.js');
const SERVER_LOG = 'mcp-server.log';
/** The tools/list contract, as an agent sees it: names and order. */
const TOOL_NAMES = [
  'agentpay_status',
  'agentpay_quote',
  'agentpay_pay',
  'agentpay_fetch',
  'agentpay_channel_close',
  'agentpay_exit',
  'agentpay_wallet_create',
  'agentpay_wallet_list',
  'agentpay_wallet_use',
  'agentpay_wallet_register',
  'agentpay_sign_message',
  'agentpay_sign_transaction',
  'agentpay_wallet_import',
];
/** What A starts with: 1 USDC, and no ETH at any block. */
const A_USDC = 1_000_000n;
/** /v1/echo's price in USDC units. */
const ECHO_PRICE = 1_000n;
/** AGENTPAY_CHANNEL_DEPOSIT: above serve's 0.1 USDC minimum, below what A holds. */
const DEPOSIT = '0.25';
const DEPOSIT_UNITS = 250_000n;
const MAX_PRICE = 0.01;
const BUDGET_PER_CALL = '0.01';
const BUDGET_PER_DAY = '0.05';
/** A channel open settles a deposit on the fork before the 200: past the SDK's 60 s default. */
const TOOL_TIMEOUT_MS = 120_000;
const QUIT_GRACE_MS = 3_000;

type Direction = 'client→server' | 'server→client';

interface Logged {
  at: string;
  dir: Direction;
  message: JSONRPCMessage;
}

interface Status {
  address: Address;
  tier?: string;
  network: string;
  delegation: unknown;
  balances: { USDC: string; WETH: string };
  channels: Array<{
    channelId: Hex;
    receiver: Address;
    balance: string;
    totalClaimed: string;
    available: string;
    exiting: boolean;
  }>;
  budget: { perCall: string; perDay: string; leftToday: string };
}

interface Fetched {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: string;
  paid: Array<{ paymentId: string; scheme: string; amount: string }>;
}

interface Closed {
  channelId: Hex;
  txHash: Hex;
  refunded: string;
  refundNonce: string;
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/** The caller's env without its AGENTPAY_* settings (a dev's real key or RPC), e2e markers kept. */
function inheritedEnv(): NodeJS.ProcessEnv {
  const markers: readonly string[] = Object.values(E2E_ENV);
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTPAY_') || markers.includes(k)),
  );
}

/**
 * The MCP stdio client transport over a hidden child. spawnHidden keeps stdin closed and owns
 * stdout, so this keeps its contract by hand: own process group, the pid in pids.jsonl for the
 * survivor sweep, stderr in `<run>/mcp-server.log`, and the group killed when this process exits.
 */
class HiddenStdio implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly transcript: Logged[] = [];
  readonly logPath: string;
  child: ChildProcess | null = null;
  private readonly run: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly buffer = new ReadBuffer();

  constructor(run: string, env: NodeJS.ProcessEnv) {
    this.run = run;
    this.env = env;
    this.logPath = join(run, SERVER_LOG);
  }

  async start(): Promise<void> {
    const args = ['--import', NET_TRIPWIRE, MCP_BIN];
    const command = [process.execPath, ...args].join(' ');
    const startedAt = Date.now();
    appendFileSync(
      this.logPath,
      `[spawn ${new Date(startedAt).toISOString()}] agentpay-mcp: ${command}\n`,
    );
    const fd = openSync(this.logPath, 'a');
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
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
    const record: PidRecord = {
      pid,
      label: 'agentpay-mcp',
      surface: SURFACE,
      log: this.logPath,
      startedAt,
      command,
    };
    appendFileSync(join(this.run, PIDS_FILE), `${JSON.stringify(record)}\n`);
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
    child.stdin?.on('error', (err) => this.onerror?.(err));
    child.on('error', (err) => this.onerror?.(err));
    child.once('exit', (code, signal) => {
      process.off('exit', reap);
      appendFileSync(
        this.logPath,
        `[exit ${new Date().toISOString()}] agentpay-mcp: pid ${pid} code ${code} signal ${signal}\n`,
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
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      if (!message) return;
      this.note('server→client', message);
      this.onmessage?.(message);
    }
  }

  private note(dir: Direction, message: JSONRPCMessage): void {
    this.transcript.push({ at: new Date().toISOString(), dir, message });
  }
}

/** A tool's JSON result; an isError result fails with the server's `{ error }` body. */
async function callTool<T>(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args }, undefined, {
    timeout: TOOL_TIMEOUT_MS,
  });
  const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === 'text')?.text;
  assert.ok(text !== undefined, `${name} returned no text content: ${json(res)}`);
  assert.ok(!res.isError, `${name} failed: ${text}`);
  return JSON.parse(text) as T;
}

const run = runDir();
let fork: Fork | null = null;
let launchError: unknown = null;
try {
  fork = await forkOrSkip({ run });
} catch (err) {
  launchError = err;
}

if (launchError) {
  // `#` would come out TAP-escaped in the name the orchestrator quotes
  const message = (
    launchError instanceof Error ? launchError.message : String(launchError)
  ).replaceAll('#', '');
  test(`fork launch: ${message}`, () => {
    throw launchError;
  });
} else if (fork) {
  const f = fork;
  const ctx: ForkContext = { rpcUrl: f.rpcUrl, client: f.client, run };
  // cacheTime 0: viem serves a block number up to 4 s old, and the surface mines within that
  const firstBlock = (await f.client.getBlockNumber({ cacheTime: 0 })) + 1n;
  const touches = humanTouchCounter({ run });
  const record: {
    roles?: { A: Address; TREASURY: Address; AUTH: Address };
    api?: string;
    server?: { pid: number | undefined; log: string; version: unknown };
    tools?: string[];
    status?: Status[];
    fetch?: Fetched;
    close?: Closed;
    usdc?: { before: bigint; after: bigint };
    custody?: CustodyReport;
    humanTouches?: number;
    transcript: Logged[];
  } = { transcript: [] };
  let roles: Roles | null = null;
  let api: Actor | null = null;
  let mcp: HiddenStdio | null = null;
  let client: Client | null = null;
  let channelId: Hex | null = null;
  // Outside the repo: the vault refuses a git worktree, and HOME is never the developer's.
  const temp = mkdtempSync(join(tmpdir(), 'agentpay-e2e-mcp-'));

  after(async () => {
    await client?.close().catch(() => {});
    record.transcript = mcp?.transcript ?? [];
    writeFileSync(join(run, 'mcp.json'), json(record));
    await api?.stop();
    await f.stop();
    rmSync(temp, { recursive: true, force: true });
  });

  const usdcOf = (owner: Address): Promise<bigint> =>
    f.client.readContract({
      address: ADDR.USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });

  async function status(c: Client): Promise<Status> {
    const s = await callTool<Status>(c, 'agentpay_status', {});
    record.status = [...(record.status ?? []), s];
    return s;
  }

  test('initialize: agentpay-mcp over stdio as a hidden child with a fresh A key file', async () => {
    const r = await freshRoles({ run, client: f.client });
    roles = r;
    record.roles = { A: r.A.address, TREASURY: r.TREASURY.address, AUTH: r.AUTH.address };
    await fundEth(ctx, r, 'AUTH');
    await fundUsdc(ctx, r.A.address, A_USDC);
    api = await startApi(run, r, { surface: SURFACE });
    record.api = api.url;

    const home = join(temp, 'agentpay');
    const userHome = join(temp, 'user');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(userHome, { recursive: true });
    const keyFile = join(home, 'A.key');
    writeFileSync(keyFile, `${roleKey(run, r, 'A')}\n`, { mode: 0o600 });

    const env = childEnv(
      {
        run,
        surface: SURFACE,
        extra: {
          AGENTPAY_KEY_FILE: keyFile,
          AGENTPAY_BASE_RPC_URL: f.rpcUrl,
          AGENTPAY_HOME: home,
          HOME: userHome,
          AGENTPAY_UNLOCK: 'file',
          AGENTPAY_BUDGET_PER_CALL: BUDGET_PER_CALL,
          AGENTPAY_BUDGET_PER_DAY: BUDGET_PER_DAY,
          AGENTPAY_CHANNEL_DEPOSIT: DEPOSIT,
          AGENTPAY_TELEMETRY: '0',
        },
      },
      inheritedEnv(),
    );
    const transport = new HiddenStdio(run, env);
    mcp = transport;
    const c = new Client({ name: 'agentpay-e2e-mcp', version: '0.0.0' });
    await c.connect(transport, { timeout: TOOL_TIMEOUT_MS });
    client = c;
    record.server = {
      pid: transport.child?.pid,
      log: transport.logPath,
      version: c.getServerVersion(),
    };
    assert.ok(c.getServerCapabilities()?.tools, 'the server offers no tools capability');
  });

  test('tools/list is the thirteen agentpay tools', async () => {
    assert.ok(client, 'initialize failed');
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    record.tools = names;
    assert.deepEqual(names, TOOL_NAMES);
  });

  test('agentpay_status: A from the key file, its USDC, no channel, the budget', async () => {
    assert.ok(client && roles, 'initialize failed');
    const s = await status(client);
    assert.ok(isAddressEqual(s.address, roles.A.address), `status is for ${s.address}`);
    assert.equal(s.tier, 'plain-file', 'the AGENTPAY_KEY_FILE payer is tier plain-file');
    assert.equal(s.balances.USDC, '1');
    assert.deepEqual(s.channels, []);
    assert.deepEqual(s.budget, {
      perCall: BUDGET_PER_CALL,
      perDay: BUDGET_PER_DAY,
      leftToday: BUDGET_PER_DAY,
    });
  });

  test('agentpay_fetch pays /v1/echo under maxPrice 0.01 and returns its 200 body', async () => {
    assert.ok(client && api && roles, 'initialize failed');
    const msg = `mcp-${randomBytes(4).toString('hex')}`;
    record.usdc = { before: await usdcOf(roles.A.address), after: 0n };
    const res = await callTool<Fetched>(client, 'agentpay_fetch', {
      url: `${api.url}/v1/echo?msg=${msg}`,
      method: 'GET',
      maxPrice: MAX_PRICE,
    });
    record.fetch = res;
    assert.equal(res.status, 200, `echo answered ${res.status}: ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { msg });
    assert.equal(res.paid.length, 1, `paid ${json(res.paid)}`);
    assert.equal(res.paid[0]?.scheme, 'batch-settlement');
    assert.equal(res.paid[0]?.amount, '0.001');

    const s = await status(client);
    assert.equal(s.channels.length, 1, `channels ${json(s.channels)}`);
    const [channel] = s.channels;
    assert.ok(channel && isAddressEqual(channel.receiver, roles.TREASURY.address));
    assert.equal(channel.balance, DEPOSIT);
    assert.equal(s.budget.leftToday, '0.049');
    channelId = channel.channelId;
  });

  test('agentpay_channel_close: the api claims 0.001 and refunds the rest to A', async () => {
    assert.ok(client && roles && record.usdc, 'initialize failed');
    assert.ok(channelId, 'agentpay_fetch opened no channel');
    const res = await callTool<Closed>(client, 'agentpay_channel_close', { channelId });
    record.close = res;
    assert.equal(res.channelId.toLowerCase(), channelId.toLowerCase());
    assert.ok(isHex(res.txHash), `txHash ${res.txHash}`);
    const receipt = await f.client.waitForTransactionReceipt({ hash: res.txHash });
    assert.equal(receipt.status, 'success', `refund ${res.txHash} reverted`);
    assert.equal(parseUnits(res.refunded, 6), DEPOSIT_UNITS - ECHO_PRICE);

    const after = await usdcOf(roles.A.address);
    record.usdc.after = after;
    assert.equal(after, record.usdc.before - ECHO_PRICE);
    assert.deepEqual((await status(client)).channels, []);
  });

  test('custody holds and humanTouches == 0', async () => {
    assert.ok(roles, 'initialize failed');
    const to = await f.client.getBlockNumber({ cacheTime: 0 });
    // the deposit and the refund each mined a block: an empty range would pass vacuously
    assert.ok(to >= firstBlock, `no block mined since ${firstBlock - 1n} (head ${to})`);
    const report = await checkCustody({
      client: f.client,
      run,
      roles: { A: roles.A, AUTH: roles.AUTH, TREASURY: roles.TREASURY, FEE: roles.FEE },
      from: firstBlock,
      to,
    });
    record.custody = report;
    assertCustodyHeld(report);
    record.humanTouches = touches.since();
    assert.equal(record.humanTouches, 0);
    const asked = (mcp?.transcript ?? []).filter((m) =>
      JSON.stringify(m.message).includes('HUMAN_TOUCH_REQUIRED'),
    );
    assert.deepEqual(asked, [], 'an MCP response asked for a human');
  });
}
