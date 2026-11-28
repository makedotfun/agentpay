// The Solana counterpart of fork.ts: `solana-test-validator` 3.1.10 on free loopback ports with a
// genesis made for the run, started through spawnHidden so the survivor sweep and the exit-time
// SIGKILL see it. Ready only once `getHealth` is ok AND `getSlot()` is past 0: at slot 0 the
// validator already answers health and balances, yet refuses every send ("Attempt to debit an
// account but found no record of a prior credit"). `--ticks-per-slot 8` brings a new ledger's
// first slot from about 16 s to about 7 s and confirms a transfer in about 0.1 s.
//
// `--bind-address 127.0.0.1` confines gossip and the dynamic ports, but RPC, its websocket and the
// faucet still listen on every interface (Agave 3.1.10), and the net tripwire cannot see a native
// child: a surface dials 127.0.0.1 only and checks the validator's own sockets with
// `validatorSockets` (lsof) where lsof exists.
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { createSolanaRpc, type Rpc, type SolanaRpcApi } from '@solana/kit';
import {
  buildGenesis,
  defaultGenesisSpec,
  GENESIS_DIR,
  type GenesisSpec,
  type SolanaGenesis,
  writeGenesis,
} from '../fixtures/solana-genesis.ts';
import { freshSolanaRoles, type SolanaRoles } from '../fixtures/solana-keys.ts';
import { currentSurface } from './env.ts';
import { recordOrigin } from './origin.ts';
import { poll } from './poll.ts';
import { type Hidden, spawnHidden } from './spawn.ts';
import { VALIDATOR_BIN, validatorMissingReason } from './validator-bin.ts';

export { SOLANA_VERSION, validatorMissingReason, validatorVersion } from './validator-bin.ts';

export const VALIDATOR_LOG = 'solana.log';
/** The ledger, under the run dir; `--reset` rewrites it from genesis on every boot. */
export const LEDGER_DIR = 'solana-ledger';
export const TICKS_PER_SLOT = 8;
/** Ports in the dynamic range: Agave 3.1.10 took 22 of them on a test validator. */
export const DYNAMIC_PORT_WIDTH = 64;
/** A port block is drawn from [PORT_FLOOR, PORT_CEIL): below the macOS and Linux ephemeral ranges. */
export const PORT_FLOOR = 20_000;
export const PORT_CEIL = 32_000;

export interface ValidatorPorts {
  rpc: number;
  /** Always rpc + 1: the validator puts its websocket there and takes no flag for it. */
  ws: number;
  faucet: number;
  gossip: number;
  /** Inclusive. */
  dynamic: readonly [number, number];
}

/** One block: rpc, ws, faucet, gossip, then the dynamic range. */
export function portBlock(base: number): ValidatorPorts {
  return {
    rpc: base,
    ws: base + 1,
    faucet: base + 2,
    gossip: base + 3,
    dynamic: [base + 4, base + 3 + DYNAMIC_PORT_WIDTH],
  };
}

/** Every port of a block, in order. */
export function blockPorts(ports: ValidatorPorts): number[] {
  const out = [ports.rpc, ports.ws, ports.faucet, ports.gossip];
  for (let p = ports.dynamic[0]; p <= ports.dynamic[1]; p++) out.push(p);
  return out;
}

function tcpBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * True when something accepts on 127.0.0.1:port. A listener on `*` does, and binding 127.0.0.1
 * still succeeds beside it on macOS; probing by connect never listens off loopback itself, so the
 * application firewall has nothing to ask about.
 */
function tcpAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ port, host: '127.0.0.1' });
    const done = (answered: boolean): void => {
      sock.destroy();
      resolve(answered);
    };
    sock.setTimeout(500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function udpFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    sock.once('error', () => {
      sock.close();
      resolve(false);
    });
    sock.bind(port, host, () => sock.close(() => resolve(true)));
  });
}

/**
 * True when nothing holds `port`: no TCP listener on loopback or on `*` (RPC, websocket and faucet
 * bind `*`), and UDP bindable on loopback (gossip and the dynamic range).
 */
export async function portFree(port: number): Promise<boolean> {
  return (
    (await tcpBindable(port)) && !(await tcpAnswers(port)) && (await udpFree(port, '127.0.0.1'))
  );
}

export interface ValidatorPortsOptions {
  /** A number in [0, 1); default Math.random. */
  random?: () => number;
  isFree?: (port: number) => Promise<boolean>;
  attempts?: number;
}

/** A block of free ports at a random base: never the validator's defaults (8899, 9900, 8000). */
export async function validatorPorts(opts: ValidatorPortsOptions = {}): Promise<ValidatorPorts> {
  const random = opts.random ?? Math.random;
  const isFree = opts.isFree ?? portFree;
  const attempts = opts.attempts ?? 20;
  const span = PORT_CEIL - PORT_FLOOR - (DYNAMIC_PORT_WIDTH + 4);
  for (let i = 0; i < attempts; i++) {
    const ports = portBlock(PORT_FLOOR + Math.floor(random() * span));
    let free = true;
    for (const p of blockPorts(ports)) {
      if (!(await isFree(p))) {
        free = false;
        break;
      }
    }
    if (free) return ports;
  }
  throw new Error(
    `no block of ${DYNAMIC_PORT_WIDTH + 4} free ports in ${PORT_FLOOR}-${PORT_CEIL} after ${attempts} tries`,
  );
}

