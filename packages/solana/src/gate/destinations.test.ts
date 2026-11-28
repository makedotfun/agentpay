import type { Address } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { beforeAll, describe, expect, it } from 'vitest';
import { SOLANA_DEVNET } from '../contract.ts';
import { classifyInstructions, type DecodedTransaction, decodeWire } from '../decode.ts';
import {
  ENTRY_FEE_FUND,
  ENTRY_FEE_POT,
  type FakeReader,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  fixturePolicy,
  freshAddress,
  type GateCase,
  proxyCases,
  proxyRails,
  tokenAccountOf,
  X402_FIXTURE_ORIGIN,
} from '../fixtures.ts';
import {
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  type TestRails,
  testRails,
} from '../fixtures-makefun.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { ChainReadError } from '../rpc.ts';
import { type DestinationVerdict, judgeDestinations } from './destinations.ts';
import { readTokenPayment } from './payments.ts';
import { type GateFailure, isFailure } from './rules.ts';
import type { AccountOwnerInfo, GatePolicy, PinnedRails, QuoteContext, TokenOut } from './types.ts';

function byName(cases: readonly GateCase[], part: string): GateCase {
  const found = cases.find((c) => c.name.includes(part));
  if (!found) throw new Error(`no case named like ${part}`);
  return found;
}

function verdict(value: DestinationVerdict | GateFailure): DestinationVerdict {
  if (isFailure(value)) throw new Error(`expected destinations, got ${value.rule}: ${value.why}`);
  return value;
}

function decodedOf(wire: string, rails: readonly PinnedRails[]): DecodedTransaction {
  return classifyInstructions(decodeWire(wire, 'base64'), pinnedProgramsOf(rails));
}

let keys: FixtureKeys;
let proxy: GateCase[];
let world: MakefunWorld;
let rails: TestRails;

beforeAll(async () => {
  keys = await fixtureKeys();
  proxy = await proxyCases({ keys });
  world = await makefunWorld();
  rails = await testRails(world.keys);
});

/** The destinations of a proxy case's legs, judged in its own context. */
async function judgeCase(
  c: GateCase,
  o: { policy?: Partial<GatePolicy>; reader?: FakeReader } = {},
) {
  const payment = readTokenPayment({
    decoded: decodedOf(c.wire, c.context.rails),
    wallet: keys.wallet,
    selfFeeLamports: 0n,
  });
  if (!payment) throw new Error('not a token payment');
  return judgeDestinations({
    legs: payment.effects.token_out,
    creates: payment.creates,
    chain: keys.chain,
    rails: c.context.rails,
    policy: { ...c.context.policy, ...o.policy },
    ...(c.context.quote ? { quote: c.context.quote } : {}),
    reader: o.reader ?? c.context.reader,
    rail: 'test-rail',
  });
}

/** Legs of `amount`s to each owner's token account. */
async function legs(...to: readonly (readonly [Address, bigint])[]): Promise<TokenOut[]> {
  return Promise.all(
    to.map(async ([owner, amount]) => ({
      mint: keys.mint,
      amount,
      to: await tokenAccountOf(owner, keys.mint),
    })),
  );
}

async function judgeLegs(
  out: readonly TokenOut[],
  o: {
    policy?: Partial<GatePolicy>;
    rails?: readonly PinnedRails[];
    quote?: QuoteContext;
    rail?: string;
    accounts?: Record<string, AccountOwnerInfo>;
  } = {},
) {
  const chain = await fixtureChain(keys);
  const reader = fakeReader({ ...chain, accounts: { ...chain.accounts, ...o.accounts } });
  const result = await judgeDestinations({
    legs: out,
    chain: keys.chain,
    rails: o.rails ?? [proxyRails(keys)],
    policy: fixturePolicy(keys, o.policy),
    ...(o.quote ? { quote: o.quote } : {}),
    reader,
    rail: o.rail ?? 'test-rail',
  });
  return { result, reader };
}

