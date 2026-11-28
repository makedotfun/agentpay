import { beforeAll, describe, expect, it } from 'vitest';
import {
  entryFeeWithMemo,
  prizeEscrowCall,
  realMakefunWorld,
  realRails,
} from '../fixtures-makefun/real-payload.ts';
import {
  claimClearance,
  claimForward,
  claimHousePaid,
  claimTopUp,
  claimV0,
  closeProposal,
  type EntryFeeX402Fixture,
  entryFeeExtraInstruction,
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  entryFeeWrongMemo,
  entryFeeX402Door,
  FIRST_CLAIM_RENT,
  feeOf,
  MAKEFUN_CHAIN,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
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
  testRails,
  trade,
} from '../fixtures-makefun.ts';
import { type GateDecision, judgeTransaction } from '../gate.ts';
import type { RailsPayload } from '../rails/schema.ts';
import type { GatePolicy, PinnedRails, QuoteContext } from './types.ts';

/**
 * The gate's Make.fun matrix (`./makefun-matrix.test.ts`) under Make.fun's REAL rails payload
 * (`../fixtures-makefun/makefun-payload.real.json`). Each row builds its transaction twice: in a
 * world on `realMakefunKeys` (the house roles Make.fun's test keys, so the fee payers and
 * co-signers are the ones the real payload lists), judged under the real payload; and in a world
 * of fresh keys, judged under `testRails`, the payload written by hand. Both decisions are
 * asserted. A row marked `// DIFFERS` is one where the two payloads decide otherwise; neither is
 * bent to the other. A row with `variant` judges a payload derived from each (a fee payer dropped,
 * instructions unlisted), not the real bytes. The chain reads mainnet's rent.
 *
 * A verdict is `[kind, what]`: for an allow, its USDC out, self-paid fee and lamports out
 * (`usdc/self/lamports`, base units); otherwise the rule.
 */

type Verdict = readonly [GateDecision['kind'], string];

interface World {
  world: MakefunWorld;
  rails: PinnedRails;
  make: (change: (p: RailsPayload, keys: MakefunKeys) => RailsPayload) => Promise<PinnedRails>;
}

let real: World;
let hand: World;

beforeAll(async () => {
  const realWorld = await realMakefunWorld();
  const handWorld = await makefunWorld();
  real = {
    world: realWorld,
    rails: (await realRails(realWorld.keys.railsSigner)).pinned,
    make: async (change) =>
      (await realRails(realWorld.keys.railsSigner, (p) => change(p, realWorld.keys))).pinned,
  };
  hand = {
    world: handWorld,
    rails: (await testRails(handWorld.keys)).pinned,
    make: async (change) =>
      (await testRails(handWorld.keys, (p) => change(p, handWorld.keys))).pinned,
  };
});

interface Row {
  name: string;
  build: (w: MakefunWorld) => MakefunTransaction | Promise<MakefunTransaction>;
  policy?: (w: MakefunWorld) => Partial<GatePolicy>;
  reader?: MakefunReaderOptions;
  quote?: (fx: MakefunTransaction) => QuoteContext;
  /** Judge a payload derived from each side's own (real or testRails) instead. */
  variant?: (p: RailsPayload, keys: MakefunKeys) => RailsPayload;
  real: Verdict | ((fx: MakefunTransaction) => Verdict);
  hand: Verdict | ((fx: MakefunTransaction) => Verdict);
  /** Which key must pay the fee of an allow: the wallet, or a house role by its key name. */
  feePayer?: keyof MakefunKeys;
}

function verdict(d: GateDecision): Verdict {
  if (d.kind !== 'allow') return [d.kind, d.rule];
  return ['allow', `${d.usdcOut}/${d.selfFeeLamports}/${d.effects.lamports_out}`];
}

function allowed(usdc: bigint, self: bigint, lamports: bigint): Verdict {
  return ['allow', `${usdc}/${self}/${lamports}`];
}

/** The fee the fixture's fee payer pays, as its own ledger burnt it. */
function fee(fx: MakefunTransaction): bigint {
  return feeOf(fx.instructions, fx.signers.length);
}

