import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  verify as nodeVerify,
  randomBytes,
} from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  ENTRY_FEE_FUND,
  ENTRY_FEE_POT,
  entryFeeNarrowing,
  type FixtureKeyOptions,
  type FixtureKeys,
  type FixtureWire,
  fakeLapseReader,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  fixturePolicy,
  freshAddress,
  type GateCase,
  moreCases,
  PROXY_RAILS_ID,
  proxyCases,
  proxyEntryFee,
  proxyRails,
  X402_FIXTURE_ORIGIN,
  x402Payment,
  x402Quote,
} from '@agentpay/solana/fixtures';
import {
  claimClearance,
  claimLookupTable,
  FIRST_CLAIM_RENT,
  lookupTableRentAt,
  type MakefunKeys,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunWorld,
  submitProposal,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader, GatePolicy, PinnedRails } from '@agentpay/solana/gate';
import { base58Decode, base58Encode, encodingsOf, verify } from '@agentpay/solana/keys';
import { ChainReadError, type LandingReader } from '@agentpay/solana/rpc';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SignTransactionInput } from '../api.ts';
import { Approvals } from '../approvals.ts';
import { formatEnvelope, vaultPath } from '../envelope.ts';
import { BLOCKHASH_VALID_BLOCKS, type LapseSweep } from '../lapse.ts';
import { loadPolicy, policyPath, toGatePolicy } from '../policy.ts';
import { openWalletService } from '../service.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import {
  quoteReachedGate,
  type SignTransactionContext,
  signTransaction,
} from './sign-transaction.ts';

const USDC = 1_000_000n;
const ENTRY_FEE = ENTRY_FEE_POT + ENTRY_FEE_FUND;
/** The fee of a legacy transaction with one signature and no priority fee. */
const ONE_SIGNATURE_FEE = 5_000n;

/** A fresh Ed25519 seed, its public key object and its ten encodings, through node only. */
function freshSolanaKey(): { seed: Uint8Array; publicKey: KeyObject; secrets: string[] } {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const raw = new Uint8Array(spki.subarray(spki.length - 32));
  return { seed, publicKey, secrets: encodingsOf(seed, raw).map((e) => e.text) };
}

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-sign-transaction-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Wallet {
  name: string;
  address: string;
  publicKey: KeyObject;
  secrets: string[];
}

interface Home {
  home: string;
  vault: Vault;
  /** How many times an unlock source was asked to open a wallet. */
  opens: { count: number };
  wallet: Wallet;
  /** The fixtures' keys, built for this home's wallet. */
  keys: FixtureKeys;
  spendFile: string;
  /** The spend window as the operation opens it, for reading what it counts. */
  window(): SpendWindow;
}

/**
 * The limits these cases count against, written by the owner: 25 USDC a payment, 100 a day and a
 * self-fee allowance of 100 000 lamports a day (the wallet sets none by default).
 */
const OWNER_LIMITS = {
  v: 1,
  caps: { per_tx_usdc: '25', per_day_usdc: '100' },
  solana: { self_fee_lamports_per_day: 100_000 },
};

let homes = 0;
/**
 * A fresh `AGENTPAY_HOME` on the file tier (never the OS store) with a Solana wallet in use, and
 * the owner's {@link OWNER_LIMITS} as its policy.
 */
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
  const key = freshSolanaKey();
  const envelope = await vault.seal({ name: 'solana', family: 'solana', key: key.seed });
  vault.use('solana');
  const wallet = {
    name: 'solana',
    address: envelope.address,
    publicKey: key.publicKey,
    secrets: key.secrets,
  };
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  writeFileSync(join(home, 'policy.json'), JSON.stringify(OWNER_LIMITS), { mode: 0o600 });
  return {
    home,
    vault,
    opens,
    wallet,
    keys,
    spendFile,
    window: () => {
      const loaded = loadPolicy(home, {});
      return new SpendWindow({
        perCall: loaded.caps.perTxUsdc,
        perDay: loaded.caps.perDayUsdc,
        selfFeeLamportsPerDay: toGatePolicy(loaded).self_fee_lamports_per_day,
        file: spendFile,
      });
    },
  };
}

/** USDC units as the policy file writes them. */
function usdcText(units: bigint): string {
  return `${units / USDC}.${(units % USDC).toString().padStart(6, '0')}`;
}

/**
 * Writes `policy` as the home's `policy.json`, and checks the wallet reads it back the same. A limit
 * that is null is left out of the file: no limit.
 */
function writePolicy(h: Home, policy: GatePolicy): void {
  const file = {
    v: 1,
    caps: {
      ...(policy.per_tx_usdc === null ? {} : { per_tx_usdc: usdcText(policy.per_tx_usdc) }),
      ...(policy.per_day_usdc === null ? {} : { per_day_usdc: usdcText(policy.per_day_usdc) }),
    },
    payout_wallets: policy.payout_wallets,
    solana: {
      ...(policy.self_fee_lamports_per_day === null
        ? {}
        : { self_fee_lamports_per_day: Number(policy.self_fee_lamports_per_day) }),
      sol_cap_lamports: Number(policy.sol_cap_lamports),
      unlisted_leg_bps: policy.unlisted_leg_bps,
      mints: policy.mints,
    },
    x402: {
      origins: policy.x402.origins,
      unlisted_per_day_usdc: usdcText(policy.x402.unlisted_per_day_usdc),
    },
    relays: policy.relays,
    send_to: policy.send_to,
    texts: { allow_effects: policy.text_allow_effects },
  };
  writeFileSync(join(h.home, 'policy.json'), JSON.stringify(file), { mode: 0o600 });
  expect(toGatePolicy(loadPolicy(h.home, {}))).toEqual(policy);
}

