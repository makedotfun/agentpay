import type { Address } from '@solana/kit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LOCAL_VALIDATOR_LAMPORTS_PER_BYTE,
  MAINNET_LAMPORTS_PER_BYTE,
  rentExemptAt,
} from '../fixtures.ts';
import {
  claimClearance,
  claimForward,
  claimHousePaid,
  claimLookupTable,
  claimLookupTableTeardown,
  claimTopUp,
  claimV0,
  closeProposal,
  entryFeeExtraInstruction,
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  entryFeeWrongMemo,
  entryFeeX402Door,
  FIRST_CLAIM_RENT,
  feeOf,
  lookupTableRentAt,
  MAKEFUN_CHAIN,
  MAKEFUN_ORIGIN,
  type MakefunReaderOptions,
  type MakefunTransaction,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  PRIZE_ESCROW_PROGRAM,
  RENT,
  requestClaim,
  submitProposal,
  type TestRails,
  testRails,
  trade,
} from '../fixtures-makefun.ts';
import { type GateDecision, judgeTransaction, solBeyondFees } from '../gate.ts';
import type { GatePolicy, PinnedRails, QuoteContext } from './types.ts';

/**
 * The Make.fun matrix through the whole gate: every entry-fee, claim and bet shape
 * of the fixtures under the test rails, as the wallet would be asked to sign it. It runs twice:
 * with the reader answering mainnet's rent (5 080 lamports a byte) and a local validator's
 * (6 960). The gate reads rent from the chain, so the decisions are the same on both; only the
 * rent an allow carries for an account the wallet funds moves with the figure.
 */

const RAIL = 'make.fun';

type Allow = Extract<GateDecision, { kind: 'allow' }>;

function allowed(decision: GateDecision): Allow {
  if (decision.kind !== 'allow') {
    throw new Error(`expected an allow, got ${decision.kind} ${decision.rule}: ${decision.why}`);
  }
  return decision;
}

function verdict(decision: GateDecision): [GateDecision['kind'], string | null] {
  return [decision.kind, decision.kind === 'allow' ? null : decision.rule];
}

let world: MakefunWorld;
let rails: TestRails;
let wallet: Address;

beforeAll(async () => {
  world = await makefunWorld();
  rails = await testRails(world.keys);
  wallet = world.keys.wallet.address;
});

interface JudgeOptions {
  policy?: Partial<GatePolicy>;
  rails?: readonly PinnedRails[];
  reader?: MakefunReaderOptions;
  quote?: QuoteContext;
}

/** The fee the fixture's fee payer pays, as the fixture's own ledger burnt it. */
function feeOfFixture(fx: MakefunTransaction): bigint {
  return feeOf(fx.instructions, fx.signers.length);
}

const RENTS = [
  ['mainnet', MAINNET_LAMPORTS_PER_BYTE],
  ['a local validator', LOCAL_VALIDATOR_LAMPORTS_PER_BYTE],
] as const;