/** An allow paid by the wallet: its fee self-paid and out, plus `rent`. */
const selfPaid =
  (usdc: bigint, rent = 0n) =>
  (fx: MakefunTransaction): Verdict =>
    allowed(usdc, fee(fx), fee(fx) + rent);

/** An allow the house pays for: nothing self-paid, `lamports` out. */
const housePaid = (usdc: bigint, lamports = 0n): Verdict => allowed(usdc, 0n, lamports);

const FEE = 5_000_000n;

function x402Quote(fx: MakefunTransaction, bump = 0n): QuoteContext {
  const { requirement, quote } = fx as EntryFeeX402Fixture;
  return {
    kind: 'x402',
    origin: MAKEFUN_ORIGIN,
    requirement: bump === 0n ? requirement : { ...requirement, amount: `${quote.amount + bump}` },
  };
}

function same(
  name: string,
  build: Row['build'],
  v: Verdict | ((fx: MakefunTransaction) => Verdict),
  o: Partial<Row> = {},
): Row {
  return { name, build, real: v, hand: v, ...o };
}

const HOLD_DESTINATION: Verdict = ['hold', 'destination_needs_owner'];
const HOLD_UNLISTED: Verdict = ['hold', 'unlisted_program_instruction'];
const PAYMENT_ID = '0190f5c0-0000-7000-8000-0000000000f3';

const ENTRY_FEE_ROWS: readonly Row[] = [
  // The three message formats: the wallet-paid quote, the house-paid quote, the x402 door.
  same('quote, no self-fee allowance', entryFeeQuote, ['refuse', 'wallet_is_fee_payer'], {
    policy: () => ({ self_fee_lamports_per_day: 0n }),
  }),
  same('quote', entryFeeQuote, selfPaid(FEE), { feePayer: 'wallet' }),
  same('house-paid quote', (w) => entryFeeHousePaid(w), housePaid(FEE), {
    feePayer: 'houseFeePayer',
  }),
  same('x402 door', (w) => entryFeeX402Door(w), housePaid(FEE), {
    quote: (fx) => x402Quote(fx),
    feePayer: 'houseFeePayer',
  }),
  same(
    'x402 door, creator split',
    (w) => entryFeeX402Door(w, { creator: 2_000_000n }),
    housePaid(FEE),
    {
      quote: (fx) => x402Quote(fx),
    },
  ),
  same(
    'x402 door against another challenge',
    (w) => entryFeeX402Door(w),
    ['refuse', 'assertion_mismatch'],
    {
      quote: (fx) => x402Quote(fx, 1n),
    },
  ),
  same('pot leg to a stranger, wallet pays', (w) => entryFeeWrongLeg(w), HOLD_DESTINATION),
  same(
    'pot leg to a stranger, house pays',
    (w) => entryFeeWrongLeg(w, { feePayer: 'house' }),
    HOLD_DESTINATION,
  ),
  same('wrong memo, wallet pays', (w) => entryFeeWrongMemo(w), ['refuse', 'memo_not_allowed']),
  same('wrong memo, house pays', (w) => entryFeeWrongMemo(w, { feePayer: 'house' }), [
    'refuse',
    'memo_not_allowed',
  ]),
  // Neither payload lists `entry-fee:` (the memo of a house send no wallet signs).
  same(
    'memo entry-fee:<payment id>, wallet pays',
    (w) => entryFeeWithMemo(w, `entry-fee:${PAYMENT_ID}`),
    ['refuse', 'memo_not_allowed'],
  ),
  ...(['approve', 'system-transfer'] as const).flatMap((extra) =>
    (['wallet', 'house'] as const).map((feePayer) =>
      same(
        `extra instruction (${extra}), ${feePayer} pays`,
        (w) => entryFeeExtraInstruction(w, { feePayer, extra }),
        ['refuse', 'wallet_role'],
      ),
    ),
  ),
  same(
    'creator leg inside unlisted_leg_bps',
    (w) => entryFeeQuote(w, { creator: 1_000_000n }),
    selfPaid(FEE, RENT.tokenAccount),
  ),
  same(
    'creator leg above unlisted_leg_bps',
    (w) => entryFeeQuote(w, { creator: 2_000_000n }),
    HOLD_DESTINATION,
  ),
  same(
    'house-paid creator leg inside unlisted_leg_bps',
    (w) => entryFeeHousePaid(w, { creator: 1_000_000n }),
    housePaid(FEE),
  ),
  same(
    'house-paid quote, the house fee payer unlisted',
    (w) => entryFeeHousePaid(w),
    ['refuse', 'fee_payer_not_pinned'],
    {
      variant: (p, k) => ({
        ...p,
        fee_payers: p.fee_payers.filter((a) => a !== k.houseFeePayer.address),
      }),
    },
  ),
];

