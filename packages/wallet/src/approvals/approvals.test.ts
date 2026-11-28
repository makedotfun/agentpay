import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignMessageAnswer,
  SignMessageAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
} from '@agentpay/solana/contract';
import {
  type CompiledWire,
  compileWire,
  ENTRY_FEE_FUND,
  ENTRY_FEE_MEMO,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  legsTo,
  memoInstruction,
  PROXY_RAILS_ID,
  proxyRails,
  transferCheckedInstruction,
  X402_FIXTURE_ORIGIN,
  x402Payment,
  x402Quote,
} from '@agentpay/solana/fixtures';
import {
  MAKEFUN_ORIGIN,
  makefunKeys,
  makefunTexts,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { PinnedRails } from '@agentpay/solana/gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SignTransactionInput } from '../api.ts';
import { type ApprovalIntent, type ApprovalRecord, Approvals, intentId } from '../approvals.ts';
import { signMessage } from '../ops/sign-message.ts';
import { type SignTransactionContext, signTransaction } from '../ops/sign-transaction.ts';
import {
  addPayout,
  loadPolicy,
  policyPath,
  removePayout,
  setPolicy,
  toGatePolicy,
} from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { openLocalWalletService } from '../service.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/** A kit address, as the fixtures type them (the wallet package takes no kit dependency). */
type Address = FixtureKeys['wallet'];

const USDC = 1_000_000n;
const START = Date.parse('2026-11-24T12:00:00.000Z');

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-approvals-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  /** How many times an unlock source was asked to open a wallet. */
  opens: { count: number };
  address: string;
  keys: FixtureKeys;
  /** The approvals' clock, in ms: tests move it. */
  clock: { now: number };
  approvals: Approvals;
  spendFile: string;
}

let homes = 0;
/** A fresh `AGENTPAY_HOME` on the file tier (never the OS store) with a Solana wallet in use. */
async function freshHome(): Promise<Home> {
  const home = join(root, `agentpay-${homes++}`);
  const base = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const opens = { count: 0 };
  const unlock: VaultUnlock = {
    forSeal: () => base.forSeal(),
    forOpen: (kind) => {
      opens.count++;
      return base.forOpen(kind);
    },
  };
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const clock = { now: START };
  return {
    home,
    vault,
    opens,
    address: envelope.address,
    keys,
    clock,
    approvals: new Approvals({ home, now: () => new Date(clock.now) }),
    spendFile: join(home, 'wallets', 'mcp-spend.json'),
  };
}

function writePolicyFile(h: Home, json: object): void {
  writeFileSync(policyPath(h.home), JSON.stringify({ v: 1, ...json }), { mode: 0o600 });
}

function contextOf(h: Home, rails: readonly PinnedRails[], wire: CompiledWire, keys = h.keys) {
  return (async (): Promise<SignTransactionContext> => {
    const reader = fakeReader(await fixtureChain(keys, [wire]));
    return {
      vault: h.vault,
      rails: {
        pinnedRails: () => [...rails],
        ensureRails: async (origin) => {
          throw new Error(`no first use in these cases: --origin ${origin}`);
        },
      },
      policy: () => loadPolicy(h.home, {}),
      reader: () => reader,
      window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
      approvals: h.approvals,
    };
  })();
}

/**
 * An entry fee in the shape the example rails explain (the memo, `pot` to `potOwner`'s token
 * account, and the fixture's own 0.5 USDC to the fund), the wallet paying its own fee, on a fresh
 * blockhash: a fresh quote each call.
 */
async function entryFee(keys: FixtureKeys, potOwner: Address, pot: bigint): Promise<CompiledWire> {
  const legs = await legsTo(keys, [
    { owner: potOwner, amount: pot },
    { owner: keys.fund, amount: ENTRY_FEE_FUND },
  ]);
  return compileWire({
    version: 'legacy',
    feePayer: keys.wallet,
    instructions: [memoInstruction(ENTRY_FEE_MEMO), ...legs.map(transferCheckedInstruction)],
  });
}

