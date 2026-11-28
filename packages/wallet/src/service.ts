import { lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentpayHome, FileStore } from '@agentpay/sdk';
import { resolveChain, SOLANA_DEVNET, SOLANA_MAINNET } from '@agentpay/solana/contract';
import { zero } from '@agentpay/solana/keys';
import {
  ChainReadError,
  createChainReader,
  createLandingReader,
  createLapseReader,
  DEFAULT_RPC_TIMEOUT_MS,
  type FetchLike,
  isRateLimitAnswer,
  type LatestBlockhash,
  publicRpcUrl,
  type RpcCall,
  refusedStatusError,
  rpcUrlFor,
  SOLANA_RPC_ENV,
  solanaRpcOverride,
} from '@agentpay/solana/rpc';
import type { Recorder } from '@agentpay/telemetry/api';
import { allowanceOf, readAllowanceLine } from './allowance.ts';
import {
  type ApprovalAnswer,
  type ApprovalsApproveInput,
  failureOf,
  type Outcome,
  type RpcFrom,
  type SignTransactionInput,
  WalletError,
  type WalletService,
} from './api.ts';
import { Approvals, type ApproveOptions } from './approvals.ts';
import { walletsDir } from './envelope.ts';
import { exportWallet } from './export.ts';
import {
  envKeyRecorded,
  envKeyRecordName,
  type FingerprintMatcher,
  fingerprintsOfKey,
  type KeyFingerprints,
  loadMatcher,
  writeEnvKeyRecord,
} from './fingerprints.ts';
import { type LapseSweep, sweepLapsed } from './lapse.ts';
import { findAddress } from './ops/address.ts';
import { retiredAddressNote } from './ops/retired.ts';
import { signMessage } from './ops/sign-message.ts';
import {
  type SignTransactionContext,
  type SpendCaps,
  signTransaction,
} from './ops/sign-transaction.ts';
import { type EnvKeyWallet, rpcFromOf, status } from './ops/status.ts';
import {
  policyShow,
  railsAdd,
  railsList,
  type WalletsContext,
  walletDiscover,
  walletImport,
  walletList,
  walletNew,
  walletUse,
} from './ops/wallets.ts';
import { BASE_CHAIN, BASE_RPC_ENV, type BaseHalf, baseHalf, channelDepositOf, pay } from './pay.ts';
import {
  ENV_OWNERS,
  type EnvOwner,
  type LoadedPolicy,
  loadPolicy,
  type OperatorBudget,
  OWNER_CHANGES,
  rpcListed,
  sameUrl,
} from './policy.ts';
import { RailsStore } from './rails-store.ts';
import { retireSource } from './retire-source.ts';
import { scan } from './scan.ts';
import { rpcSubmitter, send } from './send.ts';
import { socketWalletService } from './socket.ts';
import { currentTrace, rpcCallsOf, rpcClock, traceService } from './telemetry.ts';
import { ENV_KEY, type Env, type KeyringModule, unlockSources } from './unlock.ts';
import { addressOf, Vault } from './vault.ts';
import { SpendWindow } from './window.ts';

/**
 * `openWalletService`: the one `WalletService` the `agentpay` CLI and the MCP server
 * call, over `AGENTPAY_HOME` (the SDK's `agentpayHome`, default `~/.agentpay`). It wires the
 * operations in `ops/` to the vault, the unlock order, the policy, the rails store, the one spend
 * window (`<AGENTPAY_HOME>/wallets/mcp-spend.json`) and the Solana RPC (`rpcUrlFor`: the
 * `AGENTPAY_SOLANA_RPC_URL`, else the owner's RPC: the policy's `solana.rpc`, else the first URL
 * its `rpc` lists for the chain, else the public endpoint).
 *
 * Nothing is read until a method runs: the vault is loaded (and any `<name>.key` migrated) on the
 * first call, and a load that fails is tried again on the next. No method throws; every failure is
 * the contract's failure line.
 *
 * `walletExport` is the CLI's `wallet export` (no MCP tool calls it), and a
 * wallet `walletNew` made is recorded as having no other copy until it is exported, which
 * `status` says.
 *
 * `AGENTPAY_KEY_FILE` and `AGENTPAY_PRIVATE_KEY` are the operator's own EVM key:
 * while one is set, `address --chain eip155:<id>` with no `--wallet` answers that key's address,
 * tier `plain-file`, and `status` shows it as the EVM wallet in use.
 *
 * `pay` and `send` sign every Solana transaction through `signTransaction` with its
 * quote or intent bound. `pay`'s Base half is the operator's env key, else the vault's EVM wallet
 * in use, over `AGENTPAY_BASE_RPC_URL`, and only with the operator's budget.
 *
 * Approvals: `signTransaction`, `pay`, `send` and `signMessage`
 * record what they hold under `<AGENTPAY_HOME>/approvals/` and answer its id; `approvalsApprove`
 * needs a person at a terminal typing the id back.
 *
 * The separate-principal tier: with `AGENTPAY_SIGNER_SOCKET` set, or with no
 * `AGENTPAY_HOME` named and `/run/agentpay/signer.sock` another user's, `openWalletService` answers over the
 * signer daemon's socket (`socket.ts`) and opens no vault, policy or unlock source of its own.
 *
 * The delegate allowance: `status` answers the policy's `allowance` as the chain has
 * it (`allowance.ts`), and `pay` draws on it when the wallet's own USDC is short. Over the socket
 * the daemon's `status` carries it, so `allowance show` reads the signer's own policy and chain.
 *
 * Whoever opens it says whose environment `env` is (`envOwner`; there is no default):
 * the MCP server's is the `operator`'s, the CLI's the `caller`'s. As `caller` the budget variables
 * only narrow (`loadPolicy`), and `AGENTPAY_SOLANA_RPC_URL` or `AGENTPAY_BASE_RPC_URL` is
 * used only when the owner's policy lists it under `rpc` for the chain (or, for Solana, it is the
 * chain's public endpoint or its `solana.rpc` URL): any other is exit 2 `usage`, naming the field.
 */

