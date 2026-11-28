import { createRequire } from 'node:module';
import {
  ADDR,
  AgentpayError,
  type CaliburCall,
  caliburDigest,
  ErrorCode,
  type PayIntent,
  type Route,
} from '@agentpay/core';
import { type Address, decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import digestGolden from '../../core/test/fixtures/fork-proof-digest.json' with { type: 'json' };
import golden from '../test/fixtures/fork-proof-calls.json' with { type: 'json' };
import { compileCalls, PERMIT2_ABI } from './compile.ts';
import {
  decodeV3Path,
  encodeExecute,
  encodeV3ExactOut,
  encodeV3Path,
  UNIVERSAL_ROUTER_ABI,
  V3_EXACT_OUT_INPUT,
} from './ur.ts';

// The UR SDK's ESM build has extensionless imports Node cannot resolve; its CJS build loads.
const ur: typeof import('@uniswap/universal-router-sdk') = createRequire(import.meta.url)(
  '@uniswap/universal-router-sdk',
);

const asCall = (c: { to: string; value: string; data: string }): CaliburCall => ({
  to: c.to as Address,
  value: BigInt(c.value),
  data: c.data as Hex,
});

const payee = golden.inputs.payee as Address;
const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';

/** The fork proof's Calibur swap as a PayIntent: payer A pays B exactly 10 USDC from WETH. */
const intent: PayIntent = {
  v: 2,
  chainId: 8453,
  payer: digestGolden.inputs.payer as Address,
  receiver: payee,
  buyToken: ADDR.USDC,
  buyAmount: BigInt(golden.inputs.out),
  sellToken: ADDR.WETH,
  sellAmountMax: BigInt(golden.inputs.amountInMax),
  validTo: Number(golden.inputs.deadline),
  lane: 0n,
  seq: 0n,
  appData: `0x${'00'.repeat(32)}`,
};

const route: Route = {
  kind: 'v3',
  path: encodeV3Path([ADDR.USDC, ADDR.WETH], [golden.inputs.fee]),
  fees: [golden.inputs.fee],
  quotedIn: BigInt(golden.inputs.quoteIn),
};

const proveCalls = golden.calls.map(asCall);

describe('compileCalls (golden: the Calibur batch of the fork proof)', () => {
  it("emits the Base mainnet fork proof's three calls byte for byte, then zeroes the Permit2 residual", () => {
    expect(compileCalls(intent, route)).toEqual([...proveCalls, asCall(golden.residualZero)]);
  });

  it("is the same encoding core's digest fixture signed", () => {
    expect(proveCalls).toEqual(digestGolden.batch.batchedCall.calls.map(asCall));
    const batch = {
      batchedCall: {
        calls: compileCalls(intent, route).slice(0, 3),
        revertOnFailure: true as const,
      },
      nonce: BigInt(digestGolden.batch.nonce),
      keyHash: digestGolden.batch.keyHash as Hex,
      executor: digestGolden.batch.executor as Address,
      deadline: BigInt(digestGolden.batch.deadline),
    };
    expect(caliburDigest(intent.payer, batch)).toBe(digestGolden.digest);
  });

  it('decodes to the relayer verify order', () => {
    const [approve, permit2, execute, zero, ...rest] = compileCalls(intent, route);
    expect(rest).toEqual([]);
    expect(approve?.to).toBe(ADDR.WETH);
    expect(permit2?.to).toBe(ADDR.PERMIT2);
    expect(decodeFunctionData({ abi: PERMIT2_ABI, data: permit2?.data as Hex }).args).toEqual([
      ADDR.WETH,
      ADDR.UNIVERSAL_ROUTER,
      intent.sellAmountMax,
      intent.validTo,
    ]);
    expect(execute?.to).toBe(ADDR.UNIVERSAL_ROUTER);
    expect(
      decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: execute?.data as Hex }).args,
    ).toEqual(['0x01', [golden.inputs.swapInput], BigInt(intent.validTo)]);
    expect(decodeFunctionData({ abi: PERMIT2_ABI, data: zero?.data as Hex }).args).toEqual([
      ADDR.WETH,
      ADDR.UNIVERSAL_ROUTER,
      0n,
      0,
    ]);
    for (const c of compileCalls(intent, route)) expect(c.value).toBe(0n);
  });

  it('puts the gasLeg sellToken.transfer between the swap and the residual zeroing', () => {
    const gasLeg = {
      to: golden.inputs.gasLeg.to as Address,
      amount: BigInt(golden.inputs.gasLeg.amount),
    };
    expect(compileCalls({ ...intent, gasLeg }, route)).toEqual([
      ...proveCalls,
      asCall(golden.gasLeg),
      asCall(golden.residualZero),
    ]);
    expect(compileCalls({ ...intent, gasLeg: { ...gasLeg, amount: 0n } }, route)).toEqual(
      compileCalls(intent, route),
    );
  });

  it('compiles a two-hop route for a sellToken other than WETH', () => {
    const path = encodeV3Path([ADDR.USDC, ADDR.WETH, CBBTC], [500, 3000]);
    const calls = compileCalls(
      { ...intent, sellToken: CBBTC, sellAmountMax: 12_000n },
      { kind: 'v3', path, fees: [500, 3000], quotedIn: 11_900n },
    );
    expect(calls.map((c) => c.to)).toEqual([
      CBBTC,
      ADDR.PERMIT2,
      ADDR.UNIVERSAL_ROUTER,
      ADDR.PERMIT2,
    ]);
    const swap = encodeV3ExactOut({
      recipient: payee,
      amountOut: intent.buyAmount,
      amountInMax: 12_000n,
      path,
      payerIsUser: true,
    });
    expect(calls[2]?.data).toBe(encodeExecute('0x01', [swap.input], BigInt(intent.validTo)));
  });
});

