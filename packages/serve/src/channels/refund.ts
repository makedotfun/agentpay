import {
  AgentpayError,
  assertNot6492,
  assertPayerAuthorizerZero,
  BASE,
  type ChannelConfig,
  ChannelConfigSchema,
  type ErrorCode,
  fromWire,
  isAgentpayError,
} from '@agentpay/core';
import type { FacilitatorEvmSigner } from '@x402/evm';
import { computeChannelId } from '@x402/evm/batch-settlement';
import { type Request, type Response, Router } from 'express';
import { type Address, type Hex, isAddressEqual } from 'viem';
import { z } from 'zod';
import { voucherSignedByPayer } from '../schemes/batch-settlement.ts';
import { NETWORK } from '../server/facilitator.ts';
import { jsonBody } from '../server/json-body.ts';
import { STATUS } from '../server/routes-pay.ts';
import { blacklistCause, revertNameOf } from './chain.ts';
import type { ChannelManager } from './manager.ts';
import type { SettleOutcome } from './watchdog.ts';

// POST /agentpay/v1/channels/:channelId/refund: the payer's cooperative close. The body is the
// SDK's ChannelRefundRequest (packages/sdk/src/channel/channel.ts); the answer is 200
// `{ txHash, refunded }` or `{ code, detail }`. The request is the payer's because its zero-charge
// voucher is: checked against the payer the way the contract checks it (ERC-1271 for a
// delegated payer), never @x402/evm's recoverFromSignature, which is wrong for payerAuthorizer 0x0.
// Then, on the manager's lane:
//  - refundNonce is read from chain right before the facilitator signs refundWithSignature at it
//    (finding 3.3.6 of Cantina's security review of x402BatchSettlement, 2026-05-05: a direct
//    refund bumps it); a request signed at another nonce is NONCE_STALE;
//  - the claim riding with the refund is the stored latest voucher, never the request's; on a
//    channel whose exit has started, a voucher above the charged cumulative is refused
//    (Cantina 3.3.4);
//  - a refund USDC's blacklist reverts blocks the channel for good (Cantina 3.2.1);
//  - the settle watchdog runs after every refund (x402 issue #3730).

export const REFUND_PATH = '/agentpay/v1/channels/:channelId/refund';

const STATUS_REFUND: Partial<Record<ErrorCode, number>> = {
  ...STATUS,
  NONCE_STALE: 409,
  HUMAN_TOUCH_REQUIRED: 409,
};

const uint = z.string().regex(/^(0|[1-9]\d*)$/, 'expected a decimal integer string');
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'expected 32 bytes of hex');

const RefundRequestSchema = z.object({
  type: z.literal('refund'),
  channelConfig: z.object({ payerAuthorizer: z.string() }).loose(),
  voucher: z.object({
    channelId: bytes32,
    maxClaimableAmount: uint,
    signature: z.string().regex(/^0x([0-9a-fA-F]{2})+$/, 'expected hex bytes'),
  }),
  amount: uint.optional(),
  refundNonce: uint,
});

export interface ChannelRefundRequest {
  type: 'refund';
  channelConfig: ChannelConfig;
  voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex };
  amount?: bigint;
  refundNonce: bigint;
}

export interface RefundResult {
  txHash: Hex;
  refunded: bigint;
  /** What the settle watchdog did right after. */
  settle: SettleOutcome;
}

export interface RefundOptions {
  manager: ChannelManager;
  /** Reads the payer's code and calls its isValidSignature: facilitator.signer. */
  signer: Pick<FacilitatorEvmSigner, 'getCode' | 'readContract'>;
  /** The executor key's address (AUTH): every channel this payee serves names it. */
  receiverAuthorizer: Address;
  /** relayer.faults; 'refuse-refund' (e2e only) answers every refund 503. */
  faults?: ReadonlySet<string>;
  chainId?: number;
  /** Sees each unexpected (non-AgentpayError) failure; the client only gets a bare 500. */
  onError?: (error: unknown) => void;
}