describe('judgeDestinations: pinned owners derived locally', () => {
  it("pins the x402 quote's payTo with no chain read", async () => {
    const c = byName(proxy, 'x402 exact');
    const reader = c.context.reader;
    const before = reader.callsTo('accountOwners').length;
    const result = verdict(await judgeCase(c));
    expect(result.legs.map((l) => l.pinnedBy)).toEqual(['quote']);
    expect(result.legs[0]?.owner).toBe(keys.payee);
    expect(result.unlisted).toBe(0n);
    expect(reader.callsTo('accountOwners').length).toBe(before);
  });

  it("pins a rails file's house accounts with no chain read", async () => {
    const c = byName(proxy, 'as quoted');
    const reader = fakeReader(await fixtureChain(keys));
    const result = verdict(await judgeCase(c, { reader }));
    expect(result.legs.map((l) => [l.owner, l.pinnedBy])).toEqual([
      [keys.escrow, 'house'],
      [keys.fund, 'house'],
    ]);
    expect(reader.callsTo('accountOwners')).toEqual([]);
  });

  it('pins a payout wallet, a send_to entry, a relay fee_to and a split payTo', async () => {
    const [payout, sendTo, feeTo] = [freshAddress(), freshAddress(), freshAddress()];
    const quote: QuoteContext = {
      kind: 'x402',
      origin: 'https://pay.agentpay.test',
      requirement: {
        network: keys.chain,
        asset: keys.mint,
        amount: '10',
        payTo: keys.payee,
        extra: { splits: [{ payTo: keys.splitPayees[0], amount: '1' }] },
      },
    };
    const { result, reader } = await judgeLegs(
      await legs([payout, 1n], [sendTo, 1n], [feeTo, 1n], [keys.splitPayees[0], 1n]),
      {
        policy: {
          payout_wallets: [payout],
          send_to: [sendTo],
          relays: [{ origin: 'https://relay.test', fee_payer: keys.sponsor, fee_to: feeTo }],
        },
        quote,
      },
    );
    expect(verdict(result).legs.map((l) => l.pinnedBy)).toEqual([
      'payout',
      'send_to',
      'relay',
      'quote',
    ]);
    expect(reader.calls).toEqual([]);
  });

  it('does not pin a send intent recipient by the intent alone', async () => {
    const to = freshAddress();
    const quote: QuoteContext = { kind: 'send', to, mint: keys.mint, amount: 5n };
    const { result } = await judgeLegs(await legs([to, 5n]), { quote });
    expect(isFailure(result) && result.rule).toBe('destination_needs_owner');
  });

  it('pins the pay_to of the x402 origin pin the rail is, on that rail only', async () => {
    const onRail = await judgeLegs(await legs([keys.payee, 1n]), { rail: X402_FIXTURE_ORIGIN });
    expect(verdict(onRail.result).legs.map((l) => [l.owner, l.pinnedBy])).toEqual([
      [keys.payee, 'x402_pin'],
    ]);
    expect(onRail.reader.calls).toEqual([]);
    const elsewhere = await judgeLegs(await legs([keys.payee, 1n]));
    expect(isFailure(elsewhere.result) && elsewhere.result.rule).toBe('destination_needs_owner');
  });

  it('pins nothing by a builtin program a rails file lists as its own', async () => {
    const pinned = proxyRails(keys);
    const squatting: PinnedRails = {
      ...pinned,
      payload: {
        ...pinned.payload,
        programs: {
          system: {
            id: SYSTEM_PROGRAM_ADDRESS,
            instructions: [{ name: 'transfer', discriminator: '0200000000000000' }],
          },
        },
      },
    };
    // Every wallet is a System account: by such a "program" any payee would be pinned.
    const { result, reader } = await judgeLegs(await legs([keys.stranger, 1n]), {
      rails: [squatting],
      accounts: { [keys.stranger]: { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports: 1_000_000n } },
    });
    expect(isFailure(result) && result.rule).toBe('destination_needs_owner');
    expect(reader.callsTo('accountOwners')).toHaveLength(1);
  });

  it('ignores the house accounts of a rails file pinned for another cluster', async () => {
    const pinned = proxyRails(keys);
    const other: PinnedRails = {
      ...pinned,
      payload: { ...pinned.payload, cluster: SOLANA_DEVNET },
    };
    const { result } = await judgeLegs(await legs([keys.escrow, 1n]), { rails: [other] });
    expect(isFailure(result) && result.rule).toBe('destination_needs_owner');
  });
});

