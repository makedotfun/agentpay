import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DecodeError, decodeWire, WireTooLargeError } from '../decode/wire.ts';
import {
  type FixtureKeys,
  type FixtureVersion,
  fakeReader,
  fixtureKeys,
  memoInstruction,
  type X402Payment,
  x402Payment,
} from '../fixtures.ts';
import {
  type ExactSvmVerdict,
  extendedPathFor,
  EXACT_SVM_REASONS as R,
  verifyExactSvmPayment,
} from './verify.ts';

/**
 * A payer's wire past Solana's size limit is answered the x402 exact scheme's own size reason,
 * `invalid_exact_svm_payload_transaction_size_exceeded`, which other clients read, though the
 * decoder now refuses it before reading it. The work is counted as the wires kit's transaction
 * decoder reads and the characters its base58 decoder reads, both wrapped here; every key is fresh.
 */

const work = vi.hoisted(() => ({ wireReads: 0, base58Characters: 0 }));

vi.mock('@solana/kit', async (importOriginal) => {
  const kit = await importOriginal<typeof import('@solana/kit')>();
  return {
    ...kit,
    getTransactionDecoder: () => {
      const decoder = kit.getTransactionDecoder();
      return {
        ...decoder,
        read: (...args: Parameters<typeof decoder.read>) => {
          work.wireReads++;
          return decoder.read(...args);
        },
      };
    },
    getBase58Encoder: () => {
      const encoder = kit.getBase58Encoder();
      return {
        ...encoder,
        encode: (text: string) => {
          work.base58Characters += text.length;
          return encoder.encode(text);
        },
      };
    },
  };
});

let keys: FixtureKeys;

beforeAll(async () => {
  keys = await fixtureKeys();
});

/** A fixture `exact` payment of `version`, a trailing memo making its wire exactly `bytes` long. */
async function paymentOf(version: FixtureVersion, bytes: number): Promise<X402Payment> {
  let pad = bytes - 600;
  for (let tries = 0; tries < 8; tries++) {
    const payment = await x402Payment(keys, {
      version,
      after: [memoInstruction('p'.repeat(pad))],
    });
    const length = Buffer.from(payment.wire, 'base64').length;
    if (length === bytes) return payment;
    pad += bytes - length;
  }
  throw new Error(`no ${version} payment of exactly ${bytes} bytes`);
}

function requirementsOf(payment: X402Payment): PaymentRequirements {
  const r = payment.requirement;
  return {
    scheme: 'exact',
    network: r.network as Network,
    asset: r.asset,
    amount: r.amount,
    payTo: r.payTo,
    maxTimeoutSeconds: r.maxTimeoutSeconds ?? 60,
    extra: { ...r.extra },
  };
}

/** The verdict on `payment` as its wire came, and how many wires the decoder read for it. */
async function verdictOf(
  payment: X402Payment,
): Promise<{ verdict: ExactSvmVerdict; wireReads: number }> {
  const requirements = requirementsOf(payment);
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { transaction: payment.wire },
  };
  work.wireReads = 0;
  const verdict = await verifyExactSvmPayment(payload, requirements, fakeReader(), {
    feePayers: [keys.sponsor],
    maxSplits: 8,
    ataCreationSponsored: true,
    transactionVersions: [0, 1],
    maxComputeUnits: 400_000,
    maxPriceMicroLamports: 5_000_000,
  });
  return { verdict, wireReads: work.wireReads };
}

describe('the merchant answers a wire past the size limit with the scheme’s size reason', () => {
  it('a version 1 wire of 4097 bytes: the size reason, and no wire decoded', async () => {
    const payment = await paymentOf(1, 4097);
    expect(payment.wire).toHaveLength(5464);
    const { verdict, wireReads } = await verdictOf(payment);
    expect(verdict).toMatchObject({
      ok: false,
      reason: R.sizeExceeded,
      why: '4097 bytes is above the 4096-byte limit',
    });
    expect(R.sizeExceeded).toBe('invalid_exact_svm_payload_transaction_size_exceeded');
    expect(wireReads).toBe(0);
  });

  it('a version 1 wire whose base64 is longer than a 4096-byte wire’s: the size reason, unread', async () => {
    const payment = await paymentOf(1, 4100);
    expect(payment.wire.length).toBeGreaterThan(5464);
    const { verdict, wireReads } = await verdictOf(payment);
    expect(verdict).toMatchObject({
      ok: false,
      reason: R.sizeExceeded,
      why: '4100 bytes is above the 4096-byte limit',
    });
    expect(wireReads).toBe(0);
  });

  it('the base58 text of a wire past the limit is told apart too, before base58 decodes it', async () => {
    const payment = await paymentOf(1, 4097);
    const text = (await import('@solana/kit'))
      .getBase58Decoder()
      .decode(Buffer.from(payment.wire, 'base64'));
    work.wireReads = 0;
    work.base58Characters = 0;
    let thrown: unknown;
    try {
      decodeWire(text, 'base58');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WireTooLargeError);
    // To every signing surface it is still a decode refusal: exit 6 undecodable.
    expect(thrown).toBeInstanceOf(DecodeError);
    expect((thrown as WireTooLargeError).rule).toBe('undecodable');
    expect((thrown as WireTooLargeError).bytes).toBeNull();
    expect(work.base58Characters).toBe(0);
    expect(work.wireReads).toBe(0);
  });

  it('a wire past the limit is this verifier’s to answer, whatever it carries', async () => {
    const payment = await paymentOf(1, 4097);
    const requirements = requirementsOf(payment);
    work.wireReads = 0;
    expect(
      extendedPathFor(
        { x402Version: 2, accepted: requirements, payload: { transaction: payment.wire } },
        requirements,
      ),
    ).toBe(true);
    expect(work.wireReads).toBe(0);
  });

  it('a legacy wire of 1233 bytes is decoded and answered the size reason, as before', async () => {
    const payment = await paymentOf('legacy', 1233);
    const { verdict, wireReads } = await verdictOf(payment);
    expect(verdict).toMatchObject({
      ok: false,
      reason: R.sizeExceeded,
      why: '1233 bytes is above the 1232-byte limit',
    });
    expect(wireReads).toBeGreaterThan(0);
  });
});
