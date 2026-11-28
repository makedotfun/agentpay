import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FailureAnswer, FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  type MakefunKeys,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunWorld,
  submitProposal,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { PinnedRails } from '@agentpay/solana/gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUDGET_ENV, loadPolicy, policyPath, UNLISTED_SEND, usdcLimitsWhy } from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow, UsdcLimitsError, type UsdcOver } from '../window.ts';
import { signTransaction } from './sign-transaction.ts';

/**
 * A USDC payment over the limits is told as a SOL cap is, since a cap says the same thing whichever
 * asset it counts. The owner's step first (which settings, in which policy file, the wallet owner's
 * to change), naming only the limits it is over; then the amount and every limit it is over with
 * its number, what is left of the day included. A limit is only ever one someone wrote: there are
 * no default limits to name. One function (`usdcLimitsWhy`) says it for `sign-transaction`, `pay`, `send` and
 * the MCP tools.
 */

const USDC = 1_000_000n;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-usdc-limits-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  world: MakefunWorld;
  rails: PinnedRails[];
  spendFile: string;
}

/** A home on the file tier, its wallet the Make.fun world's, `caps` its policy's when given. */
async function makefunHome(caps?: { per_tx_usdc: string; per_day_usdc: string }): Promise<Home> {
  const home = join(root, 'home');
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
  const keys: MakefunKeys = {
    ...(await makefunKeys()),
    wallet: { address: envelope.address } as MakefunKeys['wallet'],
  };
  const world = await makefunWorld(keys);
  const rails = [(await testRails(keys)).pinned];
  if (caps !== undefined) {
    writeFileSync(policyPath(home), JSON.stringify({ v: 1, caps }), { mode: 0o600 });
  }
  return { home, vault, world, rails, spendFile: join(home, 'wallets', 'mcp-spend.json') };
}

/** A bounty deposit of `usdc` whole USDC through `sign-transaction` (its gate allow carries it). */
function deposit(h: Home, usdc: bigint) {
  const fx = submitProposal(h.world, { total: usdc * USDC });
  const reader = makefunReader(fx);
  return signTransaction(
    {
      vault: h.vault,
      rails: {
        pinnedRails: () => [...h.rails],
        ensureRails: async (origin) => {
          throw new Error(`no first use here: --origin ${origin}`);
        },
      },
      policy: () => loadPolicy(h.home, {}),
      reader: () => reader,
      window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
    },
    { transaction: fx.wire, chain: SOLANA_MAINNET },
  );
}

function overBudget(answer: unknown): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect([f.exit, f.rule], f.why).toEqual([7, 'over_budget']);
  expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{|per-call budget|daily budget/);
  return f;
}

/** Limits of 25 and 100 USDC, written by the owner. */
const OWNER_25_100 = { per_tx_usdc: '25', per_day_usdc: '100' };
const OWNERS = "and the policy file is the wallet owner's to change";

describe('sign-transaction: a USDC payment over the limits', () => {
  it('at 25 and 100 the owner wrote, over the per-payment limit only: that setting, then the amount and the limit', async () => {
    const h = await makefunHome(OWNER_25_100);
    const f = overBudget(await deposit(h, 50n));
    expect(f.why).toBe(
      `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, ${OWNERS}` +
        ': this wallet would send $50, above the per-payment limit $25',
    );
  });

  it('at 25 and 100 the owner wrote, over both: both settings, then both limits with what is left of the day', async () => {
    const h = await makefunHome(OWNER_25_100);
    for (let i = 0; i < 4; i++) expect((await deposit(h, 24n)).ok).toBe(true);
    const f = overBudget(await deposit(h, 26n));
    expect(
      f.why.startsWith(
        `caps.per_tx_usdc and caps.per_day_usdc in ${policyPath(h.home)} set the USDC this wallet ` +
          `may send in one payment and in a day, ${OWNERS}: this wallet would send $26, ` +
          'above the per-payment limit $25 and above the $4 left of the daily limit $100; room ' +
          'for it frees by ',
      ),
    ).toBe(true);
  });

  it('with limits the owner set, over the day only: that setting, what is left, and when room frees', async () => {
    const h = await makefunHome({ per_tx_usdc: '40', per_day_usdc: '60' });
    expect((await deposit(h, 30n)).ok).toBe(true);
    const f = overBudget(await deposit(h, 35n));
    expect(
      f.why.startsWith(
        `caps.per_day_usdc in ${policyPath(h.home)} sets the USDC this wallet may send in a day, ` +
          `${OWNERS}: this wallet would send $35, above the $30 left of the daily limit $60; room ` +
          'for it frees by ',
      ),
    ).toBe(true);
  });

  it('with limits the owner set, over both, and over the per-payment limit only', async () => {
    const h = await makefunHome({ per_tx_usdc: '40', per_day_usdc: '60' });
    expect(overBudget(await deposit(h, 45n)).why).toBe(
      `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, ${OWNERS}: ` +
        'this wallet would send $45, above the per-payment limit $40',
    );
    expect((await deposit(h, 30n)).ok).toBe(true);
    expect(
      overBudget(await deposit(h, 45n)).why.startsWith(
        `caps.per_tx_usdc and caps.per_day_usdc in ${policyPath(h.home)} set the USDC this wallet ` +
          `may send in one payment and in a day, ${OWNERS}: this wallet would send $45, above the ` +
          'per-payment limit $40 and above the $30 left of the daily limit $60',
      ),
    ).toBe(true);
  });
});

