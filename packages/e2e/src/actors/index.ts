// The e2e's three actors, each a hidden child under the net tripwire (lib/net-tripwire.ts):
// - the api: EZO's merchant app, `apps/api/dist/main.js` (receiver TREASURY, executor AUTH);
// - payee B: a third party's own serve() (payee-b.ts), receiver = executor = B;
// - relayer C: a neutral exit relayer on C's key (relayer-c.ts), not serve().
// Each listens on a free 127.0.0.1 port, logs to `<run>/<name>.log` and is ready once
// GET /agentpay/v1/health answers the six HealthDoc keys with the receiver and executor it was
// given; it is then recorded in origin.json. A launch that fails throws its log's last line.
// Faults reach serve as AGENTPAY_FAULTS. stop() is killTree: SIGTERM drains, then SIGKILL.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Authorization7702, fromWire, type HealthDoc, HealthDocSchema } from '@agentpay/core';
import { HEALTH_PATH } from '@agentpay/serve';
import {
  type Address,
  type Hash,
  type Hex,
  isAddressEqual,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { KEYS_FILE, type RoleName, type Roles, readKeys } from '../fixtures/keys.ts';
import { loadL1FeeFixture } from '../fixtures/l1fee.ts';
import { logTx, logTxError, type RevertInfo } from '../fixtures/txlog.ts';
import { childEnv, currentSurface, E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { forkClient } from '../lib/fork.ts';
import { freePort } from '../lib/net.ts';
import { readOrigin, recordOrigin } from '../lib/origin.ts';
import { PollAbortedError, poll } from '../lib/poll.ts';
import { type Hidden, type KillResult, killTree, spawnHidden } from '../lib/spawn.ts';

export { INVOICE_PATH, INVOICE_PRICE, invoicePath } from './invoice.ts';

export type ActorName = 'api' | 'payee-b' | 'relayer-c';

/** serve's fault hooks (packages/serve/src/relayer/faults.ts); serve refuses any other name at boot. */
export type ActorFault = 'hold-until-expiry' | 'drop-response-after-broadcast' | 'refuse-refund';

/** The api's entry: `pnpm -r build` makes it. */
export const API_MAIN: string = join(REPO_ROOT, 'apps', 'api', 'dist', 'main.js');
/** Every actor loads it with `--import`: it logs each outbound host and refuses non-loopback ones. */
export const NET_TRIPWIRE: string = fileURLToPath(
  new URL('../lib/net-tripwire.ts', import.meta.url),
);
const PAYEE_B_APP = fileURLToPath(new URL('./payee-b.ts', import.meta.url));
const RELAYER_C_APP = fileURLToPath(new URL('./relayer-c.ts', import.meta.url));

/** The readiness contract: health within 60 s, else the log's last line is the reason. */
export const READY_TIMEOUT_MS = 60_000;
/** What stop() gives an actor to drain: the api lets in-flight requests run for 10 s. */
export const STOP_GRACE_MS = 15_000;

export interface ActorOptions {
  /** The fork's JSON-RPC. Default: the `fork` entry startFork wrote to origin.json. */
  rpcUrl?: string;
  /** Its ledger and channel state. Default `<run>/data/<surface>-<name>`. */
  dataDir?: string;
  /** serve's fault hooks, handed over as AGENTPAY_FAULTS (serve reads them with AGENTPAY_E2E=1). */
  faults?: readonly ActorFault[];
  /** The surface it belongs to. Default AGENTPAY_E2E_SURFACE. */
  surface?: string;
  /** Env set last, over everything the launcher sets. */
  env?: Record<string, string>;
  readyTimeoutMs?: number;
}

export interface ApiOptions extends ActorOptions {
  /** AGENTPAY_CLAIM_INTERVAL_SECS: the api's default is CHANNEL_DEFAULTS' 900. */
  claimIntervalSecs?: number;
  /** AGENTPAY_SETTLE_INTERVAL_SECS: the api's default is CHANNEL_DEFAULTS' 3600. */
  settleIntervalSecs?: number;
}

export interface PayeeBOptions extends ActorOptions {
  /** USDC units an invoice costs. Default INVOICE_PRICE (X). */
  price?: bigint;
}

/** Relayer C has no fault hooks and no ledger: it is not serve(). */
export type RelayerCOptions = Omit<ActorOptions, 'faults' | 'dataDir'>;

export interface Actor {
  name: ActorName;
  /** `http://127.0.0.1:<port>` */
  url: string;
  port: number;
  pid: number;
  /** Its log, under the run dir. */
  logPath: string;
  /** What GET /agentpay/v1/health answered at readiness. */
  health: HealthDoc;
  process: Hidden;
  /** killTree on its group: SIGTERM (it drains), then SIGKILL for whatever is left after `graceMs`. */
  stop(graceMs?: number): Promise<KillResult>;
}

/** What relayer C is asked to send: a SignedExit fits as is. */
export interface RelayRequest {
  /** The payer: the batch executes on its Calibur delegation. */
  to: Address;
  /** Calibur `execute(SignedBatchedCall, bytes)` calldata. */
  data: Hex;
  /** The payer's 7702 authorization while it has no code: the tx goes out as type 4. */
  authorization?: Authorization7702;
  /** A gas limit skips the simulation, so a reverting tx still lands on chain. */
  gas?: bigint;
}

export type RelayOutcome =
  | { sent: true; hash: Hash; receipt: TransactionReceipt }
  /** The simulation reverted: nothing was broadcast. */
  | { sent: false; detail: string; revert: RevertInfo | null };

export interface RelayerC extends Actor {
  address: Address;
  /**
   * Has C broadcast `request` and logs the tx to txs.json under `label` (a simulation revert as
   * `unsent`, its revert decoded). Throws when C refuses the request or fails to send it.
   */
  relay(request: RelayRequest, label: string): Promise<RelayOutcome>;
}

/** The L1 fee serve prices agentpay-swap with on the fork: the recorded Calibur execute's bound. */
export function forkL1FeeWei(): bigint {
  const tx = loadL1FeeFixture().txs.find((t) => t.kind.startsWith('Calibur execute'));
  if (!tx) throw new Error('l1fee-53746400.json records no Calibur execute tx');
  return tx.l1FeeUpperBoundWei;
}

/** A role's private key: Roles holds accounts, `<run>/keys.json` the keys freshRoles made them from. */
export function roleKey(run: string, roles: Roles, role: RoleName): Hex {
  const address = roles[role].address;
  for (const set of readKeys(run)?.sets ?? []) {
    const entry = set.roles[role];
    if (entry && isAddressEqual(entry.address, address)) return entry.privateKey;
  }
  throw new Error(
    `no key for ${role} ${address} in ${join(run, KEYS_FILE)}: use freshRoles({ run })`,
  );
}

function forkRpcUrl(run: string, opts: ActorOptions): string {
  const url = opts.rpcUrl ?? readOrigin(run)?.processes.fork?.origin;
  if (!url) throw new Error(`no fork in ${join(run, 'origin.json')}: startFork({ run }) first`);
  return url;
}

/** The last line the actor printed (the spawn and exit markers left out). */
export function lastLogLine(logPath: string): string {
  if (!existsSync(logPath)) return '(no log)';
  const lines = readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !/^\[(?:spawn|exit) /.test(l));
  return lines.at(-1) ?? '(the log is empty)';
}

/** The caller's env without its own AGENTPAY_* settings: only the e2e markers carry over. */
function inheritedEnv(): NodeJS.ProcessEnv {
  const markers: readonly string[] = Object.values(E2E_ENV);
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTPAY_') || markers.includes(k)),
  );
}

interface LaunchSpec {
  name: ActorName;
  run: string;
  script: string;
  /** The actor's own config. */
  env: Record<string, string>;
  opts: ActorOptions;
  /** Keys in its env: never written to its log. */
  secrets: string[];
  expect: { receiver: Address; executor: Address };
}

async function launch(spec: LaunchSpec): Promise<Actor> {
  const { name, run, opts } = spec;
  const log = `${name}.log`;
  const surface = opts.surface ?? currentSurface() ?? undefined;
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const env = childEnv(
    {
      run,
      ...(surface === undefined ? {} : { surface }),
      extra: {
        ...spec.env,
        PORT: String(port),
        AGENTPAY_FAULTS: (opts.faults ?? []).join(','),
        ...opts.env,
      },
    },
    inheritedEnv(),
  );
  const startedAt = new Date().toISOString();
  const proc = spawnHidden(process.execPath, ['--import', NET_TRIPWIRE, spec.script], {
    run,
    log,
    env,
    cwd: REPO_ROOT,
    label: name,
    surface: surface ?? null,
    redact: spec.secrets,
  });
  const stop = (graceMs = STOP_GRACE_MS): Promise<KillResult> => killTree(proc, { graceMs });

  let health: HealthDoc;
  try {
    const wire = await poll(
      async () => {
        const res = await fetch(`${url}${HEALTH_PATH}`, { signal: AbortSignal.timeout(5_000) });
        return res.ok ? ((await res.json()) as unknown) : `HTTP ${res.status}`;
      },
      (body) => HealthDocSchema.safeParse(body).success,
      {
        what: `${name} health on ${url}`,
        timeoutMs: opts.readyTimeoutMs ?? READY_TIMEOUT_MS,
        intervalMs: 250,
        abort: () => {
          const exit = proc.exitInfo();
          return exit ? `exited (code ${exit.code}, signal ${exit.signal})` : null;
        },
      },
    );
    health = fromWire(HealthDocSchema, wire);
  } catch (error) {
    await stop(5_000);
    const why = error instanceof PollAbortedError ? 'exited' : 'never answered health';
    throw new Error(`${name} ${why}: ${lastLogLine(proc.logPath)} (see ${log})`, { cause: error });
  }
  const wrong = (['receiver', 'executor'] as const).filter(
    (key) => !isAddressEqual(health[key], spec.expect[key]),
  );
  if (wrong.length) {
    await stop(5_000);
    const said = wrong.map((k) => `${k} ${health[k]} (want ${spec.expect[k]})`).join(', ');
    throw new Error(`${name} health names the wrong ${said}`);
  }
  recordOrigin(run, name, {
    origin: url,
    port,
    pid: proc.pid,
    log,
    startedAt,
    surface: surface ?? null,
    bind: '127.0.0.1',
    receiver: health.receiver,
    executor: health.executor,
  });
  return { name, url, port, pid: proc.pid, logPath: proc.logPath, health, process: proc, stop };
}

function dataDirOf(run: string, name: ActorName, opts: ActorOptions): string {
  const dir =
    opts.dataDir ?? join(run, 'data', `${opts.surface ?? currentSurface() ?? 'local'}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * EZO's merchant api on the fork: receiver TREASURY, AUTH its executor and receiverAuthorizer,
 * `GET /v1/echo` at 1,000 units. Build first (`pnpm -r build`).
 */
export async function startApi(run: string, roles: Roles, opts: ApiOptions = {}): Promise<Actor> {
  if (!existsSync(API_MAIN)) throw new Error(`${API_MAIN} is missing: run \`pnpm -r build\` first`);
  const authKey = roleKey(run, roles, 'AUTH');
  const env: Record<string, string> = {
    AGENTPAY_NETWORK: 'base-fork',
    AGENTPAY_BASE_RPC_URL: forkRpcUrl(run, opts),
    AGENTPAY_TREASURY: roles.TREASURY.address,
    AGENTPAY_AUTH_KEY: authKey,
    AGENTPAY_DATA_DIR: dataDirOf(run, 'api', opts),
    AGENTPAY_L1_FEE_WEI: forkL1FeeWei().toString(),
    AGENTPAY_BIND: '127.0.0.1',
  };
  if (opts.claimIntervalSecs !== undefined) {
    env.AGENTPAY_CLAIM_INTERVAL_SECS = String(opts.claimIntervalSecs);
  }
  if (opts.settleIntervalSecs !== undefined) {
    env.AGENTPAY_SETTLE_INTERVAL_SECS = String(opts.settleIntervalSecs);
  }
  return launch({
    name: 'api',
    run,
    script: API_MAIN,
    env,
    opts,
    secrets: [authKey],
    expect: { receiver: roles.TREASURY.address, executor: roles.AUTH.address },
  });
}

/** Payee B on the fork: its own serve(), receiver = executor = B, `POST /v1/invoice/:id` at X. */
export async function startPayeeB(
  run: string,
  roles: Roles,
  opts: PayeeBOptions = {},
): Promise<Actor> {
  const key = roleKey(run, roles, 'B');
  const env: Record<string, string> = {
    AGENTPAY_PAYEE_KEY: key,
    AGENTPAY_BASE_RPC_URL: forkRpcUrl(run, opts),
    AGENTPAY_DATA_DIR: dataDirOf(run, 'payee-b', opts),
    AGENTPAY_L1_FEE_WEI: forkL1FeeWei().toString(),
  };
  if (opts.price !== undefined) env.AGENTPAY_INVOICE_PRICE = opts.price.toString();
  return launch({
    name: 'payee-b',
    run,
    script: PAYEE_B_APP,
    env,
    opts,
    secrets: [key],
    expect: { receiver: roles.B.address, executor: roles.B.address },
  });
}

/** Relayer C on the fork: broadcasts payer-signed exit batches with executor = C, on C's key. */
export async function startRelayerC(
  run: string,
  roles: Roles,
  opts: RelayerCOptions = {},
): Promise<RelayerC> {
  const key = roleKey(run, roles, 'C');
  const rpcUrl = forkRpcUrl(run, opts);
  const actor = await launch({
    name: 'relayer-c',
    run,
    script: RELAYER_C_APP,
    env: { AGENTPAY_RELAYER_KEY: key, AGENTPAY_BASE_RPC_URL: rpcUrl },
    opts,
    secrets: [key],
    expect: { receiver: roles.C.address, executor: roles.C.address },
  });
  const C = roles.C.address;
  const client: PublicClient = forkClient(rpcUrl);
  const relay = async (request: RelayRequest, label: string): Promise<RelayOutcome> => {
    const res = await fetch(`${actor.url}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: request.to,
        data: request.data,
        ...(request.authorization === undefined ? {} : { authorization: request.authorization }),
        ...(request.gas === undefined ? {} : { gas: request.gas.toString() }),
      }),
    });
    const body = (await res.json()) as {
      hash?: Hash;
      code?: string;
      detail?: string;
      data?: Hex | null;
    };
    if (res.status === 200 && body.hash) {
      const receipt = await logTx({ run, client, hash: body.hash, label });
      return { sent: true, hash: body.hash, receipt };
    }
    if (res.status === 422 && body.code === 'SIMULATION_REVERTED') {
      const detail = body.detail ?? 'the simulation reverted';
      const record = logTxError({
        run,
        label,
        error: Object.assign(new Error(detail), body.data ? { data: body.data } : {}),
        from: C,
        to: request.to,
      });
      return { sent: false, detail, revert: record.revert };
    }
    throw new Error(`relayer C answered ${res.status} ${body.code ?? ''}: ${body.detail ?? ''}`);
  };
  return { ...actor, address: C, relay };
}
