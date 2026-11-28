import { existsSync } from 'node:fs';
import { type ChainFamily, resolveChain, SOLANA_MAINNET } from '@agentpay/solana/contract';
import type { ChainReader } from '@agentpay/solana/gate';
import {
  ChainReadError,
  rpcOriginOf,
  rpcUrlFor,
  solanaRpcOverride,
  walletBalances,
} from '@agentpay/solana/rpc';
import {
  type BalanceLine,
  type CapsLine,
  failureOf,
  type KeyCopiesLine,
  type Outcome,
  type RpcFrom,
  type RpcReadsLine,
  type StatusAnswer,
  type StatusWallet,
  WalletError,
} from '../api.ts';
import { type VaultEnvelope, vaultPath } from '../envelope.ts';
import { type LapseSweep, sweepLapsed } from '../lapse.ts';
import { type LoadedPolicy, selfFeeAllowance } from '../policy.ts';
import type { RailsStore } from '../rails-store.ts';
import { type ENV_KEY, type Env, tierLine, unlockSourceOf } from '../unlock.ts';
import type { KeyCopies, Vault } from '../vault.ts';
import type { SpendWindow } from '../window.ts';
import type { SpendCaps } from './sign-transaction.ts';

/**
 * `status`: per family the wallet in use, its address, `tier`, `hijack_bound` and
 * `unlock_source`; the caps in force and what is left of them today (the daily SOL cap's too, and
 * the caps on other mints); the pinned rails with their
 * versions, each held update beside a pin with the exact `rails.accept` entry that accepts it
 * (`entry`, `<id>@<version>#<digest>`) and what the listed entries do for it now (`accept` and
 * `accept_why`, in its hold's words); and, on the balance-bound tiers, that the
 * real limits are a near-empty wallet and
 * payouts pinned to the owner. Nothing is unlocked and no unlock source is asked for its secret.
 *
 * The Solana wallet's SOL and USDC are read on mainnet and on every chain the policy names an RPC
 * for (`solana.rpc`), all at once; a chain whose RPC does not answer leaves its balances out and
 * says why in `balances_error`, and never fails `status`. The EVM wallet's balances are not read.
 * Each line names the RPC it was read from (its origin) and where that URL came from. When
 * `AGENTPAY_SOLANA_RPC_URL` is set it serves every chain: its balances are read once, under the
 * chain its genesis hash says it serves, and `rpc_note` says so.
 *
 * `status` names the home, and each vault wallet's `backup` says where else its
 * key is: an export, the plaintext an import kept, or that no other copy exists.
 *
 * `key_copies` says it for every wallet in the vault (sealed here; a plaintext copy
 * kept at a place, the migrated `<name>.key` or an import's source; an export on record; or none),
 * and names each `<name>.key` an earlier version left that could not be sealed, with why. A
 * plaintext copy is named with the owner's terminal verb that retires it.
 *
 * Before what is left today is read, the sponsored spends that may have lapsed are
 * swept (`lapse`), so a payment that provably never landed no longer holds the day's room.
 *
 * `rpc_reads` names, per Solana chain, the RPC the pre-sign checks read and the one
 * the owner-only reads take (the owner's RPC: `solana.rpc`, else the first URL `rpc` lists for the
 * chain, else the public endpoint), by origin; `owner_rpc_note` says once when that is a public
 * endpoint, where the wallet's address goes when a cap is checked.
 */

/** The variable whose URL serves every Solana chain when set. */
const RPC_ENV = 'AGENTPAY_SOLANA_RPC_URL';

/** The operator's own EVM key from the environment, by its variable and address. */
export interface EnvKeyWallet {
  /** `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`: what the answers print as the wallet. */
  name: (typeof ENV_KEY)[keyof typeof ENV_KEY];
  address: string;
}