const CLAIM_ROWS: readonly Row[] = [
  same('clearance claim', (w) => claimClearance(w), selfPaid(0n, FIRST_CLAIM_RENT), {
    feePayer: 'wallet',
  }),
  same('clearance claim at sol_cap_lamports 0', (w) => claimClearance(w), ['refuse', 'sol_out'], {
    policy: () => ({ sol_cap_lamports: 0n }),
  }),
  same('clearance claim one below its rents', (w) => claimClearance(w), ['refuse', 'sol_out'], {
    policy: () => ({ sol_cap_lamports: FIRST_CLAIM_RENT - 1n }),
  }),
  same('house-paid claim', (w) => claimHousePaid(w), housePaid(0n), { feePayer: 'houseFeePayer' }),
  same('top-up claim', (w) => claimTopUp(w), housePaid(0n), { feePayer: 'prizeWallet' }),
  same('clearance claim as v0', (w) => claimV0(w), selfPaid(0n, FIRST_CLAIM_RENT)),
  same('v0 claim, table unresolved', (w) => claimV0(w), ['unexplained', 'lookups_unresolved'], {
    reader: { lookupTables: {} },
  }),
  same('request_claim', (w) => requestClaim(w), selfPaid(0n, RENT.receipt)),
  same(
    'forward to a stranger',
    (w) => claimForward(w, w.keys.stranger.address, { shape: 'house' }),
    HOLD_DESTINATION,
  ),
  same(
    'forward to a pinned payout wallet',
    (w) => claimForward(w, w.keys.payout.address, { shape: 'house' }),
    housePaid(0n),
    {
      policy: (w) => ({ payout_wallets: [w.keys.payout.address] }),
    },
  ),
  same(
    'forward to an unpinned payout wallet',
    (w) => claimForward(w, w.keys.payout.address, { shape: 'house' }),
    HOLD_DESTINATION,
  ),
  // DIFFERS (three rows): the real payload lists these prize_escrow instructions; the hand one
  // does not. The calls are synthetic (`prizeEscrowCall`), moving nothing but the wallet's fee.
  ...(['challenge_commit', 'challenge_reveal', 'attest'] as const).map(
    (name): Row => ({
      name: `prize_escrow ${name}`,
      build: (w) => prizeEscrowCall(w, name),
      real: selfPaid(0n),
      hand: HOLD_UNLISTED,
      feePayer: 'wallet',
    }),
  ),
];

const DEPOSIT_RENTS = RENT.proposal + RENT.tokenAccount;

const DEPOSIT_ROWS: readonly Row[] = [
  same(
    'deposit inside the caps',
    (w) => submitProposal(w, { total: 10_000_000n }),
    housePaid(10_000_000n, DEPOSIT_RENTS),
    {
      feePayer: 'curator',
    },
  ),
  same(
    'deposit over caps.per_tx_usdc',
    (w) => submitProposal(w, { total: 50_000_000n }),
    housePaid(50_000_000n, DEPOSIT_RENTS),
  ),
  same(
    'deposit whose rents exceed sol_cap_lamports',
    (w) => submitProposal(w, { total: 10_000_000n }),
    ['refuse', 'sol_out'],
    {
      policy: () => ({ sol_cap_lamports: DEPOSIT_RENTS - 1n }),
    },
  ),
  same(
    'withdrawal',
    (w) => closeProposal(w),
    (fx) => allowed(0n, fee(fx), 0n),
    { feePayer: 'wallet' },
  ),
  ...(['deposit', 'withdrawal'] as const).map((which) =>
    same(
      `${which}, deposit and withdrawal unlisted`,
      (w) => (which === 'deposit' ? submitProposal(w, { total: 10_000_000n }) : closeProposal(w)),
      HOLD_UNLISTED,
      {
        variant: (p) => ({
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
        }),
      },
    ),
  ),
];

