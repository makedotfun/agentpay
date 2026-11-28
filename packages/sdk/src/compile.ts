import {
  ADDR,
  AgentpayError,
  type CaliburCall,
  ErrorCode,
  type PayIntent,
  type Route,
} from '@agentpay/core';
import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
} from 'viem';
import { decodeV3Path, encodeExecute, encodeV3ExactOut } from './ur.ts';

export const PERMIT2_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint160' },
      { name: 'expiration', type: 'uint48' },
    ],
    outputs: [],
  },
] as const;

/**
 * The exact Calibur call list a PayIntent compiles to. The SDK signs it and serve recompiles it
 * from the same (intent, route) and requires byte-equality, so it must stay a pure function.
 *
 * v3: sellToken.approve(Permit2, sellAmountMax) → Permit2.approve(sellToken, UR, sellAmountMax,
 * validTo) → UR.execute([V3_SWAP_EXACT_OUT], …, validTo) → [sellToken.transfer(gasLeg)] →
 * Permit2.approve(sellToken, UR, 0, 0), which zeroes the residual allowance.
 * direct: buyToken.transfer(receiver, buyAmount) → [sellToken.transfer(gasLeg)].
 *
 * With a fee above 0 (relay mode) the swap pays the PAYER buyAmount + fee.amount, which then
 * pays it out: … → UR.execute(…) → buyToken.transfer(receiver, buyAmount) →
 * buyToken.transfer(fee.to, fee.amount) → Permit2.approve(…, 0, 0); direct: the same two
 * transfers. The fee reimburses the relayer's gas, so a fee and a gasLeg never compile together.
 * A fee of 0 compiles byte-identical to no fee.
 */
export function compileCalls(intent: PayIntent, route: Route): CaliburCall[] {
  const fee = intent.fee !== undefined && intent.fee.amount > 0n ? intent.fee : undefined;
  const gasLeg =
    intent.gasLeg !== undefined && intent.gasLeg.amount > 0n
      ? [call(intent.sellToken, transfer(intent.gasLeg.to, intent.gasLeg.amount))]
      : [];
  if (fee !== undefined && gasLeg.length > 0) {
    throw new AgentpayError(
      ErrorCode.FEE_MISMATCH,
      `an intent with a fee carries no gasLeg: the fee of ${fee.amount} already pays the relayer's gas`,
    );
  }
  // Relay mode: the payer receives buyAmount + fee and pays both legs out of its own account.
  const payOut =
    fee === undefined
      ? []
      : [
          call(intent.buyToken, transfer(intent.receiver, intent.buyAmount)),
          call(intent.buyToken, transfer(fee.to, fee.amount)),
        ];
  const sameToken = isAddressEqual(intent.sellToken, intent.buyToken);

  if (route.kind === 'direct') {
    if (!sameToken) {
      throw mismatch(
        `a direct route needs sellToken == buyToken, got ${intent.sellToken} and ${intent.buyToken}`,
      );
    }
    if (fee !== undefined) return payOut;
    return [call(intent.buyToken, transfer(intent.receiver, intent.buyAmount)), ...gasLeg];
  }

  if (sameToken) {
    throw mismatch(`sellToken == buyToken (${intent.buyToken}) compiles only as a direct route`);
  }
  const { tokens, fees } = decodeV3Path(route.path);
  if (!isAddressEqual(tokens[0] as Address, intent.buyToken)) {
    throw mismatch(`the exact-out path starts at ${tokens[0]}, not buyToken ${intent.buyToken}`);
  }
  if (!isAddressEqual(tokens[tokens.length - 1] as Address, intent.sellToken)) {
    throw mismatch(
      `the exact-out path ends at ${tokens[tokens.length - 1]}, not sellToken ${intent.sellToken}`,
    );
  }
  if (fees.length !== route.fees.length || fees.some((fee, i) => fee !== route.fees[i])) {
    throw mismatch(
      `route.fees [${route.fees.join(', ')}] differ from the path's [${fees.join(', ')}]`,
    );
  }

  const deadline = BigInt(intent.validTo);
  const swap = encodeV3ExactOut({
    recipient: fee === undefined ? intent.receiver : intent.payer,
    amountOut: fee === undefined ? intent.buyAmount : intent.buyAmount + fee.amount,
    amountInMax: intent.sellAmountMax,
    path: route.path,
    payerIsUser: true,
  });
  return [
    call(intent.sellToken, approve(ADDR.PERMIT2, intent.sellAmountMax)),
    call(ADDR.PERMIT2, permit2Approve(intent.sellToken, intent.sellAmountMax, intent.validTo)),
    call(ADDR.UNIVERSAL_ROUTER, encodeExecute(swap.command, [swap.input], deadline)),
    ...payOut,
    ...gasLeg,
    call(ADDR.PERMIT2, permit2Approve(intent.sellToken, 0n, 0)),
  ];
}

function call(to: Address, data: Hex): CaliburCall {
  return { to: getAddress(to), value: 0n, data };
}

function transfer(to: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
}

function approve(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}

function permit2Approve(token: Address, amount: bigint, expiration: number): Hex {
  return encodeFunctionData({
    abi: PERMIT2_ABI,
    functionName: 'approve',
    args: [token, ADDR.UNIVERSAL_ROUTER, amount, expiration],
  });
}

function mismatch(detail: string): AgentpayError {
  return new AgentpayError(ErrorCode.CALLS_MISMATCH, `route does not fit the intent: ${detail}`);
}
