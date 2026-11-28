import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from './api.ts';
import {
  DEFAULT_POLICY_TEXT,
  defaultPolicy,
  ensurePolicy,
  firstPolicyWithRpc,
  formatPolicy,
  loadPolicy,
  mintCapsFor,
  type PolicyFile,
  parsePolicy,
  policyPath,
  rpcListed,
  toGatePolicy,
} from './policy.ts';

const USDC = 1_000_000n;
const PAYOUT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
/** Whole sha256 digests, as a `rails.accept` entry names a file (64 lowercase hex characters). */
const DIGEST_A = '0123456789abcdef'.repeat(4);
const DIGEST_B = 'fedcba9876543210'.repeat(4);
/** The refusal's example: the sha256 of the bytes `test`. */
const EXAMPLE_DIGEST = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentpay-policy-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writePolicy(json: unknown): void {
  writeFileSync(policyPath(home), JSON.stringify(json), { mode: 0o600 });
}

function code(task: () => unknown): string {
  try {
    task();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
  throw new Error('expected a WalletError');
}

describe('policy file', () => {
  it('has its defaults, and they parse: no USDC limit and no self-fee allowance', () => {
    const policy = defaultPolicy();
    expect(policy).toEqual({
      v: 1,
      caps: {},
      payout_wallets: [],
      solana: {
        sol_cap_lamports: 10_000_000,
        unlisted_leg_bps: 2_500,
        mints: {},
        rpc: {},
        sol_per_day_lamports: 50_000_000,
        mint_caps: {},
        priority_fee: 'auto',
      },
      x402: { origins: [], unlisted_per_day_usdc: '0' },
      relays: [],
      send_to: [],
      texts: { allow_effects: [] },
      rails: { publishers: [], accept: [] },
    });
    expect(parsePolicy(JSON.parse(formatPolicy(policy)), 'here')).toEqual(policy);
    // No number stands for "no limit": the settings are absent.
    expect('per_tx_usdc' in policy.caps).toBe(false);
    expect('per_day_usdc' in policy.caps).toBe(false);
    expect('self_fee_lamports_per_day' in policy.solana).toBe(false);
  });

  it('takes each USDC limit alone, and holds per_tx_usdc to per_day_usdc only where both are written', () => {
    expect(parsePolicy({ v: 1, caps: { per_tx_usdc: '500' } }, 'here').caps).toEqual({
      per_tx_usdc: '500',
    });
    expect(parsePolicy({ v: 1, caps: { per_day_usdc: '5' } }, 'here').caps).toEqual({
      per_day_usdc: '5',
    });
    expect(
      code(() => parsePolicy({ v: 1, caps: { per_tx_usdc: '6', per_day_usdc: '5' } }, 'here')),
    ).toBe('POLICY_INVALID');
  });

  it('hands out a fresh default each time', () => {
    const first = defaultPolicy();
    first.send_to.push(PAYOUT);
    expect(defaultPolicy().send_to).toEqual([]);
  });

  it('fills what a file leaves out with the defaults', () => {
    const policy = parsePolicy(
      {
        v: 1,
        solana: {
          sol_cap_lamports: 0,
          self_fee_lamports_per_day: 0,
          rpc: { [DEVNET]: 'http://127.0.0.1:8899' },
        },
        payout_wallets: [PAYOUT],
        texts: { allow_effects: ['merge'] },
      },
      'here',
    );
    expect(policy.solana).toEqual({
      self_fee_lamports_per_day: 0,
      sol_cap_lamports: 0,
      unlisted_leg_bps: 2_500,
      mints: {},
      rpc: { [DEVNET]: 'http://127.0.0.1:8899' },
      sol_per_day_lamports: 50_000_000,
      mint_caps: {},
      priority_fee: 'auto',
    });
    expect(policy.caps).toEqual({});
    expect(policy.payout_wallets).toEqual([PAYOUT]);
  });

  it('refuses what it cannot be sure of', () => {
    const bad: unknown[] = [
      { v: 2 },
      {},
      { v: 1, cap: {} },
      { v: 1, caps: { per_tx_usdc: 25 } },
      { v: 1, caps: { per_tx_usdc: '0.0000001' } },
      { v: 1, caps: { per_tx_usdc: '200', per_day_usdc: '100' } },
      { v: 1, budget: { per_tx_usdc: '1' } },
      { v: 1, solana: { unlisted_leg_bps: 10_001 } },
      { v: 1, solana: { sol_cap_lamports: -1 } },
      { v: 1, solana: { mints: { 'eip155:8453': [PAYOUT] } } },
      { v: 1, payout_wallets: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'] },
      {
        v: 1,
        x402: {
          origins: [
            {
              origin: 'https://a.example/path',
              network: DEVNET,
              pay_to: PAYOUT,
              fee_payer: PAYOUT,
            },
          ],
        },
      },
      { v: 1, relays: [{ origin: 'http://relay.example', fee_payer: PAYOUT, fee_to: PAYOUT }] },
      { v: 1, texts: { allow_effects: ['anything'] } },
      // rails.publishers: an id that is not the origin's hostname, a path, http off loopback, a
      // built-in publisher, a publisher twice, a key that is no address.
      { v: 1, rails: { publishers: [{ id: 'other.example', origin: 'https://pub.example' }] } },
      { v: 1, rails: { publishers: [{ id: 'pub.example', origin: 'https://pub.example/x' }] } },
      { v: 1, rails: { publishers: [{ id: 'pub.example', origin: 'http://pub.example' }] } },
      { v: 1, rails: { publishers: [{ id: 'make.fun', origin: 'https://make.fun' }] } },
      {
        v: 1,
        rails: {
          publishers: [
            { id: 'pub.example', origin: 'https://pub.example' },
            { id: 'pub.example', origin: 'https://pub.example:8443' },
          ],
        },
      },
      {
        v: 1,
        rails: {
          publishers: [{ id: 'pub.example', origin: 'https://pub.example', keys: ['0x1'] }],
        },
      },
      { v: 1, rails: { publishers: [], accept: ['make.fun'] } },
      { v: 1, rails: { accept: [`make.fun@0#${DIGEST_A}`] } },
      { v: 1, rails: { accept: [`make.fun@2#${DIGEST_A.toUpperCase()}`] } },
      // A first-16 digest, one short of the whole sha256, and one over it.
      { v: 1, rails: { accept: [`make.fun@2#${DIGEST_A.slice(0, 16)}`] } },
      { v: 1, rails: { accept: [`make.fun@2#${DIGEST_A.slice(0, 63)}`] } },
      { v: 1, rails: { accept: [`make.fun@2#${DIGEST_A}0`] } },
      { v: 1, rails: { accept: ['make.fun@2#'] } },
      { v: 1, rails: { trust: [] } },
    ];
    for (const json of bad) {
      expect(
        code(() => parsePolicy(json, 'here')),
        JSON.stringify(json),
      ).toBe('POLICY_INVALID');
    }
  });

  it('takes https origins, and http on loopback', () => {
    const policy = parsePolicy(
      {
        v: 1,
        x402: {
          origins: [
            { origin: 'https://pay.example', network: DEVNET, pay_to: PAYOUT, fee_payer: PAYOUT },
          ],
        },
        relays: [{ origin: 'http://127.0.0.1:4021', fee_payer: PAYOUT, fee_to: PAYOUT }],
      },
      'here',
    );
    expect(policy.x402.origins[0]?.origin).toBe('https://pay.example');
    expect(policy.relays[0]?.origin).toBe('http://127.0.0.1:4021');
  });

  it('takes the publishers the owner lists and the widenings the owner accepts', () => {
    const policy = parsePolicy(
      {
        v: 1,
        rails: {
          publishers: [
            { id: 'pub.example', origin: 'https://pub.example', keys: [PAYOUT] },
            { id: '127.0.0.1', origin: 'http://127.0.0.1:43601' },
          ],
          accept: [`make.fun@3#${DIGEST_A}`, `pub.example@12#${DIGEST_B}`],
        },
      },
      'here',
    );
    expect(policy.rails).toEqual({
      publishers: [
        { id: 'pub.example', origin: 'https://pub.example', keys: [PAYOUT] },
        { id: '127.0.0.1', origin: 'http://127.0.0.1:43601' },
      ],
      accept: [`make.fun@3#${DIGEST_A}`, `pub.example@12#${DIGEST_B}`],
    });
  });

  it('refuses a rails.accept entry with no digest, naming the form status prints, that the owner takes it out by editing the file, and repeating no entry', () => {
    let refused: unknown;
    try {
      parsePolicy({ v: 1, rails: { accept: [`make.fun@3#${DIGEST_A}`, 'make.fun@2'] } }, 'here');
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: 'POLICY_INVALID' });
    const why = (refused as Error).message;
    expect(why).toContain(
      "rails.accept.1: expected <rails id>@<version>#<digest>, exactly as the wallet's status " +
        `prints it beside a held rails update (as example.com@2#${EXAMPLE_DIGEST})`,
    );
    expect(why).toContain('the digest is the sha256 of the file as it came');
    expect(why).toContain(
      'an entry without it accepts nothing. The policy file does not load while it holds this ' +
        'entry, so no command of the wallet changes it: its owner takes the entry out by editing ' +
        'the file, and status then prints, beside the held update, the entry to list in its place',
    );
    expect(why).not.toContain('taken out');
    expect(why).not.toContain('rails.accept.0');
    expect(why).not.toContain('make.fun@');
  });
});

describe('loadPolicy', () => {
  it('with no file and no budget: no USDC limit, and no operator budget', () => {
    const policy = loadPolicy(home, {}, 'operator');
    expect(policy).toMatchObject({
      path: join(home, 'policy.json'),
      exists: false,
      file: defaultPolicy(),
      caps: { perTxUsdc: null, perDayUsdc: null },
      capsFrom: 'none',
      capsSetBy: [],
      narrowedBy: [],
      limitsSetBy: {
        perTx: { setBy: [], narrowedBy: null },
        perDay: { setBy: [], narrowedBy: null },
      },
      operator: null,
    });
    expect(policy.operatorNeeds).toContain('AGENTPAY_BUDGET_PER_CALL and AGENTPAY_BUDGET_PER_DAY');
    expect(policy.operatorNeeds).toContain(
      `budget.per_tx_usdc and budget.per_day_usdc in ${policy.path}`,
    );
  });

  it('with no file the budget variables are the caps, as today', () => {
    const policy = loadPolicy(
      home,
      { AGENTPAY_BUDGET_PER_CALL: '$50', AGENTPAY_BUDGET_PER_DAY: '500' },
      'operator',
    );
    expect(policy.caps).toEqual({ perTxUsdc: 50n * USDC, perDayUsdc: 500n * USDC });
    expect(policy.capsFrom).toBe('budget');
    expect(policy.capsSetBy).toEqual(['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY']);
    expect(policy.operator).toEqual({
      perTxUsdc: 50n * USDC,
      perDayUsdc: 500n * USDC,
      from: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
    });
    expect(policy.operatorNeeds).toBeNull();
  });

  it('an env budget above the file caps does not widen them', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '10', per_day_usdc: '40' } });
    const policy = loadPolicy(
      home,
      { AGENTPAY_BUDGET_PER_CALL: '50', AGENTPAY_BUDGET_PER_DAY: '500' },
      'operator',
    );
    expect(policy.exists).toBe(true);
    expect(policy.caps).toEqual({ perTxUsdc: 10n * USDC, perDayUsdc: 40n * USDC });
    expect(policy.capsFrom).toBe('file');
    expect(policy.capsSetBy).toEqual([`caps in ${policyPath(home)}`]);
    expect(policy.narrowedBy).toEqual([]);
    // It is the operator's budget, held inside the caps.
    expect(policy.operator).toMatchObject({ perTxUsdc: 10n * USDC, perDayUsdc: 40n * USDC });
    expect(toGatePolicy(policy)).toMatchObject({
      per_tx_usdc: 10n * USDC,
      per_day_usdc: 40n * USDC,
    });
  });

  it('an env budget below the file caps narrows them', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '25', per_day_usdc: '100' } });
    const policy = loadPolicy(
      home,
      { AGENTPAY_BUDGET_PER_CALL: '0.05', AGENTPAY_BUDGET_PER_DAY: '0.25' },
      'operator',
    );
    expect(policy.caps).toEqual({ perTxUsdc: 50_000n, perDayUsdc: 250_000n });
    expect(policy.narrowedBy).toEqual(['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY']);
  });

  it('one budget variable narrows its cap and sets no operator budget, naming the other', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '25', per_day_usdc: '100' } });
    const policy = loadPolicy(home, { AGENTPAY_BUDGET_PER_CALL: '5' }, 'operator');
    expect(policy.caps).toEqual({ perTxUsdc: 5n * USDC, perDayUsdc: 100n * USDC });
    expect(policy.operator).toBeNull();
    expect(policy.operatorNeeds).toMatch(/^AGENTPAY_BUDGET_PER_DAY is not set/);
  });

  it('a per-day variable below the per-transaction cap holds that cap to it', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '25' } });
    const policy = loadPolicy(home, { AGENTPAY_BUDGET_PER_DAY: '10' }, 'operator');
    expect(policy.caps).toEqual({ perTxUsdc: 10n * USDC, perDayUsdc: 10n * USDC });
    // With no per-transaction limit written, there is none to hold: the day alone stands.
    rmSync(policyPath(home));
    expect(loadPolicy(home, { AGENTPAY_BUDGET_PER_DAY: '10' }, 'operator').caps).toEqual({
      perTxUsdc: null,
      perDayUsdc: 10n * USDC,
    });
  });

  it('the file budget is an operator budget, narrowed by the variables', () => {
    writePolicy({ v: 1, budget: { per_tx_usdc: '2', per_day_usdc: '20' } });
    expect(loadPolicy(home, {}, 'operator').operator).toEqual({
      perTxUsdc: 2n * USDC,
      perDayUsdc: 20n * USDC,
      from: [`budget in ${policyPath(home)}`],
    });
    const both = loadPolicy(
      home,
      { AGENTPAY_BUDGET_PER_CALL: '1', AGENTPAY_BUDGET_PER_DAY: '50' },
      'operator',
    );
    expect(both.operator).toMatchObject({ perTxUsdc: 1n * USDC, perDayUsdc: 20n * USDC });
  });

  it('refuses a malformed variable and a per-call above the per-day', () => {
    expect(code(() => loadPolicy(home, { AGENTPAY_BUDGET_PER_CALL: 'lots' }))).toBe('CONFIG');
    expect(
      code(() => loadPolicy(home, { AGENTPAY_BUDGET_PER_CALL: '2', AGENTPAY_BUDGET_PER_DAY: '1' })),
    ).toBe('CONFIG');
  });

  it('refuses a broken file instead of falling back to the defaults', () => {
    writeFileSync(policyPath(home), '{"v":1,', { mode: 0o600 });
    expect(code(() => loadPolicy(home, {}))).toBe('POLICY_INVALID');
    writePolicy({ v: 1, caps: { per_tx_usdc: 'many' } });
    expect(() => loadPolicy(home, {})).toThrow(policyPath(home));
  });
});

