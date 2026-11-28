// Surface live-smoke: the metric's flow at dust amounts against real Base mainnet, run by hand,
// with real funds. Because it moves real funds, it runs only with AGENTPAY_LIVE_SMOKE=1
// AND --confirm-mainnet (the orchestrator hands the flag on as AGENTPAY_E2E_CONFIRM_MAINNET=1);
// anything less skips, naming both.
//
//   preflight  keys from AGENTPAY_SMOKE_KEYS → Base mainnet, not a fork → every pin at the head →
//              L1 priced from the GasPriceOracle (rule 8) → the api, payee B and relayer C up on a
//              loopback RPC → the funding each role's txs need → the dust offers
//   live       step 1 escrows 100,000 in a channel with the api (voucher 1) → step 2 two more
//              vouchers → phase 2 opens a withdrawDelay-900 channel through relayer C → step 3 pays
//              B 50,000 from WETH through agentpay-swap → phase 2 initiates its exit through C →
//              step 4 refunds the api's channel cooperatively → phase 2 finalizes through C once
//              the 900 s pass → every tx in txs.json with its basescan URL
//
// Both switches read 1, true, yes or on, and 0, false, no, off or empty; any other value fails the
// run before a key is read or the RPC dialled, so a typo never decides between live and dry.
//
// --dry-run (or AGENTPAY_SMOKE_DRY_RUN=1, the only way through the orchestrator) runs the
// preflight and stops before step 1's deposit, the first broadcast. Every actor reaches the chain
// only through this file's loopback JSON-RPC proxy, which writes each call to live-smoke-rpc.jsonl
// and, in a dry run, refuses every eth_send*; the last test proves the log holds none and that no
// role's nonce moved. A dry run with throwaway keys reports what they lack instead of failing.
//
// Keys come only from AGENTPAY_SMOKE_KEYS, a JSON object of hex keys {"A","B","C"[,"AUTH",
// "TREASURY"]}: never written to keys.json, never logged, and stripped from every child's env (the
// api and relayer C get their own key alone, their logs redacted). --generate-keys writes fresh
// ones to a 0600 file under $TMPDIR, outside the repo, and prints only the addresses and what each
// needs funded. AGENTPAY_SMOKE_API_URL names a running api (the deployed api, over an ssh
// tunnel): its health names TREASURY and AUTH; without it this file starts apps/api on the keys'
// AUTH and TREASURY. The RPC is AGENTPAY_SMOKE_RPC_URL, else https://mainnet.base.org; only its
// origin is ever written.
//
// By hand:
//   node packages/e2e/src/surfaces/live-smoke.test.ts --generate-keys
//   AGENTPAY_LIVE_SMOKE=1 AGENTPAY_SMOKE_KEYS="$(cat <keys file>)" \
//     node packages/e2e/src/surfaces/live-smoke.test.ts --confirm-mainnet --dry-run

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ADDR,
  type AddrName,
  BASE,
  CHANNEL_DEFAULTS,
  CODEHASH,
  envSwitch,
  fromWire,
  type HealthDoc,
  HealthDocSchema,
  PROXY_IMPL,
  type SignedPayment,
  SignedPaymentSchema,
} from '@agentpay/core';
import {
  type ChannelClient,
  type ChannelRecord,
  closeChannel,
  createAgentpayFetch,
  createChannelClient,
  fromViemAccount,
  MemoryStore,
  type OnChainChannel,
} from '@agentpay/sdk';
import { HEALTH_PATH, type Served, serve } from '@agentpay/serve';
import express from 'express';
import {
  type Address,
  concatHex,
  createClient,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  type Hash,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  parseAbiItem,
  parseErc6492Signature,
  parseEther,
  serializeTransaction,
  toHex,
} from 'viem';
import { generatePrivateKey, type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { getBlock } from 'viem/actions';
import { base } from 'viem/chains';
import { z } from 'zod';
import {
  API_MAIN,
  INVOICE_PATH,
  invoicePath,
  lastLogLine,
  NET_TRIPWIRE,
  READY_TIMEOUT_MS,
  STOP_GRACE_MS,
} from '../actors/index.ts';
import { anvilDevAccounts } from '../fixtures/keys.ts';
import { appendTx, readTxLog, type TxRecord } from '../fixtures/txlog.ts';
import { childEnv, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { PollAbortedError, poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';
import { type Hidden, killTree, spawnHidden } from '../lib/spawn.ts';

const SURFACE = 'live-smoke';
const ARGS = process.argv.slice(2);
/** The two switches, read strictly, or the Error naming the one a user mistyped. */
const SWITCHES = ((): { live: boolean; dryRun: boolean } | Error => {
  try {
    return {
      live: envSwitch(process.env, 'AGENTPAY_LIVE_SMOKE'),
      dryRun: envSwitch(process.env, 'AGENTPAY_SMOKE_DRY_RUN'),
    };
  } catch (error) {
    return error as Error;
  }
})();
const LIVE_SMOKE = !(SWITCHES instanceof Error) && SWITCHES.live;
const CONFIRMED = ARGS.includes('--confirm-mainnet') || process.env[E2E_ENV.confirmMainnet] === '1';
const DRY_RUN = ARGS.includes('--dry-run') || (!(SWITCHES instanceof Error) && SWITCHES.dryRun);
const GENERATE_KEYS = ARGS.includes('--generate-keys');
const KEYS_ENV = 'AGENTPAY_SMOKE_KEYS';
const RPC_ENV = 'AGENTPAY_SMOKE_RPC_URL';
const API_URL_ENV = 'AGENTPAY_SMOKE_API_URL';
const MAINNET_RPC = 'https://mainnet.base.org';
const BASESCAN_TX = 'https://basescan.org/tx/';
const RPC_LOG = `${SURFACE}-rpc.jsonl`;
const RELAYER_C_APP = fileURLToPath(new URL('../actors/relayer-c.ts', import.meta.url));
/** Every JSON-RPC method that hands a transaction to the network: a dry run refuses them all. */
const BROADCAST = /^(eth|wallet)_send/i;
const GATE_SKIP =
  'needs AGENTPAY_LIVE_SMOKE=1 and --confirm-mainnet (moves real funds on Base mainnet; add --dry-run to broadcast nothing)';
const DRY_RUN_SKIP = '--dry-run: stops before step 1, the first broadcast';

// Dust: the run escrows $0.20 and spends $0.053 of it plus B's relay gas.
const DEPOSIT = 100_000n;
const PRICE = 1_000n;
const VOUCHERS = 3;
const X = 50_000n;
const INVOICE_ID = 42;
const EXIT_DEPOSIT = 100_000n;
/** BatchSettlement's minimum withdrawDelay: phase 2's exit waits it out in real time. */
const EXIT_DELAY_SECS = 900;
/** What phase 2's finalize pays relayer C from the payout, for its gas. */
const GAS_LEG = 10_000n;
const PER_CALL = 2n * X;
const A_USDC = DEPOSIT + EXIT_DEPOSIT;
const A_WETH = parseEther('0.0001');
const GAS_ETH = parseEther('0.0005');
const ECHO_PATH = '/v1/echo';
const DELEGATED_CODE = concatHex(['0xef0100', ADDR.CALIBUR]).toLowerCase();
/** How far behind our head an actor's health may be: 30 Base blocks, one minute. */
const MAX_HEAD_LAG = 30n;
/** How stale the head may be: Base mines every 2 s. */
const MAX_HEAD_AGE_SECS = 120n;
const SETTLE_WAIT_MS = 300_000;

/**
 * Gas each tx of the run may use, a ceiling: the L1 preflight prices the run from it. AUTH sends
 * the deposit, the refund and the settle; B the swap; C phase 2's deposit, initiate and finalize.
 */
const GAS = {
  deposit: 250_000n,
  refund: 250_000n,
  settle: 150_000n,
  swap: 600_000n,
  initiate: 300_000n,
  finalize: 300_000n,
} as const;
type TxKind = keyof typeof GAS;
const SENDS: Record<'AUTH' | 'B' | 'C', readonly TxKind[]> = {
  AUTH: ['deposit', 'refund', 'settle'],
  B: ['swap'],
  C: ['deposit', 'initiate', 'finalize'],
};
/** The L1 template's calldata: more than any tx of the run carries, and incompressible. */
const L1_TEMPLATE_BYTES = 1_536;

const KEY_ROLES = ['A', 'B', 'C', 'AUTH', 'TREASURY'] as const;
type KeyRole = (typeof KEY_ROLES)[number];
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;

const RECEIVERS_ABI = parseAbi([
  'function receivers(address receiver, address token) view returns (uint128 totalClaimed, uint128 totalSettled)',
]);
const SETTLED_EVENT = parseAbiItem(
  'event Settled(address indexed receiver, address indexed token, address indexed sender, uint128 amount)',
);
const CHANNEL_CONFIG =
  '(address payer, address payerAuthorizer, address receiver, address receiverAuthorizer, address token, uint40 withdrawDelay, bytes32 salt)';
const BATCH_SETTLEMENT_ABI = parseAbi([
  `function deposit(${CHANNEL_CONFIG} config, uint128 amount, address collector, bytes collectorData)`,
  `function getChannelId(${CHANNEL_CONFIG} config) view returns (bytes32)`,
]);
const GAS_PRICE_ORACLE_ABI = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)']);

/** The deposit payload openChannel signs: the ERC-3009 collector data C submits is built from it. */
const intLike = z.union([z.string(), z.number()]).transform((v) => BigInt(v));
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const DepositPayloadSchema = z.object({
  type: z.literal('deposit'),
  channelConfig: z.object({
    payer: hex,
    payerAuthorizer: hex,
    receiver: hex,
    receiverAuthorizer: hex,
    token: hex,
    withdrawDelay: z.number().int(),
    salt: hex,
  }),
  deposit: z.object({
    amount: intLike,
    authorization: z.object({
      erc3009Authorization: z.object({
        validAfter: intLike,
        validBefore: intLike,
        salt: intLike,
        signature: hex,
      }),
    }),
  }),
});

type Requirements = Parameters<ChannelClient['channelOf']>[0];

interface SentPayment {
  scheme: string;
  amount: string;
  payload: unknown;
}

interface Exchange {
  step: string;
  method: string;
  url: string;
  status: number;
  payment?: SentPayment;
  paymentRequired?: unknown;
  paymentResponse?: unknown;
  body: unknown;
}

/** One JSON-RPC call through the proxy: who made it, what it was, what became of it. */
interface RpcLine {
  at: string;
  actor: string;
  method: string;
  /** eth_call and eth_estimateGas: the contract read (the GasPriceOracle's, for rule 8). */
  to?: string;
  outcome: 'forwarded' | 'refused' | 'failed';
  status?: number;
}

/** A txs.json record of this run: TxRecord plus where to see it and the L1 fee its receipt paid. */
type LiveTx = TxRecord & { basescan: string; l1Fee: string | null };

interface RpcProxy {
  url: string;
  close(): Promise<void>;
}

interface Process {
  url: string;
  health: HealthDoc;
  logPath: string | null;
  stop(): Promise<void>;
}

interface SmokeKeys {
  /** The hex keys, for the children's env and their logs' redaction only. */
  secrets: Partial<Record<KeyRole, Hex>>;
  accounts: Partial<Record<KeyRole, PrivateKeyAccount>>;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/** An x402 header: base64 JSON. */
function decodeHeader(value: string | null): unknown {
  return value === null ? undefined : JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function usdc(units: bigint): string {
  return `${formatUnits(units, 6)} USDC`;
}

/** Only the origin: a keyed RPC URL carries its key in the path. */
function originOf(url: string): string {
  return new URL(url).origin;
}

/**
 * AGENTPAY_SMOKE_KEYS, checked without ever echoing a value: A, B and C always; AUTH and TREASURY
 * when this file starts the api. A public anvil dev key is refused (mainnet bots drain them).
 */
function parseSmokeKeys(raw: string | undefined, apiKeys: boolean): SmokeKeys {
  if (!raw) {
    throw new Error(
      `${KEYS_ENV} is unset: run this file with --generate-keys, fund what it prints and export the file's JSON`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${KEYS_ENV} is not JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${KEYS_ENV} is not a JSON object of role → hex key`);
  }
  const entries = Object.entries(parsed);
  const unknown = entries.map(([role]) => role).filter((r) => !KEY_ROLES.includes(r as KeyRole));
  if (unknown.length) {
    throw new Error(
      `${KEYS_ENV} names no such role: ${unknown.join(', ')} (${KEY_ROLES.join(', ')})`,
    );
  }
  const required: KeyRole[] = apiKeys ? ['A', 'B', 'C', 'AUTH', 'TREASURY'] : ['A', 'B', 'C'];
  const missing = required.filter((r) => !(r in parsed));
  if (missing.length) {
    const why = apiKeys ? ` (${API_URL_ENV} is unset, so this file starts the api)` : '';
    throw new Error(`${KEYS_ENV} lacks ${missing.join(', ')}${why}`);
  }
  const keys: SmokeKeys = { secrets: {}, accounts: {} };
  const dev = new Set(anvilDevAccounts().map((a) => a.toLowerCase()));
  const seen = new Map<string, KeyRole>();
  for (const [name, value] of entries) {
    const role = name as KeyRole;
    if (typeof value !== 'string' || !HEX_KEY.test(value)) {
      throw new Error(`${KEYS_ENV}.${role} is not a 0x-prefixed 32-byte hex key`);
    }
    let account: PrivateKeyAccount;
    try {
      account = privateKeyToAccount(value as Hex);
    } catch {
      throw new Error(`${KEYS_ENV}.${role} is not a valid secp256k1 key`);
    }
    const address = account.address.toLowerCase();
    if (dev.has(address)) {
      throw new Error(
        `${KEYS_ENV}.${role} is an anvil dev account: a public key, drained on mainnet`,
      );
    }
    const twin = seen.get(address);
    if (twin) throw new Error(`${KEYS_ENV}.${role} is the same key as ${twin}`);
    seen.set(address, role);
    keys.secrets[role] = value as Hex;
    keys.accounts[role] = account;
  }
  return keys;
}

/**
 * --generate-keys: fresh keys for every role in a 0600 file under $TMPDIR (refused inside the
 * repo), the file's JSON being exactly what AGENTPAY_SMOKE_KEYS takes. Prints the addresses and
 * their funding, never a key.
 */
function generateKeys(): void {
  const dir = realpathSync(tmpdir());
  const inRepo = relative(realpathSync(REPO_ROOT), dir);
  if (inRepo === '' || (!inRepo.startsWith('..') && !isAbsolute(inRepo))) {
    throw new Error(`$TMPDIR ${dir} is inside the repo: point it elsewhere to generate keys`);
  }
  const secrets = Object.fromEntries(KEY_ROLES.map((role) => [role, generatePrivateKey()]));
  const stamp = new Date()
    .toISOString()
    .replaceAll(':', '')
    .replace(/\.\d+Z$/, 'Z');
  const file = join(dir, `agentpay-smoke-keys-${stamp}-${randomBytes(3).toString('hex')}.json`);
  writeFileSync(file, `${JSON.stringify(secrets)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  const mode = statSync(file).mode & 0o777;
  if (mode !== 0o600) throw new Error(`${file} is mode ${mode.toString(8)}, not 600`);
  const funding: Record<KeyRole, string> = {
    A: `${usdc(A_USDC)} + ${formatEther(A_WETH)} WETH, no ETH (the payer)`,
    B: `${formatEther(GAS_ETH)} ETH (payee B: relays A's swap)`,
    C: `${formatEther(GAS_ETH)} ETH (relayer C: phase 2's deposit and exit)`,
    AUTH: `${formatEther(GAS_ETH)} ETH (the api's executor; unused when ${API_URL_ENV} names the deployed api)`,
    TREASURY: "nothing (the api's receiver; unused when the deployed api has its own)",
  };
  const lines = [
    `${SURFACE}: fresh keys in ${file} (mode 600, outside the repo)`,
    ...KEY_ROLES.map((role) => {
      const address = privateKeyToAccount(secrets[role] as Hex).address;
      return `  ${role.padEnd(8)} ${address}  fund: ${funding[role]}`;
    }),
    `then: export ${KEYS_ENV}="$(cat '${file}')"`,
  ];
  console.log(lines.join('\n'));
}

/** The env a child inherits: never the smoke keys or the upstream RPC URL. */
function childBase(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[KEYS_ENV];
  delete env[RPC_ENV];
  return env;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

/**
 * The only way any actor reaches the chain: a JSON-RPC proxy on 127.0.0.1 that forwards to the
 * upstream and appends every call to live-smoke-rpc.jsonl, labelled with the actor its path names
 * (`/api`, `/payee-b`, `/relayer-c`, `/surface`). In a dry run every eth_send* is answered with an
 * error and never forwarded.
 */
async function startRpcProxy(opts: {
  run: string;
  upstream: string;
  dryRun: boolean;
}): Promise<RpcProxy> {
  const file = join(opts.run, RPC_LOG);
  // This run's calls alone: a dry run's proof must not lean on an earlier run's lines.
  writeFileSync(file, '');
  const note = (line: RpcLine): void => appendFileSync(file, `${JSON.stringify(line)}\n`);
  const reply = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const actor = (req.url ?? '/').split(/[/?]/).filter(Boolean)[0] ?? 'unnamed';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      reply(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'parse error' },
      });
      return;
    }
    const calls = (Array.isArray(body) ? body : [body]) as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
    }[];
    const at = new Date().toISOString();
    const lines = calls.map((call): Omit<RpcLine, 'outcome'> => {
      const method = typeof call?.method === 'string' ? call.method : '(none)';
      const first = Array.isArray(call?.params) ? (call.params[0] as { to?: unknown }) : undefined;
      const to =
        (method === 'eth_call' || method === 'eth_estimateGas') && typeof first?.to === 'string'
          ? first.to
          : undefined;
      return { at, actor, method, ...(to === undefined ? {} : { to }) };
    });
    if (opts.dryRun && lines.some((l) => BROADCAST.test(l.method))) {
      for (const line of lines) note({ ...line, outcome: 'refused' });
      const errors = calls.map((call) => ({
        jsonrpc: '2.0',
        id: call?.id ?? null,
        error: { code: -32000, message: `${SURFACE} --dry-run broadcasts nothing` },
      }));
      reply(res, 200, Array.isArray(body) ? errors : errors[0]);
      return;
    }
    let upstream: Response;
    try {
      upstream = await fetch(opts.upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      for (const line of lines) note({ ...line, outcome: 'failed' });
      const why = error instanceof Error ? error.name : 'error';
      reply(res, 502, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: `upstream unreachable (${why})` },
      });
      return;
    }
    const text = await upstream.text();
    for (const line of lines) note({ ...line, outcome: 'forwarded', status: upstream.status });
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
    });
    res.end(text);
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error instanceof Error ? error.message : error));
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => closeServer(server) };
}

