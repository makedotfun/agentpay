import { ADDR, type AgentpayError, ErrorCode, isAgentpayError } from '@agentpay/core';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
} from '@x402/core/types';
import {
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
} from '@x402/extensions/payment-identifier';
import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  numberToHex,
  type TypedDataDefinition,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentpayFetchOptions, createAgentpayFetch } from './fetch.ts';
import type { PaymentRail } from './rail.ts';
import { derivePaymentId, InsufficientFundsError } from './schemes/common.ts';
import { fromViemAccount } from './signers/viem.ts';
import { MemoryStore } from './store.ts';

const account = privateKeyToAccount(
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
);
const RECEIVER: Address = getAddress('0x00000000000000000000000000000000000000b0');
const URL_ = 'http://payee.test/v1/quote?pair=eth-usd';
const ORIGIN = 'http://payee.test';
const WALL = 1_900_000_000;
const ONE_USDC = 1_000_000n;
const PRICE = '10000'; // 0.01 USDC
const SOLANA: Network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const SVM_PAYER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
/** What the fake rail says refuses its payment outright. */
const SVM_OUTRIGHT = 'invalid_exact_svm_payload_amount_mismatch';
/** The fake rail's payments can settle for this long after signing. */
const SVM_SETTLES_FOR = 150;

const ON_BASE: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 60,
  extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
};
const ON_SOLANA: PaymentRequirements = {
  scheme: 'exact',
  network: SOLANA,
  asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  amount: PRICE,
  payTo: '2wmVCSfPxGPjrnMMn7rchp4uaeoTqN39mXFC2zhPdri9',
  maxTimeoutSeconds: 60,
  extra: { feePayer: 'EwWqGE4ZFKLofuestmU4LDdK7XM1N4ALgdZccwYugwGd' },
};