// Math.max takes no bigint.
function larger(a: bigint, b: bigint): bigint {
  if (a >= b) return a;
  return b;
}

function invalid(detail: string): AgentpayError {
  return new AgentpayError('INVALID_PAYMENT', detail);
}

/** The body as ChannelRefundRequest; throws INVALID_PAYMENT, PAYER_AUTHORIZER_NONZERO, SIG_6492_WRAPPED. */
export function parseRefundRequest(body: unknown): ChannelRefundRequest {
  const parsed = RefundRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(`refund request: ${issue?.path.join('.') || 'body'}: ${issue?.message}`);
  }
  const { channelConfig, voucher, amount, refundNonce } = parsed.data;
  if (/^0x[0-9a-fA-F]{40}$/.test(channelConfig.payerAuthorizer)) {
    assertPayerAuthorizerZero({ payerAuthorizer: channelConfig.payerAuthorizer as Address });
  }
  assertNot6492(voucher.signature as Hex);
  let config: ChannelConfig;
  try {
    config = fromWire(ChannelConfigSchema, channelConfig);
  } catch (error) {
    // core's zod, not necessarily this package's copy: read the issues, not the class.
    const issue = (error as { issues?: { path: PropertyKey[]; message: string }[] }).issues?.[0];
    throw invalid(
      `refund request: channelConfig.${issue?.path.join('.') ?? ''}: ${issue?.message ?? String(error)}`,
    );
  }
  return {
    type: 'refund',
    channelConfig: config,
    voucher: {
      channelId: voucher.channelId.toLowerCase() as Hex,
      maxClaimableAmount: voucher.maxClaimableAmount,
      signature: voucher.signature as Hex,
    },
    ...(amount === undefined ? {} : { amount: BigInt(amount) }),
    refundNonce: BigInt(refundNonce),
  };
}

