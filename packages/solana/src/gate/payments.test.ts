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
  type MemoView,
  resolveLookups,
} from '../decode.ts';
import {
  compileWire,
  createIdempotentInstruction,
  ENTRY_FEE_MEMO,
  type FixtureKeys,
  fakeReader,
  fixtureKeys,
  type GateCase,
  legsTo,
  memoInstruction,
  proxyCases,
  proxyEntryFee,
  proxyRails,
  tokenAccountOf,
  transferCheckedInstruction,
  type X402Variants,
  x402Variants,
} from '../fixtures.ts';
import {
  claimClearance,
  entryFeeQuote,
  entryFeeWrongMemo,
  entryFeeX402Door,
  type MakefunWorld,
  makefunWorld,
  type TestRails,
  testRails,
} from '../fixtures-makefun.ts';
import { LIGHTHOUSE_PROGRAM_ADDRESS, pinnedProgramsOf } from '../instructions.ts';
import {
  checkMemos,
  isTokenPayment,
  memosOf,
  readTokenPayment,
  TOKEN_PAYMENT_KINDS,
  tokenOutOf,
  walletFundedCreates,
} from './payments.ts';
import type { PinnedRails } from './types.ts';

async function classified(
  wire: string,
  rails: readonly PinnedRails[] = [],
  lookupTables: Readonly<Record<string, readonly Address[]>> = {},
): Promise<DecodedTransaction> {
  const decoded = await resolveLookups(decodeWire(wire, 'base64'), fakeReader({ lookupTables }));
  return classifyInstructions(decoded, pinnedProgramsOf(rails));
}

function byName(cases: readonly GateCase[], part: string): GateCase {
  const found = cases.find((c) => c.name.includes(part));
  if (!found) throw new Error(`no case named like ${part}`);
  return found;
}

const lighthouse = (tag: number): Instruction => ({
  programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
  accounts: [],
  data: Uint8Array.of(tag, 0, 0),
});

let keys: FixtureKeys;
let variants: X402Variants;
let proxy: GateCase[];
let world: MakefunWorld;
let rails: TestRails;

beforeAll(async () => {
  keys = await fixtureKeys();
  variants = await x402Variants(keys);
  proxy = await proxyCases({ keys });
  world = await makefunWorld();
  rails = await testRails(world.keys);
});

describe('isTokenPayment', () => {
  it('lists the instruction kinds a token payment is made of', () => {
    expect([...TOKEN_PAYMENT_KINDS].sort()).toEqual(
      [
        'ata-create-idempotent',
        'compute-unit-limit',
        'compute-unit-price',
        'lighthouse-assertion',
        'memo',
        'token-transfer-checked',
      ].sort(),
    );
  });

  it('takes every x402 variant: legacy, v0, v1, creates, splits, a resolved lookup', async () => {
    for (const payment of Object.values(variants)) {
      const tx = await classified(payment.wire, [], payment.lookupTables);
      expect(isTokenPayment(tx), payment.version.toString()).toBe(true);
    }
  });

  it("takes Make.fun's entry fee, memo first, and the x402 door, memo last: one recogniser", async () => {
    expect(isTokenPayment(await classified((await proxyEntryFee(keys, keys.escrow)).wire))).toBe(
      true,
    );
    expect(isTokenPayment(await classified(entryFeeQuote(world, { creator: 1n }).wire))).toBe(true);
    expect(isTokenPayment(await classified(entryFeeX402Door(world).wire))).toBe(true);
  });

  it('takes the payment in any order, Lighthouse assertions included', async () => {
    const legs = await legsTo(keys, [
      { owner: keys.payee, amount: 2n },
      { owner: keys.fund, amount: 1n },
    ]);
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [
        memoInstruction('first'),
        lighthouse(2),
        ...legs.map(transferCheckedInstruction).reverse(),
        getSetComputeUnitPriceInstruction({ microLamports: 1n }),
        getSetComputeUnitLimitInstruction({ units: 30_000 }),
      ],
    }).wire;
    expect(isTokenPayment(await classified(wire))).toBe(true);
  });

  it('refuses anything else: a SOL transfer, an Approve, an unknown program, a claim, a Lighthouse write', async () => {
    for (const part of ['1 SOL System transfer', 'Approve to a stranger', 'unknown program']) {
      expect(isTokenPayment(await classified(byName(proxy, part).wire)), part).toBe(false);
    }
    const claim = await claimClearance(world);
    expect(isTokenPayment(await classified(claim.wire, [rails.pinned]))).toBe(false);
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1n }]);
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [...legs.map(transferCheckedInstruction), lighthouse(0)],
    }).wire;
    expect(isTokenPayment(await classified(wire))).toBe(false);
  });

  it('refuses a transaction whose lookups are unresolved', async () => {
    const tx = await resolveLookups(decodeWire(variants.lookupTable.wire, 'base64'), null);
    expect(tx.unresolved).toBe(true);
    expect(isTokenPayment(tx)).toBe(false);
  });
});

