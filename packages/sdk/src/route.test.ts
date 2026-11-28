import { ADDR, AgentpayError, ErrorCode } from '@agentpay/core';
import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  encodePacked,
  type Hex,
  isAddressEqual,
  multicall3Abi,
} from 'viem';
import { describe, expect, it } from 'vitest';
import fixture from '../test/fixtures/fork-proof-calls.json' with { type: 'json' };
import { FEE_TIERS, MULTICALL3, QUOTER_V2_ABI, quoteExactOut, sellAmountMaxOf } from './route.ts';
import { decodeV3Path, encodeV3Path } from './ur.ts';

const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
const TEN_USDC = 10_000_000n;

/** amountIn for "exactly amountOut of tokenOut" per pool, or undefined where the pool reverts. */
type Book = (
  tokenIn: Address,
  tokenOut: Address,
  fee: number,
  amountOut: bigint,
) => bigint | undefined;

// WETH → exactly 10 USDC at each tier, as QuoterV2 answered live on Base mainnet (block 53736476).
const WETH_FOR_10_USDC: Record<number, bigint> = {
  100: 4_481_255_000_000_000n,
  500: 4_481_629_000_000_000n,
  3000: 4_495_288_000_000_000n,
  10000: 4_539_097_000_000_000n,
};

const pair = (a: Address, b: Address, x: Address, y: Address) =>
  isAddressEqual(a, x) && isAddressEqual(b, y);

/** USDC/WETH from the table above (linear in amountOut); cbBTC/WETH at 500 and 3000 only. */
const book: Book = (tokenIn, tokenOut, fee, amountOut) => {
  if (pair(tokenIn, tokenOut, ADDR.WETH, ADDR.USDC)) {
    const per10 = WETH_FOR_10_USDC[fee];
    return per10 === undefined ? undefined : (per10 * amountOut) / TEN_USDC;
  }
  if (pair(tokenIn, tokenOut, ADDR.USDC, ADDR.WETH)) {
    // ~2231 USDC/ETH, worse at higher tiers
    return (((amountOut * 2231n) / 10n ** 12n) * BigInt(1_000_000 + fee)) / 1_000_000n;
  }
  if (pair(tokenIn, tokenOut, CBBTC, ADDR.WETH)) {
    // 1 BTC = 40 ETH: sats = wei * 1e8 / (40 * 1e18), plus the tier
    if (fee !== 500 && fee !== 3000) return undefined;
    const sats = (amountOut * 10n ** 8n) / (40n * 10n ** 18n) + 1n;
    return fee === 500 ? sats + 7n : sats;
  }
  return undefined;
};

interface Seen {
  singles: {
    tokenIn: Address;
    tokenOut: Address;
    amount: bigint;
    fee: number;
    sqrtPriceLimitX96: bigint;
  }[];
  paths: { path: Hex; amountOut: bigint }[];
  ethCalls: number;
}

const revert = encodeErrorResult({
  abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
  errorName: 'Error',
  args: ['SPL'],
});