interface Setting {
  rails: readonly PinnedRails[];
  reader: ChainReader | (() => ChainReader);
  landing?: LandingReader;
  lapse?: LapseSweep;
}

function contextOf(h: Home, s: Setting): SignTransactionContext {
  return {
    vault: h.vault,
    rails: {
      pinnedRails: () => [...s.rails],
      ensureRails: async (origin) => {
        throw new Error(`no first use in these cases: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(h.home, {}),
    reader: typeof s.reader === 'function' ? s.reader : () => s.reader as ChainReader,
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
    ...(s.landing === undefined ? {} : { landing: () => s.landing as LandingReader }),
    ...(s.lapse === undefined ? {} : { lapse: () => s.lapse as LapseSweep }),
  };
}

/** A proxy case as `sign-transaction` gets it: its policy written, its rails and reader. */
function signCase(
  h: Home,
  c: GateCase,
  extra: Partial<SignTransactionInput> = {},
  setting: Partial<Setting> = {},
): ReturnType<typeof signTransaction> {
  writePolicy(h, c.context.policy);
  const expectation = c.context.narrowing?.expect;
  return signTransaction(
    contextOf(h, { rails: c.context.rails, reader: c.context.reader, ...setting }),
    {
      transaction: c.wire,
      chain: c.context.chain,
      ...(c.context.quote === undefined ? {} : { quote: c.context.quote }),
      ...(expectation === undefined ? {} : { expect: expectation }),
      ...extra,
    },
  );
}

/** The entry fees as Make.fun quotes them (the wallet pays its own fee), with a chain for them. */
async function entryFees(keys: FixtureKeys, count: number) {
  const fees: FixtureWire[] = [];
  for (let i = 0; i < count; i++) fees.push(await proxyEntryFee(keys, keys.escrow));
  return {
    fees,
    setting: { rails: [proxyRails(keys)], reader: fakeReader(await fixtureChain(keys, fees)) },
    expect: (await entryFeeNarrowing(keys)).expect,
  };
}

function signFee(
  h: Home,
  setting: Setting,
  fee: FixtureWire,
  extra: Partial<SignTransactionInput> = {},
): ReturnType<typeof signTransaction> {
  return signTransaction(contextOf(h, setting), {
    transaction: fee.wire,
    chain: SOLANA_MAINNET,
    ...extra,
  });
}

function signed(answer: SignTransactionAnswer | FailureAnswer): SignTransactionAnswer {
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return SignTransactionAnswerSchema.parse(answer);
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule, f.why).toBe(rule);
  return f;
}

/**
 * The answer's wire is the one that came with only this wallet's slot filled, and kit (through
 * `@agentpay/solana/keys`) and node both verify the signature over the message bytes.
 */
async function expectSignedWire(
  answer: SignTransactionAnswer,
  wire: string,
  wallet: Wallet,
  encoding: 'base64' | 'base58' = 'base64',
): Promise<void> {
  const before = decodeWire(wire, encoding);
  const after = decodeWire(answer.wire, encoding);
  expect(after.messageBytes).toEqual(before.messageBytes);
  expect(answer.message_sha256).toBe(before.messageSha256);
  expect(answer.signer).toBe(wallet.address);
  const signature = base58Decode(answer.signature);
  expect(signature).toHaveLength(64);
  expect(after.signers.map((slot) => slot.address)).toEqual(
    before.signers.map((slot) => slot.address),
  );
  for (const [i, slot] of after.signers.entries()) {
    expect(slot.signature).toEqual(
      slot.address === wallet.address ? signature : (before.signers[i]?.signature ?? null),
    );
  }
  expect(await verify(wallet.address, signature, before.messageBytes)).toBe(true);
  expect(nodeVerify(null, before.messageBytes, wallet.publicKey, signature)).toBe(true);
}

function expectNoKey(value: unknown, wallet: Wallet): void {
  const text = JSON.stringify(value);
  for (const secret of wallet.secrets) expect(text).not.toContain(secret);
}

function byName(cases: readonly GateCase[], part: string): GateCase {
  const found = cases.find((c) => c.name.includes(part));
  if (!found) throw new Error(`no case named like ${part}`);
  return found;
}

describe('signTransaction: the gate cases', () => {
  it('signs every allowed case, filling only its own slot, and counts what each sends', async () => {
    const h = await freshHome();
    const cases = [...(await proxyCases({ keys: h.keys })), ...(await moreCases({ keys: h.keys }))];
    const allowed = cases.filter((c) => c.want.exit === 0);
    expect(allowed.map((c) => c.name)).toHaveLength(4);
    let spent = 0n;
    for (const c of allowed) {
      const answer = signed(await signCase(h, c));
      await expectSignedWire(answer, c.wire, h.wallet);
      expect(answer.rail, c.name).toBe(c.want.rail);
      expect(answer.tier).toBe('encrypted-file');
      expect(answer.hijack_bound).toBe('balance');
      const out = answer.effects.token_out.reduce((sum, leg) => sum + BigInt(leg.amount), 0n);
      expect(out, c.name).toBe(c.want.usdcOut);
      spent += out;
      expectNoKey(answer, h.wallet);
    }
    expect(h.opens.count).toBe(allowed.length);
    expect(h.window().left()).toBe(100n * USDC - spent);
  });

  it("answers each refused case's exit and rule, and never opens the vault", async () => {
    const h = await freshHome();
    const cases = [...(await proxyCases({ keys: h.keys })), ...(await moreCases({ keys: h.keys }))];
    const refused = cases.filter((c) => c.want.exit !== 0);
    expect(refused.length).toBeGreaterThanOrEqual(11);
    for (const c of refused) {
      const f = failed(await signCase(h, c), c.want.exit, c.want.rule as string);
      expectNoKey(f, h.wallet);
    }
    expect(h.opens.count).toBe(0);
    expect(h.window().left()).toBe(100n * USDC);
  });

  it('answers the entry fee with its rails id, its legs and the fee it pays itself', async () => {
    const h = await freshHome();
    const c = byName(await proxyCases({ keys: h.keys }), 'as quoted');
    const answer = signed(await signCase(h, c));
    expect(answer.rail).toBe(PROXY_RAILS_ID);
    expect(answer.effects.fee_payer).toBe(h.wallet.address);
    expect(BigInt(answer.effects.lamports_out)).toBeGreaterThanOrEqual(ONE_SIGNATURE_FEE);
    expect(answer.effects.token_out.map((leg) => leg.amount).sort()).toEqual(
      [ENTRY_FEE_FUND.toString(), ENTRY_FEE_POT.toString()].sort(),
    );
    expect(h.window().left()).toBe(100n * USDC - ENTRY_FEE);
    expect(h.window().lamportsLeft()).toBe(100_000n - ONE_SIGNATURE_FEE);
  });

  it('reads and answers a base58 wire in base58', async () => {
    const h = await freshHome();
    const c = byName(await proxyCases({ keys: h.keys }), 'x402 exact');
    const base58 = base58Encode(new Uint8Array(Buffer.from(c.wire, 'base64')));
    const answer = signed(await signCase(h, c, { transaction: base58, encoding: 'base58' }));
    await expectSignedWire(answer, base58, h.wallet, 'base58');
  });
});

describe('signTransaction: the spend window', () => {
  it('counts the same message bytes once, however often they are signed', async () => {
    const h = await freshHome();
    const { fees, setting } = await entryFees(h.keys, 1);
    const fee = fees[0] as FixtureWire;
    const first = signed(await signFee(h, setting, fee));
    const again = signed(await signFee(h, setting, fee));
    expect(again.wire).toBe(first.wire);
    expect(h.window().left()).toBe(100n * USDC - ENTRY_FEE);
    expect(h.window().lamportsLeft()).toBe(100_000n - ONE_SIGNATURE_FEE);
    const ledger = JSON.parse(readFileSync(h.spendFile, 'utf8')) as { spends: unknown[] };
    expect(ledger.spends).toEqual([
      expect.objectContaining({ paymentId: `sol_${first.message_sha256}` }),
    ]);
  });

  it('stops a loop of fees under the per-transaction cap at the day cap, before any unlock', async () => {
    const h = await freshHome();
    writePolicy(h, {
      ...toGatePolicy(loadPolicy(h.home, {})),
      per_tx_usdc: 10n * USDC,
      per_day_usdc: 12n * USDC,
    });
    const { fees, setting } = await entryFees(h.keys, 3);
    const [a, b, c] = fees as [FixtureWire, FixtureWire, FixtureWire];
    signed(await signFee(h, setting, a));
    signed(await signFee(h, setting, b));
    const f = failed(await signFee(h, setting, c), 7, 'over_budget');
    expect(f.why).toContain('caps.per_day_usdc');
    expect(h.opens.count).toBe(2);
    expect(h.window().left()).toBe(12n * USDC - 2n * ENTRY_FEE);
    expectNoKey(f, h.wallet);
  });

  it('stops a loop of self-paid fees at self_fee_lamports_per_day', async () => {
    const h = await freshHome();
    writePolicy(h, {
      ...toGatePolicy(loadPolicy(h.home, {})),
      self_fee_lamports_per_day: 3n * ONE_SIGNATURE_FEE,
    });
    const { fees, setting } = await entryFees(h.keys, 4);
    for (const fee of fees.slice(0, 3)) signed(await signFee(h, setting, fee));
    const f = failed(await signFee(h, setting, fees[3] as FixtureWire), 7, 'self_fee_over_budget');
    expect(f.why).toContain('self_fee_lamports_per_day');
    expect(h.opens.count).toBe(3);
    expect(h.window().lamportsLeft()).toBe(0n);
    expect(h.window().left()).toBe(100n * USDC - 3n * ENTRY_FEE);
  });

  it('releases the reservation when the vault does not open (exit 3 locked)', async () => {
    const h = await freshHome();
    const { fees, setting } = await entryFees(h.keys, 1);
    rmSync(join(h.home, 'unlock'));
    const f = failed(await signFee(h, setting, fees[0] as FixtureWire), 3, 'locked');
    expect(f.why).toContain(join(h.home, 'unlock'));
    expect(h.opens.count).toBe(1);
    expect(h.window().left()).toBe(100n * USDC);
    expect(h.window().lamportsLeft()).toBe(100_000n);
  });

  it('answers anything unexpected past the gate as exit 1 with no detail, and releases', async () => {
    const h = await freshHome();
    const { fees, setting } = await entryFees(h.keys, 1);
    const ctx = contextOf(h, setting);
    const secret = h.wallet.secrets[0] as string;
    const answer = await signTransaction(
      {
        ...ctx,
        vault: {
          get: (name) => h.vault.get(name),
          active: (family) => h.vault.active(family),
          successorOf: (name) => h.vault.successorOf(name),
          open: async () => {
            throw new Error(`the key path broke near ${secret}`);
          },
        },
      },
      { transaction: (fees[0] as FixtureWire).wire, chain: 'solana' },
    );
    const f = failed(answer, 1, 'internal');
    expect(f.why).toBe('internal error');
    expectNoKey(f, h.wallet);
    expect(h.window().left()).toBe(100n * USDC);
  });

  describe('a self-paid transaction that can no longer land, proven against finality', () => {
    /**
     * A chain with its finality gap: `processed` ahead of `finalized`, a signature found once it is
     * in `found`. Each read is noted with its commitment.
     */
    function landingAt(heights: { processed: bigint; finalized: bigint }, found: Set<string>) {
      const calls: string[] = [];
      const landing: LandingReader = {
        async blockHeight(commitment = 'finalized') {
          calls.push(`blockHeight ${commitment}`);
          return heights[commitment];
        },
        async signaturesFound(signatures) {
          calls.push(`signaturesFound ${signatures.join(',')}`);
          return signatures.map((s) => found.has(s));
        },
      };
      return { landing, calls };
    }

    it('marks it with its signature and the processed height at signing plus 150', async () => {
      const h = await freshHome();
      const { fees, setting } = await entryFees(h.keys, 1);
      const { landing } = landingAt({ processed: 1_000n, finalized: 968n }, new Set());
      const answer = signed(await signFee(h, { ...setting, landing }, fees[0] as FixtureWire));
      const ledger = JSON.parse(readFileSync(h.spendFile, 'utf8')) as {
        spends: { signature?: string; lastValidBlockHeight?: string }[];
      };
      // The blockhash may be as new as the processed tip: never the finalized height plus 150.
      expect(ledger.spends).toEqual([
        expect.objectContaining({
          signature: answer.signature,
          lastValidBlockHeight: (1_000n + BLOCKHASH_VALID_BLOCKS).toString(),
        }),
      ]);
    });

    it('releases it only once the FINALIZED height passes that bound and the chain does not find it', async () => {
      const h = await freshHome();
      const { fees, setting } = await entryFees(h.keys, 3);
      const [lost, landed, next] = fees as [FixtureWire, FixtureWire, FixtureWire];
      const heights = { processed: 1_000n, finalized: 968n };
      const found = new Set<string>();
      const { landing, calls } = landingAt(heights, found);
      // The owner's complete finalized history of the wallet, which holds neither.
      const history = fakeLapseReader();
      const s = { ...setting, landing, lapse: { window: h.window(), reader: () => history } };
      const gone = signed(await signFee(h, s, lost));
      const kept = signed(await signFee(h, s, landed));
      found.add(kept.signature);
      expect(h.window().left()).toBe(100n * USDC - 2n * ENTRY_FEE);

      // The tip moved on, finality is 32 blocks behind and has not passed 1 150: nothing is asked
      // about `lost`. (Marked at the finalized height, 968 + 150, it would be released here.)
      heights.processed = 1_182n;
      heights.finalized = 1_000n + BLOCKHASH_VALID_BLOCKS;
      calls.length = 0;
      signed(await signFee(h, s, next));
      expect(calls.filter((c) => c.startsWith('signaturesFound'))).toEqual([]);
      expect(h.window().left()).toBe(100n * USDC - 3n * ENTRY_FEE);

      calls.length = 0;
      heights.finalized = 1_001n + BLOCKHASH_VALID_BLOCKS;
      signed(await signFee(h, s, next));
      const asked = calls.indexOf(`signaturesFound ${gone.signature},${kept.signature}`);
      expect(asked).toBeGreaterThan(calls.indexOf('blockHeight finalized'));
      expect(calls.indexOf('blockHeight finalized')).toBeGreaterThanOrEqual(0);
      // `lost` is released; `landed` was found and `next` counts once.
      expect(history.callsTo('history')).toHaveLength(1);
      expect(h.window().left()).toBe(100n * USDC - 2n * ENTRY_FEE);
      expect(h.window().lamportsLeft()).toBe(100_000n - 2n * ONE_SIGNATURE_FEE);
    });

    it('releases nothing on a finalized height below one read before', async () => {
      const h = await freshHome();
      const { fees, setting } = await entryFees(h.keys, 2);
      const [lost, next] = fees as [FixtureWire, FixtureWire];
      const heights = { processed: 1_000n, finalized: 2_000n };
      const { landing, calls } = landingAt(heights, new Set());
      // The owner's complete finalized history of the wallet, which does not hold `lost`,
      // so every proof a release asks for is there: only the height guard keeps `lost` counted.
      const history = fakeLapseReader();
      const s = { ...setting, landing, lapse: { window: h.window(), reader: () => history } };
      const gone = signed(await signFee(h, s, lost));
      // Another node, behind: it answers a finalized height lower than the one read before (2 000),
      // though past the bound `lost` is marked with (1 150).
      heights.processed = 3_000n;
      heights.finalized = 1_500n;
      calls.length = 0;
      signed(await signFee(h, s, next));
      expect(calls.filter((c) => c.startsWith('signaturesFound'))).toEqual([]);
      expect(history.callsTo('history')).toEqual([]);
      expect(h.window().left()).toBe(100n * USDC - 2n * ENTRY_FEE);
      expect(h.window().lamportsLeft()).toBe(100_000n - 2n * ONE_SIGNATURE_FEE);

      // The same setting once a finalized height above 2 000 is read: `lost` is released, so it was
      // the lower height alone that kept it.
      heights.finalized = 2_001n;
      calls.length = 0;
      signed(await signFee(h, s, next));
      expect(calls).toContain(`signaturesFound ${gone.signature}`);
      expect(history.callsTo('history')).toHaveLength(1);
      expect(h.window().left()).toBe(100n * USDC - ENTRY_FEE);
      expect(h.window().lamportsLeft()).toBe(100_000n - ONE_SIGNATURE_FEE);
    });

    it('never marks a transaction another key pays the fee of: its 24 h stands', async () => {
      const h = await freshHome();
      const c = byName(await proxyCases({ keys: h.keys }), 'x402 exact');
      const { landing, calls } = landingAt({ processed: 5_000n, finalized: 4_968n }, new Set());
      signed(await signCase(h, c, {}, { landing }));
      const ledger = JSON.parse(readFileSync(h.spendFile, 'utf8')) as {
        spends: Record<string, unknown>[];
      };
      expect(ledger.spends).toHaveLength(1);
      expect(ledger.spends[0]).not.toHaveProperty('signature');
      expect([...calls].sort()).toEqual(['blockHeight finalized', 'blockHeight processed']);
    });

    it('keeps counting when the landing reads fail', async () => {
      const h = await freshHome();
      const { fees, setting } = await entryFees(h.keys, 1);
      const landing: LandingReader = {
        blockHeight: async () => {
          throw new Error('rpc down');
        },
        signaturesFound: async () => {
          throw new Error('rpc down');
        },
      };
      signed(await signFee(h, { ...setting, landing }, fees[0] as FixtureWire));
      const ledger = JSON.parse(readFileSync(h.spendFile, 'utf8')) as {
        spends: Record<string, unknown>[];
      };
      expect(ledger.spends[0]).not.toHaveProperty('signature');
      expect(h.window().left()).toBe(100n * USDC - ENTRY_FEE);
    });
  });
});

describe('signTransaction: refusals around the gate', () => {
  it('names the policy field or pin that lifts a hold (exit 5)', async () => {
    const h = await freshHome();
    const cases = await proxyCases({ keys: h.keys });
    const elsewhere = failed(
      await signCase(h, byName(cases, 'sent elsewhere')),
      5,
      'destination_needs_owner',
    );
    expect(elsewhere.code).toBe('held');
    expect(elsewhere.why).toContain('send_to');
    expect(elsewhere.why).toContain(join(h.home, 'policy.json'));

    const x402 = byName(cases, 'x402 exact');
    const unpinned: GateCase = {
      ...x402,
      context: {
        ...x402.context,
        policy: { ...x402.context.policy, x402: { origins: [], unlisted_per_day_usdc: 0n } },
      },
    };
    const held = failed(await signCase(h, unpinned), 5, 'x402_origin_unlisted');
    expect(held.why).toContain(X402_FIXTURE_ORIGIN);
    expect(held.why).toContain('x402.origins');
    expect(held.why).toContain('budget.per_tx_usdc and budget.per_day_usdc');
    expect(held.why).not.toContain('AGENTPAY_BUDGET');
    expect(h.opens.count).toBe(0);
  });

  it('answers a reader error as exit 6 chain_read_failed', async () => {
    const h = await freshHome();
    const c = byName(await proxyCases({ keys: h.keys }), 'x402 exact');
    const built = c.built as FixtureWire;
    const reader = fakeReader({
      ...(await fixtureChain(h.keys, [built])),
      fail: {
        isBlockhashValid: new ChainReadError('timeout', 'isBlockhashValid', 'no answer in 3000 ms'),
      },
    });
    failed(await signCase(h, c, {}, { reader }), 6, 'chain_read_failed');
    const unset = () => {
      throw new ChainReadError('config', null, 'no RPC URL for solana:local');
    };
    const f = failed(await signCase(h, c, {}, { reader: unset }), 6, 'chain_read_failed');
    expect(f.why).toContain('no RPC URL');
    expect(h.opens.count).toBe(0);
  });

  it('narrows by --max-out, and refuses one that does not parse', async () => {
    const h = await freshHome();
    const { fees, setting, expect: expectation } = await entryFees(h.keys, 1);
    const fee = fees[0] as FixtureWire;
    failed(await signFee(h, setting, fee, { maxOut: '4.99' }), 4, 'assertion_mismatch');
    failed(await signFee(h, setting, fee, { maxOut: 'five' }), 2, 'usage');
    failed(
      await signFee(h, setting, fee, {
        ...(expectation === undefined ? {} : { expect: expectation }),
        expectMessageSha256: 'a'.repeat(64),
      }),
      2,
      'usage',
    );
    failed(await signFee(h, setting, fee, { expectMessageSha256: 'A'.repeat(64) }), 2, 'usage');
    failed(
      await signFee(h, setting, fee, { expectMessageSha256: '0'.repeat(64) }),
      4,
      'assertion_mismatch',
    );
    expect(h.opens.count).toBe(0);
    signed(await signFee(h, setting, fee, { maxOut: '5' }));
  });

  it('refuses a retired wallet with exit 3 naming when, and no wallet with exit 3', async () => {
    const h = await freshHome();
    const { fees, setting } = await entryFees(h.keys, 1);
    const retired = '2026-11-20T09:30:00.000Z';
    writeFileSync(
      vaultPath(h.home, h.wallet.name),
      formatEnvelope({ ...h.vault.get(h.wallet.name), retired }),
    );
    const f = failed(await signFee(h, setting, fees[0] as FixtureWire), 3, 'no_wallet');
    expect(f.why).toContain(retired);
    failed(await signFee(h, setting, fees[0] as FixtureWire, { wallet: 'nobody' }), 3, 'no_wallet');
    rmSync(join(h.home, 'wallets', 'active.solana'));
    const none = failed(await signFee(h, setting, fees[0] as FixtureWire), 3, 'no_wallet');
    expect(none.why).toContain('agentpay wallet new');
    expect(h.opens.count).toBe(0);
  });

  it('answers exit 2 for a chain that is not Solana, or an encoding it does not read', async () => {
    const h = await freshHome();
    const { fees, setting } = await entryFees(h.keys, 1);
    const fee = fees[0] as FixtureWire;
    failed(await signFee(h, setting, fee, { chain: 'eip155:8453' }), 2, 'chain_unsupported');
    failed(await signFee(h, setting, fee, { chain: 'bitcoin' }), 2, 'chain_unsupported');
    failed(
      await signFee(h, setting, fee, {
        encoding: 'hex' as unknown as NonNullable<SignTransactionInput['encoding']>,
      }),
      2,
      'usage',
    );
    expect(h.opens.count).toBe(0);
  });
});

describe('signTransaction: a bounty deposit over a cap', () => {
  /** A Make.fun world whose wallet is this home's, and its rails as the store would hold them. */
  async function makefunFor(h: Home): Promise<{ world: MakefunWorld; rails: PinnedRails[] }> {
    const keys: MakefunKeys = {
      ...(await makefunKeys()),
      // The fixtures only read the wallet's address: the vault holds its key.
      wallet: { address: h.wallet.address } as MakefunKeys['wallet'],
    };
    const world = await makefunWorld(keys);
    return { world, rails: [(await testRails(keys)).pinned] };
  }

  it("answers exit 7 naming the per-payment limit the owner wrote for the 50 USDC the gate's allow carries, before any unlock", async () => {
    const h = await freshHome();
    const { world, rails } = await makefunFor(h);
    const fx = submitProposal(world, { total: 50_000_000n });
    const sign = () =>
      signTransaction(contextOf(h, { rails, reader: makefunReader(fx) }), {
        transaction: fx.wire,
        chain: SOLANA_MAINNET,
      });
    // The owner's 25 a payment (only the limit it is over is named, the owner's step first).
    const by25 = failed(await sign(), 7, 'over_budget');
    expect(by25.why).toBe(
      `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, and the ` +
        "policy file is the wallet owner's to change: this wallet would send $50, above the " +
        'per-payment limit $25',
    );

    // The owner's own caps in the file: the same two fields, set by the file.
    writeFileSync(
      policyPath(h.home),
      JSON.stringify({ v: 1, caps: { per_tx_usdc: '40', per_day_usdc: '100' } }),
      { mode: 0o600 },
    );
    const byFile = failed(await sign(), 7, 'over_budget');
    expect(byFile.why).toBe(
      `caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment may send, and the ` +
        "policy file is the wallet owner's to change: this wallet would send $50, above the " +
        'per-payment limit $40',
    );
    expect(h.opens.count).toBe(0);
    expect(h.window().left()).toBe(100n * USDC);

    // Inside a cap the operator's budget set, the deposit signs.
    writeFileSync(
      policyPath(h.home),
      JSON.stringify({ v: 1, budget: { per_tx_usdc: '60', per_day_usdc: '200' } }),
      {
        mode: 0o600,
      },
    );
    const answer = signed(await sign());
    expect(answer.effects.token_out).toEqual([{ mint: world.mint, amount: '50000000' }]);

    // Nobody set a number: no limit, and the same bytes sign again, counted once.
    writeFileSync(policyPath(h.home), JSON.stringify({ v: 1 }), { mode: 0o600 });
    expect(signed(await sign()).message_sha256).toBe(answer.message_sha256);
  });
});

describe('signTransaction through the service: the landing reads', () => {
  const RPC = 'http://127.0.0.1:43602';

  it('wires the RPC landing reader: a lapsed self-paid transaction the chain does not hold is released', async () => {
    const home = join(root, 'service-home');
    const methods: string[] = [];
    const rpc: typeof fetch = async (url, init) => {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      methods.push(`${new URL(String(url)).origin} ${method}`);
      const answer = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
          headers: { 'content-type': 'application/json' },
        });
      if (method === 'getBlockHeight') return answer(5_000);
      if (method === 'getSignatureStatuses') return answer({ context: { slot: 1 }, value: [null] });
      // The wallet's finalized history from the signing slot on holds nothing, and the
      // node's ledger reaches back past that slot.
      if (method === 'getSignaturesForAddress') return answer([]);
      if (method === 'getFirstAvailableBlock') return answer(0);
      if (method === 'getSlot') return answer(9_000);
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'not in this test' },
        }),
      );
    };
    const service = openWalletService({
      env: {
        AGENTPAY_HOME: home,
        HOME: userHome,
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_SOLANA_RPC_URL: RPC,
      },
      envOwner: 'operator',
      userHome,
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch: rpc,
      cwd: root,
      stderr: () => {},
    });
    const made = await service.walletNew({ chain: 'solana' });
    if (!made.ok) throw new Error(made.why);

    // A self-paid transaction signed earlier on mainnet, whose blockhash lapsed at height 1 000.
    const window = new SpendWindow({
      perCall: 25n * USDC,
      perDay: 100n * USDC,
      selfFeeLamportsPerDay: 100_000n,
      file: join(home, 'wallets', 'mcp-spend.json'),
    });
    window.reserveTransaction('sol_lapsed', {
      amount: 3n * USDC,
      lamports: ONE_SIGNATURE_FEE,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: made.address,
        blockhash: base58Encode(new Uint8Array(32).fill(9)),
        slot: 700n,
        signedHeight: 850n,
      },
    });
    window.selfPaid('sol_lapsed', {
      signature: base58Encode(new Uint8Array(64).fill(7)),
      lastValidBlockHeight: 1_000n,
    });
    expect(window.left()).toBe(97n * USDC);

    const keys: MakefunKeys = {
      ...(await makefunKeys()),
      wallet: { address: made.address } as MakefunKeys['wallet'],
    };
    const fx = submitProposal(await makefunWorld(keys), { total: USDC });
    // No rails are pinned, so the gate refuses it; the release ran before the gate.
    const answer = await service.signTransaction({ transaction: fx.wire, chain: 'solana' });
    expect(answer.ok).toBe(false);
    // The heights at `processed` (the bound a signature now is marked with) and at `finalized`
    // (whether a marked one's bound passed), then the statuses, then the owner's history of the
    // wallet and how far back the node's ledger reaches.
    expect(methods.slice(0, 5)).toEqual([
      `${RPC} getBlockHeight`,
      `${RPC} getBlockHeight`,
      `${RPC} getSignatureStatuses`,
      `${RPC} getSignaturesForAddress`,
      `${RPC} getFirstAvailableBlock`,
    ]);
    expect(window.left()).toBe(100n * USDC);
    expect(window.lamportsLeft()).toBe(100_000n);
  }, 60_000);
});

describe('signTransaction: a cap counts what it names', () => {
  async function makefunFor(h: Home): Promise<{ world: MakefunWorld; rails: PinnedRails[] }> {
    const keys: MakefunKeys = {
      ...(await makefunKeys()),
      wallet: { address: h.wallet.address } as MakefunKeys['wallet'],
    };
    const world = await makefunWorld(keys);
    return { world, rails: [(await testRails(keys)).pinned] };
  }

  /** The operation's context with the Make.fun rails pinned already for `--origin`. */
  function pinnedFor(h: Home, rails: PinnedRails[], reader: ChainReader): SignTransactionContext {
    const ctx = contextOf(h, { rails, reader });
    return {
      ...ctx,
      rails: {
        ...ctx.rails,
        ensureRails: async (origin) => ({ ok: true, applied: 'already', id: 'make.fun', origin }),
      },
    };
  }

  /** The spend window with the daily SOL cap of the policy in force, for reading it. */
  function solWindow(h: Home): SpendWindow {
    const loaded = loadPolicy(h.home, {});
    return new SpendWindow({
      perCall: loaded.caps.perTxUsdc,
      perDay: loaded.caps.perDayUsdc,
      solPerDayLamports: BigInt(loaded.file.solana.sol_per_day_lamports),
      file: h.spendFile,
    });
  }

  it("signs the claimant's own lookup table for make.fun, counting its rent against sol_per_day_lamports", async () => {
    const h = await freshHome();
    const { world, rails } = await makefunFor(h);
    const fx = await claimLookupTable(world);
    const answer = signed(
      await signTransaction(pinnedFor(h, rails, makefunReader(fx)), {
        transaction: fx.wire,
        chain: SOLANA_MAINNET,
        origin: 'https://make.fun',
      }),
    );
    await expectSignedWire(answer, fx.wire, h.wallet);
    expect(answer.rail).toBe('make.fun');
    expect(answer.effects.token_out).toEqual([]);
    expect(solWindow(h).solLeft()).toBe(50_000_000n - lookupTableRentAt(10));
    expect(h.window().left()).toBe(100n * USDC);
  });

  it('answers exit 7 naming solana.sol_per_day_lamports once the day has no room for the rent, before any unlock', async () => {
    const h = await freshHome();
    const { world, rails } = await makefunFor(h);
    writeFileSync(
      policyPath(h.home),
      JSON.stringify({
        v: 1,
        solana: {
          ...OWNER_LIMITS.solana,
          sol_per_day_lamports: Number(lookupTableRentAt(10)) - 1,
        },
      }),
      { mode: 0o600 },
    );
    const fx = await claimLookupTable(world);
    const f = failed(
      await signTransaction(pinnedFor(h, rails, makefunReader(fx)), {
        transaction: fx.wire,
        chain: SOLANA_MAINNET,
        origin: 'https://make.fun',
      }),
      7,
      'over_budget',
    );
    expect(f.why).toContain('solana.sol_per_day_lamports');
    expect(f.why).toContain("wallet owner's to change");
    expect(f.why).not.toMatch(/AGENTPAY_|\{/);
    expect(h.opens.count).toBe(0);
    expect(h.window().lamportsLeft()).toBe(100_000n);
  });
});

describe('signTransaction: a SOL cap answers as the USDC caps do', () => {
  async function makefunFor(h: Home): Promise<{ world: MakefunWorld; rails: PinnedRails[] }> {
    const keys: MakefunKeys = {
      ...(await makefunKeys()),
      wallet: { address: h.wallet.address } as MakefunKeys['wallet'],
    };
    const world = await makefunWorld(keys);
    return { world, rails: [(await testRails(keys)).pinned] };
  }

  /**
   * The clearance claim (the wallet pays its fee and `FIRST_CLAIM_RENT` beyond it) under a policy
   * of these SOL caps, through `sign-transaction` with make.fun's rails pinned.
   */
  async function claimUnder(solana: Record<string, number>) {
    const h = await freshHome();
    const { world, rails } = await makefunFor(h);
    writeFileSync(policyPath(h.home), JSON.stringify({ v: 1, solana }), { mode: 0o600 });
    const fx = await claimClearance(world);
    const ctx = contextOf(h, { rails, reader: makefunReader(fx) });
    const answer = await signTransaction(
      {
        ...ctx,
        rails: {
          ...ctx.rails,
          ensureRails: async (origin) => ({ ok: true, applied: 'already', id: 'make.fun', origin }),
        },
      },
      { transaction: fx.wire, chain: SOLANA_MAINNET, origin: 'https://make.fun' },
    );
    return { h, answer };
  }

  const below = Number(FIRST_CLAIM_RENT) - 1;
  const asked = `this wallet would pay ${FIRST_CLAIM_RENT} lamports beyond its fee`;

  it('over sol_cap_lamports alone: exit 7 sol_out, the setting, its file and whose it is first', async () => {
    const { h, answer } = await claimUnder({ sol_cap_lamports: below });
    const f = failed(answer, 7, 'sol_out');
    expect(f.code).toBe('over_budget');
    expect(f.why.startsWith(`solana.sol_cap_lamports in ${policyPath(h.home)} sets the SOL`)).toBe(
      true,
    );
    expect(f.why).toContain("the policy file is the wallet owner's to change: ");
    expect(f.why).toContain(`${asked}, above sol_cap_lamports ${below}`);
    expect(f.why).not.toContain('sol_per_day_lamports');
    expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{/);
    expect(h.opens.count).toBe(0);
  });

  it('over sol_per_day_lamports alone: exit 7 over_budget in the same order', async () => {
    const { h, answer } = await claimUnder({ sol_per_day_lamports: below });
    const f = failed(answer, 7, 'over_budget');
    expect(
      f.why.startsWith(`solana.sol_per_day_lamports in ${policyPath(h.home)} sets this cap`),
    ).toBe(true);
    expect(f.why).toContain("the policy file is the wallet owner's to change: ");
    expect(f.why).toContain(
      `${FIRST_CLAIM_RENT} lamports paid beyond network fees are above the ${below} left of the ` +
        `daily SOL budget ${below} lamports`,
    );
    expect(f.why).not.toContain('sol_cap_lamports');
    expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{/);
    expect(h.opens.count).toBe(0);
  });

  it('over both: one answer naming both settings and both numbers', async () => {
    const { h, answer } = await claimUnder({
      sol_cap_lamports: below,
      sol_per_day_lamports: below,
    });
    const f = failed(answer, 7, 'sol_out');
    expect(f.code).toBe('over_budget');
    expect(
      f.why.startsWith(
        `solana.sol_cap_lamports and solana.sol_per_day_lamports in ${policyPath(h.home)} set `,
      ),
    ).toBe(true);
    expect(f.why).toContain(
      `${asked}, above sol_cap_lamports ${below} and above the ${below} lamports left of ` +
        `sol_per_day_lamports ${below}`,
    );
    expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{/);
    expect(h.opens.count).toBe(0);
  });
});

describe('signTransaction: the bound quote reaches the gate, and no hold says how to lift itself', () => {
  it('records the quote the gate judged a transaction under, and only that one', async () => {
    const h = await freshHome();
    const c = byName(await proxyCases({ keys: h.keys }), 'x402 exact');
    const quote = c.context.quote;
    if (quote === undefined) throw new Error('the x402 case carries a quote');
    signed(await signCase(h, c));
    expect(quoteReachedGate(quote)).toBe(true);
    expect(quoteReachedGate({ ...quote })).toBe(false);
  });

  it("names the owner's policy field in every hold and exit 7, with no variable, line or JSON", async () => {
    const h = await freshHome();
    const cases = await proxyCases({ keys: h.keys });
    const x402 = byName(cases, 'x402 exact');
    const unpinned: GateCase = {
      ...x402,
      context: {
        ...x402.context,
        policy: { ...x402.context.policy, x402: { origins: [], unlisted_per_day_usdc: 0n } },
      },
    };
    const tight: GateCase = {
      ...x402,
      context: {
        ...x402.context,
        policy: { ...x402.context.policy, per_tx_usdc: 1n, per_day_usdc: 1n },
      },
    };
    const answers = [
      failed(await signCase(h, byName(cases, 'sent elsewhere')), 5, 'destination_needs_owner'),
      failed(await signCase(h, unpinned), 5, 'x402_origin_unlisted'),
      failed(await signCase(h, tight), 7, 'over_budget'),
    ];
    for (const answer of answers) {
      expect(answer.why).toContain(policyPath(h.home));
      expect(answer.why).toContain("the wallet owner's to change");
      for (const banned of ['AGENTPAY_BUDGET', 'export ', '{', '`']) {
        expect(answer.why, banned).not.toContain(banned);
      }
    }
    expect(h.opens.count).toBe(0);
  });
});

