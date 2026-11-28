import { AccountRole, type Address, type Instruction } from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  getApproveInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import type { X402ExactRequirement } from '../gate/types.ts';
import {
  compileFixture,
  ENTRY_FEE_MEMO_PREFIX,
  ENTRY_FEE_MEMO_PROGRAM,
  type Ledger,
  MAKEFUN_CHAIN,
  type MakefunTransaction,
  type MakefunWorld,
  noop,
  RENT,
  randomAddress,
  tokenAccountInfo,
  worldAccounts,
} from './rails.ts';

/**
 * Make.fun's entry-fee transactions: a legacy message whose instructions are a memo
 * `make.fun entry fee <slug>` on SPL Memo v3, then `TransferChecked` of the pot's share to the
 * escrow's vault, of the fund's share to the fund's token account and, for a creator share,
 * `CreateIdempotent` of the creator's token account and `TransferChecked` to it; the quote's
 * 32-byte reference rides read-only on the first transfer. In the wallet-paid quote the paying
 * wallet is the fee payer and only signer. Beside it: the house-paid shape, the entry fee's x402
 * door, and the wrong-leg, wrong-memo and extra-instruction variants.
 */

/** A quote's amounts and accounts, as Make.fun's quote answers them. */
export interface EntryFeeQuote {
  slug: string;
  memo: string;
  /** The Solana Pay reference: 32 random bytes as an address. */
  reference: Address;
  mint: Address;
  decimals: number;
  /** The whole fee. */
  amount: bigint;
  pot: bigint;
  fund: bigint;
  creator: bigint;
  vault: Address;
  /** The fund's token account (null with no fund share). */
  fundAccount: Address | null;
  /** The creator's token account (null with no creator share). */
  creatorAccount: Address | null;
  creatorWallet: Address | null;
  /** The paying wallet and its token account. */
  payer: Address;
  payerTokenAccount: Address;
}

export interface EntryFeeOptions {
  /** Default `paid-bounty`. */
  slug?: string;
  /** The whole fee in base units. Default 5 USDC. */
  amount?: bigint;
  /** The fund's share. Default 15 % of the default fee (0.75 USDC). */
  fund?: bigint;
  /** The creator's share. Default 0 (no creator leg). */
  creator?: bigint;
  /** Default a fresh one. */
  reference?: Address;
  /**
   * Who pays the network fee: the wallet (the wallet-paid quote) or the house fee payer (the
   * house-paid one). Default the wallet.
   */
  feePayer?: 'wallet' | 'house';
}

/** An entry-fee transaction with the quote it was built from. */
export interface EntryFeeFixture extends MakefunTransaction {
  quote: EntryFeeQuote;
}

/** The entry fee's x402 door's payment with the challenge it answers. */
export interface EntryFeeX402Fixture extends EntryFeeFixture {
  requirement: X402ExactRequirement;
}

/** The quote `o` describes for the world's wallet, with Make.fun's split rule. */
export function entryFeePlan(world: MakefunWorld, o: EntryFeeOptions = {}): EntryFeeQuote {
  const slug = o.slug ?? 'paid-bounty';
  const amount = o.amount ?? 5_000_000n;
  const fund = o.fund ?? 750_000n;
  const creator = o.creator ?? 0n;
  if (amount <= 0n || fund < 0n || creator < 0n || fund + creator > amount) {
    throw new RangeError(`an entry fee of ${amount} cannot carry ${fund} and ${creator}`);
  }
  return {
    slug,
    memo: `${ENTRY_FEE_MEMO_PREFIX}${slug}`,
    reference: o.reference ?? randomAddress(),
    mint: world.mint,
    decimals: world.decimals,
    amount,
    pot: amount - fund - creator,
    fund,
    creator,
    vault: world.vault,
    fundAccount: fund > 0n ? world.tokenAccounts.fund : null,
    creatorAccount: creator > 0n ? world.tokenAccounts.creator : null,
    creatorWallet: creator > 0n ? world.keys.creator.address : null,
    payer: world.keys.wallet.address,
    payerTokenAccount: world.tokenAccounts.wallet,
  };
}

interface Legs {
  /** Where the pot's share goes (the vault, unless a variant sends it elsewhere). */
  potTo: Address;
  /** Whether the creator's token account is created first (the wallet-paid quote) or must exist. */
  createCreator: boolean;
  /** The payer of a `CreateIdempotent`. */
  funder: Address;
  /** Whether the reference is appended to the first transfer. */
  reference: boolean;
}

function memoInstruction(text: string): Instruction {
  return getAddMemoInstruction({ memo: text }, { programAddress: ENTRY_FEE_MEMO_PROGRAM });
}

