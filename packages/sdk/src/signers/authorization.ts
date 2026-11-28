import {
  AgentpayError,
  type Authorization7702,
  assertChainId,
  assertDelegateAllowed,
  BASE,
  ErrorCode,
} from '@agentpay/core';
import {
  concat,
  getAddress,
  type Hex,
  keccak256,
  numberToHex,
  pad,
  parseSignature,
  type Signature,
  toRlp,
} from 'viem';
import type { AuthorizationRequest } from './types.ts';

/** secp256k1's group order; EIP-7702 (like EIP-2) only accepts s <= N / 2. */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** Rules 1 and 2, before any signature: chainId 8453 (never 0) and an allow-listed delegate. */
export function assertAuthorizationRequest(request: AuthorizationRequest): void {
  assertChainId(request);
  assertDelegateAllowed(request.address);
  if (!Number.isSafeInteger(request.nonce) || request.nonce < 0) {
    throw new RangeError(`authorization nonce ${request.nonce} is not a non-negative integer`);
  }
}

/** `keccak256(0x05 ‖ rlp([chainId, address, nonce]))`, the digest an EIP-7702 tuple signs. */
export function authorizationHash(request: AuthorizationRequest): Hex {
  return keccak256(
    concat([
      '0x05',
      toRlp([
        request.chainId === 0 ? '0x' : numberToHex(request.chainId),
        getAddress(request.address),
        request.nonce === 0 ? '0x' : numberToHex(request.nonce),
      ]),
    ]),
  );
}

/** A 65-byte signature as `{ r, s, yParity }`, with s folded into the lower half order. */
export function lowSSignature(signature: Hex): { r: Hex; s: Hex; yParity: 0 | 1 } {
  let parsed: Signature;
  try {
    parsed = parseSignature(signature);
  } catch (cause) {
    throw new TypeError(`signer returned ${signature}, not a 65-byte secp256k1 signature`, {
      cause,
    });
  }
  let s = BigInt(parsed.s);
  let yParity = parsed.yParity;
  if (s > SECP256K1_N / 2n) {
    s = SECP256K1_N - s;
    yParity = yParity === 0 ? 1 : 0;
  }
  if (yParity !== 0 && yParity !== 1)
    throw new TypeError(`signature yParity ${yParity} is not 0/1`);
  return { r: pad(parsed.r, { size: 32 }), s: numberToHex(s, { size: 32 }), yParity };
}

/** The tuple serve accepts; only chainId 8453 gets here (assertAuthorizationRequest ran first). */
export function toAuthorization7702(
  request: AuthorizationRequest,
  signature: { r: Hex; s: Hex; yParity?: number | undefined },
): Authorization7702 {
  if (request.chainId !== BASE.id) {
    throw new AgentpayError(
      ErrorCode.CHAIN_ID_MISMATCH,
      `authorization chainId ${request.chainId} is not Base (${BASE.id})`,
    );
  }
  if (signature.yParity !== 0 && signature.yParity !== 1) {
    throw new TypeError(`authorization yParity ${signature.yParity} is not 0/1`);
  }
  return {
    chainId: BASE.id,
    address: getAddress(request.address),
    nonce: request.nonce,
    yParity: signature.yParity,
    r: pad(signature.r, { size: 32 }),
    s: pad(signature.s, { size: 32 }),
  };
}