describe('toGatePolicy', () => {
  it("gives the gate the file's Solana slice in code units", () => {
    writePolicy({
      v: 1,
      payout_wallets: [PAYOUT],
      send_to: [PAYOUT],
      solana: { mints: { [DEVNET]: [PAYOUT] } },
      texts: { allow_effects: ['delegation'] },
    });
    const gate = toGatePolicy(loadPolicy(home, {}));
    expect(gate).toEqual({
      self_fee_lamports_per_day: null,
      sol_cap_lamports: 10_000_000n,
      unlisted_leg_bps: 2_500,
      mints: { [DEVNET]: [PAYOUT] },
      payout_wallets: [PAYOUT],
      x402: { origins: [], unlisted_per_day_usdc: 0n },
      relays: [],
      send_to: [PAYOUT],
      text_allow_effects: ['delegation'],
      per_tx_usdc: null,
      per_day_usdc: null,
    });
    // What the owner writes, the gate gets as written.
    writePolicy({
      v: 1,
      caps: { per_tx_usdc: '25', per_day_usdc: '100' },
      solana: { self_fee_lamports_per_day: 100_000 },
    });
    expect(toGatePolicy(loadPolicy(home, {}))).toMatchObject({
      self_fee_lamports_per_day: 100_000n,
      per_tx_usdc: 25n * USDC,
      per_day_usdc: 100n * USDC,
    });
  });

  it('opens unlisted x402 origins only inside an operator budget', () => {
    expect(toGatePolicy(loadPolicy(home, {})).x402.unlisted_per_day_usdc).toBe(0n);
    const budget = { AGENTPAY_BUDGET_PER_CALL: '1', AGENTPAY_BUDGET_PER_DAY: '3' };
    const unlisted = (env: Record<string, string>) =>
      toGatePolicy(loadPolicy(home, env, 'operator')).x402.unlisted_per_day_usdc;
    expect(unlisted(budget)).toBe(3n * USDC);
    writePolicy({ v: 1, x402: { unlisted_per_day_usdc: '7' } });
    expect(unlisted({})).toBe(7n * USDC);
    expect(unlisted(budget)).toBe(3n * USDC);
  });
});