function tradeVerdict(fx: MakefunTransaction): Verdict {
  const t = fx as ReturnType<typeof trade>;
  return housePaid(t.usdcOut);
}

const TRADE_ROWS: readonly Row[] = [
  same('buy', (w) => trade(w), tradeVerdict, { feePayer: 'operator' }),
  same('sell', (w) => trade(w, { side: 'sell' }), housePaid(0n)),
  same('first buy, opening the ticket', (w) => trade(w, { openTicket: true }), tradeVerdict),
  same('NO buy', (w) => trade(w, { outcome: 'no' }), tradeVerdict),
  same(
    'buy with a priority fee',
    (w) => trade(w, { priorityMicroLamports: 50_000n }),
    tradeVerdict,
  ),
  same(
    'buy, the operator unlisted as a fee payer',
    (w) => trade(w),
    ['refuse', 'fee_payer_not_pinned'],
    {
      variant: (p, k) => ({
        ...p,
        fee_payers: p.fee_payers.filter((a) => a !== k.operator.address),
      }),
    },
  ),
];

async function run(side: World, row: Row): Promise<{ fx: MakefunTransaction; d: GateDecision }> {
  const fx = await row.build(side.world);
  const rails = row.variant === undefined ? side.rails : await side.make(row.variant);
  const d = await judgeTransaction({
    wire: fx.wire,
    encoding: 'base64',
    wallet: side.world.keys.wallet.address,
    chain: MAKEFUN_CHAIN,
    rails: [rails],
    policy: makefunPolicy(row.policy?.(side.world)),
    reader: makefunReader(fx, row.reader),
    quote: row.quote?.(fx),
  });
  return { fx, d };
}

function expected(v: Row['real'], fx: MakefunTransaction): Verdict {
  return typeof v === 'function' ? v(fx) : v;
}

describe.each([
  ['the entry fee', ENTRY_FEE_ROWS],
  ['the claims', CLAIM_ROWS],
  ['the deposits and withdrawals', DEPOSIT_ROWS],
  ['the trades', TRADE_ROWS],
] as const)("%s under the real payload, beside testRails'", (_group, rows) => {
  it.each(rows.map((r) => [r.name, r] as const))('%s', async (_name, row) => {
    const r = await run(real, row);
    expect(verdict(r.d), 'real').toEqual(expected(row.real, r.fx));
    if (r.d.kind === 'allow') {
      expect(r.d.rail).toBe('make.fun');
      if (row.feePayer !== undefined) {
        expect(r.d.effects.fee_payer).toBe(real.world.keys[row.feePayer].address);
      }
    }
    const h = await run(hand, row);
    expect(verdict(h.d), 'testRails').toEqual(expected(row.hand, h.fx));
  });
});

describe('the real payload rows', () => {
  it('the house fee payer of the real world is the prize wallet, a fee payer the real payload lists', () => {
    const k = real.world.keys;
    expect(k.houseFeePayer.address).toBe(k.prizeWallet.address);
    expect(real.rails.payload.fee_payers).toContain(k.prizeWallet.address);
  });

  it('marks exactly the rows the payloads part on', async () => {
    const all = [...ENTRY_FEE_ROWS, ...CLAIM_ROWS, ...DEPOSIT_ROWS, ...TRADE_ROWS];
    const differs: string[] = [];
    for (const row of all) {
      const fx = await row.build(hand.world);
      if (expected(row.real, fx).join() !== expected(row.hand, fx).join()) differs.push(row.name);
    }
    expect(differs).toEqual([
      'prize_escrow challenge_commit',
      'prize_escrow challenge_reveal',
      'prize_escrow attest',
    ]);
  });
});
