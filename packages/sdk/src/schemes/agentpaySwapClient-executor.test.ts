import {
  ADDR,
  CALIBUR_ABI,
  ErrorCode,
  fromWire,
  SignedPaymentSchema,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { x402Client } from '@x402/core/client';
import type { PaymentRequirements } from '@x402/core/types';
import {
  type Address,
  concat,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  multicall3Abi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import { GAS_HEADROOM_BPS } from '../pay.ts';
import { MULTICALL3, QUOTER_V2_ABI } from '../route.ts';
import { fromViemAccount } from '../signers/viem.ts';
import {
  AgentpaySwapClientScheme,
  agentpaySwapExtra,
  agentpaySwapOffer,
} from './agentpaySwapClient.ts';
import { withPaymentId } from './common.ts';

const account = privateKeyToAccount(
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
);
const EXECUTOR = getAddress('0x00000000000000000000000000000000000000e1');

const SWAP: PaymentRequirements = {
  scheme: 'agentpay-swap',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: '10000',
  payTo: getAddress('0x00000000000000000000000000000000000000b0'),
  maxTimeoutSeconds: 120,
  extra: {
    delegate: ADDR.CALIBUR,
    executor: EXECUTOR,
    laneIndex: '0',
    sellTokens: [ADDR.WETH],
    maxValidToSeconds: 120,
  },
};

const withExecutor = (executor: unknown): PaymentRequirements => ({
  ...SWAP,
  extra: { ...SWAP.extra, executor },
});

describe('agentpay-swap: rule 5 from the 402 alone', () => {
  it("takes the 402's extra.executor, checksummed, as the batch's executor", () => {
    expect(agentpaySwapExtra(withExecutor(EXECUTOR.toLowerCase())).executor).toBe(EXECUTOR);
  });

  it('refuses extra.executor address(0) (EXECUTOR_NOT_PAYEE)', () => {
    expect(() => agentpaySwapExtra(withExecutor(ZERO_ADDRESS))).toThrow(
      expect.objectContaining({ code: ErrorCode.EXECUTOR_NOT_PAYEE }),
    );
  });

  it('a 402 naming address(0) is refused before anything is read or signed', async () => {
    const methods: string[] = [];
    const client = createClient({
      transport: custom(
        {
          async request({ method }) {
            methods.push(method);
            throw new Error(`unexpected RPC ${method}`);
          },
        },
        { retryCount: 0 },
      ),
    });
    const real = fromViemAccount(account);
    const signer = {
      address: real.address,
      signTypedData: vi.fn(real.signTypedData),
      signAuthorization: vi.fn(real.signAuthorization),
    };
    const scheme = new AgentpaySwapClientScheme({ client, signer, now: () => 1_900_000_000 });

    await expect(
      scheme.createPaymentPayload(2, withExecutor(ZERO_ADDRESS), {
        extensions: withPaymentId(undefined, 'zero-executor-0001'),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.EXECUTOR_NOT_PAYEE });
    expect(methods).toEqual([]);
    expect(signer.signAuthorization).not.toHaveBeenCalled();
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});

const withGas = (gasUsdc: unknown): PaymentRequirements => ({
  ...SWAP,
  extra: { ...SWAP.extra, gasUsdc },
});

/** Base as the scheme reads it: a Calibur-delegated payer, its WETH, its seq and QuoterV2. */
function baseClient() {
  return createClient({
    transport: custom(
      {
        async request({ method, params }) {
          if (method === 'eth_getCode') return concat(['0xef0100', ADDR.CALIBUR]);
          if (method !== 'eth_call') throw new Error(`unexpected RPC ${method}`);
          const { to, data } = (params as [{ to: Address; data: Hex }])[0];
          if (isAddressEqual(to, ADDR.WETH)) {
            return encodeFunctionResult({
              abi: erc20Abi,
              functionName: 'balanceOf',
              result: 10n ** 18n,
            });
          }
          if (isAddressEqual(to, account.address)) {
            return encodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', result: 0n });
          }
          if (isAddressEqual(to, MULTICALL3)) {
            const agg = decodeFunctionData({ abi: multicall3Abi, data });
            if (agg.functionName !== 'aggregate3')
              throw new Error(`unexpected ${agg.functionName}`);
            return encodeFunctionResult({
              abi: multicall3Abi,
              functionName: 'aggregate3',
              result: agg.args[0].map((c) => {
                const q = decodeFunctionData({ abi: QUOTER_V2_ABI, data: c.callData });
                if (q.functionName !== 'quoteExactOutputSingle') throw new Error('unexpected');
                return {
                  success: true,
                  returnData: encodeFunctionResult({
                    abi: QUOTER_V2_ABI,
                    functionName: 'quoteExactOutputSingle',
                    // ~2231 USDC/ETH: WETH wei per USDC base unit.
                    result: [448_100_000n * q.args[0].amount, 1n, 1, 80_000n],
                  }),
                };
              }),
            });
          }
          throw new Error(`unexpected eth_call to ${to}`);
        },
      },
      { retryCount: 0 },
    ),
  });
}

describe('agentpay-swap: headroom on the gas part of the 402', () => {
  it('offers amount + ceil(gasUsdc * GAS_HEADROOM_BPS / 10000)', () => {
    expect(GAS_HEADROOM_BPS).toBe(2_500);
    expect(agentpaySwapOffer(withGas('4000'))).toBe(11_000n);
    // Rounded up: a 1-unit gas rise is covered even when the gas part is 3 units.
    expect(agentpaySwapOffer(withGas('3'))).toBe(10_001n);
    expect(agentpaySwapOffer(withGas('0'))).toBe(10_000n);
  });

  it('offers exactly the amount to a payee that does not state its gas part', () => {
    expect(agentpaySwapExtra(SWAP).gasUsdc).toBe(0n);
    expect(agentpaySwapOffer(SWAP)).toBe(10_000n);
  });

  it('refuses a gas part that is not decimal USDC units, or more than the amount', () => {
    for (const bad of [12, '1.5', '-1', '0x10', '']) {
      expect(() => agentpaySwapOffer(withGas(bad))).toThrow(/extra\.gasUsdc .* is not decimal/);
    }
    expect(() => agentpaySwapOffer(withGas('10001'))).toThrow(/more than the amount 10000/);
  });

  it('signs the offer as buyAmount and x402Client sends it as accepted.amount', async () => {
    const scheme = new AgentpaySwapClientScheme({
      client: baseClient(),
      signer: fromViemAccount(account),
      now: () => 1_900_000_000,
    });
    // As createAgentpayFetch builds it: its own budget, not x402's spend controls.
    const client = new x402Client();
    client.setSpendControls(false);
    client.register('eip155:8453', scheme);
    const requirements = withGas('4000');
    const payload = await client.createPaymentPayload({
      x402Version: 2,
      resource: { url: 'http://payee.test/v1/echo' },
      accepts: [requirements],
      extensions: withPaymentId(undefined, 'gas-headroom-0001'),
    });
    const signed = fromWire(SignedPaymentSchema, payload.payload);
    expect(signed.intent.buyAmount).toBe(11_000n);
    expect(signed.intent.receiver).toBe(requirements.payTo);
    // The rest of what the payer accepted is the 402's, untouched.
    expect(payload.accepted).toEqual({ ...requirements, amount: '11000' });
    expect(requirements.amount).toBe('10000');
  });

  it('never lifts the offer above the x402 per-payment cap', async () => {
    const scheme = new AgentpaySwapClientScheme({
      client: baseClient(),
      signer: fromViemAccount(account),
      now: () => 1_900_000_000,
    });
    const payload = await scheme.createPaymentPayload(2, withGas('4000'), {
      extensions: withPaymentId(undefined, 'gas-headroom-0002'),
      maxAmountPerPayment: '10500',
    });
    expect(fromWire(SignedPaymentSchema, payload.payload).intent.buyAmount).toBe(10_500n);
  });
});
