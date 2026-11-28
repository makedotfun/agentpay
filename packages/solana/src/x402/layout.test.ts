import type { Address, Instruction } from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  classifyInstructions,
  type DecodedTransaction,
  decodeWire,
  resolveLookups,
} from '../decode.ts';
import {
  compileWire,
  type FixtureKeys,
  fakeReader,
  fixtureKeys,
  legsTo,
  memoInstruction,
  proxyEntryFee,
  transferCheckedInstruction,
  X402_COMPUTE_UNIT_LIMIT,
  type X402Payment,
  type X402Variants,
  x402Variants,
} from '../fixtures.ts';
import { entryFeeX402Door, makefunWorld } from '../fixtures-makefun.ts';
import type { X402ExactRequirement } from '../gate/types.ts';
import { LIGHTHOUSE_PROGRAM_ADDRESS } from '../instructions.ts';
import { readX402Layout, x402ExpectedLegs, x402LegPlan } from './layout.ts';

async function classified(
  wire: string,
  lookupTables: Readonly<Record<string, readonly Address[]>> = {},
): Promise<DecodedTransaction> {
  const decoded = await resolveLookups(decodeWire(wire, 'base64'), fakeReader({ lookupTables }));
  return classifyInstructions(decoded, []);
}

let keys: FixtureKeys;
let variants: X402Variants;

beforeAll(async () => {
  keys = await fixtureKeys();
  variants = await x402Variants(keys);
});

async function layoutOf(instructions: readonly Instruction[]) {
  const wire = compileWire({ version: 0, feePayer: keys.sponsor, instructions }).wire;
  return readX402Layout((await classified(wire)).instructions);
}

describe('readX402Layout', () => {
  it('reads each x402 variant as limit, price, creates, primary, splits, memo', async () => {
    const payments: readonly X402Payment[] = Object.values(variants);
    for (const payment of payments) {
      const tx = await classified(payment.wire, payment.lookupTables);
      const read = readX402Layout(tx.instructions);
      if (!read.ok) throw new Error(read.why);
      const { layout } = read;
      if (payment.version === 1) {
        expect(layout.limit).toBeNull();
        expect(layout.price).toBeNull();
      } else {
        expect(layout.limit?.units).toBe(X402_COMPUTE_UNIT_LIMIT);
        expect(layout.price?.microLamports).toBe(1n);
      }
      expect(layout.creates.map((c) => c.payer)).toEqual(payment.creates.map((c) => c.payer));
      expect([layout.primary, ...layout.splits].map((l) => [l.destination, l.amount])).toEqual(
        payment.legs.map((l) => [l.destination, l.amount]),
      );
      expect(layout.memo?.text).toBe(payment.memos[0]);
      expect(layout.guards).toEqual([]);
    }
  });

  it("reads Make.fun's x402 door, and its legs are the challenge's", async () => {
    const world = await makefunWorld();
    const door = entryFeeX402Door(world, { creator: 250_000n });
    const read = readX402Layout((await classified(door.wire)).instructions);
    if (!read.ok) throw new Error(read.why);
    const expected = await x402ExpectedLegs(door.requirement);
    expect(
      [read.layout.primary, ...read.layout.splits].map((l) => [l.destination, l.amount]),
    ).toEqual(expected?.map((l) => [l.destination, l.amount]));
    expect(read.layout.memo?.text).toBe(door.requirement.extra.memo);
  });

  it('keeps Lighthouse assertions wherever they stand, as guards', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 5n }]);
    const guard: Instruction = {
      programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
      accounts: [],
      data: Uint8Array.of(3),
    };
    const read = await layoutOf([
      getSetComputeUnitLimitInstruction({ units: 1 }),
      guard,
      ...legs.map(transferCheckedInstruction),
      memoInstruction('m'),
      guard,
    ]);
    if (!read.ok) throw new Error(read.why);
    expect(read.layout.guards.map((g) => g.index)).toEqual([1, 4]);
    expect(read.layout.price).toBeNull();
  });

  it("refuses the memo first: the wallet-paid quote's entry fee is a token payment, not this layout", async () => {
    const fee = await proxyEntryFee(keys, keys.escrow);
    const read = readX402Layout((await classified(fee.wire)).instructions);
    expect(read).toMatchObject({ ok: false, reason: 'instructions_order', index: 1 });
  });

  it('refuses the price before the limit, and a create after a transfer', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 5n }]);
    expect(
      await layoutOf([
        getSetComputeUnitPriceInstruction({ microLamports: 1n }),
        getSetComputeUnitLimitInstruction({ units: 1 }),
        ...legs.map(transferCheckedInstruction),
      ]),
    ).toMatchObject({ ok: false, reason: 'instructions_order', index: 1 });
    const variant = await classified(variants.createBySponsor.wire);
    const [limit, price, create, primary, memo] = variant.instructions;
    if (!limit || !price || !create || !primary || !memo) throw new Error('short variant');
    expect(readX402Layout([limit, price, primary, create, memo])).toMatchObject({
      ok: false,
      reason: 'instructions_order',
    });
  });

  it('refuses a second memo or a second limit', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 5n }]);
    expect(
      await layoutOf([
        ...legs.map(transferCheckedInstruction),
        memoInstruction('a'),
        memoInstruction('b'),
      ]),
    ).toMatchObject({ ok: false, reason: 'duplicate_instruction', index: 2 });
    expect(
      await layoutOf([
        getSetComputeUnitLimitInstruction({ units: 1 }),
        getSetComputeUnitLimitInstruction({ units: 2 }),
        ...legs.map(transferCheckedInstruction),
      ]),
    ).toMatchObject({ ok: false, reason: 'duplicate_instruction', index: 1 });
  });

  it('refuses an instruction with no place in it, and a payment with no transfer', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 5n }]);
    expect(
      await layoutOf([
        ...legs.map(transferCheckedInstruction),
        { programAddress: keys.unknownProgram, accounts: [], data: Uint8Array.of(1) },
      ]),
    ).toMatchObject({ ok: false, reason: 'unknown_instruction', index: 1 });
    expect(await layoutOf([memoInstruction('only')])).toMatchObject({
      ok: false,
      reason: 'no_transfer_instruction',
    });
  });
});