describe('compileCalls: direct route', () => {
  const direct: PayIntent = { ...intent, sellToken: ADDR.USDC, sellAmountMax: intent.buyAmount };

  it('is one USDC.transfer(receiver, buyAmount)', () => {
    expect(compileCalls(direct, { kind: 'direct' })).toEqual([asCall(golden.direct)]);
  });

  it('appends the gasLeg as a second transfer', () => {
    const gasLeg = { to: golden.inputs.gasLeg.to as Address, amount: 25_000n };
    const calls = compileCalls({ ...direct, gasLeg }, { kind: 'direct' });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(asCall(golden.direct));
    expect(calls[1]?.to).toBe(ADDR.USDC);
    expect(calls[1]?.data).toBe(
      `0xa9059cbb${gasLeg.to.slice(2).toLowerCase().padStart(64, '0')}${(25_000).toString(16).padStart(64, '0')}`,
    );
  });
});

describe('compileCalls: a relay fee', () => {
  const FEE_TO: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
  const fee = { to: FEE_TO, amount: 25_000n };
  const transferData = (to: Address, amount: bigint) =>
    `0xa9059cbb${to.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`;

  it('compiles a fee of 0 byte-identical to no fee (the fork golden), on either route', () => {
    const zero = { to: FEE_TO, amount: 0n };
    expect(compileCalls({ ...intent, fee: zero }, route)).toEqual([
      ...proveCalls,
      asCall(golden.residualZero),
    ]);
    const direct: PayIntent = { ...intent, sellToken: ADDR.USDC, sellAmountMax: intent.buyAmount };
    expect(compileCalls({ ...direct, fee: zero }, { kind: 'direct' })).toEqual([
      asCall(golden.direct),
    ]);
  });

  it('v3: swaps buyAmount + fee to the PAYER, then transfers buyAmount to the receiver and the fee to fee.to', () => {
    const sellAmountMax = intent.sellAmountMax + 10n ** 13n;
    const calls = compileCalls({ ...intent, sellAmountMax, fee }, route);
    expect(calls.map((c) => c.to)).toEqual([
      ADDR.WETH,
      ADDR.PERMIT2,
      ADDR.UNIVERSAL_ROUTER,
      ADDR.USDC,
      ADDR.USDC,
      ADDR.PERMIT2,
    ]);
    const swap = encodeV3ExactOut({
      recipient: intent.payer,
      amountOut: intent.buyAmount + fee.amount,
      amountInMax: sellAmountMax,
      path: route.path,
      payerIsUser: true,
    });
    expect(calls[2]?.data).toBe(encodeExecute('0x01', [swap.input], BigInt(intent.validTo)));
    expect(calls[3]?.data).toBe(transferData(payee, intent.buyAmount));
    expect(calls[4]?.data).toBe(transferData(FEE_TO, fee.amount));
    expect(calls[5]).toEqual(asCall(golden.residualZero));
    for (const c of calls) expect(c.value).toBe(0n);
  });

  it('direct: two USDC transfers, buyAmount to the receiver then the fee to fee.to', () => {
    const direct: PayIntent = {
      ...intent,
      sellToken: ADDR.USDC,
      sellAmountMax: intent.buyAmount + fee.amount,
      fee,
    };
    const calls = compileCalls(direct, { kind: 'direct' });
    expect(calls).toEqual([
      asCall(golden.direct),
      { to: ADDR.USDC, value: 0n, data: transferData(FEE_TO, fee.amount) },
    ]);
  });

  it('refuses a fee together with a gasLeg as FEE_MISMATCH: the fee already pays the gas', () => {
    const gasLeg = { to: payee, amount: 1n };
    expect(() => compileCalls({ ...intent, fee, gasLeg }, route)).toThrow(
      expect.objectContaining({ code: ErrorCode.FEE_MISMATCH }),
    );
    expect(() =>
      compileCalls({ ...intent, sellToken: ADDR.USDC, fee, gasLeg }, { kind: 'direct' }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.FEE_MISMATCH }));
  });
});

