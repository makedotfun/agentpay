import {
  ADDR,
  AgentpayError,
  AgentpayQuoteSchema,
  type AgentpayWellKnown,
  BASE,
  CALIBUR_ABI,
  type CaliburDelegate,
  caliburNonce,
  caliburTypedData,
  ErrorCode,
  type Fee,
  feeFor,
  intentHash,
  laneOf,
  MIN_HEADROOM_SECS,
  RelayReceiptSchema,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
  wrapSignature,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { fromViemAccount, MemoryStore, newPaymentId, type PayParams, pay } from '@agentpay/sdk';
import { compileCalls } from '@agentpay/sdk/compile';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { GasPricer } from './gas.ts';
import {
  CALIBUR_RUNTIME,
  delegationTo,
  EXECUTOR,
  fakeChain,
  type PaymentSpec,
  RECEIVER,
  rpcParams,
  signedPayment,
  testAccount,
} from './test-chain.ts';
import {
  InvalidPaymentError,
  MAX_VALID_TO_SECONDS,
  parseSignedPayment,
  type RelayMode,
  type VerifyContext,
  verifyPayment,
} from './verify.ts';

const payer = testAccount('payer');
const stranger = testAccount('stranger');
const FOREIGN_DELEGATE = '0x8a6700000000000000000000000000000000408a';
const THIRD = testAccount('third').address;
const FEE_TO = testAccount('fee').address;
const SCHEDULE = { bps: 25, minAmount: 0n, to: FEE_TO };
const GAS_USDC = 3_100n;
/** What 1 USDC owes at 25 bps plus gas. */
const OWED = feeFor(1_000_000n, SCHEDULE, GAS_USDC);

function context(client: VerifyContext['client'], extra: Partial<VerifyContext> = {}) {
  return { client, receiver: RECEIVER, executor: EXECUTOR, ...extra };
}

/** Relay mode at 25 bps, the relayer's gas at GAS_USDC. */
function relayContext(client: VerifyContext['client'], relay: Partial<RelayMode> = {}) {
  return context(client, {
    relay: { fee: SCHEDULE, gasUsdc: async () => GAS_USDC, ...relay },
  });
}

/** signedPayment with its fee compiled into the calls, as the SDK signs it (sellAmountMax too). */
async function relayedPayment(spec: PaymentSpec & { fee: Fee }) {
  const { fee, ...rest } = spec;
  const { payment } = await signedPayment(rest);
  const direct = payment.route.kind === 'direct';
  const intent = {
    ...payment.intent,
    fee,
    sellAmountMax: payment.intent.sellAmountMax + (direct ? fee.amount : 0n),
  };
  const batch = {
    ...payment.batch,
    batchedCall: { calls: compileCalls(intent, payment.route), revertOnFailure: true as const },
  };
  const signature = wrapSignature(
    await spec.payer.signTypedData(caliburTypedData(spec.payer.address, batch) as never),
  );
  const relayed: SignedPayment = { ...payment, intent, batch, signature };
  return { payment: relayed, wire: toWire(SignedPaymentSchema, relayed) };
}

/** `payment` with `batch` re-signed by `signer` over the payer's Calibur domain, as a wire body. */
async function resigned(payment: SignedPayment, signer = payer) {
  const signature = wrapSignature(
    await signer.signTypedData(caliburTypedData(payment.intent.payer, payment.batch) as never),
  );
  return toWire(SignedPaymentSchema, { ...payment, signature });
}

/** The code of the AgentpayError (InvalidPaymentError included) `run` rejects with. */
async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof AgentpayError) return error.code;
    throw error;
  }
  throw new Error('expected the payment to be refused');
}

/**
 * 1 USDC to THIRD through the SDK's own pay(): the payee quotes `quotedGas` as the fee's gas part,
 * then verifies what pay() signed with its relayer's gas at `gasNow`. Resolves with the fee the
 * SDK paid; rejects with verify's refusal, which pay() treats as final.
 */