/** The spend window's file, under `<AGENTPAY_HOME>/wallets/` (format v1). */
export const SPEND_FILE = 'mcp-spend.json';

export interface WalletServiceOptions {
  /** The process environment (`AGENTPAY_HOME`, the unlock, budget, key and RPC variables). */
  env: Env;
  /**
   * Whose environment `env` is, named by every opener: `operator` for the MCP
   * server (written in its config by whoever set the agent up), `caller` for the CLI (the agent's).
   */
  envOwner: EnvOwner;
  /** For the RPC, `rails add <origin>` and a first use's rails fetch; default global `fetch`. */
  fetch?: typeof fetch;
  /** The clock for the vault's stamps, the spend window and the texts' times. */
  now?: () => Date;
  /** What a relative import path and `wallet discover`'s `./makefun-keypair.json` resolve against; default `process.cwd()`. */
  cwd?: string;
  /** The user's home directory (`wallet discover`, the vault's `~/.git` rule); default `HOME`, else `os.homedir()`. */
  userHome?: string;
  /** An OS store held in this process, for tests (never the real store); no child is started. */
  keyring?: () => Promise<KeyringModule>;
  /** The module the keychain child imports; default `@napi-rs/keyring`. Tests name a stand-in. */
  keyringModule?: string;
  /** Where a note for the owner goes (a retired wallet's); default standard error. Never a key. */
  stderr?: (line: string) => void;
  /**
   * The signer daemon's socket to answer over. `null` serves in this process whatever the
   * environment says. Default {@link signerSocketOf}: `AGENTPAY_SIGNER_SOCKET`, else, only when
   * no wallet home is named, `/run/agentpay/signer.sock` when it is a socket another user owns.
   */
  signerSocket?: string | null;
  /**
   * Where the installed signer socket is looked for, and the uid counted as this process's own;
   * default {@link DEFAULT_SIGNER_SOCKET} and `process.getuid()`. Tests name a temp path.
   */
  installedSocket?: InstalledSocket;
  /**
   * The process's telemetry (only a process entry makes one, so a process has one stream). A
   * service over this process's own home sends one `wallet.op` per operation through it
   * (`telemetry.ts`); a service over the signer's socket records nothing, since the daemon that
   * holds the vault reports its own. Absent, nothing is recorded and no method runs any
   * differently.
   */
  telemetry?: Recorder;
}

/** Where `agentpay signer install` puts the socket, and whose uid is this process's. */
export interface InstalledSocket {
  path: string;
  /** Default `process.getuid()`. */
  ownUid?: number;
}

/** What the signer daemon adds to a service it serves in its own process. */
export interface LocalWalletServiceOptions extends WalletServiceOptions {
  /**
   * Runs each signature (a `sign-message`, a `sign-transaction`, and the one inside each payment
   * `pay` and `send` make) in turn, so the spend window is judged one signature at a time. Default:
   * as they come.
   */
  serialize?: <T>(task: () => Promise<T>) => Promise<T>;
}

/** The variable naming the signer daemon's socket. */
export const SIGNER_SOCKET_ENV = 'AGENTPAY_SIGNER_SOCKET';
/** Where `agentpay signer install` puts the signer daemon's socket. */
export const DEFAULT_SIGNER_SOCKET = '/run/agentpay/signer.sock';

/**
 * The socket a service answers over, or undefined to serve in this process:
 *
 * - `AGENTPAY_SIGNER_SOCKET`, when it is set;
 * - else, ONLY when no wallet home is named (no `AGENTPAY_HOME` in `env`), the installed socket
 *   (`/run/agentpay/signer.sock`) when it is a socket another user owns. Whoever names a home,
 *   every test included, is never routed to a real signer daemon by a socket that happens to be
 *   installed; and the signer's own user, whose daemon it is, acts on its vault in its own
 *   process.
 */