describe('compileCalls: refusals', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof AgentpayError ? e.code : e;
    }
    return 'no throw';
  };

  it('throws CALLS_MISMATCH when the route does not fit the intent', () => {
    expect(code(() => compileCalls(intent, { kind: 'direct' }))).toBe(ErrorCode.CALLS_MISMATCH);
    expect(code(() => compileCalls({ ...intent, sellToken: ADDR.USDC }, route))).toBe(
      ErrorCode.CALLS_MISMATCH,
    );
    // input-first (exact-in order) path
    const forward = encodeV3Path([ADDR.WETH, ADDR.USDC], [500]);
    expect(code(() => compileCalls(intent, { ...route, path: forward }))).toBe(
      ErrorCode.CALLS_MISMATCH,
    );
    expect(code(() => compileCalls({ ...intent, sellToken: CBBTC }, route))).toBe(
      ErrorCode.CALLS_MISMATCH,
    );
    expect(code(() => compileCalls(intent, { ...route, fees: [3000] }))).toBe(
      ErrorCode.CALLS_MISMATCH,
    );
  });
});

describe('UR encoding vs @uniswap/universal-router-sdk 5.16.2 (UR v2.1.2)', () => {
  const sdkPlan = (params: unknown[]) =>
    new ur.RoutePlanner().addCommand(
      ur.CommandType.V3_SWAP_EXACT_OUT,
      params,
      false,
      ur.UniversalRouterVersion.V2_1_2,
    );

  it("encodes V3_SWAP_EXACT_OUT as the SDK's 6-field v2.1.1+ input", () => {
    const p = {
      recipient: payee,
      amountOut: intent.buyAmount,
      amountInMax: intent.sellAmountMax,
      path: route.path,
      payerIsUser: true,
    };
    const ours = encodeV3ExactOut(p);
    const theirs = sdkPlan([p.recipient, p.amountOut, p.amountInMax, p.path, p.payerIsUser, []]);
    expect(ours.command).toBe(theirs.commands);
    expect(ours.input).toBe(theirs.inputs[0]);
    expect(ours.input).toBe(golden.inputs.swapInput);
    expect(V3_EXACT_OUT_INPUT.map((x) => x.name)).toEqual([
      'recipient',
      'amountOut',
      'amountInMax',
      'path',
      'payerIsUser',
      'minHopPriceX36',
    ]);
  });

  it('matches on a two-hop path, payerIsUser false and price floors', () => {
    const path = encodeV3Path([ADDR.USDC, ADDR.WETH, CBBTC], [100, 3000]);
    const floors = [3n * 10n ** 35n, 7n];
    const ours = encodeV3ExactOut({
      recipient: CBBTC,
      amountOut: 123_456_789n,
      amountInMax: 2n ** 200n,
      path,
      payerIsUser: false,
      minHopPriceX36: floors,
    });
    const theirs = sdkPlan([CBBTC, 123_456_789n, 2n ** 200n, path, false, floors]);
    expect(ours.input).toBe(theirs.inputs[0]);
    expect(decodeV3Path(path).fees).toEqual([100, 3000]);
  });

  it("encodes execute(commands, inputs, deadline) as the SDK's router interface does", () => {
    const { command, input } = encodeV3ExactOut({
      recipient: payee,
      amountOut: intent.buyAmount,
      amountInMax: intent.sellAmountMax,
      path: route.path,
      payerIsUser: true,
    });
    const deadline = BigInt(intent.validTo);
    expect(encodeExecute(command, [input], deadline)).toBe(
      ur.SwapRouter.INTERFACE.encodeFunctionData('execute(bytes,bytes[],uint256)', [
        command,
        [input],
        deadline,
      ]),
    );
    expect(encodeExecute(command, [input], deadline)).toBe(golden.calls[2]?.data);
    expect(() => encodeExecute('0x0101', [input], deadline)).toThrow(RangeError);
  });
});