async function paidThroughSdk(
  quotedGas: bigint,
  gasNow: bigint,
  options: Pick<PayParams, 'gasHeadroomBps'> = {},
): Promise<Fee | undefined> {
  const { client } = fakeChain();
  const amount = 1_000_000n;
  const paymentId = newPaymentId();
  const wellKnown: AgentpayWellKnown = {
    v: 1,
    chainId: BASE.id,
    receiver: RECEIVER,
    executor: EXECUTOR,
    schemes: ['agentpay-swap'],
    payEndpoint: '/agentpay/v1/pay',
    delegate: ADDR.CALIBUR,
    relayThirdParty: true,
    fee: SCHEDULE,
    quoteEndpoint: '/agentpay/v1/quote',
  };
  const quoted = feeFor(amount, SCHEDULE, quotedGas);
  const quote = toWire(AgentpayQuoteSchema, {
    route: { kind: 'direct' },
    sellAmountMax: amount + quoted,
    fee: { to: FEE_TO, amount: quoted, gasUsdc: quotedGas },
    executor: EXECUTOR,
    delegate: ADDR.CALIBUR,
    lane: laneOf(THIRD),
    validToWindow: { minHeadroomSeconds: MIN_HEADROOM_SECS, maxSeconds: MAX_VALID_TO_SECONDS },
  });
  let paid: Fee | undefined;
  const payee = async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/agentpay/v1/quote') return Response.json(quote);
    // pay()'s receipt lookup after a refusal: none.
    if (init?.method !== 'POST') return new Response(null, { status: 404 });
    try {
      const verified = await verifyPayment(
        JSON.parse(String(init.body)),
        relayContext(client, { gasUsdc: async () => gasNow }),
      );
      paid = verified.payment.intent.fee;
      return Response.json(
        toWire(RelayReceiptSchema, {
          paymentId,
          status: 'settled',
          txHash: `0x${'ab'.repeat(32)}`,
          blockNumber: 1n,
          received: verified.payment.intent.buyAmount,
          gasUsed: 100_000n,
        }),
      );
    } catch (error) {
      if (error instanceof AgentpayError) return Response.json(error.toJSON(), { status: 400 });
      throw error;
    }
  };
  await pay({
    client,
    signer: fromViemAccount(payer),
    payee: wellKnown,
    payeeUrl: 'https://payee.test',
    receiver: THIRD,
    amount,
    sellToken: ADDR.USDC,
    paymentId,
    store: new MemoryStore(),
    fetch: payee as typeof globalThis.fetch,
    maxSends: 1,
    ...options,
  });
  return paid;
}

describe('verify: accepted payments', () => {
  it('passes a first payment (code-less payer + Calibur authorization) and keeps the authorization', async () => {
    const { client, state } = fakeChain();
    const { payment, wire } = await signedPayment({ payer, route: 'v3' });
    const verified = await verifyPayment(wire, context(client));
    expect(verified.intentHash).toBe(intentHash(payment.intent));
    expect(verified.authorization).toEqual(payment.authorization);
    expect(verified.payment).toEqual(payment);
    // The seq of a code-less payer is read with Calibur's code overridden onto it.
    const seqCall = rpcParams(state, 'eth_call', (params) => params[2] !== undefined);
    const override = seqCall[2] as Record<string, { code: Hex }>;
    expect(Object.values(override)[0]?.code).toBe(CALIBUR_RUNTIME);
  });

  it('passes a delegated payer without an authorization', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 4n);
    const { wire } = await signedPayment({ payer, seq: 4n, authorizationNonce: null });
    const verified = await verifyPayment(wire, context(client));
    expect(verified.authorization).toBeUndefined();
  });

  it('drops a spent authorization once the payer is already delegated to Calibur', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    state.nonce.set(payer.address.toLowerCase(), 1);
    const { payment, wire } = await signedPayment({ payer, authorizationNonce: 0 });
    expect(payment.authorization).toBeDefined();
    const verified = await verifyPayment(wire, context(client));
    expect(verified.authorization).toBeUndefined();
  });
});

describe('verify step 1: zod parse', () => {
  it('refuses a body that is not a SignedPayment as INVALID_PAYMENT', async () => {
    const { client } = fakeChain();
    expect(await refusal(verifyPayment({ paymentId: 'x' }, context(client)))).toBe(
      ErrorCode.INVALID_PAYMENT,
    );
    expect(() => parseSignedPayment('not json')).toThrow(InvalidPaymentError);
    expect(() => parseSignedPayment('not json')).toThrow(AgentpayError);
  });

  it('refuses revertOnFailure: false (the schema pins it)', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer });
    (wire.batch.batchedCall as Record<string, unknown>).revertOnFailure = false;
    expect(await refusal(verifyPayment(wire, context(client)))).toBe('INVALID_PAYMENT');
  });
});

