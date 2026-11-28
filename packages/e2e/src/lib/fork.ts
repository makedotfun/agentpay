import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ADDR, type AddrName, BASE, CODEHASH, FORK_BLOCK, PROXY_IMPL } from '@agentpay/core';
import { Agent } from 'undici';
import { createPublicClient, type Hex, http, keccak256, type PublicClient } from 'viem';
import { anvilMissingReason } from './anvil.ts';
import { currentSurface } from './env.ts';
import { fetchRetry429, freePort } from './net.ts';
import { recordOrigin } from './origin.ts';
import { poll } from './poll.ts';
import { type Hidden, spawnHidden } from './spawn.ts';

export { ANVIL_VERSION, anvilMissingReason, anvilVersion } from './anvil.ts';

/** Overrides the fork upstream (an archive RPC). Never a hosted relayer, just the chain. */
export const FORK_RPC_ENV = 'AGENTPAY_FORK_RPC';
export const DEFAULT_FORK_RPC = 'https://mainnet.base.org';
export const FORK_LOG = 'fork.log';

export interface Fork {
  /** `http://127.0.0.1:<port>`: the only RPC an e2e actor talks to. */
  rpcUrl: string;
  port: number;
  pid: number;
  /** The upstream, redacted: safe to print. */
  upstream: string;
  client: PublicClient;
  process: Hidden;
  /** SIGINT and wait, so anvil flushes its RPC cache; SIGKILL only past the grace. */
  stop(): Promise<void>;
}

export interface StartForkOptions {
  run: string;
  /** Defaults to `AGENTPAY_FORK_RPC`, else https://mainnet.base.org. */
  upstream?: string;
  /** How long anvil gets to answer at FORK_BLOCK. A cold cache fetches the block first. */
  timeoutMs?: number;
  /** Assert the readiness contract (chain id, block, every CODEHASH and PROXY_IMPL). Default true. */
  checkContract?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function forkUpstream(env: NodeJS.ProcessEnv = process.env): string {
  return env[FORK_RPC_ENV] || DEFAULT_FORK_RPC;
}

/** An RPC URL with any path, query or credentials masked: an archive key never reaches a log. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    const hidden = (u.pathname !== '/' && u.pathname !== '') || u.search || u.username;
    return `${u.protocol}//${u.host}${hidden ? '/<redacted>' : ''}`;
  } catch {
    return '<unparseable fork RPC url>';
  }
}

/** The command line: `nice -n 15 anvil --fork-url ... --host 127.0.0.1`. */
export function anvilArgs(upstream: string, port: number): string[] {
  const chain = String(BASE.id);
  return [
    '-n',
    '15',
    'anvil',
    '--fork-url',
    upstream,
    '--fork-block-number',
    FORK_BLOCK.toString(),
    '--chain-id',
    chain,
    // names the chain up front, so a warm cache starts without asking the upstream
    '--fork-chain-id',
    chain,
    '--port',
    String(port),
    '--host',
    '127.0.0.1',
  ];
}

/** Where anvil caches the fork's upstream state: `~/.foundry/cache/rpc/base/<FORK_BLOCK>`. */
export function forkCachePath(home: string = homedir()): string {
  return join(home, '.foundry', 'cache', 'rpc', 'base', FORK_BLOCK.toString());
}

/** True once a fork at FORK_BLOCK has stopped cleanly on this machine and left its cache. */
export function forkCacheWarm(home: string = homedir()): boolean {
  const path = forkCachePath(home);
  if (!existsSync(path)) return false;
  const st = statSync(path);
  return st.isDirectory() ? readdirSync(path).length > 0 : st.size > 0;
}

/** Null when the upstream answers JSON-RPC, else why not. */
export async function upstreamProblem(url: string, timeoutMs = 8_000): Promise<string | null> {
  // Its own dispatcher, past the unit suite's net guard: the single in-process request a fork test makes off loopback, to decide whether to skip.
  const dispatcher = new Agent();
  try {
    const { res } = await fetchRetry429(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        dispatcher,
      },
      timeoutMs,
    );
    if (!res.ok) return `HTTP ${res.status}`;
    const body = (await res.json()) as { result?: unknown };
    return typeof body.result === 'string' ? null : 'no JSON-RPC result';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    await dispatcher.close();
  }
}

/**
 * Why a fork surface must skip, or null: anvil 1.7.1 missing, or an upstream that does not
 * answer. anvil fetches the fork block from the upstream at startup even when the RPC cache for
 * FORK_BLOCK is warm (the cache only serves state), so an unreachable upstream always skips.
 */
export async function forkSkipReason(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const missing = anvilMissingReason(env);
  if (missing) return missing;
  const upstream = forkUpstream(env);
  if (!(await upstreamProblem(upstream))) return null;
  return forkCacheWarm(env.HOME || homedir())
    ? `fork upstream unreachable: ${redactUrl(upstream)} (anvil fetches the fork block at startup; a warm cache only serves state)`
    : `fork upstream unreachable and cache cold: ${redactUrl(upstream)}`;
}

/** A viem client on the fork, with no retries: a readiness probe must see the real answer. */
export function forkClient(rpcUrl: string): PublicClient {
  return createPublicClient({ transport: http(rpcUrl, { retryCount: 0, timeout: 15_000 }) });
}

const AT_FORK = { blockNumber: FORK_BLOCK } as const;
const EMPTY_CODEHASH = keccak256('0x');

