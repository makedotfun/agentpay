import {
  type Address,
  type Blockhash,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { parseApproveCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ApproveRequestError,
  buildApproveForOwner,
  ownerAllowance,
  readAllowance,
} from '../allowance.ts';
import { decodeWire } from '../decode.ts';
import {
  compileWire,
  type FakeReader,
  freshBlockhash,
  tokenAccountOf,
  transferCheckedInstruction,
} from '../fixtures.ts';
import {
  DISCRIMINATORS,
  type EntryFeeX402Fixture,
  entryFeeX402Door,
  MAKEFUN_CHAIN,
  MAKEFUN_ORIGIN,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  PRIZE_ESCROW_PROGRAM,
  type TestRails,
  testRails,
  tokenAccountInfo,
} from '../fixtures-makefun.ts';
import type {
  AccountOwnerInfo,
  GateAllowance,
  GateDecision,
  GatePolicy,
  QuoteContext,
} from '../gate/types.ts';
import { judgeTransaction } from '../gate.ts';
import { buildExactPayment, type ExactPayment } from '../x402/builder.ts';

/**
 * The delegate allowance over the whole gate: the owner (the fixture's `other` wallet of
 * the same person) approved this wallet as the delegate of its USDC account, and the wallet pays
 * Make.fun's x402 door from it. The gate reads the account through the reader as the chain has it.
 */

let world: MakefunWorld;
let rails: TestRails;
let wallet: Address;
let owner: Address;
let stranger: Address;
let allowance: GateAllowance;

beforeAll(async () => {
  world = await makefunWorld();
  rails = await testRails(world.keys);
  wallet = world.keys.wallet.address;
  owner = world.keys.other.address;
  stranger = world.keys.stranger.address;
  allowance = await ownerAllowance(owner, world.mint);
});

/** The door's 5 USDC: 3.25 to the vault, 0.75 to the fund, 1 to the creator. */
function door(): EntryFeeX402Fixture {
  return entryFeeX402Door(world, { creator: 1_000_000n });
}

interface Delegation {
  owner?: Address;
  delegate?: Address | null;
  delegated?: bigint;
  balance?: bigint;
}

/** The owner's USDC account as the chain has it: by default 10 USDC, 5 delegated to the wallet. */
function delegation(d: Delegation = {}): AccountOwnerInfo {
  const info = tokenAccountInfo(d.owner ?? owner, d.balance ?? 10_000_000n, world.mint);
  if (info.token === undefined) throw new Error('a token account');
  const delegate = d.delegate === undefined ? wallet : d.delegate;
  return {
    ...info,
    token: {
      ...info.token,
      delegate,
      delegatedAmount: delegate === null ? 0n : (d.delegated ?? 5_000_000n),
    },
  };
}

/** The door's chain with the owner's account as given (absent when null). */
function chainWith(fx: EntryFeeX402Fixture, info: AccountOwnerInfo | null): FakeReader {
  const accounts = new Map(fx.chain.accounts);
  const account = allowance.token_account as Address;
  if (info === null) accounts.delete(account);
  else accounts.set(account, info);
  return makefunReader({ ...fx.chain, accounts }, { blockhashes: [fx.blockhash] });
}

async function pay(
  fx: EntryFeeX402Fixture,
  reader: FakeReader,
  source: 'own' | 'allowance' = 'allowance',
): Promise<ExactPayment> {
  return buildExactPayment({
    requirements: fx.requirement,
    payer: wallet,
    reader,
    source,
    allowance,
  });
}

async function judge(
  payment: ExactPayment,
  reader: FakeReader,
  policy: GatePolicy = makefunPolicy({ allowance }),
): Promise<GateDecision> {
  return judgeTransaction({
    wire: getBase64EncodedWireTransaction(payment.transaction),
    encoding: 'base64',
    wallet,
    chain: MAKEFUN_CHAIN,
    rails: [rails.pinned],
    policy,
    reader,
    quote: { kind: 'x402', origin: MAKEFUN_ORIGIN, requirement: payment.terms.requirement },
  });
}

function refusal(decision: GateDecision): [string, string] {
  if (decision.kind !== 'refuse')
    throw new Error(`not a refusal: ${JSON.stringify(decision.kind)}`);
  return [decision.rule, decision.why];
}

describe('the gate: a payment from the allowance', () => {
  it('passes, every leg out of the owner’s account under this wallet, counted in the caps as any payment', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    const payment = await pay(fx, reader);
    expect([payment.source, payment.sourceKind]).toEqual([allowance.token_account, 'allowance']);
    const transfers = decodeWire(getBase64EncodedWireTransaction(payment.transaction), 'base64')
      .instructions.filter((ix) => ix.kind === 'token-transfer-checked')
      .map((ix) => [ix.source, ix.authority, ix.amount]);
    expect(transfers).toEqual([
      [allowance.token_account, wallet, 3_250_000n],
      [allowance.token_account, wallet, 750_000n],
      [allowance.token_account, wallet, 1_000_000n],
    ]);

    const decision = await judge(payment, reader);
    if (decision.kind !== 'allow') throw new Error(JSON.stringify(decision));
    expect(decision.usdcOut).toBe(5_000_000n);
    expect(decision.effects.token_out.reduce((sum, out) => sum + out.amount, 0n)).toBe(5_000_000n);
    expect(decision.effects.lamports_out).toBe(0n);
    // The allowance was read through the reader, once.
    const reads = reader.callsTo('accountOwners').map((call) => call.args[0]);
    expect(
      reads.filter(
        (addresses) => JSON.stringify(addresses) === JSON.stringify([allowance.token_account]),
      ),
    ).toHaveLength(1);
  });

  it('is refused when the account’s delegate is another key', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation({ delegate: stranger }));
    const [rule, why] = refusal(await judge(await pay(fx, reader), reader));
    expect(rule).toBe('wallet_role');
    expect(why).toContain(`its delegate is ${stranger}, not ${wallet}`);
  });

  it('is refused when the account’s owner is another, or the policy names another owner', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation({ owner: stranger }));
    const [rule, why] = refusal(await judge(await pay(fx, reader), reader));
    expect(rule).toBe('wallet_role');
    expect(why).toContain(`it is owned by ${stranger}, not the allowance's owner ${owner}`);

    const honest = chainWith(fx, delegation());
    const otherOwner = { ...allowance, owner: stranger };
    const payment = await buildExactPayment({
      requirements: fx.requirement,
      payer: wallet,
      reader: honest,
      source: 'allowance',
      allowance: otherOwner,
    });
    const [rule2, why2] = refusal(
      await judge(payment, honest, makefunPolicy({ allowance: otherOwner })),
    );
    expect(rule2).toBe('wallet_role');
    expect(why2).toContain(`it is owned by ${owner}, not the allowance's owner ${stranger}`);
  });

  it('is refused when the delegated amount is short of the legs together', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation({ delegated: 4_999_999n }));
    const [rule, why] = refusal(await judge(await pay(fx, reader), reader));
    expect(rule).toBe('wallet_role');
    expect(why).toContain('its delegated amount 4999999 is short of the 5000000 the legs draw');
  });

  it('is refused once the owner revoked, or the account is gone', async () => {
    const fx = door();
    const revoked = chainWith(fx, delegation({ delegate: null }));
    expect(refusal(await judge(await pay(fx, revoked), revoked))[1]).toContain('has no delegate');
    const gone = chainWith(fx, null);
    expect(refusal(await judge(await pay(fx, gone), gone))[1]).toContain('it does not exist');
  });

  it('is refused when the policy names no allowance: the widening is the policy’s alone', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    const [rule, why] = refusal(await judge(await pay(fx, reader), reader, makefunPolicy()));
    expect(rule).toBe('wallet_role');
    expect(why).toContain('not its own token account');
  });

  it('leaves the wallet’s own payments as they were, the allowance never read', async () => {
    const fx = door();
    const reader = chainWith(fx, null);
    const payment = await pay(fx, reader, 'own');
    expect([payment.source, payment.sourceKind]).toEqual([world.tokenAccounts.wallet, 'own']);
    const decision = await judge(payment, reader);
    expect(decision).toMatchObject({ kind: 'allow', usdcOut: 5_000_000n });
    for (const call of reader.callsTo('accountOwners')) {
      expect(call.args[0]).not.toContain(allowance.token_account);
    }
  });

  it('is refused beside a pinned program’s instruction, whose simulated effects would not count it', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    const blockhash = freshBlockhash();
    const compiled = compileWire({
      version: 0,
      feePayer: world.keys.houseFeePayer.address,
      blockhash,
      instructions: [
        getSetComputeUnitLimitInstruction({ units: 200_000 }),
        getSetComputeUnitPriceInstruction({ microLamports: 1n }),
        transferCheckedInstruction({
          source: allowance.token_account as Address,
          mint: world.mint,
          destination: world.vault,
          authority: wallet,
          amount: 1_000_000n,
          decimals: 6,
          owner: world.escrow,
        }),
        { programAddress: PRIZE_ESCROW_PROGRAM, accounts: [], data: DISCRIMINATORS.claim },
      ],
    });
    const decision = await judgeTransaction({
      wire: compiled.wire,
      encoding: 'base64',
      wallet,
      chain: MAKEFUN_CHAIN,
      rails: [rails.pinned],
      policy: makefunPolicy({ allowance }),
      reader,
      quote: { kind: 'x402', origin: MAKEFUN_ORIGIN, requirement: fx.requirement },
    });
    const [rule, why] = refusal(decision);
    expect(rule).toBe('wallet_role');
    expect(why).toContain("is a pinned program's: an allowance pays a token payment only");
  });

  it('is refused when the fee payer is the allowance’s owner: a sponsor never owns what the wallet pays with', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    // The owner pinned as an x402 origin's fee payer, so the judgement reaches the sources.
    const policy = makefunPolicy({
      allowance,
      x402: {
        origins: [
          {
            origin: MAKEFUN_ORIGIN,
            network: MAKEFUN_CHAIN,
            pay_to: world.escrow,
            fee_payer: owner,
          },
        ],
        unlisted_per_day_usdc: 0n,
      },
    });
    const compiled = compileWire({
      version: 0,
      feePayer: owner,
      blockhash: fx.blockhash as Blockhash,
      instructions: [
        getSetComputeUnitLimitInstruction({ units: 20_000 }),
        getSetComputeUnitPriceInstruction({ microLamports: 1n }),
        transferCheckedInstruction({
          source: allowance.token_account as Address,
          mint: world.mint,
          destination: world.vault,
          authority: wallet,
          amount: 5_000_000n,
          decimals: 6,
          owner: world.escrow,
        }),
      ],
    });
    const requirement = {
      ...fx.requirement,
      extra: { ...fx.requirement.extra, feePayer: owner },
    };
    const decision = await judgeTransaction({
      wire: compiled.wire,
      encoding: 'base64',
      wallet,
      chain: MAKEFUN_CHAIN,
      rails: [rails.pinned],
      policy,
      reader,
      quote: { kind: 'x402', origin: MAKEFUN_ORIGIN, requirement },
    });
    const [rule, why] = refusal(decision);
    expect(rule).toBe('wallet_role');
    expect(why).toBe(
      `instruction 2 (token-transfer-checked) draws on the allowance's token account ${allowance.token_account}, but the fee payer ${owner} is the allowance's owner`,
    );
  });
});

