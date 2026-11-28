import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  compileWire,
  ENTRY_FEE_MEMO,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  fixturePolicy,
  freshAddress,
  legsTo,
  memoInstruction,
  proxyRails,
  transferCheckedInstruction,
  x402Payment,
  x402Quote,
} from '@agentpay/solana/fixtures';
import {
  claimClearance,
  entryFeeWrongLeg,
  FIRST_CLAIM_RENT,
  type MakefunKeys,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader, PinnedRails } from '@agentpay/solana/gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUDGET_ENV,
  defaultPolicy,
  ensurePolicy,
  loadPolicy,
  policyPath,
  toGatePolicy,
  usdcLimitsWhy,
} from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow, usdcOverOf } from '../window.ts';
import { type SignTransactionContext, signTransaction } from './sign-transaction.ts';

/**
 * The wallet has NO default USDC limit and NO default self-fee allowance. A limit exists only where
 * the owner (the policy file) or the operator (its budget) wrote one; each USDC limit stands alone;
 * the absence is carried as absence, never a number. What does not change is pinned here too: the
 * SOL-out limits and their defaults (0.01 SOL a transaction, 0.05 a day), the gate and its holds,
 * `mint_caps` and the hold for a mint the policy does not name, an operator's budget that only
 * narrows, and the spend window, which still counts every spend, so a limit the owner writes later
 * counts today's.
 *
 * Every home is on the file tier with a temp home; nothing reaches the developer's keychain.
 */

const USDC = 1_000_000n;
/** A 101.71 USDC payment: 100 USDC and 1.71 for the SOL it buys. */
const HUNDRED_USDC_WITH_TOP_UP = 101_710_000n;
/** Each case's own timeout: a case signs up to 30 transactions, each one an scrypt vault open. */
const CASE_TIMEOUT_MS = 20_000;
const OWNERS = "and the policy file is the wallet owner's to change";

let root: string;
let homes = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-limits-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  address: string;
  spendFile: string;
}

/**
 * A fresh wallet: a home on the file tier, a Solana wallet in use, and the policy file `wallet new`
 * writes (`{ "v": 1 }`), or `policy` when given.
 */
async function walletHome(policy?: Record<string, unknown>): Promise<Home> {
  const home = join(root, `home-${homes++}`);
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  if (policy === undefined) expect(ensurePolicy(home)).toBe(true);
  else writePolicy(home, policy);
  return {
    home,
    vault,
    address: envelope.address,
    spendFile: join(home, 'wallets', 'mcp-spend.json'),
  };
}

/** The owner writes `policy` as the home's policy file. */
function writePolicy(home: string, policy: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, ...policy }), { mode: 0o600 });
}

