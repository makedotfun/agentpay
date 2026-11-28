import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
} from '@agentpay/solana/contract';
import {
  claimForward,
  claimHousePaid,
  claimTopUp,
  claimV0,
  closeProposal,
  entryFeeHousePaid,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunTransaction,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunWorld,
  PRIZE_ESCROW_PROGRAM,
  submitProposal,
  testRails,
  tokenAccountOf,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader, SimulatedInnerTransfer, SimulationResult } from '@agentpay/solana/gate';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../api.ts';
import { loadPolicy, toGatePolicy } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { signTransaction } from './sign-transaction.ts';

/**
 * A retired wallet's own token legs: through the
 * operation, a wallet rotated out refuses a transaction holding a token transfer it authorises
 * unless every such leg goes to its successor or to a destination its owner listed in the policy
 * file, whatever the transaction also brings in. A net of zero (a claim in, the same amount out)
 * is not "no token out". A claim or a deposit coming back with no leg of its own signs as before,
 * and the note beside a signed one says what came in and where each leg of its own went.
 *
 * A leg of its own is also a token transfer a program makes out of it inside its own call, with
 * the wallet as authority, as the simulation's inner instructions tell: a claim paired with a
 * program-made transfer of the same amount out of it (a deposit, a market buy) nets zero and is
 * refused all the same, unless that transfer goes to its successor. A simulation that does not
 * answer the inner instructions cannot be judged for it.
 *
 * A home on the file unlock tier (never the OS store): `solana` sealed, then retired in favour of
 * `solana-2`, Make.fun's signed test rails pinned, the owner's payout wallet listed, and Make.fun's
 * fixtures built for the retired wallet's address over an in-memory chain. The chain's simulation
 * answers the inner instructions it is asked for: none inside a call unless a test names them.
 */

let makefun: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  makefun = await makefunKeys();
  railsFile = (await testRails(makefun)).file;
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-sign-retired-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface RetiredHome {
  retired: { name: string; address: string };
  successor: { name: string; address: string };
  world: MakefunWorld;
  opens: { count: number };
  notes: string[];
  /** USDC units left of the day the owner's policy writes (100), so a refusal counted nothing. */
  left(): bigint | null;
  sign(
    fx: MakefunTransaction,
    wallet?: string,
    simulated?: Simulated,
  ): Promise<Outcome<SignTransactionAnswer>>;
}

/** How a test's chain answers a simulation beyond the fixture's canned one. */
interface Simulated {
  /**
   * The token transfers programs make inside their calls (default none), or `unanswered`: the
   * answer carries no inner instructions, as from a node that ignores the request for them.
   */
  inner?: readonly SimulatedInnerTransfer[] | 'unanswered';
  /** The token accounts this owner holds end as they began: what came in went out again. */
  netZero?: string;
  /** Where each simulate call's arguments are kept, as the reader was asked them. */
  asked?: unknown[][];
  /**
   * The chain answers the lookup tables to the first read only, and holds none for any later one
   * (a table closed, or another node behind the same RPC); `reads` counts the reads.
   */
  tablesOnce?: { reads: number };
}

