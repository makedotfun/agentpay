import type { Authorization7702, CaliburTypedData } from '@agentpay/core';
import type { Hex, LocalAccount } from 'viem';
import { assertAuthorizationRequest, toAuthorization7702 } from './authorization.ts';
import type { AgentSigner, AuthorizationRequest } from './types.ts';

/** A viem LocalAccount (privateKeyToAccount, mnemonicToAccount, …) as an AgentSigner. */
export function fromViemAccount(account: LocalAccount): AgentSigner {
  return {
    address: account.address,
    signTypedData(typedData: CaliburTypedData): Promise<Hex> {
      return account.signTypedData(typedData);
    },
    async signAuthorization(request: AuthorizationRequest): Promise<Authorization7702> {
      assertAuthorizationRequest(request);
      if (account.signAuthorization === undefined) {
        throw new TypeError(`account ${account.address} cannot sign EIP-7702 authorizations`);
      }
      const signed = await account.signAuthorization({
        address: request.address,
        chainId: request.chainId,
        nonce: request.nonce,
      });
      return toAuthorization7702(request, signed);
    },
  };
}
