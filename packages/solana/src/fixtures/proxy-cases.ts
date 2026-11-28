import {
  AccountRole,
  type Address,
  createNoopSigner,
  getBase64Decoder,
  type Instruction,
} from '@solana/kit';
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  AuthorityType,
  getApproveInstruction,
  getCloseAccountInstruction,
  getSetAuthorityInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { type ExitCode, type RuleId, resolveChain } from '../contract.ts';
import type {
  AccountOwnerInfo,
  GateDecision,
  GatePolicy,
  Narrowing,
  PinnedRails,
  QuoteContext,
} from '../gate/types.ts';
import { type FixtureKeys, fixtureKeys, tokenAccountOf } from './keys.ts';
import { type FakeChainState, type FakeReader, fakeReader, rentExemptAt } from './reader.ts';
import {
  type CompiledWire,
  compileWire,
  type FixtureVersion,
  type FixtureWire,
  legsTo,
  memoInstruction,
  transferCheckedInstruction,
  type X402Payment,
  type X402PaymentOptions,
  x402OriginPin,
  x402Payment,
  x402Quote,
} from './x402.ts';

/**
 * The 12 gate cases an earlier stand-alone signer proxy was first proved against, rebuilt with kit
 * over fresh keys, each with the context the gate judges it in and the verdict the design wants.
 * The proxy built legacy messages; its "same, plus …" rows are its x402 payment with one
 * instruction appended after the memo, as here.
 */

/** Everything `judgeTransaction` takes beside the wire, its encoding and `now`. */
export interface CaseContext {
  wallet: Address;
  /** CAIP-2. */
  chain: string;
  rails: readonly PinnedRails[];
  policy: GatePolicy;
  reader: FakeReader;
  quote?: QuoteContext;
  narrowing?: Narrowing;
}

/** The verdict a case wants. */
export interface CaseWant {
  /** What `judgeTransaction` answers. The caps are the window's, so an over-cap payment is an allow. */
  gate: GateDecision['kind'];
  /** The exit the whole sign path answers: the gate's, or the window's 7 on an over-cap allow. */
  exit: ExitCode;
  /** The rule the answer names; null when it signs. */
  rule: RuleId | null;
  /** On a gate allow: the rail the decision names. */
  rail?: string;
  /** On a gate allow: the USDC units the decision carries for the window to count. */
  usdcOut?: bigint;
}

export interface GateCase {
  name: string;
  /** The wire as `sign-transaction` reads it from stdin. */
  wire: string;
  encoding: 'base64';
  context: CaseContext;
  want: CaseWant;
  /** What the wire is, as its builder states it (absent for bytes that do not decode). */
  built?: FixtureWire;
}

export interface CaseOptions {
  /** Build for this wallet (a vault's address) instead of a fresh one. */
  wallet?: Address;
  chain?: string;
  mint?: Address;
  /** The version of the rows built on the x402 payment (default legacy, as the proxy built). */
  version?: FixtureVersion;
  /** Use these keys instead of fresh ones (`wallet`, `chain` and `mint` are then ignored). */
  keys?: FixtureKeys;
}

/** The id of the Make.fun-shaped rails file the entry-fee rows are judged against. */
export const PROXY_RAILS_ID = 'makefun-proxy';
/** The memo prefix that rails file pins. */
export const ENTRY_FEE_MEMO_PREFIX = 'make.fun entry fee ';
/** The proxy's entry-fee memo. */
export const ENTRY_FEE_MEMO: string = `${ENTRY_FEE_MEMO_PREFIX}demo-01`;
/** The proxy's entry fee: 4.5 USDC to the pot, 0.5 USDC to the fund. */
export const ENTRY_FEE_POT = 4_500_000n;
export const ENTRY_FEE_FUND = 500_000n;
/** Rent of one 165-byte token account, in lamports: mainnet's 1 488 440 (2026-11-24). */
export const TOKEN_ACCOUNT_RENT: bigint = rentExemptAt(165);

/**
 * The policy the cases run under: caps and allowances of 25 USDC a transaction, 100 a day, a
 * 100 000-lamport daily self-fee allowance and 2 500 bps of unlisted legs, with a 3 000 000-lamport
 * SOL cap, tighter than the wallet's default 10 000 000 and still above every case's rent, and the
 * fixture x402 origin pinned. None of these is a wallet default: the wallet has no default USDC
 * limit and no default self-fee allowance.
 */