describe('judgeDestinations: the rest read through the chain', () => {
  it('pins a token account that is not associated, by its owner read from the chain', async () => {
    const odd = freshAddress();
    const chain = await fixtureChain(keys);
    const reader = fakeReader({
      ...chain,
      accounts: {
        ...chain.accounts,
        [odd]: {
          programOwner: TOKEN_PROGRAM_ADDRESS,
          lamports: 1n,
          token: {
            owner: keys.fund,
            mint: keys.mint,
            delegate: null,
            delegatedAmount: 0n,
            closeAuthority: null,
            amount: 0n,
          },
        },
      },
    });
    const result = await judgeDestinations({
      legs: [{ mint: keys.mint, amount: 3n, to: odd }],
      chain: keys.chain,
      rails: [proxyRails(keys)],
      policy: fixturePolicy(keys),
      reader,
      rail: 'r',
    });
    expect(verdict(result).legs[0]).toMatchObject({ owner: keys.fund, pinnedBy: 'house' });
    expect(reader.callsTo('accountOwners').map((c) => c.args[0])).toEqual([[odd]]);
  });

  it("pins Make.fun's vault: the token account of an escrow its pinned program owns", async () => {
    const fx = entryFeeHousePaid(world);
    const decoded = decodedOf(fx.wire, [rails.pinned]);
    const payment = readTokenPayment({
      decoded,
      wallet: world.keys.wallet.address,
      selfFeeLamports: 0n,
    });
    const reader = makefunReader(fx);
    const result = verdict(
      await judgeDestinations({
        legs: payment?.effects.token_out ?? [],
        chain: rails.payload.cluster,
        rails: [rails.pinned],
        policy: makefunPolicy(),
        reader,
        rail: 'make.fun',
      }),
    );
    expect(result.legs.map((l) => [l.to, l.owner, l.pinnedBy])).toEqual([
      [world.vault, world.escrow, 'program'],
      [world.tokenAccounts.fund, world.keys.fund.address, 'house'],
    ]);
    expect(reader.callsTo('accountOwners').map((c) => c.args[0])).toEqual([
      [world.vault],
      [world.escrow],
    ]);
  });

  it('refuses to pin a token account of another mint than the leg moves', async () => {
    const odd = freshAddress();
    const chain = await fixtureChain(keys);
    const reader = fakeReader({
      ...chain,
      accounts: {
        ...chain.accounts,
        [odd]: {
          programOwner: TOKEN_PROGRAM_ADDRESS,
          lamports: 1n,
          token: {
            owner: keys.fund,
            mint: freshAddress(),
            delegate: null,
            delegatedAmount: 0n,
            closeAuthority: null,
            amount: 0n,
          },
        },
      },
    });
    const result = await judgeDestinations({
      legs: [{ mint: keys.mint, amount: 3n, to: odd }],
      chain: keys.chain,
      rails: [proxyRails(keys)],
      policy: fixturePolicy(keys),
      reader,
      rail: 'r',
    });
    expect(result).toMatchObject({
      kind: 'hold',
      rule: 'destination_needs_owner',
      intent: { counterparty: odd },
    });
  });

  it("lets a reader's throw propagate", async () => {
    const error = new ChainReadError('timeout', 'getMultipleAccounts', 'too slow');
    const reader = fakeReader({ fail: { accountOwners: error } });
    await expect(
      judgeDestinations({
        legs: await legs([freshAddress(), 1n]),
        chain: keys.chain,
        rails: [],
        policy: fixturePolicy(keys),
        reader,
        rail: 'r',
      }),
    ).rejects.toBe(error);
  });
});

