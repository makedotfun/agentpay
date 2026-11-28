import {
  ADDR,
  AgentpayError,
  appDataOf,
  CALIBUR_ABI,
  ErrorCode,
  fromWire,
  isAgentpayError,
  laneOf,
  SignedPaymentSchema,
} from '@agentpay/core';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import { batchSettlementABI } from '@x402/evm/batch-settlement';
import {
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
} from '@x402/extensions/payment-identifier';
import {
  type Address,
  concat,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  parseAbi,
  recoverTypedDataAddress,
  type TypedDataDefinition,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AgentpayFetchOptions,
  createAgentpayFetch,
  REFUSED_OUTRIGHT,
  refusedOutright,
  settlesUntil,
} from './fetch.ts';
import { MULTICALL3, QUOTER_V2_ABI } from './route.ts';
import { derivePaymentId, InsufficientFundsError } from './schemes/common.ts';
import { fromViemAccount } from './signers/viem.ts';
import { MemoryStore } from './store.ts';

const account = privateKeyToAccount(
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
);
const RECEIVER: Address = getAddress('0x00000000000000000000000000000000000000b0');
const AUTHORIZER: Address = getAddress('0x00000000000000000000000000000000000000a1');
const EXECUTOR: Address = getAddress('0x00000000000000000000000000000000000000e1');
const URL_ = 'http://payee.test/v1/quote?pair=eth-usd';
const WALL = 1_900_000_000;
const DAY = 86_400;
const ONE_USDC = 1_000_000n;
const PRICE = '10000'; // 0.01 USDC
const CALIBUR_CODE = concat(['0xef0100', ADDR.CALIBUR]);
// ~2231 USDC/ETH: WETH wei per USDC base unit at every tier, 500 the cheapest.
const WEI_PER_USDC: Record<number, bigint> = {
  100: 448_200_000n,
  500: 448_100_000n,
  3000: 449_500_000n,
  10000: 453_900_000n,
};

const EXACT: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 60,
  extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
};
const CHANNEL: PaymentRequirements = {
  scheme: 'batch-settlement',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 300,
  extra: {
    name: 'USD Coin',
    version: '2',
    receiverAuthorizer: AUTHORIZER,
    withdrawDelay: DAY,
  },
};
const SWAP: PaymentRequirements = {
  scheme: 'agentpay-swap',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 120,
  extra: {
    delegate: ADDR.CALIBUR,
    executor: EXECUTOR,
    laneIndex: '0',
    sellTokens: [ADDR.WETH],
    maxValidToSeconds: 120,
    priceIncludesGas: true,
  },
};
const ACCEPTS = [EXACT, CHANNEL, SWAP];

const USDC_ABI = [
  ...erc20Abi,
  ...parseAbi(['function isBlacklisted(address account) view returns (bool)']),
];

/** Base as the fetch reads it: balances, x402BatchSettlement, Calibur's seq, QuoterV2. */
interface Chain {
  code: Hex;
  usdc: bigint;
  weth: bigint;
  seq: bigint;
  channel: { balance: bigint; totalClaimed: bigint };
  calls: string[];
}

function chainOf(overrides: Partial<Chain> = {}): Chain {
  return {
    code: CALIBUR_CODE,
    usdc: 0n,
    weth: 0n,
    seq: 7n,
    channel: { balance: 0n, totalClaimed: 0n },
    calls: [],
    ...overrides,
  };
}

