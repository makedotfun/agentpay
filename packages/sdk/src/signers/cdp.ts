import { type Address, getAddress, type Hex } from 'viem';
import { fromRawHashSigner } from './rawHash.ts';
import type { AgentSigner } from './types.ts';

/**
 * The `@coinbase/cdp-sdk` release fromCdpAccount was built and fork-proven against (the
 * lockfile's resolution of the optional peer `^1.60.0`). Its `evm.signHash` is the CDP API's
 * signEvmHash: a raw secp256k1 signature over 32 bytes, no EIP-191 prefix.
 */
export const CDP_SDK_VERSION = '1.60.0';

/** The slice of a cdp-sdk `CdpClient` that fromCdpAccount signs through. */
export interface CdpHashClient {
  evm: {
    signHash(options: {
      address: Address;
      hash: Hex;
      idempotencyKey?: string;
    }): Promise<{ signature: Hex }>;
  };
}

/** A CdpHashClient that can also find or create the named server account it signs for. */
export interface CdpAccountClient extends CdpHashClient {
  evm: CdpHashClient['evm'] & {
    getOrCreateAccount(options: { name: string }): Promise<{ address: Address }>;
  };
}

/** Unset fields fall back to CDP_API_KEY_ID, CDP_API_KEY_SECRET and CDP_WALLET_SECRET. */
export interface CdpClientOptions {
  apiKeyId?: string;
  apiKeySecret?: string;
  walletSecret?: string;
}

/**
 * Rule 7 for a CDP server account: the key stays in CDP and every digest the payer signs (the
 * Calibur typed-data hash, the 7702 authorization hash) goes to `cdp.evm.signHash`.
 * fromRawHashSigner builds the tuple client-side and checks each signature recovers to `address`.
 */
export function fromCdpAccount(cdp: CdpHashClient, address: Address): AgentSigner {
  const account = getAddress(address);
  return fromRawHashSigner({
    address: account,
    async signHash(hash: Hex): Promise<Hex> {
      const { signature } = await cdp.evm.signHash({ address: account, hash });
      return signature;
    },
  });
}

/**
 * A `CdpClient` from the optional peer `@coinbase/cdp-sdk`, imported only when called so the SDK
 * loads without it installed.
 */
export async function createCdpClient(options: CdpClientOptions = {}): Promise<CdpAccountClient> {
  let mod: typeof import('@coinbase/cdp-sdk');
  try {
    mod = await import('@coinbase/cdp-sdk');
  } catch (cause) {
    throw new Error(
      `fromCdpAccount needs the optional peer @coinbase/cdp-sdk (built against ${CDP_SDK_VERSION}): install it next to @agentpay/sdk`,
      { cause },
    );
  }
  return new mod.CdpClient(options);
}