export interface StatusContext {
  /** `AGENTPAY_HOME`. */
  home: string;
  env: Env;
  vault: Pick<Vault, 'active' | 'copiesOf' | 'list' | 'legacyUnread'>;
  rails: Pick<RailsStore, 'listRails'>;
  /** The policy in force (`loadPolicy(home, env)`). */
  policy: () => LoadedPolicy;
  /** The one spend window, opened with the caps in force, read only. */
  window: (caps: SpendCaps) => Pick<SpendWindow, 'left' | 'lamportsLeft' | 'solLeft'>;
  /**
   * The sweep of lapsed sponsored spends, run before what is left is read: a sponsored spend that provably never
   * landed is freed, at most `SWEEP_LIMIT` a call under one deadline. Absent, nothing is swept.
   */
  lapse?: (policy: LoadedPolicy) => LapseSweep;
  /** The reader for a Solana chain (CAIP-2); it may throw a `ChainReadError` (no RPC URL). */
  reader: (chain: string, policy: LoadedPolicy) => Pick<ChainReader, 'balance' | 'tokenBalance'>;
  /**
   * The chain (CAIP-2) the RPC at `rpcUrl` serves, from its genesis hash; it may throw (a
   * `ChainReadError` names why). Asked only of `AGENTPAY_SOLANA_RPC_URL`.
   */
  servedChain: (rpcUrl: string) => Promise<string>;
  /**
   * The environment the owner-only reads take their RPC from: none for a
   * `caller`, whose override they never ask; default `env`.
   */
  ownerEnv?: Env;
  /**
   * The operator's env key, when one is set: it is the EVM wallet in use, tier `plain-file`.
   * Absent, or answering undefined, the vault's EVM wallet in use is.
   */
  envKey?: () => EnvKeyWallet | undefined;
}

/**
 * The caps in force as `status` and `policy show` print them, in USDC base units; a limit nobody
 * set is null.
 */
export function capsLine(loaded: LoadedPolicy): CapsLine {
  return {
    per_tx_usdc: unitsOrNull(loaded.caps.perTxUsdc),
    per_day_usdc: unitsOrNull(loaded.caps.perDayUsdc),
    narrowed_by: [...loaded.narrowedBy],
    operator_budget:
      loaded.operator === null
        ? null
        : {
            per_tx_usdc: loaded.operator.perTxUsdc.toString(),
            per_day_usdc: loaded.operator.perDayUsdc.toString(),
            from: [...loaded.operator.from],
          },
    operator_budget_needs: loaded.operatorNeeds,
    caps_from: loaded.capsFrom,
    caps_set_by: [...loaded.capsSetBy],
  };
}

/** A limit's units as a decimal string, or null where there is no limit. */
function unitsOrNull(units: bigint | null): string | null {
  return units === null ? null : units.toString();
}

/**
 * The sentence the balance-bound tiers carry: the policy, the ledger and the unlock secret are in
 * the agent's reach, so the caps bind only an agent that keeps to them.
 */
export function balanceBoundNote(tiers: readonly string[], policyPath: string): string {
  const named = tiers.length === 1 ? `tier ${tiers[0]}` : `tiers ${tiers.join(' and ')}`;
  return (
    `On ${named} the policy, the spend ledger and the unlock secret are in this agent's reach, so ` +
    'the caps bind only an agent that keeps to them: the real limits are a near-empty wallet and ' +
    `payouts pinned to the owner (payout_wallets in ${policyPath}).`
  );
}

/**
 * The chains whose balances `status` reads and whose RPCs it and `policy show` name: mainnet, then
 * each Solana chain the policy names an RPC for (`solana.rpc`, then `rpc`).
 */
export function balanceChains(loaded: LoadedPolicy): string[] {
  const listed = Object.keys(loaded.file.rpc ?? {}).filter(
    (id) => resolveChain(id)?.family === 'solana',
  );
  return [...new Set([SOLANA_MAINNET, ...Object.keys(loaded.file.solana.rpc), ...listed])];
}

/**
 * Which RPC each kind of read uses on each of `balanceChains`, by origin: the
 * pre-sign checks under `env`, the owner-only reads under `ownerEnv` (none for a `caller`). A chain
 * with no usable URL is left out.
 */
export function rpcReads(loaded: LoadedPolicy, env: Env, ownerEnv: Env): RpcReadsLine[] {
  return balanceChains(loaded).flatMap((chain): RpcReadsLine[] => {
    try {
      return [
        {
          chain,
          pre_sign: rpcOriginOf(rpcUrlFor(chain, loaded.file, env)),
          pre_sign_from: rpcFromOf(chain, loaded, env),
          owner_reads: rpcOriginOf(rpcUrlFor(chain, loaded.file, ownerEnv)),
          owner_reads_from: rpcFromOf(chain, loaded, ownerEnv),
        },
      ];
    } catch (error) {
      if (error instanceof ChainReadError) return [];
      throw error;
    }
  });
}

/**
 * Said once when the owner's RPC is a public endpoint on some chain: the
 * owner-only reads go there, the wallet's address with them when a cap is checked. Null otherwise.
 */