function readRpcLog(run: string): RpcLine[] {
  const file = join(run, RPC_LOG);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RpcLine);
}

/** A HealthDoc from `url`, polled until it parses or `abort` names why it never will. */
async function healthOf(
  url: string,
  what: string,
  abort: () => string | null = () => null,
): Promise<HealthDoc> {
  const wire = await poll(
    async () => {
      const res = await fetch(`${url}${HEALTH_PATH}`, { signal: AbortSignal.timeout(5_000) });
      return res.ok ? ((await res.json()) as unknown) : `HTTP ${res.status}`;
    },
    (body) => HealthDocSchema.safeParse(body).success,
    { what, timeoutMs: READY_TIMEOUT_MS, intervalMs: 250, abort },
  );
  return fromWire(HealthDocSchema, wire);
}

/** apps/api or relayer C as a hidden child under the net tripwire, its key in its env alone. */
async function spawnActor(opts: {
  run: string;
  name: 'api' | 'relayer-c';
  script: string;
  env: Record<string, string>;
  secret: Hex;
}): Promise<Process> {
  const probe = createServer();
  const port = await listen(probe);
  await closeServer(probe);
  const url = `http://127.0.0.1:${port}`;
  const env = childEnv(
    { run: opts.run, surface: SURFACE, extra: { ...opts.env, PORT: String(port) } },
    childBase(),
  );
  const proc: Hidden = spawnHidden(process.execPath, ['--import', NET_TRIPWIRE, opts.script], {
    run: opts.run,
    log: `${SURFACE}-${opts.name}.log`,
    env,
    cwd: REPO_ROOT,
    label: opts.name,
    surface: SURFACE,
    redact: [opts.secret],
  });
  const stop = async (): Promise<void> => {
    await killTree(proc, { graceMs: STOP_GRACE_MS });
  };
  try {
    const health = await healthOf(url, `${opts.name} health on ${url}`, () => {
      const exit = proc.exitInfo();
      return exit ? `exited (code ${exit.code}, signal ${exit.signal})` : null;
    });
    return { url, health, logPath: proc.logPath, stop };
  } catch (error) {
    await killTree(proc, { graceMs: 5_000 });
    const why = error instanceof PollAbortedError ? 'exited' : 'never answered health';
    throw new Error(`${opts.name} ${why}: ${lastLogLine(proc.logPath)}`, { cause: error });
  }
}

