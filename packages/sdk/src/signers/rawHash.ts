import type { Authorization7702, CaliburTypedData } from '@agentpay/core';
import {
  type Address,
  getAddress,
  type Hex,
  hashTypedData,
  isAddressEqual,
  recoverAddress,
  serializeSignature,
} from 'viem';
import {
  assertAuthorizationRequest,
  authorizationHash,
  lowSSignature,
  toAuthorization7702,
} from './authorization.ts';
import type { AgentSigner, AuthorizationRequest } from './types.ts';

export interface RawHashSource {
  address: Address;
  /** Signs a 32-byte digest as-is (no EIP-191 prefix) and returns the 65-byte r ‖ s ‖ v. */
  signHash(hash: Hex): Promise<Hex>;
}

/**
 * Rule 7: a key that only signs raw digests (CDP `signEvmHash`, an HSM) as an AgentSigner. The
 * 7702 tuple is built here, `signHash(keccak256(0x05 ‖ rlp([8453, CALIBUR, nonce])))`, and its
 * `{ r, s, yParity }` assembled client-side; every signature must recover to `address`.
 */
export function fromRawHashSigner(source: RawHashSource): AgentSigner {
  const address = getAddress(source.address);

  async function signDigest(hash: Hex): Promise<{ r: Hex; s: Hex; yParity: 0 | 1 }> {
    const signature = lowSSignature(await source.signHash(hash));
    const recovered = await recoverAddress({ hash, signature });
    if (!isAddressEqual(recovered, address)) {
      throw new Error(`raw-hash signer for ${address} returned a signature from ${recovered}`);
    }
    return signature;
  }

  return {
    address,
    async signTypedData(typedData: CaliburTypedData): Promise<Hex> {
      return serializeSignature(await signDigest(hashTypedData(typedData)));
    },
    async signAuthorization(request: AuthorizationRequest): Promise<Authorization7702> {
      assertAuthorizationRequest(request);
      return toAuthorization7702(request, await signDigest(authorizationHash(request)));
    },
  };
}