describe('ensurePolicy', () => {
  it('writes a file naming no caps once, owner-only, and keeps a file already there', () => {
    expect(ensurePolicy(home)).toBe(true);
    const path = policyPath(home);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    expect(JSON.parse(DEFAULT_POLICY_TEXT)).toEqual({ v: 1 });
    expect(loadPolicy(home, {}).caps).toEqual({ perTxUsdc: null, perDayUsdc: null });
    expect(parsePolicy(JSON.parse(readFileSync(path, 'utf8')), path)).toEqual(defaultPolicy());
    // A second call never adds caps to the file already there.
    expect(ensurePolicy(home)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    const edited: PolicyFile = { ...defaultPolicy(), send_to: [PAYOUT] };
    writeFileSync(path, formatPolicy(edited));
    expect(ensurePolicy(home)).toBe(false);
    expect(loadPolicy(home, {}).file.send_to).toEqual([PAYOUT]);
  });
});

describe('the file wallet new writes never clips a budget the operator set', () => {
  const big = { AGENTPAY_BUDGET_PER_CALL: '250', AGENTPAY_BUDGET_PER_DAY: '1000' };

  it('a file that names caps: the variables only narrow them', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '30', per_day_usdc: '300' } });
    const above = loadPolicy(home, big, 'operator');
    expect(above.caps).toEqual({ perTxUsdc: 30n * USDC, perDayUsdc: 300n * USDC });
    expect(above).toMatchObject({ capsFrom: 'file', narrowedBy: [] });
    const below = loadPolicy(home, { AGENTPAY_BUDGET_PER_DAY: '20' }, 'operator');
    expect(below.caps).toEqual({ perTxUsdc: 20n * USDC, perDayUsdc: 20n * USDC });
    expect(below).toMatchObject({ capsFrom: 'file', narrowedBy: ['AGENTPAY_BUDGET_PER_DAY'] });
  });

  it('the file wallet new writes names no caps: the variables are the caps', () => {
    expect(ensurePolicy(home)).toBe(true);
    const policy = loadPolicy(home, big, 'operator');
    expect(policy.exists).toBe(true);
    expect(policy.caps).toEqual({ perTxUsdc: 250n * USDC, perDayUsdc: 1000n * USDC });
    expect(policy).toMatchObject({
      capsFrom: 'budget',
      capsSetBy: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
      narrowedBy: [],
      operator: { perTxUsdc: 250n * USDC, perDayUsdc: 1000n * USDC },
    });
    expect(toGatePolicy(policy)).toMatchObject({
      per_tx_usdc: 250n * USDC,
      per_day_usdc: 1000n * USDC,
    });
  });

  it("a file naming no caps but a budget: the budget is the caps, the variables' lower where both are", () => {
    writePolicy({ v: 1, budget: { per_tx_usdc: '40', per_day_usdc: '400' } });
    const policy = loadPolicy(home, { AGENTPAY_BUDGET_PER_CALL: '30' }, 'operator');
    expect(policy.caps).toEqual({ perTxUsdc: 30n * USDC, perDayUsdc: 400n * USDC });
    expect(policy).toMatchObject({
      capsFrom: 'budget',
      capsSetBy: ['AGENTPAY_BUDGET_PER_CALL', `budget in ${policyPath(home)}`],
    });
  });

  it('nobody set a number: no limit, and no operator budget', () => {
    expect(ensurePolicy(home)).toBe(true);
    const policy = loadPolicy(home, {}, 'operator');
    expect(policy.caps).toEqual({ perTxUsdc: null, perDayUsdc: null });
    expect(policy).toMatchObject({ capsFrom: 'none', capsSetBy: [], operator: null });
    expect(policy.operatorNeeds).toContain('AGENTPAY_BUDGET_PER_CALL and AGENTPAY_BUDGET_PER_DAY');
  });
});

