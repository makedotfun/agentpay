import { ADDR, AgentpayError, ErrorCode, type Route } from '@agentpay/core';
import { type Address, BaseError, type Client, type Hex, isAddressEqual } from 'viem';
import { multicall, simulateContract } from 'viem/actions';
import { encodeV3Path } from './ur.ts';

/** The Uniswap v3 fee tiers quoted, in this order; a tie keeps the earlier (cheaper) tier. */
export const FEE_TIERS = [100, 500, 3000, 10000] as const;

export type FeeTier = (typeof FEE_TIERS)[number];

/** Multicall3, at the same address on every chain (Base included). */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

// QuoterV2 is non-view on-chain (it reverts inside the swap callback to read the result), so it
// is only ever eth_called: simulateContract, or inside a Multicall3 aggregate3.
export const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactOutputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'fee', type: 'uint24' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'initializedTicksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'quoteExactOutput',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountOut', type: 'uint256' },
    ],
    outputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
      { name: 'initializedTicksCrossedList', type: 'uint32[]' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const;

export interface QuoteExactOutParams {
  client: Client;
  sellToken: Address;
  buyToken: Address;
  /** Exact, in buyToken units. */
  buyAmount: bigint;
  /** 0..10_000; default 50. */
  slippageBps?: number;
}

export interface ExactOutQuote {
  route: Route;
  /** sellToken units the quoter says buyAmount costs (= buyAmount for a direct route). */
  quotedIn: bigint;
  /** The PayIntent bound: quotedIn plus slippage, rounded up (= buyAmount for a direct route). */
  sellAmountMax: bigint;
}

function assertSlippageBps(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new RangeError(`slippageBps ${slippageBps} is not an integer in 0..10000`);
  }
}

/** ceil(quotedIn * (10_000 + slippageBps) / 10_000) */
export function sellAmountMaxOf(quotedIn: bigint, slippageBps: number): bigint {
  assertSlippageBps(slippageBps);
  return (quotedIn * BigInt(10_000 + slippageBps) + 9_999n) / 10_000n;
}

/**
 * Prices "exactly buyAmount of buyToken" in sellToken through QuoterV2 (eth_call only).
 * sellToken == buyToken is a direct transfer; a sellToken outside {WETH, USDC} hops through WETH
 * (sell → WETH → buy) with the best tier per hop; anything else is one hop at the best tier.
 * The route's path and fees are output-first, as UR's V3_SWAP_EXACT_OUT reads them.
 */
export async function quoteExactOut({
  client,
  sellToken,
  buyToken,
  buyAmount,
  slippageBps = 50,
}: QuoteExactOutParams): Promise<ExactOutQuote> {
  if (buyAmount <= 0n) throw new RangeError(`buyAmount ${buyAmount} is not positive`);
  assertSlippageBps(slippageBps);
  if (isAddressEqual(sellToken, buyToken)) {
    return { route: { kind: 'direct' }, quotedIn: buyAmount, sellAmountMax: buyAmount };
  }

  const viaWeth =
    !isAddressEqual(sellToken, ADDR.WETH) &&
    !isAddressEqual(sellToken, ADDR.USDC) &&
    !isAddressEqual(buyToken, ADDR.WETH);
  let path: Hex;
  let fees: number[];
  let quotedIn: bigint;
  if (!viaWeth) {
    const hop = await bestTier(client, sellToken, buyToken, buyAmount);
    fees = [hop.fee];
    path = encodeV3Path([buyToken, sellToken], fees);
    quotedIn = hop.amountIn;
  } else {
    // Greedy per hop is the global best: the fewest WETH out of hop 2, then the cheapest WETH.
    const outHop = await bestTier(client, ADDR.WETH, buyToken, buyAmount);
    const inHop = await bestTier(client, sellToken, ADDR.WETH, outHop.amountIn);
    fees = [outHop.fee, inHop.fee];
    path = encodeV3Path([buyToken, ADDR.WETH, sellToken], fees);
    quotedIn = await quotePath(client, path, buyAmount);
  }
  return {
    route: { kind: 'v3', path, fees, quotedIn },
    quotedIn,
    sellAmountMax: sellAmountMaxOf(quotedIn, slippageBps),
  };
}

/** One Multicall3 eth_call of quoteExactOutputSingle over FEE_TIERS; the min amountIn wins. */
async function bestTier(
  client: Client,
  tokenIn: Address,
  tokenOut: Address,
  amountOut: bigint,
): Promise<{ fee: FeeTier; amountIn: bigint }> {
  const results = await multicall(client, {
    multicallAddress: MULTICALL3,
    allowFailure: true,
    contracts: FEE_TIERS.map((fee) => ({
      address: ADDR.QUOTER_V2,
      abi: QUOTER_V2_ABI,
      functionName: 'quoteExactOutputSingle' as const,
      args: [{ tokenIn, tokenOut, amount: amountOut, fee, sqrtPriceLimitX96: 0n }] as const,
    })),
  });
  let best: { fee: FeeTier; amountIn: bigint } | undefined;
  let firstError: Error | undefined;
  results.forEach((r, i) => {
    if (r.status === 'failure') {
      firstError ??= r.error;
      return;
    }
    const amountIn = r.result[0];
    if (amountIn > 0n && (best === undefined || amountIn < best.amountIn)) {
      best = { fee: FEE_TIERS[i] as FeeTier, amountIn };
    }
  });
  if (best === undefined) {
    throw new AgentpayError(
      ErrorCode.SIMULATION_REVERTED,
      `QuoterV2 quotes no ${tokenIn} -> ${amountOut} ${tokenOut} at fee tiers ${FEE_TIERS.join('/')}${revertClass(firstError)}`,
      { cause: firstError },
    );
  }
  return best;
}

async function quotePath(client: Client, path: Hex, amountOut: bigint): Promise<bigint> {
  try {
    const { result } = await simulateContract(client, {
      address: ADDR.QUOTER_V2,
      abi: QUOTER_V2_ABI,
      functionName: 'quoteExactOutput',
      args: [path, amountOut],
    });
    return result[0];
  } catch (error) {
    throw new AgentpayError(
      ErrorCode.SIMULATION_REVERTED,
      `QuoterV2 quoteExactOutput(${path}, ${amountOut}) reverted${revertClass(error)}`,
      { cause: error },
    );
  }
}

/**
 * A failed quote's class, as the refusal names it: the innermost of viem's error classes
 * (`: ContractFunctionRevertedError`), never a `shortMessage`, which carries the revert reason or
 * the node's own words.
 */
function revertClass(error: unknown): string {
  if (!(error instanceof BaseError)) return '';
  let inner: BaseError = error;
  for (let hops = 0; hops < 16 && inner.cause instanceof BaseError; hops++) inner = inner.cause;
  return /^[A-Za-z]{1,64}Error$/.test(inner.name) ? `: ${inner.name}` : '';
}
