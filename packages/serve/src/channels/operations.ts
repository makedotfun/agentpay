import { ADDR } from '@agentpay/core';
import type { FacilitatorClient } from '@x402/core/server';
import type { Network, PaymentRequirements, SettleResponse } from '@x402/core/types';
import type {
  BatchSettlementClaimPayload,
  BatchSettlementEnrichedRefundPayload,
  BatchSettlementSettlePayload,
  BatchSettlementVoucherClaim,
} from '@x402/evm';
import type { Address, Hex } from 'viem';
import { BATCH_SETTLEMENT } from '../schemes/batch-settlement.ts';
import { NETWORK } from '../server/facilitator.ts';

// The channel manager's chain writes (claim, settle, refund) go through the in-process
// facilitator's settle(): @x402/evm's batch-settlement facilitator signs claimWithSignature and
// refundWithSignature as the receiverAuthorizer (the executor key, AUTH) and sends through the
// relayer's nonce lane, so no send collides with a relay. Payload shapes are the ones
// BatchSettlementChannelManager builds (@x402/evm 2.32.0 batch-settlement/server).

/** The facilitator's answer to a settle() with nothing claimed and unsettled. */
export const ERR_NOTHING_TO_SETTLE = 'invalid_batch_settlement_evm_nothing_to_settle';

export type OperationResult =
  | { ok: true; transaction: Hex; amount: bigint }
  | { ok: false; reason: string; message: string };

export type RefundOperation = Omit<BatchSettlementEnrichedRefundPayload, 'type'>;

export interface Operations {
  readonly receiver: Address;
  readonly token: Address;
  claim(claims: BatchSettlementVoucherClaim[]): Promise<OperationResult>;
  settle(): Promise<OperationResult>;
  refund(refund: RefundOperation): Promise<OperationResult>;
}

export interface OperationsOptions {
  facilitator: Pick<FacilitatorClient, 'settle'>;
  receiver: Address;
  token?: Address;
  network?: Network;
}

export function operations(options: OperationsOptions): Operations {
  const { facilitator, receiver } = options;
  const token = options.token ?? ADDR.USDC;
  const requirements: PaymentRequirements = {
    scheme: BATCH_SETTLEMENT,
    network: options.network ?? NETWORK,
    asset: token,
    amount: '0',
    payTo: receiver,
    maxTimeoutSeconds: 0,
    extra: {},
  };
  const submit = async (
    payload:
      | BatchSettlementClaimPayload
      | BatchSettlementSettlePayload
      | BatchSettlementEnrichedRefundPayload,
  ): Promise<OperationResult> => {
    let response: SettleResponse;
    try {
      response = await facilitator.settle(
        { x402Version: 2, accepted: requirements, payload },
        requirements,
      );
    } catch (error) {
      return {
        ok: false,
        reason: 'facilitator_threw',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!response.success) {
      return {
        ok: false,
        reason: response.errorReason ?? 'unknown',
        message: response.errorMessage ?? response.errorReason ?? 'the facilitator gave no reason',
      };
    }
    return {
      ok: true,
      transaction: response.transaction as Hex,
      amount: /^\d+$/.test(response.amount ?? '') ? BigInt(response.amount as string) : 0n,
    };
  };
  return {
    receiver,
    token,
    claim: (claims) => submit({ type: 'claim', claims }),
    settle: () => submit({ type: 'settle', receiver, token }),
    refund: (refund) => submit({ type: 'refund', ...refund }),
  };
}
