import type { PaymentRequirements } from '@x402/core/types';
import {
  type ChannelClientOptions,
  type ChannelPayment,
  type ChannelRefund,
  type CloseChannelParams,
  createChannelClient,
  type ExitChannelParams,
  type OpenChannelParams,
  type SignedExit,
} from './channel/index.ts';

export const PACKAGE_NAME = '@agentpay/sdk';

// Core's shared types and errors, so a caller needs only the SDK.
export {
  AgentpayError,
  type AgentpayErrorBody,
  type AgentpayWellKnown,
  type Authorization7702,
  type BatchSettlementPaymentRequirementsExtra,
  type CaliburCall,
  type ChannelConfig,
  type ChannelState,
  ErrorCode,
  type HealthDoc,
  isAgentpayError,
  type PayIntent,
  type RelayReceipt,
  type Route,
  type Scheme,
  type SignedBatchedCall,
  type SignedPayment,
  type Voucher,
  type Wire,
} from '@agentpay/core';
export * from './channel/index.ts';
export { compileCalls, PERMIT2_ABI } from './compile.ts';
export { ensureDelegation, type PayerDelegation, payerDelegation } from './delegate.ts';
export {
  type AgentpayBudget,
  type AgentpayFetchOptions,
  type ChannelPolicy,
  createAgentpayFetch,
  REFUSED_OUTRIGHT,
  refusedOutright,
  settlesUntil,
} from './fetch.ts';
export {
  GAS_HEADROOM_BPS,
  isPeerRefusal,
  newPaymentId,
  type PayParams,
  PEER_DETAIL_MAX_CHARS,
  PeerRefusal,
  pay,
  VALID_FOR_SECONDS,
} from './pay.ts';
export type {
  PaymentRail,
  RailOffer,
  RailOfferContext,
  RailSchemeContext,
} from './rail.ts';
export {
  type CappedBody,
  cleanBodyText,
  cleanPeerText,
  PAYMENT_REQUIRED_MAX_CHARS,
  PEER_DOCUMENT_MAX_BYTES,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  PEER_WORD,
  PeerAnswerError,
  type PeerAnswerFailure,
  peerWord,
  type ReadCappedOptions,
  readCapped,
  readCappedJson,
} from './read-capped.ts';
export {
  type ExactOutQuote,
  FEE_TIERS,
  type FeeTier,
  QUOTER_V2_ABI,
  type QuoteExactOutParams,
  quoteExactOut,
  sellAmountMaxOf,
} from './route.ts';
export * from './schemes/index.ts';
export { type SignPaymentOptions, signPayment } from './sign.ts';
// cdp.ts imports the optional peer @coinbase/cdp-sdk only inside createCdpClient.
export {
  CDP_SDK_VERSION,
  type CdpAccountClient,
  type CdpClientOptions,
  type CdpHashClient,
  createCdpClient,
  fromCdpAccount,
} from './signers/cdp.ts';
export * from './signers/index.ts';
export {
  agentpayHome,
  FileStore,
  type FileStoreOptions,
  MemoryStore,
  type PayerStore,
  type StoredPayment,
} from './store.ts';
export * from './ur.ts';

/** One-shot channel calls: a channel client per call, over the same store (a FileStore, say). */
export type ChannelCallOptions = ChannelClientOptions;

/** Opens a batch-settlement channel to the payee of `requirements`; see ChannelClient.openChannel. */
export function openChannel(
  options: ChannelCallOptions,
  requirements: PaymentRequirements,
  params: OpenChannelParams,
): Promise<ChannelPayment> {
  return createChannelClient(options).openChannel(requirements, params);
}

/** Cooperative close: the payee claims and refunds the rest; see ChannelClient.closeChannel. */
export function closeChannel(
  options: ChannelCallOptions,
  params: CloseChannelParams,
): Promise<ChannelRefund> {
  return createChannelClient(options).closeChannel(params);
}

/** Unilateral exit through the relayer; see ChannelClient.exitChannel. */
export function exitChannel(
  options: ChannelCallOptions,
  params: ExitChannelParams,
): Promise<SignedExit> {
  return createChannelClient(options).exitChannel(params);
}
