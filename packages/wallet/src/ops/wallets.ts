import { randomBytes } from 'node:crypto';
import type { ChainFamily, WalletNewAnswer } from '@agentpay/solana/contract';
import { base58Decode, encodingsOf, zero } from '@agentpay/solana/keys';
import { hexToBytes } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import {
  failureOf,
  type Outcome,
  type PolicyShowAnswer,
  type RailsAddAnswer,
  type RailsAddInput,
  type RailsListAnswer,
  type RailsListInput,
  type SelfFeeLine,
  type WalletDiscoverAnswer,
  type WalletDiscoverInput,
  WalletError,
  type WalletImportAnswer,
  type WalletImportInput,
  type WalletListAnswer,
  type WalletNewInput,
  type WalletUseAnswer,
  type WalletUseInput,
} from '../api.ts';
import { vaultPath } from '../envelope.ts';
import { defaultWalletName, discover, importWallet } from '../import.ts';
import {
  ensurePolicy,
  firstPolicyWithRpc,
  type LoadedPolicy,
  OWNER_CHANGES,
  policyPath,
  releaseFirstPolicy,
  selfFeeAllowance,
} from '../policy.ts';
import type { RailsStore } from '../rails-store.ts';
import { type Env, tierOf } from '../unlock.ts';
import { addressOf, type Vault } from '../vault.ts';
import { chainOf } from './address.ts';
import { capsLine, rpcReads } from './status.ts';

/**
 * The wallet verbs beside the contract's: `wallet new|import|discover|list|use`,
 * `policy show`, `rails add|list`. None prompts and none answers or throws with key material.
 *
 * `wallet new` makes a fresh key (32 random bytes for Solana, viem's for EVM), seals it under the
 * unlock order (no TTY needed), puts the first of its family in use and writes the default policy
 * when there is none: one that names no `caps`, so it never clips a budget already set.
 * `wallet import` seals a key from a file (`importWallet`) and answers the self-paid
 * fee allowance in force for a Solana wallet: every Solana wallet may pay its own network fees,
 * whatever it holds, with no daily limit unless the owner wrote one, so the import
 * changes no policy field.
 *
 * `--rpc` at `wallet new` and `wallet import` names RPC URLs for the chain
 * being set up, written into the home's FIRST policy (`rpc[chain]`, and the first as `solana.rpc`
 * for a Solana chain): whoever makes the wallet is its first owner. The file is reserved by one
 * exclusive create before any key is made, and taken back if the key is then not made. Once a
 * policy file exists only the owner changes them, so `--rpc` is then `USAGE` and nothing is made.
 */

export interface WalletsContext {
  /** `AGENTPAY_HOME`. */
  home: string;
  env: Env;
  /** The user's home directory (`HOME`), where `wallet discover` looks. */
  userHome: string;
  vault: Vault;
  rails: Pick<RailsStore, 'addRails' | 'listRails'>;
  /** The policy in force (`loadPolicy(home, env)`). */
  policy: () => LoadedPolicy;
  /** What a relative path and `discover`'s `./makefun-keypair.json` resolve against. */
  cwd: () => string;
  /**
   * The environment the owner-only reads take their RPC from, as
   * `policy show` names it: none for a `caller`; default `env`.
   */
  ownerEnv?: Env;
}

/** Runs a verb, answering any throw as the contract's failure line. */
async function answer<T>(task: () => T | Promise<T>): Promise<Outcome<T>> {
  try {
    return await task();
  } catch (error) {
    return failureOf(error);
  }
}

/** A fresh secret key of the family: an Ed25519 seed, or a secp256k1 private key from viem. */
function freshKey(family: ChainFamily): Uint8Array {
  if (family === 'solana') {
    const bytes = randomBytes(32);
    const key = new Uint8Array(bytes);
    bytes.fill(0);
    return key;
  }
  return hexToBytes(generatePrivateKey());
}

/** The key's text encodings, fingerprinted at seal so a scan finds the key without unlocking. */
function encodingsFor(family: ChainFamily, key: Uint8Array, address: string): string[] {
  if (family === 'solana') return encodingsOf(key, base58Decode(address)).map((e) => e.text);
  const hex = Buffer.from(key).toString('hex');
  const upper = hex.toUpperCase();
  return [`0x${hex}`, hex, `0x${upper}`, upper];
}

