// The validator's genesis accounts, written as `--account <address> <file>` JSON dumps: a
// 6-decimal mint (82 bytes, no mint or freeze authority, so its supply is fixed at genesis), one
// funded associated token account (165 bytes) per holder, and plain system accounts holding SOL.
// Built from keys made for the run with the token program's own codecs: no CLI, no remote fetch,
// no transaction, so every balance exists at slot 0 at an address known before boot.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, generateKeyPairSigner, none } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  AccountState,
  findAssociatedTokenPda,
  getMintEncoder,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import type { SolanaRoles } from './solana-keys.ts';

/** Run-dir subdirectory holding one JSON dump per genesis account. */
export const GENESIS_DIR = 'solana-genesis';
export const MINT_SIZE = 82;
export const TOKEN_ACCOUNT_SIZE = 165;
export const GENESIS_DECIMALS = 6;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** What each fee-paying role holds at genesis. */
export const SPONSOR_LAMPORTS: bigint = 100n * LAMPORTS_PER_SOL;
/** The PAYER's USDC at genesis: 1 000 USDC in base units. */
export const PAYER_USDC = 1_000_000_000n;

/**
 * The rent-exempt minimum on Agave 3.1.10: `(128 + size) × 3480 × 2` lamports (128 bytes of
 * account overhead, 3480 lamports per byte-year, two years). 82 → 1 461 600, 165 → 2 039 280.
 * This is the LOCAL solana-test-validator's genesis rent (6 960 lamports a byte), and the genesis
 * accounts must hold the validator's own figure. Mainnet and devnet read 5 080 a byte on
 * 2026-11-24 (165 → 1 488 440); agentpay itself reads rent from the chain, never from here.
 */
export function rentExemptLamports(size: number): bigint {
  return BigInt((128 + size) * 3480 * 2);
}

export const MINT_RENT: bigint = rentExemptLamports(MINT_SIZE);
export const TOKEN_ACCOUNT_RENT: bigint = rentExemptLamports(TOKEN_ACCOUNT_SIZE);

export interface GenesisSpec {
  /** Each holder's balance in base units: its associated token account, funded at genesis. */
  tokens: readonly { owner: Address; amount: bigint }[];
  /** System accounts holding SOL at genesis. An address left out holds no lamports at all. */
  lamports: readonly { address: Address; lamports: bigint }[];
  /** Default 6. */
  decimals?: number;
  /** Default a fresh address made for the run. */
  mint?: Address;
}

export interface GenesisAccount {
  /** What the account is, for the dump's file name and error messages: `mint`, `ata-<owner>`. */
  label: string;
  address: Address;
  owner: Address;
  lamports: bigint;
  data: Uint8Array;
}

export interface SolanaGenesis {
  mint: Address;
  decimals: number;
  /** The mint's fixed supply: the sum of every holder's balance. */
  supply: bigint;
  /** Holder address → its associated token account for the mint. */
  tokenAccounts: Record<string, Address>;
  /** Holder address → its balance in base units. */
  balances: Record<string, bigint>;
  accounts: GenesisAccount[];
}

/** The 82-byte mint: initialized, no mint authority, no freeze authority. */
export function mintAccountData(supply: bigint, decimals: number): Uint8Array {
  return new Uint8Array(
    getMintEncoder().encode({
      mintAuthority: none(),
      supply,
      decimals,
      isInitialized: true,
      freezeAuthority: none(),
    }),
  );
}

/** The 165-byte token account: initialized, no delegate, no close authority, not native. */
export function tokenAccountData(mint: Address, owner: Address, amount: bigint): Uint8Array {
  return new Uint8Array(
    getTokenEncoder().encode({
      mint,
      owner,
      amount,
      delegate: none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: 0n,
      closeAuthority: none(),
    }),
  );
}

/** The holder's associated token account for `mint` under the legacy token program. */
export async function associatedTokenAddress(owner: Address, mint: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** Every account of `spec`: the mint, then each holder's token account, then each SOL holder. */
export async function buildGenesis(spec: GenesisSpec): Promise<SolanaGenesis> {
  const decimals = spec.decimals ?? GENESIS_DECIMALS;
  const mint = spec.mint ?? (await generateKeyPairSigner()).address;
  const seen = new Set<string>([mint]);
  const claim = (address: Address, what: string): void => {
    if (seen.has(address)) throw new Error(`genesis names ${address} twice (${what})`);
    seen.add(address);
  };
  let supply = 0n;
  const tokenAccounts: Record<string, Address> = {};
  const balances: Record<string, bigint> = {};
  const holders: GenesisAccount[] = [];
  for (const { owner, amount } of spec.tokens) {
    if (amount < 0n) throw new Error(`genesis token balance of ${owner} is negative`);
    if (owner in tokenAccounts) throw new Error(`genesis names token holder ${owner} twice`);
    const ata = await associatedTokenAddress(owner, mint);
    claim(ata, `token account of ${owner}`);
    tokenAccounts[owner] = ata;
    balances[owner] = amount;
    supply += amount;
    holders.push({
      label: `ata-${owner}`,
      address: ata,
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      data: tokenAccountData(mint, owner, amount),
    });
  }
  const sol: GenesisAccount[] = [];
  for (const { address, lamports } of spec.lamports) {
    if (lamports <= 0n) throw new Error(`genesis lamports of ${address} must be positive`);
    claim(address, 'system account');
    sol.push({
      label: `sol-${address}`,
      address,
      owner: SYSTEM_PROGRAM_ADDRESS,
      lamports,
      data: new Uint8Array(0),
    });
  }
  const mintAccount: GenesisAccount = {
    label: 'mint',
    address: mint,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: MINT_RENT,
    data: mintAccountData(supply, decimals),
  };
  return {
    mint,
    decimals,
    supply,
    tokenAccounts,
    balances,
    accounts: [mintAccount, ...holders, ...sol],
  };
}

/**
 * The run's default genesis: the PAYER holds 1 000 USDC and no lamports; SPONSOR, HOUSE and
 * RELAY hold 100 SOL each; PAYEE and OWNER hold nothing (a payee's token account is the payer's
 * or sponsor's to create).
 */
export function defaultGenesisSpec(roles: SolanaRoles): GenesisSpec {
  return {
    tokens: [{ owner: roles.PAYER.address, amount: PAYER_USDC }],
    lamports: [roles.SPONSOR, roles.HOUSE, roles.RELAY].map((r) => ({
      address: r.address,
      lamports: SPONSOR_LAMPORTS,
    })),
  };
}

/** The dump `solana-test-validator --account` reads (the `solana account --output json` shape). */
export function accountDump(account: GenesisAccount): unknown {
  if (account.lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`genesis lamports of ${account.address} exceed a JSON-safe integer`);
  }
  return {
    pubkey: account.address,
    account: {
      lamports: Number(account.lamports),
      data: [Buffer.from(account.data).toString('base64'), 'base64'],
      owner: account.owner,
      executable: false,
      rentEpoch: 0,
      space: account.data.length,
    },
  };
}

/**
 * Write one dump per account under `dir` (created) and return the validator's flags:
 * `--account <address> <file>` for each, in genesis order.
 */
export function writeGenesis(dir: string, genesis: SolanaGenesis): string[] {
  mkdirSync(dir, { recursive: true });
  const args: string[] = [];
  for (const account of genesis.accounts) {
    const file = join(dir, `${account.label}.json`);
    writeFileSync(file, `${JSON.stringify(accountDump(account), null, 2)}\n`);
    args.push('--account', account.address, file);
  }
  return args;
}