describe('the gate: the allowance is drawn by an x402 payment only', () => {
  it('passes the payment bound to its x402 quote', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    expect(await judge(await pay(fx, reader), reader)).toMatchObject({ kind: 'allow' });
  });

  it('refuses the same bytes with no x402 quote, or bound to a send, as a transfer out of an account not its own', async () => {
    const fx = door();
    const reader = chainWith(fx, delegation());
    const payment = await pay(fx, reader);
    const wire = getBase64EncodedWireTransaction(payment.transaction);
    const judged = (quote?: QuoteContext) =>
      judgeTransaction({
        wire,
        encoding: 'base64',
        wallet,
        chain: MAKEFUN_CHAIN,
        rails: [rails.pinned],
        policy: makefunPolicy({ allowance }),
        reader,
        ...(quote === undefined ? {} : { quote }),
      });
    const sent: QuoteContext = {
      kind: 'send',
      to: world.escrow,
      mint: world.mint,
      amount: 5_000_000n,
    };
    for (const decision of [await judged(), await judged(sent)]) {
      const [rule, why] = refusal(decision);
      expect(rule).toBe('wallet_role');
      expect(why).toBe(
        `instruction 2 (token-transfer-checked) draws on the allowance's token account ${allowance.token_account}, but it comes with no x402 quote: the allowance pays x402 exact payments only`,
      );
    }
    // Nothing was read of the allowance: it is refused on the bytes and the quote alone.
    for (const call of reader.callsTo('accountOwners')) {
      expect(call.args[0]).not.toContain(allowance.token_account);
    }
  });
});