function ownerRpcNote(lines: readonly RpcReadsLine[], policyPath: string): string | null {
  const open = lines.filter((line) => line.owner_reads_from === 'public');
  if (open.length === 0) return null;
  const where = open.map((line) => `${line.owner_reads} on ${line.chain}`).join(' and ');
  return (
    "the owner-only reads (the finalized slot before each Solana signature, and the wallet's " +
    `history when a cap is checked) go to the public endpoint ${where}, and this wallet's address ` +
    "is sent there when a cap is checked: naming a private RPC in the policy's rpc field " +
    `(solana.rpc, when set, comes first) is the wallet owner's step, in ${policyPath}, and the ` +
    "policy file is the wallet owner's to change"
  );
}

/** `status`; every failure but the chain's is the contract's failure line. */
export async function status(ctx: StatusContext): Promise<Outcome<StatusAnswer>> {
  try {
    const loaded = ctx.policy();
    const window = ctx.window({
      perCall: loaded.caps.perTxUsdc,
      perDay: loaded.caps.perDayUsdc,
      selfFeeLamportsPerDay: selfFeeAllowance(loaded.file),
      solPerDayLamports: BigInt(loaded.file.solana.sol_per_day_lamports),
    });
    await sweepFor(ctx, loaded);
    const rails = ctx.rails.listRails();
    const solana = ctx.vault.active('solana');
    const envKey = ctx.envKey?.();
    const evm = envKey === undefined ? ctx.vault.active('evm') : undefined;

    const rpc = await rpcInForce(ctx, loaded, solana !== undefined);
    const reads = rpcReads(loaded, ctx.env, ctx.ownerEnv ?? ctx.env);
    const wallets: StatusWallet[] = [
      solana === undefined
        ? noWallet('solana')
        : {
            ...vaultWallet(ctx, solana),
            ...(await balancesOf(ctx, loaded, rpc, solana.address)),
          },
      envKey !== undefined
        ? {
            family: 'evm',
            wallet: envKey.name,
            address: envKey.address,
            ...tierLine('env-key'),
            unlock_source: unlockSourceOf('env-key', ctx),
            balances: [],
            backup: null,
          }
        : evm === undefined
          ? noWallet('evm')
          : { ...vaultWallet(ctx, evm), balances: [] },
    ];

    const balanceBound = [
      ...new Set(
        wallets.flatMap((w) => (w.hijack_bound === 'balance' && w.tier !== null ? [w.tier] : [])),
      ),
    ];
    const caps: StatusAnswer['caps'] = {
      ...capsLine(loaded),
      // No limit is null, never a number; the window still counts every spend.
      left_today_usdc: unitsOrNull(window.left()),
      self_fee_lamports_per_day: unitsOrNull(selfFeeAllowance(loaded.file)),
      self_fee_left_lamports: unitsOrNull(window.lamportsLeft()),
      sol_cap_lamports: String(loaded.file.solana.sol_cap_lamports),
      sol_per_day_lamports: String(loaded.file.solana.sol_per_day_lamports),
      sol_left_lamports: window.solLeft().toString(),
      mint_caps: loaded.file.solana.mint_caps,
    };
    return {
      ok: true,
      home: ctx.home,
      wallets,
      rpc_note: rpc.kind === 'env' ? rpc.note : null,
      rpc_reads: reads,
      owner_rpc_note: ownerRpcNote(reads, loaded.path),
      caps,
      rails,
      policy_path: loaded.path,
      note: balanceBound.length === 0 ? null : balanceBoundNote(balanceBound, loaded.path),
      ...keyCopies(ctx),
    };
  } catch (error) {
    return failureOf(error);
  }
}

/** The lapsed-spend sweep before the window is read; whatever fails, nothing is freed and status goes on. */
async function sweepFor(ctx: StatusContext, loaded: LoadedPolicy): Promise<void> {
  if (ctx.lapse === undefined) return;
  let sweep: LapseSweep;
  try {
    sweep = ctx.lapse(loaded);
  } catch {
    return;
  }
  await sweepLapsed(sweep);
}

function noWallet(family: ChainFamily): StatusWallet {
  return {
    family,
    wallet: null,
    address: null,
    tier: null,
    hijack_bound: null,
    unlock_source: null,
    balances: [],
    backup: null,
  };
}

function vaultWallet(ctx: StatusContext, envelope: VaultEnvelope): Omit<StatusWallet, 'balances'> {
  let backup: string;
  try {
    backup = backupLine(envelope.name, ctx.vault.copiesOf(envelope.name));
  } catch (error) {
    if (!(error instanceof WalletError)) throw error;
    backup = `where else this key is cannot be told: ${error.message}`;
  }
  return {
    family: envelope.family,
    wallet: envelope.name,
    address: envelope.address,
    ...tierLine(envelope.unlock),
    unlock_source: unlockSourceOf(envelope.unlock, ctx),
    backup,
  };
}

