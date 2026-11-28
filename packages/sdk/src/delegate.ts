import {
  AgentpayError,
  type Authorization7702,
  assertPayerUsable,
  BASE,
  type CaliburDelegate,
  DEFAULT_DELEGATE,
  ErrorCode,
} from '@agentpay/core';
import type { Client } from 'viem';
import { getCode, getTransactionCount } from 'viem/actions';
import type { AgentSigner } from './signers/types.ts';

/** What a payer's batches are signed for: signPayment's `authorization` and `delegate`. */
export interface PayerDelegation {
  /** Present iff the payer has no code yet: it delegates the payer to DEFAULT_DELEGATE. */
  authorization: Authorization7702 | undefined;
  /** The Calibur the payer runs on, whose address salts the batch's EIP-712 domain. */
  delegate: CaliburDelegate;
}

/**
 * The payer's Calibur, read from its own code: a payer already delegated to either deployment
 * (v1.0.0 or v1.1.0) keeps it and signs nothing more. The code is classified first (rule 3): a
 * foreign delegation, a Simple7702Account or contract code throws before anything is signed. A
 * payer with no code signs a first authorization for DEFAULT_DELEGATE (v1.0.0, the audited
 * deployment) on Base at its current account nonce (serve's executor sends the tx, not the payer).
 */
export async function payerDelegation(
  client: Client,
  signer: AgentSigner,
): Promise<PayerDelegation> {
  const code = await getCode(client, { address: signer.address });
  const usable = assertPayerUsable(code);
  if (usable.kind === 'calibur') return { authorization: undefined, delegate: usable.delegate };
  const nonce = await getTransactionCount(client, { address: signer.address });
  const authorization = await signer.signAuthorization({
    chainId: BASE.id,
    address: DEFAULT_DELEGATE,
    nonce,
  });
  return { authorization, delegate: DEFAULT_DELEGATE };
}

/**
 * The 7702 authorization a first payment carries, or undefined once the payer is delegated, for
 * a caller that signs under DEFAULT_DELEGATE's domain (signPayment without `delegate`). A payer
 * on another Calibur is refused with DELEGATE_NOT_SUPPORTED rather than handed a batch its
 * delegate would revert: such a caller takes payerDelegation's `delegate` to signPayment instead.
 */
export async function ensureDelegation(
  client: Client,
  signer: AgentSigner,
): Promise<Authorization7702 | undefined> {
  const { authorization, delegate } = await payerDelegation(client, signer);
  if (delegate !== DEFAULT_DELEGATE) {
    throw new AgentpayError(
      ErrorCode.DELEGATE_NOT_SUPPORTED,
      `payer ${signer.address} runs on Calibur ${delegate}; sign with payerDelegation's delegate, not Calibur ${DEFAULT_DELEGATE}'s domain`,
    );
  }
  return authorization;
}