describe('judgeDestinations: unlisted legs', () => {
  it('holds the entry fee whose pot leg goes to a stranger: 90 % unlisted', async () => {
    const result = await judgeCase(byName(proxy, 'pot leg sent elsewhere'));
    expect(result).toMatchObject({
      kind: 'hold',
      rule: 'destination_needs_owner',
      intent: {
        rail: 'test-rail',
        counterparty: keys.stranger,
        mint: keys.mint,
        ceiling: ENTRY_FEE_POT,
      },
    });
    expect(isFailure(result) && result.why).toContain('unlisted_leg_bps');
    expect(ENTRY_FEE_FUND).toBeGreaterThan(0n);
  });

  it('allows unlisted legs beside a pinned leg up to unlisted_leg_bps, and holds above', async () => {
    const stranger = keys.stranger;
    const at = await judgeLegs(await legs([keys.fund, 3n], [stranger, 1n]));
    expect(verdict(at.result).unlisted).toBe(1n);
    expect(verdict(at.result).legs.map((l) => l.pinnedBy)).toEqual(['house', null]);
    const above = await judgeLegs(await legs([keys.fund, 2n], [stranger, 1n]));
    expect(above.result).toMatchObject({ kind: 'hold', rule: 'destination_needs_owner' });
    const lifted = await judgeLegs(await legs([keys.fund, 2n], [stranger, 1n]), {
      policy: { unlisted_leg_bps: 3334 },
    });
    expect(verdict(lifted.result).unlisted).toBe(1n);
  });

  it('holds a payment whose every leg is unlisted, whatever unlisted_leg_bps', async () => {
    const { result } = await judgeLegs(await legs([keys.stranger, 1n]), {
      policy: { unlisted_leg_bps: 10_000 },
    });
    expect(result).toMatchObject({
      kind: 'hold',
      rule: 'destination_needs_owner',
      intent: { counterparty: keys.stranger, ceiling: 1n },
    });
  });

  it('names the token account when no owner can be read: it does not exist', async () => {
    const nowhere = freshAddress();
    const { result } = await judgeLegs([{ mint: keys.mint, amount: 1n, to: nowhere }]);
    expect(result).toMatchObject({ intent: { counterparty: nowhere } });
  });

  it("takes a creator's owner from this transaction's CreateIdempotent: inside the share, and above", async () => {
    const wallet = world.keys.wallet.address;
    const judge = async (creator: bigint) => {
      const fx = entryFeeQuote(world, { creator });
      const payment = readTokenPayment({
        decoded: decodedOf(fx.wire, [rails.pinned]),
        wallet,
        selfFeeLamports: 5_000n,
      });
      if (!payment) throw new Error('not a token payment');
      return judgeDestinations({
        legs: payment.effects.token_out,
        creates: payment.creates,
        chain: rails.payload.cluster,
        rails: [rails.pinned],
        policy: makefunPolicy(),
        reader: makefunReader(fx),
        rail: 'make.fun',
      });
    };
    const inside = verdict(await judge(1_000_000n));
    expect(inside.legs.map((l) => l.pinnedBy)).toEqual(['program', 'house', null]);
    expect(inside.legs[2]?.owner).toBe(world.keys.creator.address);
    expect(inside.unlisted).toBe(1_000_000n);
    expect(await judge(2_000_000n)).toMatchObject({
      kind: 'hold',
      rule: 'destination_needs_owner',
      intent: { counterparty: world.keys.creator.address, ceiling: 2_000_000n },
    });
  });

  it("holds Make.fun's entry fee with its pot leg to a stranger", async () => {
    const fx = entryFeeWrongLeg(world);
    const payment = readTokenPayment({
      decoded: decodedOf(fx.wire, [rails.pinned]),
      wallet: world.keys.wallet.address,
      selfFeeLamports: 5_000n,
    });
    const result = await judgeDestinations({
      legs: payment?.effects.token_out ?? [],
      chain: rails.payload.cluster,
      rails: [rails.pinned],
      policy: makefunPolicy(),
      reader: makefunReader(fx),
      rail: 'make.fun',
    });
    expect(result).toMatchObject({
      kind: 'hold',
      rule: 'destination_needs_owner',
      intent: { counterparty: world.keys.stranger.address },
    });
  });

  it('a pinned program owner beats nothing: a system account owner stays unlisted', async () => {
    const owner = freshAddress();
    const ata = await tokenAccountOf(owner, keys.mint);
    const pinned = await testRails(world.keys);
    const reader = fakeReader({
      accounts: {
        [ata]: {
          programOwner: TOKEN_PROGRAM_ADDRESS,
          lamports: 1n,
          token: {
            owner,
            mint: keys.mint,
            delegate: null,
            delegatedAmount: 0n,
            closeAuthority: null,
            amount: 0n,
          },
        },
        [owner]: { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports: 1n },
      },
    });
    const result = await judgeDestinations({
      legs: [{ mint: keys.mint, amount: 1n, to: ata }],
      chain: pinned.payload.cluster,
      rails: [pinned.pinned],
      policy: makefunPolicy(),
      reader,
      rail: 'make.fun',
    });
    expect(result).toMatchObject({ kind: 'hold', intent: { counterparty: owner } });
    expect(reader.callsTo('accountOwners').map((c) => c.args[0])).toEqual([[ata], [owner]]);
  });
});