/** How a copy of a wallet's key is made: the owner's act, at a terminal. */
function exportHint(name: string): string {
  return `the wallet's owner makes one at a terminal with agentpay wallet export --name ${name} --out <file>`;
}

/** The plaintext copy on record while its file is there, else null. */
function plaintextOf(copies: KeyCopies | undefined): string | null {
  const kept = copies?.kept_source ?? null;
  return kept !== null && existsSync(kept) ? kept : null;
}

/**
 * Where else a wallet's key is, as `status` says it: the plaintext copy kept (a migrated
 * `<name>.key`, or an import's source) while it is still there, with the owner's verb that retires
 * it, and the latest export; else that no other copy exists.
 */
export function backupLine(name: string, copies: KeyCopies | undefined): string {
  const said: string[] = [];
  const plaintext = plaintextOf(copies);
  if (plaintext !== null) {
    const what =
      copies?.made === 'migrated'
        ? 'the key file an earlier agentpay wrote, kept when it was sealed'
        : 'kept at import';
    said.push(
      `a plaintext copy of this key is still at ${plaintext} (${what}): whoever reads that file ` +
        "holds the wallet; the wallet's owner retires it at a terminal with agentpay wallet " +
        `retire-source --name ${name}`,
    );
  }
  const last = copies?.exports[copies.exports.length - 1];
  if (last !== undefined) {
    const gone = existsSync(last.path) ? '' : ' (no file is there now)';
    said.push(
      `exported to ${last.path} at ${last.at}${gone}: whoever holds that file holds the wallet`,
    );
  }
  if (said.length > 0) return said.join('; ');
  if (copies === undefined) {
    return `no copy of this key is recorded outside the vault; ${exportHint(name)}`;
  }
  return (
    'no other copy of this key exists: if the vault file or its unlock secret is lost, so is the ' +
    `wallet; ${exportHint(name)}`
  );
}

/**
 * `key_copies`: where each wallet in the vault has its key, then each `<name>.key` that could not
 * be sealed. A vault that cannot be listed leaves its wallets out and says why; nothing here
 * throws a `WalletError`.
 */
function keyCopies(ctx: StatusContext): Pick<StatusAnswer, 'key_copies' | 'key_copies_error'> {
  const unread: KeyCopiesLine[] = ctx.vault.legacyUnread.map((issue) => ({
    wallet: issue.wallet,
    address: null,
    sealed: null,
    plaintext: issue.path,
    exported: null,
    unread: issue.why,
    says:
      `${issue.path}, a key file an earlier agentpay wrote, could not be sealed and is kept as it ` +
      `was: ${issue.why}`,
  }));
  let wallets: ReturnType<Vault['list']>;
  try {
    wallets = ctx.vault.list();
  } catch (error) {
    if (!(error instanceof WalletError)) throw error;
    return { key_copies: unread, key_copies_error: error.message };
  }
  return {
    key_copies: [...wallets.map((w) => copiesLine(ctx, w.name, w.address)), ...unread],
  };
}

/** One vault wallet's `key_copies` line. */
function copiesLine(ctx: StatusContext, name: string, address: string): KeyCopiesLine {
  const sealed = vaultPath(ctx.home, name);
  let copies: KeyCopies | undefined;
  try {
    copies = ctx.vault.copiesOf(name);
  } catch (error) {
    if (!(error instanceof WalletError)) throw error;
    return {
      wallet: name,
      address,
      sealed,
      plaintext: null,
      exported: null,
      unread: null,
      says: `sealed at ${sealed}; where else this key is cannot be told: ${error.message}`,
    };
  }
  const last = copies?.exports[copies.exports.length - 1];
  return {
    wallet: name,
    address,
    sealed,
    plaintext: plaintextOf(copies),
    exported:
      last === undefined ? null : { path: last.path, at: last.at, present: existsSync(last.path) },
    unread: null,
    says: `sealed at ${sealed}; ${backupLine(name, copies)}`,
  };
}

/** The RPC each chain is read from: one URL from the variable for every chain, or each chain's own. */
type RpcInForce =
  | {
      kind: 'env';
      url: string;
      origin: string;
      chain: string | null;
      why: string | null;
      note: string;
    }
  | { kind: 'per-chain' };