describe('x402LegPlan', () => {
  const base = (amount: string, splits?: { payTo: string; amount: string; memo?: string }[]) =>
    ({
      scheme: 'exact',
      network: keys.chain,
      asset: keys.mint,
      amount,
      payTo: keys.payee,
      extra: splits === undefined ? {} : { splits },
    }) satisfies X402ExactRequirement;

  it('gives the primary the remainder, then each split in order', () => {
    expect(
      x402LegPlan(
        base('1500000', [
          { payTo: keys.splitPayees[0], amount: '250000', memo: 'fund' },
          { payTo: keys.splitPayees[1], amount: '100000' },
        ]),
      ),
    ).toEqual([
      { role: 'primary', payTo: keys.payee, amount: 1_150_000n },
      { role: 'split', payTo: keys.splitPayees[0], amount: 250_000n, memo: 'fund' },
      { role: 'split', payTo: keys.splitPayees[1], amount: 100_000n },
    ]);
    expect(x402LegPlan(base('7'))).toEqual([{ role: 'primary', payTo: keys.payee, amount: 7n }]);
  });

  it('is null when the splits leave the primary nothing, or an amount is malformed', () => {
    expect(x402LegPlan(base('10', [{ payTo: keys.splitPayees[0], amount: '10' }]))).toBeNull();
    expect(x402LegPlan(base('10', [{ payTo: keys.splitPayees[0], amount: '0' }]))).toBeNull();
    expect(x402LegPlan(base('1.5'))).toBeNull();
    expect(x402LegPlan(base('10', [{ payTo: keys.splitPayees[0], amount: '-1' }]))).toBeNull();
  });

  it("derives each leg's token account, as the fixtures' payments pay it", async () => {
    const legs = await x402ExpectedLegs(variants.splits.requirement);
    expect(legs?.map((l) => [l.destination, l.amount, l.mint])).toEqual(
      variants.splits.legs.map((l) => [l.destination, l.amount, l.mint]),
    );
    expect(await x402ExpectedLegs(base('0'))).toBeNull();
  });
});
