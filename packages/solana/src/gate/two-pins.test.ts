import { beforeAll, describe, expect, it } from 'vitest';
import { classifyInstructions, decodeWire } from '../decode.ts';
import {
  entryFeeHousePaid,
  entryFeeX402Door,
  MAKEFUN_ORIGIN,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  type TestRails,
  testRails,
} from '../fixtures-makefun.ts';
import { judgeTransaction } from '../gate.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { judgeFeePayer } from './rules.ts';
import type { GatePolicy, QuoteContext } from './types.ts';

/**
 * One origin and two pins: Make.fun's site has a pinned rails file AND an x402
 * pin, both naming the house as fee payer (its entry-fee door beside its house-paid fee). Neither
 * shadows the other: a transaction is the x402 pin's payment only when it comes bound to an x402
 * quote for that origin; a server-built one with no such quote is judged by the rails file.
 */

let world: MakefunWorld;
let rails: TestRails;
let policy: GatePolicy;

beforeAll(async () => {
  world = await makefunWorld();
  rails = await testRails(world.keys);
  // The owner pins the door too: the escrow as its payee, the house as its fee payer.
  policy = makefunPolicy({
    x402: {
      origins: [
        {
          origin: MAKEFUN_ORIGIN,
          network: rails.payload.cluster,
          pay_to: world.escrow,
          fee_payer: world.keys.houseFeePayer.address,
        },
      ],
      unlisted_per_day_usdc: 0n,
    },
  });
});

async function railOf(wire: string, quote?: QuoteContext) {
  const decoded = classifyInstructions(
    decodeWire(wire, 'base64'),
    pinnedProgramsOf([rails.pinned]),
  );
  return judgeFeePayer({
    decoded,
    wallet: world.keys.wallet.address,
    chain: rails.payload.cluster,
    rails: [rails.pinned],
    policy,
    origin: MAKEFUN_ORIGIN,
    ...(quote === undefined ? {} : { quote }),
  });
}

describe('one origin, a rails file and an x402 pin with the same fee payer', () => {
  it('judges the house-paid entry fee, bound to no quote, by the rails file', async () => {
    const fee = entryFeeHousePaid(world);
    expect(await railOf(fee.wire)).toMatchObject({
      kind: 'rail',
      rail: 'make.fun',
      railKind: 'rails',
      rails: rails.pinned,
    });
  });

  it('judges the door payment bound to its x402 quote as the x402 pin', async () => {
    const door = entryFeeX402Door(world, { creator: 500_000n });
    const quote: QuoteContext = {
      kind: 'x402',
      origin: MAKEFUN_ORIGIN,
      requirement: door.requirement,
    };
    expect(await railOf(door.wire, quote)).toMatchObject({
      kind: 'rail',
      rail: MAKEFUN_ORIGIN,
      railKind: 'x402',
      rails: null,
    });
  });

  it('the whole gate allows the house-paid fee on the rails, with the x402 pin standing beside it', async () => {
    const fee = entryFeeHousePaid(world);
    const decision = await judgeTransaction({
      wire: fee.wire,
      encoding: 'base64',
      wallet: world.keys.wallet.address,
      chain: rails.payload.cluster,
      rails: [rails.pinned],
      policy,
      reader: makefunReader(fee),
      narrowing: { origin: MAKEFUN_ORIGIN },
    });
    expect(decision).toMatchObject({ kind: 'allow', rail: 'make.fun', railKind: 'rails' });
  });
});