describe('a loopback site the owner lists may stand in for a built-in publisher', () => {
  function message(task: () => unknown): string {
    try {
      task();
    } catch (error) {
      expect(error).toBeInstanceOf(WalletError);
      expect((error as WalletError).code).toBe('POLICY_INVALID');
      return (error as WalletError).message;
    }
    throw new Error('expected a WalletError');
  }

  it('takes stands_in_for on a loopback entry, any port, naming a built-in publisher', () => {
    const publishers = [
      { id: '127.0.0.1', origin: 'http://127.0.0.1:43601', stands_in_for: 'make.fun' },
      { id: '[::1]', origin: 'http://[::1]:8080', stands_in_for: 'dev.make.fun' },
      { id: 'localhost', origin: 'http://localhost', stands_in_for: 'make.fun' },
    ];
    writePolicy({ v: 1, rails: { publishers } });
    expect(loadPolicy(home, {}).file.rails.publishers).toEqual(publishers);
    // `policy show` prints the file as it is in force, the field on the entry.
    expect(JSON.parse(formatPolicy(loadPolicy(home, {}).file)).rails.publishers).toEqual(
      publishers,
    );
  });

  it('refuses the file, naming the entry, when the entry is not loopback or names no built-in', () => {
    const cases: [publisher: Record<string, unknown>, says: string][] = [
      [
        { id: 'pub.example', origin: 'https://pub.example', stands_in_for: 'make.fun' },
        'the entry pub.example is not on a loopback origin',
      ],
      [
        { id: 'shop.make.fun', origin: 'https://shop.make.fun', stands_in_for: 'make.fun' },
        'the entry shop.make.fun is not on a loopback origin',
      ],
      [
        { id: 'localhost', origin: 'https://localhost:8443', stands_in_for: 'make.fun' },
        'the entry localhost is not on a loopback origin',
      ],
      [
        { id: '127.0.0.1', origin: 'http://127.0.0.1:43601', stands_in_for: 'pub.example' },
        'the entry 127.0.0.1 names no publisher agentpay ships: expected one of make.fun, dev.make.fun',
      ],
      [
        { id: '127.0.0.1', origin: 'http://127.0.0.1:43601', stands_in_for: '127.0.0.1' },
        'the entry 127.0.0.1 names no publisher agentpay ships',
      ],
    ];
    for (const [publisher, says] of cases) {
      writePolicy({
        v: 1,
        rails: {
          publishers: [{ id: 'other.example', origin: 'https://other.example' }, publisher],
        },
      });
      const why = message(() => loadPolicy(home, {}));
      expect(why, says).toContain(policyPath(home));
      expect(why, says).toContain(`rails.publishers.1.stands_in_for: ${says}`);
    }
    // A built-in itself is never listed, stand-in or not.
    expect(
      code(() =>
        parsePolicy(
          {
            v: 1,
            rails: {
              publishers: [
                { id: 'make.fun', origin: 'https://make.fun', stands_in_for: 'make.fun' },
              ],
            },
          },
          'here',
        ),
      ),
    ).toBe('POLICY_INVALID');
  });
});

