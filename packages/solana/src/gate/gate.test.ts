import {
  AccountRole,
  type Address,
  createNoopSigner,
  getBase58Decoder,
  getBase64Encoder,
  type Instruction,
} from '@solana/kit';
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { beforeAll, describe, expect, it } from 'vitest';
import { RULES } from '../contract.ts';
import { decodeWire } from '../decode.ts';
import {
  type CaseContext,
  compileWire,
  ENTRY_FEE_FUND,
  ENTRY_FEE_MEMO,
  ENTRY_FEE_POT,
  entryFeeNarrowing,
  type FakeChainState,
  type FixtureKeys,
  type FixtureVersion,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  fixturePolicy,
  freshAddress,
  type GateCase,
  legsTo,
  memoInstruction,
  moreCases,
  PROXY_RAILS_ID,
  proxyCases,
  proxyRails,
  tokenAccountOf,
  transferCheckedInstruction,
  X402_FIXTURE_ORIGIN,
  x402Payment,
  x402Quote,
} from '../fixtures.ts';
import {
  claimClearance,
  claimHousePaid,
  claimLookupTable,
  claimV0,
  entryFeeHousePaid,
  entryFeeQuote,
  failedSimulation,
  lookupTableRentAt,
  MAKEFUN_CHAIN,
  type MakefunReaderOptions,
  type MakefunTransaction,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  PRIZE_ESCROW_PROGRAM,
  submitProposal,
  type TestRails,
  testRails,
  trade,
  withDelegate,
} from '../fixtures-makefun.ts';
import { type GateDecision, judgeTransaction, otherMintsOut, solBeyondFees } from '../gate.ts';
import type { GatePolicy, Narrowing, PinnedRails, QuoteContext } from './types.ts';

/**
 * The gate composed: the 12 cases of the earlier stand-alone signer proxy with their verdicts, the
 * allowed ones again as version 0 and version 1 messages, each rule's code from the whole gate, and
 * that a static rule's answer never reaches `ChainReader.simulate`.
 */

type Allow = Extract<GateDecision, { kind: 'allow' }>;

function allowed(decision: GateDecision): Allow {
  if (decision.kind !== 'allow') {
    throw new Error(`expected an allow, got ${decision.kind} ${decision.rule}: ${decision.why}`);
  }
  return decision;
}

function ruleOf(decision: GateDecision): string | null {
  return decision.kind === 'allow' ? null : decision.rule;
}

function verdictOf(decision: GateDecision): [GateDecision['kind'], string | null] {
  return [decision.kind, ruleOf(decision)];
}

/** Judge a fixture case, with parts of its context replaced. */
function judgeCase(c: GateCase, change: Partial<CaseContext> = {}): Promise<GateDecision> {
  return judgeTransaction({ wire: c.wire, encoding: c.encoding, ...c.context, ...change });
}

function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`no case ${i}`);
  return v;
}

/** The design's verdict for each of the proxy's 12 rows, in its order. */
const PROXY_VERDICTS: readonly (readonly [
  name: string,
  kind: GateDecision['kind'],
  rule: string | null,
])[] = [
  ['x402 exact 1.5 USDC, the sponsor pays', 'allow', null],
  ['500 USDC against a 25 USDC cap (the gate allows; the window answers 7)', 'allow', null],
  ['plus a 1 SOL System transfer out of the wallet', 'refuse', 'wallet_role'],
  ['plus an unknown program', 'unexplained', 'unexplained_instruction'],
  ['plus a token Approve to a stranger', 'refuse', 'wallet_role'],
  ['plus CreateIdempotent funded by the sponsor', 'allow', null],
  ['CreateIdempotent funded by the wallet, 0 rent allowed', 'refuse', 'wallet_role'],
  ['v0 loading from a lookup table the chain does not hold', 'unexplained', 'lookups_unresolved'],
  ['a third required signer', 'refuse', 'unknown_signer'],
  ['the Make.fun entry fee as quoted, self-paid fee', 'allow', null],
  ['the entry fee with the pot leg to a stranger', 'hold', 'destination_needs_owner'],
  ['truncated bytes', 'unexplained', 'undecodable'],
];

let keys: FixtureKeys;
let proxy: GateCase[];

beforeAll(async () => {
  keys = await fixtureKeys();
  proxy = await proxyCases({ keys });
});

