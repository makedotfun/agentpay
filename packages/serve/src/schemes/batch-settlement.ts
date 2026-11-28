import {
  AgentpayError,
  assertNot6492,
  assertPayerAuthorizerZero,
  BASE,
  batchSettlementDomain,
} from '@agentpay/core';
import type { x402ResourceServer } from '@x402/core/server';
import {
  type FacilitatorEvmSigner,
  isBatchSettlementDepositPayload,
  isBatchSettlementRefundPayload,
  isBatchSettlementVoucherPayload,
  voucherTypes,
} from '@x402/evm';
import type { ChannelStorage } from '@x402/evm/batch-settlement/server';
import { type Address, type Hex, hashTypedData, isAddressEqual, recoverAddress } from 'viem';

// serve's own checks on a batch-settlement payment, run ahead of the scheme's hooks:
//  - payerAuthorizer is 0x0 (rule 6) and the voucher signature is not ERC-6492-wrapped;
//  - the voucher is the PAYER's: ERC-1271 against a payer with code (a Calibur-delegated EOA),
//    ecrecover against a plain EOA. @x402/evm 2.32.0 checks this on the facilitator path only;
//    its server-side local verify (every voucher after the first, while the cached channel
//    state is fresh) checks no signature at all when payerAuthorizer is 0x0;
//  - no voucher on a channel whose payer has started a withdrawal (the facilitator still
//    accepts them): from stored channel state before verify, onchain state after it;
//  - a cooperative refund is not a payment: it goes to the refund route, never a paid one.

export const BATCH_SETTLEMENT = 'batch-settlement';
export const ERR_VOUCHER_SIGNATURE = 'invalid_batch_settlement_evm_voucher_signature';
export const ERR_WITHDRAW_PENDING = 'batch_settlement_withdraw_pending';
export const ERR_REFUND_NOT_PAYMENT = 'batch_settlement_refund_not_a_payment';

const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_ABI = [
  {
    type: 'function',
    name: 'isValidSignature',
    stateMutability: 'view',
    inputs: [
      { name: 'hash', type: 'bytes32' },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [{ name: 'magicValue', type: 'bytes4' }],
  },
] as const;

export interface BatchSettlementGuardOptions {
  /** Reads the payer's code and calls its isValidSignature. */
  signer: Pick<FacilitatorEvmSigner, 'getCode' | 'readContract'>;
  /** The batch-settlement server scheme's channel storage. */
  storage: Pick<ChannelStorage, 'get'>;
  chainId?: number;
}

/**
 * True when `voucher` is `payer`'s signature over (channelId, maxClaimableAmount), checked the
 * way the contract does: a payer with code answers isValidSignature, a plain EOA is recovered.
 */
export async function voucherSignedByPayer(
  signer: BatchSettlementGuardOptions['signer'],
  payer: Address,
  voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex },
  chainId: number = BASE.id,
): Promise<boolean> {
  const digest = hashTypedData({
    domain: batchSettlementDomain(chainId),
    types: voucherTypes,
    primaryType: 'Voucher',
    message: {
      channelId: voucher.channelId,
      maxClaimableAmount: BigInt(voucher.maxClaimableAmount),
    },
  });
  const code = await signer.getCode({ address: payer });
  if (code !== undefined && code !== '0x') {
    const magic = await signer.readContract({
      address: payer,
      abi: ERC1271_ABI,
      functionName: 'isValidSignature',
      args: [digest, voucher.signature],
    });
    return typeof magic === 'string' && magic.toLowerCase() === ERC1271_MAGIC;
  }
  return isAddressEqual(
    await recoverAddress({ hash: digest, signature: voucher.signature }),
    payer,
  );
}

function withdrawRequested(at: unknown): boolean {
  return (typeof at === 'number' || typeof at === 'string') && Number(at) > 0;
}

export function guardBatchSettlement(
  server: x402ResourceServer,
  options: BatchSettlementGuardOptions,
): void {
  const chainId = options.chainId ?? BASE.id;

  server.onBeforeVerify(async ({ paymentPayload, requirements }) => {
    if (requirements.scheme !== BATCH_SETTLEMENT) return;
    const raw = paymentPayload.payload as unknown;
    if (isBatchSettlementRefundPayload(raw)) {
      return {
        abort: true,
        reason: ERR_REFUND_NOT_PAYMENT,
        message: 'a refund goes to the channel refund route, not a paid route',
      };
    }
    // Anything else malformed is the scheme's to refuse.
    if (!isBatchSettlementVoucherPayload(raw) && !isBatchSettlementDepositPayload(raw)) return;
    const { channelConfig, voucher } = raw;
    try {
      assertPayerAuthorizerZero({ payerAuthorizer: channelConfig.payerAuthorizer as Address });
      assertNot6492(voucher.signature as Hex);
    } catch (error) {
      if (!(error instanceof AgentpayError)) throw error;
      return { abort: true, reason: error.code, message: error.detail };
    }
    const signed = await voucherSignedByPayer(
      options.signer,
      channelConfig.payer as Address,
      {
        channelId: voucher.channelId as Hex,
        maxClaimableAmount: voucher.maxClaimableAmount,
        signature: voucher.signature as Hex,
      },
      chainId,
    ).catch(() => false);
    if (!signed) {
      return {
        abort: true,
        reason: ERR_VOUCHER_SIGNATURE,
        message: `voucher is not signed by the payer ${channelConfig.payer}`,
      };
    }
    const stored = await options.storage.get(voucher.channelId);
    if (withdrawRequested(stored?.withdrawRequestedAt)) {
      return {
        abort: true,
        reason: ERR_WITHDRAW_PENDING,
        message: `channel ${voucher.channelId} has a withdrawal pending`,
      };
    }
  });

  server.onAfterVerify(async ({ paymentPayload, requirements, result }) => {
    if (requirements.scheme !== BATCH_SETTLEMENT || !result.isValid) return;
    if (withdrawRequested(result.extra?.withdrawRequestedAt)) {
      const raw = paymentPayload.payload as { voucher?: { channelId?: unknown } };
      return {
        abort: true,
        reason: ERR_WITHDRAW_PENDING,
        message: `channel ${String(raw.voucher?.channelId)} has a withdrawal pending`,
      };
    }
  });
}