describe('a cap counts what it names: the daily SOL cap and the caps on other mints', () => {
  const MINT = 'So11111111111111111111111111111111111111112';

  it('takes sol_per_day_lamports and mint_caps in base units, and refuses what does not fit', () => {
    const policy = parsePolicy(
      {
        v: 1,
        solana: {
          sol_per_day_lamports: 0,
          mint_caps: { [DEVNET]: { [MINT]: { per_tx: '1500000000', per_day: '9000000000' } } },
        },
      },
      'here',
    );
    expect(policy.solana.sol_per_day_lamports).toBe(0);
    expect(policy.solana.mint_caps).toEqual({
      [DEVNET]: { [MINT]: { per_tx: '1500000000', per_day: '9000000000' } },
    });
    const bad: unknown[] = [
      { v: 1, solana: { sol_per_day_lamports: -1 } },
      { v: 1, solana: { sol_per_day_lamports: 1.5 } },
      { v: 1, solana: { mint_caps: { 'eip155:8453': { [MINT]: { per_tx: '1', per_day: '1' } } } } },
      { v: 1, solana: { mint_caps: { [DEVNET]: { '0x0': { per_tx: '1', per_day: '1' } } } } },
      { v: 1, solana: { mint_caps: { [DEVNET]: { [MINT]: { per_tx: 1, per_day: '1' } } } } },
      { v: 1, solana: { mint_caps: { [DEVNET]: { [MINT]: { per_tx: '1.5', per_day: '2' } } } } },
      { v: 1, solana: { mint_caps: { [DEVNET]: { [MINT]: { per_tx: '2', per_day: '1' } } } } },
      { v: 1, solana: { mint_caps: { [DEVNET]: { [MINT]: { per_tx: '1' } } } } },
    ];
    for (const json of bad) {
      expect(() => parsePolicy(json, 'here'), JSON.stringify(json)).toThrow(WalletError);
    }
  });

  it('gives the gate the mint caps in code units, and leaves them out when there are none', () => {
    expect('mint_caps' in toGatePolicy(loadPolicy(home, {}))).toBe(false);
    writePolicy({ v: 1, solana: { mint_caps: { [DEVNET]: {} } } });
    expect('mint_caps' in toGatePolicy(loadPolicy(home, {}))).toBe(false);
    writePolicy({
      v: 1,
      solana: { mint_caps: { [DEVNET]: { [MINT]: { per_tx: '5', per_day: '9' } } } },
    });
    const loaded = loadPolicy(home, {});
    expect(toGatePolicy(loaded).mint_caps).toEqual({
      [DEVNET]: { [MINT]: { per_tx: 5n, per_day: 9n } },
    });
    // The window's caps for a chain, in its own option names; another chain has none.
    expect(mintCapsFor(loaded.file, DEVNET)).toEqual({ [MINT]: { perCall: 5n, perDay: 9n } });
    expect(mintCapsFor(loaded.file, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp')).toEqual({});
    // The SOL day is the window's, not the gate's: the gate's policy has no field for it.
    expect('sol_per_day_lamports' in toGatePolicy(loaded)).toBe(false);
  });
});

describe("on the CLI the caller's environment only narrows", () => {
  const high = { AGENTPAY_BUDGET_PER_CALL: '10000', AGENTPAY_BUDGET_PER_DAY: '10000' };
  const low = { AGENTPAY_BUDGET_PER_CALL: '2', AGENTPAY_BUDGET_PER_DAY: '5' };

  it('caller, the file wallet new writes: high variables only narrow no limit, and open nothing', () => {
    expect(ensurePolicy(home)).toBe(true);
    const caller = loadPolicy(home, high, 'caller');
    // Nobody wrote a limit, so the caller's variables are the only bound, and narrow only.
    expect(caller.caps).toEqual({ perTxUsdc: 10_000n * USDC, perDayUsdc: 10_000n * USDC });
    expect(caller).toMatchObject({
      capsFrom: 'none',
      capsSetBy: [],
      narrowedBy: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
    });
    expect(caller.operator).toBeNull();
    expect(loadPolicy(home, {}, 'caller').caps).toEqual({ perTxUsdc: null, perDayUsdc: null });
    expect(toGatePolicy(caller).x402.unlisted_per_day_usdc).toBe(0n);
    // The same variables as the operator's are the caps and its budget, as with no file at all.
    const operator = loadPolicy(home, high, 'operator');
    expect(operator.caps).toEqual({ perTxUsdc: 10_000n * USDC, perDayUsdc: 10_000n * USDC });
    expect(operator.operator).toMatchObject({ perTxUsdc: 10_000n * USDC });
  });

  it('a reader that does not say whose environment it holds reads it as the caller', () => {
    expect(loadPolicy(home, high)).toEqual(loadPolicy(home, high, 'caller'));
  });

  it('variables narrow where nothing set a limit, for the caller and the operator alike', () => {
    expect(ensurePolicy(home)).toBe(true);
    for (const owner of ['caller', 'operator'] as const) {
      expect(loadPolicy(home, low, owner).caps, owner).toEqual({
        perTxUsdc: 2n * USDC,
        perDayUsdc: 5n * USDC,
      });
    }
    expect(loadPolicy(home, low, 'caller')).toMatchObject({
      capsFrom: 'none',
      narrowedBy: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
      operator: null,
    });
    // One variable sets one limit alone.
    expect(loadPolicy(home, { AGENTPAY_BUDGET_PER_DAY: '10' }, 'caller').caps).toEqual({
      perTxUsdc: null,
      perDayUsdc: 10n * USDC,
    });
  });

  it('caller: a file that names caps keeps them, narrowed only', () => {
    writePolicy({ v: 1, caps: { per_tx_usdc: '30', per_day_usdc: '300' } });
    expect(loadPolicy(home, high, 'caller').caps).toEqual({
      perTxUsdc: 30n * USDC,
      perDayUsdc: 300n * USDC,
    });
    expect(loadPolicy(home, high, 'caller').operator).toBeNull();
    expect(loadPolicy(home, low, 'caller')).toMatchObject({
      caps: { perTxUsdc: 2n * USDC, perDayUsdc: 5n * USDC },
      capsFrom: 'file',
      narrowedBy: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
    });
  });

  it("caller: the file's budget is the only operator budget, and the variables narrow it", () => {
    writePolicy({ v: 1, budget: { per_tx_usdc: '40', per_day_usdc: '400' } });
    const wide = loadPolicy(home, high, 'caller');
    expect(wide.caps).toEqual({ perTxUsdc: 40n * USDC, perDayUsdc: 400n * USDC });
    expect(wide).toMatchObject({
      capsFrom: 'budget',
      capsSetBy: [`budget in ${policyPath(home)}`],
    });
    expect(wide.operator).toEqual({
      perTxUsdc: 40n * USDC,
      perDayUsdc: 400n * USDC,
      from: [`budget in ${policyPath(home)}`],
    });
    const narrow = loadPolicy(home, low, 'caller');
    expect(narrow.caps).toEqual({ perTxUsdc: 2n * USDC, perDayUsdc: 5n * USDC });
    expect(narrow.operator).toMatchObject({ perTxUsdc: 2n * USDC, perDayUsdc: 5n * USDC });
  });

  it("caller: what would open a payment names the owner's field, never a variable", () => {
    const needs = loadPolicy(home, high, 'caller').operatorNeeds ?? '';
    expect(needs).toContain(`budget.per_tx_usdc and budget.per_day_usdc in ${policyPath(home)}`);
    expect(needs).toContain('wallet owner');
    expect(needs).not.toContain('AGENTPAY_BUDGET');
    expect(needs).not.toContain('{');
  });

  it('a malformed variable is refused without its name or its value', () => {
    for (const env of [
      { AGENTPAY_BUDGET_PER_CALL: '{lots}' },
      { AGENTPAY_BUDGET_PER_CALL: '2', AGENTPAY_BUDGET_PER_DAY: '1' },
    ]) {
      for (const owner of ['caller', 'operator'] as const) {
        try {
          loadPolicy(home, env, owner);
          throw new Error('expected a refusal');
        } catch (error) {
          expect(error).toBeInstanceOf(WalletError);
          const { code: refused, message } = error as WalletError;
          expect(refused).toBe('CONFIG');
          expect(message).not.toContain('AGENTPAY_BUDGET');
          expect(message).not.toContain('{');
        }
      }
    }
  });

  it("takes the owner's rpc lists by CAIP-2 chain, and refuses what is not one", () => {
    const rpc = {
      [DEVNET]: ['https://rpc.example/devnet', 'http://127.0.0.1:8899'],
      'eip155:8453': ['https://base.example'],
    };
    writePolicy({ v: 1, rpc });
    expect(loadPolicy(home, {}).file.rpc).toEqual(rpc);
    expect(defaultPolicy().rpc).toBeUndefined();
    for (const bad of [
      { v: 1, rpc: { solana: ['https://rpc.example'] } },
      { v: 1, rpc: { [DEVNET]: [] } },
      { v: 1, rpc: { [DEVNET]: 'https://rpc.example' } },
      { v: 1, rpc: { [DEVNET]: ['file:///etc/passwd'] } },
      { v: 1, rpc: { 'eip155:0': ['https://base.example'] } },
    ]) {
      expect(
        code(() => parsePolicy(bad, 'here')),
        JSON.stringify(bad),
      ).toBe('POLICY_INVALID');
    }
  });

  it('priority_fee is auto by default, takes fixed, and refuses anything else', () => {
    const fixed = parsePolicy({ v: 1, solana: { priority_fee: 'fixed' } }, 'here');
    expect(fixed.solana.priority_fee).toBe('fixed');
    for (const bad of ['live', 1, null]) {
      expect(code(() => parsePolicy({ v: 1, solana: { priority_fee: bad } }, 'here'))).toBe(
        'POLICY_INVALID',
      );
    }
  });

  it('the first policy --rpc names: rpc[chain], and solana.rpc for a Solana chain', () => {
    const first = firstPolicyWithRpc(DEVNET, [' https://a.example/k?x=1 ', 'https://b.example']);
    expect(first).toEqual({
      v: 1,
      rpc: { [DEVNET]: ['https://a.example/k?x=1', 'https://b.example'] },
      solana: { rpc: { [DEVNET]: 'https://a.example/k?x=1' } },
    });
    expect(firstPolicyWithRpc('eip155:8453', ['https://base.example'])).toEqual({
      v: 1,
      rpc: { 'eip155:8453': ['https://base.example'] },
    });
    expect(code(() => firstPolicyWithRpc(DEVNET, []))).toBe('USAGE');
    expect(code(() => firstPolicyWithRpc(DEVNET, ['ftp://x.example']))).toBe('USAGE');
    expect(code(() => firstPolicyWithRpc('solana', ['https://a.example']))).toBe('USAGE');

    // Written only where there is no file; one already there is kept as it is.
    expect(ensurePolicy(home, first)).toBe(true);
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).toEqual(first);
    expect(statSync(policyPath(home)).mode & 0o777).toBe(0o600);
    expect(loadPolicy(home, {}).file.solana.rpc).toEqual({ [DEVNET]: 'https://a.example/k?x=1' });
    expect(ensurePolicy(home, firstPolicyWithRpc(DEVNET, ['https://c.example']))).toBe(false);
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).toEqual(first);
  });

  it("rpcListed: a URL in the chain's rpc list or its solana.rpc, compared as parsed", () => {
    writePolicy({
      v: 1,
      solana: { rpc: { [DEVNET]: 'https://own.example' } },
      rpc: { [DEVNET]: ['https://rpc.example/devnet'], 'eip155:8453': ['https://base.example'] },
    });
    const { file } = loadPolicy(home, {});
    expect(rpcListed(file, DEVNET, 'https://rpc.example/devnet')).toBe(true);
    expect(rpcListed(file, DEVNET, 'https://own.example/')).toBe(true);
    expect(rpcListed(file, 'eip155:8453', 'https://base.example/')).toBe(true);
    expect(rpcListed(file, DEVNET, 'https://base.example')).toBe(false);
    expect(rpcListed(file, DEVNET, 'https://rpc.example/devnet/other')).toBe(false);
    expect(rpcListed(file, DEVNET, 'not a url')).toBe(false);
  });
});