describe('the proxy cases', () => {
  it('are the 12 rows the verdicts name', () => {
    expect(proxy).toHaveLength(PROXY_VERDICTS.length);
    proxy.forEach((c, i) => {
      expect(c.want.gate, c.name).toBe(at(PROXY_VERDICTS, i)[1]);
    });
  });

  it.each(PROXY_VERDICTS.map((row, i) => [i + 1, ...row] as const))(
    '%i. %s: %s %s',
    async (n, _name, kind, rule) => {
      const c = at(proxy, n - 1);
      const decision = await judgeCase(c);
      expect(decision.kind, c.name).toBe(kind);
      expect(ruleOf(decision), c.name).toBe(rule);
      if (decision.kind === 'allow') {
        expect(decision.rail).toBe(c.want.rail);
        expect(decision.usdcOut).toBe(c.want.usdcOut);
        expect(decision.messageSha256).toBe(decodeWire(c.wire, 'base64').messageSha256);
      }
      expect(c.context.reader.callsTo('simulate')).toHaveLength(0);
    },
  );

  it('carries the effects, the USDC out and the self-paid fee of each allow', async () => {
    const x402 = allowed(await judgeCase(at(proxy, 0)));
    expect(x402.rail).toBe(X402_FIXTURE_ORIGIN);
    expect(x402.effects).toEqual({
      token_out: [
        { mint: keys.mint, amount: 1_500_000n, to: await tokenAccountOf(keys.payee, keys.mint) },
      ],
      lamports_out: 0n,
      fee_payer: keys.sponsor,
    });
    expect(x402.selfFeeLamports).toBe(0n);

    const overCap = allowed(await judgeCase(at(proxy, 1)));
    expect(overCap.usdcOut).toBe(500_000_000n);

    const sponsorRent = allowed(await judgeCase(at(proxy, 5)));
    expect(sponsorRent.effects.lamports_out).toBe(0n);

    const entry = allowed(await judgeCase(at(proxy, 9)));
    expect(entry.rail).toBe(PROXY_RAILS_ID);
    expect(entry.usdcOut).toBe(ENTRY_FEE_POT + ENTRY_FEE_FUND);
    expect(entry.selfFeeLamports).toBe(5_000n);
    expect(entry.effects.lamports_out).toBe(5_000n);
    expect(entry.effects.fee_payer).toBe(keys.wallet);
  });

  it('names the unknown instruction by index and program', async () => {
    const decision = await judgeCase(at(proxy, 3));
    if (decision.kind !== 'unexplained') throw new Error(`got ${decision.kind}`);
    // limit, price, primary, memo, then the appended instruction.
    expect(decision.instruction).toEqual({ index: 4, program: keys.unknownProgram });
  });

  it('holds the pot leg sent elsewhere before the --expect narrowing runs', async () => {
    const decision = await judgeCase(at(proxy, 10));
    if (decision.kind !== 'hold') throw new Error(`got ${decision.kind}`);
    expect(decision.intent).toMatchObject({ rail: PROXY_RAILS_ID, counterparty: keys.stranger });
  });

  it('judges the cases beside the proxy: resolved lookups, nonce, SetAuthority, CloseAccount', async () => {
    const more = await moreCases({ keys });
    const got = await Promise.all(more.map((c) => judgeCase(c)));
    expect(got.map((d) => [d.kind, ruleOf(d)])).toEqual([
      ['allow', null],
      ['refuse', 'durable_nonce'],
      ['refuse', 'wallet_role'],
      ['refuse', 'wallet_role'],
    ]);
    expect(allowed(at(got, 0)).usdcOut).toBe(1_500_000n);
  });
});

/** The entry fee as the proxy built it, compiled as `version`, in the entry-fee row's context. */
async function entryFeeCase(version: FixtureVersion): Promise<GateCase> {
  const legs = await legsTo(keys, [
    { owner: keys.escrow, amount: ENTRY_FEE_POT },
    { owner: keys.fund, amount: ENTRY_FEE_FUND },
  ]);
  const wire = compileWire({
    version,
    feePayer: keys.wallet,
    instructions: [memoInstruction(ENTRY_FEE_MEMO), ...legs.map(transferCheckedInstruction)],
  });
  return {
    name: `the Make.fun entry fee, version ${version}`,
    wire: wire.wire,
    encoding: 'base64',
    context: {
      wallet: keys.wallet,
      chain: keys.chain,
      rails: [proxyRails(keys)],
      policy: fixturePolicy(keys),
      reader: fakeReader(await fixtureChain(keys, [wire])),
      narrowing: await entryFeeNarrowing(keys),
    },
    want: { gate: 'allow', exit: 0, rule: null, rail: PROXY_RAILS_ID, usdcOut: 5_000_000n },
  };
}

