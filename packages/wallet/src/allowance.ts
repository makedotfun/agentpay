import {
  ApproveRequestError,
  buildApproveForOwner,
  readAllowance,
} from '@agentpay/solana/allowance';
import {
  parseUsdcAmount,
  resolveChain,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import type { ChainReader, GateAllowance } from '@agentpay/solana/gate';
import { ChainReadError, type LatestBlockhash } from '@agentpay/solana/rpc';
import {
  type AllowanceLine,
  type AllowanceRequestAnswer,
  type AllowanceRequestInput,
  type AllowanceShowAnswer,
  failureOf,
  type Outcome,
  WalletError,
  type WalletService,
} from './api.ts';
import type { PolicyFile } from './policy.ts';

/**
 * `@agentpay/wallet/allowance`: the delegate allowance, wallet side. The owner of a
 * USDC token account approves this wallet as its SPL delegate for N, in the owner's own wallet;
 * the owner's policy names that account under `allowance`; `pay` then draws on it when the
 * wallet's own USDC does not cover a price (`pay.ts`), behind the gate, which judges each draw
 * against the policy's `allowance` and the chain.
 *
 * - `allowanceRequest` makes the owner's `ApproveChecked` of this wallet, unsigned, for the owner
 *   to sign and send elsewhere (`@agentpay/solana/allowance`'s `buildApproveForOwner`): the owner is
 *   its fee payer and only signer, this wallet only the delegate. Nothing here signs an approve,
 *   and the gate would refuse this wallet's signature on one.
 * - `readAllowanceLine` reads what the allowance lets the wallet move now, from the chain (its
 *   delegated amount and its balance), never from a figure the policy keeps. `status` answers it.
 * - `allowanceShow` is that line as `status` answers it, so it reads the signer's own policy and
 *   chain over the signer's socket too.
 *
 * What an allowance cannot pay: a transaction beside a pinned program's instruction (the
 * simulated path counts only accounts the wallet owns), and a payment whose fee payer is the
 * allowance's owner (a sponsor never owns what the wallet pays with). The gate refuses both.
 */

/** The chains an allowance is read on: those whose USDC `pay` pays. */
export const ALLOWANCE_CHAINS: readonly string[] = [SOLANA_MAINNET, SOLANA_DEVNET];

/** What `allowanceRequest`'s note says an allowance cannot pay. */
export const ALLOWANCE_LIMITS: string =
  "an allowance pays x402 exact payments only: never beside a pinned program's instruction, and " +
  "never with the allowance's owner as the fee payer";

/** The policy's allowance in the gate's shape, or undefined when it names none. */
export function allowanceOf(file: Pick<PolicyFile, 'allowance'>): GateAllowance | undefined {
  const named = file.allowance;
  return named === undefined
    ? undefined
    : { owner: named.owner, mint: named.mint, token_account: named.token_account };
}

/** The chain whose USDC `mint` is, among {@link ALLOWANCE_CHAINS}, or null. */
export function allowanceChainOf(mint: string): string | null {
  return ALLOWANCE_CHAINS.find((chain) => resolveChain(chain)?.usdcMint === mint) ?? null;
}

type Delegate = Parameters<typeof readAllowance>[2];

export interface AllowanceLineInput {
  /** The policy's allowance, or undefined for none. */
  allowance: GateAllowance | undefined;
  /** The Solana wallet in use (the delegate), or null with none. */
  delegate: string | null;
  /** The chain reader for a CAIP-2 chain. */
  reader: (chain: string) => Pick<ChainReader, 'accountOwners'>;
}

/**
 * The allowance as the chain has it now, or null when the policy names none. Never throws: a read
 * that fails is a line that is not usable, saying why.
 */
export async function readAllowanceLine(input: AllowanceLineInput): Promise<AllowanceLine | null> {
  const { allowance, delegate } = input;
  if (allowance === undefined) return null;
  const chain = allowanceChainOf(allowance.mint);
  const line = (
    fields: Pick<AllowanceLine, 'usable' | 'delegated_amount' | 'balance' | 'spendable' | 'why'>,
  ): AllowanceLine => ({
    owner: allowance.owner,
    mint: allowance.mint,
    token_account: allowance.token_account,
    chain,
    delegate,
    ...fields,
  });
  const unusable = (why: string) =>
    line({ usable: false, delegated_amount: null, balance: null, spendable: '0', why });
  if (chain === null) {
    return unusable(
      `its mint ${allowance.mint} is not the USDC of a chain pay draws on ` +
        `(${ALLOWANCE_CHAINS.join(', ')})`,
    );
  }
  if (delegate === null) return unusable('no Solana wallet is in use to be its delegate');
  try {
    const standing = await readAllowance(input.reader(chain), allowance, delegate as Delegate);
    if (!standing.usable)
      return unusable(`the token account ${allowance.token_account}: ${standing.why}`);
    return line({
      usable: true,
      delegated_amount: standing.delegatedAmount.toString(),
      balance: standing.balance.toString(),
      spendable: standing.spendable.toString(),
      why: null,
    });
  } catch (error) {
    return unusable(`the chain could not be read: ${readFailure(error)}`);
  }
}

/** Why a read failed, in words that hold no key: the reader's own message, or none. */
function readFailure(error: unknown): string {
  if (error instanceof ChainReadError || error instanceof WalletError) return error.message;
  return 'the RPC did not answer';
}

/** `allowance show`: the policy's allowance as `status` reads it (over the signer's socket too). */
export async function allowanceShow(
  service: Pick<WalletService, 'status'>,
): Promise<Outcome<AllowanceShowAnswer>> {
  const status = await service.status();
  if (!status.ok) return status;
  return { ok: true, policy_path: status.policy_path, allowance: status.allowance ?? null };
}

export interface AllowanceRequestContext {
  /** Answers the wallet to approve (the delegate): never unlocks. */
  service: Pick<WalletService, 'address'>;
  /** A recent blockhash on a chain (CAIP-2), for the approve's lifetime. */
  reader: (chain: string) => { latestBlockhash: () => Promise<LatestBlockhash> };
}

/**
 * `allowance request`: the owner's `ApproveChecked` of this wallet for `amount` USDC on the owner's
 * associated token account, unsigned, with the address to approve and the policy entry the owner
 * records once it lands. Nothing is signed or written. No refusal repeats a value given.
 */
export async function allowanceRequest(
  ctx: AllowanceRequestContext,
  input: AllowanceRequestInput,
): Promise<Outcome<AllowanceRequestAnswer>> {
  try {
    return await request(ctx, input);
  } catch (error) {
    return failureOf(error);
  }
}

async function request(
  ctx: AllowanceRequestContext,
  input: AllowanceRequestInput,
): Promise<Outcome<AllowanceRequestAnswer>> {
  const chain = resolveChain(input.chain ?? 'solana');
  if (chain?.family !== 'solana') {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      'the chain given is not a Solana chain: an allowance is a Solana CAIP-2 id, or solana (mainnet)',
    );
  }
  const mint = chain.usdcMint;
  if (mint === null || !ALLOWANCE_CHAINS.includes(chain.id)) {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      `${chain.id} has no USDC pay draws on: an allowance is USDC on ${ALLOWANCE_CHAINS.join(' or ')}`,
    );
  }
  const amount = parseUsdcAmount(input.amount);
  if (amount === null || amount === 0n) {
    throw new WalletError(
      'USAGE',
      'the amount given is not a USDC amount above 0, like 2 or 0.5 (at most 6 decimals)',
    );
  }
  const found = await ctx.service.address({
    chain: chain.id,
    ...(input.wallet === undefined ? {} : { wallet: input.wallet }),
  });
  if (!found.ok) return found;
  const delegate = found.address;
  if (input.owner === delegate) {
    throw new WalletError(
      'USAGE',
      "the owner given is this wallet itself: an allowance is another owner's token account, " +
        'approved to this wallet',
    );
  }
  let approve: Awaited<ReturnType<typeof buildApproveForOwner>>;
  try {
    approve = await buildApproveForOwner({
      owner: input.owner,
      delegate,
      mint,
      amount,
      network: chain.id,
      reader: ctx.reader(chain.id),
    });
  } catch (error) {
    throw approveFailure(error);
  }
  return {
    ok: true,
    chain: approve.network,
    wallet: found.wallet,
    delegate: approve.delegate,
    owner: approve.allowance.owner,
    mint: approve.allowance.mint,
    token_account: approve.allowance.token_account,
    amount: approve.amount.toString(),
    decimals: approve.decimals,
    transaction: approve.wire,
    encoding: 'base64',
    blockhash: approve.blockhash,
    last_valid_block_height: approve.lastValidBlockHeight.toString(),
    policy_field: 'allowance',
    allowance: {
      owner: approve.allowance.owner,
      mint: approve.allowance.mint,
      token_account: approve.allowance.token_account,
    },
    note:
      'The owner signs and sends this transaction in its own wallet before the blockhash lapses; ' +
      'nothing here signs it. Once it lands, the wallet owner records the allowance in the ' +
      `policy's allowance field, and pay draws on it only when this wallet's own USDC is short; ${ALLOWANCE_LIMITS}. ` +
      "The owner takes it back with the Token program's Revoke in its own wallet.",
  };
}

/** A `buildApproveForOwner` throw as the wallet's error: its message names a field, never a value. */
function approveFailure(error: unknown): unknown {
  if (error instanceof ApproveRequestError) {
    if (error.reason === 'no_blockhash') {
      return new WalletError(
        'CHAIN_READ_FAILED',
        `the RPC answered no blockhash: ${error.message}`,
      );
    }
    if (error.reason === 'unsupported_network') {
      return new WalletError('CHAIN_UNSUPPORTED', error.message);
    }
    return new WalletError(
      'USAGE',
      error.reason === 'invalid_address' && error.message.includes('owner')
        ? 'the owner given is not a Solana address (base58, 32 to 44 characters)'
        : error.message,
    );
  }
  if (error instanceof ChainReadError) {
    return new WalletError(
      'CHAIN_READ_FAILED',
      `the approve's blockhash could not be read: ${error.message}`,
    );
  }
  return error;
}