describe.each(RENTS)('the chain reading %s rent', (_cluster, lamportsPerByte) => {
  async function judge(fx: MakefunTransaction, o: JudgeOptions = {}): Promise<GateDecision> {
    return judgeTransaction({
      wire: fx.wire,
      encoding: 'base64',
      wallet,
      chain: MAKEFUN_CHAIN,
      rails: o.rails ?? [rails.pinned],
      policy: makefunPolicy(o.policy),
      reader: makefunReader(fx, { lamportsPerByte, ...o.reader }),
      quote: o.quote,
    });
  }

  describe('the entry fee', () => {
    it('the wallet-paid quote: refused as wallet_is_fee_payer with no self-fee allowance', async () => {
      const decision = await judge(entryFeeQuote(world), {
        policy: { self_fee_lamports_per_day: 0n },
      });
      expect(verdict(decision)).toEqual(['refuse', 'wallet_is_fee_payer']);
    });

    it('the wallet-paid quote: allowed under the self-fee allowance, the fee counted as self-paid', async () => {
      const fx = entryFeeQuote(world);
      const decision = allowed(await judge(fx));
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(fx.quote.amount);
      expect(decision.selfFeeLamports).toBe(feeOfFixture(fx));
      expect(decision.effects).toMatchObject({ lamports_out: feeOfFixture(fx), fee_payer: wallet });
    });

    it('the house-paid quote: allowed, nothing self-paid', async () => {
      const fx = entryFeeHousePaid(world);
      const decision = allowed(await judge(fx));
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(fx.quote.amount);
      expect(decision.selfFeeLamports).toBe(0n);
      expect(decision.effects.lamports_out).toBe(0n);
      expect(decision.effects.fee_payer).toBe(world.keys.houseFeePayer.address);
    });

    it.each(['wallet', 'house'] as const)(
      'the pot leg to a stranger (%s pays): held as destination_needs_owner',
      async (feePayer) => {
        const decision = await judge(entryFeeWrongLeg(world, { feePayer }));
        expect(verdict(decision)).toEqual(['hold', 'destination_needs_owner']);
        if (decision.kind !== 'hold') throw new Error('not held');
        expect(decision.intent).toMatchObject({
          rail: RAIL,
          counterparty: world.keys.stranger.address,
        });
      },
    );

    it.each(['wallet', 'house'] as const)(
      'the wrong memo (%s pays): memo_not_allowed',
      async (feePayer) => {
        const decision = await judge(entryFeeWrongMemo(world, { feePayer }));
        expect(verdict(decision)).toEqual(['refuse', 'memo_not_allowed']);
      },
    );

    it.each([
      ['wallet', 'approve'],
      ['wallet', 'system-transfer'],
      ['house', 'approve'],
      ['house', 'system-transfer'],
    ] as const)('an extra instruction (%s pays, %s): wallet_role', async (feePayer, extra) => {
      const decision = await judge(entryFeeExtraInstruction(world, { feePayer, extra }));
      expect(verdict(decision)).toEqual(['refuse', 'wallet_role']);
    });

    it('a creator leg inside unlisted_leg_bps: allowed, the creator account rent self-paid', async () => {
      // 1 of 5 USDC (20 %) to the creator, whom no pin names, beside the pinned pot and fund legs.
      const fx = entryFeeQuote(world, { creator: 1_000_000n });
      const decision = allowed(await judge(fx));
      expect(decision.usdcOut).toBe(5_000_000n);
      expect(decision.effects.lamports_out).toBe(
        feeOfFixture(fx) + rentExemptAt(165, lamportsPerByte),
      );
    });

    it('a creator leg above unlisted_leg_bps: held for the creator', async () => {
      // 2 of 5 USDC (40 %), above 2 500 bps.
      const decision = await judge(entryFeeQuote(world, { creator: 2_000_000n }));
      expect(verdict(decision)).toEqual(['hold', 'destination_needs_owner']);
      if (decision.kind !== 'hold') throw new Error('not held');
      expect(decision.intent).toMatchObject({
        counterparty: world.keys.creator.address,
        ceiling: 2_000_000n,
      });
    });

    it('a house-paid creator leg inside unlisted_leg_bps: allowed', async () => {
      const decision = allowed(await judge(entryFeeHousePaid(world, { creator: 1_000_000n })));
      expect(decision.effects.lamports_out).toBe(0n);
    });

    it("the entry fee's x402 door: allowed on the rails rail, bound to its challenge", async () => {
      const fx = entryFeeX402Door(world);
      const quote: QuoteContext = {
        kind: 'x402',
        origin: MAKEFUN_ORIGIN,
        requirement: fx.requirement,
      };
      const decision = allowed(await judge(fx, { quote }));
      expect(fx.version).toBe(0);
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(fx.quote.amount);
      expect(decision.selfFeeLamports).toBe(0n);
    });

    it('the x402 door with a creator split: allowed, every leg pinned by the challenge', async () => {
      const fx = entryFeeX402Door(world, { creator: 2_000_000n });
      const quote: QuoteContext = {
        kind: 'x402',
        origin: MAKEFUN_ORIGIN,
        requirement: fx.requirement,
      };
      expect(allowed(await judge(fx, { quote })).usdcOut).toBe(fx.quote.amount);
    });

    it('the x402 door against another challenge: assertion_mismatch', async () => {
      const fx = entryFeeX402Door(world);
      const requirement = { ...fx.requirement, amount: (fx.quote.amount + 1n).toString() };
      const decision = await judge(fx, {
        quote: { kind: 'x402', origin: MAKEFUN_ORIGIN, requirement },
      });
      expect(verdict(decision)).toEqual(['refuse', 'assertion_mismatch']);
    });

    it('a house key the rails file does not list: fee_payer_not_pinned', async () => {
      const k = world.keys;
      const dropped = await testRails(k, (p) => ({
        ...p,
        fee_payers: p.fee_payers.filter((a) => a !== k.houseFeePayer.address),
      }));
      const decision = await judge(entryFeeHousePaid(world), { rails: [dropped.pinned] });
      expect(verdict(decision)).toEqual(['refuse', 'fee_payer_not_pinned']);
    });
  });

  describe('the claims', () => {
    // A first claim's rents (on mainnet the receipt's 1 026 160 and the token account's 1 488 440,
    // as the fixture's simulation burns them) fit within the default 10 000 000 sol_cap_lamports,
    // which is sized to cover them.

    it('the clearance claim: allowed with nothing out, its rents within sol_cap_lamports', async () => {
      const fx = await claimClearance(world);
      const decision = allowed(await judge(fx));
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(0n);
      expect(decision.effects.token_out).toEqual([]);
      expect(decision.selfFeeLamports).toBe(feeOfFixture(fx));
      expect(decision.effects.lamports_out).toBe(feeOfFixture(fx) + FIRST_CLAIM_RENT);
    });

    it('the clearance claim at sol_cap_lamports 0, or one below its rents: sol_out naming the field', async () => {
      const decision = await judge(await claimClearance(world), {
        policy: { sol_cap_lamports: 0n },
      });
      expect(verdict(decision)).toEqual(['refuse', 'sol_out']);
      const below = FIRST_CLAIM_RENT - 1n;
      const tight = await judge(await claimClearance(world), {
        policy: { sol_cap_lamports: below },
      });
      expect(verdict(tight)).toEqual(['refuse', 'sol_out']);
      if (tight.kind === 'refuse') expect(tight.why).toContain(`sol_cap_lamports ${below}`);
    });

    it('the house-paid claim: allowed, nothing self-paid', async () => {
      const decision = allowed(await judge(await claimHousePaid(world)));
      expect(decision.usdcOut).toBe(0n);
      expect(decision.selfFeeLamports).toBe(0n);
      expect(decision.effects.lamports_out).toBe(0n);
    });

    it('the top-up claim: allowed, its lamports netting to zero and its deduction to the house', async () => {
      const fx = await claimTopUp(world);
      const decision = allowed(await judge(fx));
      expect(decision.usdcOut).toBe(0n);
      expect(decision.effects.lamports_out).toBe(0n);
      expect(decision.effects.fee_payer).toBe(world.keys.prizeWallet.address);
    });

    it('the clearance claim as v0 through the lookup table: allowed once the reader resolves it', async () => {
      const decision = allowed(await judge(await claimV0(world)));
      expect(decision.usdcOut).toBe(0n);
    });

    it('the same v0 claim on a reader that does not hold the table: lookups_unresolved', async () => {
      const decision = await judge(await claimV0(world), { reader: { lookupTables: {} } });
      expect(verdict(decision)).toEqual(['unexplained', 'lookups_unresolved']);
    });

    it('request_claim: allowed, the receipt rent self-paid', async () => {
      const decision = allowed(await judge(requestClaim(world)));
      expect(decision.usdcOut).toBe(0n);
    });

    it('a forward to a stranger: held as destination_needs_owner', async () => {
      const fx = await claimForward(world, world.keys.stranger.address, { shape: 'house' });
      const decision = await judge(fx);
      expect(verdict(decision)).toEqual(['hold', 'destination_needs_owner']);
      if (decision.kind !== 'hold') throw new Error('not held');
      expect(decision.intent.counterparty).toBe(world.keys.stranger.address);
    });

    it('a forward to a payout wallet: allowed, nothing out on net', async () => {
      const payout = world.keys.payout.address;
      const fx = await claimForward(world, payout, { shape: 'house' });
      const decision = allowed(await judge(fx, { policy: { payout_wallets: [payout] } }));
      expect(decision.usdcOut).toBe(0n);
    });

    it('a forward to a payout wallet the policy does not name: held', async () => {
      const fx = await claimForward(world, world.keys.payout.address, { shape: 'house' });
      expect(verdict(await judge(fx))).toEqual(['hold', 'destination_needs_owner']);
    });
  });

  describe('the bounty deposit and withdrawal', () => {
    /** What the wallet pays for a deposit beside its USDC: the proposal's and its vault's rents. */
    const DEPOSIT_RENTS = RENT.proposal + RENT.tokenAccount;
    const policy = makefunPolicy();
    // The fixture policy writes a per-payment limit (a limit may be null, since the wallet has no
    // default USDC limit: then -1, which no deposit is inside, and the first case below fails).
    const perTx = policy.per_tx_usdc ?? -1n;

    it('a deposit inside the caps: allowed through the simulated path, its USDC and rents out', async () => {
      const fx = submitProposal(world, { total: 10_000_000n });
      const reader = makefunReader(fx, { lamportsPerByte });
      const decision = allowed(
        await judgeTransaction({
          wire: fx.wire,
          encoding: 'base64',
          wallet,
          chain: MAKEFUN_CHAIN,
          rails: [rails.pinned],
          policy,
          reader,
        }),
      );
      expect(reader.callsTo('simulate')).toHaveLength(1);
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(10_000_000n);
      expect(decision.usdcOut).toBeLessThanOrEqual(perTx);
      expect(decision.selfFeeLamports).toBe(0n);
      expect(decision.effects).toMatchObject({
        token_out: [{ mint: world.mint, amount: 10_000_000n }],
        lamports_out: DEPOSIT_RENTS,
        fee_payer: world.keys.curator.address,
      });
    });

    it('a deposit over caps.per_tx_usdc: the gate allows it carrying its USDC, which the window answers 7', async () => {
      // The gate holds no cap: the wallet's spend window answers exit 7 `over_budget` on what an
      // allow carries, its why naming caps.per_tx_usdc and caps.per_day_usdc.
      const fx = submitProposal(world, { total: 50_000_000n });
      const decision = allowed(await judge(fx));
      expect(decision.usdcOut).toBe(50_000_000n);
      expect(decision.usdcOut).toBeGreaterThan(perTx);
    });

    it('a deposit whose rents exceed sol_cap_lamports: sol_out naming the field', async () => {
      const decision = await judge(submitProposal(world, { total: 10_000_000n }), {
        policy: { sol_cap_lamports: DEPOSIT_RENTS - 1n },
      });
      expect(verdict(decision)).toEqual(['refuse', 'sol_out']);
      if (decision.kind === 'refuse') {
        expect(decision.why).toContain(`would pay ${DEPOSIT_RENTS} lamports`);
        expect(decision.why).toContain('sol_cap_lamports');
      }
      // The default SOL cap is sized to cover a deposit's rents.
      expect(DEPOSIT_RENTS).toBeLessThanOrEqual(policy.sol_cap_lamports);
    });

    it('a withdrawal (USDC in): allowed, nothing out but its own fee', async () => {
      const fx = closeProposal(world);
      const decision = allowed(await judge(fx));
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(0n);
      expect(decision.effects.token_out).toEqual([]);
      expect(decision.effects.lamports_out).toBe(0n);
      expect(decision.effects.fee_payer).toBe(wallet);
      expect(decision.selfFeeLamports).toBe(feeOfFixture(fx));
    });

    it('a deposit or withdrawal the rails file does not list: still held', async () => {
      const unlisted = await testRails(world.keys, (p) => ({
        ...p,
        programs: {
          ...p.programs,
          prize_escrow: {
            id: PRIZE_ESCROW_PROGRAM,
            instructions: (p.programs.prize_escrow?.instructions ?? []).filter(
              (i) => i.name !== 'submit_proposal' && i.name !== 'close_proposal',
            ),
          },
        },
      }));
      for (const fx of [submitProposal(world, { total: 10_000_000n }), closeProposal(world)]) {
        const decision = await judge(fx, { rails: [unlisted.pinned] });
        expect(verdict(decision), fx.name).toEqual(['hold', 'unlisted_program_instruction']);
      }
    });
  });

  describe('the bets', () => {
    it('a buy: allowed, its value and fee counted out', async () => {
      const fx = trade(world);
      const decision = allowed(await judge(fx));
      expect(decision.rail).toBe(RAIL);
      expect(decision.usdcOut).toBe(fx.usdcOut);
      expect(decision.usdcOut).toBe(fx.value + fx.fee);
      expect(decision.selfFeeLamports).toBe(0n);
    });

    it('a sell: allowed, nothing out', async () => {
      const fx = trade(world, { side: 'sell' });
      expect(allowed(await judge(fx)).usdcOut).toBe(0n);
    });

    it.each([
      ['a first buy, opening the ticket', { openTicket: true }],
      ['a NO buy', { outcome: 'no' }],
      ['a buy with a priority fee', { priorityMicroLamports: 50_000n }],
    ] as const)('%s: allowed', async (_name, o) => {
      const fx = trade(world, o);
      expect(allowed(await judge(fx)).usdcOut).toBe(fx.usdcOut);
    });

    it('a trade whose operator the rails file does not list: fee_payer_not_pinned', async () => {
      const k = world.keys;
      const dropped = await testRails(k, (p) => ({
        ...p,
        fee_payers: p.fee_payers.filter((a) => a !== k.operator.address),
      }));
      const decision = await judge(trade(world), { rails: [dropped.pinned] });
      expect(verdict(decision)).toEqual(['refuse', 'fee_payer_not_pinned']);
    });
  });
});