describe('buildApproveForOwner: the owner’s approve, unsigned', () => {
  const latest = { blockhash: freshBlockhash(), lastValidBlockHeight: 312_000_150n };
  const reader = { latestBlockhash: async () => latest };

  it('is one ApproveChecked of the owner’s USDC account to this wallet, the owner its only signer', async () => {
    const approve = await buildApproveForOwner({
      owner,
      delegate: wallet,
      mint: world.mint,
      amount: 2_000_000n,
      network: 'solana',
      reader,
    });
    expect(approve.allowance).toEqual(allowance);
    expect(approve.allowance.token_account).toBe(await tokenAccountOf(owner, world.mint));
    expect([approve.network, approve.decimals, approve.amount]).toEqual([
      MAKEFUN_CHAIN,
      6,
      2_000_000n,
    ]);
    expect([approve.blockhash, approve.lastValidBlockHeight]).toEqual([
      latest.blockhash,
      latest.lastValidBlockHeight,
    ]);

    // The owner pays and signs alone; this wallet is never asked to.
    const tx = getTransactionDecoder().decode(Buffer.from(approve.wire, 'base64'));
    expect(Object.entries(tx.signatures)).toEqual([[owner, null]]);
    const decoded = decodeWire(approve.wire, 'base64');
    expect(decoded.feePayer).toBe(owner);
    expect(decoded.version).toBe(0);
    expect(decoded.instructions).toHaveLength(1);
    expect(decoded.instructions[0]?.programAddress).toBe(TOKEN_PROGRAM_ADDRESS);

    const parsed = parseApproveCheckedInstruction(approve.instruction as never);
    expect([
      parsed.accounts.source.address,
      parsed.accounts.mint.address,
      parsed.accounts.delegate.address,
      parsed.accounts.owner.address,
    ]).toEqual([allowance.token_account, world.mint, wallet, owner]);
    expect([parsed.data.amount, parsed.data.decimals]).toEqual([2_000_000n, 6]);
  });

  it('is never signed by this wallet: the gate refuses it before any key', async () => {
    const approve = await buildApproveForOwner({
      owner,
      delegate: wallet,
      mint: world.mint,
      amount: 2_000_000n,
      network: MAKEFUN_CHAIN,
      reader,
    });
    const decision = await judgeTransaction({
      wire: approve.wire,
      encoding: 'base64',
      wallet,
      chain: MAKEFUN_CHAIN,
      rails: [rails.pinned],
      policy: makefunPolicy({ allowance }),
      reader: makefunReader(door(), { blockhashes: [latest.blockhash] }),
    });
    expect(decision).toMatchObject({ kind: 'refuse', rule: 'not_a_signer' });
  });

  it('refuses inputs that make no approve, naming the field and never its value', async () => {
    const base = {
      owner: owner as string,
      delegate: wallet,
      mint: world.mint as string,
      amount: 1n,
      network: MAKEFUN_CHAIN,
      reader,
    };
    const cases: [Partial<typeof base> & { decimals?: number }, string][] = [
      [{ owner: 'not-an-address' }, 'invalid_address'],
      [{ delegate: owner }, 'delegate_is_owner'],
      [{ amount: 0n }, 'invalid_amount'],
      [{ amount: 2n ** 64n }, 'invalid_amount'],
      [{ network: 'eip155:8453' }, 'unsupported_network'],
      [{ mint: stranger }, 'unknown_decimals'],
      [{ decimals: 256 }, 'unknown_decimals'],
    ];
    for (const [change, reason] of cases) {
      const building = buildApproveForOwner({ ...base, ...change });
      await expect(building).rejects.toBeInstanceOf(ApproveRequestError);
      await expect(building).rejects.toMatchObject({ reason });
      const error = await building.catch((e: unknown) => e);
      const message = (error as Error).message;
      for (const value of Object.values(change)) expect(message).not.toContain(String(value));
    }
    const nine = await buildApproveForOwner({ ...base, mint: stranger, decimals: 9 });
    expect(nine.decimals).toBe(9);
  });
});

describe('readAllowance: what the wallet may move now', () => {
  it('is the chain’s delegated amount and balance, the smaller spendable', async () => {
    const fx = door();
    expect(await readAllowance(chainWith(fx, delegation()), allowance, wallet)).toEqual({
      usable: true,
      delegatedAmount: 5_000_000n,
      balance: 10_000_000n,
      spendable: 5_000_000n,
    });
    expect(
      await readAllowance(chainWith(fx, delegation({ balance: 1_000_000n })), allowance, wallet),
    ).toMatchObject({ usable: true, spendable: 1_000_000n });
    expect(
      await readAllowance(chainWith(fx, delegation({ delegate: null })), allowance, wallet),
    ).toMatchObject({ usable: false, why: expect.stringContaining('has no delegate') });
    expect(await readAllowance(chainWith(fx, delegation()), allowance, stranger)).toMatchObject({
      usable: false,
      why: `its delegate is ${wallet}, not ${stranger}`,
    });
    expect(
      await readAllowance(chainWith(fx, delegation()), { ...allowance, owner: 'x' }, wallet),
    ).toMatchObject({ usable: false });
  });
});
