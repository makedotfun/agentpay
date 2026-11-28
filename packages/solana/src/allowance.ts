import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  isAddress,
  isBlockhash,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
} from '@solana/kit';
import { getApproveCheckedInstruction } from '@solana-program/token';
import { resolveChain, USDC_DECIMALS } from './contract.ts';
import { type AllowanceStanding, allowanceStanding, associatedTokenAccount } from './gate/rules.ts';
import type { ChainReader, GateAllowance } from './gate/types.ts';
import type { LatestBlockhash } from './rpc.ts';

/**
 * `@agentpay/solana/allowance`: the delegate allowance. The owner approves this wallet as
 * the SPL delegate of the owner's own token account for N base units of a mint, in the owner's own
 * wallet; this wallet then pays x402 `exact` from that account up to N (`source: 'allowance'` in
 * the builder and the rail), and the gate lets it only as the policy's `allowance` names it.
 *
 * - `buildApproveForOwner` makes the owner's `ApproveChecked`, unsigned, for the owner to sign:
 *   the owner is its fee payer and only signer, this wallet is named only as the delegate, and
 *   agentpay never signs an approve (the gate refuses this wallet's signature on one:
 *   `not_a_signer`).
 * - `readAllowance` reads what the allowance lets this wallet move now: the chain's delegated
 *   amount and the account's balance, never a figure the policy keeps.
 * - The owner takes it back with the Token program's `Revoke` (or a new approve), in its own
 *   wallet; the gate refuses the next payment then, the account having no delegate.
 */

const U64_MAX = 2n ** 64n - 1n;

/** Why `buildApproveForOwner` makes no approve. */
export type ApproveRequestReason =
  /** The owner, the delegate or the mint is not an address. */
  | 'invalid_address'
  /** The delegate is the owner. */
  | 'delegate_is_owner'
  /** The amount is not a positive u64 of base units. */
  | 'invalid_amount'
  /** The network is not a Solana chain. */
  | 'unsupported_network'
  /** The mint is not the chain's USDC and no decimals were given, or they are not a u8. */
  | 'unknown_decimals'
  /** The reader answered no blockhash. */
  | 'no_blockhash';

/** Inputs that make no approve. The message names the field, never its value. */
export class ApproveRequestError extends Error {
  override readonly name: string = 'ApproveRequestError';
  readonly reason: ApproveRequestReason;
  constructor(reason: ApproveRequestReason, why: string) {
    super(why);
    this.reason = reason;
  }
}

export interface ApproveForOwnerInput {
  /** The owner of the token account: the approve's fee payer and only signer. */
  owner: string;
  /** This wallet: the delegate the owner approves. */
  delegate: string;
  mint: string;
  /** Base units the delegate may move. */
  amount: bigint;
  /** CAIP-2, or the bare `solana` (mainnet). */
  network: string;
  /** The mint's decimals; 6 for the chain's USDC, required for any other mint. */
  decimals?: number;
  /** A recent blockhash for the transaction's lifetime (`createChainReader` has one). */
  reader: { latestBlockhash: () => Promise<LatestBlockhash> };
}

/** The owner's approve, unsigned, and the policy entry it makes. */
export interface OwnerApprove {
  /** The policy's `allowance` once the owner signs: the owner's associated token account of the mint. */
  allowance: GateAllowance;
  delegate: Address;
  amount: bigint;
  decimals: number;
  /** CAIP-2. */
  network: string;
  /** The `ApproveChecked` (Token program). */
  instruction: Instruction;
  /** The version-0 transaction: the owner its fee payer and only signer, its slot empty. */
  transaction: Transaction;
  /** The same transaction as a base64 wire, for the owner's wallet. */
  wire: string;
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

/** The allowance entry for `owner`'s associated token account of `mint` (Token program). */
export async function ownerAllowance(owner: Address, mint: Address): Promise<GateAllowance> {
  return { owner, mint, token_account: await associatedTokenAccount(owner, mint) };
}

function decimalsOf(chainUsdc: string | null, mint: Address, given: number | undefined): number {
  if (given !== undefined) {
    if (!Number.isInteger(given) || given < 0 || given > 255) {
      throw new ApproveRequestError('unknown_decimals', 'the decimals are not a u8');
    }
    return given;
  }
  if (chainUsdc === mint) return USDC_DECIMALS;
  throw new ApproveRequestError(
    'unknown_decimals',
    "the mint is not the chain's USDC, and no decimals were given for it",
  );
}

/**
 * The owner's `ApproveChecked` of `delegate` for `amount` of `mint` on the owner's associated token
 * account, as an unsigned transaction the owner signs and sends in its own wallet. Throws
 * `ApproveRequestError`; a reader's throw propagates.
 */
export async function buildApproveForOwner(input: ApproveForOwnerInput): Promise<OwnerApprove> {
  const chain = resolveChain(input.network);
  if (chain?.family !== 'solana') {
    throw new ApproveRequestError('unsupported_network', 'the network is not a Solana chain');
  }
  for (const [field, value] of [
    ['owner', input.owner],
    ['delegate', input.delegate],
    ['mint', input.mint],
  ] as const) {
    if (!isAddress(value)) {
      throw new ApproveRequestError('invalid_address', `the ${field} is not an address`);
    }
  }
  const owner = address(input.owner);
  const delegate = address(input.delegate);
  const mint = address(input.mint);
  if (delegate === owner) {
    throw new ApproveRequestError('delegate_is_owner', 'the delegate is the owner itself');
  }
  if (input.amount <= 0n || input.amount > U64_MAX) {
    throw new ApproveRequestError(
      'invalid_amount',
      'the amount is not a positive u64 of base units',
    );
  }
  const decimals = decimalsOf(chain.usdcMint, mint, input.decimals);
  const allowance = await ownerAllowance(owner, mint);

  const latest = await input.reader.latestBlockhash();
  if (!isBlockhash(latest.blockhash)) {
    throw new ApproveRequestError(
      'no_blockhash',
      'the reader answered a blockhash that is not one',
    );
  }
  const instruction = getApproveCheckedInstruction({
    source: address(allowance.token_account),
    mint,
    delegate,
    owner: createNoopSigner(owner),
    amount: input.amount,
    decimals,
  });
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(owner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstructions([instruction], m),
  );
  const compiled = compileTransaction(message);
  const transaction: Transaction = Object.freeze({
    messageBytes: compiled.messageBytes,
    signatures: compiled.signatures,
  });
  return {
    allowance,
    delegate,
    amount: input.amount,
    decimals,
    network: chain.id,
    instruction,
    transaction,
    wire: getBase64EncodedWireTransaction(transaction),
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/**
 * What `allowance` lets `delegate` move now, read through the reader: `allowanceStanding` over the
 * chain's account (unusable when an address in it is not one, the account is missing, or it is not
 * the allowance: another mint, owner or delegate, or none).
 */
export async function readAllowance(
  reader: Pick<ChainReader, 'accountOwners'>,
  allowance: GateAllowance,
  delegate: Address,
): Promise<AllowanceStanding> {
  const { owner, mint, token_account } = allowance;
  if (!isAddress(owner) || !isAddress(mint) || !isAddress(token_account)) {
    return { usable: false, why: 'it, its owner or its mint is not an address' };
  }
  const infos = await reader.accountOwners([token_account]);
  return allowanceStanding(infos.get(token_account), allowance, delegate);
}

export type { AllowanceStanding };
