// The Solana payee: an express app on serve() with a `solana` block, the local validator addressed
// as devnet's CAIP-2 id (serve's `solana.network` takes mainnet, devnet and testnet only), its fee
// payer's solana-keygen file handed over by path. It sells one route, `GET /v1/report`, for
// `exact` on Solana beside serve's Base `exact` (serve keeps requiring its Base config: here a
// receiver, an executor key made for the run and a loopback RPC nothing answers, so no Base payment
// can settle and none is asked for). Relay mode (`relayThirdParty` with a fee) is on only when the
// launcher asks for it, which turns on serve's 0-SOL send relay behind GET
// /agentpay/v1/solana/quote and POST /agentpay/v1/solana/pay; without it both paths are 404.
//
// The same file is the child (run by `node --import <net tripwire> solana-payee.ts`, its config as
// JSON in AGENTPAY_SOLANA_PAYEE_CONFIG and its EVM executor key apart in AGENTPAY_PAYEE_EXECUTOR_KEY)
// and the launcher the surface imports (`startSolanaPayee`), which waits for the well-known
// document to name the payee and fee payer it was given, then records it in origin.json. The
// launcher also serves `startSolanaHouse` (solana-house.ts): `launchSolanaActor` is the one way a
// Solana actor is started.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServeConfigInput, Served } from '@agentpay/serve';
import { type Address, getAddressEncoder } from '@solana/kit';
import type { Request, Response } from 'express';
import { privateKeyToAccount } from 'viem/accounts';
import { childEnv, currentSurface, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { freePort } from '../lib/net.ts';
import { recordOrigin } from '../lib/origin.ts';
import { PollAbortedError, poll } from '../lib/poll.ts';
import { type Hidden, type KillResult, killTree, spawnHidden } from '../lib/spawn.ts';

/** The paid route and its price: 0.25 USDC, the same base units on Base and on Solana. */
export const SOLANA_PAYEE_PATH = '/v1/report';
export const SOLANA_PAYEE_PRICE = 250_000n;
/** serve's well-known document, and the relay's two routes (404 unless relay mode is on). */
export const WELL_KNOWN_PATH = '/.well-known/agentpay.json';
export const RELAY_QUOTE_PATH = '/agentpay/v1/solana/quote';
export const RELAY_PAY_PATH = '/agentpay/v1/solana/pay';

/** Every Solana actor loads it with `--import`: each outbound host is logged, non-loopback refused. */
export const NET_TRIPWIRE: string = fileURLToPath(
  new URL('../lib/net-tripwire.ts', import.meta.url),
);
const PAYEE_APP = fileURLToPath(import.meta.url);
const CONFIG_ENV = 'AGENTPAY_SOLANA_PAYEE_CONFIG';
const EXECUTOR_ENV = 'AGENTPAY_PAYEE_EXECUTOR_KEY';
const TAG = '[solana-payee]';

/** How long an actor gets to answer its well-known document. */
export const READY_TIMEOUT_MS = 60_000;
/** What stop() gives an actor to drain. */
export const STOP_GRACE_MS = 15_000;

/**
 * A solana-keygen key file (a JSON array of the 32-byte seed then the 32-byte public key), mode
 * 0600, under `dir` (made 0700): what serve's `solana.feePayerKeyFile` and the house read. It is a
 * key on purpose, so it belongs outside the run dir the surface sweeps for key encodings.
 */
export function writeKeygenFile(
  dir: string,
  name: string,
  seed: Uint8Array,
  address: Address,
): string {
  if (seed.length !== 32) throw new Error(`a Solana seed is 32 bytes, got ${seed.length}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${name}.json`);
  const bytes = [...seed, ...getAddressEncoder().encode(address)];
  writeFileSync(path, JSON.stringify(bytes), { mode: 0o600 });
  chmodSync(path, 0o600);
  bytes.fill(0);
  return path;
}

export interface SolanaActor {
  name: string;
  /** `http://127.0.0.1:<port>` */
  url: string;
  port: number;
  pid: number;
  logPath: string;
  process: Hidden;
  /** killTree on its group: SIGTERM (it drains), then SIGKILL past `graceMs`. */
  stop(graceMs?: number): Promise<KillResult>;
}

export interface LaunchSolanaActorOptions<T> {
  /** Its label, log (`<name>.log`) and origin.json key. */
  name: string;
  run: string;
  script: string;
  /** Its own config, beside PORT and the e2e markers. */
  env: Record<string, string>;
  /** Never written to its log. */
  secrets?: readonly string[];
  /** The path the readiness poll reads, as JSON. */
  readyPath: string;
  /** Accepts the document once it says the actor is the one asked for; else a reason. */
  ready: (body: unknown) => T | string;
  /** Extra fields for origin.json. */
  origin?: (body: T) => Record<string, unknown>;
  timeoutMs?: number;
}

/** The caller's env without its own AGENTPAY_* settings: only the e2e markers carry over. */
function inheritedEnv(): NodeJS.ProcessEnv {
  const markers: readonly string[] = Object.values(E2E_ENV);
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTPAY_') || markers.includes(k)),
  );
}

