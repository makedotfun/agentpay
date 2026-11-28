import {
  type Address,
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  hexToNumber,
  numberToHex,
  size,
  slice,
} from 'viem';

/** Universal Router command bytes agentpay emits (no ALLOW_REVERT flag: a failed swap fails the batch). */
export const UR_COMMAND = { V3_SWAP_EXACT_OUT: '0x01' } as const;

/** UR v2.1.1+ V3_SWAP_EXACT_OUT input: 6 fields, the last (`minHopPriceX36`) new in 2.1.1. */
export const V3_EXACT_OUT_INPUT = [
  { name: 'recipient', type: 'address' },
  { name: 'amountOut', type: 'uint256' },
  { name: 'amountInMax', type: 'uint256' },
  { name: 'path', type: 'bytes' },
  { name: 'payerIsUser', type: 'bool' },
  { name: 'minHopPriceX36', type: 'uint256[]' },
] as const;

export const UNIVERSAL_ROUTER_ABI = [
  {
    type: 'function',
    name: 'execute',
    stateMutability: 'payable',
    inputs: [
      { name: 'commands', type: 'bytes' },
      { name: 'inputs', type: 'bytes[]' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const;

export interface UrCommand {
  /** One command byte. */
  command: Hex;
  input: Hex;
}

export interface V3ExactOutParams {
  recipient: Address;
  /** Exact, in the path's first (output) token. */
  amountOut: bigint;
  amountInMax: bigint;
  /** Output-first: tokenOut ‖ fee ‖ … ‖ tokenIn. */
  path: Hex;
  payerIsUser: boolean;
  /** Per-hop price floors; empty (the default) disables the check. */
  minHopPriceX36?: readonly bigint[];
}

export function encodeV3ExactOut(p: V3ExactOutParams): UrCommand {
  return {
    command: UR_COMMAND.V3_SWAP_EXACT_OUT,
    input: encodeAbiParameters(V3_EXACT_OUT_INPUT, [
      p.recipient,
      p.amountOut,
      p.amountInMax,
      p.path,
      p.payerIsUser,
      p.minHopPriceX36 ?? [],
    ]),
  };
}

/** `UniversalRouter.execute(commands, inputs, deadline)` calldata. */
export function encodeExecute(commands: Hex, inputs: readonly Hex[], deadline: bigint): Hex {
  if (size(commands) !== inputs.length) {
    throw new RangeError(`${size(commands)} UR commands but ${inputs.length} inputs`);
  }
  return encodeFunctionData({
    abi: UNIVERSAL_ROUTER_ABI,
    functionName: 'execute',
    args: [commands, inputs, deadline],
  });
}

const ADDRESS_BYTES = 20;
const FEE_BYTES = 3;
const MAX_FEE = 2 ** 24 - 1;

/** A Uniswap v3 path `token ‖ uint24 fee ‖ token …`, in the order given (output-first for exact-out). */
export function encodeV3Path(tokens: readonly Address[], fees: readonly number[]): Hex {
  if (tokens.length < 2 || fees.length !== tokens.length - 1) {
    throw new RangeError(
      `a v3 path takes n >= 2 tokens and n - 1 fees, got ${tokens.length} and ${fees.length}`,
    );
  }
  const parts: Hex[] = [getAddress(tokens[0] as Address)];
  fees.forEach((fee, i) => {
    if (!Number.isInteger(fee) || fee < 0 || fee > MAX_FEE) {
      throw new RangeError(`fee ${fee} is not a uint24`);
    }
    parts.push(numberToHex(fee, { size: FEE_BYTES }), getAddress(tokens[i + 1] as Address));
  });
  return concat(parts).toLowerCase() as Hex;
}

export function decodeV3Path(path: Hex): { tokens: Address[]; fees: number[] } {
  const bytes = size(path);
  const hop = FEE_BYTES + ADDRESS_BYTES;
  if (bytes < ADDRESS_BYTES + hop || (bytes - ADDRESS_BYTES) % hop !== 0) {
    throw new RangeError(`${bytes} bytes is not a v3 path (20 + 23k bytes, k >= 1)`);
  }
  const tokens: Address[] = [getAddress(slice(path, 0, ADDRESS_BYTES))];
  const fees: number[] = [];
  for (let at = ADDRESS_BYTES; at < bytes; at += hop) {
    fees.push(hexToNumber(slice(path, at, at + FEE_BYTES)));
    tokens.push(getAddress(slice(path, at + FEE_BYTES, at + hop)));
  }
  return { tokens, fees };
}