export function signerSocketOf(
  env: Env,
  installed: InstalledSocket = { path: DEFAULT_SIGNER_SOCKET },
): string | undefined {
  const named = nonEmpty(env[SIGNER_SOCKET_ENV]);
  if (named !== undefined) return resolve(named);
  if (nonEmpty(env.AGENTPAY_HOME) !== undefined) return undefined;
  try {
    const stat = lstatSync(installed.path);
    if (!stat.isSocket()) return undefined;
    const own = installed.ownUid ?? process.getuid?.();
    return stat.uid === own ? undefined : installed.path;
  } catch {
    return undefined;
  }
}

/**
 * The socket {@link openWalletService} answers over for `options`, or undefined to serve in this
 * process: `signerSocket` when the opener names one (`null` for none), else {@link signerSocketOf}.
 * The CLI's owner verbs ask the same, so they are refused exactly when the service is the socket's.
 */
export function serviceSocketOf(
  options: Pick<WalletServiceOptions, 'env' | 'signerSocket' | 'installedSocket'>,
): string | undefined {
  const socket =
    options.signerSocket === undefined
      ? signerSocketOf(options.env, options.installedSocket)
      : options.signerSocket;
  return socket ?? undefined;
}

/**
 * The wallet home `env` names, absolute: `AGENTPAY_HOME` (default `~/.agentpay`) resolved against
 * this process's working directory. The one resolver every opener of a home uses, so a relative
 * home never means two folders.
 */
export function walletHomeOf(env: Env): string {
  return resolve(agentpayHome({ ...env }));
}

/** 32 bytes of hex, as `AGENTPAY_KEY_FILE` and `AGENTPAY_PRIVATE_KEY` have always held a key. */
const HEX_KEY = /^(?:0[xX])?([0-9a-fA-F]{64})$/;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/**
 * The operator's env key by its variable and address, or undefined when neither is set. Both set,
 * a key file group or other can reach, or text that is not 32 bytes of hex is `CONFIG`, naming the
 * variable and the file, never the key.
 */
export function envKeyWallet(env: Env): EnvKeyWallet | undefined {
  const read = envKey(env);
  if (read === undefined) return undefined;
  try {
    return { name: read.name, address: addressOf('evm', read.key) };
  } catch {
    throw new WalletError('CONFIG', `${read.source} does not hold a valid secp256k1 private key`);
  } finally {
    zero(read.key);
  }
}

/**
 * True when `env` names an env key (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY` set): the two
 * variables looked at, nothing read. Never throws.
 */
export function envKeyNamed(env: Env): boolean {
  return nonEmpty(env[ENV_KEY.FILE]) !== undefined || nonEmpty(env[ENV_KEY.INLINE]) !== undefined;
}

/**
 * The env key's fingerprints, for the matcher of a process that holds the key (the MCP server,
 * the CLI's `log` mode, the signer daemon): never the key, whose bytes go only to the matcher's
 * own fingerprint function and are zeroed. Undefined when no env key is set; anything unusable is
 * `CONFIG`, as `envKeyWallet` says.
 */
export function envKeyFingerprints(env: Env): KeyFingerprints | undefined {
  const read = envKey(env);
  if (read === undefined) return undefined;
  try {
    let address: string;
    try {
      address = addressOf('evm', read.key);
    } catch {
      throw new WalletError('CONFIG', `${read.source} does not hold a valid secp256k1 private key`);
    }
    return fingerprintsOfKey(read.name, 'evm', address, read.key);
  } finally {
    zero(read.key);
  }
}

/**
 * Every key a process with `env` can sign with, as a matcher: the vault's under `home` (with any
 * env key record left there) and the env key `env` names, by its fingerprints. Throws as
 * `loadMatcher` and `envKeyFingerprints` do: a key that cannot be read is never left out.
 */
export function loadHeldKeys(home: string, env: Env): FingerprintMatcher {
  const prints = envKeyFingerprints(env);
  return loadMatcher(home, prints === undefined ? [] : [prints]);
}

/**
 * Leaves the env key's fingerprints beside the vault files of `home` (`env-key.<id>.json`, 0600)
 * for the detached sender, which is never given the key and searches by them: written once per
 * key, so a run after the first makes one existence check and writes nothing. Answers whether the
 * record is there; never throws (no env key, or one that cannot be read, leaves nothing).
 */
export function keepEnvKeyFingerprints(home: string, env: Env): boolean {
  try {
    const read = envKey(env);
    if (read === undefined) return false;
    try {
      const name = envKeyRecordName(read.key);
      if (envKeyRecorded(home, name)) return true;
      const address = addressOf('evm', read.key);
      return writeEnvKeyRecord(home, name, fingerprintsOfKey(read.name, 'evm', address, read.key));
    } finally {
      zero(read.key);
    }
  } catch {
    return false;
  }
}