/** A viem client whose transport answers eth_call as Multicall3 + QuoterV2 would, from `book`. */
function quoterClient(b: Book = book) {
  const seen: Seen = { singles: [], paths: [], ethCalls: 0 };
  const quoter = (data: Hex): { success: boolean; returnData: Hex } => {
    const call = decodeFunctionData({ abi: QUOTER_V2_ABI, data });
    if (call.functionName === 'quoteExactOutputSingle') {
      const p = call.args[0];
      seen.singles.push({ ...p });
      const amountIn = b(p.tokenIn, p.tokenOut, p.fee, p.amount);
      if (amountIn === undefined) return { success: false, returnData: revert };
      return {
        success: true,
        returnData: encodeFunctionResult({
          abi: QUOTER_V2_ABI,
          functionName: 'quoteExactOutputSingle',
          result: [amountIn, 1n, 1, 80_000n],
        }),
      };
    }
    const [path, amountOut] = call.args;
    seen.paths.push({ path, amountOut });
    const { tokens, fees } = decodeV3Path(path);
    let amount = amountOut;
    for (const [i, fee] of fees.entries()) {
      const amountIn = b(tokens[i + 1] as Address, tokens[i] as Address, fee, amount);
      if (amountIn === undefined) return { success: false, returnData: revert };
      amount = amountIn;
    }
    return {
      success: true,
      returnData: encodeFunctionResult({
        abi: QUOTER_V2_ABI,
        functionName: 'quoteExactOutput',
        result: [amount, fees.map(() => 1n), fees.map(() => 1), 160_000n],
      }),
    };
  };
  const client = createClient({
    transport: custom(
      {
        async request({ method, params }) {
          if (method !== 'eth_call') throw new Error(`unexpected RPC ${method}`);
          seen.ethCalls++;
          const { to, data } = (params as [{ to: Address; data: Hex }])[0];
          if (isAddressEqual(to, ADDR.QUOTER_V2)) {
            const r = quoter(data);
            if (!r.success)
              throw Object.assign(new Error('execution reverted'), { code: 3, data: r.returnData });
            return r.returnData;
          }
          if (!isAddressEqual(to, MULTICALL3)) throw new Error(`unexpected eth_call to ${to}`);
          const agg = decodeFunctionData({ abi: multicall3Abi, data });
          if (agg.functionName !== 'aggregate3') throw new Error(`unexpected ${agg.functionName}`);
          return encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: agg.args[0].map((c) => {
              if (!isAddressEqual(c.target, ADDR.QUOTER_V2))
                throw new Error(`unexpected target ${c.target}`);
              return quoter(c.callData);
            }),
          });
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, seen };
}

describe('v3 path encoding', () => {
  it("matches the Base mainnet fork proof's output-first encodePacked path", () => {
    expect(encodeV3Path([ADDR.USDC, ADDR.WETH], [500])).toBe(fixture.inputs.path);
    expect(decodeV3Path(fixture.inputs.path as Hex)).toEqual({
      tokens: [ADDR.USDC, ADDR.WETH],
      fees: [500],
    });
  });

  it('encodes two hops as token ‖ fee ‖ token ‖ fee ‖ token', () => {
    const path = encodeV3Path([ADDR.USDC, ADDR.WETH, CBBTC], [100, 3000]);
    expect(path).toBe(
      encodePacked(
        ['address', 'uint24', 'address', 'uint24', 'address'],
        [ADDR.USDC, 100, ADDR.WETH, 3000, CBBTC],
      ),
    );
    expect(decodeV3Path(path)).toEqual({
      tokens: [ADDR.USDC, ADDR.WETH, CBBTC],
      fees: [100, 3000],
    });
  });

  it('refuses malformed paths', () => {
    expect(() => encodeV3Path([ADDR.USDC], [])).toThrow(RangeError);
    expect(() => encodeV3Path([ADDR.USDC, ADDR.WETH], [500, 500])).toThrow(RangeError);
    expect(() => encodeV3Path([ADDR.USDC, ADDR.WETH], [2 ** 24])).toThrow(RangeError);
    expect(() => decodeV3Path(ADDR.USDC)).toThrow(RangeError);
    expect(() => decodeV3Path(`${fixture.inputs.path}00` as Hex)).toThrow(RangeError);
  });
});

describe('sellAmountMaxOf', () => {
  it('rounds the slippage bound up', () => {
    const quoteIn = BigInt(fixture.inputs.quoteIn);
    expect(sellAmountMaxOf(quoteIn, 0)).toBe(quoteIn);
    // The Base mainnet fork proof floored its bound (quoteIn * 101n / 100n = …122); the PayIntent
    // bound is the ceiling.
    expect(sellAmountMaxOf(quoteIn, 100)).toBe(BigInt(fixture.inputs.amountInMax) + 1n);
    expect(sellAmountMaxOf(10_000n, 50)).toBe(10_050n);
    expect(sellAmountMaxOf(10_001n, 50)).toBe(10_052n);
  });

  it('refuses a slippage outside 0..10000 bps', () => {
    expect(() => sellAmountMaxOf(1n, -1)).toThrow(RangeError);
    expect(() => sellAmountMaxOf(1n, 10_001)).toThrow(RangeError);
    expect(() => sellAmountMaxOf(1n, 0.5)).toThrow(RangeError);
  });
});

describe('quoteExactOut', () => {
  it('routes sellToken == buyToken direct, without an RPC call', async () => {
    const { client, seen } = quoterClient();
    const q = await quoteExactOut({
      client,
      sellToken: ADDR.USDC,
      buyToken: ADDR.USDC.toLowerCase() as Address,
      buyAmount: TEN_USDC,
    });
    expect(q).toEqual({ route: { kind: 'direct' }, quotedIn: TEN_USDC, sellAmountMax: TEN_USDC });
    expect(seen.ethCalls).toBe(0);
  });

  it('multicalls quoteExactOutputSingle over every tier and takes the min amountIn', async () => {
    const { client, seen } = quoterClient();
    const q = await quoteExactOut({
      client,
      sellToken: ADDR.WETH,
      buyToken: ADDR.USDC,
      buyAmount: TEN_USDC,
    });
    expect(seen.ethCalls).toBe(1);
    expect(seen.singles).toEqual(
      FEE_TIERS.map((fee) => ({
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.USDC,
        amount: TEN_USDC,
        fee,
        sqrtPriceLimitX96: 0n,
      })),
    );
    const quotedIn = WETH_FOR_10_USDC[100] as bigint;
    expect(q).toEqual({
      route: {
        kind: 'v3',
        path: encodeV3Path([ADDR.USDC, ADDR.WETH], [100]),
        fees: [100],
        quotedIn,
      },
      quotedIn,
      sellAmountMax: sellAmountMaxOf(quotedIn, 50),
    });
    expect(seen.paths).toEqual([]);
  });

  it('skips tiers whose quote reverts and honours slippageBps', async () => {
    const { client } = quoterClient((tokenIn, tokenOut, fee, amountOut) =>
      fee === 100 ? undefined : book(tokenIn, tokenOut, fee, amountOut),
    );
    const q = await quoteExactOut({
      client,
      sellToken: ADDR.WETH,
      buyToken: ADDR.USDC,
      buyAmount: TEN_USDC,
      slippageBps: 100,
    });
    expect(q.route).toMatchObject({ kind: 'v3', fees: [500] });
    expect(q.quotedIn).toBe(WETH_FOR_10_USDC[500]);
    expect(q.sellAmountMax).toBe(sellAmountMaxOf(WETH_FOR_10_USDC[500] as bigint, 100));
  });

  it('quotes USDC → WETH in one hop too', async () => {
    const { client, seen } = quoterClient();
    const q = await quoteExactOut({
      client,
      sellToken: ADDR.USDC,
      buyToken: ADDR.WETH,
      buyAmount: 10n ** 18n,
    });
    expect(seen.paths).toEqual([]);
    expect(q.route).toEqual({
      kind: 'v3',
      path: encodeV3Path([ADDR.WETH, ADDR.USDC], [100]),
      fees: [100],
      quotedIn: q.quotedIn,
    });
  });

  it('hops a sellToken outside {WETH, USDC} through WETH with the best tier per hop', async () => {
    const { client, seen } = quoterClient();
    const q = await quoteExactOut({
      client,
      sellToken: CBBTC,
      buyToken: ADDR.USDC,
      buyAmount: TEN_USDC,
    });
    const weth = WETH_FOR_10_USDC[100] as bigint;
    // hop 2 (WETH → USDC) is quoted first, then hop 1 (cbBTC → WETH) for the WETH hop 2 needs
    expect(seen.singles.map((s) => [s.tokenIn, s.tokenOut, s.amount, s.fee])).toEqual([
      ...FEE_TIERS.map((fee) => [ADDR.WETH, ADDR.USDC, TEN_USDC, fee]),
      ...FEE_TIERS.map((fee) => [CBBTC, ADDR.WETH, weth, fee]),
    ]);
    const path = encodeV3Path([ADDR.USDC, ADDR.WETH, CBBTC], [100, 3000]);
    expect(seen.paths).toEqual([{ path, amountOut: TEN_USDC }]);
    const quotedIn = book(CBBTC, ADDR.WETH, 3000, weth) as bigint;
    expect(q).toEqual({
      route: { kind: 'v3', path, fees: [100, 3000], quotedIn },
      quotedIn,
      sellAmountMax: sellAmountMaxOf(quotedIn, 50),
    });
    expect(seen.ethCalls).toBe(3);
  });

  it('throws SIMULATION_REVERTED when no tier can deliver', async () => {
    const { client } = quoterClient(() => undefined);
    const err = await quoteExactOut({
      client,
      sellToken: ADDR.WETH,
      buyToken: ADDR.USDC,
      buyAmount: TEN_USDC,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentpayError);
    expect((err as AgentpayError).code).toBe(ErrorCode.SIMULATION_REVERTED);
  });

  it('throws SIMULATION_REVERTED when the two-hop path quote reverts', async () => {
    let cbbtcQuotes = 0;
    const { client } = quoterClient((tokenIn, tokenOut, fee, amountOut) => {
      // every single-hop tier answers; the chained quote through the same pools does not
      if (pair(tokenIn, tokenOut, CBBTC, ADDR.WETH) && ++cbbtcQuotes > FEE_TIERS.length) {
        return undefined;
      }
      return book(tokenIn, tokenOut, fee, amountOut);
    });
    const err = await quoteExactOut({
      client,
      sellToken: CBBTC,
      buyToken: ADDR.USDC,
      buyAmount: TEN_USDC,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentpayError);
    expect((err as AgentpayError).code).toBe(ErrorCode.SIMULATION_REVERTED);
    expect((err as AgentpayError).detail).toContain('quoteExactOutput');
  });

  it('refuses a non-positive buyAmount and a bad slippage before any RPC', async () => {
    const { client, seen } = quoterClient();
    await expect(
      quoteExactOut({ client, sellToken: ADDR.WETH, buyToken: ADDR.USDC, buyAmount: 0n }),
    ).rejects.toThrow(RangeError);
    await expect(
      quoteExactOut({
        client,
        sellToken: ADDR.WETH,
        buyToken: ADDR.USDC,
        buyAmount: TEN_USDC,
        slippageBps: 20_000,
      }),
    ).rejects.toThrow(RangeError);
    expect(seen.ethCalls).toBe(0);
  });
});