describe('signTransaction: an approved mint (mint_needs_owner)', () => {
  it('holds an uncapped mint, signs once inside the ceiling the owner approved, then holds the next again', async () => {
    const h = await freshHome();
    const other = await fixtureKeys({
      wallet: h.wallet.address as NonNullable<FixtureKeyOptions['wallet']>,
      mint: freshAddress(),
    });
    // The fixture origin pinned and the mint allowed, but no mint_caps entry for it.
    writePolicy(h, fixturePolicy(other));
    const approvals = new Approvals({ home: h.home });
    const pay = async (amount: bigint) => {
      const payment = await x402Payment(other, { amount });
      const reader = fakeReader(await fixtureChain(other, [payment]));
      return signTransaction(
        { ...contextOf(h, { rails: [], reader }), approvals },
        { transaction: payment.wire, chain: other.chain, quote: x402Quote(payment) },
      );
    };

    const held = failed(await pay(2_000_000n), 5, 'mint_needs_owner');
    expect(held.why).toContain('solana.mint_caps');
    const id = held.approval_id;
    if (id === undefined) throw new Error('a hold the store recorded answers its approval id');
    expect(h.opens.count).toBe(0);

    // The owner approves it, from their own store: one use, the held amount its ceiling.
    expect(approvals.approve(id)).toMatchObject({ state: 'approved', uses_left: 1 });
    const answer = signed(await pay(1_500_000n));
    expect(answer.effects.token_out.map((leg) => [leg.mint, leg.amount])).toEqual([
      [other.mint, '1500000'],
    ]);
    expect(h.opens.count).toBe(1);
    // None of it counted as USDC.
    expect(h.window().left()).toBe(100n * USDC);

    // The use is spent: the next is held again, under a new id.
    const again = failed(await pay(1_000_000n), 5, 'mint_needs_owner');
    expect(again.approval_id).toBeDefined();
    expect(again.approval_id).not.toBe(id);
    expect(h.opens.count).toBe(1);
  });
});
