import {
  type Address,
  domainSeparator,
  type Hex,
  pad,
  recoverTypedDataAddress,
  slice,
  toFunctionSelector,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import golden from '../test/fixtures/fork-proof-digest.json' with { type: 'json' };
import {
  CALIBUR_ABI,
  caliburDigest,
  caliburDomain,
  caliburTypedData,
  encodeCaliburExecute,
  ROOT_KEY_HASH,
  unwrapSignature,
  wrapSignature,
} from './calibur.ts';
import { ADDR } from './chain.ts';
import type { SignedBatchedCall } from './types.ts';

// The fixture is the Base mainnet fork proof's Calibur encoding, computed under node (inputs from
// that proof's recorded Calibur output, payer key fixed to 0x…01, executor 0); its signature was
// reproduced independently by `cast wallet sign --data` (foundry 1.7.1).
const payer = golden.inputs.payer as Address;
const batch: SignedBatchedCall = {
  batchedCall: {
    calls: golden.batch.batchedCall.calls.map((c) => ({
      to: c.to as Address,
      value: BigInt(c.value),
      data: c.data as Hex,
    })),
    revertOnFailure: true,
  },
  nonce: BigInt(golden.batch.nonce),
  keyHash: golden.batch.keyHash as Hex,
  executor: golden.batch.executor as Address,
  deadline: BigInt(golden.batch.deadline),
};

describe('Calibur typed data (golden: the Calibur encoding of the fork proof)', () => {
  it('derives the fixture payer from the fixed key', () => {
    expect(privateKeyToAccount(golden.inputs.payerKey as Hex).address).toBe(payer);
  });

  it('builds the domain the fork proof signed under', () => {
    expect(caliburDomain(payer)).toEqual({
      name: 'Calibur',
      version: '1.0.0',
      chainId: 8453,
      verifyingContract: payer,
      salt: pad(ADDR.CALIBUR),
    });
    expect(batch.keyHash).toBe(ROOT_KEY_HASH);
  });

  it('hashes to the digest the fork proof computed', () => {
    expect(caliburDigest(payer, batch)).toBe(golden.digest);
  });

  it('signs to the same signature and wraps it the same way', async () => {
    const account = privateKeyToAccount(golden.inputs.payerKey as Hex);
    const sig = await account.signTypedData(caliburTypedData(payer, batch));
    expect(sig).toBe(golden.signature);
    expect(wrapSignature(sig)).toBe(golden.wrappedSignature);
    expect(unwrapSignature(golden.wrappedSignature as Hex)).toEqual({
      signature: golden.signature,
      hookData: '0x',
    });
    expect(
      await recoverTypedDataAddress({ ...caliburTypedData(payer, batch), signature: sig }),
    ).toBe(payer);
  });

  it('encodes execute(SignedBatchedCall, bytes) to the calldata the fork proof sent', () => {
    const data = encodeCaliburExecute(batch, golden.wrappedSignature as Hex);
    expect(data).toBe(golden.executeCalldata);
    // the selector the deployed Calibur bytecode dispatches on
    expect(slice(data, 0, 4)).toBe('0xc3c16ee4');
  });

  it('carries the getSeq(uint256) fragment for the nonce read', () => {
    const getSeq = CALIBUR_ABI.find((f) => f.name === 'getSeq');
    expect(getSeq && toFunctionSelector(getSeq)).toBe('0x6a1ea88d');
  });

  it('changes the digest when the executor is bound', () => {
    const bound = { ...batch, executor: golden.inputs.payee as Address };
    expect(caliburDigest(payer, bound)).not.toBe(golden.digest);
  });
});

describe('Calibur domain per delegate (fork proof: v1.1.0 at FORK_BLOCK)', () => {
  // Payer A of the proof, delegated to v1.1.0 on a Base fork; its eip712Domain() read back as
  // name Calibur, version 1.0.0, chainId 8453, verifyingContract A, salt = the v1.1.0 address.
  const proofPayer: Address = '0x0066B6A3753C6F84054380D225b5396E1EFC5892';

  it('salts the domain with the delegate the payer carries, as eip712Domain() reads on-chain', () => {
    expect(caliburDomain(proofPayer, ADDR.CALIBUR_V1_1)).toEqual({
      name: 'Calibur',
      version: '1.0.0',
      chainId: 8453,
      verifyingContract: proofPayer,
      salt: '0x000000000000000000000000000000005c84F8Fd50b21CAC312528A64437030e',
    });
    expect(caliburDomain(proofPayer)).toEqual(caliburDomain(proofPayer, ADDR.CALIBUR));
  });

  it('gives each deployment its own domain separator for the same payer', () => {
    const separator = (delegate: typeof ADDR.CALIBUR | typeof ADDR.CALIBUR_V1_1) =>
      domainSeparator({ domain: caliburDomain(proofPayer, delegate) });
    expect(separator(ADDR.CALIBUR)).toBe(
      '0x0420ee662dc5a70b1c3dadff6db58dcf8f7ea36f470ed9181b08c54bc1c09c30',
    );
    expect(separator(ADDR.CALIBUR_V1_1)).toBe(
      '0xe339b22218cd3e755740cd62c2e9634173785c01a1d3c537737f2e3c39348324',
    );
  });

  it('keeps the v1.0.0 digest as the default and moves it for v1.1.0', async () => {
    expect(caliburDigest(payer, batch, ADDR.CALIBUR)).toBe(golden.digest);
    const v11 = caliburDigest(payer, batch, ADDR.CALIBUR_V1_1);
    expect(v11).not.toBe(golden.digest);
    // the golden (v1.0.0-salt) signature recovers to someone else under the v1.1.0 domain
    const recovered = await recoverTypedDataAddress({
      ...caliburTypedData(payer, batch, ADDR.CALIBUR_V1_1),
      signature: golden.signature as Hex,
    });
    expect(recovered).not.toBe(payer);
    const account = privateKeyToAccount(golden.inputs.payerKey as Hex);
    const sig = await account.signTypedData(caliburTypedData(payer, batch, ADDR.CALIBUR_V1_1));
    expect(
      await recoverTypedDataAddress({
        ...caliburTypedData(payer, batch, ADDR.CALIBUR_V1_1),
        signature: sig,
      }),
    ).toBe(payer);
  });
});
