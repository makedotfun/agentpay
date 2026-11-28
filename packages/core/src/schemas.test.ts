import type { ChannelConfig as X402ChannelConfig } from '@x402/evm';
import { encodePacked, keccak256, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { ADDR, CHANNEL_DEFAULTS } from './chain.ts';
import { AgentpayError, ErrorCode, isAgentpayError } from './errors.ts';
import {
  AgentpayErrorSchema,
  AgentpayQuoteSchema,
  AgentpayWellKnownSchema,
  Authorization7702Schema,
  CaliburCallSchema,
  ChannelConfigSchema,
  FeeScheduleSchema,
  fromWire,
  HealthDocSchema,
  PayIntentSchema,
  RelayReceiptSchema,
  RouteSchema,
  SignedBatchedCallSchema,
  SignedPaymentSchema,
  toWire,
} from './schemas.ts';
import {
  type AgentpayQuote,
  type AgentpayWellKnown,
  type Authorization7702,
  type CaliburCall,
  type ChannelConfig,
  type HealthDoc,
  type PayIntent,
  type RelayReceipt,
  type Route,
  type SignedBatchedCall,
  type SignedPayment,
  ZERO_ADDRESS,
} from './types.ts';

// Anvil's public test accounts 1 and 2: a payer and a payee, no keys involved.
const PAYER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const PAYEE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const PAYMENT_ID = 'pay_0123456789abcdef';
const LANE = (1n << 191n) + 12_345n;

const intent: PayIntent = {
  v: 2,
  chainId: 8453,
  payer: PAYER,
  receiver: PAYEE,
  buyToken: ADDR.USDC,
  buyAmount: 10_000_000n,
  sellToken: ADDR.WETH,
  sellAmountMax: 4_503_000_000_000_000n,
  validTo: 1_793_000_000,
  lane: LANE,
  seq: 7n,
  appData: keccak256(toHex(PAYMENT_ID)),
};

const v3Route: Route = {
  kind: 'v3',
  path: encodePacked(['address', 'uint24', 'address'], [ADDR.USDC, 500, ADDR.WETH]),
  fees: [500],
  quotedIn: 4_481_629_000_000_000n,
};

const call: CaliburCall = {
  to: ADDR.USDC,
  value: 0n,
  data: '0xa9059cbb0000000000000000000000003c44cdddb6a900fa2b585dd299e03d12fa4293bc0000000000000000000000000000000000000000000000000000000000989680',
};

const batch: SignedBatchedCall = {
  batchedCall: { calls: [call], revertOnFailure: true },
  nonce: (LANE << 64n) | 7n,
  keyHash: `0x${'00'.repeat(32)}`,
  executor: PAYEE,
  deadline: 1_793_000_000n,
};

const authorization: Authorization7702 = {
  chainId: 8453,
  address: ADDR.CALIBUR,
  nonce: 0,
  yParity: 1,
  r: `0x${'11'.repeat(32)}`,
  s: `0x${'22'.repeat(32)}`,
};

const payment: SignedPayment = {
  paymentId: PAYMENT_ID,
  intent,
  route: v3Route,
  batch,
  signature: `0x${'ab'.repeat(65)}`,
  authorization,
};

const receipt: RelayReceipt = {
  paymentId: PAYMENT_ID,
  status: 'settled',
  txHash: `0x${'cd'.repeat(32)}`,
  blockNumber: 53_746_401n,
  received: 10_000_000n,
  gasUsed: 212_345n,
};

const channel: ChannelConfig = {
  payer: PAYER,
  payerAuthorizer: ZERO_ADDRESS,
  receiver: PAYEE,
  receiverAuthorizer: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  token: ADDR.USDC,
  withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
  salt: `0x${'00'.repeat(31)}01`,
};

const wellKnown: AgentpayWellKnown = {
  v: 1,
  chainId: 8453,
  receiver: PAYEE,
  executor: PAYEE,
  schemes: ['exact', 'batch-settlement', 'agentpay-swap'],
  payEndpoint: '/agentpay/v1/pay',
  delegate: ADDR.CALIBUR,
  relayThirdParty: false,
};

const FEE_TO = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

/** A third-party relay: the executor relays to any receiver for a 25 bps fee. */
const relayWellKnown: AgentpayWellKnown = {
  ...wellKnown,
  relayThirdParty: true,
  fee: { bps: 25, minAmount: 0n, to: FEE_TO },
  quoteEndpoint: '/agentpay/v1/quote',
};

const health: HealthDoc = {
  chainId: 8453,
  block: '53746400',
  receiver: PAYEE,
  executor: PAYEE,
  schemes: ['exact', 'batch-settlement', 'agentpay-swap'],
  version: '0.0.0',
};

/** T -> wire -> JSON text -> T is the identity, and so is the wire form's own trip back. */
function expectRoundTrip<T, W>(schema: z.ZodType<T, W>, value: T): W {
  const wire = toWire(schema, value);
  const json: unknown = JSON.parse(JSON.stringify(wire));
  expect(json).toEqual(wire);
  expect(fromWire(schema, json)).toEqual(value);
  expect(toWire(schema, fromWire(schema, json))).toEqual(wire);
  return wire;
}

/** The wire form of `value` with `patch` applied, for the rejection cases. */
function wireWith<T, W>(
  schema: z.ZodType<T, W>,
  value: T,
  patch: Record<string, unknown>,
): unknown {
  return { ...toWire(schema, value), ...patch };
}

describe('wire round-trips', () => {
  it('PayIntent, with bigints as decimal strings', () => {
    const wire = expectRoundTrip(PayIntentSchema, intent);
    expect(wire.buyAmount).toBe('10000000');
    expect(wire.lane).toBe(LANE.toString());
    expect(
      expectRoundTrip(PayIntentSchema, { ...intent, gasLeg: { to: PAYEE, amount: 1n } }),
    ).toHaveProperty('gasLeg', { to: PAYEE, amount: '1' });
    expect(
      expectRoundTrip(PayIntentSchema, { ...intent, fee: { to: FEE_TO, amount: 25_000n } }),
    ).toHaveProperty('fee', { to: FEE_TO, amount: '25000' });
  });

  it('Route, both kinds', () => {
    expectRoundTrip(RouteSchema, { kind: 'direct' });
    expect(expectRoundTrip(RouteSchema, v3Route)).toHaveProperty('quotedIn', '4481629000000000');
  });

  it('CaliburCall and SignedBatchedCall', () => {
    expectRoundTrip(CaliburCallSchema, call);
    expect(expectRoundTrip(SignedBatchedCallSchema, batch).nonce).toBe(
      ((LANE << 64n) | 7n).toString(),
    );
  });

  it('Authorization7702', () => {
    expectRoundTrip(Authorization7702Schema, authorization);
  });

  it('SignedPayment, with and without an authorization', () => {
    expectRoundTrip(SignedPaymentSchema, payment);
    const { authorization: _, ...delegated } = payment;
    expectRoundTrip(SignedPaymentSchema, { ...delegated, route: { kind: 'direct' } });
  });

  it('RelayReceipt', () => {
    expectRoundTrip(RelayReceiptSchema, receipt);
  });

  it('ChannelConfig, which @x402/evm accepts as its own', () => {
    const asX402: X402ChannelConfig = fromWire(
      ChannelConfigSchema,
      toWire(ChannelConfigSchema, channel),
    );
    expect(asX402).toEqual(channel);
    expectRoundTrip(ChannelConfigSchema, channel);
  });

  it('AgentpayWellKnown, self-relaying and as a third-party relay with its fee', () => {
    expectRoundTrip(AgentpayWellKnownSchema, wellKnown);
    expect(expectRoundTrip(AgentpayWellKnownSchema, relayWellKnown)).toMatchObject({
      relayThirdParty: true,
      fee: { bps: 25, minAmount: '0', to: FEE_TO },
      quoteEndpoint: '/agentpay/v1/quote',
    });
  });

  it('FeeSchedule', () => {
    expect(
      expectRoundTrip(FeeScheduleSchema, { bps: 10_000, minAmount: 1_000n, to: FEE_TO }),
    ).toEqual({ bps: 10_000, minAmount: '1000', to: FEE_TO });
  });

  it('HealthDoc', () => {
    expectRoundTrip(HealthDocSchema, health);
  });

  it('an AgentpayError body', () => {
    const error = new AgentpayError(ErrorCode.NONCE_STALE, 'seq 7 != getSeq(lane) 8');
    expect(expectRoundTrip(AgentpayErrorSchema, error.toJSON())).toEqual({
      code: 'NONCE_STALE',
      detail: 'seq 7 != getSeq(lane) 8',
    });
  });

  it('an AgentpayError body under every code, the malformed and too-far refusals included', () => {
    for (const code of [ErrorCode.INVALID_PAYMENT, ErrorCode.DEADLINE_TOO_FAR]) {
      expect(AgentpayErrorSchema.safeParse({ code, detail: 'refused' }).success).toBe(true);
    }
    for (const code of Object.values(ErrorCode)) {
      const body = new AgentpayError(code, `refused: ${code}`).toJSON();
      expect(expectRoundTrip(AgentpayErrorSchema, body)).toEqual(body);
    }
  });
});

describe('wire rejections', () => {
  it('rejects a HealthDoc with a 7th key', () => {
    expect(HealthDocSchema.safeParse(health).success).toBe(true);
    expect(HealthDocSchema.safeParse({ ...health, uptime: 12 }).success).toBe(false);
  });

  it('rejects a HealthDoc for any chain but Base: the readiness contract is 8453', () => {
    for (const chainId of [1, 10, 84532, 31337, '8453']) {
      expect(HealthDocSchema.safeParse({ ...health, chainId }).success).toBe(false);
    }
    expect(() => toWire(HealthDocSchema, { ...health, chainId: 1 })).toThrow();
  });

  it('rejects chainId 0 wherever a chainId travels', () => {
    for (const [schema, value] of [
      [PayIntentSchema, wireWith(PayIntentSchema, intent, { chainId: 0 })],
      [Authorization7702Schema, wireWith(Authorization7702Schema, authorization, { chainId: 0 })],
      [AgentpayWellKnownSchema, wireWith(AgentpayWellKnownSchema, wellKnown, { chainId: 0 })],
      [HealthDocSchema, { ...health, chainId: 0 }],
    ] as const) {
      expect(schema.safeParse(value).success).toBe(false);
    }
    expect(
      PayIntentSchema.safeParse(wireWith(PayIntentSchema, intent, { chainId: 1 })).success,
    ).toBe(false);
  });

  it('rejects a non-zero payerAuthorizer', () => {
    const wire = wireWith(ChannelConfigSchema, channel, { payerAuthorizer: PAYER });
    expect(ChannelConfigSchema.safeParse(wire).success).toBe(false);
    expect(() =>
      toWire(ChannelConfigSchema, { ...channel, payerAuthorizer: PAYER } as never),
    ).toThrow();
  });

  it("parses a fee above zero: checking it against the payee's schedule is serve's job", () => {
    const wire = wireWith(PayIntentSchema, intent, { fee: { to: PAYEE, amount: '25000' } });
    expect(fromWire(PayIntentSchema, wire).fee).toEqual({ to: PAYEE, amount: 25_000n });
  });

  it('accepts only canonical unsigned decimal strings for bigints', () => {
    for (const buyAmount of ['010', '-1', '1.5', '0x10', '1e6', '', ' 1', 10_000_000]) {
      const wire = wireWith(PayIntentSchema, intent, { buyAmount });
      expect(PayIntentSchema.safeParse(wire).success, String(buyAmount)).toBe(false);
    }
  });

  it('enforces the uint width of lane, seq and amounts', () => {
    const over = (bits: bigint) => (1n << bits).toString();
    for (const patch of [{ lane: over(192n) }, { seq: over(64n) }, { buyAmount: over(256n) }]) {
      expect(PayIntentSchema.safeParse(wireWith(PayIntentSchema, intent, patch)).success).toBe(
        false,
      );
    }
    expect(() => toWire(PayIntentSchema, { ...intent, buyAmount: -1n })).toThrow();
  });

  it('checksums addresses and refuses a broken checksum', () => {
    const lower = wireWith(PayIntentSchema, intent, { payer: PAYER.toLowerCase() });
    expect(fromWire(PayIntentSchema, lower).payer).toBe(PAYER);
    // The same address with one letter's case flipped: mixed case, so its checksum must hold.
    const broken = PAYER.replace('C5', 'c5');
    expect(broken.toLowerCase()).toBe(PAYER.toLowerCase());
    expect(PayIntentSchema.safeParse({ ...(lower as object), payer: broken }).success).toBe(false);
  });

  it('refuses a v3 path whose length does not match its fees', () => {
    const wire = { ...toWire(RouteSchema, v3Route), fees: [500, 3000] };
    expect(RouteSchema.safeParse(wire).success).toBe(false);
  });

  it('bounds withdrawDelay to the contract range', () => {
    for (const withdrawDelay of [899, 2_592_001]) {
      const wire = wireWith(ChannelConfigSchema, channel, { withdrawDelay });
      expect(ChannelConfigSchema.safeParse(wire).success).toBe(false);
    }
  });

  it('refuses a paymentId outside the x402 payment-identifier shape', () => {
    for (const paymentId of ['short', 'x'.repeat(129), 'has space in it!!']) {
      const wire = wireWith(RelayReceiptSchema, receipt, { paymentId });
      expect(RelayReceiptSchema.safeParse(wire).success).toBe(false);
    }
  });

  it('refuses a well-known doc whose relay flag and fee disagree, or with another delegate', () => {
    const fee = toWire(FeeScheduleSchema, { bps: 25, minAmount: 0n, to: FEE_TO });
    for (const patch of [
      { relayThirdParty: true },
      { fee },
      { delegate: ADDR.SIMPLE_7702 },
      { relayThirdParty: 'true', fee },
    ]) {
      const wire = wireWith(AgentpayWellKnownSchema, wellKnown, patch);
      expect(AgentpayWellKnownSchema.safeParse(wire).success, JSON.stringify(patch)).toBe(false);
    }
  });

  it('refuses address(0) as the executor a well-known doc or a quote names, read or written', () => {
    const quote: AgentpayQuote = {
      route: v3Route,
      sellAmountMax: 4_503_000_000_000_000n,
      executor: PAYEE,
      delegate: ADDR.CALIBUR,
      lane: LANE,
      validToWindow: { minHeadroomSeconds: 30, maxSeconds: 120 },
    };
    expectRoundTrip(AgentpayQuoteSchema, quote);
    const zero = { executor: ZERO_ADDRESS };
    expect(
      AgentpayWellKnownSchema.safeParse(wireWith(AgentpayWellKnownSchema, wellKnown, zero)).success,
    ).toBe(false);
    expect(AgentpayQuoteSchema.safeParse(wireWith(AgentpayQuoteSchema, quote, zero)).success).toBe(
      false,
    );
    expect(() => toWire(AgentpayWellKnownSchema, { ...wellKnown, ...zero })).toThrow(/non-zero/);
    expect(() => toWire(AgentpayQuoteSchema, { ...quote, ...zero })).toThrow(/non-zero/);
  });

  it('refuses a relaying well-known doc with no quoteEndpoint, read or written', () => {
    const { quoteEndpoint: _, ...noQuote } = relayWellKnown;
    const read = AgentpayWellKnownSchema.safeParse(
      wireWith(AgentpayWellKnownSchema, relayWellKnown, { quoteEndpoint: undefined }),
    );
    expect(read.success).toBe(false);
    expect(read.error?.issues).toEqual([
      expect.objectContaining({
        path: ['quoteEndpoint'],
        message: 'quoteEndpoint is present when relayThirdParty',
      }),
    ]);
    expect(() => toWire(AgentpayWellKnownSchema, noQuote)).toThrow(/quoteEndpoint/);
  });

  it('bounds a fee schedule: bps an integer 0..10_000, minAmount a uint256, to an address', () => {
    const good = toWire(FeeScheduleSchema, { bps: 25, minAmount: 0n, to: FEE_TO });
    for (const patch of [
      { bps: -1 },
      { bps: 10_001 },
      { bps: 2.5 },
      { bps: '25' },
      { minAmount: '-1' },
      { minAmount: (1n << 256n).toString() },
      { to: '0x1234' },
    ]) {
      expect(
        FeeScheduleSchema.safeParse({ ...good, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
  });

  it('refuses an error body with an unknown code', () => {
    expect(AgentpayErrorSchema.safeParse({ code: 'NOPE', detail: '' }).success).toBe(false);
  });
});

describe('AgentpayError', () => {
  it('carries its code and detail', () => {
    const error = new AgentpayError('FEE_MISMATCH', 'fee.amount 24999 < 25000');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AgentpayError');
    expect(error.message).toBe('FEE_MISMATCH: fee.amount 24999 < 25000');
    expect(isAgentpayError(error)).toBe(true);
    expect(isAgentpayError(error, ErrorCode.FEE_MISMATCH)).toBe(true);
    expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(false);
    expect(isAgentpayError(new Error('FEE_MISMATCH'))).toBe(false);
  });

  it('names every code as its own value', () => {
    for (const [key, value] of Object.entries(ErrorCode)) expect(value).toBe(key);
    expect(Object.keys(ErrorCode)).toHaveLength(26);
    // A cap on what a swap may sell (maxSellAmount) is a budget refusal: BUDGET_EXCEEDED.
    expect(ErrorCode).not.toHaveProperty('SLIPPAGE_CAP');
  });
});