/** Base as the fetch reads it for `exact`: its chain id and the payer's USDC. */
function baseOf(usdc: bigint) {
  const calls: string[] = [];
  const client = createClient({
    transport: custom(
      {
        async request({ method, params }) {
          calls.push(method);
          if (method === 'eth_chainId') return numberToHex(8453);
          if (method === 'eth_call') {
            const { to, data } = (params as [{ to: Address; data: Hex }])[0];
            const call = decodeFunctionData({ abi: erc20Abi, data });
            if (!isAddressEqual(to, ADDR.USDC) || call.functionName !== 'balanceOf') {
              throw new Error(`unexpected ${call.functionName} on ${to}`);
            }
            return encodeFunctionResult({
              abi: erc20Abi,
              functionName: 'balanceOf',
              result: usdc,
            });
          }
          throw new Error(`unexpected RPC ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
  const real = fromViemAccount(account);
  const signer = {
    address: real.address,
    signTypedData: vi.fn((typedData: TypedDataDefinition) => account.signTypedData(typedData)),
    signAuthorization: vi.fn(real.signAuthorization),
  };
  return { client, signer, calls };
}

interface RailSignature {
  quote: PaymentRequirements;
  origin: string;
  paymentId: string;
}

/**
 * A rail paying `exact` on SOLANA out of `balance`, an offer costing `costOf` the accept (its
 * amount by default); each payment it signs is a fresh transaction.
 */
function fakeRail(
  balance: bigint,
  costOf: (req: PaymentRequirements) => bigint = (req) => BigInt(req.amount),
) {
  const signed: RailSignature[] = [];
  const offered: PaymentRequirements[][] = [];
  const rail: PaymentRail = {
    id: 'fake-svm',
    payer: SVM_PAYER,
    networks: [SOLANA],
    async offers(accepts, { origin }) {
      expect(origin).toBe(ORIGIN);
      offered.push([...accepts]);
      return accepts
        .filter((req) => req.scheme === 'exact' && req.network === SOLANA)
        .map((req) => ({ requirements: req, cost: costOf(req), funded: costOf(req) <= balance }));
    },
    scheme(quote, { origin, paymentId }) {
      return {
        scheme: 'exact',
        async createPaymentPayload(x402Version, requirements) {
          expect(requirements).toEqual(quote);
          signed.push({ quote, origin, paymentId });
          return {
            x402Version,
            payload: { transaction: `svm-tx-${signed.length}`, payer: SVM_PAYER },
          };
        },
      };
    },
    refusedOutright: new Set([SVM_OUTRIGHT]),
    settlesUntil(header, signedAtSecs) {
      return decodePaymentSignatureHeader(header).accepted.network === SOLANA
        ? signedAtSecs + SVM_SETTLES_FOR
        : undefined;
    },
  };
  return { rail, signed, offered };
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

const served = (payload: PaymentPayload): Response =>
  new Response(JSON.stringify({ price: '2231.40' }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'payment-response': encodePaymentResponseHeader({
        success: true,
        transaction: 'settled',
        network: payload.accepted.network,
      }),
    },
  });

type Paid = (payload: PaymentPayload, header: string, n: number) => Response | Promise<Response>;

/** The payee over a mocked fetch: a 402 offering `accepts()` without PAYMENT-SIGNATURE, `paid` with one. */
function payeeOf(accepts: () => PaymentRequirements[], paid: Paid = (p) => served(p)) {
  const headers: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(URL_);
    const header = request.headers.get('payment-signature');
    if (header === null) return challenge(accepts());
    headers.push(header);
    return paid(decodePaymentSignatureHeader(header), header, headers.length);
  });
  return { fetch, headers, payloads: () => headers.map(decodePaymentSignatureHeader) };
}

function setup(
  payee: ReturnType<typeof payeeOf>,
  options: Partial<AgentpayFetchOptions> = {},
): typeof globalThis.fetch {
  return createAgentpayFetch({
    budget: { perCall: ONE_USDC, perDay: 10n * ONE_USDC },
    store: new MemoryStore(),
    fetch: payee.fetch as typeof globalThis.fetch,
    sleep: async () => {},
    ...options,
  });
}

const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(WALL * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createAgentpayFetch through a rail', () => {
  it('pays through the rail when only it is funded: its scheme, bound to the quote, signs', async () => {
    const base = baseOf(0n);
    const { rail, signed, offered } = fakeRail(ONE_USDC);
    const payee = payeeOf(() => [ON_BASE, ON_SOLANA]);
    const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

    const response = await fetch(URL_);

    expect(response.status).toBe(200);
    const [payload] = payee.payloads();
    expect(payee.headers).toHaveLength(1);
    expect(payload?.accepted).toEqual(ON_SOLANA);
    expect(payload?.payload).toEqual({ transaction: 'svm-tx-1', payer: SVM_PAYER });
    const paymentId = extractPaymentIdentifier(payload as PaymentPayload);
    expect(signed).toEqual([{ quote: ON_SOLANA, origin: ORIGIN, paymentId }]);
    // The rail is asked about the accepts on its networks only; Base's stay with the Base half.
    expect(offered).toEqual([[ON_SOLANA]]);
    expect(base.signer.signTypedData).not.toHaveBeenCalled();
  });

  it('pays through Base when both are funded and Base is listed first', async () => {
    const base = baseOf(ONE_USDC);
    const { rail, signed } = fakeRail(ONE_USDC);
    const payee = payeeOf(() => [ON_BASE, ON_SOLANA]);
    const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

    expect((await fetch(URL_)).status).toBe(200);

    expect(payee.payloads().map((p) => p.accepted)).toEqual([ON_BASE]);
    expect(base.signer.signTypedData).toHaveBeenCalledOnce();
    expect(base.signer.signTypedData.mock.calls[0]?.[0].primaryType).toBe(
      'TransferWithAuthorization',
    );
    expect(signed).toEqual([]);
  });

  it("pays the first funded exact accept in the payee's order: the rail's when it is listed first", async () => {
    const base = baseOf(ONE_USDC);
    const { rail, signed } = fakeRail(ONE_USDC);
    const payee = payeeOf(() => [ON_SOLANA, ON_BASE]);
    const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

    expect((await fetch(URL_)).status).toBe(200);

    expect(payee.payloads().map((p) => p.accepted)).toEqual([ON_SOLANA]);
    expect(signed).toHaveLength(1);
    expect(base.signer.signTypedData).not.toHaveBeenCalled();
  });

  it('throws InsufficientFundsError naming the rail when neither Base nor the rail is funded', async () => {
    const base = baseOf(9_999n);
    const { rail, signed } = fakeRail(9_999n);
    const payee = payeeOf(() => [ON_BASE, ON_SOLANA]);
    const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

    const error = await failure(fetch(URL_));

    expect(error).toBeInstanceOf(InsufficientFundsError);
    expect((error as InsufficientFundsError).held).toBe(9_999n);
    expect((error as Error).message).toMatch(/rail fake-svm \(9xQe.*\) funds none of its offers/);
    expect(signed).toEqual([]);
    expect(payee.headers).toEqual([]);
  });

  describe('the budget', () => {
    it("signs nothing above perCall: a rail accept counts the rail's cost, not its amount", async () => {
      const { rail, signed } = fakeRail(ONE_USDC, (req) => BigInt(req.amount) + 2_000n);
      const payee = payeeOf(() => [ON_SOLANA]);
      const fetch = setup(payee, {
        rails: [rail],
        budget: { perCall: 11_000n, perDay: ONE_USDC },
      });

      const error = await failure(fetch(URL_));

      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect((error as AgentpayError).message).toMatch(/asks 12000; perCall is 11000/);
      expect(signed).toEqual([]);
      expect(payee.headers).toEqual([]);
    });

    it('drops an accept over perCall and pays one within it', async () => {
      const base = baseOf(ONE_USDC);
      const { rail, signed } = fakeRail(ONE_USDC, () => 20_000n);
      const payee = payeeOf(() => [ON_SOLANA, ON_BASE]);
      const fetch = setup(payee, {
        client: base.client,
        signer: base.signer,
        rails: [rail],
        budget: { perCall: 15_000n, perDay: ONE_USDC },
      });

      expect((await fetch(URL_)).status).toBe(200);

      expect(payee.payloads().map((p) => p.accepted)).toEqual([ON_BASE]);
      expect(signed).toEqual([]);
    });

    it('counts Base and rail payments in the one perDay window', async () => {
      const base = baseOf(ONE_USDC);
      const { rail, signed } = fakeRail(ONE_USDC);
      let accepts = [ON_BASE];
      const payee = payeeOf(() => accepts);
      const fetch = setup(payee, {
        client: base.client,
        signer: base.signer,
        rails: [rail],
        budget: { perCall: ONE_USDC, perDay: 20_000n },
      });

      expect((await fetch(URL_)).status).toBe(200);
      accepts = [ON_SOLANA];
      expect((await fetch(URL_)).status).toBe(200);
      const error = await failure(fetch(URL_));

      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect(base.signer.signTypedData).toHaveBeenCalledOnce();
      expect(signed).toHaveLength(1);
      expect(payee.headers).toHaveLength(2);
    });
  });

  it('replaces a rail payment its rail says is refused outright, once, counted until settlesUntil', async () => {
    const { rail, signed } = fakeRail(ONE_USDC);
    const payee = payeeOf(
      () => [ON_SOLANA],
      (p, _header, n) => (n === 1 ? challenge([ON_SOLANA], SVM_OUTRIGHT) : served(p)),
    );
    const store = new MemoryStore();
    const fetch = setup(payee, {
      rails: [rail],
      store,
      budget: { perCall: ONE_USDC, perDay: 20_000n },
    });

    expect((await fetch(URL_, { headers: { 'Idempotency-Key': 'svm-1' } })).status).toBe(200);

    const ids = payee.payloads().map((p) => extractPaymentIdentifier(p));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(payee.headers).size).toBe(2);
    expect(signed.map((s) => s.paymentId)).toEqual(ids);
    expect((await store.get(ids[0] as string))?.body).toBe(payee.headers[1]);

    // The refused one may settle all the same: it counts beside the replacement until the rail's
    // settlesUntil (signed at WALL, so WALL + 150), and not a second longer.
    vi.setSystemTime((WALL + SVM_SETTLES_FOR - 1) * 1000);
    const stillCounted = await failure(fetch(URL_));
    expect(isAgentpayError(stillCounted, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    vi.setSystemTime((WALL + SVM_SETTLES_FOR) * 1000);
    expect((await fetch(URL_)).status).toBe(200);
    expect(signed).toHaveLength(3);
  });

  it("does not take another network's outright error for a refusal of a rail payment", async () => {
    const { rail, signed } = fakeRail(ONE_USDC);
    const payee = payeeOf(
      () => [ON_SOLANA],
      (p, _header, n) =>
        n === 1 ? challenge([ON_SOLANA], 'invalid_exact_evm_signature') : served(p),
    );
    const store = new MemoryStore();
    const fetch = setup(payee, {
      rails: [rail],
      store,
      budget: { perCall: ONE_USDC, perDay: 10_000n },
    });
    const init = { headers: { 'Idempotency-Key': 'svm-2' } };

    // Not refused outright by the rail's word: the keyed payment stays held, and counted.
    expect((await fetch(URL_, init)).status).toBe(402);
    const [first] = payee.headers;
    const id = derivePaymentId(SVM_PAYER, 'GET', URL_, 'svm-2');
    expect(await store.get(id)).toMatchObject({ status: 'pending', body: first });
    vi.setSystemTime((WALL + SVM_SETTLES_FOR) * 1000);
    const other = await failure(fetch(URL_));
    expect(isAgentpayError(other, ErrorCode.BUDGET_EXCEEDED)).toBe(true);

    // The retry under the key re-sends those bytes; nothing new is signed.
    expect((await fetch(URL_, init)).status).toBe(200);
    expect(payee.headers).toEqual([first, first]);
    expect(signed).toHaveLength(1);
    expect(await store.get(id)).toMatchObject({ status: 'settled', body: first });
  });

  describe('a rail whose offers rejects (its chain unreachable)', () => {
    const DOWN = new Error('solana RPC unreachable');
    /** The fake rail, its `offers` rejecting with DOWN. */
    const downRail = () => {
      const fake = fakeRail(ONE_USDC);
      fake.rail.offers = vi.fn(async () => {
        throw DOWN;
      });
      return fake;
    };

    it('offers nothing for that 402: Base pays it', async () => {
      const base = baseOf(ONE_USDC);
      const { rail, signed } = downRail();
      const payee = payeeOf(() => [ON_SOLANA, ON_BASE]);
      const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

      expect((await fetch(URL_)).status).toBe(200);

      expect(rail.offers).toHaveBeenCalledOnce();
      expect(payee.payloads().map((p) => p.accepted)).toEqual([ON_BASE]);
      expect(base.signer.signTypedData).toHaveBeenCalledOnce();
      expect(signed).toEqual([]);
    });

    it('is named, its error the cause, when Base cannot pay either', async () => {
      const base = baseOf(9_999n);
      const { rail } = downRail();
      const payee = payeeOf(() => [ON_SOLANA, ON_BASE]);
      const fetch = setup(payee, { client: base.client, signer: base.signer, rails: [rail] });

      const error = await failure(fetch(URL_));

      expect(error).toBeInstanceOf(InsufficientFundsError);
      // retire: this row pinned the rail error's own message, which can carry an RPC's text; the
      // refusal names the error's class now, the error itself still the cause.
      expect((error as Error).message).toMatch(/rail fake-svm could not offer: Error/);
      expect((error as Error).message).not.toContain('solana RPC unreachable');
      expect((error as Error).cause).toBe(DOWN);
      expect(payee.headers).toEqual([]);
    });

    it('is named, its error the cause, when Base is over budget', async () => {
      const base = baseOf(ONE_USDC);
      const { rail } = downRail();
      const payee = payeeOf(() => [ON_SOLANA, ON_BASE]);
      const fetch = setup(payee, {
        client: base.client,
        signer: base.signer,
        rails: [rail],
        budget: { perCall: 9_999n, perDay: ONE_USDC },
      });

      const error = await failure(fetch(URL_));

      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      expect((error as Error).message).toMatch(/rail fake-svm could not offer/);
      expect((error as Error).cause).toBe(DOWN);
      expect(base.signer.signTypedData).not.toHaveBeenCalled();
    });

    it('is named, its error the cause, when it is the only way to pay', async () => {
      const { rail } = downRail();
      const payee = payeeOf(() => [ON_SOLANA]);
      const fetch = setup(payee, { rails: [rail] });

      const error = await failure(fetch(URL_));

      expect(error).toBeInstanceOf(TypeError);
      // retire: this row pinned the rail error's own message, which can carry an RPC's text; the
      // refusal names the error's class now, the error itself still the cause.
      expect((error as Error).message).toMatch(
        /no accept is offered by a rail \(fake-svm\).*; rail fake-svm could not offer: Error/,
      );
      expect((error as Error).message).not.toContain('solana RPC unreachable');
      expect((error as Error).cause).toBe(DOWN);
      expect(payee.headers).toEqual([]);
    });

    it('leaves another rail on the same network to pay', async () => {
      const { rail: down } = downRail();
      const { rail: up, signed } = fakeRail(ONE_USDC);
      const payee = payeeOf(() => [ON_SOLANA]);
      const fetch = setup(payee, { rails: [down, up] });

      expect((await fetch(URL_)).status).toBe(200);
      expect(signed).toHaveLength(1);
    });
  });

  describe('with a rail and no Base half', () => {
    it("pays through the rail, reading no chain, the payment-identifier derived from the rail's payer", async () => {
      const { rail, signed } = fakeRail(ONE_USDC);
      const payee = payeeOf(() => [ON_BASE, ON_SOLANA]);
      const store = new MemoryStore();
      const fetch = setup(payee, { rails: [rail], store });

      const response = await fetch(URL_, { headers: { 'Idempotency-Key': 'job-1' } });

      expect(response.status).toBe(200);
      expect(payee.payloads().map((p) => p.accepted)).toEqual([ON_SOLANA]);
      const id = derivePaymentId(SVM_PAYER, 'GET', URL_, 'job-1');
      expect(signed).toEqual([{ quote: ON_SOLANA, origin: ORIGIN, paymentId: id }]);
      expect((await store.get(id))?.status).toBe('settled');
    });

    it('refuses a 402 only Base could pay, signing nothing', async () => {
      const { rail, signed } = fakeRail(ONE_USDC);
      const payee = payeeOf(() => [ON_BASE]);
      const fetch = setup(payee, { rails: [rail] });

      const error = await failure(fetch(URL_));

      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/no accept is offered by a rail \(fake-svm\)/);
      expect(signed).toEqual([]);
      expect(payee.headers).toEqual([]);
    });

    it("throws InsufficientFundsError in the rail's asset when the rail is not funded", async () => {
      const { rail, signed } = fakeRail(9_999n);
      const payee = payeeOf(() => [ON_SOLANA]);
      const fetch = setup(payee, { rails: [rail] });

      const error = await failure(fetch(URL_));

      expect(error).toBeInstanceOf(InsufficientFundsError);
      expect((error as InsufficientFundsError).amount).toBe(10_000n);
      expect((error as InsufficientFundsError).asset).toBe(ON_SOLANA.asset);
      expect(signed).toEqual([]);
    });
  });

  it("serializes paid requests per (rail payer, payee): each is signed after the last one's answer", async () => {
    const { rail, signed } = fakeRail(ONE_USDC);
    const events: string[] = [];
    const payee = payeeOf(
      () => [ON_SOLANA],
      async (p) => {
        events.push(`answer ${signed.length}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return served(p);
      },
    );
    const fetch = setup(payee, { rails: [rail] });

    await Promise.all([fetch(URL_), fetch(URL_), fetch(URL_)]);

    expect(signed).toHaveLength(3);
    expect(events).toEqual(['answer 1', 'answer 2', 'answer 3']);
  });

  it('needs the Base half whole, or a rail', () => {
    const base = baseOf(ONE_USDC);
    const budget = { perCall: ONE_USDC, perDay: ONE_USDC };
    expect(() => createAgentpayFetch({ budget })).toThrow(/neither is given/);
    expect(() => createAgentpayFetch({ budget, rails: [] })).toThrow(/neither is given/);
    expect(() => createAgentpayFetch({ budget, client: base.client })).toThrow(
      /given together or not at all \(only client is given\)/,
    );
    expect(() =>
      createAgentpayFetch({ budget, signer: base.signer, rails: [fakeRail(0n).rail] }),
    ).toThrow(/given together or not at all \(only signer is given\)/);
  });
});