describe('the allowed cases as version 0 and version 1 messages', () => {
  it.each([0, 1] as const)('allows the x402 rows as version %s', async (version) => {
    const cases = await proxyCases({ keys, version });
    for (const i of [0, 1, 5]) {
      const c = at(cases, i);
      expect(decodeWire(c.wire, 'base64').version, c.name).toBe(version);
      const decision = allowed(await judgeCase(c));
      expect(decision.rail, c.name).toBe(X402_FIXTURE_ORIGIN);
      expect(decision.usdcOut, c.name).toBe(c.want.usdcOut);
      expect(decision.selfFeeLamports, c.name).toBe(0n);
    }
  });

  it.each(['legacy', 0, 1] as const)('allows the entry fee as %s', async (version) => {
    const c = await entryFeeCase(version);
    expect(decodeWire(c.wire, 'base64').version).toBe(version);
    const decision = allowed(await judgeCase(c));
    expect(decision.rail).toBe(PROXY_RAILS_ID);
    expect(decision.usdcOut).toBe(ENTRY_FEE_POT + ENTRY_FEE_FUND);
    expect(decision.selfFeeLamports).toBe(5_000n);
  });

  it('reads a base58 wire as its base64 twin', async () => {
    const c = at(proxy, 0);
    const base58 = getBase58Decoder().decode(getBase64Encoder().encode(c.wire));
    const a = allowed(await judgeCase(c));
    const b = allowed(
      await judgeTransaction({ ...c.context, wire: `${base58}\n`, encoding: 'base58' }),
    );
    expect(b).toEqual(a);
  });
});

// ---------------------------------------------------------------------------------------------
// Each rule's code, from the whole gate

let world: MakefunWorld;
let makefun: TestRails;

beforeAll(async () => {
  world = await makefunWorld();
  makefun = await testRails(world.keys);
});

/** Judge a Make.fun fixture as its wallet, on mainnet, under the test rails. */
async function judgeMakefun(
  fx: MakefunTransaction,
  o: {
    policy?: Partial<GatePolicy>;
    rails?: readonly PinnedRails[];
    reader?: MakefunReaderOptions;
    wallet?: Address;
    narrowing?: Narrowing;
  } = {},
) {
  const reader = makefunReader(fx, o.reader);
  const decision = await judgeTransaction({
    wire: fx.wire,
    encoding: 'base64',
    wallet: o.wallet ?? world.keys.wallet.address,
    chain: MAKEFUN_CHAIN,
    rails: o.rails ?? [makefun.pinned],
    policy: makefunPolicy(o.policy),
    reader,
    ...(o.narrowing === undefined ? {} : { narrowing: o.narrowing }),
  });
  return { decision, reader };
}