async function signFee(h: Home, pot: bigint, potOwner: Address = h.keys.stranger) {
  const fee = await entryFee(h.keys, potOwner, pot);
  return signTransaction(await contextOf(h, [proxyRails(h.keys)], fee), {
    transaction: fee.wire,
    chain: h.keys.chain,
  });
}

async function signX402(h: Home, keys: FixtureKeys, amount = 1_500_000n) {
  const payment = await x402Payment(keys, { amount });
  const request: SignTransactionInput = {
    transaction: payment.wire,
    chain: keys.chain,
    quote: x402Quote(payment),
  };
  return signTransaction(await contextOf(h, [], payment, keys), request);
}

function signed<T extends SignTransactionAnswer | SignMessageAnswer>(answer: T | FailureAnswer): T {
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return answer as T;
}

/** A hold: exit 5 with its rule and an approval id the `why` names. */
function heldFor(answer: unknown, rule: string): string {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(5);
  expect(f.rule, f.why).toBe(rule);
  expect(f.approval_id).toMatch(/^ap_[0-9a-f]{16}$/);
  const id = f.approval_id as string;
  expect(f.why).toContain(`approval ${id}: the wallet's owner alone can grant it, in a terminal`);
  expect(f.why).not.toContain('agentpay approvals approve');
  return id;
}

function recordOf(h: Home, id: string): ApprovalRecord {
  return JSON.parse(readFileSync(join(h.home, 'approvals', `${id}.json`), 'utf8'));
}

function stateOf(h: Home, id: string) {
  const entry = h.approvals.list().find((e) => e.id === id);
  if (entry === undefined) throw new Error(`no approval ${id}`);
  return { state: entry.state, uses_left: entry.uses_left };
}