/**
 * The operator's env key's bytes, by its variable and where it was read; the caller zeroes them.
 * Undefined when neither variable is set; anything unusable is `CONFIG`, as `envKeyWallet` says.
 */
function envKey(
  env: Env,
): { name: EnvKeyWallet['name']; source: string; key: Uint8Array } | undefined {
  const file = nonEmpty(env[ENV_KEY.FILE]);
  const inline = nonEmpty(env[ENV_KEY.INLINE]);
  if (file !== undefined && inline !== undefined) {
    throw new WalletError('CONFIG', `set ${ENV_KEY.FILE} or ${ENV_KEY.INLINE}, not both`);
  }
  let text: string;
  let source: string;
  let name: EnvKeyWallet['name'];
  if (file !== undefined) {
    const path = resolve(file);
    source = `${ENV_KEY.FILE} ${path}`;
    name = ENV_KEY.FILE;
    let mode: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) throw new WalletError('CONFIG', `${source} is not a regular file`);
      mode = stat.mode & 0o777;
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError(
        'CONFIG',
        `${source}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
    if ((mode & 0o077) !== 0) {
      throw new WalletError(
        'CONFIG',
        `${source} is mode 0${mode.toString(8)}: group or other can access it; run chmod 600 ${path}`,
      );
    }
    text = readFileSync(path, 'utf8');
  } else if (inline !== undefined) {
    source = ENV_KEY.INLINE;
    name = ENV_KEY.INLINE;
    text = inline;
  } else {
    return undefined;
  }
  const hex = HEX_KEY.exec(text.trim())?.[1];
  if (hex === undefined) {
    throw new WalletError('CONFIG', `${source} does not hold a 32-byte hex private key`);
  }
  const bytes = Buffer.from(hex, 'hex');
  const key = new Uint8Array(bytes);
  bytes.fill(0);
  return { name, source, key };
}

const BASE58_HASH = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * The chain an RPC serves, as CAIP-2 (`solana:` and the first 32 characters of its genesis hash),
 * from one `getGenesisHash` under `DEFAULT_RPC_TIMEOUT_MS`; any failure is a `ChainReadError`.
 * With `onCall` the call is timed and told once, so the operation in flight can count it, with its
 * failure's class (`RpcErrorClass`) when it failed; the answer does not depend on it.
 */
export async function servedChain(
  rpcUrl: string,
  fetchFn: typeof fetch,
  onCall?: (call: RpcCall) => void,
): Promise<string> {
  const clock = rpcClock('getGenesisHash', onCall);
  const signal = AbortSignal.timeout(DEFAULT_RPC_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchFn(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
      signal,
    });
  } catch (cause) {
    clock.end(signal.aborted ? 'timeout' : 'transport');
    throw new ChainReadError('transport', 'getGenesisHash', 'the RPC could not be reached', {
      cause,
    });
  }
  const refused = refusedStatusError('getGenesisHash', rpcUrl, response.status);
  if (refused !== null) {
    clock.end(response.status === 403 ? 'refused' : 'rate_limited');
    throw refused;
  }
  if (!response.ok) {
    clock.end('http');
    throw new ChainReadError(
      'transport',
      'getGenesisHash',
      `the RPC answered HTTP ${response.status}`,
    );
  }
  let text: string | undefined;
  let answer: { result?: unknown; error?: unknown } | null;
  try {
    text = await response.text();
    answer = JSON.parse(text) as typeof answer;
  } catch (cause) {
    clock.end(text !== undefined ? 'malformed' : signal.aborted ? 'timeout' : 'transport');
    throw new ChainReadError('malformed', 'getGenesisHash', 'the RPC answered no JSON', { cause });
  }
  clock.end(
    answer === null || typeof answer !== 'object'
      ? 'malformed'
      : 'error' in answer
        ? isRateLimitAnswer(text)
          ? 'rate_limited'
          : 'rpc'
        : undefined,
  );
  const result = (answer as { result?: unknown }).result;
  if (typeof result !== 'string' || !BASE58_HASH.test(result)) {
    throw new ChainReadError('malformed', 'getGenesisHash', 'the RPC answered no genesis hash');
  }
  return `solana:${result.slice(0, 32)}`;
}

/**
 * As `caller`, the RPC `url` that `variable` names is used only when the owner's
 * policy lists it for `chain` (CAIP-2), or it is the chain's public endpoint; with no `chain`
 * (`status`, which asks the URL which chain it serves), when it lists it for any chain. Anything
 * else is `USAGE`, naming the policy field and whose it is, never the URL.
 */
export function checkCallerRpc(
  variable: string,
  url: string | undefined,
  loaded: LoadedPolicy,
  chain?: string,
): void {
  if (url === undefined) return;
  const isPublic = (id: string) => sameUrl(publicRpcUrl(id) ?? '', url);
  let listed: boolean;
  if (chain === undefined) {
    const chains = new Set([
      ...Object.keys(loaded.file.rpc ?? {}),
      ...Object.keys(loaded.file.solana.rpc),
    ]);
    listed =
      [...chains].some((id) => rpcListed(loaded.file, id, url)) ||
      [SOLANA_MAINNET, SOLANA_DEVNET].some(isPublic);
  } else {
    const id = resolveChain(chain)?.id ?? chain;
    listed = rpcListed(loaded.file, id, url) || isPublic(id);
  }
  if (listed) return;
  const where = chain === undefined ? 'any chain' : (resolveChain(chain)?.id ?? chain);
  throw new WalletError(
    'USAGE',
    `${variable} names an RPC the policy does not list for ${where}, so it is refused: listing ` +
      `it under the policy's rpc field for the chain, in ${loaded.path}, is the wallet owner's ` +
      `step, and ${OWNER_CHANGES}. On the command line an RPC override is used only when the ` +
      'policy lists it',
  );
}

/** The opener's `envOwner`, which every opener names; anything else throws. */
function ownerOf(options: WalletServiceOptions): EnvOwner {
  const owner = options.envOwner;
  if (!ENV_OWNERS.includes(owner)) {
    throw new TypeError(
      `openWalletService needs envOwner, whose environment env is: ${ENV_OWNERS.join(' or ')}`,
    );
  }
  return owner;
}

/** Where the lapse sweep counts and reads, for `ownerLapse`. */
export interface OwnerLapseOptions {
  /** The one spend window's file (`<AGENTPAY_HOME>/wallets/mcp-spend.json`). */
  spendFile: string;
  env: Env;
  /** Whose environment `env` is. */
  envOwner: EnvOwner;
  now?: () => Date;
  fetch?: FetchLike;
}

/**
 * The lapse sweep over the one spend window: what a transaction counted is freed once it provably
 * never landed. What its RPC answers frees budget, so it reads only the owner's RPC (`ownerRpcUrl`):
 * the policy's `solana.rpc` for the chain, else the first URL its `rpc` lists for it, else the
 * chain's public endpoint. As `caller` the environment's override is never asked, even where the
 * policy lists it for the caller's own reads; as `operator` the environment is the owner's setting, and its override stands.
 */
export function ownerLapse(options: OwnerLapseOptions): (loaded: LoadedPolicy) => LapseSweep {
  const now = options.now ?? (() => new Date());
  const env = options.envOwner === 'caller' ? {} : options.env;
  return (loaded) => ({
    window: new SpendWindow({
      perCall: 0n,
      perDay: 0n,
      file: options.spendFile,
      now: () => now().getTime(),
    }),
    reader: (chain) => {
      const rpcUrl = rpcUrlFor(chain, loaded.file, env);
      // Each call is a row of the `wallet.op` in flight, when there is one, so its event shows
      // the chain reads it waited on.
      const onCall = rpcCallsOf(rpcUrl, () => rpcFromOf(chain, loaded, env));
      return createLapseReader({
        rpcUrl,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(onCall === undefined ? {} : { onCall }),
      });
    },
  });
}

/**
 * Where `allowance request` reads the approve's recent blockhash, by chain (CAIP-2). It signs
 * nothing, but reads as every other read here does: in this process, the policy's RPC for the
 * chain, and as `caller` an `AGENTPAY_SOLANA_RPC_URL` only when the policy lists it. Over the signer's socket the policy that lists an RPC is the signer's own, which this side
 * cannot read: the chain's public endpoint, and the environment's override is not used.
 */
export function approveReaderOf(
  options: WalletServiceOptions,
): (chain: string) => { latestBlockhash: () => Promise<LatestBlockhash> } {
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  return (chain) => {
    if (serviceSocketOf(options) !== undefined) {
      const rpcUrl = publicRpcUrl(chain);
      if (rpcUrl === undefined) {
        throw new WalletError(
          'CONFIG',
          `${resolveChain(chain)?.id ?? 'the chain given'} has no public endpoint: over the ` +
            "signer's socket the approve's blockhash is read only from a chain's public endpoint, " +
            "since the policy that lists an RPC is the signer's own",
        );
      }
      return createChainReader({ rpcUrl, ...fetchOption });
    }
    const owner = ownerOf(options);
    const loaded = loadPolicy(walletHomeOf(options.env), options.env, owner);
    if (owner === 'caller') {
      checkCallerRpc(SOLANA_RPC_ENV, solanaRpcOverride(options.env), loaded, chain);
    }
    return createChainReader({
      rpcUrl: rpcUrlFor(chain, loaded.file, options.env),
      ...fetchOption,
    });
  };
}

/**
 * Over the signer daemon's socket nothing of this process's environment is forwarded, its budget
 * variables and RPC overrides included: the daemon judges under its own. The
 * notes its answers carry go to `stderr`, as the notes of a service in this process do. Nor is
 * `telemetry` handed to the socket's client: the `wallet.op` of an operation the daemon answers is
 * the daemon's, the process that holds the vault.
 */
export function openWalletService(options: WalletServiceOptions): WalletService {
  ownerOf(options);
  const socket = serviceSocketOf(options);
  if (socket !== undefined) {
    return socketWalletService({
      socketPath: socket,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
    });
  }
  return openLocalWalletService(options);
}

/**
 * The service over this process's own `AGENTPAY_HOME`, whatever socket the environment names: the
 * signer daemon's, and every service when no signer daemon is in use. With `telemetry`, each method
 * runs inside its own `wallet.op` trace (`traceService`); without it, the methods are these.
 */
export function openLocalWalletService(options: LocalWalletServiceOptions): WalletService {
  const env = options.env;
  const serialize = options.serialize ?? (<T>(task: () => Promise<T>) => task());
  const owner = ownerOf(options);
  const home = walletHomeOf(env);
  const userHome = options.userHome ?? nonEmpty(env.HOME) ?? homedir();
  const now = options.now ?? (() => new Date());
  const stderr = options.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const cwd = (): string => options.cwd ?? process.cwd();
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const spendFile = join(walletsDir(home), SPEND_FILE);

  // A refetched rails file the store refuses is said where this service's other notes go.
  const rails = new RailsStore({ home, ...fetchOption, note: stderr });
  const policy = (): LoadedPolicy => loadPolicy(home, env, owner);
  const unlock = unlockSources({
    home,
    env,
    ...(options.keyring === undefined ? {} : { keyring: options.keyring }),
    ...(options.keyringModule === undefined ? {} : { keyringModule: options.keyringModule }),
  });
  let loading: Promise<Vault> | undefined;
  const vault = (): Promise<Vault> => {
    if (loading === undefined) {
      const load = Vault.load({ home, unlock, now, userHome });
      loading = load;
      load.catch(() => {
        if (loading === load) loading = undefined;
      });
    }
    return loading;
  };
  const rpcUrl = (chain: string, loaded: LoadedPolicy) => {
    if (owner === 'caller') checkCallerRpc(SOLANA_RPC_ENV, solanaRpcOverride(env), loaded, chain);
    return rpcUrlFor(chain, loaded.file, env);
  };
  /** As `caller`, a Solana RPC override the policy lists for no chain is refused before a read. */
  const callerRpcListed = () => {
    const override = solanaRpcOverride(env);
    if (owner === 'caller' && override !== undefined) {
      checkCallerRpc(SOLANA_RPC_ENV, override, policy());
    }
  };
  const window = (caps: SpendCaps) =>
    new SpendWindow({ ...caps, file: spendFile, now: () => now().getTime() });
  const lapse = ownerLapse({ spendFile, env, envOwner: owner, now, ...fetchOption });
  /** Where the owner-only reads take their RPC from: never a caller's override. */
  const ownerEnv: Env = owner === 'caller' ? {} : env;
  const wallets = async (): Promise<WalletsContext> => ({
    home,
    env,
    userHome,
    vault: await vault(),
    rails,
    policy,
    cwd,
    ownerEnv,
  });

  const approvals = new Approvals({ home, now });
  /**
   * Inside an operation in flight, each RPC call over `url` is a row of its `wallet.op`, with where
   * the URL came from and its provider's name, never the URL.
   */
  const callsOver = (url: string, from: () => RpcFrom): { onCall?: (call: RpcCall) => void } => {
    const onCall = rpcCallsOf(url, from);
    return onCall === undefined ? {} : { onCall };
  };
  const reader = (chain: string, loaded: LoadedPolicy) => {
    const url = rpcUrl(chain, loaded);
    return createChainReader({
      rpcUrl: url,
      ...fetchOption,
      ...callsOver(url, () => rpcFromOf(chain, loaded, env)),
    });
  };
  /**
   * What `sign-transaction` runs over, with the policy `pay` or `send` hands the gate. A hold is
   * recorded in `<AGENTPAY_HOME>/approvals/` and answers its id; an intent the owner approved
   * passes its one hold.
   */
  const signContext = async (
    loadedPolicy: () => LoadedPolicy = policy,
    operatorBudget?: OperatorBudget,
  ): Promise<SignTransactionContext> => {
    // The signature reports into the operation in flight (a `pay`'s, a `send`'s): no second event.
    const trace = currentTrace();
    return {
      vault: await vault(),
      rails,
      policy: loadedPolicy,
      reader,
      window,
      landing: (chain, loaded) => {
        const url = rpcUrl(chain, loaded);
        return createLandingReader({
          rpcUrl: url,
          ...fetchOption,
          ...callsOver(url, () => rpcFromOf(chain, loaded, env)),
        });
      },
      lapse,
      approvals,
      ...(operatorBudget === undefined ? {} : { operatorBudget }),
      ...(trace === undefined ? {} : { trace }),
    };
  };

  /**
   * The operator's budget when it is what opened a send's recipient: `send` hands the
   * gate a policy listing the recipient, and the file in force does not list it. The window then
   * checks and counts the send against it in one locked step. As `caller` the only operator's
   * budget is the file's `budget`: the caller's variables never open a recipient,
   * so without that field none is passed and the recipient is held.
   */
  const openedBy = (
    request: SignTransactionInput,
    loadedPolicy: () => LoadedPolicy,
  ): OperatorBudget | undefined => {
    const quote = request.quote;
    if (quote?.kind !== 'send') return undefined;
    const { operator } = loadedPolicy();
    if (operator === null) return undefined;
    const { file } = policy();
    return file.payout_wallets.includes(quote.to) || file.send_to.includes(quote.to)
      ? undefined
      : operator;
  };

  /**
   * The Base half when `AGENTPAY_BASE_RPC_URL`, the operator's budget and an EVM payer are all
   * there: the env key, else the vault's EVM wallet in use (not retired). Its key is read on its
   * first signature.
   */
  const base = async (loaded: LoadedPolicy): Promise<BaseHalf | null> => {
    const rpc = nonEmpty(env[BASE_RPC_ENV]);
    if (rpc === undefined || loaded.operator === null) return null;
    if (owner === 'caller') checkCallerRpc(BASE_RPC_ENV, rpc, loaded, BASE_CHAIN);
    const fromEnv = envKeyWallet(env);
    if (fromEnv !== undefined) {
      return baseHalf({
        rpcUrl: rpc,
        address: fromEnv.address as `0x${string}`,
        key: async () => {
          const read = envKey(env);
          if (read === undefined)
            throw new WalletError('CONFIG', `${fromEnv.name} is no longer set`);
          return read.key;
        },
      });
    }
    const opened = await vault();
    const active = opened.active('evm');
    if (active === undefined || active.retired !== undefined) return null;
    return baseHalf({
      rpcUrl: rpc,
      address: active.address as `0x${string}`,
      key: async () => (await opened.open(active.name)).key,
    });
  };

  /** Runs a method, answering any throw (the vault's load included) as the failure line. */
  async function guard<T>(task: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    try {
      return await task();
    } catch (error) {
      return failureOf(error);
    }
  }

  const service: WalletService = {
    address: (input) =>
      guard(async () => {
        const chain = resolveChain(input.chain ?? 'solana');
        if (chain?.family === 'evm' && input.wallet === undefined) {
          const key = envKeyWallet(env);
          if (key !== undefined) {
            return {
              ok: true,
              address: key.address,
              wallet: key.name,
              chain: chain.id,
              tier: 'plain-file',
            };
          }
        }
        const opened = await vault();
        const found = findAddress({ vault: opened }, input);
        if (!('answer' in found)) return found;
        // For a retired wallet the line is unchanged; the note says the fact, no command.
        if (found.retired !== null) {
          stderr(retiredAddressNote(opened, opened.get(found.answer.wallet)));
        }
        return found.answer;
      }),

    signMessage: (input) =>
      guard(async () => {
        const trace = currentTrace();
        const ctx = {
          vault: await vault(),
          rails,
          policy,
          now,
          approvals,
          ...(trace === undefined ? {} : { trace }),
        };
        return serialize(() => signMessage(ctx, input));
      }),

    signTransaction: (input) =>
      guard(async () => {
        // Beside a retired wallet's signed transaction the line is unchanged, and
        // the note says what came in, where each leg of its own went, and what waits for the sweep.
        const ctx = { ...(await signContext()), note: stderr };
        return serialize(() => signTransaction(ctx, input));
      }),

    pay: (input) =>
      guard(async () => {
        // The chain a 402 asks for is known only once it is read: the override must be listed
        // somewhere before anything is fetched, and each read checks its own chain.
        callerRpcListed();
        const sign = await signContext();
        const deposit = channelDepositOf(env);
        return pay(
          {
            ...(sign.trace === undefined ? {} : { trace: sign.trace }),
            vault: sign.vault,
            policy,
            fetch: options.fetch ?? fetch,
            now: () => now().getTime(),
            signTransaction: (request) => serialize(() => signTransaction(sign, request)),
            reader,
            window,
            sweep: () => sweepLapsed(lapse(policy())),
            base,
            store: (payer) => new FileStore({ address: payer as `0x${string}`, home }),
            ...(deposit === undefined ? {} : { channel: { deposit } }),
          },
          input,
        );
      }),

    send: (input) =>
      guard(async () =>
        send(
          {
            vault: await vault(),
            policy,
            signTransaction: async (request, loadedPolicy) => {
              const ctx = await signContext(loadedPolicy, openedBy(request, loadedPolicy));
              return serialize(() => signTransaction(ctx, request));
            },
            reader,
            window,
            submitter: (chain, loaded) => {
              const url = rpcUrl(chain, loaded);
              return rpcSubmitter(
                url,
                options.fetch ?? fetch,
                callsOver(url, () => rpcFromOf(chain, loaded, env)).onCall,
              );
            },
            fetch: options.fetch ?? fetch,
            sweep: () => sweepLapsed(lapse(policy())),
          },
          input,
        ),
      ),

    walletNew: (input) =>
      guard(async () => {
        const ctx = await wallets();
        const made = await walletNew(ctx, input);
        if (made.ok) ctx.vault.noteMade(made.wallet, 'new', null);
        return made;
      }),
    walletImport: (input) => guard(async () => walletImport(await wallets(), input)),
    walletDiscover: (input) => guard(async () => walletDiscover(await wallets(), input)),
    walletList: () => guard(async () => walletList(await wallets())),
    walletUse: (input) => guard(async () => walletUse(await wallets(), input)),
    walletExport: (input) =>
      guard(async () =>
        exportWallet({
          vault: await vault(),
          name: input.name,
          out: input.out,
          confirm: input.confirm,
          cwd: cwd(),
        }),
      ),

    status: () =>
      guard(async () => {
        callerRpcListed();
        const opened = await vault();
        const answer = await status({
          home,
          env,
          vault: opened,
          rails,
          policy,
          window,
          reader,
          lapse,
          envKey: () => envKeyWallet(env),
          // `status` asks only `AGENTPAY_SOLANA_RPC_URL`'s which chain it serves: as
          // `rpcInForce` reads it, that is mainnet's URL under the environment.
          servedChain: (rpcUrl) =>
            servedChain(
              rpcUrl,
              options.fetch ?? fetch,
              callsOver(rpcUrl, () => rpcFromOf(SOLANA_MAINNET, policy(), env)).onCall,
            ),
          ownerEnv,
        });
        if (!answer.ok) return answer;
        // The policy's allowance, read from the chain: what the Solana wallet in use
        // may draw on it now. A read that fails says why in the line; it never fails `status`.
        const loaded = policy();
        const active = opened.active('solana');
        const allowance = await readAllowanceLine({
          allowance: allowanceOf(loaded.file),
          delegate: active === undefined || active.retired !== undefined ? null : active.address,
          reader: (chain) => reader(chain, loaded),
        });
        return { ...answer, allowance };
      }),

    policyShow: () => guard(() => policyShow({ policy, env, ownerEnv })),
    railsAdd: (input) => guard(() => railsAdd({ rails }, input)),
    railsList: (input) => guard(() => railsList({ rails }, input)),
    scan: (input) => guard(() => scan({ paths: input.paths, home, cwd: cwd() })),

    approvalsList: () => guard(async () => ({ ok: true, approvals: approvals.list() })),
    approvalsApprove: (input) => guard(() => approveHeld(approvals, input)),
    approvalsDeny: (input) => guard(async () => ({ ok: true, approval: approvals.deny(input.id) })),
    walletRetireSource: (input) =>
      guard(async () =>
        retireSource({ vault: await vault(), name: input.name, confirm: input.confirm }),
      ),
  };
  return options.telemetry === undefined ? service : traceService(service, options.telemetry);
}

const DECIMAL_UNITS = /^(0|[1-9]\d*)$/;

/**
 * The owner's approval of a held intent: standard input must be an interactive
 * terminal, the person at it is shown what was held and types its id back. Anything else is
 * `USAGE`, and nothing is approved. No refusal repeats a value given.
 */
async function approveHeld(
  approvals: Approvals,
  input: ApprovalsApproveInput,
): Promise<ApprovalAnswer> {
  if (input.confirm?.interactive !== true) {
    throw new WalletError(
      'USAGE',
      "approving a held intent is the wallet owner's act: it needs an interactive terminal on " +
        'standard input, where the owner types the approval id back, and none is attached',
    );
  }
  const options: ApproveOptions = {};
  if (input.ceiling !== undefined) {
    if (!DECIMAL_UNITS.test(input.ceiling)) {
      throw new WalletError(
        'USAGE',
        'the ceiling is a whole number of base units of the held mint (1000000 is 1 USDC)',
      );
    }
    options.ceiling = BigInt(input.ceiling);
  }
  if (input.ttlMs !== undefined) options.ttl = input.ttlMs;
  if (input.uses !== undefined) options.uses = input.uses;
  const entry = approvals.list().find((each) => each.id === input.id);
  if (entry === undefined) {
    throw new WalletError(
      'USAGE',
      `that id is no approval in ${approvals.dir}: agentpay approvals list names the ids`,
    );
  }
  const asked = entry.ceiling === null ? '' : `, up to ${entry.ceiling} units of ${entry.mint}`;
  const typed = await input.confirm.ask(
    `Held for the wallet's owner: ${entry.kind} ${entry.rule} for ${entry.counterparty}${asked}, ` +
      `wallet ${entry.wallet} on ${entry.chain}.\n${entry.why}\n` +
      'Type the approval id to approve it: ',
  );
  if (typed.trim() !== entry.id) {
    throw new WalletError('USAGE', 'the id typed back does not match: nothing was approved');
  }
  return { ok: true, approval: approvals.approve(entry.id, options) };
}