function contextOf(
  h: Home,
  rails: readonly PinnedRails[],
  reader: ChainReader,
  env: Record<string, string> = {},
): SignTransactionContext {
  return {
    vault: h.vault,
    rails: {
      pinnedRails: () => [...rails],
      ensureRails: async (origin) => {
        throw new Error(`no first use here: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(h.home, env),
    reader: () => reader,
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
  };
}

/** The spend window as `status` opens it under the policy in force. */
function windowOf(h: Home): SpendWindow {
  const loaded = loadPolicy(h.home, {});
  return new SpendWindow({
    perCall: loaded.caps.perTxUsdc,
    perDay: loaded.caps.perDayUsdc,
    selfFeeLamportsPerDay: toGatePolicy(loaded).self_fee_lamports_per_day,
    file: h.spendFile,
  });
}

function signed(answer: SignTransactionAnswer | FailureAnswer): SignTransactionAnswer {
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return answer as SignTransactionAnswer;
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect([f.exit, f.rule], f.why).toEqual([exit, rule]);
  expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{|default/);
  return f;
}

// ---------------------------------------------------------------------------------------------
// Make.fun: bounty deposits through its pinned rails

interface Makefun {
  world: MakefunWorld;
  rails: PinnedRails[];
}

async function makefunFor(h: Home): Promise<Makefun> {
  const keys: MakefunKeys = {
    ...(await makefunKeys()),
    wallet: { address: h.address } as MakefunKeys['wallet'],
  };
  const world = await makefunWorld(keys);
  return { world, rails: [(await testRails(keys)).pinned] };
}

/**
 * A payment of `units` USDC units on a pinned rail (the proxy fixture's, whose wallet holds 1 000
 * USDC), the wallet its fee payer, through `sign-transaction` under the home's policy and `env`.
 */
async function payPinned(h: Home, units: bigint, env: Record<string, string> = {}) {
  const keys = await fixtureKeys({
    wallet: h.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const legs = await legsTo(keys, [{ owner: keys.escrow, amount: units }]);
  const wire = compileWire({
    version: 'legacy',
    feePayer: keys.wallet,
    instructions: [memoInstruction(ENTRY_FEE_MEMO), ...legs.map(transferCheckedInstruction)],
  });
  const reader = fakeReader(await fixtureChain(keys, [wire]));
  return signTransaction(contextOf(h, [proxyRails(keys)], reader, env), {
    transaction: wire.wire,
    chain: SOLANA_MAINNET,
  });
}

describe('no default USDC limit', () => {
  it("a fresh wallet's policy names no limit: absent in the file, null in force, never a number", async () => {
    const h = await walletHome();
    const loaded = loadPolicy(h.home, {});
    expect(loaded.file.caps).toEqual({});
    expect(loaded.caps).toEqual({ perTxUsdc: null, perDayUsdc: null });
    expect(loaded.capsFrom).toBe('none');
    expect(toGatePolicy(loaded)).toMatchObject({ per_tx_usdc: null, per_day_usdc: null });
    expect(windowOf(h).left()).toBeNull();
    expect(defaultPolicy().caps).toEqual({});
  });

  it(
    "at a fresh wallet's policy a 101.71 USDC payment through a pinned rail signs, and a second the same day",
    async () => {
      const h = await walletHome();
      for (let i = 0; i < 2; i++) {
        const answer = signed(await payPinned(h, HUNDRED_USDC_WITH_TOP_UP));
        expect(answer.effects.token_out.map((leg) => BigInt(leg.amount))).toEqual([
          HUNDRED_USDC_WITH_TOP_UP,
        ]);
      }
      // No daily limit, so nothing is left of one; the window still counted both (below).
      expect(windowOf(h).left()).toBeNull();
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'the spend window still counts every spend: a daily limit the owner writes later counts today',
    async () => {
      const h = await walletHome();
      signed(await payPinned(h, HUNDRED_USDC_WITH_TOP_UP));
      signed(await payPinned(h, HUNDRED_USDC_WITH_TOP_UP));
      writePolicy(h.home, { caps: { per_day_usdc: '250' } });
      const f = failed(await payPinned(h, 50n * USDC), 7, 'over_budget');
      expect(
        f.why.startsWith(
          `caps.per_day_usdc in ${policyPath(h.home)} sets the USDC this wallet may send in a ` +
            `day, ${OWNERS}: this wallet would send $50, above the $46.58 left of the daily ` +
            'limit $250; room for it frees by ',
        ),
        f.why,
      ).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'an owner-written per-payment limit refuses exit 7 naming it, and limits only what it names',
    async () => {
      const h = await walletHome({ caps: { per_tx_usdc: '60' } });
      expect(failed(await payPinned(h, 61n * USDC), 7, 'over_budget').why).toBe(
        `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, ` +
          `${OWNERS}: this wallet would send $61, above the per-payment limit $60`,
      );
      // No daily limit was written: five payments at the limit sign in one day (300 USDC).
      for (let i = 0; i < 5; i++) signed(await payPinned(h, 60n * USDC));
      expect(loadPolicy(h.home, {}).caps).toEqual({ perTxUsdc: 60n * USDC, perDayUsdc: null });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'an owner-written per-day limit refuses exit 7 naming it, and limits only what it names',
    async () => {
      const h = await walletHome({ caps: { per_day_usdc: '150' } });
      // No per-payment limit was written: one payment of 120 signs.
      signed(await payPinned(h, 120n * USDC));
      const f = failed(await payPinned(h, 40n * USDC), 7, 'over_budget');
      expect(
        f.why.startsWith(
          `caps.per_day_usdc in ${policyPath(h.home)} sets the USDC this wallet may send in a ` +
            `day, ${OWNERS}: this wallet would send $40, above the $30 left of the daily limit ` +
            '$150; room for it frees by ',
        ),
        f.why,
      ).toBe(true);
      expect(f.why).not.toContain('per-payment');
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'caps that write one number and a budget that writes both: each refusal names who set its limit',
    async () => {
      const path = (h: Home) => policyPath(h.home);
      const h = await walletHome({
        caps: { per_tx_usdc: '60' },
        budget: { per_tx_usdc: '50', per_day_usdc: '100' },
      });
      expect(loadPolicy(h.home, {})).toMatchObject({
        caps: { perTxUsdc: 60n * USDC, perDayUsdc: 100n * USDC },
        capsFrom: 'file',
        capsSetBy: [`caps in ${path(h)}`, `budget in ${path(h)}`],
      });
      signed(await payPinned(h, 60n * USDC));
      const f = failed(await payPinned(h, 45n * USDC), 7, 'over_budget');
      expect(
        f.why.startsWith(
          `caps.per_day_usdc in ${path(h)} sets the USDC this wallet may send in a day, ` +
            `${OWNERS}; the policy file's caps set no daily limit, so budget.per_tx_usdc and ` +
            `budget.per_day_usdc in ${path(h)} set it: this wallet would send $45, above the $40 ` +
            'left of the daily limit $100; room for it frees by ',
        ),
        f.why,
      ).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );
});