/**
 * Starts `script` hidden under the net tripwire on a free 127.0.0.1 port, polls `readyPath` until
 * `ready` accepts it, and records it in origin.json. A launch that exits or never answers throws
 * with its log's last line.
 */
export async function launchSolanaActor<T>(
  opts: LaunchSolanaActorOptions<T>,
): Promise<SolanaActor & { doc: T }> {
  const { name, run } = opts;
  const log = `${name}.log`;
  const surface = currentSurface() ?? undefined;
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const env = childEnv(
    {
      run,
      ...(surface === undefined ? {} : { surface }),
      extra: { ...opts.env, PORT: String(port) },
    },
    inheritedEnv(),
  );
  const startedAt = new Date().toISOString();
  const proc = spawnHidden(process.execPath, ['--import', NET_TRIPWIRE, opts.script], {
    run,
    log,
    env,
    cwd: REPO_ROOT,
    label: name,
    surface: surface ?? null,
    redact: opts.secrets ?? [],
  });
  const stop = (graceMs = STOP_GRACE_MS): Promise<KillResult> => killTree(proc, { graceMs });
  let doc: T;
  try {
    const answered = await poll(
      async (): Promise<T | string> => {
        const res = await fetch(`${url}${opts.readyPath}`, { signal: AbortSignal.timeout(5_000) });
        if (!res.ok) return `HTTP ${res.status}`;
        return opts.ready(await res.json());
      },
      (value) => typeof value !== 'string',
      {
        what: `${name} on ${url}${opts.readyPath}`,
        timeoutMs: opts.timeoutMs ?? READY_TIMEOUT_MS,
        intervalMs: 250,
        abort: () => {
          const exit = proc.exitInfo();
          return exit ? `exited (code ${exit.code}, signal ${exit.signal})` : null;
        },
      },
    );
    doc = answered as T;
  } catch (error) {
    await stop(5_000);
    const why = error instanceof PollAbortedError ? 'exited' : 'never answered';
    throw new Error(
      `${name} ${why}: ${error instanceof Error ? error.message : error} (see ${log})`,
      {
        cause: error,
      },
    );
  }
  recordOrigin(run, name, {
    origin: url,
    port,
    pid: proc.pid,
    log,
    startedAt,
    surface: surface ?? null,
    bind: '127.0.0.1',
    ...(opts.origin?.(doc) ?? {}),
  });
  return { name, url, port, pid: proc.pid, logPath: proc.logPath, process: proc, stop, doc };
}

/** What the payee's well-known document says of Solana (serve's `solana` object). */
export interface PayeeSolanaDoc {
  network: string;
  asset: string;
  payTo: string;
  feePayer: string;
  relay?: {
    quoteEndpoint: string;
    payEndpoint: string;
    feeTo: string;
    fee: { bps: number; minAmount: string };
    rentUsdc?: string;
    maxComputeUnits: number;
    maxPriorityFeeMicroLamports: number;
  };
}