describe('approvals by intent: an unlisted destination', () => {
  it('records the hold, answers the same id for the same intent, and signs a fresh quote once approved', async () => {
    const h = await freshHome();
    const id = heldFor(await signFee(h, 4n * USDC + USDC / 2n), 'destination_needs_owner');
    expect(recordOf(h, id)).toEqual({
      v: 1,
      id,
      kind: 'transaction',
      rule: 'destination_needs_owner',
      rail: PROXY_RAILS_ID,
      counterparty: h.keys.stranger,
      mint: h.keys.mint,
      ceiling: '4500000',
      wallet: h.address,
      chain: h.keys.chain,
      created_at: new Date(START).toISOString(),
      why: expect.stringContaining('send_to'),
      status: 'held',
    });
    // The same intent held again (other bytes, a fresh blockhash): the same id, no second record.
    expect(heldFor(await signFee(h, 4n * USDC + USDC / 2n), 'destination_needs_owner')).toBe(id);
    expect(h.approvals.list()).toHaveLength(1);
    expect(h.opens.count).toBe(0);

    const approved = h.approvals.approve(id);
    expect(approved).toMatchObject({ state: 'approved', uses_left: 1 });
    expect(approved.approval).toMatchObject({
      ceiling: '4500000',
      uses: 1,
      expires_at: new Date(START + 15 * 60_000).toISOString(),
    });

    // A fresh quote inside the ceiling: signed, by the rail it was held on.
    const answer = signed<SignTransactionAnswer>(await signFee(h, 3n * USDC));
    SignTransactionAnswerSchema.parse(answer);
    expect(answer.rail).toBe(PROXY_RAILS_ID);
    expect(answer.effects.token_out.map((leg) => leg.amount).sort()).toEqual(
      ['3000000', ENTRY_FEE_FUND.toString()].sort(),
    );
    expect(h.opens.count).toBe(1);

    // Spent after one use: the next is held again, under a new id.
    expect(stateOf(h, id)).toEqual({ state: 'spent', uses_left: 0 });
    const next = heldFor(await signFee(h, 3n * USDC), 'destination_needs_owner');
    expect(next).not.toBe(id);
    expect(h.opens.count).toBe(1);
  });

  it('still holds a quote above the ceiling, and spends nothing for it', async () => {
    const h = await freshHome();
    const id = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    h.approvals.approve(id, { ceiling: 4n * USDC });
    const above = heldFor(await signFee(h, 5n * USDC), 'destination_needs_owner');
    expect(above).not.toBe(id);
    expect(recordOf(h, above).ceiling).toBe('5000000');
    expect(stateOf(h, id)).toEqual({ state: 'approved', uses_left: 1 });
    expect(h.opens.count).toBe(0);
    signed<SignTransactionAnswer>(await signFee(h, 4n * USDC));
    expect(stateOf(h, id)).toEqual({ state: 'spent', uses_left: 0 });
  });

  it('holds again once the approval expired', async () => {
    const h = await freshHome();
    const id = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    h.approvals.approve(id, { ttl: 60_000 });
    h.clock.now += 60_001;
    expect(stateOf(h, id)).toEqual({ state: 'expired', uses_left: 1 });
    const again = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    expect(again).not.toBe(id);
    expect(h.opens.count).toBe(0);
  });

  it('passes only the held rule: the caps still apply, and a use is spent only by a signature', async () => {
    const h = await freshHome();
    writePolicyFile(h, { caps: { per_tx_usdc: '3', per_day_usdc: '10' } });
    const id = heldFor(await signFee(h, 3n * USDC), 'destination_needs_owner');
    h.approvals.approve(id, { uses: 2 });
    const f = FailureAnswerSchema.parse(await signFee(h, 3n * USDC));
    expect(f.exit, f.why).toBe(7);
    expect(f.rule).toBe('over_budget');
    expect(stateOf(h, id)).toEqual({ state: 'approved', uses_left: 2 });
    expect(h.opens.count).toBe(0);
    // A pot to another unlisted owner is another intent: still held.
    heldFor(await signFee(h, 2n * USDC, h.keys.payee), 'destination_needs_owner');
    signed<SignTransactionAnswer>(await signFee(h, 2n * USDC));
    expect(stateOf(h, id)).toEqual({ state: 'approved', uses_left: 1 });
  });

  it('answers a denied intent with its id again, and never passes it', async () => {
    const h = await freshHome();
    const id = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    expect(h.approvals.deny(id)).toMatchObject({ state: 'denied', uses_left: null });
    expect(heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner')).toBe(id);
    expect(h.approvals.list()).toHaveLength(1);
    expect(h.opens.count).toBe(0);
  });

  it('refuses an id that is no approval, and options that do not fit', async () => {
    const h = await freshHome();
    expect(() => h.approvals.approve('ap_0000000000000000')).toThrow(/approvals list/);
    expect(() => h.approvals.deny('../policy')).toThrow(/approvals list/);
    const id = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    expect(() => h.approvals.approve(id, { uses: 0 })).toThrow(/uses/);
    expect(() => h.approvals.approve(id, { ttl: -1 })).toThrow(/ttl/);
    expect(stateOf(h, id).state).toBe('held');
  });
});

describe('approvals by intent: an x402 origin the policy does not list', () => {
  it('pins the origin with its payee and fee payer, and holds a changed key under a new id', async () => {
    const h = await freshHome();
    const { keys } = h;
    const id = heldFor(await signX402(h, keys), 'x402_origin_unlisted');
    expect(recordOf(h, id)).toMatchObject({
      kind: 'transaction',
      rule: 'x402_origin_unlisted',
      rail: null,
      counterparty: X402_FIXTURE_ORIGIN,
      pay_to: keys.payee,
      fee_payer: keys.sponsor,
      mint: keys.mint,
      ceiling: '1500000',
    });
    expect(h.opens.count).toBe(0);

    h.approvals.approve(id);
    const pin = {
      origin: X402_FIXTURE_ORIGIN,
      network: keys.chain,
      pay_to: keys.payee,
      fee_payer: keys.sponsor,
    };
    expect(loadPolicy(h.home, {}).file.x402.origins).toEqual([pin]);
    expect(recordOf(h, id).approval?.pinned).toEqual(pin);

    // A fresh quote from the origin, same keys: signed on the pinned origin.
    const answer = signed<SignTransactionAnswer>(await signX402(h, keys, 1_000_000n));
    expect(answer.rail).toBe(X402_FIXTURE_ORIGIN);
    expect(h.opens.count).toBe(1);

    // Another fee payer for the same origin: held again, as a new intent.
    const otherFeePayer = { ...keys, sponsor: keys.stranger };
    const feePayerHeld = heldFor(await signX402(h, otherFeePayer), 'x402_origin_unlisted');
    expect(feePayerHeld).not.toBe(id);
    expect(recordOf(h, feePayerHeld)).toMatchObject({
      counterparty: X402_FIXTURE_ORIGIN,
      pay_to: keys.payee,
      fee_payer: keys.stranger,
    });

    // Another payee for the same origin: held again too.
    const otherPayee = { ...keys, payee: freshAddress() };
    const payeeHeld = heldFor(await signX402(h, otherPayee), 'x402_origin_unlisted');
    expect([id, feePayerHeld]).not.toContain(payeeHeld);
    expect(recordOf(h, payeeHeld).pay_to).toBe(otherPayee.payee);
    expect(h.opens.count).toBe(1);

    // Approving the new fee payer pins it beside the first, and it signs.
    h.approvals.approve(feePayerHeld);
    expect(loadPolicy(h.home, {}).file.x402.origins).toEqual([
      pin,
      { ...pin, fee_payer: keys.stranger },
    ]);
    signed<SignTransactionAnswer>(await signX402(h, otherFeePayer));
  });
});

describe('approvals by intent: a held text', () => {
  it('records the effect and target, signs the text once approved, and spends the use', async () => {
    const h = await freshHome();
    const mk = await makefunKeys();
    const railsFile = (await testRails(mk)).file;
    const store = new RailsStore({
      home: h.home,
      fetch: async (url) =>
        new URL(String(url)).origin === MAKEFUN_ORIGIN
          ? new Response(railsFile)
          : new Response('not here', { status: 404 }),
      // Make.fun's key as this test's rails signer: the pin holds whatever key agentpay ships.
      builtins: shippedWith(mk.railsSigner.address),
    });
    await store.addRails(MAKEFUN_ORIGIN);
    const issuedAt = '2026-11-23T04:15:00.000Z';
    const texts = makefunTexts({
      wallet: h.address,
      other: mk.other.address,
      payout: mk.payout.address,
      issuedAt,
    });
    const ctx = {
      vault: h.vault,
      rails: store,
      policy: () => loadPolicy(h.home, {}),
      now: () => new Date(Date.parse(issuedAt) + 30_000),
      approvals: h.approvals,
    };
    const sign = () => signMessage(ctx, { bytes: textBytes(texts.merge), chain: 'solana' });

    const id = heldFor(await sign(), 'control_text');
    expect(recordOf(h, id)).toMatchObject({
      kind: 'text',
      rule: 'control_text',
      rail: 'make.fun',
      effect: 'merge',
      counterparty: MAKEFUN_ORIGIN,
      mint: null,
      ceiling: null,
      wallet: h.address,
    });
    expect(heldFor(await sign(), 'control_text')).toBe(id);
    expect(() => h.approvals.approve(id, { ceiling: 1n })).toThrow(/asks no amount/);
    expect(h.opens.count).toBe(0);

    h.approvals.approve(id);
    const answer = SignMessageAnswerSchema.parse(signed<SignMessageAnswer>(await sign()));
    expect(answer.recognised.effect).toBe('merge');
    expect(answer.signer).toBe(h.address);
    expect(h.opens.count).toBe(1);
    // The approval lifted nothing in the policy.
    expect(toGatePolicy(loadPolicy(h.home, {})).text_allow_effects).toEqual([]);

    expect(stateOf(h, id)).toEqual({ state: 'spent', uses_left: 0 });
    expect(heldFor(await sign(), 'control_text')).not.toBe(id);
    expect(h.opens.count).toBe(1);
  });
});

describe('approvals: uses', () => {
  it('lets only as many signatures through as the approval has uses, however they race', async () => {
    const h = await freshHome();
    const id = heldFor(await signFee(h, 4n * USDC), 'destination_needs_owner');
    h.approvals.approve(id, { uses: 2 });
    const spends = Array.from({ length: 5 }, () => h.approvals.spend(id));
    expect(spends.filter(Boolean)).toHaveLength(2);
    expect(stateOf(h, id)).toEqual({ state: 'spent', uses_left: 0 });
    // Approving again starts a new count.
    h.approvals.approve(id);
    expect(stateOf(h, id)).toEqual({ state: 'approved', uses_left: 1 });
  });
});

describe('policy writes', () => {
  it('sets a field, keeps what the file leaves out, and refuses a value the schema does not take', async () => {
    const h = await freshHome();
    expect(existsSync(policyPath(h.home))).toBe(false);
    setPolicy(h.home, 'solana.unlisted_leg_bps', 1000);
    expect(JSON.parse(readFileSync(policyPath(h.home), 'utf8'))).toEqual({
      v: 1,
      solana: { unlisted_leg_bps: 1000 },
    });
    // No `caps` written: the budget variables still set them, and with none there is no limit.
    expect(loadPolicy(h.home, {}).capsFrom).toBe('none');
    setPolicy(h.home, 'caps.per_tx_usdc', '5');
    expect(loadPolicy(h.home, {}).caps.perTxUsdc).toBe(5n * USDC);
    expect(() => setPolicy(h.home, 'caps.per_tx_usdc', 'lots')).toThrow(/caps\.per_tx_usdc/);
    expect(() => setPolicy(h.home, 'no_such_field', 1)).toThrow(/invalid/);
    expect(() => setPolicy(h.home, '__proto__.x', 1)).toThrow(/not a policy field/);
    expect(loadPolicy(h.home, {}).caps.perTxUsdc).toBe(5n * USDC);
    setPolicy(h.home, 'caps.per_tx_usdc', undefined);
    // Taken out, it is absent again: no per-payment limit, never a default number.
    expect(loadPolicy(h.home, {}).file.caps.per_tx_usdc).toBeUndefined();
    expect(loadPolicy(h.home, {}).caps.perTxUsdc).toBeNull();
  });

  it('adds and removes a payout wallet, once each', async () => {
    const h = await freshHome();
    const payout = h.keys.payee;
    expect(addPayout(h.home, payout)).toBe(true);
    expect(addPayout(h.home, payout)).toBe(false);
    expect(loadPolicy(h.home, {}).file.payout_wallets).toEqual([payout]);
    expect(() => addPayout(h.home, 'not-an-address')).toThrow(/payout_wallets/);
    expect(removePayout(h.home, payout)).toBe(true);
    expect(removePayout(h.home, payout)).toBe(false);
    expect(loadPolicy(h.home, {}).file.payout_wallets).toEqual([]);
  });
});

describe('approvals: ids by intent', () => {
  function intentOf(h: Home, ceiling: bigint | null = 4n * USDC): ApprovalIntent {
    return {
      kind: 'transaction',
      rule: 'destination_needs_owner',
      rail: PROXY_RAILS_ID,
      counterparty: h.keys.stranger,
      mint: h.keys.mint,
      ceiling,
      wallet: h.address,
      chain: h.keys.chain,
    };
  }

  it('names a new record by its intent, so two signs holding it at once write one file', async () => {
    const h = await freshHome();
    const intent = intentOf(h);
    const first = new Approvals({ home: h.home }).hold(intent, 'held');
    expect(first.id).toBe(intentId(intent));
    // A second writer that has not seen the first record lands on the same file and answers it.
    const racing = new Approvals({ home: h.home });
    (racing as unknown as { records(): ApprovalRecord[] }).records = () => [];
    expect(racing.hold(intent, 'held').id).toBe(first.id);
    expect(readdirSync(join(h.home, 'approvals')).filter((f) => f.endsWith('.json'))).toEqual([
      `${first.id}.json`,
    ]);
    // The same intent in another home has the same id; another ceiling, another.
    const other = await freshHome();
    expect(intentId({ ...intent })).toBe(first.id);
    expect(intentId(intentOf(h, 5n * USDC))).not.toBe(first.id);
    expect(other.approvals.list()).toEqual([]);
  });

  it('gives the next record of an intent whose approval was spent the next id', async () => {
    const h = await freshHome();
    const intent = intentOf(h);
    const id = h.approvals.hold(intent, 'held').id;
    h.approvals.approve(id);
    expect(h.approvals.spend(id)).toBe(true);
    const next = h.approvals.hold(intent, 'held again').id;
    expect(next).toBe(intentId(intent, 1));
    expect(h.approvals.hold(intent, 'held again').id).toBe(next);
  });
});

describe("approvals through the service: the owner's act", () => {
  async function serviceOf(h: Home) {
    const id = h.approvals.hold(
      {
        kind: 'transaction',
        rule: 'destination_needs_owner',
        rail: PROXY_RAILS_ID,
        counterparty: h.keys.stranger,
        mint: h.keys.mint,
        ceiling: 4n * USDC,
        wallet: h.address,
        chain: h.keys.chain,
      },
      'held for the owner',
    ).id;
    const service = openLocalWalletService({
      env: { AGENTPAY_HOME: h.home, AGENTPAY_UNLOCK: 'file' },
      envOwner: 'caller',
      userHome,
      keyring: async () => {
        throw new Error('the OS store is never asked in these tests');
      },
      now: () => new Date(h.clock.now),
    });
    return { id, service };
  }

  it('approves only at an interactive terminal, with the id typed back', async () => {
    const h = await freshHome();
    const { id, service } = await serviceOf(h);
    const prompts: string[] = [];
    const terminal = (typed: string) => ({
      interactive: true,
      ask: async (prompt: string) => {
        prompts.push(prompt);
        return typed;
      },
    });
    const none = FailureAnswerSchema.parse(
      await service.approvalsApprove({ id, confirm: { interactive: false, ask: async () => id } }),
    );
    expect(none.exit).toBe(2);
    expect(none.why).toContain('interactive terminal');
    expect(none.why).not.toContain(id);
    const wrong = FailureAnswerSchema.parse(
      await service.approvalsApprove({ id, confirm: terminal('ap_0000000000000000') }),
    );
    expect(wrong.exit).toBe(2);
    expect(wrong.why).not.toContain('ap_0000000000000000');
    const ceiling = FailureAnswerSchema.parse(
      await service.approvalsApprove({ id, ceiling: '1.5', confirm: terminal(id) }),
    );
    expect(ceiling.exit).toBe(2);
    expect(ceiling.why).not.toContain('1.5');
    expect(stateOf(h, id).state).toBe('held');

    const approved = await service.approvalsApprove({
      id,
      ceiling: '3000000',
      uses: 2,
      confirm: terminal(` ${id}\n`),
    });
    if (!approved.ok) throw new Error(approved.why);
    expect(approved.approval).toMatchObject({ id, state: 'approved', uses_left: 2 });
    expect(approved.approval.approval?.ceiling).toBe('3000000');
    expect(prompts.at(-1)).toContain('held for the owner');

    const listed = await service.approvalsList();
    expect(listed.ok && listed.approvals.map((a) => a.id)).toEqual([id]);
    const denied = await service.approvalsDeny({ id });
    expect(denied.ok && denied.approval.state).toBe('denied');
  });
});