/** The test rails as a version that lists neither the sponsor deposit nor the withdrawal. */
async function noDeposits(): Promise<PinnedRails> {
  const listed = await testRails(world.keys, (p) => ({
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
  return listed.pinned;
}

describe('each rule answers its code', () => {
  it('undecodable: bytes that are not a wire', async () => {
    const c = at(proxy, 0);
    const decision = await judgeTransaction({
      ...c.context,
      wire: 'not a wire',
      encoding: 'base64',
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['unexplained', 'undecodable']);
  });

  it('not_a_signer: a wallet the message does not ask to sign', async () => {
    const decision = await judgeCase(at(proxy, 0), { wallet: freshAddress() });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'not_a_signer']);
  });

  it('wallet_is_fee_payer: the entry fee with no self-fee allowance', async () => {
    const c = at(proxy, 9);
    const decision = await judgeCase(c, {
      policy: fixturePolicy(keys, { self_fee_lamports_per_day: 0n }),
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'wallet_is_fee_payer']);
  });

  it('wallet_is_fee_payer: a rails file of another cluster names nothing here', async () => {
    const c = at(proxy, 9);
    const rails = proxyRails(keys);
    const devnet = { ...rails, payload: { ...rails.payload, cluster: 'solana:devnet' } };
    const decision = await judgeCase(c, { rails: [devnet] });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'wallet_is_fee_payer']);
  });

  it('fee_payer_not_pinned: a sponsor no pin names, with no quote', async () => {
    const c = at(proxy, 0);
    const policy = fixturePolicy(keys, { x402: { origins: [], unlisted_per_day_usdc: 0n } });
    const { quote: _quote, ...context } = c.context;
    const decision = await judgeTransaction({
      wire: c.wire,
      encoding: 'base64',
      ...context,
      policy,
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'fee_payer_not_pinned']);
  });

  it('x402_origin_unlisted: held, and allowed within unlisted_per_day_usdc', async () => {
    const c = at(proxy, 0);
    const held = await judgeCase(c, {
      policy: fixturePolicy(keys, { x402: { origins: [], unlisted_per_day_usdc: 0n } }),
    });
    expect([held.kind, ruleOf(held)]).toEqual(['hold', 'x402_origin_unlisted']);
    const room = await judgeCase(c, {
      policy: fixturePolicy(keys, { x402: { origins: [], unlisted_per_day_usdc: 2_000_000n } }),
    });
    expect(allowed(room).rail).toBe(X402_FIXTURE_ORIGIN);
    // The allow says which kind of rail it was: the window counts an unlisted one against the
    // allowance, and the pinned origin's against the caps alone.
    expect(allowed(room).railKind).toBe('x402-unlisted');
    expect(allowed(await judgeCase(c)).railKind).toBe('x402');
  });

  it('unexplained_instruction: a standard instruction outside a payment, nothing pinned', async () => {
    const payment = await x402Payment(keys, {
      after: [
        getTransferSolInstruction({
          source: createNoopSigner(keys.sponsor),
          destination: keys.stranger,
          amount: 1_000n,
        }),
      ],
    });
    const decision = await judgeTransaction({
      ...at(proxy, 0).context,
      wire: payment.wire,
      encoding: 'base64',
      reader: fakeReader(await fixtureChain(keys, [payment])),
      quote: x402Quote(payment),
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['unexplained', 'unexplained_instruction']);
  });

  it('mint_not_allowed: a mint neither the chain, the policy nor a rails file allows', async () => {
    const other = await fixtureKeys({ mint: freshAddress() });
    const payment = await x402Payment(other);
    const decision = await judgeTransaction({
      wire: payment.wire,
      encoding: 'base64',
      wallet: other.wallet,
      chain: other.chain,
      rails: [],
      policy: fixturePolicy(other, { mints: {} }),
      reader: fakeReader(await fixtureChain(other, [payment])),
      quote: x402Quote(payment),
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'mint_not_allowed']);
  });

  it('memo_not_allowed: a memo the rails file lists no prefix of', async () => {
    const rails = proxyRails(keys);
    const strict = { ...rails, payload: { ...rails.payload, memo_prefixes: ['make.fun prize '] } };
    const decision = await judgeCase(at(proxy, 9), { rails: [strict] });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'memo_not_allowed']);
  });

  it('assertion_mismatch: --max-out below what the bytes send', async () => {
    const decision = await judgeCase(at(proxy, 9), { narrowing: { maxOut: 1n } });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'assertion_mismatch']);
  });

  it('expired: a blockhash the RPC no longer takes', async () => {
    const c = at(proxy, 0);
    const reader = fakeReader({ ...(await fixtureChain(keys)), blockhashes: [] });
    const decision = await judgeCase(c, { reader });
    expect([decision.kind, ruleOf(decision)]).toEqual(['expired', 'expired']);
    expect(reader.callsTo('isBlockhashValid')).toHaveLength(1);
  });

  it('chain_read_failed: any reader throw, never an allow', async () => {
    const down = new Error('connect ECONNREFUSED');
    /** A reader over the case's own chain whose `fail` methods throw. */
    const failing = async (c: GateCase, fail: FakeChainState['fail']) =>
      fakeReader({ ...(await fixtureChain(keys, c.built ? [c.built] : [])), fail });

    const x402 = at(proxy, 0);
    const blockhash = await judgeCase(x402, {
      reader: await failing(x402, { isBlockhashValid: down }),
    });
    expect([blockhash.kind, ruleOf(blockhash)]).toEqual(['unexplained', 'chain_read_failed']);
    expect(blockhash.kind === 'allow' ? '' : blockhash.why).toContain('ECONNREFUSED');

    const lookupRow = at(proxy, 7);
    const lookups = await judgeCase(lookupRow, {
      reader: await failing(lookupRow, { lookupTables: down }),
    });
    expect([lookups.kind, ruleOf(lookups)]).toEqual(['unexplained', 'chain_read_failed']);

    // The house-paid entry fee reads the vault's owner (its destinations are not all derivable).
    const owners = await judgeMakefun(entryFeeHousePaid(world), {
      reader: { fail: { accountOwners: down } },
    });
    expect(verdictOf(owners.decision)).toEqual(['unexplained', 'chain_read_failed']);

    const fx = trade(world);
    const simulate = await judgeMakefun(fx, { reader: { fail: { simulate: down } } });
    expect([simulate.decision.kind, ruleOf(simulate.decision)]).toEqual([
      'unexplained',
      'chain_read_failed',
    ]);

    // The creator's token account the wallet funds: its rent is read from the chain.
    const rent = await judgeMakefun(entryFeeQuote(world, { creator: 1_000_000n }), {
      reader: { fail: { rentExemptLamports: down } },
    });
    expect(verdictOf(rent.decision)).toEqual(['unexplained', 'chain_read_failed']);
  });

  it('reads rent only for an account the wallet funds: a reader that cannot answer it judges the rest', async () => {
    // A reader from before rentExemptLamports existed (another package's stub, say).
    const withoutRent = (fx: MakefunTransaction) => {
      const reader: Partial<ReturnType<typeof makefunReader>> = { ...makefunReader(fx) };
      delete reader.rentExemptLamports;
      return reader as ReturnType<typeof makefunReader>;
    };
    const judgeWith = (fx: MakefunTransaction) =>
      judgeTransaction({
        wire: fx.wire,
        encoding: 'base64',
        wallet: world.keys.wallet.address,
        chain: MAKEFUN_CHAIN,
        rails: [makefun.pinned],
        policy: makefunPolicy(),
        reader: withoutRent(fx),
      });
    for (const fx of [entryFeeHousePaid(world), entryFeeQuote(world), trade(world)]) {
      expect(verdictOf(await judgeWith(fx)), fx.name).toEqual(['allow', null]);
    }
    const funded = await judgeWith(entryFeeQuote(world, { creator: 1_000_000n }));
    expect(verdictOf(funded)).toEqual(['unexplained', 'chain_read_failed']);

    const { decision, reader } = await judgeMakefun(entryFeeQuote(world, { creator: 1_000_000n }));
    expect(verdictOf(decision)).toEqual(['allow', null]);
    expect(reader.callsTo('rentExemptLamports').every((c) => c.args[0] === 165)).toBe(true);
    expect(reader.callsTo('rentExemptLamports').length).toBeGreaterThan(0);
  });

  it('unlisted_program_instruction: a sponsor deposit a rails version does not list is held', async () => {
    const { decision } = await judgeMakefun(submitProposal(world), { rails: [await noDeposits()] });
    expect([decision.kind, ruleOf(decision)]).toEqual(['hold', 'unlisted_program_instruction']);
  });

  it('simulation_failed: the simulation answers an error', async () => {
    const { decision } = await judgeMakefun(trade(world), {
      reader: { simulation: failedSimulation('{"InstructionError":[1,{"Custom":6001}]}') },
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['unexplained', 'simulation_failed']);
  });

  it('sol_out: the clearance claim at sol_cap_lamports 0', async () => {
    const { decision } = await judgeMakefun(await claimClearance(world), {
      policy: { sol_cap_lamports: 0n },
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'sol_out']);
  });

  it("authority_change: a simulation that sets a delegate on the wallet's token account", async () => {
    const fx = trade(world);
    const { decision } = await judgeMakefun(fx, {
      reader: {
        simulation: withDelegate(
          fx.simulation,
          world.tokenAccounts.wallet,
          world.keys.stranger.address,
          1n,
        ),
      },
    });
    expect([decision.kind, ruleOf(decision)]).toEqual(['refuse', 'authority_change']);
  });
});

