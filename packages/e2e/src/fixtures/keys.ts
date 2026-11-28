// Fresh keys for every run: a `generatePrivateKey()` per role, never an anvil dev account (those
// carry a real-mainnet 7702 delegation on Base). Each role is checked blank at FORK_BLOCK (no
// code, nonce 0) and the set is kept in `<run>/keys.json`, mode 0600, for this run only.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, FORK_BLOCK } from '@agentpay/core';
import { type Address, type Hex, isAddressEqual, type PublicClient } from 'viem';
import {
  generatePrivateKey,
  mnemonicToAccount,
  type PrivateKeyAccount,
  privateKeyToAccount,
} from 'viem/accounts';
import { currentSurface } from '../lib/env.ts';

export const KEYS_FILE = 'keys.json';

/**
 * A payer; B third-party payee and its executor; TREASURY EZO's receiver (address only); AUTH
 * EZO's receiverAuthorizer and relayer; C a neutral exit relayer; FEE EZO's fee wallet, held at 0.
 */
export const ROLE_NAMES = ['A', 'B', 'TREASURY', 'AUTH', 'C', 'FEE'] as const;
export type RoleName = (typeof ROLE_NAMES)[number];
export type Roles = Record<RoleName, PrivateKeyAccount>;

/** The public Foundry/Anvil test mnemonic (`test test … junk`). */
export const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';

let devAccounts: readonly Address[] | null = null;

/** Anvil's 10 default dev accounts (mnemonic indices 0–9). */
export function anvilDevAccounts(): readonly Address[] {
  devAccounts ??= Array.from(
    { length: 10 },
    (_, i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).address,
  );
  return devAccounts;
}

export interface KeySet {
  surface: string | null;
  createdAt: string;
  roles: Record<RoleName, { address: Address; privateKey: Hex }>;
}

export interface KeysDoc {
  chainId: number;
  forkBlock: string;
  sets: KeySet[];
}

export interface FreshRolesOptions {
  run: string;
  /** The fork: each role's code and nonce are read at FORK_BLOCK. */
  client: Pick<PublicClient, 'getCode' | 'getTransactionCount'>;
  /** Defaults to viem's `generatePrivateKey`. */
  generate?: () => Hex;
}

/**
 * Six fresh local accounts, one per role. Throws when a key is an anvil dev account or repeats,
 * or when a role already has code or a nonce at FORK_BLOCK; otherwise appends the set to
 * `<run>/keys.json` (0600) and returns it.
 */
export async function freshRoles(opts: FreshRolesOptions): Promise<Roles> {
  const generate = opts.generate ?? generatePrivateKey;
  const keys = {} as Record<RoleName, Hex>;
  const roles = {} as Roles;
  for (const role of ROLE_NAMES) {
    keys[role] = generate();
    roles[role] = privateKeyToAccount(keys[role]);
  }

  const dev = anvilDevAccounts();
  for (const role of ROLE_NAMES) {
    const { address } = roles[role];
    const index = dev.findIndex((d) => isAddressEqual(d, address));
    if (index >= 0) {
      throw new Error(`role ${role} ${address} is anvil dev account ${index}: fresh keys only`);
    }
    const twin = ROLE_NAMES.find((r) => r !== role && isAddressEqual(roles[r].address, address));
    if (twin) throw new Error(`roles ${role} and ${twin} share the address ${address}`);
  }

  // One read at a time: anvil 1.7.1, once its head is past FORK_BLOCK, deadlocks on a burst of
  // concurrent reads pinned to FORK_BLOCK (12 hang every later request; 4 get through).
  for (const role of ROLE_NAMES) {
    const { address } = roles[role];
    const code = await opts.client.getCode({ address, blockNumber: FORK_BLOCK });
    if (code !== undefined && code !== '0x') {
      throw new Error(`role ${role} ${address} has code ${code} at FORK_BLOCK ${FORK_BLOCK}`);
    }
    const nonce = await opts.client.getTransactionCount({ address, blockNumber: FORK_BLOCK });
    if (nonce !== 0) {
      throw new Error(`role ${role} ${address} has nonce ${nonce} at FORK_BLOCK ${FORK_BLOCK}`);
    }
  }

  const set = {} as KeySet['roles'];
  for (const role of ROLE_NAMES)
    set[role] = { address: roles[role].address, privateKey: keys[role] };
  writeKeys(opts.run, {
    surface: currentSurface(),
    createdAt: new Date().toISOString(),
    roles: set,
  });
  return roles;
}

export function readKeys(run: string): KeysDoc | null {
  const file = join(run, KEYS_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as KeysDoc;
}

/** Append a set: several surfaces share one run dir, and txs.json names addresses from each. */
function writeKeys(run: string, set: KeySet): void {
  const file = join(run, KEYS_FILE);
  const doc = readKeys(run) ?? { chainId: BASE.id, forkBlock: FORK_BLOCK.toString(), sets: [] };
  doc.sets.push(set);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
