import { decodePaymentSignatureHeader } from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from '@x402/core/types';
import { extractPaymentIdentifier } from '@x402/extensions/payment-identifier';
import type { Hex } from 'viem';
import { CHANNEL_SCHEME, type ChannelClient, type ChannelPayment } from '../channel/index.ts';
import { paymentIdOf } from './common.ts';

/** What the next batch-settlement payment to a payee is. */
export type ChannelStep =
  /** A voucher on the open channel; the balance covers it. */
  | { kind: 'voucher' }
  /** The first payment: an ERC-3009 deposit of `deposit` bundled with the first voucher. */
  | { kind: 'open'; deposit: bigint; maxClaimable?: bigint }
  /** `amount` more escrow bundled with the next voucher. */
  | { kind: 'topUp'; amount: bigint; maxClaimable?: bigint };

export interface BatchSettlementChannelSchemeOptions {
  channels: ChannelClient;
  /** The payee origin an `open` registers (closeChannel POSTs its refund there). */
  payee: string | URL;
  /** Default: a voucher. createAgentpayFetch decides per payment (open, voucher or top-up). */
  step?: (requirements: PaymentRequirements) => ChannelStep;
  /** Every payment built, for `channels.confirm` once the payee's PAYMENT-RESPONSE is in. */
  onPayment?: (payment: ChannelPayment) => void;
}

/**
 * `batch-settlement` for an x402Client, through the channel client (../channel): opens, vouchers
 * and top-ups are explicit (`step`), so nothing deposits behind the caller's budget. The 402's
 * payment-identifier, when present, is the payment's.
 */
export class BatchSettlementChannelScheme implements SchemeNetworkClient {
  readonly scheme: typeof CHANNEL_SCHEME = CHANNEL_SCHEME;
  private readonly options: BatchSettlementChannelSchemeOptions;

  constructor(options: BatchSettlementChannelSchemeOptions) {
    this.options = options;
  }

  async createPaymentPayload(
    _x402Version: number,
    requirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    const { channels, payee } = this.options;
    const paymentId = paymentIdOf(context?.extensions);
    const ids = paymentId === undefined ? {} : { paymentId };
    const step = this.options.step?.(requirements) ?? { kind: 'voucher' };
    const limit = (maxClaimable?: bigint) => (maxClaimable === undefined ? {} : { maxClaimable });
    const payment =
      step.kind === 'voucher'
        ? await channels.nextVoucher(requirements, ids)
        : step.kind === 'open'
          ? await channels.openChannel(requirements, {
              payee,
              deposit: step.deposit,
              ...limit(step.maxClaimable),
              ...ids,
            })
          : await channels.topUp(requirements, {
              amount: step.amount,
              ...limit(step.maxClaimable),
              ...ids,
            });
    this.options.onPayment?.(payment);
    return {
      x402Version: payment.payload.x402Version,
      payload: payment.payload.payload,
      ...(payment.payload.extensions === undefined
        ? {}
        : { extensions: payment.payload.extensions }),
    };
  }
}

/**
 * The ChannelPayment a batch-settlement PAYMENT-SIGNATURE header holds (a payment held across
 * processes), or undefined for any other scheme.
 */
export function channelPaymentOf(header: string): ChannelPayment | undefined {
  const payload: PaymentPayload = decodePaymentSignatureHeader(header);
  if (payload.accepted.scheme !== CHANNEL_SCHEME) return undefined;
  const body = payload.payload as {
    type?: string;
    voucher?: { channelId: Hex; maxClaimableAmount: string };
    deposit?: { amount: string };
  };
  const paymentId = extractPaymentIdentifier(payload);
  if ((body.type !== 'voucher' && body.type !== 'deposit') || body.voucher === undefined) {
    throw new TypeError(
      `a batch-settlement payment of type ${body.type} is not a deposit or voucher`,
    );
  }
  if (paymentId === null)
    throw new TypeError('the batch-settlement payment has no payment-identifier');
  return {
    channelId: body.voucher.channelId,
    kind: body.type,
    paymentId,
    payload,
    header,
    requestAmount: BigInt(payload.accepted.amount),
    maxClaimable: BigInt(body.voucher.maxClaimableAmount),
    ...(body.type === 'deposit' && body.deposit !== undefined
      ? { deposit: BigInt(body.deposit.amount) }
      : {}),
  };
}