export function fixturePolicy(keys: FixtureKeys, overrides: Partial<GatePolicy> = {}): GatePolicy {
  const usdc = resolveChain(keys.chain)?.usdcMint ?? null;
  return {
    self_fee_lamports_per_day: 100_000n,
    sol_cap_lamports: 3_000_000n,
    unlisted_leg_bps: 2500,
    mints: usdc === keys.mint ? {} : { [keys.chain]: [keys.mint] },
    payout_wallets: [],
    x402: { origins: [x402OriginPin(keys)], unlisted_per_day_usdc: 0n },
    relays: [],
    send_to: [],
    text_allow_effects: [],
    per_tx_usdc: 25_000_000n,
    per_day_usdc: 100_000_000n,
    ...overrides,
  };
}

/**
 * A verified Make.fun-shaped rails file naming the fixture's house accounts (the escrow whose
 * token account is the pot's vault, the fund), its mint and the entry-fee memo prefix.
 */
export function proxyRails(keys: FixtureKeys): PinnedRails {
  return {
    payload: {
      v: 1,
      id: PROXY_RAILS_ID,
      version: 1,
      issued_at: '2026-11-23T00:00:00Z',
      cluster: keys.chain,
      origins: ['https://make.fun'],
      fee_payers: [keys.house],
      cosigners: [],
      programs: {},
      accounts: { escrow: keys.escrow, fund: keys.fund },
      mints: [keys.mint],
      memo_prefixes: [ENTRY_FEE_MEMO_PREFIX],
      texts: [],
    },
    signers: [keys.railsSigner],
  };
}

const tokenAccount = (owner: Address, mint: Address, amount: bigint): AccountOwnerInfo => ({
  programOwner: TOKEN_PROGRAM_ADDRESS,
  lamports: TOKEN_ACCOUNT_RENT,
  token: { owner, mint, delegate: null, delegatedAmount: 0n, closeAuthority: null, amount },
});

/**
 * The chain the cases see: the wallet with 0.05 SOL and 1 000 USDC, the sponsor with 1 SOL, a
 * token account for every other owner a fixture pays, and each given wire's blockhash still valid.
 * `lookupTables` is left to the caller.
 */
export async function fixtureChain(
  keys: FixtureKeys,
  wires: readonly CompiledWire[] = [],
): Promise<FakeChainState> {
  const owners = [
    keys.payee,
    ...keys.splitPayees,
    keys.escrow,
    keys.fund,
    keys.stranger,
    keys.sponsor,
  ];
  const accounts: Record<string, AccountOwnerInfo> = {
    [keys.wallet]: { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports: 50_000_000n },
    [keys.sponsor]: { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports: 1_000_000_000n },
    [await tokenAccountOf(keys.wallet, keys.mint)]: tokenAccount(
      keys.wallet,
      keys.mint,
      1_000_000_000n,
    ),
  };
  for (const owner of owners) {
    accounts[await tokenAccountOf(owner, keys.mint)] = tokenAccount(owner, keys.mint, 0n);
  }
  return { accounts, blockhashes: wires.map((wire) => wire.lifetime) };
}

/**
 * The entry fee as the proxy built it: legacy, the wallet the fee payer and only signer, a memo
 * `make.fun entry fee demo-01`, then 4.5 USDC to `potOwner`'s token account and 0.5 USDC to the
 * fund's. The quote's pot owner is the escrow; any other is "the pot leg sent elsewhere".
 */
export async function proxyEntryFee(keys: FixtureKeys, potOwner: Address): Promise<FixtureWire> {
  const legs = await legsTo(keys, [
    { owner: potOwner, amount: ENTRY_FEE_POT },
    { owner: keys.fund, amount: ENTRY_FEE_FUND },
  ]);
  const compiled = compileWire({
    version: 'legacy',
    feePayer: keys.wallet,
    instructions: [memoInstruction(ENTRY_FEE_MEMO), ...legs.map(transferCheckedInstruction)],
  });
  return {
    ...compiled,
    feePayer: keys.wallet,
    signers: [keys.wallet],
    legs,
    creates: [],
    memos: [ENTRY_FEE_MEMO],
    lookupTables: {},
  };
}

/** The `--expect` the entry fee is quoted with: the pot to the escrow's vault, the fund leg, the memo. */
export async function entryFeeNarrowing(keys: FixtureKeys): Promise<Narrowing> {
  return {
    expect: {
      to: [
        {
          token_account: await tokenAccountOf(keys.escrow, keys.mint),
          amount: ENTRY_FEE_POT.toString(),
        },
        {
          token_account: await tokenAccountOf(keys.fund, keys.mint),
          amount: ENTRY_FEE_FUND.toString(),
        },
      ],
      memo: ENTRY_FEE_MEMO,
    },
  };
}

interface Built {
  keys: FixtureKeys;
  version: FixtureVersion;
}