export interface SolanaPayeeOptions {
  /** Its label and log: `solana-payee`, or `solana-relay` for the relay-mode instance. */
  name: string;
  /** The validator's JSON-RPC (`http://127.0.0.1:<port>`). */
  rpcUrl: string;
  /** The CAIP-2 id it offers `exact` on: devnet's, for the local validator. */
  network: string;
  /** The payee (base58): the owner of the token account payments land in. */
  payTo: Address;
  /** The fee payer's solana-keygen file (`writeKeygenFile`). */
  feePayerKeyFile: string;
  /** The fee payer's address, which the well-known document must name. */
  feePayer: Address;
  /** The token paid; serve's default is the network's USDC. */
  mint?: Address;
  ataCreationSponsored?: boolean;
  /** Relay mode: the 0-SOL send relay, its fee schedule and caps. Off when absent. */
  relay?: {
    bps: number;
    /** USDC units, above 0 (serve refuses 0 with a `solana` block). */
    minAmount: bigint;
    /** The wallet a relayed send's fee leg pays; payTo when absent. */
    feeTo?: Address;
    /** USDC units a send that creates the recipient's token account pays; absent, refused. */
    rentUsdc?: bigint;
  };
  /** Its ledger and channel state. Default `<run>/data/<surface>-<name>`. */
  dataDir?: string;
}

export interface SolanaPayee extends SolanaActor {
  doc: PayeeSolanaDoc;
  payTo: Address;
  feePayer: Address;
  /** The paid route's URL. */
  routeUrl: string;
  /** The texts its EVM executor key can appear in: a leak sweep looks for them. */
  secrets: string[];
}

/** serve's whole input for `opts`, Base's half made for the run (`baseRpcUrl` answers nothing). */
export function payeeConfig(
  opts: SolanaPayeeOptions,
  base: { rpcUrl: string; executorKey: `0x${string}`; dataDir: string; feeTo: string },
): ServeConfigInput {
  const executor = privateKeyToAccount(base.executorKey).address;
  return {
    network: 'base',
    rpcUrl: base.rpcUrl,
    receiver: executor,
    executorKey: base.executorKey,
    routes: {
      [`GET ${SOLANA_PAYEE_PATH}`]: {
        price: SOLANA_PAYEE_PRICE,
        description: 'A report, paid in USDC on Solana (or Base)',
        schemes: ['exact'],
      },
    },
    dataDir: base.dataDir,
    ...(opts.relay === undefined
      ? {}
      : {
          relayThirdParty: true,
          // Base's fee wallet: never the executor (serve refuses it). Only Base relays pay it.
          fee: { bps: opts.relay.bps, minAmount: opts.relay.minAmount, to: base.feeTo },
        }),
    solana: {
      network: opts.network,
      rpcUrl: opts.rpcUrl,
      payTo: opts.payTo,
      feePayerKeyFile: opts.feePayerKeyFile,
      ...(opts.mint === undefined ? {} : { mint: opts.mint }),
      ataCreationSponsored: opts.ataCreationSponsored ?? false,
      ...(opts.relay?.feeTo === undefined ? {} : { relayFeeTo: opts.relay.feeTo }),
      ...(opts.relay?.rentUsdc === undefined ? {} : { relayRentUsdc: opts.relay.rentUsdc }),
    },
  };
}

