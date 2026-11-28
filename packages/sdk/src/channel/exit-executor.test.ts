import {
  ADDR,
  CALIBUR_ABI,
  type ChannelConfig,
  caliburTypedData,
  ErrorCode,
  unwrapSignature,
  ZERO_ADDRESS,
} from '@agentpay/core';
import {
  type Address,
  concat,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  recoverTypedDataAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import { fromViemAccount } from '../signers/viem.ts';
import { signExit } from './exit.ts';

const account = privateKeyToAccount(
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
);
const RELAYER: Address = getAddress('0x00000000000000000000000000000000000000e1');
const CHANNEL_ID: Hex = `0x${'c1'.repeat(32)}`;

const config: ChannelConfig = {
  payer: account.address,
  payerAuthorizer: ZERO_ADDRESS,
  receiver: getAddress('0x00000000000000000000000000000000000000b0'),
  receiverAuthorizer: getAddress('0x00000000000000000000000000000000000000a1'),
  token: ADDR.USDC,
  withdrawDelay: 900,
  salt: `0x${'00'.repeat(31)}01`,
};

/** A payer already on Calibur v1.0 at exit seq 3; every RPC is recorded. */
function clientOf(methods: string[]) {
  return createClient({
    transport: custom(
      {
        async request({ method, params }) {
          methods.push(method);
          if (method === 'eth_getCode') return concat(['0xef0100', ADDR.CALIBUR]);
          if (method === 'eth_call') {
            const { to, data } = (params as [{ to: Address; data: Hex }])[0];
            const call = decodeFunctionData({ abi: CALIBUR_ABI, data });
            if (!isAddressEqual(to, account.address) || call.functionName !== 'getSeq') {
              throw new Error(`unexpected eth_call to ${to}`);
            }
            return encodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', result: 3n });
          }
          throw new Error(`unexpected RPC ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
}

function signerOf() {
  const real = fromViemAccount(account);
  return {
    address: real.address,
    signTypedData: vi.fn(real.signTypedData),
    signAuthorization: vi.fn(real.signAuthorization),
  };
}

describe('signExit: rule 5 for the relayer the payer chose', () => {
  it('binds the batch, and phase 2 gas leg, to that relayer', async () => {
    const methods: string[] = [];
    const signer = signerOf();
    const exit = await signExit({
      client: clientOf(methods),
      signer,
      channelId: CHANNEL_ID,
      config,
      relayer: RELAYER,
      phase: 'finalize',
      amount: 5_000_000n,
      gasLeg: 20_000n,
      deadline: 1_900_003_600n,
    });

    expect(exit.batch.executor).toBe(RELAYER);
    expect(exit.batch.batchedCall.calls[1]).toEqual({
      to: ADDR.USDC,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [RELAYER, 20_000n],
      }),
    });
    const recovered = await recoverTypedDataAddress({
      ...caliburTypedData(account.address, exit.batch),
      signature: unwrapSignature(exit.signature).signature,
    });
    expect(recovered).toBe(account.address);
  });

  it('refuses address(0) as the relayer (EXECUTOR_NOT_PAYEE) before anything is read or signed', async () => {
    const methods: string[] = [];
    const signer = signerOf();
    for (const phase of ['initiate', 'finalize'] as const) {
      await expect(
        signExit({
          client: clientOf(methods),
          signer,
          channelId: CHANNEL_ID,
          config,
          relayer: ZERO_ADDRESS,
          phase,
          amount: 5_000_000n,
          deadline: 1_900_003_600n,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.EXECUTOR_NOT_PAYEE });
    }
    expect(methods).toEqual([]);
    expect(signer.signAuthorization).not.toHaveBeenCalled();
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});
