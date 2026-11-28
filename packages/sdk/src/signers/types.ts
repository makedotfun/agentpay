import type { Authorization7702, CaliburTypedData } from '@agentpay/core';
import type { Address, Hex } from 'viem';

/** What an EIP-7702 authorization tuple commits to: `rlp([chainId, address, nonce])`. */
export interface AuthorizationRequest {
  /** Must be 8453; 0 (valid on every chain) is refused before any signature. */
  chainId: number;
  /** The delegate; must be on the allow-list. */
  address: Address;
  /** The payer's account nonce when the authorization is applied. */
  nonce: number;
}

/** The payer key, as agentpay needs it: Calibur batches and the one-time 7702 authorization. */
export interface AgentSigner {
  address: Address;
  /** A 65-byte secp256k1 signature over the Calibur `SignedBatchedCall` typed data. */
  signTypedData(typedData: CaliburTypedData): Promise<Hex>;
  signAuthorization(request: AuthorizationRequest): Promise<Authorization7702>;
}
