// Fresh Solana keys for every validator run: 32 random seed bytes per role, never a key from the
// developer's ~/.config/solana or a fixture. The set is kept in `<run>/solana-keys.json`, mode
// 0600, apart from the EVM `keys.json`, for this run only; nothing here prints a seed.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Address,
  createKeyPairSignerFromPrivateKeyBytes,
  type KeyPairSigner,
} from '@solana/kit';
import { currentSurface } from '../lib/env.ts';
import { SOLANA_VERSION } from '../lib/validator-bin.ts';

export const SOLANA_KEYS_FILE = 'solana-keys.json';

/**
 * PAYER the agent's wallet: holds the run's USDC and 0 lamports, never a fee payer. SPONSOR the
 * x402 facilitator's fee payer. PAYEE a paid API's receiver. HOUSE a Make.fun-shaped house fee
 * payer. RELAY the relay's fee payer. OWNER the wallet's human owner.
 */
export const SOLANA_ROLE_NAMES = ['PAYER', 'SPONSOR', 'PAYEE', 'HOUSE', 'RELAY', 'OWNER'] as const;
export type SolanaRoleName = (typeof SOLANA_ROLE_NAMES)[number];
export type SolanaRoles = Record<SolanaRoleName, KeyPairSigner>;

/** The roles that pay fees for someone else: never an authority over the payer's tokens. */
export const SPONSOR_ROLES: readonly SolanaRoleName[] = ['SPONSOR', 'HOUSE', 'RELAY'];

export interface SolanaKeySet {
  surface: string | null;
  createdAt: string;
  /** Each role's address and its 32-byte Ed25519 seed as hex. */
  roles: Record<SolanaRoleName, { address: Address; seed: string }>;
}

export interface SolanaKeysDoc {
  cluster: 'solana-test-validator';
  version: string;
  sets: SolanaKeySet[];
}

export interface FreshSolanaRolesOptions {
  run: string;
  /** Defaults to 32 bytes from `crypto.randomBytes`. */
  generate?: () => Uint8Array;
  /** Default the AGENTPAY_E2E_SURFACE marker. */
  surface?: string | null;
}

/** A kit signer from a 32-byte seed (extractable: false, the key never leaves WebCrypto). */
export function signerFromSeed(seed: Uint8Array): Promise<KeyPairSigner> {
  if (seed.length !== 32) throw new Error(`a Solana seed is 32 bytes, got ${seed.length}`);
  return createKeyPairSignerFromPrivateKeyBytes(seed);
}

/**
 * Six fresh keys, one per role. Throws when two roles share an address; otherwise appends the set
 * to `<run>/solana-keys.json` (0600) and returns the signers.
 */
export async function freshSolanaRoles(opts: FreshSolanaRolesOptions): Promise<SolanaRoles> {
  const generate = opts.generate ?? (() => new Uint8Array(randomBytes(32)));
  const roles = {} as SolanaRoles;
  const set = {} as SolanaKeySet['roles'];
  for (const role of SOLANA_ROLE_NAMES) {
    const seed = generate();
    roles[role] = await signerFromSeed(seed);
    set[role] = { address: roles[role].address, seed: Buffer.from(seed).toString('hex') };
    seed.fill(0);
  }
  for (const role of SOLANA_ROLE_NAMES) {
    const twin = SOLANA_ROLE_NAMES.find(
      (r) => r !== role && roles[r].address === roles[role].address,
    );
    if (twin) throw new Error(`roles ${role} and ${twin} share the address ${roles[role].address}`);
  }
  writeSolanaKeys(opts.run, {
    surface: opts.surface === undefined ? currentSurface() : opts.surface,
    createdAt: new Date().toISOString(),
    roles: set,
  });
  return roles;
}

export function readSolanaKeys(run: string): SolanaKeysDoc | null {
  const file = join(run, SOLANA_KEYS_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as SolanaKeysDoc;
}

/** The signers of a set read back from `solana-keys.json`, each checked against its address. */
export async function rolesFromSet(set: SolanaKeySet): Promise<SolanaRoles> {
  const roles = {} as SolanaRoles;
  for (const role of SOLANA_ROLE_NAMES) {
    const seed = new Uint8Array(Buffer.from(set.roles[role].seed, 'hex'));
    roles[role] = await signerFromSeed(seed);
    seed.fill(0);
    if (roles[role].address !== set.roles[role].address) {
      throw new Error(`role ${role}: the stored seed does not derive ${set.roles[role].address}`);
    }
  }
  return roles;
}

/** Append a set: several validator surfaces share one run dir. */
function writeSolanaKeys(run: string, set: SolanaKeySet): void {
  const file = join(run, SOLANA_KEYS_FILE);
  const doc: SolanaKeysDoc = readSolanaKeys(run) ?? {
    cluster: 'solana-test-validator',
    version: SOLANA_VERSION,
    sets: [],
  };
  doc.sets.push(set);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