/** `reader` with its simulation answered as `simulated` says; every other read as it was. */
function answering(reader: ChainReader, simulated: Simulated): ChainReader {
  const lookupTables = async (...args: Parameters<ChainReader['lookupTables']>) => {
    const once = simulated.tablesOnce;
    if (once === undefined) return reader.lookupTables(...args);
    once.reads++;
    return once.reads === 1 ? reader.lookupTables(...args) : {};
  };
  const simulate = async (...args: Parameters<ChainReader['simulate']>) => {
    simulated.asked?.push(args);
    const answer = await reader.simulate(...args);
    if (!answer.ok) return answer;
    const netted = simulated.netZero === undefined ? answer : netZero(answer, simulated.netZero);
    const inner = simulated.inner ?? [];
    return inner === 'unanswered' ? netted : { ...netted, innerTransfers: inner };
  };
  return new Proxy(reader, {
    get(target, property) {
      if (property === 'simulate') return simulate;
      if (property === 'lookupTables') return lookupTables;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The answer with `owner`'s token accounts after as they were before (0 for one it opened). */
function netZero(answer: Extract<SimulationResult, { ok: true }>, owner: string) {
  const before = new Map(answer.preTokenBalances.map((row) => [row.accountIndex, row.amount]));
  return {
    ...answer,
    postTokenBalances: answer.postTokenBalances.map((row) =>
      row.owner === owner ? { ...row, amount: before.get(row.accountIndex) ?? 0n } : row,
    ),
  };
}

type Addressed = SimulatedInnerTransfer['source'];
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw' as Addressed;

/**
 * A Token transfer the escrow program's instruction in `fx` makes inside its call: a plain
 * `Transfer` (no mint: the wallet reads it off the simulation's token rows) unless `mint` is named,
 * as a `TransferChecked` names it.
 */
function innerTransfer(
  fx: MakefunTransaction,
  t: { source: string; destination: string; authority: string; amount: bigint; mint?: string },
): SimulatedInnerTransfer {
  const index = fx.instructions.findIndex((ix) => ix.programAddress === PRIZE_ESCROW_PROGRAM);
  expect(index).toBeGreaterThanOrEqual(0);
  return {
    index,
    program: TOKEN_PROGRAM,
    source: t.source as Addressed,
    destination: t.destination as Addressed,
    authority: t.authority as Addressed,
    mint: t.mint === undefined ? null : (t.mint as Addressed),
    amount: t.amount,
  };
}

/** A home whose wallet `solana` was retired in favour of `solana-2`, its owner listing `listed`. */
async function retiredHome(listed: { payout?: string[]; sendTo?: string[] } = {}) {
  const home = join(root, 'home');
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
  const old = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: crypto.getRandomValues(new Uint8Array(32)),
  });
  const next = await vault.seal({
    name: 'solana-2',
    family: 'solana',
    key: crypto.getRandomValues(new Uint8Array(32)),
  });
  vault.retire('solana', 'solana-2');
  vault.use('solana-2');
  writeFileSync(
    join(home, 'policy.json'),
    JSON.stringify({
      v: 1,
      // A daily limit the owner wrote (none exists by default), so `left` shows what counted.
      caps: { per_day_usdc: '100' },
      payout_wallets: listed.payout ?? [makefun.payout.address],
      send_to: listed.sendTo ?? [],
    }),
    { mode: 0o600 },
  );
  const rails = new RailsStore({
    home,
    fetch: async (url) =>
      new URL(String(url)).origin === MAKEFUN_ORIGIN
        ? new Response(railsFile)
        : new Response('not here', { status: 404 }),
    // Make.fun's key as this test's rails signer: the pin holds whatever key agentpay ships.
    builtins: shippedWith(makefun.railsSigner.address),
  });
  await rails.addRails(MAKEFUN_ORIGIN);
  opens.count = 0;
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const world = await makefunWorld({
    ...makefun,
    wallet: { address: old.address } as unknown as MakefunKeys['wallet'],
  });
  const notes: string[] = [];
  const policy = () => loadPolicy(home, {});
  const h: RetiredHome = {
    retired: { name: old.name, address: old.address },
    successor: { name: next.name, address: next.address },
    world,
    opens,
    notes,
    left: () => {
      const loaded = policy();
      return window({
        perCall: loaded.caps.perTxUsdc,
        perDay: loaded.caps.perDayUsdc,
        selfFeeLamportsPerDay: toGatePolicy(loaded).self_fee_lamports_per_day,
      }).left();
    },
    sign: (fx, wallet = 'solana', simulated = {}) =>
      signTransaction(
        {
          vault,
          rails,
          policy,
          reader: () => answering(makefunReader(fx), simulated),
          window,
          note: (line) => {
            notes.push(line);
          },
        },
        { transaction: fx.wire, chain: 'solana', wallet, origin: MAKEFUN_ORIGIN },
      ),
  };
  return h;
}

function refused(answer: unknown): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(3);
  expect(f.rule).toBe('wallet_retired');
  return f;
}

function signed(answer: unknown): SignTransactionAnswer {
  const parsed = SignTransactionAnswerSchema.safeParse(answer);
  if (!parsed.success) throw new Error(`expected a signature, got ${JSON.stringify(answer)}`);
  return parsed.data;
}

describe("a retired wallet's own token legs", () => {
  it('refuses a claim whose whole amount goes on to an account the rails pin, though it nets zero', async () => {
    const h = await retiredHome();
    const left = h.left();
    // The claim brings 25 USDC in and the leg sends the same 25 to Make.fun's fund: the wallet's
    // net change is zero, and the leg is its own, to an account its owner never listed.
    const fx = await claimForward(h.world, makefun.fund.address, { shape: 'house' });

    const f = refused(await h.sign(fx));

    expect(f.successor).toBe(h.successor.address);
    expect(f.why).toContain('retired');
    expect(f.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );
    expect(f.why).toContain(`25 USDC to ${makefun.fund.address}`);
    expect(f.why).not.toMatch(/\brun\b/);
    expect(f.why).not.toContain('agentpay ');
    expect(f.approval_id).toBeUndefined();
    expect(h.opens.count).toBe(0);
    expect(h.left()).toBe(left);
    expect(h.notes).toEqual([]);
  });

  it('signs the same claim forwarded to a payout wallet its owner listed, and says so', async () => {
    const h = await retiredHome();
    const fx = await claimForward(h.world, makefun.payout.address, { shape: 'house' });

    const line = signed(await h.sign(fx));

    expect(line.signer).toBe(h.retired.address);
    expect(line.effects.token_out).toEqual([]);
    expect(h.notes).toHaveLength(1);
    const [note] = h.notes;
    expect(note).toContain(`wallet solana was retired at`);
    expect(note).toContain('25 USDC came in to it');
    expect(note).toContain(
      `it sent 25 USDC on to ${makefun.payout.address}, a payout wallet its owner listed`,
    );
    // Nothing stays in it, so there is nothing for the sweep.
    expect(note).not.toContain('--sweep');
    expect(note).not.toContain('holds no token transfer of its own');
  });

  it('signs the same claim forwarded to a send_to address its owner listed', async () => {
    const h = await retiredHome({ payout: [], sendTo: [makefun.other.address] });
    const fx = await claimForward(h.world, makefun.other.address, { shape: 'house' });

    signed(await h.sign(fx));

    expect(h.notes[0]).toContain(
      `it sent 25 USDC on to ${makefun.other.address}, an address its owner listed in send_to`,
    );
  });

  it('signs the same claim forwarded to its successor, which no pin names', async () => {
    const h = await retiredHome();
    const fx = await claimForward(h.world, h.successor.address as never, { shape: 'house' });

    const line = signed(await h.sign(fx));

    expect(line.signer).toBe(h.retired.address);
    expect(h.notes[0]).toContain('25 USDC came in to it');
    expect(h.notes[0]).toContain(
      `it sent 25 USDC on to its successor solana-2 (${h.successor.address})`,
    );
  });

  it('refuses a claim that pays the house back out of the prize, and says it claims with SOL of its own', async () => {
    const h = await retiredHome();
    // The prize wallet fronts the claim's rent in SOL and takes 0.50 USDC of the prize back.
    const fx = await claimTopUp(h.world);

    const f = refused(await h.sign(fx));

    expect(f.successor).toBe(h.successor.address);
    expect(f.why).toContain(`0.5 USDC to ${makefun.prizeWallet.address}`);
    expect(f.why).toContain(
      'out of what it claims, paying back SOL fronted to it: it takes no such deduction, and ' +
        'claims with SOL of its own',
    );
    expect(f.why).not.toMatch(/\brun\b/);
    expect(f.why).not.toContain('agentpay ');
    expect(h.opens.count).toBe(0);
  });

  it('signs a plain claim and a deposit coming back, as before, saying what came in', async () => {
    const h = await retiredHome();
    const left = h.left();

    const claim = signed(await h.sign(await claimHousePaid(h.world)));
    expect(claim.effects.token_out).toEqual([]);
    expect(h.notes[0]).toContain('it holds no token transfer of its own and loses no token, net');
    expect(h.notes[0]).toContain('25 USDC came in to it');
    expect(h.notes[0]).toContain(
      `waits in it until the sweep moves it to its successor solana-2 (${h.successor.address})`,
    );
    expect(h.notes[0]).toContain('agentpay wallet rotate --wallet solana --sweep');

    signed(await h.sign(closeProposal(h.world)));
    expect(h.notes[1]).toContain('it holds no token transfer of its own and loses no token, net');
    expect(h.notes[1]).toContain('50 USDC came in to it');
    expect(h.left()).toBe(left);
  });

  it('refuses an entry fee: a leg of its own to the house', async () => {
    const h = await retiredHome();
    const f = refused(await h.sign(entryFeeHousePaid(h.world)));
    expect(f.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );
    expect(f.why).toContain('USDC to ');
    expect(h.notes).toEqual([]);
  });

  it('refuses a deposit, which a program takes out of it with no leg of its own', async () => {
    const h = await retiredHome();
    const left = h.left();
    // The sponsor deposit moves 10 USDC out of the wallet inside the escrow program's own call:
    // no `TransferChecked` of its own, so the net change per mint is what catches it.
    const f = refused(await h.sign(submitProposal(h.world, { total: 10_000_000n })));
    expect(f.why).toContain('and this one moves a token out of it');
    expect(h.opens.count).toBe(0);
    expect(h.left()).toBe(left);
    expect(h.notes).toEqual([]);
  });

  it('refuses a claim forwarded to an address nobody listed as its own leg, never held', async () => {
    const h = await retiredHome();
    const fx = await claimForward(h.world, makefun.stranger.address, { shape: 'house' });
    const f = refused(await h.sign(fx));
    expect(f.why).toContain(`25 USDC to ${makefun.stranger.address}`);
    expect(f.approval_id).toBeUndefined();
    expect(h.opens.count).toBe(0);
  });

  it('a wallet in use still signs the forward to the fund: the rule is the retired wallet’s', async () => {
    const h = await retiredHome();
    // The same transaction built for the successor, the wallet in use: the gate allows it, and
    // the net measure is what it was.
    const world = await makefunWorld({
      ...makefun,
      wallet: { address: h.successor.address } as unknown as MakefunKeys['wallet'],
    });
    const fx = await claimForward(world, makefun.fund.address, { shape: 'house' });
    const line = signed(await h.sign(fx, 'solana-2'));
    expect(line.signer).toBe(h.successor.address);
    expect(line.effects.token_out).toEqual([]);
    expect(h.notes).toEqual([]);
  });
});

describe('a token transfer a program makes out of a retired wallet inside its own call', () => {
  const USDC_25 = 25_000_000n;

  /** The escrow paying the claim out of its vault, by its own authority. */
  const payout = (h: RetiredHome, fx: MakefunTransaction) =>
    innerTransfer(fx, {
      source: h.world.vault,
      destination: h.world.tokenAccounts.wallet,
      authority: h.world.escrow,
      amount: USDC_25,
      mint: h.world.mint,
    });

  it('refuses a claim paired with a program-made transfer of the same amount out of it, naming the leg', async () => {
    const h = await retiredHome();
    const left = h.left();
    const fx = await claimHousePaid(h.world);
    // The claim brings 25 USDC in; the program's call sends the same 25 on to Make.fun's fund with
    // the retired wallet as authority. The net is zero and no top-level leg is its own.
    const f = refused(
      await h.sign(fx, 'solana', {
        netZero: h.retired.address,
        inner: [
          payout(h, fx),
          innerTransfer(fx, {
            source: h.world.tokenAccounts.wallet,
            destination: h.world.tokenAccounts.fund,
            authority: h.retired.address,
            amount: USDC_25,
          }),
        ],
      }),
    );

    expect(f.successor).toBe(h.successor.address);
    expect(f.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );
    expect(f.why).toContain(`and this one sends 25 USDC to ${makefun.fund.address}`);
    expect(f.approval_id).toBeUndefined();
    expect(h.opens.count).toBe(0);
    expect(h.left()).toBe(left);
    expect(h.notes).toEqual([]);
  });

  it('signs the same claim when the program-made transfer goes to its successor, and says so', async () => {
    const h = await retiredHome();
    const fx = await claimHousePaid(h.world);
    const line = signed(
      await h.sign(fx, 'solana', {
        netZero: h.retired.address,
        inner: [
          payout(h, fx),
          innerTransfer(fx, {
            source: h.world.tokenAccounts.wallet,
            destination: await tokenAccountOf(h.successor.address as Addressed, h.world.mint),
            authority: h.retired.address,
            amount: USDC_25,
            mint: h.world.mint,
          }),
        ],
      }),
    );

    expect(line.signer).toBe(h.retired.address);
    expect(line.effects.token_out).toEqual([]);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain('25 USDC came in to it');
    expect(h.notes[0]).toContain(
      `it sent 25 USDC on to its successor solana-2 (${h.successor.address})`,
    );
    expect(h.notes[0]).not.toContain('--sweep');
  });

  it("signs a plain claim whose inner instructions hold only the program's own transfer", async () => {
    const h = await retiredHome();
    const fx = await claimHousePaid(h.world);
    const line = signed(await h.sign(fx, 'solana', { inner: [payout(h, fx)] }));
    expect(line.signer).toBe(h.retired.address);
    expect(h.notes[0]).toContain('it holds no token transfer of its own and loses no token, net');
    expect(h.notes[0]).toContain('25 USDC came in to it');
  });

  it('refuses, as a simulation it cannot read, an answer that carries no inner instructions', async () => {
    const h = await retiredHome();
    const left = h.left();
    const answer = await h.sign(await claimHousePaid(h.world), 'solana', { inner: 'unanswered' });

    const f = FailureAnswerSchema.parse(answer);
    expect(f.exit, f.why).toBe(6);
    expect(f.rule).toBe('simulation_failed');
    expect(f.why).toContain('the node did not answer the inner instructions');
    expect(f.successor).toBeUndefined();
    expect(h.opens.count).toBe(0);
    expect(h.left()).toBe(left);
    expect(h.notes).toEqual([]);
  });

  it('a wallet in use asks the same simulation and is judged as before, inner instructions or none', async () => {
    const h = await retiredHome();
    const world = await makefunWorld({
      ...makefun,
      wallet: { address: h.successor.address } as unknown as MakefunKeys['wallet'],
    });
    const fx = await claimHousePaid(world);
    const toFund = innerTransfer(fx, {
      source: world.tokenAccounts.wallet,
      destination: world.tokenAccounts.fund,
      authority: h.successor.address,
      amount: USDC_25,
    });
    const asked: unknown[][] = [];
    // The claim paired with the program-made transfer to the fund signs for the wallet in use,
    // whether the answer carries that transfer or no inner instructions at all.
    for (const inner of [[toFund], 'unanswered'] as const) {
      const line = signed(
        await h.sign(fx, 'solana-2', { netZero: h.successor.address, inner, asked }),
      );
      expect(line.signer).toBe(h.successor.address);
      expect(line.effects.token_out).toEqual([]);
    }
    // The reader is asked as for any wallet: the wire and the addresses, nothing more.
    expect(asked.length).toBeGreaterThan(0);
    for (const args of asked) expect(args).toHaveLength(2);
    expect(h.notes).toEqual([]);
  });
});

describe("a retired wallet's own legs over lookup tables: read as the gate resolved them", () => {
  it('refuses a v0 claim forwarded in full to an account the rails pin, though the chain answers its table to the gate alone and the claim nets zero', async () => {
    const h = await retiredHome();
    const left = h.left();
    // The claim brings 25 USDC in and its top-level leg sends the same 25 to Make.fun's fund,
    // its accounts loaded from the house's lookup table; the chain holds that table for the
    // gate's read and for no later one.
    const fx = await claimV0(h.world, { shape: 'house', forward: makefun.fund.address });
    const tablesOnce = { reads: 0 };

    const f = refused(await h.sign(fx, 'solana', { tablesOnce }));

    expect(f.successor).toBe(h.successor.address);
    expect(f.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );
    expect(f.why).toContain(`and this one sends 25 USDC to ${makefun.fund.address}`);
    // The legs were read over the gate's own answer: the chain was asked for the table once.
    expect(tablesOnce.reads).toBe(1);
    expect(f.approval_id).toBeUndefined();
    expect(h.opens.count).toBe(0);
    expect(h.left()).toBe(left);
    expect(h.notes).toEqual([]);
  });

  it('signs the same v0 claim forwarded to a payout wallet its owner listed, naming the leg, the table read once', async () => {
    const h = await retiredHome();
    const fx = await claimV0(h.world, { shape: 'house', forward: makefun.payout.address });
    const tablesOnce = { reads: 0 };

    const line = signed(await h.sign(fx, 'solana', { tablesOnce }));

    expect(line.signer).toBe(h.retired.address);
    expect(tablesOnce.reads).toBe(1);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain('25 USDC came in to it');
    expect(h.notes[0]).toContain(
      `it sent 25 USDC on to ${makefun.payout.address}, a payout wallet its owner listed`,
    );
  });
});