describe('verify step 2: chainId (rule 1)', () => {
  it('answers a chainId-0 authorization with CHAIN_ID_ZERO, not a parse error (N5)', async () => {
    const { client, state } = fakeChain();
    const { wire } = await signedPayment({ payer });
    (wire.authorization as Record<string, unknown>).chainId = 0;
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CHAIN_ID_ZERO);
    expect(state.calls).toEqual([]);
  });

  it('answers another chain with CHAIN_ID_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer });
    wire.intent.chainId = 1;
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CHAIN_ID_MISMATCH);
  });

  it('refuses an intent whose appData is not keccak256(paymentId)', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer });
    wire.paymentId = 'pay_someone_elses_id';
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.PAYMENT_ID_CONFLICT);
  });
});

describe('verify step 3: the delegate (rule 2)', () => {
  it('refuses an authorization to a delegate off the allow-list with DELEGATE_NOT_ALLOWED (N4)', async () => {
    const { client, state } = fakeChain();
    const { wire } = await signedPayment({ payer, delegate: FOREIGN_DELEGATE });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_ALLOWED,
    );
    expect(state.calls.some((c) => c.method === 'eth_getCode')).toBe(false);
  });

  it('refuses a Simple7702Account authorization as DELEGATE_NOT_SUPPORTED', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, delegate: ADDR.SIMPLE_7702 });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_SUPPORTED,
    );
  });

  it('refuses an authorization signed by someone other than the payer', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, authorizer: stranger });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_ALLOWED,
    );
  });
});

describe('verify step 4: payer code (rule 3)', () => {
  it('refuses a payer delegated to a foreign contract with FOREIGN_DELEGATION', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(FOREIGN_DELEGATE));
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.FOREIGN_DELEGATION);
  });

  it('refuses a contract payer with PAYER_IS_CONTRACT', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), CALIBUR_RUNTIME);
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.PAYER_IS_CONTRACT);
  });

  it('refuses a Simple7702Account payer with DELEGATE_NOT_SUPPORTED', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.SIMPLE_7702));
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_SUPPORTED,
    );
  });

  it('refuses a code-less payer with no authorization', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_ALLOWED,
    );
  });

  it("refuses an authorization whose nonce is not the payer's 'latest' account nonce", async () => {
    const { client, state } = fakeChain();
    state.nonce.set(payer.address.toLowerCase(), 3);
    const { wire } = await signedPayment({ payer, authorizationNonce: 2 });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.NONCE_STALE);
    expect(rpcParams(state, 'eth_getTransactionCount')[1]).toBe('latest');
  });
});