/** JSON with bigints as decimal strings: serve's input takes USDC units as strings too. */
function configText(config: ServeConfigInput): string {
  return JSON.stringify(config, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/** The well-known document's `solana` object when it names `opts`' payee and fee payer. */
export function payeeReady(opts: SolanaPayeeOptions, body: unknown): PayeeSolanaDoc | string {
  const solana = (body as { solana?: PayeeSolanaDoc } | null)?.solana;
  if (solana === undefined) return 'the well-known document has no solana object';
  if (solana.payTo !== opts.payTo) return `payTo ${solana.payTo}, not ${opts.payTo}`;
  if (solana.feePayer !== opts.feePayer) return `feePayer ${solana.feePayer}, not ${opts.feePayer}`;
  if (solana.network !== opts.network) return `network ${solana.network}, not ${opts.network}`;
  if ((solana.relay !== undefined) !== (opts.relay !== undefined)) {
    return opts.relay === undefined ? 'relay mode is on' : 'relay mode is off';
  }
  return solana;
}

/** A Solana payee on the validator, hidden under the net tripwire. Needs `pnpm -r build`. */
export async function startSolanaPayee(
  run: string,
  opts: SolanaPayeeOptions,
): Promise<SolanaPayee> {
  const executorKey = `0x${randomBytes(32).toString('hex')}` as const;
  const dataDir = opts.dataDir ?? join(run, 'data', `${currentSurface() ?? 'local'}-${opts.name}`);
  mkdirSync(dataDir, { recursive: true });
  // A Base RPC nothing answers: serve needs one, and this payee settles on Solana only.
  const baseRpcUrl = `http://127.0.0.1:${await freePort()}`;
  // The executor key rides apart from the config, so the config can be logged or quoted whole.
  const { executorKey: _key, ...config } = payeeConfig(opts, {
    rpcUrl: baseRpcUrl,
    executorKey,
    dataDir,
    feeTo: privateKeyToAccount(`0x${randomBytes(32).toString('hex')}`).address,
  });
  const actor = await launchSolanaActor({
    name: opts.name,
    run,
    script: PAYEE_APP,
    env: { [CONFIG_ENV]: configText({ ...config, executorKey: '' }), [EXECUTOR_ENV]: executorKey },
    secrets: [executorKey],
    readyPath: WELL_KNOWN_PATH,
    ready: (body) => payeeReady(opts, body),
    origin: (doc) => ({
      network: doc.network,
      payTo: doc.payTo,
      feePayer: doc.feePayer,
      relay: doc.relay !== undefined,
    }),
  });
  return {
    ...actor,
    payTo: opts.payTo,
    feePayer: opts.feePayer,
    routeUrl: `${actor.url}${SOLANA_PAYEE_PATH}`,
    secrets: [executorKey.slice(2), executorKey.slice(2).toUpperCase()],
  };
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The child

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const { serve } = await import('@agentpay/serve');
  const express = (await import('express')).default;
  let served: Served;
  try {
    const config = JSON.parse(required(CONFIG_ENV)) as ServeConfigInput;
    served = serve(
      { ...config, executorKey: required(EXECUTOR_ENV) },
      // No Base channel can open here (the route takes `exact` only, its Base RPC answers
      // nothing): the channel manager's settle ticks would only log that RPC's silence.
      { onChannelEvent: () => {} },
    );
    await served.ready;
  } catch (error) {
    console.error(`${TAG} refusing to boot: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(served.router);
  // Reached only once serve's flow verified and settled the payment.
  app.get(SOLANA_PAYEE_PATH, (_req: Request, res: Response) => {
    res.json({ report: 'paid', at: new Date().toISOString() });
  });
  const port = Number(required('PORT'));
  const server = app.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log(`${TAG} listening on http://127.0.0.1:${port}`);

  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${TAG} ${signal}: draining`);
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const timer = setTimeout(() => server.closeAllConnections(), 10_000);
    drained
      .then(() => {
        clearTimeout(timer);
        return served.close();
      })
      .then(
        () => process.exit(0),
        (error: unknown) => {
          console.error(`${TAG} close failed:`, error);
          process.exit(1);
        },
      );
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

/** True when this file is the process's entry, not a module the surface imported. */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(PAYEE_APP);
  } catch {
    return false;
  }
}

if (isEntry()) await main();
