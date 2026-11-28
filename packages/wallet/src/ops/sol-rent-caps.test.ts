import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerAllowance } from '@agentpay/solana/allowance';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  claimLookupTable,
  type EntryFeeX402Fixture,
  entryFeeQuote,
  entryFeeX402Door,
  lookupTableRentAt,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunWorld,
  testRails,
  tokenAccountInfo,
} from '@agentpay/solana/fixtures-makefun';
import type {
  AccountOwnerInfo,
  ChainReader,
  GateAllowance,
  PinnedRails,
} from '@agentpay/solana/gate';
import { buildExactPayment } from '@agentpay/solana/x402';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPolicy, policyPath } from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { type SignTransactionContext, signTransaction } from './sign-transaction.ts';

/**
 * `sign-transaction` over the gate's SOL caps and the delegate allowance:
 *
 * - Rent the wallet would fund above `solana.sol_cap_lamports` (its address lookup tables', or the
 *   token accounts' it creates) is the same kind of fact as `sol_out`: exit 7
 *   `over_budget`, rule `rent_not_allowed`, in the same words, the owner's step first, naming
 *   every SOL cap it is over; decided before any key is unsealed.
 * - The allowance is drawn by an x402 payment only: the same bytes bound to the x402 quote sign,
 *   and with no quote they are refused.
 */

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-sol-rent-caps-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  /** How many times an unlock source was asked to open a wallet. */
  opens: { count: number };
  world: MakefunWorld;
  rails: PinnedRails[];
  spendFile: string;
}

let homes = 0;
/** A home on the file tier, its Solana wallet the Make.fun world's, `policy` its policy file. */
async function makefunHome(policy?: Record<string, unknown>): Promise<Home> {
  const home = join(root, `home-${homes++}`);
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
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
  const keys: MakefunKeys = {
    ...(await makefunKeys()),
    wallet: { address: envelope.address } as MakefunKeys['wallet'],
  };
  const world = await makefunWorld(keys);
  const rails = [(await testRails(keys)).pinned];
  if (policy !== undefined) {
    writeFileSync(policyPath(home), JSON.stringify({ v: 1, ...policy }), { mode: 0o600 });
  }
  return { home, vault, opens, world, rails, spendFile: join(home, 'wallets', 'mcp-spend.json') };
}

/** The context with Make.fun's rails pinned (already, for `--origin make.fun`) and `reader`. */
function contextOf(h: Home, reader: ChainReader): SignTransactionContext {
  return {
    vault: h.vault,
    rails: {
      pinnedRails: () => [...h.rails],
      ensureRails: async (origin) => ({ ok: true, applied: 'already', id: 'make.fun', origin }),
    },
    policy: () => loadPolicy(h.home, {}),
    reader: () => reader,
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
  };
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule, f.why).toBe(rule);
  return f;
}

function signed(answer: SignTransactionAnswer | FailureAnswer): SignTransactionAnswer {
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return answer as SignTransactionAnswer;
}