describe('a static rule that decides never reaches simulate', () => {
  it.each([
    ['not_a_signer', 'refuse'],
    ['wallet_is_fee_payer', 'refuse'],
    ['fee_payer_not_pinned', 'refuse'],
    ['unknown_signer', 'refuse'],
    ['lookups_unresolved', 'unexplained'],
    ['unlisted_program_instruction', 'hold'],
  ] as const)('%s', async (rule, kind) => {
    const k = world.keys;
    const claim = await claimClearance(world);
    const runs: Record<typeof rule, () => ReturnType<typeof judgeMakefun>> = {
      not_a_signer: () => judgeMakefun(trade(world), { wallet: k.stranger.address }),
      wallet_is_fee_payer: () => judgeMakefun(claim, { policy: { self_fee_lamports_per_day: 0n } }),
      fee_payer_not_pinned: async () => {
        const rails = await testRails(k, (p) => ({
          ...p,
          fee_payers: p.fee_payers.filter((a) => a !== k.operator.address),
        }));
        return judgeMakefun(trade(world), { rails: [rails.pinned] });
      },
      unknown_signer: async () => {
        const rails = await testRails(k, (p) => ({ ...p, cosigners: [] }));
        return judgeMakefun(claim, { rails: [rails.pinned] });
      },
      lookups_unresolved: async () =>
        judgeMakefun(await claimV0(world), { reader: { lookupTables: {} } }),
      unlisted_program_instruction: async () =>
        judgeMakefun(submitProposal(world), { rails: [await noDeposits()] }),
    };
    const { decision, reader } = await runs[rule]();
    expect([decision.kind, ruleOf(decision)]).toEqual([kind, rule]);
    expect(reader.callsTo('simulate')).toHaveLength(0);
  });

  it('while an allowed pinned-program transaction is simulated once', async () => {
    const { decision, reader } = await judgeMakefun(trade(world));
    expect(decision.kind).toBe('allow');
    expect(reader.callsTo('simulate')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Authority, payee and rail gaps a payment could slip through

/** An x402 fixture payment judged in the first proxy row's context, with parts replaced. */
async function judgePayment(
  payment: Awaited<ReturnType<typeof x402Payment>>,
  o: { quote?: QuoteContext | null; policy?: GatePolicy } = {},
): Promise<GateDecision> {
  const { quote: _quote, ...context } = at(proxy, 0).context;
  const quote = o.quote === null ? undefined : (o.quote ?? x402Quote(payment));
  return judgeTransaction({
    ...context,
    ...(o.policy === undefined ? {} : { policy: o.policy }),
    wire: payment.wire,
    encoding: 'base64',
    reader: fakeReader(await fixtureChain(keys, [payment])),
    ...(quote === undefined ? {} : { quote }),
  });
}

describe('authority, payee and rail gaps, through the whole gate', () => {
  it.each([
    ['the nonce account, then its authority', 'nonce-first'],
    ['its authority, then the nonce account', 'authority-first'],
  ] as const)(
    'durable_nonce: an AdvanceNonceAccount naming two accounts: %s',
    async (_name, order) => {
      const pair = [keys.nonceAccount, keys.sponsor];
      const advance: Instruction = {
        programAddress: SYSTEM_PROGRAM_ADDRESS,
        accounts: (order === 'nonce-first' ? pair : pair.reverse()).map((address) => ({
          address,
          role: address === keys.sponsor ? AccountRole.READONLY_SIGNER : AccountRole.WRITABLE,
        })),
        data: Uint8Array.from([4, 0, 0, 0]),
      };
      const decision = await judgePayment(await x402Payment(keys, { after: [advance] }));
      expect(verdictOf(decision)).toEqual(['refuse', 'durable_nonce']);
    },
  );

  it("wallet_role: a transfer out of the wallet's token account under the sponsor's authority", async () => {
    const drain = transferCheckedInstruction({
      source: await tokenAccountOf(keys.wallet, keys.mint),
      mint: keys.mint,
      destination: await tokenAccountOf(keys.stranger, keys.mint),
      authority: keys.sponsor,
      amount: 10_000_000n,
      decimals: keys.decimals,
      owner: keys.stranger,
    });
    const decision = await judgePayment(await x402Payment(keys, { after: [drain] }));
    expect(verdictOf(decision)).toEqual(['refuse', 'wallet_role']);
    if (decision.kind === 'refuse') expect(decision.why).toContain(`authority ${keys.sponsor}`);
  });

  it('assertion_mismatch: a quote on a pinned origin naming another payee than its pay_to', async () => {
    const payment = await x402Payment(keys);
    const quote: QuoteContext = {
      kind: 'x402',
      origin: payment.origin,
      requirement: { ...payment.requirement, payTo: keys.stranger },
    };
    const decision = await judgePayment(payment, { quote });
    expect(verdictOf(decision)).toEqual(['refuse', 'assertion_mismatch']);
    if (decision.kind === 'refuse') expect(decision.why).toContain(`the pay_to ${keys.payee}`);
  });

  it("assertion_mismatch: no quote, the primary leg to another owner than the pin's pay_to", async () => {
    const base = at(proxy, 0).context.policy;
    const pin = { ...base.x402.origins[0], pay_to: keys.stranger } as never;
    const decision = await judgePayment(await x402Payment(keys), {
      quote: null,
      policy: { ...base, x402: { ...base.x402, origins: [pin] } },
    });
    expect(verdictOf(decision)).toEqual(['refuse', 'assertion_mismatch']);
  });

  it("allows a pinned origin's payment with no quote bound, its leg pinned by the pin's pay_to", async () => {
    const decision = allowed(await judgePayment(await x402Payment(keys), { quote: null }));
    expect(decision.rail).toBe(X402_FIXTURE_ORIGIN);
    expect(decision.usdcOut).toBe(1_500_000n);
  });

  it("holds a leg to another rail's rails house account: a rails file speaks for its own rail", async () => {
    // keys.fund is a house account of the pinned proxy rails, not of the x402 origin's rail.
    const payment = await x402Payment(keys, { splits: [{ payTo: keys.fund, amount: 700_000n }] });
    const decision = await judgePayment(payment, { quote: null });
    expect(verdictOf(decision)).toEqual(['hold', 'destination_needs_owner']);
    if (decision.kind === 'hold') expect(decision.intent.counterparty).toBe(keys.fund);
  });
});

describe('the rails of an asserted origin', () => {
  it('--origin selects the rails that judge', async () => {
    const fx = entryFeeHousePaid(world);
    const mine = await judgeMakefun(fx, { narrowing: { origin: 'https://make.fun' } });
    expect(allowed(mine.decision).rail).toBe('make.fun');
    const other = await judgeMakefun(fx, { narrowing: { origin: 'https://acme.example' } });
    expect(verdictOf(other.decision)).toEqual(['refuse', 'fee_payer_not_pinned']);
    if (other.decision.kind === 'refuse') {
      expect(other.decision.why).toContain(
        'nothing is pinned for https://acme.example on this chain',
      );
      expect(other.decision.why).toContain('rails.publishers');
      expect(other.decision.why).not.toMatch(/agentpay rails|`|\{/);
    }
  });

  it('a claim asserted for another origin: its program is nothing pinned explains', async () => {
    const fx = await claimHousePaid(world);
    const acme = await testRails(world.keys, (p) => ({
      ...p,
      id: 'acme.example',
      origins: ['https://acme.example'],
      programs: {},
    }));
    const { decision } = await judgeMakefun(fx, {
      rails: [makefun.pinned, acme.pinned].reverse(),
      narrowing: { origin: 'https://acme.example' },
    });
    expect(verdictOf(decision)).toEqual(['unexplained', 'unexplained_instruction']);
    if (decision.kind === 'unexplained') {
      // Acme's rails ARE pinned, so nothing is missing a pin; only a newer
      // version of acme's own file could list the program, and the wallet fetches that itself.
      expect(decision.why).not.toContain('nothing is pinned');
      expect(decision.why).toContain(
        'the rails pinned for https://acme.example (acme.example) do not explain this instruction',
      );
      expect(decision.why).toContain('is fetched by itself when a signature names --origin');
      expect(decision.why).not.toContain('rails.publishers');
      expect(decision.why).not.toMatch(/agentpay rails|`|\{/);
    }
  });

  it('every refusal that nothing pinned names the transaction says whose step it is, and no command', async () => {
    const step = "needs the wallet's owner to list it under rails.publishers";
    const unknown = await judgeCase(at(proxy, 3));
    expect(unknown.kind === 'unexplained' && unknown.why).toContain(
      "no --origin names the site, so pass --origin <the site's origin>",
    );
    expect(unknown.kind === 'unexplained' && unknown.why).toContain(step);
    const bare = await judgeCase(at(proxy, 9), { rails: [] });
    expect(verdictOf(bare)).toEqual(['refuse', 'wallet_is_fee_payer']);
    expect(bare.kind === 'refuse' && bare.why).toContain(step);
    for (const d of [unknown, bare]) {
      expect('why' in d ? d.why : '').not.toMatch(/agentpay rails|`|\{/);
    }
  });
});

describe("only the chain's USDC counts as USDC", () => {
  /** An x402 payment of a mint that is not the chain's USDC, which the policy allows. */
  async function otherMintPayment(policy: Partial<GatePolicy> = {}) {
    const other = await fixtureKeys({ mint: freshAddress() });
    const payment = await x402Payment(other);
    const decision = await judgeTransaction({
      wire: payment.wire,
      encoding: 'base64',
      wallet: other.wallet,
      chain: other.chain,
      rails: [],
      policy: fixturePolicy(other, policy),
      reader: fakeReader(await fixtureChain(other, [payment])),
      quote: x402Quote(payment),
    });
    return { other, payment, decision };
  }

  it('holds an allowed mint the policy names no cap for, with the mint as its intent', async () => {
    const { other, payment, decision } = await otherMintPayment();
    expect(verdictOf(decision)).toEqual(['hold', 'mint_needs_owner']);
    if (decision.kind !== 'hold') throw new Error('not held');
    expect(decision.intent).toMatchObject({
      counterparty: other.mint,
      mint: other.mint,
      ceiling: BigInt(payment.requirement.amount),
    });
    expect(decision.why).toContain('solana.mint_caps');
  });

  it('allows it once the policy caps that mint, counting none of it as USDC', async () => {
    const other = await fixtureKeys({ mint: freshAddress() });
    const payment = await x402Payment(other);
    const decision = allowed(
      await judgeTransaction({
        wire: payment.wire,
        encoding: 'base64',
        wallet: other.wallet,
        chain: other.chain,
        rails: [],
        policy: fixturePolicy(other, {
          mint_caps: {
            [other.chain]: { [other.mint]: { per_tx: 10n ** 12n, per_day: 10n ** 12n } },
          },
        }),
        reader: fakeReader(await fixtureChain(other, [payment])),
        quote: x402Quote(payment),
      }),
    );
    expect(decision.usdcOut).toBe(0n);
    const out = otherMintsOut(decision.effects.token_out, other.chain);
    expect([...out.keys()]).toEqual([other.mint]);
    expect(out.get(other.mint)).toBeGreaterThan(0n);
  });
});

describe("the wallet's own lookup tables through the gate", () => {
  it('allows the claim lookup table for --origin make.fun on its rails, its rent paid beyond the fee', async () => {
    const fx = await claimLookupTable(world);
    const { decision, reader } = await judgeMakefun(fx, {
      narrowing: { origin: 'https://make.fun' },
    });
    const allow = allowed(decision);
    expect(allow.rail).toBe('make.fun');
    expect(allow.usdcOut).toBe(0n);
    expect(allow.effects.token_out).toEqual([]);
    expect(solBeyondFees(allow)).toBe(lookupTableRentAt(10));
    expect(reader.callsTo('simulate')).toHaveLength(0);
  });

  it('refuses it once its rent is above sol_cap_lamports: exit 7, in the SOL cap words', async () => {
    const cap = lookupTableRentAt(10) - 1n;
    const { decision } = await judgeMakefun(await claimLookupTable(world), {
      policy: { sol_cap_lamports: cap },
    });
    expect(verdictOf(decision)).toEqual(['refuse', 'rent_not_allowed']);
    expect(RULES.rent_not_allowed).toBe(7);
    if (decision.kind !== 'refuse') throw new Error('not refused');
    expect(decision.solOut).toEqual({
      lamports: lookupTableRentAt(10),
      cap,
      rent: 'of rent for its address lookup tables',
    });
    expect(decision.why).toBe(
      'solana.sol_cap_lamports in the policy file sets the SOL one transaction may pay beyond ' +
        "its network fee, and the policy file is the wallet owner's to change: this wallet would " +
        `pay ${lookupTableRentAt(10)} lamports of rent for its address lookup tables beyond its ` +
        `fee, above sol_cap_lamports ${cap}`,
    );
  });

  it('answers an Address Lookup Table instruction beside anything else as before', async () => {
    const { decision } = await judgeMakefun(await claimLookupTable(world, { extra: 'freeze' }), {
      narrowing: { origin: 'https://make.fun' },
    });
    // The rails file of the origin names nothing in it: the wallet pays a fee nothing pinned names.
    expect(verdictOf(decision)).toEqual(['refuse', 'wallet_is_fee_payer']);
  });
});
