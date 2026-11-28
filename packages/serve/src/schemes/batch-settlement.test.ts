import {
  ADDR,
  batchSettlementDomain,
  CHANNEL_DEFAULTS,
  ErrorCode,
  ZERO_ADDRESS,
} from '@agentpay/core';
import type { AfterVerifyHook, BeforeVerifyHook, x402ResourceServer } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { voucherTypes } from '@x402/evm';
import type { Channel } from '@x402/evm/batch-settlement/server';
import type { Address, Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { delegationTo, RECEIVER, testAccount } from '../relayer/test-chain.ts';
import {
  BATCH_SETTLEMENT,
  ERR_REFUND_NOT_PAYMENT,
  ERR_VOUCHER_SIGNATURE,
  ERR_WITHDRAW_PENDING,
  guardBatchSettlement,
  voucherSignedByPayer,
} from './batch-settlement.ts';

const payer = testAccount('batch-payer');
const stranger = testAccount('batch-stranger');
const CHANNEL_ID: Hex = `0x${'c1'.repeat(32)}`;

const signVoucher = (signer = payer, maxClaimableAmount = 5_000n): Promise<Hex> =>
  signer.signTypedData({
    domain: batchSettlementDomain(),
    types: voucherTypes,
    primaryType: 'Voucher',
    message: { channelId: CHANNEL_ID, maxClaimableAmount },
  });

const eoa = { getCode: vi.fn(async () => undefined), readContract: vi.fn() };

function payload(
  signature: Hex,
  overrides: { type?: string; payerAuthorizer?: Address } = {},
): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: BATCH_SETTLEMENT } as PaymentRequirements,
    payload: {
      type: overrides.type ?? 'voucher',
      channelConfig: {
        payer: payer.address,
        payerAuthorizer: overrides.payerAuthorizer ?? ZERO_ADDRESS,
        receiver: RECEIVER,
        receiverAuthorizer: RECEIVER,
        token: ADDR.USDC,
        withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
        salt: `0x${'00'.repeat(32)}`,
      },
      voucher: { channelId: CHANNEL_ID, maxClaimableAmount: '5000', signature },
    },
  };
}

/** The guard's hooks, as registered on a resource server. */
function hooks(stored: Partial<Channel> | undefined = undefined, signer = eoa) {
  const registered: { before?: BeforeVerifyHook; after?: AfterVerifyHook } = {};
  const server = {
    onBeforeVerify(hook: BeforeVerifyHook) {
      registered.before = hook;
      return server;
    },
    onAfterVerify(hook: AfterVerifyHook) {
      registered.after = hook;
      return server;
    },
  };
  guardBatchSettlement(server as unknown as x402ResourceServer, {
    signer,
    storage: { get: async () => stored as Channel | undefined },
  });
  const context = (p: PaymentPayload) => ({
    paymentPayload: p,
    requirements: p.accepted,
    declaredExtensions: {},
  });
  const { before, after } = registered;
  if (!before || !after) throw new Error('guardBatchSettlement registered no verify hooks');
  return {
    before: (p: PaymentPayload) => before(context(p)),
    after: (p: PaymentPayload, extra: Record<string, unknown>) =>
      after({ ...context(p), result: { isValid: true, payer: payer.address, extra } }),
  };
}

describe('voucherSignedByPayer', () => {
  it('ecrecovers a plain EOA payer', async () => {
    const voucher = { channelId: CHANNEL_ID, maxClaimableAmount: '5000' };
    expect(
      await voucherSignedByPayer(eoa, payer.address, {
        ...voucher,
        signature: await signVoucher(),
      }),
    ).toBe(true);
    expect(
      await voucherSignedByPayer(eoa, payer.address, {
        ...voucher,
        signature: await signVoucher(stranger),
      }),
    ).toBe(false);
  });

  it('asks a delegated payer through ERC-1271, not ecrecover', async () => {
    const delegated = {
      getCode: vi.fn(async () => delegationTo(ADDR.CALIBUR)),
      readContract: vi.fn(async () => '0x1626ba7e'),
    };
    const ok = await voucherSignedByPayer(delegated, payer.address, {
      channelId: CHANNEL_ID,
      maxClaimableAmount: '5000',
      signature: await signVoucher(stranger),
    });
    expect(ok).toBe(true);
    expect(delegated.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: payer.address,
        abi: [expect.objectContaining({ name: 'isValidSignature' })],
        functionName: 'isValidSignature',
      }),
    );
  });
});

describe('guardBatchSettlement', () => {
  it('passes a voucher the payer signed on a channel with no withdrawal', async () => {
    expect(await hooks().before(payload(await signVoucher()))).toBeUndefined();
  });

  it("refuses a voucher the payer did not sign (x402's local verify would not look)", async () => {
    expect(await hooks().before(payload(await signVoucher(stranger)))).toMatchObject({
      abort: true,
      reason: ERR_VOUCHER_SIGNATURE,
    });
  });

  it('refuses a non-zero payerAuthorizer', async () => {
    const p = payload(await signVoucher(), { payerAuthorizer: stranger.address });
    expect(await hooks().before(p)).toMatchObject({
      abort: true,
      reason: ErrorCode.PAYER_AUTHORIZER_NONZERO,
    });
  });

  it('refuses a refund on a paid route', async () => {
    expect(await hooks().before(payload(await signVoucher(), { type: 'refund' }))).toMatchObject({
      abort: true,
      reason: ERR_REFUND_NOT_PAYMENT,
    });
  });

  it('refuses vouchers once the payer has started a withdrawal', async () => {
    const p = payload(await signVoucher());
    expect(await hooks({ withdrawRequestedAt: 1_700_000_000 }).before(p)).toMatchObject({
      abort: true,
      reason: ERR_WITHDRAW_PENDING,
    });
    const guard = hooks();
    expect(await guard.after(p, { withdrawRequestedAt: 1_700_000_000 })).toMatchObject({
      abort: true,
      reason: ERR_WITHDRAW_PENDING,
    });
    expect(await guard.after(p, { withdrawRequestedAt: 0 })).toBeUndefined();
  });
});