describe("an operator's environment budget is still the operator's, and only narrows", () => {
  it('operator: with no caps written the budget is the limits; with caps written it narrows them', () => {
    const home = join(root, 'operator');
    writePolicy(home, {});
    const env = { [BUDGET_ENV.PER_CALL]: '5', [BUDGET_ENV.PER_DAY]: '10' };
    expect(loadPolicy(home, env, 'operator')).toMatchObject({
      caps: { perTxUsdc: 5n * USDC, perDayUsdc: 10n * USDC },
      capsFrom: 'budget',
      operator: { perTxUsdc: 5n * USDC, perDayUsdc: 10n * USDC },
    });
    writePolicy(home, { caps: { per_tx_usdc: '3' } });
    expect(loadPolicy(home, env, 'operator')).toMatchObject({
      caps: { perTxUsdc: 3n * USDC, perDayUsdc: 10n * USDC },
      capsFrom: 'file',
      narrowedBy: [],
      // Inside the caps the owner wrote.
      operator: { perTxUsdc: 3n * USDC, perDayUsdc: 10n * USDC },
    });
    // High variables never widen a limit the owner wrote.
    writePolicy(home, { caps: { per_tx_usdc: '30', per_day_usdc: '300' } });
    const high = { [BUDGET_ENV.PER_CALL]: '1000', [BUDGET_ENV.PER_DAY]: '5000' };
    expect(loadPolicy(home, high, 'operator').caps).toEqual({
      perTxUsdc: 30n * USDC,
      perDayUsdc: 300n * USDC,
    });
    expect(loadPolicy(home, high, 'caller').caps).toEqual({
      perTxUsdc: 30n * USDC,
      perDayUsdc: 300n * USDC,
    });
  });

  it('caller: the variables narrow no limit to theirs and open nothing; the refusal says they set it', async () => {
    const h = await walletHome();
    const env = { [BUDGET_ENV.PER_CALL]: '20', [BUDGET_ENV.PER_DAY]: '40' };
    const loaded = loadPolicy(h.home, env, 'caller');
    expect(loaded).toMatchObject({
      caps: { perTxUsdc: 20n * USDC, perDayUsdc: 40n * USDC },
      capsFrom: 'none',
      capsSetBy: [],
      narrowedBy: [BUDGET_ENV.PER_CALL, BUDGET_ENV.PER_DAY],
      operator: null,
    });
    expect(toGatePolicy(loaded).x402.unlisted_per_day_usdc).toBe(0n);
    const f = failed(await payPinned(h, 25n * USDC, env), 7, 'over_budget');
    expect(f.why).toBe(
      `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, ${OWNERS}; ` +
        "the policy file sets no per-payment limit, and the budget in this process's environment " +
        'set it: this wallet would send $25, above the per-payment limit $20',
    );
  });

  it('usdcLimitsWhy never names a limit nobody set: one over neither says nothing of it', () => {
    const path = '/home/owner/.agentpay/policy.json';
    const none = { setBy: [], narrowedBy: null };
    const why = usdcLimitsWhy(
      {
        amount: 7n * USDC,
        perCall: 5n * USDC,
        overCall: true,
        left: null,
        perDay: null,
        overDay: false,
        room: '',
      },
      {
        kind: 'caps',
        loaded: {
          path,
          capsFrom: 'file',
          limitsSetBy: { perTx: { setBy: [`caps in ${path}`], narrowedBy: null }, perDay: none },
        },
      },
    );
    expect(why).toBe(
      `caps.per_tx_usdc in ${path} sets the USDC one payment may send, ${OWNERS}: this wallet ` +
        'would send $7, above the per-payment limit $5',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Wallet-paid transactions: the self-fee allowance

/** `SetComputeUnitLimit` and `SetComputeUnitPrice`, as `send.ts` builds a self-paid payment. */
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
type Instruction = Parameters<typeof compileWire>[0]['instructions'][number];

function unitLimit(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET as Instruction['programAddress'], data };
}

function unitPrice(microLamports: bigint): Instruction {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET as Instruction['programAddress'], data };
}

/**
 * `count` wallet-paid payments of 0.01 USDC on pinned rails, each with `units` and `microLamports`
 * as its compute budget, signed in turn: the answers.
 */
async function walletPaid(
  h: Home,
  count: number,
  budget: { units: number; microLamports: bigint },
): Promise<(SignTransactionAnswer | FailureAnswer)[]> {
  const keys: FixtureKeys = await fixtureKeys({
    wallet: h.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const wires = [];
  for (let i = 0; i < count; i++) {
    const legs = await legsTo(keys, [{ owner: keys.escrow, amount: 10_000n }]);
    wires.push(
      compileWire({
        version: 'legacy',
        feePayer: keys.wallet,
        instructions: [
          unitLimit(budget.units),
          unitPrice(budget.microLamports),
          memoInstruction(ENTRY_FEE_MEMO),
          ...legs.map(transferCheckedInstruction),
        ],
      }),
    );
  }
  const reader = fakeReader(await fixtureChain(keys, wires));
  const ctx = contextOf(h, [proxyRails(keys)], reader);
  const answers: (SignTransactionAnswer | FailureAnswer)[] = [];
  for (const wire of wires) {
    answers.push(await signTransaction(ctx, { transaction: wire.wire, chain: SOLANA_MAINNET }));
  }
  return answers;
}

/** The auto price cap a self-paid send reaches in a busy market, over its 20 000 units: 5 200 lamports. */
const AUTO_CAP = { units: 20_000, microLamports: 10_000n };

describe('no default self-fee allowance', () => {
  it('a fresh policy names none: absent in the file, null to the gate and the window', async () => {
    const h = await walletHome();
    const loaded = loadPolicy(h.home, {});
    expect('self_fee_lamports_per_day' in loaded.file.solana).toBe(false);
    expect(toGatePolicy(loaded).self_fee_lamports_per_day).toBeNull();
    expect(windowOf(h).lamportsLeft()).toBeNull();
  });

  it(
    '30 wallet-paid transactions sign in one day with no allowance written (156 000 lamports of fees)',
    async () => {
      const h = await walletHome();
      const answers = await walletPaid(h, 30, AUTO_CAP);
      const fees = answers.map((answer) => BigInt(signed(answer).effects.lamports_out));
      expect(new Set(fees)).toEqual(new Set([5_200n]));
      expect(fees.reduce((sum, fee) => sum + fee, 0n)).toBe(156_000n);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'an owner-written allowance refuses exit 7 self_fee_over_budget, naming the setting and its file',
    async () => {
      const h = await walletHome({ solana: { self_fee_lamports_per_day: 10_400 } });
      const answers = await walletPaid(h, 3, AUTO_CAP);
      signed(answers[0] as SignTransactionAnswer);
      signed(answers[1] as SignTransactionAnswer);
      const f = failed(answers[2], 7, 'self_fee_over_budget');
      expect(f.why).toContain(
        '5200 lamports of fees are above the 0 left of the daily self-paid fee budget 10400 ' +
          'lamports (self_fee_lamports_per_day)',
      );
      expect(f.why.endsWith(`, in ${policyPath(h.home)}`)).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it("with no allowance written, nothing in the gate bounds one wallet-paid transaction's fee", async () => {
    // No cap is added in the allowance's place: 10 000 000 micro-lamports a unit over
    // 20 000 units is a 200 000-lamport priority fee, and it signs. With an allowance written, the
    // gate refuses a fee above it (`wallet_is_fee_payer`, exit 4) before the window is asked.
    const steep = { units: 20_000, microLamports: 10_000_000n };
    const open = await walletHome();
    const [paid] = await walletPaid(open, 1, steep);
    expect(BigInt(signed(paid as SignTransactionAnswer).effects.lamports_out)).toBe(205_000n);
    const bounded = await walletHome({ solana: { self_fee_lamports_per_day: 100_000 } });
    const [refused] = await walletPaid(bounded, 1, steep);
    expect(failed(refused, 4, 'wallet_is_fee_payer').why).toContain(
      'this wallet would pay a 205000-lamport fee, above self_fee_lamports_per_day 100000',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// What does not change

describe('with no default limits, what does not change', () => {
  it(
    "the SOL-out limits keep their defaults, and the daily one refuses in today's words",
    async () => {
      const h = await walletHome();
      const loaded = loadPolicy(h.home, {});
      expect(toGatePolicy(loaded).sol_cap_lamports).toBe(10_000_000n);
      expect(loaded.file.solana.sol_per_day_lamports).toBe(50_000_000);
      const m = await makefunFor(h);
      // Each first claim pays its rents beyond the fee, inside 0.01 SOL, until 0.05 a day is spent.
      const fits = 50_000_000n / FIRST_CLAIM_RENT;
      for (let i = 0n; i < fits; i++) {
        const fx = await claimClearance(m.world);
        signed(
          await signTransaction(contextOf(h, m.rails, makefunReader(fx)), {
            transaction: fx.wire,
            chain: SOLANA_MAINNET,
          }),
        );
      }
      const fx = await claimClearance(m.world);
      const f = failed(
        await signTransaction(contextOf(h, m.rails, makefunReader(fx)), {
          transaction: fx.wire,
          chain: SOLANA_MAINNET,
        }),
        7,
        'over_budget',
      );
      const left = 50_000_000n - fits * FIRST_CLAIM_RENT;
      expect(
        f.why.startsWith(
          `solana.sol_per_day_lamports in ${policyPath(h.home)} sets this cap, and the policy ` +
            `file is the wallet owner's to change: ${FIRST_CLAIM_RENT} lamports paid beyond ` +
            `network fees are above the ${left} left of the daily SOL budget 50000000 lamports ` +
            '(sol_per_day_lamports); room for it frees by ',
        ),
        f.why,
      ).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it('the gate still holds what no rail explains: a leg to an unlisted destination is the owner’s', async () => {
    const h = await walletHome();
    const m = await makefunFor(h);
    const fx = entryFeeWrongLeg(m.world);
    const f = failed(
      await signTransaction(contextOf(h, m.rails, makefunReader(fx)), {
        transaction: fx.wire,
        chain: SOLANA_MAINNET,
      }),
      5,
      'destination_needs_owner',
    );
    expect(f.why).toContain(policyPath(h.home));
  });

  it('a mint other than USDC is still held with no mint_caps entry, and capped by one', async () => {
    const h = await walletHome();
    const other = await fixtureKeys({
      wallet: h.address as NonNullable<FixtureKeyOptions['wallet']>,
      mint: freshAddress(),
    });
    const gate = fixturePolicy(other);
    const pinned = {
      x402: { origins: gate.x402.origins },
      solana: { mints: gate.mints },
    };
    const pay = async (amount: bigint) => {
      const payment = await x402Payment(other, { amount });
      const reader = fakeReader(await fixtureChain(other, [payment]));
      return signTransaction(contextOf(h, [], reader), {
        transaction: payment.wire,
        chain: other.chain,
        quote: x402Quote(payment),
      });
    };
    writePolicy(h.home, pinned);
    expect(failed(await pay(2_000_000n), 5, 'mint_needs_owner').why).toContain('solana.mint_caps');
    writePolicy(h.home, {
      ...pinned,
      solana: {
        ...pinned.solana,
        mint_caps: { [other.chain]: { [other.mint]: { per_tx: '1000000', per_day: '5000000' } } },
      },
    });
    expect(failed(await pay(2_000_000n), 7, 'over_budget').why).toContain(
      `solana.mint_caps for ${other.mint} in ${policyPath(h.home)} sets this cap`,
    );
    signed(await pay(1_000_000n));
  });
});

describe('the spend window with no limit', () => {
  it('refuses nothing, still counts every spend, and a limit opened later counts them', () => {
    const file = join(root, 'window', 'mcp-spend.json');
    const open = new SpendWindow({
      perCall: null,
      perDay: null,
      selfFeeLamportsPerDay: null,
      file,
    });
    expect(open.reserveTransaction('a', { amount: 900n * USDC, lamports: 500_000n })).toBe(true);
    open.check(5_000n * USDC);
    expect(open.left()).toBeNull();
    expect(open.lamportsLeft()).toBeNull();
    expect(open.roomAt(5_000n * USDC)).toBeNull();
    expect(usdcOverOf(open, 5_000n * USDC)).toBeNull();
    // The owner writes limits later: what was spent today counts against them.
    const limited = new SpendWindow({
      perCall: 1_000n * USDC,
      perDay: 1_000n * USDC,
      selfFeeLamportsPerDay: 600_000n,
      file,
    });
    expect(limited.left()).toBe(100n * USDC);
    expect(limited.lamportsLeft()).toBe(100_000n);
    expect(usdcOverOf(limited, 150n * USDC)).toMatchObject({
      overCall: false,
      overDay: true,
      left: 100n * USDC,
    });
  });
});
