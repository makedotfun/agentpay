import { x402Client } from '@x402/core/client';
import { decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { Network, PaymentRequirements, SchemeNetworkClient } from '@x402/core/types';
import { describe, expect, expectTypeOf, it } from 'vitest';
// The SDK's index is where callers take the type from; the import is type-only, so it costs nothing.
import type { PaymentRail, RailOffer, RailOfferContext, RailSchemeContext } from './index.ts';

const SOLANA: Network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAYER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

const onSolana: PaymentRequirements = {
  scheme: 'exact',
  network: SOLANA,
  asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  amount: '2500',
  payTo: '2wmVCSfPxGPjrnMMn7rchp4uaeoTqN39mXFC2zhPdri9',
  maxTimeoutSeconds: 60,
  extra: { feePayer: 'EwWqGE4ZFKLofuestmU4LDdK7XM1N4ALgdZccwYugwGd' },
};
const onBase: PaymentRequirements = {
  ...onSolana,
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
  extra: {},
};

/** The least a rail can be: pays `exact` on one network out of a fixed balance. */
function minimalRail(balance: bigint): PaymentRail {
  return {
    id: 'minimal',
    payer: PAYER,
    networks: [SOLANA],
    async offers(accepts) {
      return accepts
        .filter((req) => req.scheme === 'exact' && req.network === SOLANA)
        .map((req) => ({
          requirements: req,
          cost: BigInt(req.amount),
          funded: BigInt(req.amount) <= balance,
        }));
    },
    scheme(quote, { origin, paymentId }) {
      return {
        scheme: 'exact',
        async createPaymentPayload(x402Version, requirements) {
          if (requirements !== quote && JSON.stringify(requirements) !== JSON.stringify(quote)) {
            throw new Error('not the quote this scheme is bound to');
          }
          return { x402Version, payload: { origin, paymentId, payer: PAYER } };
        },
      };
    },
    refusedOutright: new Set(['invalid_exact_svm_payload_amount_mismatch']),
    settlesUntil(header, signedAtSecs) {
      try {
        return decodePaymentSignatureHeader(header).accepted.network === SOLANA
          ? signedAtSecs + 150
          : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

describe('PaymentRail', () => {
  it('is the shape the fetch seam and a rail package agree on', () => {
    expectTypeOf<PaymentRail['id']>().toEqualTypeOf<string>();
    expectTypeOf<PaymentRail['payer']>().toEqualTypeOf<string>();
    expectTypeOf<PaymentRail['networks']>().toEqualTypeOf<readonly Network[]>();
    expectTypeOf<PaymentRail['offers']>().toEqualTypeOf<
      (
        accepts: readonly PaymentRequirements[],
        context: RailOfferContext,
      ) => Promise<readonly RailOffer[]>
    >();
    expectTypeOf<RailOffer>().toEqualTypeOf<{
      requirements: PaymentRequirements;
      cost: bigint;
      funded: boolean;
    }>();
    expectTypeOf<RailOfferContext>().toEqualTypeOf<{ origin: string }>();
    expectTypeOf<PaymentRail['scheme']>().toEqualTypeOf<
      (requirements: PaymentRequirements, context: RailSchemeContext) => SchemeNetworkClient
    >();
    expectTypeOf<RailSchemeContext>().toMatchObjectType<{ origin: string; paymentId: string }>();
    expectTypeOf<PaymentRail['refusedOutright']>().toEqualTypeOf<ReadonlySet<string>>();
    expectTypeOf<PaymentRail['settlesUntil']>().toEqualTypeOf<
      (header: string, signedAtSecs: number) => number | undefined
    >();

    // Structural: a rail package returns this shape without importing the SDK.
    const structural = {
      id: 'structural',
      payer: PAYER,
      networks: [SOLANA] as const,
      offers: async () => [],
      scheme: () => ({
        scheme: 'exact',
        createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: {} }),
      }),
      refusedOutright: new Set<string>(),
      settlesUntil: () => undefined,
    };
    expectTypeOf(structural).toExtend<PaymentRail>();
    const { settlesUntil: _dropped, ...partial } = structural;
    expectTypeOf(partial).not.toExtend<PaymentRail>();
  });

  it('a minimal object answers every member at runtime', async () => {
    const rail = minimalRail(2_000n);
    expect(rail.id).toBe('minimal');
    expect(rail.payer).toBe(PAYER);
    expect(rail.networks).toEqual([SOLANA]);
    expect(rail.refusedOutright.has('invalid_exact_svm_payload_amount_mismatch')).toBe(true);
    expect(rail.refusedOutright.has('invalid_exact_evm_signature')).toBe(false);
    expect(typeof rail.offers).toBe('function');
    expect(typeof rail.scheme).toBe('function');
    expect(typeof rail.settlesUntil).toBe('function');

    // One offer per accept it could pay, in the payee's order; Base is not this rail's.
    const offers = await rail.offers([onBase, onSolana], { origin: 'https://payee.test' });
    expect(offers).toEqual([{ requirements: onSolana, cost: 2_500n, funded: false }]);
    expect(offers[0]?.requirements).toBe(onSolana);
    const funded = await minimalRail(2_500n).offers([onSolana], { origin: 'https://payee.test' });
    expect(funded).toEqual([{ requirements: onSolana, cost: 2_500n, funded: true }]);
  });

  it("a rail's scheme plugs into an x402Client and signs the quote it is bound to", async () => {
    const rail = minimalRail(10_000n);
    const scheme = rail.scheme(onSolana, { origin: 'https://payee.test', paymentId: 'pay-0001' });
    const client = new x402Client();
    client.setSpendControls(false);
    client.register(SOLANA, scheme);
    const payload = await client.createPaymentPayload({
      x402Version: 2,
      resource: { url: 'https://payee.test/v1/echo' },
      accepts: [onSolana],
    });
    expect(payload.accepted).toEqual(onSolana);
    expect(payload.payload).toEqual({
      origin: 'https://payee.test',
      paymentId: 'pay-0001',
      payer: PAYER,
    });

    const header = encodePaymentSignatureHeader(payload);
    expect(rail.settlesUntil(header, 1_900_000_000)).toBe(1_900_000_150);
    expect(rail.settlesUntil('not a payment', 1_900_000_000)).toBeUndefined();

    await expect(scheme.createPaymentPayload(2, { ...onSolana, amount: '9999' })).rejects.toThrow(
      'not the quote',
    );
  });
});
