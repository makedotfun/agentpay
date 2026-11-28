import type { Address } from '@solana/kit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  classifyInstructions,
  type DecodedTransaction,
  decodeWire,
  resolveLookups,
} from '../decode.ts';
import type { FakeReader } from '../fixtures.ts';
import {
  type CannedSimulation,
  cannedSimulation,
  claimClearance,
  claimForward,
  claimHousePaid,
  claimTopUp,
  claimV0,
  closeProposal,
  DISCRIMINATORS,
  FIRST_CLAIM_RENT,
  failedSimulation,
  type MakefunTransaction,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  PRIZE_ESCROW_PROGRAM,
  requestClaim,
  submitProposal,
  type TestRails,
  testRails,
  trade,
  walletDelta,
  withDelegate,
} from '../fixtures-makefun.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { type GateFailure, isFailure } from './rules.ts';
import {
  checkPinnedInstructions,
  judgeSimulation,
  needsSimulation,
  pinnedInstructionsOf,
  type SimulatedVerdict,
} from './simulated.ts';
import type { AccountOwnerInfo, GatePolicy, PinnedRails, SimulationResult } from './types.ts';

async function classified(
  fx: MakefunTransaction,
  rails: readonly PinnedRails[],
  reader: FakeReader,
): Promise<DecodedTransaction> {
  const decoded = await resolveLookups(decodeWire(fx.wire, 'base64'), reader);
  return classifyInstructions(decoded, pinnedProgramsOf(rails));
}

function simulated(value: SimulatedVerdict | GateFailure): SimulatedVerdict {
  if (isFailure(value))
    throw new Error(`expected a simulation verdict, got ${value.rule}: ${value.why}`);
  return value;
}

let world: MakefunWorld;
let rails: TestRails;
let wallet: Address;

beforeAll(async () => {
  world = await makefunWorld();
  rails = await testRails(world.keys);
  wallet = world.keys.wallet.address;
});

/** Judge a fixture's simulation as the gate would: `selfFee` is the fee when the wallet pays. */
async function judge(
  fx: MakefunTransaction,
  o: { policy?: Partial<GatePolicy>; simulation?: CannedSimulation | SimulationResult } = {},
) {
  const reader = makefunReader(fx, o.simulation === undefined ? {} : { simulation: o.simulation });
  const decoded = await classified(fx, [rails.pinned], reader);
  const selfFeeLamports = fx.feePayer === wallet ? 5_000n * BigInt(fx.signers.length) : 0n;
  const result = await judgeSimulation({
    decoded,
    wireBase64: fx.wire,
    wallet,
    policy: makefunPolicy(o.policy),
    reader,
    selfFeeLamports,
  });
  return { result, reader, decoded };
}

describe('checkPinnedInstructions', () => {
  it('lists each claim and bet instruction by its rails name', async () => {
    const claim = await claimClearance(world);
    const reader = makefunReader(claim);
    const decoded = await classified(claim, [rails.pinned], reader);
    expect(needsSimulation(decoded)).toBe(true);
    expect(checkPinnedInstructions(decoded, rails.payload.cluster, [rails.pinned])).toEqual({
      kind: 'listed',
      listed: [
        {
          index: 1,
          program: PRIZE_ESCROW_PROGRAM,
          programName: 'prize_escrow',
          name: 'claim',
          rail: 'make.fun',
        },
      ],
    });
    const buy = trade(world, { openTicket: true });
    const listed = checkPinnedInstructions(
      await classified(buy, [rails.pinned], makefunReader(buy)),
      rails.payload.cluster,
      [rails.pinned],
    );
    expect(listed.kind === 'listed' && listed.listed.map((l) => l.name)).toEqual([
      'open_ticket',
      'trade',
    ]);
    const request = requestClaim(world);
    const requested = checkPinnedInstructions(
      await classified(request, [rails.pinned], makefunReader(request)),
      rails.payload.cluster,
      [rails.pinned],
    );
    expect(requested.kind === 'listed' && requested.listed.map((l) => l.name)).toEqual([
      'request_claim',
    ]);
  });

  it('lists the sponsor deposit and withdrawal, and holds them under a rails version that does not', async () => {
    const deposit = submitProposal(world);
    const decoded = await classified(deposit, [rails.pinned], makefunReader(deposit));
    expect(pinnedInstructionsOf(decoded)).toHaveLength(1);
    const listed = checkPinnedInstructions(decoded, rails.payload.cluster, [rails.pinned]);
    expect(listed.kind === 'listed' && listed.listed.map((l) => l.name)).toEqual([
      'submit_proposal',
    ]);
    const withdrawal = closeProposal(world);
    const closing = await classified(withdrawal, [rails.pinned], makefunReader(withdrawal));
    const closed = checkPinnedInstructions(closing, rails.payload.cluster, [rails.pinned]);
    expect(closed.kind === 'listed' && closed.listed.map((l) => l.name)).toEqual([
      'close_proposal',
    ]);

    const unlisted = new Set([
      Buffer.from(DISCRIMINATORS.submit_proposal).toString('hex'),
      Buffer.from(DISCRIMINATORS.close_proposal).toString('hex'),
    ]);
    const before = await testRails(world.keys, (p) => ({
      ...p,
      programs: {
        ...p.programs,
        prize_escrow: {
          id: PRIZE_ESCROW_PROGRAM,
          instructions: (p.programs.prize_escrow?.instructions ?? []).filter(
            (i) => !unlisted.has(i.discriminator),
          ),
        },
      },
    }));
    for (const [fx, tx] of [
      [deposit, decoded],
      [withdrawal, closing],
    ] as const) {
      const held = checkPinnedInstructions(tx, before.payload.cluster, [before.pinned]);
      expect(held, fx.name).toMatchObject({
        kind: 'hold',
        rule: 'unlisted_program_instruction',
        intent: { rail: 'make.fun', counterparty: PRIZE_ESCROW_PROGRAM },
      });
    }
  });

  it('passes a transaction with no pinned instruction', async () => {
    const fx = await claimClearance(world);
    const decoded = await classified(fx, [], makefunReader(fx));
    expect(needsSimulation(decoded)).toBe(false);
    expect(checkPinnedInstructions(decoded, rails.payload.cluster, [])).toEqual({
      kind: 'listed',
      listed: [],
    });
  });
});