/** Verifies `request` for `channelId` and refunds it. Throws AgentpayError for every refusal. */
export async function refundChannel(
  options: RefundOptions,
  channelId: string,
  request: ChannelRefundRequest,
): Promise<RefundResult> {
  const { manager, receiverAuthorizer } = options;
  const { channelConfig: config, voucher } = request;
  const id = computeChannelId(config, NETWORK).toLowerCase() as Hex;
  if (channelId.toLowerCase() !== id || voucher.channelId !== id) {
    throw invalid(`channel ${channelId}: the voucher names ${voucher.channelId}, the config ${id}`);
  }
  const { receiver, token } = manager.operations;
  if (
    !isAddressEqual(config.receiver, receiver) ||
    !isAddressEqual(config.receiverAuthorizer, receiverAuthorizer) ||
    !isAddressEqual(config.token, token)
  ) {
    throw invalid(
      `channel ${id} is not this payee's (${receiver}, ${receiverAuthorizer}, ${token})`,
    );
  }
  let signed: boolean;
  try {
    signed = await voucherSignedByPayer(
      options.signer,
      config.payer,
      voucher,
      options.chainId ?? BASE.id,
    );
  } catch (error) {
    // A malformed signature, or an ERC-1271 wallet that reverts instead of answering.
    throw invalid(
      `the refund voucher cannot be checked against the payer ${config.payer}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!signed) throw invalid(`the refund voucher is not signed by the payer ${config.payer}`);

  return manager.exclusive(async () => {
    const blocked = manager.channelBlocked(id);
    if (blocked !== undefined) {
      throw new AgentpayError(
        'HUMAN_TOUCH_REQUIRED',
        `channel ${id} cannot be refunded: ${blocked}`,
      );
    }
    // Cantina 3.3.6: the nonce the facilitator signs at comes from this read, never from storage.
    const onchain = await manager.chain.channel(id);
    const stored = await manager.storage.get(id);
    const storedCharged = BigInt(stored?.chargedCumulativeAmount ?? '0');
    const charged = larger(storedCharged, onchain.totalClaimed);
    const exiting = onchain.withdrawal.initiatedAt > 0 || (stored?.withdrawRequestedAt ?? 0) > 0;
    if (exiting && BigInt(voucher.maxClaimableAmount) > charged) {
      throw invalid(
        `channel ${id} has an exit under way: a voucher for ${voucher.maxClaimableAmount} above the ${charged} charged is refused`,
      );
    }
    if (request.refundNonce !== onchain.refundNonce) {
      throw new AgentpayError(
        'NONCE_STALE',
        `refundNonce ${request.refundNonce} != refundNonce(${id}) ${onchain.refundNonce}`,
      );
    }
    const refundable = onchain.balance - charged;
    if (refundable <= 0n) {
      throw invalid(`channel ${id} holds ${onchain.balance} against ${charged} charged`);
    }
    const amount = request.amount ?? refundable;
    if (amount <= 0n || amount > refundable) {
      throw invalid(`refund ${amount} is not within 1..${refundable}`);
    }
    const claims =
      stored !== undefined && storedCharged > onchain.totalClaimed
        ? [
            {
              voucher: {
                channel: stored.channelConfig,
                maxClaimableAmount: stored.signedMaxClaimable,
              },
              signature: stored.signature as Hex,
              totalClaimed: stored.chargedCumulativeAmount,
            },
          ]
        : [];

    const result = await manager.operations.refund({
      channelConfig: config,
      voucher,
      amount: amount.toString(),
      refundNonce: onchain.refundNonce.toString(),
      claims,
    });
    if (!result.ok) {
      if (revertNameOf(result.message) === 'InvalidRefundNonce') {
        throw new AgentpayError('NONCE_STALE', `refundNonce(${id}) moved: ${result.message}`);
      }
      const cause = await blacklistCause(manager.chain, token, [config.payer], result.message);
      if (cause !== undefined) {
        const detail = `refund(${id}) can never succeed: ${cause}`;
        manager.blockChannel(id, detail);
        throw new AgentpayError('HUMAN_TOUCH_REQUIRED', detail);
      }
      throw new AgentpayError(
        /simulation/.test(result.reason) ? 'SIMULATION_REVERTED' : 'SETTLEMENT_FAILED',
        `refund(${id}) failed: ${result.reason}: ${result.message}`,
      );
    }
    // As @x402/evm's own refund does: the chain now holds the claimed total and a later voucher
    // re-syncs from it. Unless a paid request charged the channel meanwhile: that record stays.
    await manager.storage.updateChannel(id, (current) =>
      current === undefined || current.chargedCumulativeAmount === stored?.chargedCumulativeAmount
        ? undefined
        : current,
    );
    const settle = await manager.watchdog.check('refund');
    return { txHash: result.transaction, refunded: result.amount, settle };
  });
}

function sendError(res: Response, error: unknown, onError?: (error: unknown) => void): void {
  if (isAgentpayError(error)) {
    res.status(STATUS_REFUND[error.code] ?? 400).json(error.toJSON());
    return;
  }
  onError?.(error);
  res
    .status(500)
    .json({ code: 'INTERNAL_ERROR', detail: 'the payee failed to process the refund' });
}

/** The refund route as an express Router, mounted by serve() at its root. */
export function refundRoutes(options: RefundOptions): Router {
  const router = Router();
  router.post(REFUND_PATH, ...jsonBody('64kb'), async (req: Request, res: Response) => {
    if (options.faults?.has('refuse-refund')) {
      res.status(503).json({ code: 'SETTLEMENT_FAILED', detail: 'this payee refuses refunds' });
      return;
    }
    try {
      const channelId = String(req.params.channelId);
      const result = await refundChannel(options, channelId, parseRefundRequest(req.body));
      res.json({ txHash: result.txHash, refunded: result.refunded.toString() });
    } catch (error) {
      sendError(res, error, options.onError);
    }
  });
  return router;
}