/**
 * Payee B in this process: serve() on network 'base' (no L1 fixture, so its agentpay-swap 402
 * prices L1 from the GasPriceOracle), receiver = executor = B, `POST /v1/invoice/:id` at X.
 * payee-b.ts is the fork's: it pins network 'base-fork'.
 */
async function startPayeeB(opts: {
  run: string;
  rpcUrl: string;
  key: Hex;
  B: Address;
}): Promise<Process> {
  const dataDir = join(opts.run, 'data', `${SURFACE}-payee-b`);
  mkdirSync(dataDir, { recursive: true });
  const client = createClient({ chain: base, transport: http(opts.rpcUrl) });
  const served: Served = serve(
    {
      network: 'base',
      rpcUrl: opts.rpcUrl,
      receiver: opts.B,
      executorKey: opts.key,
      routes: {
        [`POST ${INVOICE_PATH}`]: {
          price: X,
          description: 'An invoice from payee B, a third party running serve() on its own key',
        },
      },
      dataDir,
    },
    {
      client,
      channelClock: async () => Number((await getBlock(client, { blockTag: 'latest' })).timestamp),
      onError: (error: unknown) => console.error(`[${SURFACE} payee-b]`, error),
    },
  );
  const app = express();
  app.disable('x-powered-by');
  app.use(served.router);
  app.post(INVOICE_PATH, (req, res) => {
    res.json({ invoice: req.params.id, payee: opts.B });
  });
  const server = createServer(app);
  let port: number;
  try {
    port = await listen(server);
  } catch (error) {
    await served.close();
    throw error;
  }
  const url = `http://127.0.0.1:${port}`;
  const stop = async (): Promise<void> => {
    await closeServer(server);
    await served.close();
  };
  try {
    return { url, health: await healthOf(url, `payee B health on ${url}`), logPath: null, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (GENERATE_KEYS) {
  generateKeys();
} else if (process.env.CI) {
  test('live-smoke', { skip: 'never in CI: it moves real funds on Base mainnet' }, () => {});
} else if (SWITCHES instanceof Error) {
  test('live-smoke: AGENTPAY_LIVE_SMOKE and AGENTPAY_SMOKE_DRY_RUN are switches', () => {
    throw SWITCHES;
  });
} else if (!LIVE_SMOKE || !CONFIRMED) {
  test('live-smoke', { skip: GATE_SKIP }, () => {});
} else {
  const run = runDir();
  const upstream = process.env[RPC_ENV] || MAINNET_RPC;
  const remoteApi = process.env[API_URL_ENV] || null;
  /** The live steps: skipped by a dry run, each failing alone if an earlier one failed. */
  const live = { skip: DRY_RUN ? DRY_RUN_SKIP : false } as const;
  const store = new MemoryStore();
  const exitStore = new MemoryStore();
  const exchanges: Exchange[] = [];
  let step = 'preflight';
  const record: {
    mode: 'dry-run' | 'live';
    rpc: string;
    rpcLog: string;
    roles?: Partial<Record<KeyRole, Address>>;
    head?: { block: bigint; timestamp: bigint; client: string };
    l1?: Record<string, unknown>;
    actors?: Record<string, string>;
    funding?: { problems: string[]; balances: Record<string, Record<string, bigint>> };
    nonces?: Record<string, number>;
    channelId?: Hex;
    exitChannelId?: Hex;
    steps: Record<string, unknown>;
    txs: LiveTx[];
    exchanges: Exchange[];
  } = {
    mode: DRY_RUN ? 'dry-run' : 'live',
    rpc: originOf(upstream),
    rpcLog: RPC_LOG,
    steps: {},
    txs: [],
    exchanges,
  };
  let keys: SmokeKeys | null = null;
  let proxy: RpcProxy | null = null;
  let client: PublicClient | null = null;
  let api: Process | null = null;
  let payee: Process | null = null;
  let relayer: Process | null = null;
  let TREASURY: Address | null = null;
  let AUTH: Address | null = null;
  let channels: ChannelClient | null = null;
  let exitChannels: ChannelClient | null = null;
  let pay: typeof globalThis.fetch | null = null;
  let echoOffer: Requirements | null = null;
  let exitOffer: Requirements | null = null;
  let channelId: Hex | null = null;
  let exitChannelId: Hex | null = null;
  let exitInitiatedAt = 0;
  let step1Block = 0n;
  /**
   * The tests that passed. A live step runs only on what it builds on, so a failed preflight or
   * step never leads into a broadcast; the refund and the exit need only their own channel, so a
   * run that breaks midway still hands A's escrow back.
   */
  const done = new Set<string>();
  const need = (...names: string[]): void => {
    assert.ok(!DRY_RUN, 'a dry run broadcasts nothing');
    const missing = names.filter((name) => !done.has(name));
    assert.deepEqual(missing, [], `needs ${missing.join(', ')} to have passed`);
  };

  after(async () => {
    writeFileSync(join(run, `${SURFACE}.json`), json(record));
    await payee?.stop();
    await relayer?.stop();
    await api?.stop();
    await proxy?.close();
  });

  /** Every request A makes goes through here: what was paid with which scheme, and the answers. */
  const recording: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const signature = decodeHeader(request.headers.get('payment-signature')) as
      | { accepted?: { scheme?: string; amount?: string }; payload?: unknown }
      | undefined;
    const res = await fetch(request);
    exchanges.push({
      step,
      method: request.method,
      url: request.url,
      status: res.status,
      ...(signature && {
        payment: {
          scheme: signature.accepted?.scheme ?? '',
          amount: signature.accepted?.amount ?? '',
          payload: signature.payload,
        },
      }),
      paymentRequired: decodeHeader(res.headers.get('payment-required')),
      paymentResponse: decodeHeader(res.headers.get('payment-response')),
      body: parseBody(await res.clone().text()),
    });
    return res;
  };
  const paidSince = (from: number): (Exchange & { payment: SentPayment })[] =>
    exchanges.slice(from).filter((e): e is Exchange & { payment: SentPayment } => !!e.payment);

  const rpc = (): PublicClient => {
    assert.ok(client, 'needs the RPC proxy');
    return client;
  };
  const account = (role: KeyRole): PrivateKeyAccount => {
    const found = keys?.accounts[role];
    assert.ok(found, `needs ${role}'s key`);
    return found;
  };
  const secret = (role: KeyRole): Hex => {
    const found = keys?.secrets[role];
    assert.ok(found, `needs ${role}'s key`);
    return found;
  };
  const balanceOf = (token: Address, owner: Address): Promise<bigint> =>
    rpc().readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
  const codeOf = async (address: Address): Promise<string | undefined> =>
    (await rpc().getCode({ address }))?.toLowerCase();
  const receiverOf = async (treasury: Address): Promise<{ claimed: bigint; settled: bigint }> => {
    const [claimed, settled] = await rpc().readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: RECEIVERS_ABI,
      functionName: 'receivers',
      args: [treasury, ADDR.USDC],
    });
    return { claimed, settled };
  };
  const chain = (id: Hex): Promise<OnChainChannel> => {
    assert.ok(channels, 'needs the channel client');
    return channels.readChannel(id);
  };
  const charged = async (id: Hex): Promise<bigint> => {
    assert.ok(channels, 'needs the channel client');
    const stored: ChannelRecord | undefined = await channels.record(id);
    return BigInt(stored?.context?.chargedCumulativeAmount ?? '0');
  };
  const echoUrl = (msg?: string): string => {
    assert.ok(api, 'needs the api');
    return `${api.url}${ECHO_PATH}${msg === undefined ? '' : `?msg=${encodeURIComponent(msg)}`}`;
  };
  /** One paid GET /v1/echo through the fetch; the body is the api's echo of `msg`. */
  const echo = async (msg: string): Promise<void> => {
    assert.ok(pay, 'needs the fetch');
    const res = await pay(echoUrl(msg));
    const body = await res.text();
    assert.equal(res.status, 200, `GET ${ECHO_PATH} ${msg}: ${res.status} ${body}`);
    assert.deepEqual(JSON.parse(body), { msg });
  };
  const acceptsOf = async (url: string, init: RequestInit): Promise<Requirements[]> => {
    const unpaid = await recording(url, init);
    assert.equal(unpaid.status, 402, `${init.method ?? 'GET'} ${url} unpaid`);
    const required = decodeHeader(unpaid.headers.get('payment-required')) as
      | { accepts: Requirements[] }
      | undefined;
    assert.ok(required, 'the 402 carries no payment-required header');
    return required.accepts;
  };
  const offerIn = (accepts: Requirements[], scheme: string): Requirements => {
    const offer = accepts.find((a) => a.scheme === scheme);
    assert.ok(offer, `no ${scheme} offer in ${accepts.map((a) => a.scheme)}`);
    return offer;
  };
  /** The tx's receipt into txs.json with its basescan URL and the L1 fee it paid; it must succeed. */
  const logLive = async (hash: Hash, label: string): Promise<LiveTx> => {
    const client = rpc();
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    const tx = await client.getTransaction({ hash });
    const raw = (await client.request({
      method: 'eth_getTransactionReceipt',
      params: [hash],
    })) as { l1Fee?: Hex } | null;
    const entry: LiveTx = {
      label: `${step}: ${label}`,
      surface: SURFACE,
      at: new Date().toISOString(),
      hash,
      from: receipt.from,
      to: receipt.to,
      status: receipt.status,
      block: receipt.blockNumber.toString(),
      gasUsed: receipt.gasUsed.toString(),
      effectiveGasPrice: receipt.effectiveGasPrice.toString(),
      type: tx.type,
      revert: null,
      error: null,
      basescan: `${BASESCAN_TX}${hash}`,
      l1Fee: raw?.l1Fee ? BigInt(raw.l1Fee).toString() : null,
    };
    appendTx(run, entry);
    record.txs.push(entry);
    console.log(`[${SURFACE}] ${entry.label}: ${entry.basescan}`);
    assert.equal(receipt.status, 'success', `${entry.label} reverted: ${entry.basescan}`);
    return entry;
  };
  /** POST relayer C /relay: C broadcasts `data` to `to`; the mined tx goes to txs.json. */
  const relay = async (
    request: { to: Address; data: Hex; authorization?: unknown },
    label: string,
  ): Promise<LiveTx> => {
    assert.ok(relayer, 'needs relayer C');
    const res = await fetch(`${relayer.url}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: request.to,
        data: request.data,
        ...(request.authorization === undefined ? {} : { authorization: request.authorization }),
      }),
    });
    const body = (await res.json()) as { hash?: Hash; code?: string; detail?: string };
    assert.ok(
      res.status === 200 && body.hash,
      `relayer C answered ${res.status} ${body.code ?? ''}: ${body.detail ?? ''}`,
    );
    return logLive(body.hash, label);
  };
  /** Each role's mined nonce: a dry run must leave every one where it found it. */
  const nonces = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const [role, address] of Object.entries(record.roles ?? {})) {
      out[role] = await rpc().getTransactionCount({ address, blockTag: 'latest' });
    }
    return out;
  };

  test('keys: A, B and C (and AUTH, TREASURY without an api URL) come from AGENTPAY_SMOKE_KEYS, distinct, none a public dev key', () => {
    keys = parseSmokeKeys(process.env[KEYS_ENV], remoteApi === null);
    record.roles = Object.fromEntries(
      Object.entries(keys.accounts).map(([role, a]) => [role, a.address]),
    );
    for (const role of ['A', 'B', 'C'] as const) assert.ok(keys.accounts[role], `${role}'s key`);
    if (remoteApi === null) {
      TREASURY = account('TREASURY').address;
      AUTH = account('AUTH').address;
    }
    const kept = existsSync(join(run, 'keys.json'))
      ? readFileSync(join(run, 'keys.json'), 'utf8')
      : '';
    for (const value of Object.values(keys.secrets)) {
      assert.ok(!kept.includes(value.slice(2).toLowerCase()), 'a smoke key is in keys.json');
    }
    done.add('keys');
  });

  test('chain: the RPC answers Base mainnet (8453), not a fork, at a head under two minutes old', async () => {
    assert.ok(keys, 'needs the keys');
    proxy = await startRpcProxy({ run, upstream, dryRun: DRY_RUN });
    client = createPublicClient({
      cacheTime: 0,
      transport: http(`${proxy.url}/surface`, { retryCount: 2, timeout: 20_000 }),
    });
    const chainId = await client.getChainId();
    assert.equal(chainId, BASE.id, `chainId ${chainId}`);
    const version = await client.request({ method: 'web3_clientVersion' });
    assert.ok(!/anvil|hardhat|ganache|tenderly/i.test(version), `a fork answered: ${version}`);
    const head = await client.getBlock({ blockTag: 'latest' });
    const age = BigInt(Math.floor(Date.now() / 1000)) - head.timestamp;
    assert.ok(age < MAX_HEAD_AGE_SECS, `the head ${head.number} is ${age} s old`);
    record.head = { block: head.number, timestamp: head.timestamp, client: version };
    done.add('chain');
  });

  test('pins: every contract the run touches has its pinned code hash, and every proxy its pinned implementation, at the head', async () => {
    const client = rpc();
    const drift: string[] = [];
    for (const name of Object.keys(ADDR) as AddrName[]) {
      const code = await client.getCode({ address: ADDR[name] });
      const hash = code ? keccak256(code) : null;
      if (hash !== CODEHASH[name]) drift.push(`${name} code ${hash} (pinned ${CODEHASH[name]})`);
    }
    for (const [name, pin] of Object.entries(PROXY_IMPL) as [
      AddrName,
      NonNullable<(typeof PROXY_IMPL)[AddrName]>,
    ][]) {
      const slot = await client.getStorageAt({ address: ADDR[name], slot: pin.slot });
      const impl = slot ? getAddress(`0x${slot.slice(-40)}`) : null;
      if (!impl || !isAddressEqual(impl, pin.implementation)) {
        drift.push(`${name} implementation ${impl} (pinned ${pin.implementation})`);
        continue;
      }
      const code = await client.getCode({ address: impl });
      if (!code || keccak256(code) !== pin.codehash) drift.push(`${name} implementation code`);
    }
    assert.deepEqual(drift, [], 'mainnet drifted from the pins the code was verified against');
    done.add('pins');
  });

  test('L1: the run is priced from the GasPriceOracle (rule 8): a nonzero L1 fee plus L2 gas per tx, what B, C and AUTH need', async () => {
    const client = rpc();
    const fees = await client.estimateFeesPerGas();
    const template = serializeTransaction({
      type: 'eip1559',
      chainId: BASE.id,
      nonce: 1,
      gas: GAS.swap,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      to: ADDR.X402_BATCH_SETTLEMENT,
      data: toHex(randomBytes(L1_TEMPLATE_BYTES)),
    });
    const l1Fee = await client.readContract({
      address: ADDR.GAS_PRICE_ORACLE,
      abi: GAS_PRICE_ORACLE_ABI,
      functionName: 'getL1Fee',
      args: [template],
    });
    assert.ok(l1Fee > 0n, 'GasPriceOracle.getL1Fee priced L1 at zero');
    const perTx = Object.fromEntries(
      Object.entries(GAS).map(([kind, gas]) => [kind, l1Fee + gas * fees.maxFeePerGas]),
    ) as Record<TxKind, bigint>;
    // Twice the sum: headroom for a fee spike between this read and the sends.
    const needs = Object.fromEntries(
      Object.entries(SENDS).map(([role, kinds]) => [
        role,
        2n * kinds.reduce((sum, kind) => sum + perTx[kind], 0n),
      ]),
    ) as Record<keyof typeof SENDS, bigint>;
    for (const [role, need] of Object.entries(needs)) {
      assert.ok(need <= GAS_ETH, `${role} needs ${formatEther(need)} ETH, above its funding`);
    }
    record.l1 = {
      oracle: ADDR.GAS_PRICE_ORACLE,
      templateBytes: L1_TEMPLATE_BYTES,
      l1Fee,
      maxFeePerGas: fees.maxFeePerGas,
      perTx,
      needs,
    };
    done.add('L1');
  });

  test('actors: the api, payee B and relayer C answer health on Base mainnet at our head, every RPC call through the loopback proxy', async () => {
    assert.ok(proxy && keys, 'needs the proxy and the keys');
    const client = rpc();
    if (remoteApi) {
      const health = await healthOf(remoteApi, `the api at ${remoteApi}`);
      TREASURY = health.receiver;
      AUTH = health.executor;
      api = { url: remoteApi.replace(/\/$/, ''), health, logPath: null, stop: async () => {} };
      record.roles = { ...record.roles, TREASURY, AUTH };
    }
    // Before any actor of ours is up: the dry run's last test holds every role to these.
    record.nonces = await nonces();
    if (!remoteApi) {
      assert.ok(TREASURY && AUTH, 'needs TREASURY and AUTH');
      const dataDir = join(run, 'data', `${SURFACE}-api`);
      mkdirSync(dataDir, { recursive: true });
      api = await spawnActor({
        run,
        name: 'api',
        script: API_MAIN,
        env: {
          AGENTPAY_NETWORK: 'base',
          AGENTPAY_BASE_RPC_URL: `${proxy.url}/api`,
          AGENTPAY_TREASURY: TREASURY,
          AGENTPAY_AUTH_KEY: secret('AUTH'),
          AGENTPAY_DATA_DIR: dataDir,
          AGENTPAY_BIND: '127.0.0.1',
        },
        secret: secret('AUTH'),
      });
      assert.ok(
        isAddressEqual(api.health.receiver, TREASURY),
        `api receiver ${api.health.receiver}`,
      );
      assert.ok(isAddressEqual(api.health.executor, AUTH), `api executor ${api.health.executor}`);
    }
    const B = account('B').address;
    payee = await startPayeeB({ run, rpcUrl: `${proxy.url}/payee-b`, key: secret('B'), B });
    assert.ok(
      isAddressEqual(payee.health.receiver, B),
      `payee B receiver ${payee.health.receiver}`,
    );
    relayer = await spawnActor({
      run,
      name: 'relayer-c',
      script: RELAYER_C_APP,
      env: { AGENTPAY_RELAYER_KEY: secret('C'), AGENTPAY_BASE_RPC_URL: `${proxy.url}/relayer-c` },
      secret: secret('C'),
    });
    const C = account('C').address;
    assert.ok(isAddressEqual(relayer.health.executor, C), `relayer C ${relayer.health.executor}`);

    assert.ok(api, 'needs the api');
    const head = await client.getBlockNumber();
    for (const [name, actor] of [
      ['api', api],
      ['payee B', payee],
      ['relayer C', relayer],
    ] as const) {
      const lag = head - BigInt(actor.health.block);
      assert.ok(lag < MAX_HEAD_LAG, `${name} is ${lag} blocks behind mainnet's head ${head}`);
    }
    record.actors = {
      api: remoteApi ? `${originOf(remoteApi)} (running)` : api.url,
      payeeB: payee.url,
      relayerC: relayer.url,
    };
    const signer = fromViemAccount(account('A'));
    channels = createChannelClient({ client, signer, store, fetch: recording });
    exitChannels = createChannelClient({ client, signer, store: exitStore, fetch: recording });
    pay = createAgentpayFetch({
      client,
      signer,
      budget: { perCall: PER_CALL, perDay: PER_CALL + DEPOSIT },
      store,
      channel: { deposit: DEPOSIT },
      maxSellAmounts: { [ADDR.WETH]: A_WETH },
      fetch: recording,
    });
    done.add('actors');
  });

  test('funding: A holds 0.20 USDC (less than 0.25, so step 3 must swap) and 0.0001 WETH with no code; B, C and AUTH hold the ETH their txs cost', async () => {
    assert.ok(AUTH && record.l1, 'needs AUTH and the L1 pricing');
    const A = account('A').address;
    const aUsdc = await balanceOf(ADDR.USDC, A);
    const aWeth = await balanceOf(ADDR.WETH, A);
    const balances: Record<string, Record<string, bigint>> = {
      A: { USDC: aUsdc, WETH: aWeth, ETH: await rpc().getBalance({ address: A }) },
    };
    const problems: string[] = [];
    if (aUsdc < A_USDC) problems.push(`A holds ${usdc(aUsdc)}, needs ${usdc(A_USDC)}`);
    if (aUsdc >= A_USDC + X) {
      problems.push(`A holds ${usdc(aUsdc)}: step 3 would pay B in USDC, not swap WETH`);
    }
    if (aWeth < A_WETH) {
      problems.push(`A holds ${formatEther(aWeth)} WETH, needs ${formatEther(A_WETH)} WETH`);
    }
    if ((await codeOf(A)) !== undefined) {
      problems.push('A carries code: a fresh A is not delegated');
    }
    const senders: Record<keyof typeof SENDS, Address> = {
      AUTH,
      B: account('B').address,
      C: account('C').address,
    };
    // The L1 test held each sender's priced txs (twice over) under GAS_ETH, so GAS_ETH is the bar.
    for (const [role, address] of Object.entries(senders) as [keyof typeof SENDS, Address][]) {
      const eth = await rpc().getBalance({ address });
      balances[role] = { ETH: eth };
      if (eth < GAS_ETH) {
        problems.push(`${role} holds ${formatEther(eth)} ETH, needs ${formatEther(GAS_ETH)}`);
      }
    }
    record.funding = { problems, balances };
    if (DRY_RUN) {
      if (problems.length) {
        console.log(`[${SURFACE}] --dry-run: a live run would refuse: ${problems.join('; ')}`);
      }
      return;
    }
    assert.deepEqual(problems, [], 'fund what --generate-keys printed');
    done.add('funding');
  });

  test("offers: the api's echo asks 1,000 into a channel to TREASURY; B's invoice asks X, its swap X plus gas; both of A's channels are empty", async () => {
    assert.ok(api && payee && channels && exitChannels && TREASURY && AUTH, 'needs the actors');
    const A = account('A').address;
    const B = account('B').address;
    echoOffer = offerIn(await acceptsOf(echoUrl(), {}), 'batch-settlement');
    assert.equal(echoOffer.amount, PRICE.toString(), `the echo asks ${echoOffer.amount}`);
    assert.ok(isAddressEqual(echoOffer.payTo as Address, TREASURY), `payTo ${echoOffer.payTo}`);
    const opened = channels.channelOf(echoOffer);
    assert.ok(isAddressEqual(opened.config.payer, A), `payer ${opened.config.payer}`);
    assert.ok(isAddressEqual(opened.config.receiverAuthorizer, AUTH));
    assert.equal(opened.config.withdrawDelay, CHANNEL_DEFAULTS.withdrawDelay);
    channelId = opened.channelId;
    record.channelId = channelId;
    const state = await chain(channelId);
    assert.equal(state.balance, 0n, `A's channel with the api ${channelId} is not fresh`);

    // Phase 2's channel: the api's own offer with the contract's shortest withdrawDelay. No payee
    // opens one (serve pins CHANNEL_DEFAULTS), so C submits its deposit; the contract must agree
    // on its id before anything is signed.
    exitOffer = { ...echoOffer, extra: { ...echoOffer.extra, withdrawDelay: EXIT_DELAY_SECS } };
    const exit = exitChannels.channelOf(exitOffer);
    assert.equal(exit.config.withdrawDelay, EXIT_DELAY_SECS);
    assert.notEqual(exit.channelId, channelId);
    const onChainId = await rpc().readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: BATCH_SETTLEMENT_ABI,
      functionName: 'getChannelId',
      args: [
        {
          payer: exit.config.payer,
          payerAuthorizer: exit.config.payerAuthorizer,
          receiver: exit.config.receiver,
          receiverAuthorizer: exit.config.receiverAuthorizer,
          token: exit.config.token,
          withdrawDelay: exit.config.withdrawDelay,
          salt: exit.config.salt,
        },
      ],
    });
    assert.equal(onChainId.toLowerCase(), exit.channelId.toLowerCase(), 'getChannelId disagrees');
    exitChannelId = exit.channelId;
    record.exitChannelId = exitChannelId;
    assert.equal((await chain(exitChannelId)).balance, 0n, `phase 2's channel is not fresh`);

    const accepts = await acceptsOf(`${payee.url}${invoicePath(INVOICE_ID)}`, { method: 'POST' });
    const swap = offerIn(accepts, 'agentpay-swap');
    const others = accepts.filter((o) => o.scheme !== 'agentpay-swap');
    assert.ok(others.length > 0, 'B offers the invoice at its plain price too');
    for (const o of others) assert.equal(o.amount, X.toString(), `${o.scheme} asks X`);
    assert.equal(swap.extra.priceIncludesGas, true, 'the swap 402 says its price includes gas');
    // serve on 'base' priced the relay's L1 from the GasPriceOracle (no fixture is allowed there).
    assert.ok(BigInt(swap.amount) > X, `the swap asks X plus gas: ${swap.amount}`);
    assert.ok(isAddressEqual(swap.payTo as Address, B), `payTo ${swap.payTo}`);
    const oracleReads = readRpcLog(run).filter(
      (l) => l.actor === 'payee-b' && l.to?.toLowerCase() === ADDR.GAS_PRICE_ORACLE.toLowerCase(),
    );
    assert.ok(oracleReads.length > 0, "payee B's 402 read no GasPriceOracle");
    record.steps.offers = {
      echo: echoOffer,
      exit: exitOffer,
      swap,
      gasPricedIn: BigInt(swap.amount) - X,
    };
    done.add('offers');
  });

  if (DRY_RUN) {
    test('dry-run: stopped before step 1, the first broadcast: the RPC log holds no eth_send*, and no role sent a tx', async () => {
      const lines = readRpcLog(run);
      assert.ok(lines.length > 0, `the proxy logged no call (${RPC_LOG})`);
      const actors = new Set(lines.map((l) => l.actor));
      const want = remoteApi
        ? ['surface', 'payee-b', 'relayer-c']
        : ['surface', 'api', 'payee-b', 'relayer-c'];
      for (const actor of want) assert.ok(actors.has(actor), `${actor} never reached the proxy`);
      const sends = lines.filter((l) => BROADCAST.test(l.method));
      assert.deepEqual(sends, [], `${RPC_LOG} holds a broadcast`);
      assert.ok(record.nonces, 'needs the nonces at the start');
      assert.deepEqual(await nonces(), record.nonces, 'a role sent a tx during the dry run');
      record.steps.dryRun = {
        rpcCalls: lines.length,
        byActor: Object.fromEntries(
          [...actors].map((a) => [a, lines.filter((l) => l.actor === a).length]),
        ),
        broadcasts: sends.length,
      };
    });
  }

  test(
    'step 1: the fetch escrows 100,000 in a channel with the api with voucher 1; AUTH broadcasts the deposit',
    live,
    async () => {
      need('keys', 'chain', 'pins', 'L1', 'actors', 'funding', 'offers');
      assert.ok(api && channelId, 'needs the api and the channel id');
      step = 'step 1';
      const A = account('A').address;
      const usdc0 = await balanceOf(ADDR.USDC, A);
      step1Block = await rpc().getBlockNumber();
      const from = exchanges.length;
      await echo('step 1');
      const paid = paidSince(from);
      assert.deepEqual(
        paid.map((e) => e.payment.scheme),
        ['batch-settlement'],
        'the selector paid step 1 through batch-settlement',
      );
      const settle = paid[0]?.paymentResponse as
        | { success?: boolean; transaction?: Hex }
        | undefined;
      assert.ok(settle?.success && settle.transaction, `payment-response ${json(settle)}`);
      const tx = await logLive(
        settle.transaction,
        "AUTH deposits A's 100,000 into the api's channel",
      );
      assert.ok(
        AUTH && tx.from && isAddressEqual(tx.from, AUTH),
        `the deposit came from ${tx.from}`,
      );
      const state = await chain(channelId);
      assert.equal(state.balance, DEPOSIT, 'the channel holds the deposit');
      assert.equal(state.totalClaimed, 0n);
      assert.equal(await charged(channelId), PRICE, 'voucher 1 covers one call');
      assert.equal(await balanceOf(ADDR.USDC, A), usdc0 - DEPOSIT);
      record.steps.step1 = { channel: state, deposit: tx.basescan };
      done.add('step 1');
    },
  );

  test('step 2: two more calls answer 200 on vouchers alone', live, async () => {
    need('step 1');
    assert.ok(channelId, 'needs the channel from step 1');
    step = 'step 2';
    const from = exchanges.length;
    for (let i = 2; i <= VOUCHERS; i++) await echo(`step 2 call ${i}`);
    const schemes = new Set(paidSince(from).map((e) => e.payment.scheme));
    assert.deepEqual([...schemes], ['batch-settlement'], 'step 2 paid only vouchers');
    assert.equal(await charged(channelId), PRICE * BigInt(VOUCHERS));
    assert.equal((await chain(channelId)).balance, DEPOSIT, 'vouchers move nothing on chain');
    record.steps.step2 = { charged: PRICE * BigInt(VOUCHERS) };
    done.add('step 2');
  });

  test(
    "phase 2 opens: A signs a withdrawDelay-900 channel's ERC-3009 deposit of 100,000, relayer C broadcasts it, and A has no free USDC left",
    live,
    async () => {
      need('step 2');
      assert.ok(exitChannels && exitOffer && exitChannelId && api, 'needs the phase 2 offer');
      step = 'phase 2 open';
      const A = account('A').address;
      const usdc0 = await balanceOf(ADDR.USDC, A);
      // Signed only: the voucher it carries never leaves this process, so nothing can claim it.
      const payment = await exitChannels.openChannel(exitOffer, {
        payee: api.url,
        deposit: EXIT_DEPOSIT,
        maxClaimable: PRICE,
      });
      assert.equal(payment.kind, 'deposit');
      assert.equal(payment.channelId.toLowerCase(), exitChannelId.toLowerCase());
      const { channelConfig: c, deposit } = DepositPayloadSchema.parse(payment.payload.payload);
      assert.equal(c.withdrawDelay, EXIT_DELAY_SECS);
      assert.equal(deposit.amount, EXIT_DEPOSIT);
      const auth = deposit.authorization.erc3009Authorization;
      // What the x402 facilitator submits for an ERC-3009 deposit (buildEip3009DepositCollectorData).
      const collectorData = encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }],
        [
          auth.validAfter,
          auth.validBefore,
          auth.salt,
          parseErc6492Signature(auth.signature as Hex).signature,
        ],
      );
      const data = encodeFunctionData({
        abi: BATCH_SETTLEMENT_ABI,
        functionName: 'deposit',
        args: [
          {
            payer: getAddress(c.payer),
            payerAuthorizer: getAddress(c.payerAuthorizer),
            receiver: getAddress(c.receiver),
            receiverAuthorizer: getAddress(c.receiverAuthorizer),
            token: getAddress(c.token),
            withdrawDelay: c.withdrawDelay,
            salt: c.salt as Hex,
          },
          deposit.amount,
          ADDR.ERC3009_DEPOSIT_COLLECTOR,
          collectorData,
        ],
      });
      const tx = await relay(
        { to: ADDR.X402_BATCH_SETTLEMENT, data },
        "C deposits A's 100,000 into the withdrawDelay-900 channel",
      );
      const state = await chain(exitChannelId);
      assert.equal(state.balance, EXIT_DEPOSIT);
      assert.equal(state.available, EXIT_DEPOSIT);
      assert.equal(await balanceOf(ADDR.USDC, A), usdc0 - EXIT_DEPOSIT);
      assert.ok(usdc0 - EXIT_DEPOSIT < X, 'A keeps less than X: step 3 must swap');
      record.steps.phase2Open = { channel: state, deposit: tx.basescan };
      done.add('phase 2 open');
    },
  );

  test(
    'step 3: with too little free USDC the fetch pays B X plus its relay gas through agentpay-swap from WETH, delegating A to Calibur; B relays it',
    live,
    async () => {
      need('phase 2 open');
      assert.ok(payee && pay, 'needs payee B and the fetch');
      step = 'step 3';
      const A = account('A').address;
      const B = account('B').address;
      const url = `${payee.url}${invoicePath(INVOICE_ID)}`;
      assert.equal(await codeOf(A), undefined, 'A is not delegated before step 3');
      const b0 = await balanceOf(ADDR.USDC, B);
      const weth0 = await balanceOf(ADDR.WETH, A);
      const from = exchanges.length;
      const res = await pay(url, { method: 'POST' });
      const body = await res.text();
      assert.equal(res.status, 200, `POST ${invoicePath(INVOICE_ID)}: ${res.status} ${body}`);
      assert.deepEqual(JSON.parse(body), { invoice: String(INVOICE_ID), payee: B });
      const paid = paidSince(from).filter((e) => e.status === 200);
      assert.deepEqual(
        paid.map((e) => e.payment.scheme),
        ['agentpay-swap'],
        'the selector paid B once, through agentpay-swap',
      );
      const sent = paid[0];
      assert.ok(sent);
      const payment: SignedPayment = fromWire(SignedPaymentSchema, sent.payment.payload);
      const { intent } = payment;
      assert.ok(isAddressEqual(intent.payer, A) && isAddressEqual(intent.receiver, B));
      assert.ok(isAddressEqual(intent.sellToken, ADDR.WETH), `sells ${intent.sellToken}`);
      assert.equal(intent.buyAmount, BigInt(sent.payment.amount), 'buys exactly what B asked');
      assert.ok(intent.buyAmount > X, 'B priced its relay gas in');
      const settle = sent.paymentResponse as { success?: boolean; transaction?: Hex } | undefined;
      assert.ok(settle?.success && settle.transaction, `payment-response ${json(settle)}`);
      const tx = await logLive(settle.transaction, "B relays A's WETH → USDC swap batch");
      assert.ok(tx.from && isAddressEqual(tx.from, B), `the swap came from ${tx.from}`);
      assert.equal(
        await balanceOf(ADDR.USDC, B),
        b0 + intent.buyAmount,
        'B received what it asked',
      );
      const wethSpent = weth0 - (await balanceOf(ADDR.WETH, A));
      assert.ok(wethSpent > 0n && wethSpent <= intent.sellAmountMax, `WETH spent ${wethSpent}`);
      assert.equal(await codeOf(A), DELEGATED_CODE, 'A carries the Calibur delegation');
      record.steps.step3 = {
        buyAmount: intent.buyAmount,
        gasPricedIn: intent.buyAmount - X,
        wethSpent,
        swap: tx.basescan,
      };
      done.add('step 3');
    },
  );

  test(
    "phase 2 initiates: A signs initiateWithdraw of the channel's 100,000 as a Calibur batch with executor C; C broadcasts it",
    live,
    async () => {
      need('phase 2 open');
      assert.ok(exitChannels && exitChannelId, 'needs the phase 2 channel');
      step = 'phase 2 initiate';
      const C = account('C').address;
      const exit = await exitChannels.exitChannel({ channelId: exitChannelId, relayer: C });
      assert.equal(exit.phase, 'initiate');
      assert.equal(exit.amount, EXIT_DEPOSIT);
      // After step 3 A carries Calibur; without it (step 3 failed) the batch delegates A itself.
      if (done.has('step 3'))
        assert.equal(exit.authorization, undefined, 'A already carries Calibur');
      const tx = await relay(
        { to: exit.to, data: exit.data, authorization: exit.authorization },
        "C initiates A's withdrawal",
      );
      const state = await chain(exitChannelId);
      assert.equal(state.withdrawal.amount, EXIT_DEPOSIT);
      assert.ok(state.withdrawal.initiatedAt > 0, 'the withdrawal is pending');
      exitInitiatedAt = state.withdrawal.initiatedAt;
      record.steps.phase2Initiate = { withdrawal: state.withdrawal, initiate: tx.basescan };
      done.add('phase 2 initiate');
    },
  );

  test(
    "step 4: closeChannel: the api claims 3,000 and refunds A the rest; its watchdog settles TREASURY's claim",
    live,
    async () => {
      need('step 1');
      assert.ok(channels && channelId && TREASURY && AUTH, 'needs the channel from step 1');
      step = 'step 4';
      const A = account('A').address;
      const total = await charged(channelId);
      const usdc0 = await balanceOf(ADDR.USDC, A);
      const receiver0 = await receiverOf(TREASURY);
      const refund = await closeChannel(
        { client: rpc(), signer: fromViemAccount(account('A')), store, fetch: recording },
        { channelId },
      );
      assert.equal(refund.refunded, DEPOSIT - total, 'refunds all but the vouchers');
      const tx = await logLive(
        refund.txHash,
        `AUTH claims ${total} and refunds A ${refund.refunded}`,
      );
      assert.ok(tx.from && isAddressEqual(tx.from, AUTH), `the refund came from ${tx.from}`);
      const state = await chain(channelId);
      assert.equal(state.totalClaimed, total);
      assert.equal(state.available, 0n, 'nothing of A is left in the channel');
      assert.equal(await balanceOf(ADDR.USDC, A), usdc0 + DEPOSIT - total);

      await poll(
        () => receiverOf(TREASURY as Address),
        (r) => r.settled >= receiver0.settled + total && r.settled === r.claimed,
        {
          what: `the api's watchdog settle to ${TREASURY}`,
          timeoutMs: SETTLE_WAIT_MS,
          intervalMs: 5_000,
        },
      );
      const logs = await rpc().getLogs({
        address: ADDR.X402_BATCH_SETTLEMENT,
        event: SETTLED_EVENT,
        args: { receiver: TREASURY, token: ADDR.USDC },
        fromBlock: step1Block,
        toBlock: 'latest',
      });
      assert.ok(logs.length > 0, 'no Settled log for TREASURY since step 1');
      const settles: string[] = [];
      for (const log of logs) {
        assert.ok(
          isAddressEqual(log.args.sender as Address, AUTH),
          `settled by ${log.args.sender}`,
        );
        settles.push(
          (await logLive(log.transactionHash, "AUTH settles TREASURY's claim")).basescan,
        );
      }
      const settled = logs.reduce((sum, log) => sum + (log.args.amount ?? 0n), 0n);
      assert.ok(settled >= total, `settled ${settled} of the ${total} claimed`);
      record.steps.step4 = { refunded: refund.refunded, refund: tx.basescan, settles, settled };
      done.add('step 4');
    },
  );

  test('phase 2 finalizes: once the 900 s pass on chain, C broadcasts finalizeWithdraw; A gets 100,000 less the gas leg, C the gas leg', {
    ...live,
    timeout: (EXIT_DELAY_SECS + 600) * 1000,
  }, async () => {
    need('phase 2 initiate');
    assert.ok(exitChannels && exitChannelId && exitInitiatedAt > 0, 'needs the initiated exit');
    step = 'phase 2 finalize';
    const A = account('A').address;
    const C = account('C').address;
    const notBefore = BigInt(exitInitiatedAt + EXIT_DELAY_SECS);
    await poll(
      async () => (await rpc().getBlock({ blockTag: 'latest' })).timestamp,
      (t) => t >= notBefore,
      {
        what: `chain time ${notBefore}`,
        timeoutMs: (EXIT_DELAY_SECS + 300) * 1000,
        intervalMs: 10_000,
      },
    );
    const exit = await exitChannels.exitChannel({
      channelId: exitChannelId,
      relayer: C,
      gasLeg: GAS_LEG,
    });
    assert.equal(exit.phase, 'finalize');
    assert.equal(exit.amount, EXIT_DEPOSIT);
    assert.equal(exit.gasLeg, GAS_LEG);
    const a0 = await balanceOf(ADDR.USDC, A);
    const c0 = await balanceOf(ADDR.USDC, C);
    const tx = await relay(
      { to: exit.to, data: exit.data, authorization: exit.authorization },
      "C finalizes A's withdrawal",
    );
    const state = await chain(exitChannelId);
    assert.equal(state.available, 0n, 'the channel paid out');
    assert.equal(state.withdrawal.initiatedAt, 0, 'no withdrawal is pending');
    assert.equal(await balanceOf(ADDR.USDC, A), a0 + EXIT_DEPOSIT - GAS_LEG);
    assert.equal(await balanceOf(ADDR.USDC, C), c0 + GAS_LEG);
    record.steps.phase2Finalize = { finalize: tx.basescan, gasLeg: GAS_LEG };
    done.add('phase 2 finalize');
  });

  test(
    'txs.json: every tx of the run with its basescan URL, mined, its L1 fee paid; only payee B, relayer C and the api broadcast',
    live,
    () => {
      need('step 1', 'step 2', 'phase 2 open', 'step 3', 'phase 2 initiate', 'step 4');
      need('phase 2 finalize');
      step = 'after';
      // The deposit, phase 2's deposit, the swap, the initiate, the refund, a settle, the finalize.
      assert.ok(record.txs.length >= 7, `${record.txs.length} txs logged`);
      const kept = new Map(
        (readTxLog(run) as Partial<LiveTx>[]).map((t) => [t.hash?.toLowerCase(), t]),
      );
      for (const t of record.txs) {
        assert.equal(kept.get(t.hash?.toLowerCase())?.basescan, `${BASESCAN_TX}${t.hash}`, t.label);
        assert.equal(t.status, 'success', t.label);
        assert.ok(t.l1Fee !== null && BigInt(t.l1Fee) > 0n, `${t.label}: L1 fee ${t.l1Fee}`);
      }
      const senders = new Set(
        readRpcLog(run)
          .filter((l) => BROADCAST.test(l.method))
          .map((l) => l.actor),
      );
      assert.ok(!senders.has('surface'), 'the surface itself broadcast');
    },
  );
}