function clientOf(chain: Chain) {
  return createClient({
    transport: custom(
      {
        async request({ method, params }) {
          switch (method) {
            case 'eth_chainId':
              return numberToHex(8453);
            case 'eth_getCode':
              return chain.code;
            case 'eth_getTransactionCount':
              return numberToHex(3);
            case 'eth_getBlockByNumber':
              return {
                number: numberToHex(53_746_400),
                hash: `0x${'11'.repeat(32)}`,
                timestamp: numberToHex(WALL),
                transactions: [],
              };
            case 'eth_call': {
              const { to, data } = (params as [{ to: Address; data: Hex }])[0];
              if (isAddressEqual(to, ADDR.USDC) || isAddressEqual(to, ADDR.WETH)) {
                const call = decodeFunctionData({ abi: USDC_ABI, data });
                const token = isAddressEqual(to, ADDR.USDC) ? 'usdc' : 'weth';
                chain.calls.push(`${token}.${call.functionName}`);
                if (call.functionName === 'isBlacklisted') {
                  return encodeFunctionResult({
                    abi: USDC_ABI,
                    functionName: 'isBlacklisted',
                    result: false,
                  });
                }
                if (call.functionName !== 'balanceOf')
                  throw new Error(`unexpected ${call.functionName}`);
                return encodeFunctionResult({
                  abi: erc20Abi,
                  functionName: 'balanceOf',
                  result: chain[token],
                });
              }
              if (isAddressEqual(to, ADDR.X402_BATCH_SETTLEMENT)) {
                const call = decodeFunctionData({ abi: batchSettlementABI, data });
                chain.calls.push(call.functionName);
                switch (call.functionName) {
                  case 'channels':
                    return encodeFunctionResult({
                      abi: batchSettlementABI,
                      functionName: 'channels',
                      result: [chain.channel.balance, chain.channel.totalClaimed],
                    });
                  case 'pendingWithdrawals':
                    return encodeFunctionResult({
                      abi: batchSettlementABI,
                      functionName: 'pendingWithdrawals',
                      result: [0n, 0],
                    });
                  case 'refundNonce':
                    return encodeFunctionResult({
                      abi: batchSettlementABI,
                      functionName: 'refundNonce',
                      result: 0n,
                    });
                }
                throw new Error(`unexpected ${call.functionName}`);
              }
              if (isAddressEqual(to, account.address)) {
                const call = decodeFunctionData({ abi: CALIBUR_ABI, data });
                if (call.functionName !== 'getSeq')
                  throw new Error(`unexpected ${call.functionName}`);
                chain.calls.push(`getSeq(${call.args[0]})`);
                return encodeFunctionResult({
                  abi: CALIBUR_ABI,
                  functionName: 'getSeq',
                  result: chain.seq,
                });
              }
              if (isAddressEqual(to, MULTICALL3)) {
                const agg = decodeFunctionData({ abi: multicall3Abi, data });
                if (agg.functionName !== 'aggregate3')
                  throw new Error(`unexpected ${agg.functionName}`);
                chain.calls.push('quote');
                return encodeFunctionResult({
                  abi: multicall3Abi,
                  functionName: 'aggregate3',
                  result: agg.args[0].map((c) => {
                    const q = decodeFunctionData({ abi: QUOTER_V2_ABI, data: c.callData });
                    if (q.functionName !== 'quoteExactOutputSingle') throw new Error('unexpected');
                    const p = q.args[0];
                    return {
                      success: true,
                      returnData: encodeFunctionResult({
                        abi: QUOTER_V2_ABI,
                        functionName: 'quoteExactOutputSingle',
                        result: [(WEI_PER_USDC[p.fee] as bigint) * p.amount, 1n, 1, 80_000n],
                      }),
                    };
                  }),
                });
              }
              throw new Error(`unexpected eth_call to ${to}`);
            }
          }
          throw new Error(`unexpected RPC ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
}

/**
 * The payer key, its signTypedData a spy over the account's own: a ChannelSigner signs any
 * EIP-712 typed data, which the AgentSigner's (Calibur only) does not take.
 */
function signerOf() {
  const real = fromViemAccount(account);
  return {
    address: real.address,
    signTypedData: vi.fn((typedData: TypedDataDefinition) => account.signTypedData(typedData)),
    signAuthorization: vi.fn(real.signAuthorization),
  };
}

const requiredOf = (accepts: PaymentRequirements[], error?: string): PaymentRequired => ({
  x402Version: 2,
  ...(error === undefined ? {} : { error }),
  resource: { url: URL_, description: 'a quote', mimeType: 'application/json' },
  accepts,
  extensions: { 'payment-identifier': declarePaymentIdentifierExtension(true) },
});

const challenge = (accepts: PaymentRequirements[], error?: string): Response =>
  new Response('{}', {
    status: 402,
    headers: { 'payment-required': encodePaymentRequiredHeader(requiredOf(accepts, error)) },
  });

const served = (settle?: SettleResponse): Response =>
  new Response(JSON.stringify({ price: '2231.40' }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(settle === undefined ? {} : { 'payment-response': encodePaymentResponseHeader(settle) }),
    },
  });

const settledAs = (payload: PaymentPayload): SettleResponse => ({
  success: true,
  transaction: `0x${'ab'.repeat(32)}`,
  network: 'eip155:8453',
  ...(payload.accepted.scheme === 'batch-settlement'
    ? { extra: { chargedAmount: payload.accepted.amount } }
    : {}),
});

/** A 402 refusing a payment outright, without a PAYMENT-RESPONSE: see REFUSED_OUTRIGHT. */
const OUTRIGHT = 'invalid_exact_evm_signature';

/** 402s that do not prove the payment they answer was refused: it may still settle. */
const UNPROVEN: [string, () => Response][] = [
  ['a bare re-challenge', () => challenge(ACCEPTS)],
  ['a nonce already used', () => challenge(ACCEPTS, 'invalid_exact_evm_nonce_already_used')],
  [
    'an outright error beside a PAYMENT-RESPONSE',
    () =>
      new Response('{}', {
        status: 402,
        headers: {
          'payment-required': encodePaymentRequiredHeader(requiredOf(ACCEPTS, OUTRIGHT)),
          'payment-response': encodePaymentResponseHeader({
            success: false,
            errorReason: 'unexpected_settle_error',
            transaction: '',
            network: 'eip155:8453',
          }),
        },
      }),
  ],
  ['a 402 with no PAYMENT-REQUIRED', () => new Response('{}', { status: 402 })],
];

type Paid = (payload: PaymentPayload, header: string, n: number) => Response | Promise<Response>;

/** The payee over a mocked fetch: 402 without PAYMENT-SIGNATURE, `paid` with one. */
function payeeOf(accepts: PaymentRequirements[], paid: Paid = (p) => served(settledAs(p))) {
  const headers: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(URL_);
    const header = request.headers.get('payment-signature');
    if (header === null) return challenge(accepts);
    headers.push(header);
    return paid(decodePaymentSignatureHeader(header), header, headers.length);
  });
  return { fetch, headers, payloads: () => headers.map(decodePaymentSignatureHeader) };
}

function setup(
  chain: Chain,
  payee: ReturnType<typeof payeeOf>,
  options: Partial<AgentpayFetchOptions> = {},
) {
  const signer = signerOf();
  const store = new MemoryStore();
  const sleep = vi.fn(async (_ms: number) => {});
  const fetch = createAgentpayFetch({
    client: clientOf(chain),
    signer,
    budget: { perCall: ONE_USDC, perDay: 10n * ONE_USDC },
    store,
    fetch: payee.fetch as typeof globalThis.fetch,
    sleep,
    ...options,
  });
  return { fetch, signer, store, sleep };
}

const primaryTypes = (signer: ReturnType<typeof signerOf>): string[] =>
  signer.signTypedData.mock.calls.map(([typed]) => typed.primaryType as string);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(WALL * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createAgentpayFetch', () => {
  it('passes a response that is not a 402 through untouched, reading no chain', async () => {
    const chain = chainOf({ usdc: ONE_USDC });
    const response = served();
    const payee = { fetch: vi.fn(async () => response), headers: [], payloads: () => [] };
    const { fetch, signer } = setup(chain, payee);

    expect(await fetch(URL_)).toBe(response);
    expect(chain.calls).toEqual([]);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('pays exact from free USDC: an ERC-3009 transfer to payTo, with a payment-identifier', async () => {
    const chain = chainOf({ usdc: ONE_USDC, weth: 10n ** 18n });
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chain, payee);

    const response = await fetch(URL_);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ price: '2231.40' });
    const [payload] = payee.payloads();
    expect(payee.headers).toHaveLength(1);
    expect(payload?.accepted).toEqual(EXACT);
    expect(extractPaymentIdentifier(payload as PaymentPayload)).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    const { authorization, signature } = (payload as PaymentPayload).payload as {
      authorization: { from: Address; to: Address; value: string };
      signature: Hex;
    };
    expect(getAddress(authorization.from)).toBe(account.address);
    expect(getAddress(authorization.to)).toBe(RECEIVER);
    expect(authorization.value).toBe(PRICE);
    expect(primaryTypes(signer)).toEqual(['TransferWithAuthorization']);
    const typed = signer.signTypedData.mock.calls[0]?.[0] as TypedDataDefinition;
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(account.address);
  });

  it('opens a channel with all free USDC when the policy allows, then pays vouchers on it', async () => {
    const chain = chainOf({ usdc: ONE_USDC });
    const payee = payeeOf(ACCEPTS, (payload) => {
      if (payload.payload.type === 'deposit') {
        chain.usdc = 0n;
        chain.channel.balance = ONE_USDC;
      }
      return served(settledAs(payload));
    });
    const { fetch, signer } = setup(chain, payee, { channel: { deposit: 'all' } });

    expect((await fetch(URL_)).status).toBe(200);
    expect((await fetch(URL_)).status).toBe(200);
    expect((await fetch(URL_)).status).toBe(200);

    const payloads = payee.payloads();
    const [open, ...vouchers] = payloads;
    expect(open?.accepted.scheme).toBe('batch-settlement');
    expect(open?.payload.type).toBe('deposit');
    expect(open?.payload.deposit).toMatchObject({ amount: String(ONE_USDC) });
    expect(vouchers.map((p) => p.payload.type)).toEqual(['voucher', 'voucher']);
    // Cumulative: each voucher claims the last plus this request.
    expect(
      payloads.map((p) => (p.payload.voucher as { maxClaimableAmount: string }).maxClaimableAmount),
    ).toEqual(['10000', '20000', '30000']);
    expect(primaryTypes(signer)).toEqual([
      'ReceiveWithAuthorization',
      'Voucher',
      'Voucher',
      'Voucher',
    ]);
    const ids = payee.payloads().map((p) => extractPaymentIdentifier(p));
    expect(new Set(ids).size).toBe(3);
  });

  it('pays with exact, not a new channel, when no channel policy is set', async () => {
    const payee = payeeOf(ACCEPTS);
    const { fetch } = setup(chainOf({ usdc: ONE_USDC }), payee);

    await fetch(URL_);

    expect(payee.payloads().map((p) => p.accepted.scheme)).toEqual(['exact']);
  });

  it('swaps from held WETH when there is no USDC: a SignedPayment only extra.executor submits', async () => {
    const chain = chainOf({ usdc: 0n, weth: 10n ** 18n, code: '0x' });
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chain, payee);

    expect((await fetch(URL_)).status).toBe(200);

    const [payload] = payee.payloads();
    expect(payload?.accepted).toEqual(SWAP);
    const paymentId = extractPaymentIdentifier(payload as PaymentPayload);
    const payment = fromWire(SignedPaymentSchema, payload?.payload);
    expect(payment.paymentId).toBe(paymentId);
    expect(payment.intent).toMatchObject({
      payer: account.address,
      receiver: RECEIVER,
      buyToken: ADDR.USDC,
      buyAmount: 10_000n,
      sellToken: ADDR.WETH,
      validTo: WALL + 90,
      lane: laneOf(RECEIVER, 0n),
      seq: 0n,
      appData: appDataOf(paymentId as string),
    });
    expect(payment.batch.executor).toBe(EXECUTOR);
    expect(payment.authorization).toBeDefined();
    expect(signer.signAuthorization).toHaveBeenCalledOnce();
    expect(primaryTypes(signer)).toEqual(['SignedBatchedCall']);
  });

  it('reads the swap seq from Calibur when the payer is already delegated', async () => {
    const chain = chainOf({ usdc: 0n, weth: 10n ** 18n });
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chain, payee);

    await fetch(URL_);

    const payment = fromWire(SignedPaymentSchema, payee.payloads()[0]?.payload);
    expect(payment.intent.seq).toBe(7n);
    expect(payment.authorization).toBeUndefined();
    expect(signer.signAuthorization).not.toHaveBeenCalled();
    expect(chain.calls).toContain(`getSeq(${laneOf(RECEIVER, 0n)})`);
  });

  it('throws InsufficientFundsError when no accept is funded, signing nothing', async () => {
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chainOf({ usdc: 9_999n }), payee);

    const error = await fetch(URL_).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InsufficientFundsError);
    expect((error as InsufficientFundsError).held).toBe(9_999n);
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(payee.headers).toEqual([]);
  });

  it('refuses over perCall with BUDGET_EXCEEDED before signing', async () => {
    const chain = chainOf({ usdc: ONE_USDC });
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chain, payee, {
      budget: { perCall: 9_999n, perDay: ONE_USDC },
    });

    const error = await fetch(URL_).catch((e: unknown) => e);

    expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(payee.headers).toEqual([]);
  });

  describe('an agentpay-swap payment counts its offer, gas headroom included', () => {
    // The offer: 10_000 + ceil(4_000 * 25%) = 11_000.
    const SWAP_GAS: PaymentRequirements = { ...SWAP, extra: { ...SWAP.extra, gasUsdc: '4000' } };
    const chain = () => chainOf({ usdc: 0n, weth: 10n ** 18n });

    it('against perCall, before signing, when only the headroom is over it', async () => {
      const payee = payeeOf([SWAP_GAS]);
      const { fetch, signer } = setup(chain(), payee, {
        budget: { perCall: 10_999n, perDay: ONE_USDC },
      });

      const error = await fetch(URL_).catch((e: unknown) => e);

      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect((error as AgentpayError).message).toMatch(/asks 11000; perCall is 10999/);
      expect(signer.signTypedData).not.toHaveBeenCalled();
      expect(payee.headers).toEqual([]);
    });

    it('against perDay', async () => {
      const payee = payeeOf([SWAP_GAS]);
      const { fetch, signer } = setup(chain(), payee, {
        budget: { perCall: 11_000n, perDay: 21_999n },
      });

      expect((await fetch(URL_)).status).toBe(200);
      expect(payee.payloads()[0]?.accepted.amount).toBe('11000');
      const error = await fetch(URL_).catch((e: unknown) => e);

      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect(primaryTypes(signer)).toEqual(['SignedBatchedCall']);
      expect(payee.headers).toHaveLength(1);
    });
  });

  it('counts each signed payment against perDay, over a rolling 24 h', async () => {
    const payee = payeeOf(ACCEPTS);
    const { fetch, signer } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      budget: { perCall: ONE_USDC, perDay: 20_000n },
    });

    await fetch(URL_);
    await fetch(URL_);
    const error = await fetch(URL_).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentpayError);
    expect((error as AgentpayError).code).toBe(ErrorCode.BUDGET_EXCEEDED);
    expect(signer.signTypedData).toHaveBeenCalledTimes(2);

    vi.setSystemTime((WALL + DAY + 1) * 1000);
    expect((await fetch(URL_)).status).toBe(200);
    expect(signer.signTypedData).toHaveBeenCalledTimes(3);
  });

  it('derives the payment-identifier from Idempotency-Key, method and URL; random without a key', async () => {
    const payee = payeeOf(ACCEPTS, (p) => served(settledAs(p)));
    const { fetch } = setup(chainOf({ usdc: ONE_USDC }), payee);

    await fetch(URL_, { headers: { 'Idempotency-Key': 'job-1' } });
    await fetch(URL_, { method: 'POST', body: '{}', headers: { 'Idempotency-Key': 'job-1' } });
    await fetch(URL_);
    await fetch(URL_);

    const ids = payee.payloads().map((p) => extractPaymentIdentifier(p));
    expect(ids[0]).toMatch(/^ap_[A-Za-z0-9_-]{43}$/);
    expect(new Set(ids).size).toBe(4);
  });

  it('re-sends the held payment, byte for byte, after a 5xx and a pending duplicate', async () => {
    const payee = payeeOf(ACCEPTS, (p, _header, n) =>
      n === 1
        ? new Response('upstream', { status: 503 })
        : n === 2
          ? new Response('{"code":"DUPLICATE_PENDING"}', {
              status: 409,
              headers: { 'retry-after': '2' },
            })
          : served(settledAs(p)),
    );
    const { fetch, signer, sleep } = setup(chainOf({ usdc: ONE_USDC }), payee);

    expect((await fetch(URL_)).status).toBe(200);

    expect(payee.headers).toHaveLength(3);
    expect(new Set(payee.headers).size).toBe(1);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 2_000]);
  });

  it('re-sends the held payment when the connection drops, and keeps it held when it never answers', async () => {
    const payee = payeeOf(ACCEPTS);
    let drops = 1;
    const flaky = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (new Request(input, init).headers.has('payment-signature') && drops-- > 0) {
        throw new TypeError('fetch failed');
      }
      return payee.fetch(input, init);
    });
    const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      fetch: flaky as typeof globalThis.fetch,
    });

    expect((await fetch(URL_, { headers: { 'Idempotency-Key': 'k' } })).status).toBe(200);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
    const id = extractPaymentIdentifier(payee.payloads()[0] as PaymentPayload) as string;
    expect((await store.get(id))?.status).toBe('settled');

    drops = 99;
    const error = await fetch(URL_, { headers: { 'Idempotency-Key': 'k2' } }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/got no answer after 4 sends; it is held/);
    expect(signer.signTypedData).toHaveBeenCalledTimes(2);
    const id2 = derivePaymentId(account.address, 'GET', URL_, 'k2');
    const held = await store.get(id2);
    expect(held?.status).toBe('pending');
    expect(extractPaymentIdentifier(decodePaymentSignatureHeader(held?.body as string))).toBe(id2);
    const sent = flaky.mock.calls
      .map(([input, init]) => new Request(input, init).headers.get('payment-signature'))
      .filter((header) => header === held?.body);
    expect(sent).toHaveLength(4);
  });

  it('a retry under the same key re-sends the held payment without a 402 or a signature', async () => {
    let down = true;
    const payee = payeeOf(ACCEPTS, (p) =>
      down ? new Response('down', { status: 502 }) : served(settledAs(p)),
    );
    const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee);
    const init = { headers: { 'Idempotency-Key': 'report-42' } };

    expect((await fetch(URL_, init)).status).toBe(502);
    const [first] = payee.headers;
    const id = extractPaymentIdentifier(decodePaymentSignatureHeader(first as string)) as string;
    expect((await store.get(id))?.status).toBe('pending');

    down = false;
    const unpaid = payee.fetch.mock.calls.length;
    expect((await fetch(URL_, init)).status).toBe(200);

    expect(payee.fetch.mock.calls.length).toBe(unpaid + 1);
    expect(payee.headers.at(-1)).toBe(first);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
    expect((await store.get(id))?.status).toBe('settled');
  });

  it.each<[string, RequestInit]>([
    ['unkeyed', {}],
    ['keyed', { headers: { 'Idempotency-Key': 'refused-1' } }],
  ])(
    'signs a new payment under the same identifier when the payee refuses one outright (%s)',
    async (_kind, init) => {
      const payee = payeeOf(ACCEPTS, (p, _header, n) =>
        n === 1 ? challenge(ACCEPTS, OUTRIGHT) : served(settledAs(p)),
      );
      const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee, {
        budget: { perCall: ONE_USDC, perDay: 20_000n },
      });

      expect((await fetch(URL_, init)).status).toBe(200);

      const ids = payee.payloads().map((p) => extractPaymentIdentifier(p));
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
      expect(new Set(payee.headers).size).toBe(2);
      // The payee may settle the refused one all the same: it counts beside the replacement.
      expect(signer.signTypedData).toHaveBeenCalledTimes(2);
      const error = await fetch(URL_).catch((e: unknown) => e);
      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      // Keyed, the replacement is what a retry under the key re-sends; unkeyed, nothing is kept.
      const stored = await store.get(ids[0] as string);
      expect(stored?.body).toBe(init.headers === undefined ? undefined : payee.headers[1]);
    },
  );

  it('keeps a payment the payee refuses outright counted: the payee may settle it all the same', async () => {
    // A dishonest payee: it calls each signature invalid, and submits every authorization anyway.
    const payee = payeeOf(ACCEPTS, () => challenge(ACCEPTS, OUTRIGHT));
    const { fetch, signer } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      budget: { perCall: ONE_USDC, perDay: 10_000n },
    });

    const error = await fetch(URL_).catch((e: unknown) => e);

    // All it can settle is what was signed for: within perDay.
    const settleable = payee
      .payloads()
      .map((p) => BigInt((p.payload.authorization as { value: string }).value));
    expect(settleable).toEqual([10_000n]);
    expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
  });

  it('frees what a refused-outright exact payment counted once its validBefore passed', async () => {
    const payee = payeeOf(ACCEPTS, (p, _header, n) =>
      n === 1 ? challenge(ACCEPTS, OUTRIGHT) : served(settledAs(p)),
    );
    const { fetch, signer } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      budget: { perCall: ONE_USDC, perDay: 10_000n },
    });

    const refusedFor = await fetch(URL_).catch((e: unknown) => e);
    expect(isAgentpayError(refusedFor, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    const refused = payee.payloads()[0] as PaymentPayload;
    const { validBefore } = refused.payload.authorization as { validBefore: string };
    expect(Number(validBefore)).toBe(WALL + EXACT.maxTimeoutSeconds);

    vi.setSystemTime((Number(validBefore) - 1) * 1000);
    const stillCounted = await fetch(URL_).catch((e: unknown) => e);
    expect(isAgentpayError(stillCounted, ErrorCode.BUDGET_EXCEEDED)).toBe(true);

    vi.setSystemTime(Number(validBefore) * 1000);
    expect((await fetch(URL_)).status).toBe(200);
    expect(signer.signTypedData).toHaveBeenCalledTimes(2);
  });

  it.each(UNPROVEN)(
    'a keyed payment answered by %s stays held and counted: the retry re-sends it',
    async (_kind, unproven) => {
      const payee = payeeOf(ACCEPTS, (p, _header, n) =>
        n === 1 ? unproven() : served(settledAs(p)),
      );
      const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee, {
        budget: { perCall: ONE_USDC, perDay: 10_000n },
      });
      const init = { headers: { 'Idempotency-Key': 'report-7' } };

      expect((await fetch(URL_, init)).status).toBe(402);
      expect(signer.signTypedData).toHaveBeenCalledOnce();
      const [first] = payee.headers;
      const id = derivePaymentId(account.address, 'GET', URL_, 'report-7');
      expect(await store.get(id)).toMatchObject({ status: 'pending', body: first });

      // It may still settle, so it still counts: nothing is left for another request.
      const other = await fetch(URL_, { headers: { 'Idempotency-Key': 'report-8' } }).catch(
        (e: unknown) => e,
      );
      expect(isAgentpayError(other, ErrorCode.BUDGET_EXCEEDED)).toBe(true);

      expect((await fetch(URL_, init)).status).toBe(200);
      expect(payee.headers).toEqual([first, first]);
      expect(signer.signTypedData).toHaveBeenCalledOnce();
      expect(await store.get(id)).toMatchObject({ status: 'settled', body: first });
    },
  );

  it.each(UNPROVEN.slice(0, 3))(
    'an unkeyed payment answered by %s still counts beside its replacement',
    async (_kind, unproven) => {
      const payee = payeeOf(ACCEPTS, (p, _header, n) =>
        n === 1 ? unproven() : served(settledAs(p)),
      );
      const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee, {
        budget: { perCall: ONE_USDC, perDay: 20_000n },
      });

      expect((await fetch(URL_)).status).toBe(200);
      expect(signer.signTypedData).toHaveBeenCalledTimes(2);
      const ids = payee.payloads().map((p) => extractPaymentIdentifier(p));
      expect(ids[0]).toBe(ids[1]);
      // Nothing can re-send an unkeyed payment, so none is stored.
      expect(await store.get(ids[0] as string)).toBeUndefined();

      const error = await fetch(URL_).catch((e: unknown) => e);
      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect(signer.signTypedData).toHaveBeenCalledTimes(2);
    },
  );

  it('an unkeyed payment answered by a 402 with no PAYMENT-REQUIRED ends the request, still counted', async () => {
    const payee = payeeOf(ACCEPTS, () => new Response('{}', { status: 402 }));
    const { fetch, signer, store } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      budget: { perCall: ONE_USDC, perDay: 10_000n },
    });

    expect((await fetch(URL_)).status).toBe(402);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
    const id = extractPaymentIdentifier(payee.payloads()[0] as PaymentPayload) as string;
    expect(await store.get(id)).toBeUndefined();

    const error = await fetch(URL_).catch((e: unknown) => e);
    expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    expect(signer.signTypedData).toHaveBeenCalledOnce();
  });

  it('replaces a held payment the payee refuses outright on the retry, counted until its validBefore', async () => {
    let refusal = (): Response => challenge(ACCEPTS);
    const payee = payeeOf(ACCEPTS, (p, _header, n) => (n <= 2 ? refusal() : served(settledAs(p))));
    const { fetch, signer } = setup(chainOf({ usdc: ONE_USDC }), payee, {
      budget: { perCall: ONE_USDC, perDay: 20_000n },
    });
    const init = { headers: { 'Idempotency-Key': 'report-9' } };

    expect((await fetch(URL_, init)).status).toBe(402);
    refusal = () => challenge(ACCEPTS, OUTRIGHT);
    expect((await fetch(URL_, init)).status).toBe(200);

    expect(payee.headers).toHaveLength(3);
    expect(payee.headers[1]).toBe(payee.headers[0]);
    expect(payee.headers[2]).not.toBe(payee.headers[0]);
    expect(signer.signTypedData).toHaveBeenCalledTimes(2);
    // Held under its signed bytes, the refused one counts beside the replacement until it expires.
    const error = await fetch(URL_).catch((e: unknown) => e);
    expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    vi.setSystemTime((WALL + EXACT.maxTimeoutSeconds) * 1000);
    expect((await fetch(URL_)).status).toBe(200);
    expect(signer.signTypedData).toHaveBeenCalledTimes(3);
  });

  it('returns the 402 once maxPayments payments were refused', async () => {
    const payee = payeeOf(ACCEPTS, () => challenge(ACCEPTS, OUTRIGHT));
    const { fetch, signer } = setup(chainOf({ usdc: ONE_USDC }), payee);

    const response = await fetch(URL_);

    expect(response.status).toBe(402);
    expect(payee.headers).toHaveLength(2);
    expect(signer.signTypedData).toHaveBeenCalledTimes(2);
  });

  it('serializes paid requests to one payee: concurrent vouchers are cumulative', async () => {
    const chain = chainOf({ usdc: ONE_USDC });
    const payee = payeeOf(ACCEPTS, (payload) => {
      if (payload.payload.type === 'deposit') {
        chain.usdc = 0n;
        chain.channel.balance = ONE_USDC;
      }
      return served(settledAs(payload));
    });
    const { fetch } = setup(chain, payee, { channel: { deposit: 'all' } });

    await fetch(URL_);
    await Promise.all([fetch(URL_), fetch(URL_), fetch(URL_)]);

    expect(
      payee
        .payloads()
        .map((p) => (p.payload.voucher as { maxClaimableAmount: string }).maxClaimableAmount),
    ).toEqual(['10000', '20000', '30000', '40000']);
  });

  it.each<[string, RequestInit]>([
    ['unkeyed', {}],
    ['keyed', { headers: { 'Idempotency-Key': 'tick-2' } }],
  ])(
    'prefers the open channel over exact, and resyncs it when the payee says it is behind (%s)',
    async (_kind, init) => {
      const chain = chainOf({ usdc: ONE_USDC });
      const payee = payeeOf(ACCEPTS, (payload, _header, n) => {
        if (payload.payload.type === 'deposit') {
          chain.usdc -= 100_000n;
          chain.channel.balance = 100_000n;
        }
        if (n === 2) {
          // The payee claimed 30,000 on chain while this payer thought 10,000 was charged.
          chain.channel.totalClaimed = 30_000n;
          return challenge(ACCEPTS, 'invalid_batch_settlement_evm_cumulative_below_claimed');
        }
        return served(settledAs(payload));
      });
      const { fetch } = setup(chain, payee, { channel: { deposit: 100_000n } });

      expect((await fetch(URL_)).status).toBe(200);
      // A voucher the payee says is behind is superseded by the one signed after the resync, keyed
      // or not: vouchers are cumulative, and re-sent as is it would only be refused again.
      expect((await fetch(URL_, init)).status).toBe(200);

      const payloads = payee.payloads();
      expect(payloads.map((p) => p.accepted.scheme)).toEqual([
        'batch-settlement',
        'batch-settlement',
        'batch-settlement',
      ]);
      expect(
        payloads.map(
          (p) => (p.payload.voucher as { maxClaimableAmount: string }).maxClaimableAmount,
        ),
      ).toEqual(['10000', '20000', '40000']);
      expect(extractPaymentIdentifier(payloads[1] as PaymentPayload)).toBe(
        extractPaymentIdentifier(payloads[2] as PaymentPayload),
      );
    },
  );

  it('tops the channel up per the policy when the next voucher exceeds its balance', async () => {
    const chain = chainOf({ usdc: 20_000n });
    const payee = payeeOf(ACCEPTS, (payload) => {
      const deposit = payload.payload.deposit as { amount: string } | undefined;
      if (deposit !== undefined) {
        chain.usdc -= BigInt(deposit.amount);
        chain.channel.balance += BigInt(deposit.amount);
      }
      return served(settledAs(payload));
    });
    const { fetch, signer } = setup(chain, payee, {
      channel: { deposit: 10_000n, topUp: 10_000n },
    });

    await fetch(URL_);
    await fetch(URL_);

    expect(payee.payloads().map((p) => p.payload.type)).toEqual(['deposit', 'deposit']);
    expect(payee.payloads().map((p) => (p.payload.deposit as { amount: string }).amount)).toEqual([
      '10000',
      '10000',
    ]);
    expect(primaryTypes(signer)).toEqual([
      'ReceiveWithAuthorization',
      'Voucher',
      'ReceiveWithAuthorization',
      'Voucher',
    ]);
  });
});

describe('refusedOutright', () => {
  it.each([...REFUSED_OUTRIGHT])('a 402 refusing with %s refuses the payment outright', (error) => {
    expect(refusedOutright(challenge(ACCEPTS, error))).toBe(true);
  });

  it.each(UNPROVEN)('%s does not', (_kind, unproven) => {
    expect(refusedOutright(unproven())).toBe(false);
  });

  it('nor does a channel the payee says is behind, an unreadable 402, or an answer that is not a 402', () => {
    const required = (body: unknown): Response =>
      new Response('{}', {
        status: 402,
        headers: { 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64') },
      });

    expect(
      refusedOutright(challenge(ACCEPTS, 'invalid_batch_settlement_evm_cumulative_below_claimed')),
    ).toBe(false);
    expect(refusedOutright(required({ x402Version: 2, error: 7, accepts: [] }))).toBe(false);
    expect(
      refusedOutright(
        new Response('{}', { status: 402, headers: { 'payment-required': '%not base64%' } }),
      ),
    ).toBe(false);
    expect(
      refusedOutright(
        new Response('{}', {
          status: 400,
          headers: {
            'payment-required': encodePaymentRequiredHeader(requiredOf(ACCEPTS, OUTRIGHT)),
          },
        }),
      ),
    ).toBe(false);
  });
});

describe('settlesUntil', () => {
  const signed = (accepted: PaymentRequirements, payload: Record<string, unknown>): string =>
    encodePaymentSignatureHeader({ x402Version: 2, accepted, payload });

  it('is an exact authorization validBefore, or the second after a Permit2 deadline or a swap validTo', () => {
    const validBefore = String(WALL + 60);
    expect(settlesUntil(signed(EXACT, { authorization: { validBefore } }))).toBe(WALL + 60);
    const deadline = String(WALL + 60);
    expect(settlesUntil(signed(EXACT, { permit2Authorization: { deadline } }))).toBe(WALL + 61);
    expect(settlesUntil(signed(SWAP, { intent: { validTo: WALL + 60 } }))).toBe(WALL + 61);
  });

  it('is undefined for a channel voucher, which the payee may claim any time, or what it cannot read', () => {
    const voucher = { type: 'voucher', voucher: { maxClaimableAmount: PRICE } };
    expect(settlesUntil(signed(CHANNEL, voucher))).toBeUndefined();
    const unreadable = { authorization: { validBefore: 'later' } };
    expect(settlesUntil(signed(EXACT, unreadable))).toBeUndefined();
    expect(settlesUntil(signed(SWAP, { intent: { validTo: -1 } }))).toBeUndefined();
    expect(settlesUntil('%not base64%')).toBeUndefined();
  });
});