describe('verify step 4: the batch is signed under the Calibur the payer runs on', () => {
  /** `payment` with `batch` re-signed by the payer under `delegate`'s domain, as a wire body. */
  async function signedFor(payment: SignedPayment, delegate: CaliburDelegate) {
    const typed = caliburTypedData(payment.intent.payer, payment.batch, delegate);
    const signature = wrapSignature(await payer.signTypedData(typed as never));
    return toWire(SignedPaymentSchema, { ...payment, signature });
  }

  it('passes a payer already delegated to Calibur v1.1.0 that signs under its domain', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR_V1_1));
    state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 2n);
    const { payment } = await signedPayment({ payer, seq: 2n, authorizationNonce: null });
    const verified = await verifyPayment(
      await signedFor(payment, ADDR.CALIBUR_V1_1),
      context(client),
    );
    expect(verified.authorization).toBeUndefined();
    // The payer has code, so its seq is read off it as it is: no override, no Calibur code read.
    expect(rpcParams(state, 'eth_call')[2]).toBeUndefined();
    expect(state.calls.filter((c) => c.method === 'eth_getCode')).toHaveLength(1);
  });

  it('refuses a v1.1.0 payer whose batch is signed under v1.0.0, right after its code read', async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR_V1_1));
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    let error: unknown;
    await verifyPayment(wire, context(client)).catch((e: unknown) => {
      error = e;
    });
    expect((error as AgentpayError).code).toBe(ErrorCode.INVALID_PAYMENT);
    expect((error as AgentpayError).detail).toContain(
      `signed under Calibur ${ADDR.CALIBUR}'s domain`,
    );
    expect((error as AgentpayError).detail).toContain(`to Calibur ${ADDR.CALIBUR_V1_1}`);
    expect(state.calls.map((c) => c.method)).toEqual(['eth_getCode']);
  });

  it('refuses a v1.0.0 payer whose batch is signed under v1.1.0', async () => {
    const { client, state } = fakeChain();
    state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 0n);
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    const { payment } = await signedPayment({ payer, authorizationNonce: null });
    expect(
      await refusal(verifyPayment(await signedFor(payment, ADDR.CALIBUR_V1_1), context(client))),
    ).toBe(ErrorCode.INVALID_PAYMENT);
  });

  it("refuses a code-less payer whose batch is signed under a domain its authorization doesn't set", async () => {
    const { client } = fakeChain();
    const { payment } = await signedPayment({ payer });
    expect(payment.authorization?.address).toBe(ADDR.CALIBUR);
    expect(
      await refusal(verifyPayment(await signedFor(payment, ADDR.CALIBUR_V1_1), context(client))),
    ).toBe(ErrorCode.INVALID_PAYMENT);
  });

  it('refuses a first authorization to Calibur v1.1.0: a fresh payer is delegated to v1.0.0 only', async () => {
    const { client, state } = fakeChain();
    const { payment } = await signedPayment({ payer, delegate: ADDR.CALIBUR_V1_1 });
    const wire = await signedFor(payment, ADDR.CALIBUR_V1_1);
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(
      ErrorCode.DELEGATE_NOT_SUPPORTED,
    );
    expect(state.calls).toEqual([]);
  });
});

describe('verify step 5: the payee binding (rule 5)', () => {
  it('refuses a batch for another executor with EXECUTOR_NOT_PAYEE', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, executor: stranger.address });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
  });

  it('refuses executor address(0) (anyone could submit) with EXECUTOR_NOT_PAYEE', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, executor: ZERO_ADDRESS });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
  });

  it('refuses an intent that pays another receiver with EXECUTOR_NOT_PAYEE', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, receiver: stranger.address });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
  });

  it('refuses a buyAmount other than the amount the caller requires with AMOUNT_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, buyAmount: 999_999n });
    expect(await refusal(verifyPayment(wire, context(client, { amount: 1_000_000n })))).toBe(
      ErrorCode.AMOUNT_MISMATCH,
    );
  });

  it("refuses a gasLeg paid to anyone but the payee's executor", async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({
      payer,
      route: 'v3',
      gasLeg: { to: stranger.address, amount: 10n ** 12n },
    });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
  });

  it('refuses a direct-route gasLeg to the receiver (executor = payTo): it would inflate the Transfer sum', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({
      payer,
      executor: RECEIVER,
      gasLeg: { to: RECEIVER, amount: 5_000n },
    });
    const ctx = context(client, { executor: RECEIVER });
    expect(await refusal(verifyPayment(wire, ctx))).toBe(ErrorCode.AMOUNT_MISMATCH);
  });

  it('passes a v3-route gasLeg (WETH) to an executor that is also the receiver', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({
      payer,
      route: 'v3',
      executor: RECEIVER,
      gasLeg: { to: RECEIVER, amount: 10n ** 12n },
    });
    await expect(
      verifyPayment(wire, context(client, { executor: RECEIVER })),
    ).resolves.toBeDefined();
  });

  it("refuses a fee on a payment to this payee's own receiver with FEE_MISMATCH, relay mode or not", async () => {
    const { client } = fakeChain();
    const { wire } = await relayedPayment({ payer, fee: { to: FEE_TO, amount: 1n } });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.FEE_MISMATCH);
    expect(await refusal(verifyPayment(wire, relayContext(client)))).toBe(ErrorCode.FEE_MISMATCH);
  });
});