describe('usdcLimitsWhy: the one text', () => {
  const over = (o: Partial<UsdcOver>): UsdcOver => ({
    amount: 101_710_000n,
    perCall: 25n * USDC,
    overCall: true,
    left: 100n * USDC,
    perDay: 100n * USDC,
    overDay: true,
    room: '',
    ...o,
  });
  const path = '/home/owner/.agentpay/policy.json';

  const written = { setBy: [`caps in ${path}`], narrowedBy: null };

  it('names a 101.71 USDC payment over both limits the owner wrote, in one answer', () => {
    expect(
      usdcLimitsWhy(over({}), {
        kind: 'caps',
        loaded: { path, capsFrom: 'file', limitsSetBy: { perTx: written, perDay: written } },
      }),
    ).toBe(
      `caps.per_tx_usdc and caps.per_day_usdc in ${path} set the USDC this wallet may send in ` +
        `one payment and in a day, ${OWNERS}: this wallet would send $101.71, above ` +
        'the per-payment limit $25 and above the $100 left of the daily limit $100',
    );
  });

  it('says whose limits they are when the budget stands in for the caps, or narrows them', () => {
    const budget = { setBy: [`budget in ${path}`], narrowedBy: null };
    expect(
      usdcLimitsWhy(over({ overDay: false }), {
        kind: 'caps',
        loaded: {
          path,
          capsFrom: 'budget',
          limitsSetBy: { perTx: { ...budget, narrowedBy: BUDGET_ENV.PER_CALL }, perDay: budget },
        },
      }),
    ).toBe(
      `caps.per_tx_usdc in ${path} sets the USDC one payment may send, ${OWNERS}; the policy ` +
        `file sets no USDC limits, so budget.per_tx_usdc and budget.per_day_usdc in ${path} set ` +
        "these; the budget in this process's environment narrowed them: this wallet would send " +
        '$101.71, above the per-payment limit $25',
    );
  });

  it("names the operator's budget a send or a Base payment must fit, by what each setting is", () => {
    expect(
      usdcLimitsWhy(over({ overCall: false }), {
        kind: 'budget',
        from: [BUDGET_ENV.PER_CALL, BUDGET_ENV.PER_DAY],
        path,
        what: 'a payment on Base',
      }),
    ).toBe(
      "the per-day budget in the operator's environment sets the operator's budget, which a " +
        "payment on Base must fit, and it is the operator's to change, in the environment the " +
        'signer runs in: this wallet would send $101.71, above the $100 left of the daily limit $100',
    );
    expect(
      usdcLimitsWhy(over({}), {
        kind: 'budget',
        from: [`budget in ${path}`],
        path,
        what: UNLISTED_SEND,
      }),
    ).toBe(
      `budget.per_tx_usdc and budget.per_day_usdc in ${path} set the operator's budget, which a ` +
        `send to a recipient the policy does not list must fit, ${OWNERS}: this wallet would ` +
        'send $101.71, above the per-payment limit $25 and above the $100 left of the daily ' +
        'limit $100',
    );
  });

  it('is what the spend window throws, with the numbers it was over', () => {
    const window = new SpendWindow({
      perCall: 25n * USDC,
      perDay: 100n * USDC,
      limits: (o) =>
        usdcLimitsWhy(o, {
          kind: 'budget',
          from: [`budget in ${path}`],
          path,
          what: 'a payment on Base',
        }),
    });
    let thrown: unknown;
    try {
      window.check(101_710_000n);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UsdcLimitsError);
    const error = thrown as UsdcLimitsError;
    expect(error.over).toMatchObject({ amount: 101_710_000n, overCall: true, overDay: true });
    expect(error.detail).toContain(
      'this wallet would send $101.71, above the per-payment limit $25',
    );
  });
});