async function keysFor(options: CaseOptions): Promise<Built> {
  const keys =
    options.keys ??
    (await fixtureKeys({
      ...(options.wallet === undefined ? {} : { wallet: options.wallet }),
      ...(options.chain === undefined ? {} : { chain: options.chain }),
      ...(options.mint === undefined ? {} : { mint: options.mint }),
    }));
  return { keys, version: options.version ?? 'legacy' };
}

const allow = (rail: string, usdcOut: bigint): CaseWant => ({
  gate: 'allow',
  exit: 0,
  rule: null,
  rail,
  usdcOut,
});
const refuse = (rule: RuleId): CaseWant => ({ gate: 'refuse', exit: 4, rule });
const unexplained = (rule: RuleId): CaseWant => ({ gate: 'unexplained', exit: 6, rule });

/** An x402 row: the payment, its quote, a reader over the fixture chain. */
async function x402Case(
  { keys, version }: Built,
  name: string,
  want: CaseWant,
  options: X402PaymentOptions = {},
  more: { policy?: Partial<GatePolicy>; chain?: Partial<FakeChainState> } = {},
): Promise<GateCase> {
  const payment: X402Payment = await x402Payment(keys, { version, ...options });
  return {
    name,
    wire: payment.wire,
    encoding: 'base64',
    context: {
      wallet: keys.wallet,
      chain: keys.chain,
      rails: [],
      policy: fixturePolicy(keys, more.policy),
      reader: fakeReader({ ...(await fixtureChain(keys, [payment])), ...more.chain }),
      quote: x402Quote(payment),
    },
    want,
    built: payment,
  };
}

async function entryFeeCase(
  keys: FixtureKeys,
  name: string,
  potOwner: Address,
  want: CaseWant,
): Promise<GateCase> {
  const fee = await proxyEntryFee(keys, potOwner);
  return {
    name,
    wire: fee.wire,
    encoding: 'base64',
    context: {
      wallet: keys.wallet,
      chain: keys.chain,
      rails: [proxyRails(keys)],
      policy: fixturePolicy(keys),
      reader: fakeReader(await fixtureChain(keys, [fee])),
      narrowing: await entryFeeNarrowing(keys),
    },
    want,
    built: fee,
  };
}

/**
 * The proxy's 12 cases, in its order, with the design's verdicts:
 *
 * 1. x402 exact 1.5 USDC: signed (rail: the pinned origin).
 * 2. 500 USDC against the 25 USDC cap: the gate allows; the window answers 7 `over_budget`.
 * 3. a 1 SOL System transfer out of the wallet: 4 `wallet_role`.
 * 4. an unknown program: 6 `unexplained_instruction`.
 * 5. a token `Approve` of the wallet's account to a stranger: 4 `wallet_role`.
 * 6. `CreateIdempotent` funded by the sponsor: signed.
 * 7. `CreateIdempotent` funded by the wallet with `sol_cap_lamports` 0, on a transaction the
 *    sponsor pays for: 4 `wallet_role` (no cap lets the wallet fund rent on a transaction another
 *    key pays for).
 * 8. a v0 message loading accounts from a lookup table the reader does not hold: 6
 *    `lookups_unresolved` (the same message resolved by the reader is in `moreCases`: signed).
 * 9. a third required signer (the stranger, signing the memo): 4 `unknown_signer`.
 * 10. the Make.fun entry fee as quoted, the wallet paying its own fee under the self-fee
 *     allowance: signed (rail: the rails id).
 * 11. the same with the pot leg sent to a stranger's token account: 90% of the total to an
 *     unlisted destination, above `unlisted_leg_bps`, so held: 5 `destination_needs_owner`
 *     (the destination rule runs before `--expect` narrowing).
 * 12. truncated bytes: 6 `undecodable`.
 */