describe('readTokenPayment', () => {
  it('reads the legs, the lamports the wallet pays and the fee payer', async () => {
    const payment = variants.splits;
    const tx = await classified(payment.wire);
    const read = readTokenPayment({ decoded: tx, wallet: keys.wallet, selfFeeLamports: 0n });
    expect(read?.legs.map((leg) => [leg.destination, leg.amount])).toEqual(
      payment.legs.map((leg) => [leg.destination, leg.amount]),
    );
    expect(read?.effects).toEqual({
      token_out: payment.legs.map((leg) => ({
        mint: leg.mint,
        amount: leg.amount,
        to: leg.destination,
      })),
      lamports_out: 0n,
      fee_payer: keys.sponsor,
    });
    expect(read?.memos.map((m) => m.text)).toEqual(payment.memos);
  });

  it("counts the wallet's own fee and the rent it funds", async () => {
    const fee = await proxyEntryFee(keys, keys.escrow);
    const read = readTokenPayment({
      decoded: await classified(fee.wire),
      wallet: keys.wallet,
      selfFeeLamports: 5_000n,
    });
    expect(read?.effects.lamports_out).toBe(5_000n);
    expect(read?.effects.fee_payer).toBe(keys.wallet);

    // The rent is the chain's figure, given per token account: mainnet's, then a local validator's.
    const byWallet = await classified(variants.createByWallet.wire);
    expect(walletFundedCreates(byWallet, keys.wallet)).toHaveLength(1);
    for (const rent of [1_488_440n, 2_039_280n]) {
      const created = readTokenPayment({
        decoded: byWallet,
        wallet: keys.wallet,
        selfFeeLamports: 0n,
        tokenAccountRentLamports: rent,
      });
      expect(created?.rentLamports).toBe(rent);
      expect(created?.effects.lamports_out).toBe(rent);
      expect(created?.creates).toHaveLength(1);
    }

    const bySponsor = await classified(variants.createBySponsor.wire);
    const sponsored = readTokenPayment({
      decoded: bySponsor,
      wallet: keys.wallet,
      selfFeeLamports: 0n,
    });
    expect(walletFundedCreates(bySponsor, keys.wallet)).toEqual([]);
    expect(sponsored?.rentLamports).toBe(0n);
    expect(sponsored?.creates).toHaveLength(1);
  });

  it('reads a funded account without pricing it when no rent is given: the rent is null', async () => {
    const read = readTokenPayment({
      decoded: await classified(variants.createByWallet.wire),
      wallet: keys.wallet,
      selfFeeLamports: 5_000n,
    });
    expect(read?.rentLamports).toBeNull();
    expect(read?.effects.lamports_out).toBe(5_000n);
    expect(read?.creates).toHaveLength(1);
  });

  it("leaves out a transfer another key authorises: it is not the wallet's", async () => {
    const [mine] = await legsTo(keys, [{ owner: keys.payee, amount: 7n }]);
    if (!mine) throw new Error('no leg');
    const theirs = {
      ...mine,
      source: await tokenAccountOf(keys.sponsor, keys.mint),
      authority: keys.sponsor,
      amount: 9n,
    };
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [transferCheckedInstruction(mine), transferCheckedInstruction(theirs)],
    }).wire;
    const read = readTokenPayment({
      decoded: await classified(wire),
      wallet: keys.wallet,
      selfFeeLamports: 0n,
    });
    expect(read?.effects.token_out).toEqual([
      { mint: keys.mint, amount: 7n, to: mine.destination },
    ]);
  });

  it('is null for a transaction that is not a token payment', async () => {
    const tx = await classified(byName(proxy, 'Approve to a stranger').wire);
    expect(readTokenPayment({ decoded: tx, wallet: keys.wallet, selfFeeLamports: 0n })).toBeNull();
  });

  it('reads a payment that only creates an account', async () => {
    const ata = await tokenAccountOf(keys.wallet, keys.mint);
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [
        createIdempotentInstruction({
          payer: keys.sponsor,
          ata,
          owner: keys.wallet,
          mint: keys.mint,
        }),
        {
          programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
          accounts: [],
          data: Uint8Array.of(4),
        },
      ],
    }).wire;
    const read = readTokenPayment({
      decoded: await classified(wire),
      wallet: keys.wallet,
      selfFeeLamports: 0n,
    });
    expect(read?.legs).toEqual([]);
    expect(read?.effects.token_out).toEqual([]);
  });

  it('turns a leg into a token out', async () => {
    const tx = await classified(variants.v0.wire);
    const leg = tx.instructions.find((ix) => ix.kind === 'token-transfer-checked');
    if (leg?.kind !== 'token-transfer-checked') throw new Error('no leg');
    expect(tokenOutOf(leg)).toEqual({ mint: leg.mint, amount: leg.amount, to: leg.destination });
  });
});

describe('checkMemos', () => {
  it("passes a memo starting with the rails file's prefix", async () => {
    const memos = memosOf(await classified((await proxyEntryFee(keys, keys.escrow)).wire));
    expect(memos.map((m) => m.text)).toEqual([ENTRY_FEE_MEMO]);
    expect(checkMemos(memos, proxyRails(keys))).toBeNull();
  });

  it('refuses a memo with none of its prefixes', async () => {
    const fx = entryFeeWrongMemo(world);
    const memos = memosOf(await classified(fx.wire, [rails.pinned]));
    expect(checkMemos(memos, rails.pinned)).toMatchObject({
      kind: 'refuse',
      rule: 'memo_not_allowed',
    });
  });

  it('takes any memo on a rail with no prefixes', async () => {
    const memo: MemoView = {
      kind: 'memo',
      index: 0,
      programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
      program: LIGHTHOUSE_PROGRAM_ADDRESS,
      accounts: [],
      data: new Uint8Array(),
      text: 'anything',
    };
    const bare = proxyRails(keys);
    expect(checkMemos([memo], null)).toBeNull();
    expect(
      checkMemos([memo], { ...bare, payload: { ...bare.payload, memo_prefixes: [] } }),
    ).toBeNull();
    expect(checkMemos([memo], bare)?.rule).toBe('memo_not_allowed');
  });
});