/** Null when the fork answers chain id 8453, else what it said. */
export async function checkChainId(client: PublicClient): Promise<string | null> {
  const id = await client.getChainId();
  return id === BASE.id ? null : `eth_chainId is ${id} (want ${BASE.id})`;
}

/** Null when the fork's head is FORK_BLOCK (a fresh fork has mined nothing). */
export async function checkHead(client: PublicClient): Promise<string | null> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  return head === FORK_BLOCK ? null : `head block is ${head} (want ${FORK_BLOCK})`;
}

/** Null when keccak256(code at FORK_BLOCK) of `name` matches its CODEHASH pin. */
export async function checkCodehash(client: PublicClient, name: AddrName): Promise<string | null> {
  const code = await client.getCode({ address: ADDR[name], ...AT_FORK });
  const got = code ? keccak256(code) : EMPTY_CODEHASH;
  if (got === CODEHASH[name]) return null;
  return code
    ? `CODEHASH drift: ${name} ${ADDR[name]} hashes ${got} (pinned ${CODEHASH[name]})`
    : `CODEHASH drift: ${name} ${ADDR[name]} has no code (pinned ${CODEHASH[name]})`;
}

/** Null when the proxy `name` points at its pinned implementation, whose code hash matches. */
export async function checkProxy(client: PublicClient, name: AddrName): Promise<string | null> {
  const pin = PROXY_IMPL[name];
  if (!pin) return null;
  const word =
    (await client.getStorageAt({ address: ADDR[name], slot: pin.slot, ...AT_FORK })) ?? '0x';
  const impl = `0x${word.slice(2).padStart(64, '0').slice(24)}` as Hex;
  if (impl.toLowerCase() !== pin.implementation.toLowerCase()) {
    return `PROXY_IMPL drift: ${name} slot ${pin.slot} holds ${impl} (pinned ${pin.implementation})`;
  }
  const code = await client.getCode({ address: pin.implementation, ...AT_FORK });
  const got = code ? keccak256(code) : EMPTY_CODEHASH;
  return got === pin.codehash
    ? null
    : `PROXY_IMPL drift: ${name} implementation ${pin.implementation} hashes ${got} (pinned ${pin.codehash})`;
}

/** Every readiness-contract violation on this fork: empty means ready. */
export async function forkViolations(client: PublicClient): Promise<string[]> {
  const names = Object.keys(ADDR) as AddrName[];
  const checks = await Promise.all([
    checkChainId(client),
    checkHead(client),
    ...names.map((n) => checkCodehash(client, n)),
    ...names.map((n) => checkProxy(client, n)),
  ]);
  return checks.filter((c): c is string => c !== null);
}

/**
 * Start anvil on a free loopback port, forked from Base at FORK_BLOCK, and wait until it answers
 * the readiness contract. Logs to `<run>/fork.log` (the upstream redacted) and records itself in
 * `<run>/origin.json`. A launch that dies says so within seconds, quoting fork.log.
 */
export async function startFork(opts: StartForkOptions): Promise<Fork> {
  const env = opts.env ?? process.env;
  const upstream = opts.upstream ?? forkUpstream(env);
  const shown = redactUrl(upstream);
  const port = await freePort();
  const startedAt = new Date().toISOString();
  const secret = shown === upstream ? [] : [upstream];
  const proc = spawnHidden('nice', anvilArgs(upstream, port), {
    run: opts.run,
    log: FORK_LOG,
    label: 'anvil fork',
    env,
    redact: secret,
    stopSignal: 'SIGINT',
  });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = forkClient(rpcUrl);
  const stop = async (): Promise<void> => {
    await proc.stop(20_000);
  };
  try {
    await poll(
      () => client.getBlockNumber({ cacheTime: 0 }),
      (n) => n >= FORK_BLOCK,
      {
        what: `anvil fork of ${shown} on 127.0.0.1:${port}`,
        timeoutMs: opts.timeoutMs ?? 120_000,
        intervalMs: 300,
        abort: () => {
          const exit = proc.exitInfo();
          if (!exit) return null;
          return `anvil exited (code ${exit.code}, signal ${exit.signal}): ${logTail(proc.logPath, 3)}`;
        },
      },
    );
    if (opts.checkContract ?? true) {
      const violations = await forkViolations(client);
      if (violations.length) throw new Error(`fork readiness failed: ${violations.join('; ')}`);
    }
  } catch (err) {
    await stop();
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message} (see ${FORK_LOG})`);
  }
  recordOrigin(
    opts.run,
    'fork',
    {
      origin: rpcUrl,
      port,
      pid: proc.pid,
      log: FORK_LOG,
      startedAt,
      surface: currentSurface(env),
      upstream: shown,
      chainId: BASE.id,
      forkBlock: FORK_BLOCK.toString(),
    },
    env,
  );
  return { rpcUrl, port, pid: proc.pid, upstream: shown, client, process: proc, stop };
}

/**
 * The fork, or null after printing `SKIP: <reason>` when this machine cannot run one. For the
 * top of a fork surface: `const fork = await forkOrSkip({ run }); if (fork) { test(...) }`.
 */
export async function forkOrSkip(opts: StartForkOptions): Promise<Fork | null> {
  const reason = await forkSkipReason(opts.env ?? process.env);
  if (reason) {
    console.log(`SKIP: ${reason}`);
    return null;
  }
  return startFork(opts);
}

function logTail(path: string, lines: number): string {
  try {
    const all = readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !/^\[(?:spawn|exit) /.test(l));
    return all.slice(-lines).join(' | ') || '(fork.log is empty)';
  } catch {
    return '(no fork.log)';
  }
}
