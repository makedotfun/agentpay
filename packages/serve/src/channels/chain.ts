import { ADDR } from '@agentpay/core';
import { batchSettlementABI } from '@x402/evm/batch-settlement';
import { type Abi, type Address, type Client, decodeErrorResult, type Hex, parseAbi } from 'viem';
import { readContract, watchContractEvent } from 'viem/actions';

// What the channel manager reads from x402BatchSettlement (x402-foundation/x402 84ffb641
// contracts/evm/src/x402BatchSettlement.sol) and from USDC. @x402/evm's batchSettlementABI ships
// neither the WithdrawInitiated event nor a single error fragment, so both are declared here.

/** event WithdrawInitiated(bytes32 indexed channelId, uint128 amount, uint40 finalizeAfter) */
export const BATCH_SETTLEMENT_EVENTS = [
  {
    type: 'event',
    name: 'WithdrawInitiated',
    anonymous: false,
    inputs: [
      { name: 'channelId', type: 'bytes32', indexed: true },
      { name: 'amount', type: 'uint128', indexed: false },
      { name: 'finalizeAfter', type: 'uint40', indexed: false },
    ],
  },
] as const;

const BATCH_SETTLEMENT_ERRORS: Abi = parseAbi([
  'error InvalidChannel()',
  'error ZeroDeposit()',
  'error DepositOverflow()',
  'error InvalidSignature()',
  'error NotReceiverAuthorizer()',
  'error NotAuthorizedToClaim()',
  'error NotAuthorizedToRefund()',
  'error ClaimExceedsCeiling()',
  'error ClaimExceedsBalance()',
  'error WithdrawalAlreadyPending()',
  'error WithdrawalNotPending()',
  'error NotAuthorizedToFinalizeWithdraw()',
  'error WithdrawDelayNotElapsed()',
  'error NothingToWithdraw()',
  'error WithdrawAmountExceedsAvailable()',
  'error WithdrawDelayOutOfRange()',
  'error EmptyBatch()',
  'error DepositCollectionFailed()',
  'error InvalidCollector()',
  'error InvalidRefundNonce()',
  'error ZeroRefund()',
]);

// FiatToken (USDC) blacklisting: its transfers revert with Error(string) carrying this text, which
// OpenZeppelin's SafeERC20 bubbles up through settle, refund and finalizeWithdraw.
const USDC_BLACKLIST_ABI = parseAbi([
  'function isBlacklisted(address account) view returns (bool)',
]);
const BLACKLIST_REVERT = /blacklisted/i;

export interface OnchainChannel {
  balance: bigint;
  totalClaimed: bigint;
  /** pendingWithdrawals(id): initiatedAt is 0 when no withdrawal is pending. */
  withdrawal: { amount: bigint; initiatedAt: number };
  refundNonce: bigint;
}

export interface WithdrawInitiated {
  channelId: Hex;
  amount: bigint;
  finalizeAfter: number;
}

/** The chain as the channel manager sees it; channelChain() is the viem one, tests mock it. */
export interface ChannelChain {
  channel(channelId: Hex): Promise<OnchainChannel>;
  /** receivers(receiver, token): claimed into the contract, not yet transferred by settle(). */
  pendingSettle(receiver: Address, token: Address): Promise<bigint>;
  isBlacklisted(token: Address, account: Address): Promise<boolean>;
  /** Every WithdrawInitiated the contract emits from now on; returns the unsubscribe. */
  watchWithdrawals(
    onWithdraw: (event: WithdrawInitiated) => void,
    onError: (error: Error) => void,
  ): () => void;
}

export function channelChain(
  client: Client,
  contract: Address = ADDR.X402_BATCH_SETTLEMENT,
): ChannelChain {
  return {
    async channel(channelId) {
      const [[balance, totalClaimed], [amount, initiatedAt], refundNonce] = await Promise.all([
        readContract(client, {
          address: contract,
          abi: batchSettlementABI,
          functionName: 'channels',
          args: [channelId],
        }),
        readContract(client, {
          address: contract,
          abi: batchSettlementABI,
          functionName: 'pendingWithdrawals',
          args: [channelId],
        }),
        readContract(client, {
          address: contract,
          abi: batchSettlementABI,
          functionName: 'refundNonce',
          args: [channelId],
        }),
      ]);
      return { balance, totalClaimed, withdrawal: { amount, initiatedAt }, refundNonce };
    },
    async pendingSettle(receiver, token) {
      const [totalClaimed, totalSettled] = await readContract(client, {
        address: contract,
        abi: batchSettlementABI,
        functionName: 'receivers',
        args: [receiver, token],
      });
      return totalClaimed > totalSettled ? totalClaimed - totalSettled : 0n;
    },
    isBlacklisted(token, account) {
      return readContract(client, {
        address: token,
        abi: USDC_BLACKLIST_ABI,
        functionName: 'isBlacklisted',
        args: [account],
      });
    },
    watchWithdrawals(onWithdraw, onError) {
      return watchContractEvent(client, {
        address: contract,
        abi: BATCH_SETTLEMENT_EVENTS,
        eventName: 'WithdrawInitiated',
        strict: true,
        onError,
        onLogs: (logs) => {
          for (const { args } of logs) {
            onWithdraw({
              channelId: args.channelId,
              amount: args.amount,
              finalizeAfter: args.finalizeAfter,
            });
          }
        },
      });
    },
  };
}

/** The x402BatchSettlement error a viem revert message names by selector, if any. */
export function revertNameOf(message: string): string | undefined {
  // viem: 'The contract function "…" reverted with the following signature:\n0x…'
  const selector = /signature:\s*(0x[0-9a-fA-F]{8})\b/.exec(message)?.[1];
  if (selector === undefined) return undefined;
  try {
    return decodeErrorResult({ abi: BATCH_SETTLEMENT_ERRORS, data: selector as Hex }).errorName;
  } catch {
    return undefined;
  }
}

/**
 * Why a failed settle/refund can never succeed because USDC blacklists a party (finding 3.2.1 of
 * Cantina's security review of x402BatchSettlement, 2026-05-05), or undefined for an ordinary
 * failure worth retrying. Each party, and the contract holding the escrow, is asked isBlacklisted;
 * a revert whose text is the blacklist counts even if none says so.
 */
export async function blacklistCause(
  chain: Pick<ChannelChain, 'isBlacklisted'>,
  token: Address,
  parties: readonly Address[],
  message: string,
  contract: Address = ADDR.X402_BATCH_SETTLEMENT,
): Promise<string | undefined> {
  for (const account of [...parties, contract]) {
    if (await chain.isBlacklisted(token, account).catch(() => false)) {
      return `${token} blacklists ${account}`;
    }
  }
  return BLACKLIST_REVERT.test(message) ? `the token refuses the transfer: ${message}` : undefined;
}
