import {
  type AddressAnswer,
  type ChainFamily,
  type ResolvedChain,
  resolveChain,
} from '@agentpay/solana/contract';
import { type AddressInput, failureOf, type Outcome, WalletError } from '../api.ts';
import type { VaultEnvelope } from '../envelope.ts';
import { tierOf } from '../unlock.ts';
import type { Vault } from '../vault.ts';

/**
 * `address [--wallet W] [--chain C]`: the wallet's address on a chain, read from
 * its vault file without unlocking. `--chain` is a Solana CAIP-2 id, bare `solana` (the default),
 * or an `eip155:<id>` for the EVM wallet; `--wallet` a name or an address, else the family's
 * wallet in use. A retired wallet still answers its address; `findAddress` says it is retired.
 */

/** What the address and sign verbs read of the vault. */
export type VaultReader = Pick<Vault, 'get' | 'active'>;

export interface AddressContext {
  vault: VaultReader;
}

/**
 * `--chain` to a chain this build serves; anything else is `CHAIN_UNSUPPORTED` (exit 2), naming
 * the flag and what it takes, never the value given (it may be anything).
 */
export function chainOf(chain: string): ResolvedChain {
  const resolved = resolveChain(chain);
  if (resolved === null) {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      '--chain takes solana, a solana:<genesis> CAIP-2 id or eip155:<id>, and the value given is ' +
        'not a chain this build serves',
    );
  }
  return resolved;
}

/**
 * The wallet a verb acts as: `wallet` (a name or an address) when given, else the family's wallet
 * in use. None is `NO_WALLET` (exit 3) naming the command that makes or picks one; a named wallet
 * of the other family is `CHAIN_UNSUPPORTED` (exit 2). A retired wallet is answered as it is: the
 * caller decides what it may still do.
 */
export function walletFor(
  vault: VaultReader,
  chain: ResolvedChain,
  wallet: string | undefined,
): VaultEnvelope {
  const family: ChainFamily = chain.family;
  if (wallet !== undefined) {
    const envelope = vault.get(wallet);
    if (envelope.family !== family) {
      throw new WalletError(
        'CHAIN_UNSUPPORTED',
        `wallet ${envelope.name} is a ${envelope.family} wallet, not one for ${chain.id}`,
      );
    }
    return envelope;
  }
  const active = vault.active(family);
  if (active === undefined) {
    throw new WalletError(
      'NO_WALLET',
      `no ${family} wallet is in use: run agentpay wallet new --chain ${chain.id}, or agentpay ` +
        'wallet use <name>',
    );
  }
  return active;
}

/** The contract's `address` line, and when the wallet was retired (null when it is not). */
export interface FoundAddress {
  answer: AddressAnswer;
  /**
   * The ISO time the wallet was retired, or null. The contract's line has no field for it (its
   * schema is strict), so a caller that shows the owner more than the line says it from here.
   */
  retired: string | null;
}

/** `address`, with whether the wallet is retired; every failure is the contract's line. */
export function findAddress(ctx: AddressContext, input: AddressInput): Outcome<FoundAddress> {
  try {
    const chain = chainOf(input.chain ?? 'solana');
    const envelope = walletFor(ctx.vault, chain, input.wallet);
    return {
      answer: {
        ok: true,
        address: envelope.address,
        wallet: envelope.name,
        chain: chain.id,
        tier: tierOf(envelope.unlock),
      },
      retired: envelope.retired ?? null,
    };
  } catch (error) {
    return failureOf(error);
  }
}

/** `address`: the contract's line, never unlocking. A retired wallet still answers. */
export async function address(
  ctx: AddressContext,
  input: AddressInput,
): Promise<Outcome<AddressAnswer>> {
  const found = findAddress(ctx, input);
  return 'answer' in found ? found.answer : found;
}