describe('rent above sol_cap_lamports answers as sol_out does', () => {
  const rent = lookupTableRentAt(10);
  const below = Number(rent) - 1;

  async function lookupTableUnder(solana: Record<string, number>) {
    const h = await makefunHome({ solana });
    const fx = await claimLookupTable(h.world);
    const answer = await signTransaction(contextOf(h, makefunReader(fx)), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
      origin: 'https://make.fun',
    });
    return { h, answer };
  }

  it('its lookup tables’ rent over sol_cap_lamports alone: exit 7 rent_not_allowed, the setting, its file and whose it is first', async () => {
    const { h, answer } = await lookupTableUnder({ sol_cap_lamports: below });
    const f = failed(answer, 7, 'rent_not_allowed');
    expect(f.code).toBe('over_budget');
    expect(f.why).toBe(
      `solana.sol_cap_lamports in ${policyPath(h.home)} sets the SOL one transaction may pay ` +
        "beyond its network fee, and the policy file is the wallet owner's to change: this " +
        `wallet would pay ${rent} lamports of rent for its address lookup tables beyond its fee, ` +
        `above sol_cap_lamports ${below}`,
    );
    expect(f.why).not.toMatch(/AGENTPAY_|agentpay |`|\{/);
    expect(h.opens.count).toBe(0);
  });

  it('over sol_cap_lamports and what is left of sol_per_day_lamports: one answer naming both', async () => {
    const { h, answer } = await lookupTableUnder({
      sol_cap_lamports: below,
      sol_per_day_lamports: below,
    });
    const f = failed(answer, 7, 'rent_not_allowed');
    expect(f.code).toBe('over_budget');
    expect(f.why).toBe(
      `solana.sol_cap_lamports and solana.sol_per_day_lamports in ${policyPath(h.home)} set the ` +
        'SOL this wallet may pay beyond network fees, in one transaction and in a day, and the ' +
        "policy file is the wallet owner's to change: this wallet would pay " +
        `${rent} lamports of rent for its address lookup tables beyond its fee, above ` +
        `sol_cap_lamports ${below} and above the ${below} lamports left of sol_per_day_lamports ` +
        `${below}`,
    );
    expect(h.opens.count).toBe(0);
  });

  it('the rent of a token account it creates over sol_cap_lamports: exit 7 rent_not_allowed in the same words', async () => {
    // Mainnet's rent for a 165-byte account, 5 080 lamports a byte: what the fixture's chain reads.
    const accountRent = 1_488_440;
    const h = await makefunHome({ solana: { sol_cap_lamports: accountRent - 1 } });
    const fx = entryFeeQuote(h.world, { creator: 500_000n });
    const answer = await signTransaction(contextOf(h, makefunReader(fx)), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
      origin: 'https://make.fun',
    });
    const f = failed(answer, 7, 'rent_not_allowed');
    expect(f.code).toBe('over_budget');
    expect(f.why.startsWith(`solana.sol_cap_lamports in ${policyPath(h.home)} sets the SOL`)).toBe(
      true,
    );
    expect(f.why).toContain(
      `this wallet would pay ${accountRent} lamports of rent for the token accounts it funds ` +
        `beyond its fee, above sol_cap_lamports ${accountRent - 1}`,
    );
    expect(h.opens.count).toBe(0);
  });
});

describe('the allowance is drawn by an x402 payment only', () => {
  /** The owner's USDC account, 10 USDC held and 5 delegated to this wallet. */
  function delegation(world: MakefunWorld, allowance: GateAllowance): AccountOwnerInfo {
    const info = tokenAccountInfo(allowance.owner as never, 10_000_000n, world.mint);
    if (info.token === undefined) throw new Error('a token account');
    return {
      ...info,
      token: { ...info.token, delegate: world.keys.wallet.address, delegatedAmount: 5_000_000n },
    };
  }

  /** The door's 5 USDC built from the allowance, as `pay` builds it, and the home naming it. */
  async function drawing() {
    const h = await makefunHome();
    const fx: EntryFeeX402Fixture = entryFeeX402Door(h.world, { creator: 1_000_000n });
    // The owner (the world's `other` wallet) approved this wallet; the policy names it.
    const owner = await ownerAllowance(h.world.keys.other.address, h.world.mint);
    writeFileSync(policyPath(h.home), JSON.stringify({ v: 1, allowance: owner }), { mode: 0o600 });
    const accounts = new Map(fx.chain.accounts);
    accounts.set(owner.token_account as never, delegation(h.world, owner));
    const reader = makefunReader({ ...fx.chain, accounts }, { blockhashes: [fx.blockhash] });
    const payment = await buildExactPayment({
      requirements: fx.requirement,
      payer: h.world.keys.wallet.address,
      reader,
      source: 'allowance',
      allowance: owner,
    });
    // The wire as it goes to the signer: every signature slot empty, then the message.
    const slots = Object.keys(payment.transaction.signatures).length;
    const wire = Buffer.from([
      ...encodeShortVec(slots),
      ...new Uint8Array(64 * slots),
      ...payment.transaction.messageBytes,
    ]).toString('base64');
    return { h, owner, reader, payment, wire };
  }

  it('signs the draw bound to its x402 quote, counted as any payment', async () => {
    const { h, reader, payment, wire } = await drawing();
    const answer = signed(
      await signTransaction(contextOf(h, reader), {
        transaction: wire,
        chain: SOLANA_MAINNET,
        quote: { kind: 'x402', origin: MAKEFUN_ORIGIN, requirement: payment.terms.requirement },
      }),
    );
    expect(answer.effects.token_out.reduce((sum, t) => sum + BigInt(t.amount), 0n)).toBe(
      5_000_000n,
    );
    expect(h.opens.count).toBe(1);
  });

  it('refuses the same bytes with no quote, before any unlock', async () => {
    const { h, owner, reader, wire } = await drawing();
    const f = failed(
      await signTransaction(contextOf(h, reader), { transaction: wire, chain: SOLANA_MAINNET }),
      4,
      'wallet_role',
    );
    expect(f.why).toContain(
      `draws on the allowance's token account ${owner.token_account}, but it comes with no x402 quote: the allowance pays x402 exact payments only`,
    );
    expect(h.opens.count).toBe(0);
  });
});

/** A compact-u16 length, as a wire transaction's signature count is written. */
function encodeShortVec(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  for (;;) {
    const byte = rest & 0x7f;
    rest >>= 7;
    if (rest === 0) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}