describe('verify step 5: relay mode (a third-party receiver, for the fee)', () => {
  it('passes a relayed payment carrying feeFor(buyAmount, schedule, gas now) to fee.to', async () => {
    const { client } = fakeChain();
    const fee = { to: FEE_TO, amount: OWED };
    for (const route of ['direct', 'v3'] as const) {
      const { payment, wire } = await relayedPayment({ payer, receiver: THIRD, route, fee });
      const verified = await verifyPayment(wire, relayContext(client));
      expect(verified.payment.intent.fee).toEqual(fee);
      expect(verified.intentHash).toBe(intentHash(payment.intent));
    }
  });

  it('passes a fee above the schedule: gas may fall between the quote and the send', async () => {
    const { client } = fakeChain();
    const { wire } = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: OWED + 1_000n },
    });
    await expect(verifyPayment(wire, relayContext(client))).resolves.toBeDefined();
  });

  it('refuses a fee below the schedule, to another wallet, or none at all with FEE_MISMATCH', async () => {
    const { client } = fakeChain();
    const below = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: OWED - 1n },
    });
    expect(await refusal(verifyPayment(below.wire, relayContext(client)))).toBe(
      ErrorCode.FEE_MISMATCH,
    );
    const elsewhere = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: stranger.address, amount: OWED },
    });
    expect(await refusal(verifyPayment(elsewhere.wire, relayContext(client)))).toBe(
      ErrorCode.FEE_MISMATCH,
    );
    const none = await signedPayment({ payer, receiver: THIRD });
    expect(await refusal(verifyPayment(none.wire, relayContext(client)))).toBe(
      ErrorCode.FEE_MISMATCH,
    );
  });

  it('judges the fee against the gas quoted now, and passes no fee when the schedule owes none', async () => {
    const { client } = fakeChain();
    const { wire } = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: OWED },
    });
    // Gas rose since the payer's quote: the same fee is now short.
    const dearer = relayContext(client, { gasUsdc: async () => GAS_USDC + 1n });
    expect(await refusal(verifyPayment(wire, dearer))).toBe(ErrorCode.FEE_MISMATCH);

    const free = relayContext(client, {
      fee: { bps: 0, minAmount: 0n, to: FEE_TO },
      gasUsdc: async () => 0n,
    });
    const none = await signedPayment({ payer, receiver: THIRD });
    await expect(verifyPayment(none.wire, free)).resolves.toBeDefined();
  });

  it("passes the SDK's payment when gas rose between its quote and verify, up to its headroom", async () => {
    // pay() pays the gas part with 25% headroom: ceil(3_100 * 1.25) = 3_875.
    const headroom = 3_875n;
    const fee = { to: FEE_TO, amount: feeFor(1_000_000n, SCHEDULE, headroom) };
    expect(await paidThroughSdk(GAS_USDC, GAS_USDC + 1n)).toEqual(fee);
    expect(await paidThroughSdk(GAS_USDC, headroom)).toEqual(fee);
  });

  it("refuses the SDK's payment with FEE_MISMATCH when gas rose beyond its headroom, or with none", async () => {
    expect(await refusal(paidThroughSdk(GAS_USDC, 3_876n))).toBe(ErrorCode.FEE_MISMATCH);
    // gasHeadroomBps 0 pays the quoted fee exactly: one unit of gas more is short.
    const exact = { gasHeadroomBps: 0 };
    expect(await paidThroughSdk(GAS_USDC, GAS_USDC, exact)).toEqual({ to: FEE_TO, amount: OWED });
    expect(await refusal(paidThroughSdk(GAS_USDC, GAS_USDC + 1n, exact))).toBe(
      ErrorCode.FEE_MISMATCH,
    );
  });

  it('refuses an intent fee the calls do not pay with CALLS_MISMATCH (verified structurally)', async () => {
    const { client } = fakeChain();
    // test-chain sets the fee after compiling: the batch pays the receiver only.
    const { wire } = await signedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: OWED },
    });
    expect(await refusal(verifyPayment(wire, relayContext(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });

  it('refuses a relayed gasLeg with FEE_MISMATCH: the fee already pays the gas', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({
      payer,
      receiver: THIRD,
      route: 'v3',
      gasLeg: { to: EXECUTOR, amount: 10n ** 12n },
    });
    expect(await refusal(verifyPayment(wire, relayContext(client)))).toBe(ErrorCode.FEE_MISMATCH);
  });

  it('refuses a receiver that is the payer or the fee wallet with AMOUNT_MISMATCH', async () => {
    const { client } = fakeChain();
    const fee = { to: FEE_TO, amount: OWED };
    for (const receiver of [payer.address, FEE_TO]) {
      const { wire } = await relayedPayment({ payer, receiver, fee });
      expect(await refusal(verifyPayment(wire, relayContext(client)))).toBe(
        ErrorCode.AMOUNT_MISMATCH,
      );
    }
  });
});