describe('judgeSimulation', () => {
  it('allows a house-paid claim that pays the wallet in, with zero out', async () => {
    const fx = await claimHousePaid(world);
    const verdict = simulated((await judge(fx)).result);
    expect(verdict.effects).toEqual({
      token_out: [],
      lamports_out: 0n,
      fee_payer: world.keys.houseFeePayer.address,
    });
    expect(verdict.tokenDelta.get(world.mint)).toBe(fx.claim.takes);
    expect(verdict.lamportsDelta).toBe(0n);
    expect(verdict.unitsConsumed).toBe(fx.simulation.unitsConsumed);
  });

  it('refuses the clearance claim whose rent the wallet pays at sol_cap_lamports 0, allows it at 4 000 000', async () => {
    const fx = await claimClearance(world);
    // Mainnet's rents: the receipt's 1 026 160 and the token account's 1 488 440.
    expect(fx.rent).toBe(2_514_600n);
    expect(FIRST_CLAIM_RENT).toBe(2_514_600n);
    const strict = (await judge(fx, { policy: { sol_cap_lamports: 0n } })).result;
    expect(strict).toMatchObject({ kind: 'refuse', rule: 'sol_out' });
    const verdict = simulated(
      (await judge(fx, { policy: { sol_cap_lamports: 4_000_000n } })).result,
    );
    expect(verdict.lamportsDelta).toBe(-(2_514_600n + 10_000n));
    expect(verdict.lamportsDelta).toBe(walletDelta(fx.simulation, wallet).lamports);
    expect(verdict.effects.lamports_out).toBe(2_524_600n);
    expect(verdict.effects.token_out).toEqual([]);
  });

  it("does not count the wallet's own fee against sol_cap_lamports: the rent exactly fits", async () => {
    const fx = await claimClearance(world);
    expect(
      simulated((await judge(fx, { policy: { sol_cap_lamports: 2_514_600n } })).result),
    ).toBeTruthy();
    const over = (await judge(fx, { policy: { sol_cap_lamports: 2_514_599n } })).result;
    expect(over).toMatchObject({ rule: 'sol_out' });
    if (isFailure(over)) expect(over.why).toContain('sol_cap_lamports 2514599');
  });

  it('nets the top-up claim to zero lamports', async () => {
    const fx = await claimTopUp(world);
    const verdict = simulated((await judge(fx, { policy: { sol_cap_lamports: 0n } })).result);
    expect(verdict.lamportsDelta).toBe(0n);
    expect(verdict.effects.lamports_out).toBe(0n);
    expect(verdict.effects.token_out).toEqual([]);
    expect(verdict.tokenDelta.get(world.mint)).toBe(fx.claim.takes - (fx.topUp?.deduct ?? 0n));
  });

  it('counts a buy as its USDC out, and a sell as none', async () => {
    const buy = trade(world);
    const bought = simulated((await judge(buy)).result);
    expect(bought.effects.token_out).toEqual([{ mint: world.mint, amount: buy.usdcOut }]);
    expect(buy.usdcOut).toBe(buy.value + buy.fee);
    expect(bought.tokenDelta.get(world.mint)).toBe(
      walletDelta(buy.simulation, wallet).tokens.get(world.mint),
    );
    const sell = trade(world, { side: 'sell' });
    const sold = simulated((await judge(sell)).result);
    expect(sold.effects.token_out).toEqual([]);
    expect(sold.tokenDelta.get(world.mint)).toBe(sell.value);
    expect(sell.usdcOut).toBe(0n);
  });

  it('reads a v0 claim through the lookup table, every account in key order', async () => {
    const fx = await claimV0(world);
    // A first claim's rents (2 514 600) fit this cap, as they fit the default cap of 10 000 000.
    const { result, reader, decoded } = await judge(fx, {
      policy: { sol_cap_lamports: 4_000_000n },
    });
    const verdict = simulated(result);
    expect(decoded.accounts.map((a) => a.address)).toEqual(fx.accountKeys);
    expect(verdict.lamportsDelta).toBe(walletDelta(fx.simulation, wallet).lamports);
    const [call] = reader.callsTo('simulate');
    expect(call?.args[0]).toBe(fx.wire);
    expect(call?.args[1]).toEqual(decoded.accounts.filter((a) => a.writable).map((a) => a.address));
  });

  it("refuses a simulation that sets a delegate on the wallet's token account", async () => {
    const fx = await claimHousePaid(world);
    const delegated = withDelegate(
      fx.simulation,
      world.tokenAccounts.wallet,
      world.keys.stranger.address,
      1n,
    );
    const result = (await judge(fx, { simulation: delegated })).result;
    expect(result).toMatchObject({ kind: 'refuse', rule: 'authority_change' });
    expect(isFailure(result) && result.why).toContain(world.keys.stranger.address);
  });

  it('refuses a delegate on a token account the wallet already had', async () => {
    const fx = trade(world);
    const delegated = withDelegate(
      fx.simulation,
      world.tokenAccounts.wallet,
      world.keys.operator.address,
      5n,
    );
    expect((await judge(fx, { simulation: delegated })).result).toMatchObject({
      rule: 'authority_change',
    });
  });

  it("refuses the wallet's token account closed, handed to another owner, or given a close authority", async () => {
    const fx = trade(world);
    const after = (change: (accounts: Map<Address, AccountOwnerInfo>) => void) => {
      const next = new Map(fx.simulation.after);
      change(next);
      return cannedSimulation({ ...fx.simulation, after: next });
    };
    const account = world.tokenAccounts.wallet;
    const was = fx.simulation.after.get(account);
    const token = was?.token;
    if (!was || !token) throw new Error('no wallet token account');
    const closed = after((m) => m.delete(account));
    const handed = after((m) =>
      m.set(account, { ...was, token: { ...token, owner: world.keys.stranger.address } }),
    );
    const closable = after((m) =>
      m.set(account, { ...was, token: { ...token, closeAuthority: world.keys.stranger.address } }),
    );
    for (const simulation of [closed, handed, closable]) {
      expect((await judge(fx, { simulation })).result).toMatchObject({ rule: 'authority_change' });
    }
  });

  it('refuses a token account the wallet comes to own with a delegate', async () => {
    const fx = await claimClearance(world);
    // The clearance claim creates the wallet's token account; give it a delegate as it is made.
    const delegated = withDelegate(
      fx.simulation,
      world.tokenAccounts.wallet,
      world.keys.stranger.address,
      1n,
    );
    expect(fx.chain.accounts.has(world.tokenAccounts.wallet)).toBe(false);
    expect((await judge(fx, { simulation: delegated })).result).toMatchObject({
      rule: 'authority_change',
    });
  });

  it('answers a failed simulation as exit 6 simulation_failed', async () => {
    const fx = await claimHousePaid(world);
    const failed = failedSimulation('{"InstructionError":[0,{"Custom":6001}]}');
    expect((await judge(fx, { simulation: failed })).result).toMatchObject({
      kind: 'unexplained',
      rule: 'simulation_failed',
    });
  });

  it("answers simulation_failed when the answer lacks the wallet's lamports", async () => {
    const fx = await claimHousePaid(world);
    const short: SimulationResult = {
      ok: true,
      unitsConsumed: null,
      preLamports: [],
      postLamports: [],
      preTokenBalances: [],
      postTokenBalances: [],
      postAccounts: [],
      logs: [],
    };
    expect((await judge(fx, { simulation: short })).result).toMatchObject({
      rule: 'simulation_failed',
    });
  });

  it('counts a forward out of the wallet as the claim nets it: in, then out', async () => {
    const fx = await claimForward(world, world.keys.stranger.address, { shape: 'house' });
    const verdict = simulated((await judge(fx)).result);
    expect(verdict.tokenDelta.get(world.mint)).toBe(0n);
    expect(verdict.effects.token_out).toEqual([]);
  });

  it('lets a reader error propagate', async () => {
    const fx = await claimHousePaid(world);
    const error = new Error('rpc down');
    const reader = makefunReader(fx, { fail: { simulate: error } });
    const decoded = await classified(fx, [rails.pinned], reader);
    await expect(
      judgeSimulation({
        decoded,
        wireBase64: fx.wire,
        wallet,
        policy: makefunPolicy(),
        reader,
        selfFeeLamports: 0n,
      }),
    ).rejects.toBe(error);
  });
});