/**
 * A name with the form of a key or an address: 64 hex characters (an EVM key, a Solana seed), or
 * 32 or more base58 characters (a Solana key or address). `WALLET_NAME` takes either, and a wallet
 * so named would put the text in a file name and on every answer.
 */
const KEY_SHAPED_NAME = /^(?:[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,})$/;

/**
 * Refuses a `--name` that looks like a key (`USAGE`), saying what a name is and never repeating the
 * value given: an agent that typed a key there must not see it printed back.
 */
function checkNotKeyShaped(name: string | undefined): void {
  if (name !== undefined && KEY_SHAPED_NAME.test(name)) {
    throw new WalletError(
      'USAGE',
      '--name takes a wallet name, and the value given has the form of a key or an address (64 ' +
        'hex characters, or 32 or more base58 characters): choose a name such as payer',
    );
  }
}

/**
 * Reserves the home's first policy with the RPCs `rpc` names on `chain` (CAIP-2), BEFORE any key
 * is made: one exclusive create of the policy file. A policy file already there,
 * or one that wins the race to it, is `USAGE` with nothing made: its `rpc` field is the wallet
 * owner's to change. Answers what takes the reservation back when the key is then not made, or
 * undefined for no `--rpc`. No refusal repeats a URL given.
 */
function reserveFirstPolicy(
  home: string,
  chain: string,
  rpc: readonly string[] | undefined,
): (() => void) | undefined {
  if (rpc === undefined || rpc.length === 0) return undefined;
  const first = firstPolicyWithRpc(chain, rpc);
  if (!ensurePolicy(home, first)) {
    throw new WalletError(
      'USAGE',
      `--rpc is refused: it writes only a wallet home's first policy, and ${policyPath(home)} ` +
        `exists. The RPCs this wallet reads are its rpc field (and solana.rpc), and ` +
        `${OWNER_CHANGES}. Nothing was made`,
    );
  }
  return () => {
    releaseFirstPolicy(home, first);
  };
}

/** Runs `make`; when it throws, takes a reserved first policy back before the throw goes on. */
async function withReservation<T>(
  release: (() => void) | undefined,
  make: () => Promise<T>,
): Promise<T> {
  try {
    return await make();
  } catch (error) {
    release?.();
    throw error;
  }
}

/** Puts `name` in use when its family has no wallet in use; a broken `active` file is left. */
function useIfFirst(vault: Vault, family: ChainFamily, name: string): void {
  try {
    if (vault.active(family) === undefined) vault.use(name);
  } catch (error) {
    // A broken `active` file is for `wallet use` to fix; the wallet is sealed either way.
    if (!(error instanceof WalletError)) throw error;
  }
}

/**
 * `wallet new --chain C [--name N] [--rpc URL]...`: the contract's line `{ok, address, wallet,
 * chain, tier}`. The name defaults to the family, then `<family>-2`, `-3`. A second wallet of a
 * family does not replace the one in use. `--rpc` writes the home's first policy (see above).
 */
export function walletNew(
  ctx: WalletsContext,
  input: WalletNewInput,
): Promise<Outcome<WalletNewAnswer>> {
  return answer(async () => {
    const chain = chainOf(input.chain);
    checkNotKeyShaped(input.name);
    const release = reserveFirstPolicy(ctx.home, chain.id, input.rpc);
    const envelope = await withReservation(release, async () => {
      const name = input.name ?? defaultWalletName(ctx.vault, chain.family);
      // Refuses a name that is not a `WALLET_NAME` before a key is made.
      vaultPath(ctx.home, name);
      const key = freshKey(chain.family);
      let encodings: string[] = [];
      try {
        encodings = encodingsFor(chain.family, key, addressOf(chain.family, key));
        return await ctx.vault.seal({ name, family: chain.family, key, encodings });
      } finally {
        zero(key);
        encodings.length = 0;
      }
    });
    useIfFirst(ctx.vault, chain.family, envelope.name);
    ensurePolicy(ctx.home);
    return {
      ok: true,
      address: envelope.address,
      wallet: envelope.name,
      chain: chain.id,
      tier: tierOf(envelope.unlock),
    };
  });
}