describe('verify step 6: recompiled calls', () => {
  it('refuses a batch whose calls differ from the compiled ones with CALLS_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer });
    const call = wire.batch.batchedCall.calls[0] as { data: Hex };
    // Same transfer, to the stranger instead of the receiver.
    const { args } = decodeFunctionData({ abi: erc20Abi, data: call.data });
    call.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [stranger.address, args[1] as bigint],
    });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });

  it('refuses an extra payer-supplied call with CALLS_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, route: 'v3' });
    wire.batch.batchedCall.calls.push({
      to: ADDR.WETH,
      value: '0',
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [stranger.address, 1n],
      }),
    });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });

  it('refuses a route that does not fit the intent with CALLS_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer, route: 'v3' });
    wire.route = { kind: 'direct' };
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });

  it('refuses a batch deadline other than validTo with CALLS_MISMATCH', async () => {
    const { client } = fakeChain();
    const { wire } = await signedPayment({ payer });
    wire.batch.deadline = String(Number(wire.intent.validTo) + 600);
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });
});

describe('verify step 7: deadline headroom', () => {
  it('refuses a passed validTo with DEADLINE_PASSED', async () => {
    const { client } = fakeChain();
    const now = Math.floor(Date.now() / 1000);
    const { wire } = await signedPayment({ payer, validTo: now - 1 });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.DEADLINE_PASSED);
  });

  it('refuses less than 20 s of headroom with DEADLINE_TOO_SOON', async () => {
    const { client } = fakeChain();
    const now = Math.floor(Date.now() / 1000);
    const { wire } = await signedPayment({ payer, validTo: now + 10 });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.DEADLINE_TOO_SOON);
  });

  it('refuses a signed validTo beyond the payee window with DEADLINE_TOO_FAR, before the seq read', async () => {
    const { client, state } = fakeChain();
    const now = Math.floor(Date.now() / 1000);
    const { wire } = await signedPayment({ payer, validTo: now + MAX_VALID_TO_SECONDS + 1 });
    const ctx = context(client, { now: () => now });
    expect(await refusal(verifyPayment(wire, ctx))).toBe(ErrorCode.DEADLINE_TOO_FAR);
    expect(state.calls.some((c) => c.method === 'eth_call')).toBe(false);
  });

  it('passes a validTo at the window edge, and honours a narrower window', async () => {
    const { client } = fakeChain();
    const now = Math.floor(Date.now() / 1000);
    const edge = await signedPayment({ payer, validTo: now + MAX_VALID_TO_SECONDS });
    await expect(
      verifyPayment(edge.wire, context(client, { now: () => now })),
    ).resolves.toBeDefined();
    const { wire } = await signedPayment({ payer, validTo: now + 90 });
    const narrow = context(client, { now: () => now, maxValidToSeconds: 60 });
    expect(await refusal(verifyPayment(wire, narrow))).toBe(ErrorCode.DEADLINE_TOO_FAR);
  });

  it('judges headroom by the chain clock when the chain runs ahead (a warped fork)', async () => {
    const { client, state } = fakeChain();
    const now = Math.floor(Date.now() / 1000);
    state.time = BigInt(now + 1_000);
    const { wire } = await signedPayment({ payer, validTo: now + 120 });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.DEADLINE_PASSED);
  });
});

describe('verify step 8: Calibur nonce', () => {
  it('refuses a batch nonce that is not caliburNonce(lane, seq) with CALLS_MISMATCH', async () => {
    const { client } = fakeChain();
    const { payment, wire } = await signedPayment({ payer });
    wire.batch.nonce = String(caliburNonce(payment.intent.lane, 7n));
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.CALLS_MISMATCH);
  });

  it("refuses a seq that is not the lane's on-chain seq with NONCE_STALE", async () => {
    const { client, state } = fakeChain();
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 5n);
    const { wire } = await signedPayment({ payer, seq: 4n, authorizationNonce: null });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.NONCE_STALE);
    const { data } = rpcParams(state, 'eth_call')[0] as { data: Hex };
    expect(decodeFunctionData({ abi: CALIBUR_ABI, data }).functionName).toBe('getSeq');
  });

  it('refuses a stale nonce on a non-default lane, reading getSeq for that lane', async () => {
    const { client, state } = fakeChain();
    const lane = laneOf(RECEIVER, 1n);
    state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    state.seq.set(`${payer.address.toLowerCase()}:${lane}`, 3n);
    const { wire } = await signedPayment({
      payer,
      laneIndex: 1n,
      seq: 2n,
      authorizationNonce: null,
    });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.NONCE_STALE);
    const { data } = rpcParams(state, 'eth_call')[0] as { data: Hex };
    expect(decodeFunctionData({ abi: CALIBUR_ABI, data }).args).toEqual([lane]);
  });

  it("reads a re-delegating payer's seq from its own storage (state override), not as 0", async () => {
    const { client, state } = fakeChain();
    state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 2n);
    const { wire } = await signedPayment({ payer, seq: 0n });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.NONCE_STALE);
  });
});

