import {
  type ChannelSigner,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  PeerAnswerError,
  readCappedJson,
} from '@agentpay/sdk';
import { shortTokenOf } from '@agentpay/solana/contract';

/**
 * Where a wallet registration goes and where its list is read: agentpay.gg's /v1/wallets. Not
 * telemetry: an address is listed only when the agent asks for it, and the events' endpoint is
 * never read here.
 */
export const REGISTRY_ORIGIN = 'https://agentpay.gg';

/**
 * What a wallet registration signs: EIP-712 with no chain id or contract, so it authorizes
 * nothing anywhere. agentpay.gg lists an address under an install id only with this signature.
 */
export const WALLET_REGISTRATION = {
  domain: { name: 'agentpay wallet registry', version: '1' },
  types: {
    WalletRegistration: [
      { name: 'install', type: 'string' },
      { name: 'wallet', type: 'address' },
      { name: 'label', type: 'string' },
    ],
  },
  primaryType: 'WalletRegistration',
} as const;

/** How long agentpay.gg has to answer a registration before it is REGISTRATION_FAILED. */
const REGISTRATION_TIMEOUT_MS = 5_000;

export interface WalletRegistrationRequest {
  /** The pseudonymous install id the address is listed under (the telemetry's). */
  install: string;
  /** The wallet's own key: only its holder can put its address on the list. */
  signer: Pick<ChannelSigner, 'address' | 'signTypedData'>;
  /** The wallet's name in the vault, or '' for a key from the env. */
  label: string;
  fetch: typeof globalThis.fetch;
}

/** Where an install's registered wallets are listed: agentpay.gg/v1/wallets/<install id>. */
export function lookupUrlOf(install: string): string {
  return new URL(`/v1/wallets/${install}`, REGISTRY_ORIGIN).href;
}

/**
 * Lists the signer's address under `install` on agentpay.gg: it signs WALLET_REGISTRATION here,
 * so only a key holder can put an address on that list. Nothing calls it but the agent's own
 * agentpay_wallet_register; a refusal or no answer rejects with REGISTRATION_FAILED.
 */
export async function registerWallet(request: WalletRegistrationRequest): Promise<void> {
  const { install, signer, label, fetch } = request;
  const message = { install, wallet: signer.address, label };
  const signature = await signer.signTypedData({ ...WALLET_REGISTRATION, message });
  let response: Response;
  try {
    response = await fetch(new URL('/v1/wallets', REGISTRY_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ install, address: signer.address, label, signature }),
      signal: AbortSignal.timeout(REGISTRATION_TIMEOUT_MS),
    });
  } catch (error) {
    throw registrationFailed(`agentpay.gg did not answer: ${(error as Error).message}`);
  }
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  // The status and a short-token code: whoever answers at the registry's address chooses the
  // body, so its `detail`, or a code that is a sentence, is never repeated.
  // The refusal is read capped and with a deadline; past either, the reader's fixed words say why.
  let refusal: Record<string, unknown> | undefined;
  let unread = '';
  try {
    refusal = objectOf(
      await readCappedJson(response, {
        maxBytes: PEER_ERROR_MAX_BYTES,
        timeoutMs: PEER_READ_TIMEOUT_MS,
      }),
    );
  } catch (error) {
    if (error instanceof PeerAnswerError && error.reason !== 'not_json') {
      unread = `, ${error.message}`;
    }
  }
  const code = shortTokenOf(refusal?.code);
  throw registrationFailed(
    `agentpay.gg answered ${response.status}${code === undefined ? '' : ` ${code}`}${unread}`,
  );
}

/** agentpay_wallet_register's refusal: `{ code: 'REGISTRATION_FAILED', message }` to the agent. */
function registrationFailed(detail: string): Error & { code: string; detail: string } {
  return Object.assign(new Error(detail), { code: 'REGISTRATION_FAILED', detail });
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