export interface ValidatorArgsOptions {
  ledger: string;
  ports: ValidatorPorts;
  /** `--account <address> <file>` triples from `writeGenesis`. */
  accounts: readonly string[];
  ticksPerSlot?: number;
}

/** The command line after `nice`: `-n 15 solana-test-validator --ledger … --account …`. */
export function validatorArgs(opts: ValidatorArgsOptions): string[] {
  const { ports } = opts;
  return [
    '-n',
    '15',
    VALIDATOR_BIN,
    '--ledger',
    opts.ledger,
    '--reset',
    '--quiet',
    '--bind-address',
    '127.0.0.1',
    '--rpc-port',
    String(ports.rpc),
    '--faucet-port',
    String(ports.faucet),
    '--gossip-port',
    String(ports.gossip),
    '--dynamic-port-range',
    `${ports.dynamic[0]}-${ports.dynamic[1]}`,
    '--ticks-per-slot',
    String(opts.ticksPerSlot ?? TICKS_PER_SLOT),
    ...opts.accounts,
  ];
}

export interface Validator {
  /** `http://127.0.0.1:<rpc>`: the only RPC a validator surface talks to. */
  rpcUrl: string;
  /** `ws://127.0.0.1:<rpc + 1>`. */
  wsUrl: string;
  ports: ValidatorPorts;
  pid: number;
  /** `solana-core` from getVersion. */
  version: string;
  /** Absolute ledger path. */
  ledger: string;
  /** Milliseconds from spawn to ready (health ok and slot past 0). */
  readyMs: number;
  rpc: Rpc<SolanaRpcApi>;
  roles: SolanaRoles;
  genesis: SolanaGenesis;
  process: Hidden;
  /** SIGINT to the group and wait; SIGKILL only past the grace. */
  stop(): Promise<void>;
}

export interface StartValidatorOptions {
  run: string;
  env?: NodeJS.ProcessEnv;
  /** How long a boot gets to reach slot 1. Default 90 s (a new ledger under load took 17 s). */
  timeoutMs?: number;
  ticksPerSlot?: number;
  /** Default `freshSolanaRoles({ run })`, appended to `<run>/solana-keys.json`. */
  roles?: SolanaRoles;
  /** Default `defaultGenesisSpec(roles)`. */
  genesis?: (roles: SolanaRoles) => GenesisSpec;
}

/** A launch that died on a port someone took between the probe and the bind: worth a new block. */
const PORT_RACE = /address already in use|os error 48|os error 98|EADDRINUSE/i;
const BOOT_ATTEMPTS = 3;

/**
 * Write the genesis, start the validator on a free port block, and wait until it can take a
 * transaction. Logs to `<run>/solana.log` and records itself in `<run>/origin.json` under
 * `solana`. A launch that dies says so at once, quoting the log; a port lost to a race is retried
 * on a new block, twice.
 */
export async function startValidator(opts: StartValidatorOptions): Promise<Validator> {
  const env = opts.env ?? process.env;
  const roles = opts.roles ?? (await freshSolanaRoles({ run: opts.run }));
  const genesis = await buildGenesis((opts.genesis ?? defaultGenesisSpec)(roles));
  const accounts = writeGenesis(join(opts.run, GENESIS_DIR), genesis);
  const ledger = join(opts.run, LEDGER_DIR);
  for (let attempt = 1; ; attempt++) {
    const ports = await validatorPorts();
    try {
      return await boot({ opts, env, roles, genesis, accounts, ledger, ports });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= BOOT_ATTEMPTS || !PORT_RACE.test(message)) throw err;
    }
  }
}

interface BootInput {
  opts: StartValidatorOptions;
  env: NodeJS.ProcessEnv;
  roles: SolanaRoles;
  genesis: SolanaGenesis;
  accounts: string[];
  ledger: string;
  ports: ValidatorPorts;
}