describe('verify step 8: the Calibur signature and keyHash, off-chain', () => {
  const chainWork = (calls: { method: string }[]) =>
    calls.filter((c) => c.method === 'eth_call' || c.method === 'eth_estimateGas');

  it('refuses a batch signed by another key with INVALID_PAYMENT, before any eth_call or estimateGas', async () => {
    const { client, state } = fakeChain();
    const { payment } = await signedPayment({ payer });
    const wire = await resigned(payment, stranger);
    const error = await verifyPayment(wire, context(client)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentpayError);
    expect((error as AgentpayError).code).toBe(ErrorCode.INVALID_PAYMENT);
    expect((error as AgentpayError).detail).toContain(stranger.address);
    expect(chainWork(state.calls)).toEqual([]);
  });

  it('refuses a batch for a key other than the root key with INVALID_PAYMENT, before any eth_call', async () => {
    const { client, state } = fakeChain();
    const { payment } = await signedPayment({ payer });
    const keyHash: Hex = `0x${'11'.repeat(32)}`;
    // Signed by the payer itself, so only the keyHash is wrong.
    const wire = await resigned({ ...payment, batch: { ...payment.batch, keyHash } });
    const error = await verifyPayment(wire, context(client)).catch((e: unknown) => e);
    expect((error as AgentpayError).code).toBe(ErrorCode.INVALID_PAYMENT);
    expect((error as AgentpayError).detail).toContain('keyHash');
    expect(chainWork(state.calls)).toEqual([]);
  });

  it('refuses a signature that is not abi.encode(bytes, bytes) with INVALID_PAYMENT', async () => {
    const { client, state } = fakeChain();
    const { payment } = await signedPayment({ payer });
    const raw = await payer.signTypedData(
      caliburTypedData(payment.intent.payer, payment.batch) as never,
    );
    const wire = toWire(SignedPaymentSchema, { ...payment, signature: raw });
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.INVALID_PAYMENT);
    expect(chainWork(state.calls)).toEqual([]);
  });

  it("passes a batch the payer's root key re-signed, so the check reads the signature itself", async () => {
    const { client } = fakeChain();
    const { payment } = await signedPayment({ payer });
    await expect(verifyPayment(await resigned(payment), context(client))).resolves.toBeDefined();
  });
});