function legInstructions(q: EntryFeeQuote, legs: Legs): Instruction[] {
  const transfer = (destination: Address, amount: bigint): Instruction =>
    getTransferCheckedInstruction({
      source: q.payerTokenAccount,
      mint: q.mint,
      destination,
      authority: noop(q.payer),
      amount,
      decimals: q.decimals,
    });
  const out: { ix: Instruction; transfer: boolean }[] = [];
  if (q.pot > 0n) out.push({ ix: transfer(legs.potTo, q.pot), transfer: true });
  if (q.fund > 0n && q.fundAccount !== null) {
    out.push({ ix: transfer(q.fundAccount, q.fund), transfer: true });
  }
  if (q.creator > 0n && q.creatorAccount !== null && q.creatorWallet !== null) {
    if (legs.createCreator) {
      out.push({
        ix: getCreateAssociatedTokenIdempotentInstruction({
          payer: noop(legs.funder),
          ata: q.creatorAccount,
          owner: q.creatorWallet,
          mint: q.mint,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        }),
        transfer: false,
      });
    }
    out.push({ ix: transfer(q.creatorAccount, q.creator), transfer: true });
  }
  const first = legs.reference ? out.findIndex((l) => l.transfer) : -1;
  return out.map(({ ix }, i) =>
    i === first
      ? {
          ...ix,
          accounts: [...(ix.accounts ?? []), { address: q.reference, role: AccountRole.READONLY }],
        }
      : ix,
  );
}

interface Shape {
  name: string;
  version: 'legacy' | 0;
  feePayer: Address;
  memo: string;
  potTo: Address;
  /** `x402`: limit, price, legs, memo, no reference; `quote`: memo, legs with the reference. */
  layout: 'quote' | 'x402';
  extra?: Instruction;
  /** What the extra instruction does on the ledger. */
  extraEffect?: (ledger: Ledger) => void;
}

/**
 * The door's compute unit limit as agentpay's `exact` builder sets it: 20 000, and 8 000 more per
 * split leg (the fund's, the creator's). Written out here, not imported, so the builder's tests
 * compare against an independent statement of it.
 */
function x402DoorUnitLimit(q: EntryFeeQuote): number {
  const splits = (q.fund > 0n ? 1 : 0) + (q.creator > 0n ? 1 : 0);
  return 20_000 + 8_000 * splits;
}

function build(world: MakefunWorld, q: EntryFeeQuote, s: Shape): EntryFeeFixture {
  const wallet = world.keys.wallet.address;
  const housePays = s.feePayer !== wallet;
  // A house-paid message is answered only when every destination already exists: no
  // CreateIdempotent, the creator's token account already there.
  const createCreator = !housePays;
  const legs = legInstructions(q, {
    potTo: s.potTo,
    createCreator,
    funder: wallet,
    reference: s.layout === 'quote',
  });
  const instructions =
    s.layout === 'quote'
      ? [memoInstruction(s.memo), ...legs]
      : [
          getSetComputeUnitLimitInstruction({ units: x402DoorUnitLimit(q) }),
          getSetComputeUnitPriceInstruction({ microLamports: 1n }),
          ...legs,
          memoInstruction(s.memo),
        ];
  if (s.extra !== undefined) instructions.push(s.extra);
  const before = worldAccounts(world, {
    creatorTokenAccount: !createCreator,
    strangerTokenAccount: s.potTo === world.tokenAccounts.stranger,
  });
  const fixture = compileFixture({
    name: s.name,
    version: s.version,
    feePayer: s.feePayer,
    instructions,
    before,
    unitsConsumed: q.creator > 0n ? 42_000n : 18_000n,
    effect: (ledger) => {
      if (q.pot > 0n) ledger.tokens(q.payerTokenAccount, s.potTo, q.pot);
      if (q.fund > 0n && q.fundAccount !== null) {
        ledger.tokens(q.payerTokenAccount, q.fundAccount, q.fund);
      }
      if (q.creator > 0n && q.creatorAccount !== null && q.creatorWallet !== null) {
        ledger.create(q.creatorAccount, tokenAccountInfo(q.creatorWallet, 0n), wallet);
        ledger.tokens(q.payerTokenAccount, q.creatorAccount, q.creator);
      }
      s.extraEffect?.(ledger);
    },
  });
  return { ...fixture, quote: q };
}

function feePayerOf(world: MakefunWorld, o: EntryFeeOptions): Address {
  return o.feePayer === 'house' ? world.keys.houseFeePayer.address : world.keys.wallet.address;
}

/** The wallet-paid quote: legacy, the wallet the fee payer and only signer. */
export function entryFeeQuote(world: MakefunWorld, o: EntryFeeOptions = {}): EntryFeeFixture {
  const q = entryFeePlan(world, o);
  return build(world, q, {
    name: o.feePayer === 'house' ? 'entry fee, house-paid' : 'entry fee, wallet-paid',
    version: 'legacy',
    feePayer: feePayerOf(world, o),
    memo: q.memo,
    potTo: q.vault,
    layout: 'quote',
  });
}

/**
 * The house-paid quote: the same instructions with the house fee payer first and the wallet
 * the second signer; a creator's token account must already exist, so none is created.
 */
