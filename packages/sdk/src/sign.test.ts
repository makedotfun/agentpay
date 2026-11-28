import {
  ADDR,
  AgentpayError,
  appDataOf,
  caliburDigest,
  ErrorCode,
  laneOf,
  type PayIntent,
  unwrapSignature,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { type Address, getAddress, recoverAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import { signPayment } from './sign.ts';
import { type AgentSigner, fromViemAccount } from './signers/index.ts';

const RECEIVER: Address = '0x00000000000000000000000000000000000000b0';
const RELAYER: Address = '0x00000000000000000000000000000000000000e0';
const STRANGER: Address = '0x00000000000000000000000000000000000000c0';
const FEE_TO: Address = '0x00000000000000000000000000000000000000f0';
const PAYMENT_ID = 'pay_sign-executor-0001';

const account = privateKeyToAccount(generatePrivateKey());

/** A direct USDC payment to RECEIVER, the shape pay() signs. */
function intent(): PayIntent {
  return {
    v: 2,
    chainId: 8453,
    payer: account.address,
    receiver: RECEIVER,
    buyToken: ADDR.USDC,
    buyAmount: 10_000n,
    sellToken: ADDR.USDC,
    sellAmountMax: 10_000n,
    validTo: 1_900_000_000,
    lane: laneOf(RECEIVER),
    seq: 0n,
    appData: appDataOf(PAYMENT_ID),
  };
}

/** The account as a signer whose signTypedData calls are counted. */
function spySigner(): AgentSigner {
  const signer = fromViemAccount(account);
  vi.spyOn(signer, 'signTypedData');
  return signer;
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AgentpayError);
  return (error as AgentpayError).code;
}

describe('signPayment: the batch executor is the payee the caller named (rule 5)', () => {
  it("binds a payee that names no relayer to the receiver itself, signed by the payer's root key", async () => {
    const signer = spySigner();
    const payment = await signPayment(intent(), { kind: 'direct' }, RECEIVER, {
      signer,
      paymentId: PAYMENT_ID,
    });
    expect(payment.batch.executor).toBe(getAddress(RECEIVER));
    const { signature } = unwrapSignature(payment.signature);
    const hash = caliburDigest(account.address, payment.batch);
    expect(await recoverAddress({ hash, signature })).toBe(account.address);
  });

  it('binds the relayer the payee named when it is the executor given', async () => {
    const payment = await signPayment(intent(), { kind: 'direct' }, RELAYER, {
      signer: spySigner(),
      paymentId: PAYMENT_ID,
      payeeExecutor: RELAYER,
    });
    expect(payment.batch.executor).toBe(getAddress(RELAYER));
  });

  it('signs a relayed payment with a fee, bound to the relayer the payer chose', async () => {
    const fee = { to: FEE_TO, amount: 25n };
    const relayed = { ...intent(), sellAmountMax: 10_025n, fee };
    const payment = await signPayment(relayed, { kind: 'direct' }, RELAYER, {
      signer: spySigner(),
      paymentId: PAYMENT_ID,
      payeeExecutor: RELAYER,
    });
    expect(payment.batch.executor).toBe(getAddress(RELAYER));
    expect(payment.intent.fee).toEqual(fee);
    // Two transfers: buyAmount to the receiver, the fee to fee.to.
    expect(payment.batch.batchedCall.calls).toHaveLength(2);
    expect(payment.batch.batchedCall.calls.every((c) => c.to === ADDR.USDC)).toBe(true);
  });

  it('refuses an executor other than the relayer the payee named, before signing', async () => {
    const signer = spySigner();
    const signing = signPayment(intent(), { kind: 'direct' }, STRANGER, {
      signer,
      paymentId: PAYMENT_ID,
      payeeExecutor: RELAYER,
    });
    expect(await refusal(signing)).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('refuses an executor other than the receiver when the payee named no relayer', async () => {
    const signer = spySigner();
    const signing = signPayment(intent(), { kind: 'direct' }, STRANGER, {
      signer,
      paymentId: PAYMENT_ID,
    });
    expect(await refusal(signing)).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('refuses address(0), which any relayer could submit, even when it is the one named', async () => {
    const signer = spySigner();
    const signing = signPayment(intent(), { kind: 'direct' }, ZERO_ADDRESS, {
      signer,
      paymentId: PAYMENT_ID,
      payeeExecutor: ZERO_ADDRESS,
    });
    expect(await refusal(signing)).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});

describe('signPayment: the domain of the Calibur the payer runs on', () => {
  it('signs under the delegate given (a payer already on v1.1.0), not the default v1.0.0', async () => {
    const payment = await signPayment(intent(), { kind: 'direct' }, RECEIVER, {
      signer: fromViemAccount(account),
      paymentId: PAYMENT_ID,
      delegate: ADDR.CALIBUR_V1_1,
    });
    const { signature } = unwrapSignature(payment.signature);
    const v11 = caliburDigest(account.address, payment.batch, ADDR.CALIBUR_V1_1);
    expect(await recoverAddress({ hash: v11, signature })).toBe(account.address);
    const v10 = caliburDigest(account.address, payment.batch);
    expect(await recoverAddress({ hash: v10, signature })).not.toBe(account.address);
  });

  it('refuses a delegate other than the one its authorization sets, before signing', async () => {
    const signer = spySigner();
    const authorization = await signer.signAuthorization({
      chainId: 8453,
      address: ADDR.CALIBUR,
      nonce: 0,
    });
    const signing = signPayment(intent(), { kind: 'direct' }, RECEIVER, {
      signer,
      paymentId: PAYMENT_ID,
      authorization,
      delegate: ADDR.CALIBUR_V1_1,
    });
    await expect(signing).rejects.toThrow(TypeError);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});
