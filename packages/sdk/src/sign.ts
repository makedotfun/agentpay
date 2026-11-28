import {
  AgentpayError,
  type Authorization7702,
  appDataOf,
  assertExecutorChosen,
  type CaliburDelegate,
  caliburNonce,
  caliburTypedData,
  DEFAULT_DELEGATE,
  ErrorCode,
  type PayIntent,
  ROOT_KEY_HASH,
  type Route,
  type SignedBatchedCall,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
  wrapSignature,
} from '@agentpay/core';
import { type Address, getAddress, isAddressEqual } from 'viem';
import { compileCalls } from './compile.ts';
import type { AgentSigner } from './signers/types.ts';

export interface SignPaymentOptions {
  signer: AgentSigner;
  /** The x402 payment-identifier; `intent.appData` must be `appDataOf(paymentId)`. */
  paymentId: string;
  /** From ensureDelegation: present iff the payer has no code yet. */
  authorization?: Authorization7702;
  /**
   * From payerDelegation: the Calibur the payer runs on (its code's, or its authorization's), whose
   * address salts the EIP-712 domain the batch is signed under. Default DEFAULT_DELEGATE.
   */
  delegate?: CaliburDelegate;
  /**
   * The relayer the payer chose, from a second source the batch's `executor` must match: a relayed
   * pay() builds the batch for the executor the payee's quote names and passes its well-known's
   * here. A caller with one source (a direct pay()'s well-known `executor`, a 402's
   * `extra.executor`) passes that same address, and rule 5 then only refuses address(0). Default
   * `intent.receiver`, a payee that submits its own batches.
   */
  payeeExecutor?: Address;
}

/**
 * Compiles `(intent, route)` to the Calibur batch serve will recompile, binds it to the payee's
 * `executor` (rule 5) at nonce `lane << 64 | seq` and deadline `validTo`, and signs it with the
 * root key. An executor that is not the one the payee named (`payeeExecutor`, else the receiver)
 * is refused with EXECUTOR_NOT_PAYEE before anything is signed. The result is checked against
 * SignedPaymentSchema before it is returned.
 */
export async function signPayment(
  intent: PayIntent,
  route: Route,
  executor: Address,
  { signer, paymentId, authorization, delegate, payeeExecutor }: SignPaymentOptions,
): Promise<SignedPayment> {
  if (!isAddressEqual(intent.payer, signer.address)) {
    throw new TypeError(`intent.payer ${intent.payer} is not the signer ${signer.address}`);
  }
  if (intent.appData.toLowerCase() !== appDataOf(paymentId).toLowerCase()) {
    throw new AgentpayError(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `intent.appData ${intent.appData} is not appDataOf(${paymentId})`,
    );
  }
  const runsOn = delegate ?? DEFAULT_DELEGATE;
  if (authorization !== undefined && !isAddressEqual(authorization.address, runsOn)) {
    throw new TypeError(
      `the authorization delegates to ${authorization.address}, not the Calibur ${runsOn} the batch is signed for`,
    );
  }

  const batch: SignedBatchedCall = {
    batchedCall: { calls: compileCalls(intent, route), revertOnFailure: true },
    nonce: caliburNonce(intent.lane, intent.seq),
    keyHash: ROOT_KEY_HASH,
    executor: getAddress(executor),
    deadline: BigInt(intent.validTo),
  };
  // Rule 5: only the chosen relayer may submit the batch, never address(0) (anyone) or a stranger.
  assertExecutorChosen(batch.executor, payeeExecutor ?? intent.receiver);
  const signature = await signer.signTypedData(caliburTypedData(intent.payer, batch, runsOn));
  const payment: SignedPayment = {
    paymentId,
    intent,
    route,
    batch,
    signature: wrapSignature(signature),
    ...(authorization === undefined ? {} : { authorization }),
  };
  toWire(SignedPaymentSchema, payment);
  return payment;
}
