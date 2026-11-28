import {
  type Address,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  hashTypedData,
  pad,
} from 'viem';
import { BASE, type CaliburDelegate, DEFAULT_DELEGATE } from './chain.ts';
import type { SignedBatchedCall } from './types.ts';

// Calibur's EIP-712 surface for `execute(SignedBatchedCall, bytes wrappedSignature)`, as the
// Base mainnet fork proof signed it. The domain's verifyingContract is the delegated payer EOA
// itself, and the salt is the Calibur implementation the payer is delegated to: v1.0.0 and
// v1.1.0 share name and version, so only the salt tells their digests apart, and a signature for
// the wrong one reverts (shown on a Base fork with a payer delegated to v1.1.0). Both deployments
// pack a uint96 salt prefix above the address; agentpay signs for prefix 0, the value until the
// account itself calls updateSalt.

/** The root key's keyHash: the EOA's own secp256k1 key signs. */
export const ROOT_KEY_HASH: Hex =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

export interface CaliburDomain {
  name: 'Calibur';
  version: '1.0.0';
  chainId: typeof BASE.id;
  verifyingContract: Address;
  salt: Hex;
}

/** `delegate`: the Calibur the payer carries, or its first authorization targets. */
export function caliburDomain(
  payer: Address,
  delegate: CaliburDelegate = DEFAULT_DELEGATE,
): CaliburDomain {
  return {
    name: 'Calibur',
    version: '1.0.0',
    chainId: BASE.id,
    verifyingContract: payer,
    salt: pad(delegate),
  };
}

export const CALIBUR_TYPES = {
  SignedBatchedCall: [
    { name: 'batchedCall', type: 'BatchedCall' },
    { name: 'nonce', type: 'uint256' },
    { name: 'keyHash', type: 'bytes32' },
    { name: 'executor', type: 'address' },
    { name: 'deadline', type: 'uint256' },
  ],
  BatchedCall: [
    { name: 'calls', type: 'Call[]' },
    { name: 'revertOnFailure', type: 'bool' },
  ],
  Call: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
  ],
} as const;

export interface CaliburTypedData {
  domain: CaliburDomain;
  types: typeof CALIBUR_TYPES;
  primaryType: 'SignedBatchedCall';
  message: SignedBatchedCall;
}

/** The `signTypedData` argument a payer delegated to `delegate` signs for one batch. */
export function caliburTypedData(
  payer: Address,
  batch: SignedBatchedCall,
  delegate: CaliburDelegate = DEFAULT_DELEGATE,
): CaliburTypedData {
  return {
    domain: caliburDomain(payer, delegate),
    types: CALIBUR_TYPES,
    primaryType: 'SignedBatchedCall',
    message: batch,
  };
}

/** The EIP-712 digest Calibur recovers the root key's signature against. */
export function caliburDigest(
  payer: Address,
  batch: SignedBatchedCall,
  delegate: CaliburDelegate = DEFAULT_DELEGATE,
): Hex {
  return hashTypedData(caliburTypedData(payer, batch, delegate));
}

/** Calibur's `wrappedSignature`: abi.encode(bytes signature, bytes hookData), hookData empty by default. */
export function wrapSignature(sig: Hex, hookData: Hex = '0x'): Hex {
  return encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [sig, hookData]);
}

export function unwrapSignature(wrapped: Hex): { signature: Hex; hookData: Hex } {
  const [signature, hookData] = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes' }],
    wrapped,
  );
  return { signature, hookData };
}

/** The Calibur fragments agentpay calls: `execute(SignedBatchedCall, bytes)` and the nonce `getSeq`. */
export const CALIBUR_ABI = [
  {
    type: 'function',
    name: 'execute',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'signedBatchedCall',
        type: 'tuple',
        internalType: 'struct SignedBatchedCall',
        components: [
          {
            name: 'batchedCall',
            type: 'tuple',
            internalType: 'struct BatchedCall',
            components: [
              {
                name: 'calls',
                type: 'tuple[]',
                internalType: 'struct Call[]',
                components: [
                  { name: 'to', type: 'address' },
                  { name: 'value', type: 'uint256' },
                  { name: 'data', type: 'bytes' },
                ],
              },
              { name: 'revertOnFailure', type: 'bool' },
            ],
          },
          { name: 'nonce', type: 'uint256' },
          { name: 'keyHash', type: 'bytes32' },
          { name: 'executor', type: 'address' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      { name: 'wrappedSignature', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'getSeq',
    stateMutability: 'view',
    inputs: [{ name: 'key', type: 'uint256' }],
    outputs: [{ name: 'seq', type: 'uint256' }],
  },
] as const;

/** Calldata for `payer.execute(batch, wrappedSignature)`: the payee's executor sends it to the payer EOA. */
export function encodeCaliburExecute(batch: SignedBatchedCall, wrappedSignature: Hex): Hex {
  return encodeFunctionData({
    abi: CALIBUR_ABI,
    functionName: 'execute',
    args: [batch, wrappedSignature],
  });
}