export async function proxyCases(options: CaseOptions = {}): Promise<GateCase[]> {
  const built = await keysFor(options);
  const { keys } = built;
  const walletAccount = await tokenAccountOf(keys.wallet, keys.mint);
  const origin = x402OriginPin(keys).origin;
  const systemTransfer: Instruction = getTransferSolInstruction({
    source: createNoopSigner(keys.wallet),
    destination: keys.stranger,
    amount: 1_000_000_000n,
  });
  const unknown: Instruction = {
    programAddress: keys.unknownProgram,
    accounts: [{ address: keys.wallet, role: AccountRole.READONLY }],
    data: Uint8Array.of(9),
  };
  const approve: Instruction = getApproveInstruction({
    source: walletAccount,
    delegate: keys.stranger,
    owner: createNoopSigner(keys.wallet),
    amount: 2n ** 64n - 1n,
  });
  const lookupRow = await x402Case(
    { keys, version: 0 },
    'v0 message that loads accounts from a lookup table, unresolved',
    unexplained('lookups_unresolved'),
    { lookupTable: true },
  );
  const first = await x402Case(
    built,
    'x402 exact: 1.5 USDC, sponsor pays the fee',
    allow(origin, 1_500_000n),
  );
  const truncated = first.built?.bytes ?? new Uint8Array();
  return [
    first,
    await x402Case(
      built,
      'same, 500 USDC against a 25 USDC cap',
      { ...allow(origin, 500_000_000n), exit: 7, rule: 'over_budget' },
      { amount: 500_000_000n },
    ),
    await x402Case(
      built,
      'same, plus a 1 SOL System transfer out of the wallet',
      refuse('wallet_role'),
      { after: [systemTransfer] },
    ),
    await x402Case(built, 'same, plus an unknown program', unexplained('unexplained_instruction'), {
      after: [unknown],
    }),
    await x402Case(built, 'same, plus a token Approve to a stranger', refuse('wallet_role'), {
      after: [approve],
    }),
    await x402Case(
      built,
      'same, plus CreateIdempotent funded by the sponsor',
      allow(origin, 1_500_000n),
      { create: 'sponsor' },
    ),
    await x402Case(
      built,
      'same, CreateIdempotent funded by the wallet (0 rent allowed)',
      refuse('wallet_role'),
      { create: 'wallet' },
      { policy: { sol_cap_lamports: 0n } },
    ),
    lookupRow,
    await x402Case(built, 'a third required signer', refuse('unknown_signer'), {
      memoSigners: [keys.stranger],
    }),
    await entryFeeCase(
      keys,
      'make.fun entry fee: memo + pot + fund legs, as quoted',
      keys.escrow,
      allow(PROXY_RAILS_ID, ENTRY_FEE_POT + ENTRY_FEE_FUND),
    ),
    await entryFeeCase(keys, 'make.fun entry fee with the pot leg sent elsewhere', keys.stranger, {
      gate: 'hold',
      exit: 5,
      rule: 'destination_needs_owner',
    }),
    {
      name: 'truncated bytes',
      wire: getBase64Decoder().decode(truncated.subarray(0, Math.floor(truncated.length / 2))),
      encoding: 'base64',
      context: first.context,
      want: unexplained('undecodable'),
    },
  ];
}

/**
 * The cases beside the proxy's: the lookup-table message once the reader resolves it (signed: the
 * design's rule, where the proxy only refused), a durable-nonce payment (4 `durable_nonce`), and
 * the x402 payment plus a token `SetAuthority` or `CloseAccount` of the wallet's own token
 * account to a stranger (4 `wallet_role`).
 */
export async function moreCases(options: CaseOptions = {}): Promise<GateCase[]> {
  const built = await keysFor(options);
  const { keys } = built;
  const walletAccount = await tokenAccountOf(keys.wallet, keys.mint);
  const origin = x402OriginPin(keys).origin;
  const resolved = await x402Payment(keys, { version: 0, lookupTable: true });
  const setAuthority: Instruction = getSetAuthorityInstruction({
    owned: walletAccount,
    owner: createNoopSigner(keys.wallet),
    authorityType: AuthorityType.AccountOwner,
    newAuthority: keys.stranger,
  });
  const closeAccount: Instruction = getCloseAccountInstruction({
    account: walletAccount,
    destination: keys.stranger,
    owner: createNoopSigner(keys.wallet),
  });
  return [
    {
      name: 'v0 message that loads accounts from a lookup table, resolved by the reader',
      wire: resolved.wire,
      encoding: 'base64',
      context: {
        wallet: keys.wallet,
        chain: keys.chain,
        rails: [],
        policy: fixturePolicy(keys),
        reader: fakeReader({
          ...(await fixtureChain(keys, [resolved])),
          lookupTables: resolved.lookupTables,
        }),
        quote: x402Quote(resolved),
      },
      want: allow(origin, 1_500_000n),
      built: resolved,
    },
    await x402Case(built, 'same, with a durable nonce lifetime', refuse('durable_nonce'), {
      durableNonce: true,
    }),
    await x402Case(
      built,
      "same, plus a token SetAuthority handing the wallet's account to a stranger",
      refuse('wallet_role'),
      { after: [setAuthority] },
    ),
    await x402Case(
      built,
      "same, plus a token CloseAccount of the wallet's account to a stranger",
      refuse('wallet_role'),
      { after: [closeAccount] },
    ),
  ];
}