/** `AGENTPAY_SOLANA_RPC_URL` and the chain it serves, asked only when there are balances to read. */
async function rpcInForce(
  ctx: StatusContext,
  loaded: LoadedPolicy,
  ask: boolean,
): Promise<RpcInForce> {
  const raw = ctx.env[RPC_ENV]?.trim();
  if (raw === undefined || raw === '') return { kind: 'per-chain' };
  const origin = rpcOriginOf(raw);
  const head = `${RPC_ENV} is set: ${origin} serves every Solana chain, and the policy's solana.rpc and rpc are not read for the pre-sign checks`;
  let url: string;
  try {
    url = rpcUrlFor(SOLANA_MAINNET, loaded.file, ctx.env);
  } catch (error) {
    const why = error instanceof ChainReadError ? error.message : `${RPC_ENV} is not usable`;
    return { kind: 'env', url: raw, origin, chain: null, why, note: `${head}; ${why}` };
  }
  if (!ask) return { kind: 'env', url, origin, chain: null, why: null, note: head };
  try {
    const chain = await ctx.servedChain(url);
    if (resolveChain(chain)?.family !== 'solana') {
      throw new ChainReadError('malformed', 'getGenesisHash', `${chain} is not a Solana chain`);
    }
    return { kind: 'env', url, origin, chain, why: null, note: `${head}; it serves ${chain}` };
  } catch (error) {
    const why = `it did not say which chain it serves (${
      error instanceof ChainReadError ? error.message : 'getGenesisHash failed'
    })`;
    return { kind: 'env', url, origin, chain: null, why, note: `${head}; ${why}` };
  }
}

/**
 * Where a chain's RPC URL under `env` comes from, the order `rpcUrlFor` takes them in: the
 * variable; the policy (`solana.rpc`, else the first URL of `rpc`); the public endpoint. The
 * service's readers tell each RPC call's `wallet.op` row the same, so the two never disagree.
 */
export function rpcFromOf(chain: string, loaded: LoadedPolicy, env: Env): RpcFrom {
  if (solanaRpcOverride(env) !== undefined) return RPC_ENV;
  const id = resolveChain(chain)?.id ?? chain;
  const own = loaded.file.solana.rpc[id]?.trim();
  const listed = loaded.file.rpc?.[id]?.some((url) => url.trim() !== '') ?? false;
  return own || listed ? 'policy' : 'public';
}

/**
 * The SOL and USDC of `address` on each of `balanceChains` (or, with `AGENTPAY_SOLANA_RPC_URL`,
 * on the one chain it serves), read together. A chain that does not answer is left out and named
 * in `balances_error`; nothing here throws.
 */
async function balancesOf(
  ctx: StatusContext,
  loaded: LoadedPolicy,
  rpc: RpcInForce,
  address: string,
): Promise<Pick<StatusWallet, 'balances' | 'balances_error'>> {
  if (rpc.kind === 'env' && rpc.chain === null) {
    return { balances: [], balances_error: `${RPC_ENV} (${rpc.origin}): ${rpc.why ?? 'not read'}` };
  }
  const chains = rpc.kind === 'env' && rpc.chain !== null ? [rpc.chain] : balanceChains(loaded);
  const read = await Promise.all(
    chains.map(async (chain): Promise<{ lines: BalanceLine[] } | { error: string }> => {
      let source: { rpc: string; rpc_from: RpcFrom } = { rpc: '', rpc_from: 'public' };
      try {
        source =
          rpc.kind === 'env'
            ? { rpc: rpc.origin, rpc_from: RPC_ENV }
            : {
                rpc: rpcOriginOf(rpcUrlFor(chain, loaded.file, ctx.env)),
                rpc_from: rpcFromOf(chain, loaded, ctx.env),
              };
        const reader = ctx.reader(chain, loaded);
        const held = await walletBalances(reader, address, resolveChain(chain)?.usdcMint ?? null);
        const lines: BalanceLine[] = [
          { chain, asset: 'SOL', amount: held.lamports.toString(), ...source },
        ];
        if (held.usdc !== null) {
          lines.push({ chain, asset: 'USDC', amount: held.usdc.toString(), ...source });
        }
        return { lines };
      } catch (error) {
        const why =
          error instanceof ChainReadError ? error.message : 'the balances could not be read';
        const from = source.rpc === '' ? '' : ` (${source.rpc})`;
        return { error: `${chain}${from}: ${why}` };
      }
    }),
  );
  const balances = read.flatMap((r) => ('lines' in r ? r.lines : []));
  const errors = read.flatMap((r) => ('error' in r ? [r.error] : []));
  return errors.length === 0 ? { balances } : { balances, balances_error: errors.join('; ') };
}