describe('verify: every off-chain check runs before any RPC call', () => {
  const L1_FIXTURE = { l1Fee: 2_770_489_333n };

  /**
   * Relay mode with its gas priced the way serve() prices it: a GasPricer reading the gas price
   * and the quoter off the same fake chain, so a gas read shows up in `state.calls`.
   */
  function pricedRelay(client: VerifyContext['client']) {
    const pricer = new GasPricer({ client, network: 'base-fork', l1FeeFixture: L1_FIXTURE });
    const reads = { gas: 0 };
    const relay: RelayMode = {
      fee: SCHEDULE,
      gasUsdc: async () => {
        reads.gas += 1;
        return pricer.gasUsdc();
      },
    };
    return { ctx: context(client, { relay }), reads };
  }

  /** What 1 USDC owes at that gas, quoted off a twin chain so `state.calls` stays empty. */
  async function owedNow(): Promise<bigint> {
    const quoted = new GasPricer({
      client: fakeChain().client,
      network: 'base-fork',
      l1FeeFixture: L1_FIXTURE,
    });
    return feeFor(1_000_000n, SCHEDULE, await quoted.gasUsdc());
  }

  it('refuses a forged-signature POST body as INVALID_PAYMENT with zero RPC calls', async () => {
    const { client, state } = fakeChain();
    const { payment } = await signedPayment({ payer });
    const wire = await resigned(payment, stranger);
    expect(await refusal(verifyPayment(wire, context(client)))).toBe(ErrorCode.INVALID_PAYMENT);
    // Not getCode, not the account nonce, not the latest block for the deadline, not getSeq.
    expect(state.calls).toEqual([]);
  });

  it('refuses a relayed payment with a forged signature with zero RPC calls: no getCode, gas price or quoter', async () => {
    const { client, state } = fakeChain();
    const { ctx, reads } = pricedRelay(client);
    const { payment } = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: await owedNow() },
    });
    const wire = await resigned(payment, stranger);
    expect(await refusal(verifyPayment(wire, ctx))).toBe(ErrorCode.INVALID_PAYMENT);
    expect(reads.gas).toBe(0);
    expect(state.calls).toEqual([]);
  });

  it('refuses each off-chain fault with zero RPC calls', async () => {
    const { payment } = await signedPayment({ payer });
    const keyHash: Hex = `0x${'11'.repeat(32)}`;
    const { wire: tampered } = await signedPayment({ payer });
    const call = tampered.batch.batchedCall.calls[0] as { data: Hex };
    call.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [stranger.address, 1n],
    });
    const cases: [string, Promise<{ wire: unknown }>, ErrorCode][] = [
      [
        'a batch for another executor',
        signedPayment({ payer, executor: stranger.address }),
        ErrorCode.EXECUTOR_NOT_PAYEE,
      ],
      [
        'a batch nonce off caliburNonce(lane, seq)',
        resigned({
          ...payment,
          batch: { ...payment.batch, nonce: caliburNonce(payment.intent.lane, 7n) },
        }).then((wire) => ({ wire })),
        ErrorCode.CALLS_MISMATCH,
      ],
      [
        'a keyHash other than the root key',
        resigned({ ...payment, batch: { ...payment.batch, keyHash } }).then((wire) => ({ wire })),
        ErrorCode.INVALID_PAYMENT,
      ],
      [
        'calls that are not the compiled ones',
        Promise.resolve({ wire: tampered }),
        ErrorCode.CALLS_MISMATCH,
      ],
    ];
    for (const [what, built, code] of cases) {
      const { client, state } = fakeChain();
      const { wire } = await built;
      expect(await refusal(verifyPayment(wire, context(client))), what).toBe(code);
      expect(state.calls, what).toEqual([]);
    }
  });

  it("refuses a relayed fee's structure with zero RPC calls: the fee wallet, the payer as receiver", async () => {
    const elsewhere = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: stranger.address, amount: OWED },
    });
    const toPayer = await relayedPayment({
      payer,
      receiver: payer.address,
      fee: { to: FEE_TO, amount: OWED },
    });
    const toFeeWallet = await relayedPayment({
      payer,
      receiver: FEE_TO,
      fee: { to: FEE_TO, amount: OWED },
    });
    for (const [wire, code] of [
      [elsewhere.wire, ErrorCode.FEE_MISMATCH],
      [toPayer.wire, ErrorCode.AMOUNT_MISMATCH],
      [toFeeWallet.wire, ErrorCode.AMOUNT_MISMATCH],
    ] as const) {
      const { client, state } = fakeChain();
      const { ctx, reads } = pricedRelay(client);
      expect(await refusal(verifyPayment(wire, ctx))).toBe(code);
      expect(reads.gas).toBe(0);
      expect(state.calls).toEqual([]);
    }
  });

  it('reads the chain (code, gas price, quoter, seq) only for a payment every off-chain check passed', async () => {
    const { client, state } = fakeChain();
    const { ctx, reads } = pricedRelay(client);
    const { wire } = await relayedPayment({
      payer,
      receiver: THIRD,
      fee: { to: FEE_TO, amount: await owedNow() },
    });
    await expect(verifyPayment(wire, ctx)).resolves.toBeDefined();
    expect(reads.gas).toBe(1);
    const methods = new Set(state.calls.map((c) => c.method));
    for (const method of ['eth_getCode', 'eth_gasPrice', 'eth_call']) {
      expect(methods.has(method), method).toBe(true);
    }
  });
});