export function entryFeeHousePaid(
  world: MakefunWorld,
  o: Omit<EntryFeeOptions, 'feePayer'> = {},
): EntryFeeFixture {
  return entryFeeQuote(world, { ...o, feePayer: 'house' });
}

/**
 * The x402 door's payment and its challenge: a version-0 message with no
 * lookup table, the house fee payer named in no instruction, a compute unit limit (20 000 and
 * 8 000 a split) and price (1 micro-lamport), one
 * `TransferChecked` per leg from the wallet's token account to the token account of that leg's
 * `payTo` (the escrow's for the remainder, then the splits), one memo equal to `extra.memo`.
 */
export function entryFeeX402Door(
  world: MakefunWorld,
  o: Omit<EntryFeeOptions, 'feePayer'> = {},
): EntryFeeX402Fixture {
  const q = entryFeePlan(world, o);
  const house = world.keys.houseFeePayer.address;
  const fixture = build(world, q, {
    name: 'entry fee, x402 door',
    version: 0,
    feePayer: house,
    memo: q.memo,
    potTo: q.vault,
    layout: 'x402',
  });
  const splits: { payTo: string; amount: string }[] = [];
  if (q.fund > 0n) splits.push({ payTo: world.keys.fund.address, amount: q.fund.toString() });
  if (q.creator > 0n && q.creatorWallet !== null) {
    splits.push({ payTo: q.creatorWallet, amount: q.creator.toString() });
  }
  const requirement: X402ExactRequirement = {
    scheme: 'exact',
    network: MAKEFUN_CHAIN,
    asset: q.mint,
    amount: q.amount.toString(),
    payTo: world.escrow,
    maxTimeoutSeconds: 60,
    extra: {
      feePayer: house,
      memo: q.memo,
      recentBlockhash: fixture.blockhash,
      lastValidBlockHeight: Number(fixture.lastValidBlockHeight),
      transactionVersions: [0],
      splits,
    },
  };
  return { ...fixture, requirement };
}

/**
 * The wallet-paid quote (or the house-paid one) with the pot's leg sent to a stranger's token
 * account.
 */
export function entryFeeWrongLeg(world: MakefunWorld, o: EntryFeeOptions = {}): EntryFeeFixture {
  const q = entryFeePlan(world, o);
  return build(world, q, {
    name: 'entry fee, pot leg to a stranger',
    version: 'legacy',
    feePayer: feePayerOf(world, o),
    memo: q.memo,
    potTo: world.tokenAccounts.stranger,
    layout: 'quote',
  });
}

/**
 * The wallet-paid quote (or the house-paid one) whose memo does not open with
 * `make.fun entry fee `.
 */
export function entryFeeWrongMemo(world: MakefunWorld, o: EntryFeeOptions = {}): EntryFeeFixture {
  const q = entryFeePlan(world, o);
  return build(world, q, {
    name: 'entry fee, wrong memo',
    version: 'legacy',
    feePayer: feePayerOf(world, o),
    memo: `make.fun prize ${q.slug}`,
    potTo: q.vault,
    layout: 'quote',
  });
}

export interface ExtraInstructionOptions extends EntryFeeOptions {
  /**
   * What rides after the legs: a token `Approve` of the wallet's token account to a stranger
   * (default), or a System transfer of 0.001 SOL from the wallet to a stranger.
   */
  extra?: 'approve' | 'system-transfer';
}

/** The wallet-paid quote (or the house-paid one) with one more instruction after the legs. */
export function entryFeeExtraInstruction(
  world: MakefunWorld,
  o: ExtraInstructionOptions = {},
): EntryFeeFixture {
  const q = entryFeePlan(world, o);
  const wallet = world.keys.wallet.address;
  const stranger = world.keys.stranger.address;
  const approve = (o.extra ?? 'approve') === 'approve';
  const amount = approve ? q.amount : 1_000_000n;
  return build(world, q, {
    name: approve ? 'entry fee, with an Approve' : 'entry fee, with a SOL transfer',
    version: 'legacy',
    feePayer: feePayerOf(world, o),
    memo: q.memo,
    potTo: q.vault,
    layout: 'quote',
    extra: approve
      ? getApproveInstruction({
          source: q.payerTokenAccount,
          delegate: stranger,
          owner: noop(wallet),
          amount,
        })
      : getTransferSolInstruction({ source: noop(wallet), destination: stranger, amount }),
    extraEffect: (ledger) =>
      approve
        ? ledger.delegate(q.payerTokenAccount, stranger, amount)
        : ledger.lamports(wallet, stranger, amount),
  });
}

/**
 * Rent a quote makes the wallet pay: a creator's token account when the wallet-paid quote
 * creates it.
 */
export function entryFeeRent(fixture: EntryFeeFixture): bigint {
  return fixture.quote.creator > 0n && fixture.feePayer === fixture.quote.payer
    ? RENT.tokenAccount
    : 0n;
}