/** The self-paid fee allowance of the policy in force: null where the owner wrote none. */
export function selfFeeLine(loaded: LoadedPolicy): SelfFeeLine {
  const allowance = selfFeeAllowance(loaded.file);
  return {
    self_fee_lamports_per_day: allowance === null ? null : allowance.toString(),
    sol_cap_lamports: String(loaded.file.solana.sol_cap_lamports),
    sol_per_day_lamports: String(loaded.file.solana.sol_per_day_lamports),
    policy_path: loaded.path,
  };
}

/**
 * `wallet import --file P [--name N] [--chain C] [--retire-source | --keep-source] [--rpc URL]...`.
 * Writes the default policy when there is none, or with `--rpc` (which needs `--chain`) the first
 * policy it names. Once the key is sealed the import answers ok: `self_fee` is null for an EVM
 * wallet, and when the policy cannot be read (`status` names why).
 */
export function walletImport(
  ctx: WalletsContext,
  input: WalletImportInput,
): Promise<Outcome<WalletImportAnswer>> {
  return answer(async () => {
    checkNotKeyShaped(input.name);
    const { rpc, ...importing } = input;
    let release: (() => void) | undefined;
    if (rpc !== undefined && rpc.length > 0) {
      if (input.chain === undefined) {
        throw new WalletError(
          'USAGE',
          '--rpc names an RPC for the chain being set up: give --chain with it',
        );
      }
      release = reserveFirstPolicy(ctx.home, chainOf(input.chain).id, rpc);
    }
    const imported = await withReservation(release, () =>
      importWallet({ ...importing, vault: ctx.vault, cwd: ctx.cwd() }),
    );
    let selfFee: SelfFeeLine | null = null;
    if (imported.family === 'solana') {
      try {
        ensurePolicy(ctx.home);
        selfFee = selfFeeLine(ctx.policy());
      } catch (error) {
        if (!(error instanceof WalletError)) throw error;
      }
    }
    return { ...imported, self_fee: selfFee };
  });
}

/** `wallet discover`: the key files Make.fun and the Solana CLI leave, by address only. */
export function walletDiscover(
  ctx: WalletsContext,
  input: WalletDiscoverInput = {},
): Promise<Outcome<WalletDiscoverAnswer>> {
  return answer(() =>
    discover({ home: ctx.userHome, env: ctx.env, cwd: input.cwd ?? ctx.cwd(), vault: ctx.vault }),
  );
}

/** `wallet list`, without unlocking. */
export function walletList(ctx: WalletsContext): Promise<Outcome<WalletListAnswer>> {
  return answer(() => ({ ok: true as const, wallets: ctx.vault.list() }));
}

/** `wallet use <name or address>`: refused for a retired wallet. */
export function walletUse(
  ctx: WalletsContext,
  input: WalletUseInput,
): Promise<Outcome<WalletUseAnswer>> {
  return answer(() => {
    const envelope = ctx.vault.use(input.name);
    return {
      ok: true as const,
      wallet: envelope.name,
      family: envelope.family,
      address: envelope.address,
    };
  });
}

/**
 * `policy show`: the file (or the defaults in force) and its path, with the caps after narrowing
 * and who set them (`caps.caps_from`), and which RPC each kind of read uses per
 * Solana chain, by origin (`rpc_reads`).
 */
export function policyShow(
  ctx: Pick<WalletsContext, 'policy' | 'ownerEnv'> & { env?: Env },
): Promise<Outcome<PolicyShowAnswer>> {
  return answer(() => {
    const loaded = ctx.policy();
    const env = ctx.env ?? {};
    return {
      ok: true as const,
      path: loaded.path,
      exists: loaded.exists,
      policy: loaded.file,
      caps: capsLine(loaded),
      rpc_reads: rpcReads(loaded, env, ctx.ownerEnv ?? env),
    };
  });
}

/**
 * `rails add <origin or file>`: a pin or an update only the owner may lift answers exit 5
 * `rails_needs_owner`, naming the policy field that lifts it (`rails.publishers`, `rails.accept`).
 */
export function railsAdd(
  ctx: Pick<WalletsContext, 'rails'>,
  input: RailsAddInput,
): Promise<Outcome<RailsAddAnswer>> {
  return answer(() => ctx.rails.addRails(input.source));
}

/** `rails list [--chain C]`. */
export function railsList(
  ctx: Pick<WalletsContext, 'rails'>,
  input: RailsListInput = {},
): Promise<Outcome<RailsListAnswer>> {
  return answer(() => ({ ok: true as const, rails: ctx.rails.listRails(input.chain) }));
}