describe.each(RENTS)("the claimant's lookup table on %s rent", (_cluster, lamportsPerByte) => {
  // Make.fun's CLI makes one before a claim whose proof is too deep for a legacy claim: one legacy
  // transaction, CreateLookupTable then ExtendLookupTable, the wallet its fee payer, authority and
  // payer.
  async function judge(fx: MakefunTransaction, o: JudgeOptions & { origin?: string } = {}) {
    return judgeTransaction({
      wire: fx.wire,
      encoding: 'base64',
      wallet,
      chain: MAKEFUN_CHAIN,
      rails: o.rails ?? [rails.pinned],
      policy: makefunPolicy(o.policy),
      reader: makefunReader(fx, { lamportsPerByte, ...o.reader }),
      ...(o.origin === undefined ? {} : { narrowing: { origin: o.origin } }),
    });
  }
  const rent = () => lookupTableRentAt(10, lamportsPerByte);

  it('create and extend for --origin make.fun: allowed on its rails, the fee self-paid and the rent counted as SOL out', async () => {
    const fx = await claimLookupTable(world);
    const decision = allowed(await judge(fx, { origin: MAKEFUN_ORIGIN }));
    expect(decision.rail).toBe(RAIL);
    expect(decision.usdcOut).toBe(0n);
    expect(decision.effects.token_out).toEqual([]);
    expect(decision.selfFeeLamports).toBe(feeOfFixture(fx));
    expect(decision.effects).toMatchObject({
      lamports_out: feeOfFixture(fx) + rent(),
      fee_payer: wallet,
    });
    expect(solBeyondFees(decision)).toBe(rent());
  });

  it('with no --origin: allowed on the lookup-table rail; beside a compute unit limit too', async () => {
    expect(allowed(await judge(await claimLookupTable(world))).rail).toBe('lookup-table');
    const limited = await claimLookupTable(world, { computeUnitLimit: 20_000 });
    expect(allowed(await judge(limited, { origin: MAKEFUN_ORIGIN })).rail).toBe(RAIL);
  });

  it('its rent above sol_cap_lamports: rent_not_allowed (exit 7) naming the field, its file and whose it is first', async () => {
    const decision = await judge(await claimLookupTable(world), {
      policy: { sol_cap_lamports: rent() - 1n },
    });
    expect(verdict(decision)).toEqual(['refuse', 'rent_not_allowed']);
    if (decision.kind !== 'refuse') throw new Error('not refused');
    expect(decision.solOut).toMatchObject({ lamports: rent(), cap: rent() - 1n });
    expect(decision.why).toMatch(
      /^solana\.sol_cap_lamports in the policy file sets .*the wallet owner's to change: this wallet would pay \d+ lamports of rent for its address lookup tables beyond its fee, above sol_cap_lamports \d+$/,
    );
  });

  it('with no self-fee allowance: wallet_is_fee_payer', async () => {
    const decision = await judge(await claimLookupTable(world), {
      policy: { self_fee_lamports_per_day: 0n },
    });
    expect(verdict(decision)).toEqual(['refuse', 'wallet_is_fee_payer']);
  });

  it.each([
    ['another payer', { payer: 'other' }],
    ['another authority', { authority: 'other' }],
    ['a freeze beside it', { extra: 'freeze' }],
    ['a SOL transfer beside it', { extra: 'system-transfer' }],
  ] as const)('%s: refused as before', async (_name, o) => {
    const other = world.keys.other.address;
    const fx = await claimLookupTable(world, {
      ...('payer' in o ? { payer: other } : {}),
      ...('authority' in o ? { authority: other } : {}),
      ...('extra' in o ? { extra: o.extra } : {}),
    });
    const decision = await judge(fx, { origin: MAKEFUN_ORIGIN });
    expect(decision.kind).not.toBe('allow');
  });

  it('a deactivate, and a close back to the wallet: allowed, nothing out but the fee', async () => {
    for (const action of ['deactivate', 'close'] as const) {
      const fx = await claimLookupTableTeardown(world, action);
      const decision = allowed(await judge(fx, { origin: MAKEFUN_ORIGIN }));
      expect(decision.effects.lamports_out, action).toBe(feeOfFixture(fx));
      expect(solBeyondFees(decision), action).toBe(0n);
    }
  });

  it('a close whose lamports go to another: refused', async () => {
    const fx = await claimLookupTableTeardown(world, 'close', {
      recipient: world.keys.stranger.address,
    });
    expect((await judge(fx, { origin: MAKEFUN_ORIGIN })).kind).not.toBe('allow');
  });
});