async function boot(input: BootInput): Promise<Validator> {
  const { opts, env, ports, ledger } = input;
  const ticksPerSlot = opts.ticksPerSlot ?? TICKS_PER_SLOT;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const proc = spawnHidden(
    'nice',
    validatorArgs({ ledger, ports, accounts: input.accounts, ticksPerSlot }),
    {
      run: opts.run,
      log: VALIDATOR_LOG,
      cwd: opts.run,
      label: 'solana-test-validator',
      env,
      stopSignal: 'SIGINT',
    },
  );
  const rpcUrl = `http://127.0.0.1:${ports.rpc}`;
  const wsUrl = `ws://127.0.0.1:${ports.ws}`;
  const rpc = createSolanaRpc(rpcUrl);
  const stop = async (): Promise<void> => {
    await proc.stop(15_000);
  };
  let version: string;
  try {
    await poll(
      async () => {
        const health = await rpc.getHealth().send();
        const slot = await rpc.getSlot().send();
        return { health, slot: slot.toString() };
      },
      (v) => v.health === 'ok' && BigInt(v.slot) > 0n,
      {
        what: `solana-test-validator on 127.0.0.1:${ports.rpc} to pass slot 0`,
        timeoutMs: opts.timeoutMs ?? 90_000,
        intervalMs: 200,
        abort: () => {
          const exit = proc.exitInfo();
          if (!exit) return null;
          return `solana-test-validator exited (code ${exit.code}, signal ${exit.signal}): ${logTail(proc.logPath, 3)}`;
        },
      },
    );
    version = (await rpc.getVersion().send())['solana-core'];
  } catch (err) {
    await stop();
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message} (see ${VALIDATOR_LOG})`);
  }
  const readyMs = Date.now() - t0;
  recordOrigin(
    opts.run,
    'solana',
    {
      origin: rpcUrl,
      port: ports.rpc,
      pid: proc.pid,
      log: VALIDATOR_LOG,
      startedAt,
      surface: currentSurface(env),
      ws: wsUrl,
      faucetPort: ports.faucet,
      gossipPort: ports.gossip,
      dynamicPortRange: `${ports.dynamic[0]}-${ports.dynamic[1]}`,
      ledger: LEDGER_DIR,
      ticksPerSlot,
      version,
      mint: input.genesis.mint,
      readyMs,
    },
    env,
  );
  return {
    rpcUrl,
    wsUrl,
    ports,
    pid: proc.pid,
    version,
    ledger,
    readyMs,
    rpc,
    roles: input.roles,
    genesis: input.genesis,
    process: proc,
    stop,
  };
}

/**
 * The validator, or null after printing `SKIP: <reason>` when this machine has no
 * solana-test-validator 3.1.10. For the top of a validator surface:
 * `const v = await validatorOrSkip({ run }); if (v) { test(...) }`.
 */
export async function validatorOrSkip(opts: StartValidatorOptions): Promise<Validator | null> {
  const reason = validatorMissingReason(opts.env ?? process.env);
  if (reason) {
    console.log(`SKIP: ${reason}`);
    return null;
  }
  return startValidator(opts);
}

export interface SocketReport {
  /** False when lsof is not installed or failed: nothing below was checked. */
  available: boolean;
  /** Every socket name lsof printed, `*:43490`, `127.0.0.1:43493`, `a:1->b:2`. */
  sockets: string[];
  /** Sockets bound to, or connected to, a host that is neither loopback nor the wildcard. */
  offLoopback: string[];
}

const LOOPBACK_HOST = /^(?:127\.\d+\.\d+\.\d+|\[::1\]|::1|localhost)$/;

function hostOf(endpoint: string): string {
  const i = endpoint.lastIndexOf(':');
  return i < 0 ? endpoint : endpoint.slice(0, i);
}

/**
 * Classify lsof's `-F n` names: a wildcard bind (`*:port`) is the validator's known RPC,
 * websocket, faucet and metrics listener; any other local host, and every peer, must be loopback.
 */
export function classifySockets(names: readonly string[]): string[] {
  const off: string[] = [];
  for (const name of names) {
    const [local = '', peer] = name.split('->');
    const localHost = hostOf(local);
    const localOk = localHost === '*' || LOOPBACK_HOST.test(localHost);
    const peerOk = peer === undefined || LOOPBACK_HOST.test(hostOf(peer));
    if (!localOk || !peerOk) off.push(name);
  }
  return off;
}

/** The names lsof's field output (`-F n`) lists, one per `n` line. */
export function lsofNames(output: string): string[] {
  return output
    .split('\n')
    .filter((l) => l.startsWith('n'))
    .map((l) => l.slice(1));
}

/** The validator's open internet sockets, through `lsof -nP -a -p <pid> -i -F n`. */
export function validatorSockets(pid: number): SocketReport {
  const r = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-i', '-F', 'n'], {
    encoding: 'utf8',
  });
  // lsof exits 1 with no output when the process has no matching socket
  if (r.error || (r.status !== 0 && r.stdout.trim() !== '') || r.status === null) {
    return { available: false, sockets: [], offLoopback: [] };
  }
  const sockets = lsofNames(r.stdout);
  return { available: true, sockets, offLoopback: classifySockets(sockets) };
}

function logTail(path: string, lines: number): string {
  try {
    const all = readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !/^\[(?:spawn|exit) /.test(l));
    return all.slice(-lines).join(' | ') || `(${VALIDATOR_LOG} is empty)`;
  } catch {
    return `(no ${VALIDATOR_LOG})`;
  }
}