describe("usdcLimitsWhy: whose the operator's budget is, by where it was set", () => {
  const over = (o: Partial<UsdcOver>): UsdcOver => ({
    amount: 3n * USDC,
    perCall: 5n * USDC,
    overCall: false,
    left: 2n * USDC,
    perDay: 5n * USDC,
    overDay: true,
    room: '',
    ...o,
  });
  const path = '/home/owner/.agentpay/policy.json';
  const env = [BUDGET_ENV.PER_CALL, BUDGET_ENV.PER_DAY];
  const fileBudget = `budget in ${path}`;
  const OPERATORS = "the operator's to change, in the environment the signer runs in";
  const LISTED = 'a recipient the policy file lists needs no such budget';

  it("a send over a budget the policy file sets: the owner's fields, the owner's to change", () => {
    expect(
      usdcLimitsWhy(over({}), { kind: 'budget', from: [fileBudget], path, what: UNLISTED_SEND }),
    ).toBe(
      `budget.per_day_usdc in ${path} sets the operator's budget, which a send to a recipient ` +
        `the policy does not list must fit, ${OWNERS}: this wallet would send $3, above the $2 ` +
        'left of the daily limit $5',
    );
  });

  it("a send over a budget the environment sets: the operator's to change there; a listed recipient needs none", () => {
    const why = usdcLimitsWhy(over({}), { kind: 'budget', from: env, path, what: UNLISTED_SEND });
    expect(why).toBe(
      "the per-day budget in the operator's environment sets the operator's budget, which a " +
        `send to a recipient the policy does not list must fit, and it is ${OPERATORS}; ` +
        `${LISTED}, and the policy file is the wallet owner's to change: this wallet would send ` +
        '$3, above the $2 left of the daily limit $5',
    );
    // The environment's budget is never said to be the policy file's: no field of it is named.
    expect(why).not.toMatch(/budget\.per_|AGENTPAY_|=/);
  });

  it("over both of the environment's limits: both settings, and they are the operator's", () => {
    expect(
      usdcLimitsWhy(over({ amount: 6n * USDC, overCall: true }), {
        kind: 'budget',
        from: env,
        path,
        what: UNLISTED_SEND,
      }),
    ).toBe(
      "the per-call budget in the operator's environment and the per-day budget in the " +
        "operator's environment set the operator's budget, which a send to a recipient the " +
        `policy does not list must fit, and they are ${OPERATORS}; ${LISTED}, ${OWNERS}: this ` +
        'wallet would send $6, above the per-payment limit $5 and above the $2 left of the ' +
        'daily limit $5',
    );
  });

  it("a Base payment over the environment's budget: the operator's to change, no recipient to list", () => {
    const why = usdcLimitsWhy(over({}), {
      kind: 'budget',
      from: env,
      path,
      what: 'a payment on Base',
    });
    expect(why).toBe(
      "the per-day budget in the operator's environment sets the operator's budget, which a " +
        `payment on Base must fit, and it is ${OPERATORS}: this wallet would send $3, above ` +
        'the $2 left of the daily limit $5',
    );
    expect(why).not.toContain('policy file');
  });

  it("a budget set in both places: whose each is, the environment's and the policy file's", () => {
    const from = [...env, fileBudget];
    expect(usdcLimitsWhy(over({}), { kind: 'budget', from, path, what: UNLISTED_SEND })).toBe(
      "the per-day budget in the operator's environment and budget.per_day_usdc in " +
        `${path} set the operator's budget, which a send to a recipient the policy does not ` +
        `list must fit; the one in the environment is ${OPERATORS}; ${LISTED}, and the policy ` +
        "file is the wallet owner's to change: this wallet would send $3, above the $2 left of " +
        'the daily limit $5',
    );
    expect(usdcLimitsWhy(over({}), { kind: 'budget', from, path, what: 'a payment on Base' })).toBe(
      "the per-day budget in the operator's environment and budget.per_day_usdc in " +
        `${path} set the operator's budget, which a payment on Base must fit; the one in the ` +
        `environment is ${OPERATORS}, ${OWNERS}: this wallet would send $3, above the $2 left ` +
        'of the daily limit $5',
    );
  });
});
