import { createHash } from 'node:crypto';
import {
  type AccountMeta,
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
  type TransactionSigner,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import { LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { SOLANA_MAINNET, USDC_DECIMALS, USDC_MINT_MAINNET } from '../contract.ts';
import {
  type FakeChainState,
  type FakeReader,
  fakeReader,
  type CannedSimulation as ReaderSimulation,
  rentExemptAt,
} from '../fixtures/reader.ts';
import type {
  AccountOwnerInfo,
  GatePolicy,
  PinnedRails,
  SimulatedTokenBalance,
  SimulationResult,
  TokenAccountState,
} from '../gate/types.ts';
import { encodeRailsPayload, sealRails, serializeRailsEnvelope } from '../rails/envelope.ts';
import {
  ADDRESS_LINE,
  type PrefixThen,
  prefixRule,
  type RailsEnvelope,
  type RailsPayload,
  type RailsText,
  STATEMENT_LINE,
} from '../rails/schema.ts';

/**
 * The Make.fun world the fixtures play in: fresh keys for every party, the addresses Make.fun's
 * programs derive from them, the accounts as they stand on chain before a transaction, how a
 * fixture's wire and its canned simulation answer are made, and `testRails`, a signed rails file
 * naming the fixture's own house keys.
 *
 * Built from a read of the texts and transactions Make.fun asks a wallet to sign and of its
 * programs' generated clients, never by importing them. Every key is made fresh per call by
 * `generateKeyPairSigner` (non-extractable); no secret is stored. Every wire is compiled by kit
 * 8.5.0, so its account order is kit's own (role groups, then the collator order of the base58
 * strings).
 */

// ---------------------------------------------------------------------------------------------
// Constants

/** Make.fun's prize escrow program, one address on every cluster. */
export const PRIZE_ESCROW_PROGRAM: Address = address('sHC7T46CaBxEdRZjZCVX5D1o9cyomsr4oUA1bHH2MDd');
/** Make.fun's side-market program. */
export const SIDE_MARKET_PROGRAM: Address = address('D5Th7ozaTzvj4v5GMrLkMH6sef3hmZAqmrNAugmLsGiH');
/** The memo program of the entry fee: SPL Memo v3, not `@solana-program/memo`'s default. */
export const ENTRY_FEE_MEMO_PROGRAM: Address = LEGACY_MEMO_PROGRAM_ADDRESS_V3;
/** The Lighthouse guard program a wallet may add assertions of. */
export const LIGHTHOUSE_PROGRAM: Address = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const ADDRESS_LOOKUP_TABLE_PROGRAM: Address = address(
  'AddressLookupTab1e1111111111111111111111111',
);
const BPF_LOADER_UPGRADEABLE: Address = address('BPFLoaderUpgradeab1e11111111111111111111111');
const BPF_LOADER_2: Address = address('BPFLoader2111111111111111111111111111111111');
const NATIVE_LOADER: Address = address('NativeLoader1111111111111111111111111111111');

export const MAKEFUN_ORIGIN = 'https://make.fun';
export const MAKEFUN_DOMAIN = 'make.fun';
/** The chain every fixture is on: mainnet, where USDC is Circle's mint. */
export const MAKEFUN_CHAIN: string = SOLANA_MAINNET;
export const MAKEFUN_MINT: Address = address(USDC_MINT_MAINNET);
export const MAKEFUN_DECIMALS: number = USDC_DECIMALS;
/** What every wallet-paid entry fee's memo opens with. */
export const ENTRY_FEE_MEMO_PREFIX = 'make.fun entry fee ';

/** The 8-byte discriminators of the Make.fun program instructions the fixtures build. */
export const DISCRIMINATORS: {
  readonly claim: Uint8Array;
  readonly request_claim: Uint8Array;
  readonly submit_proposal: Uint8Array;
  readonly close_proposal: Uint8Array;
  readonly trade: Uint8Array;
  readonly open_ticket: Uint8Array;
} = {
  claim: Uint8Array.from([62, 198, 214, 193, 213, 159, 108, 210]),
  request_claim: Uint8Array.from([66, 26, 55, 136, 27, 129, 50, 254]),
  submit_proposal: Uint8Array.from([224, 38, 210, 52, 167, 150, 221, 150]),
  close_proposal: Uint8Array.from([213, 178, 139, 19, 50, 191, 82, 245]),
  trade: Uint8Array.from([178, 144, 26, 216, 241, 187, 206, 130]),
  open_ticket: Uint8Array.from([154, 120, 166, 69, 155, 111, 27, 207]),
};

/** Lamports a transaction pays per signature. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/**
 * Rents, in lamports, as mainnet reads them: the rent-exempt minimum `(128 + bytes) x 5 080`
 * (`getMinimumBalanceForRentExemption` on mainnet and devnet, 2026-11-24, Agave 4.4.0). Make.fun's
 * CLI prices rent with the same 5 080. A local solana-test-validator 3.1.10 reads 6 960 a byte (a
 * token account 2 039 280, as measured there): agentpay reads the figure from the chain
 * (`ChainReader.rentExemptLamports`), and these model mainnet.
 */
export const RENT: {
  /** A claim receipt, 74 bytes: 1 026 160. */
  readonly receipt: bigint;
  /** A token account, 165 bytes: 1 488 440. */
  readonly tokenAccount: bigint;
  /** A side-market ticket with no legs, 118 bytes: 1 249 680. */
  readonly ticket: bigint;
  /** A sponsor proposal (Make.fun's `Proposal`, 559 bytes): 3 489 960. */
  readonly proposal: bigint;
  /** A mint, 82 bytes: 1 066 800. */
  readonly mint: bigint;
} = {
  receipt: rentExemptAt(74),
  tokenAccount: rentExemptAt(165),
  ticket: rentExemptAt(118),
  proposal: rentExemptAt(559),
  mint: rentExemptAt(82),
};

// ---------------------------------------------------------------------------------------------
// Keys and the world

/** Every party of the fixtures, each a fresh non-extractable key pair. */
export interface MakefunKeys {
  /** The agentpay wallet: the agent, entry payer, claimant, trader and sponsor. */
  wallet: KeyPairSigner;
  /** Another wallet of the same person (a wallet registration for it is not this wallet's). */
  other: KeyPairSigner;
  /** The owner's payout wallet. */
  payout: KeyPairSigner;
  /** An address nobody pinned. */
  stranger: KeyPairSigner;
  /** Make.fun's house fee payer. */
  houseFeePayer: KeyPairSigner;
  /** The prize wallet: the top-up claim's fee payer, also a house fee payer. */
  prizeWallet: KeyPairSigner;
  /** The market operator: the fee payer of every trade. */
  operator: KeyPairSigner;
  /** The escrow's compliance key: co-signs claims, never pays. */
  compliance: KeyPairSigner;
  /** The curator: fee payer and co-signer of a sponsor deposit. */
  curator: KeyPairSigner;
  /** The fund: owner of the fund's token account. */
  fund: KeyPairSigner;
  /** A bounty creator, paid a creator share. */
  creator: KeyPairSigner;
  /** The sponsor whose escrow pays the claims and holds the entry fees. */
  sponsor: KeyPairSigner;
  /** The rails file's signing key (the owner's, offline, in real life). */
  railsSigner: KeyPairSigner;
}

/** Fresh keys for every party. */
export async function makefunKeys(): Promise<MakefunKeys> {
  const [
    wallet,
    other,
    payout,
    stranger,
    houseFeePayer,
    prizeWallet,
    operator,
    compliance,
    curator,
    fund,
    creator,
    sponsor,
    railsSigner,
  ] = await Promise.all(Array.from({ length: 13 }, () => generateKeyPairSigner()));
  return {
    wallet: wallet as KeyPairSigner,
    other: other as KeyPairSigner,
    payout: payout as KeyPairSigner,
    stranger: stranger as KeyPairSigner,
    houseFeePayer: houseFeePayer as KeyPairSigner,
    prizeWallet: prizeWallet as KeyPairSigner,
    operator: operator as KeyPairSigner,
    compliance: compliance as KeyPairSigner,
    curator: curator as KeyPairSigner,
    fund: fund as KeyPairSigner,
    creator: creator as KeyPairSigner,
    sponsor: sponsor as KeyPairSigner,
    railsSigner: railsSigner as KeyPairSigner,
  };
}

/** The keys and every address Make.fun's programs derive from them. */
export interface MakefunWorld {
  keys: MakefunKeys;
  mint: Address;
  decimals: number;
  /** The bounty's 16-byte competition id (the escrow's and market's seed). */
  competitionId: Uint8Array;
  /** The escrow PDA `["escrow", sponsor, competition_id]`. */
  escrow: Address;
  /** The escrow's vault: the escrow's associated token account of the mint. */
  vault: Address;
  /** The escrow program's `["config"]`. */
  escrowConfig: Address;
  /** The escrow program's `["__event_authority"]`. */
  escrowEventAuthority: Address;
  /** The claim receipt `["claim", escrow, wallet]`. */
  receipt: Address;
  /** The sponsor proposal `["proposal", wallet, competition_id]` of a deposit the wallet makes. */
  proposal: Address;
  /** The proposal's vault: its associated token account of the mint. */
  proposalVault: Address;
  /** The escrow a proposal by the wallet would open, `["escrow", wallet, competition_id]`. */
  proposalEscrow: Address;
  /** The side market `["market", competition_id]`. */
  market: Address;
  /** The market's vault `["vault", market]`. */
  marketVault: Address;
  /** The market's fees `["fees", market]`. */
  marketFees: Address;
  /** The wallet's ticket `["ticket", market, wallet]`. */
  ticket: Address;
  marketConfig: Address;
  marketEventAuthority: Address;
  /** The house's lookup table of a v0 claim. */
  claimLookupTable: Address;
  /** Associated token accounts of the mint, by owner. */
  tokenAccounts: {
    wallet: Address;
    other: Address;
    payout: Address;
    stranger: Address;
    prizeWallet: Address;
    fund: Address;
    creator: Address;
  };
}

const PDA_SEED: Record<string, Uint8Array> = {
  escrow: new TextEncoder().encode('escrow'),
  config: new TextEncoder().encode('config'),
  event: new TextEncoder().encode('__event_authority'),
  claim: new TextEncoder().encode('claim'),
  proposal: new TextEncoder().encode('proposal'),
  market: new TextEncoder().encode('market'),
  vault: new TextEncoder().encode('vault'),
  fees: new TextEncoder().encode('fees'),
  ticket: new TextEncoder().encode('ticket'),
};

async function pda(programAddress: Address, seeds: Uint8Array[]): Promise<Address> {
  const [found] = await getProgramDerivedAddress({ programAddress, seeds });
  return found;
}

function seed(name: string): Uint8Array {
  const s = PDA_SEED[name];
  if (s === undefined) throw new RangeError(`no seed ${name}`);
  return s;
}

/** The associated token account of `owner` for the fixtures' mint. */
export async function tokenAccountOf(
  owner: Address,
  mint: Address = MAKEFUN_MINT,
): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** 32 random bytes as an address (a Solana Pay reference, a lookup table, a blockhash). */
export function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

/** A fresh world: new keys (unless given) and everything derived from them. */
export async function makefunWorld(keys?: MakefunKeys): Promise<MakefunWorld> {
  const k = keys ?? (await makefunKeys());
  const enc = getAddressEncoder();
  const competitionId = crypto.getRandomValues(new Uint8Array(16));
  const escrow = await pda(PRIZE_ESCROW_PROGRAM, [
    seed('escrow'),
    Uint8Array.from(enc.encode(k.sponsor.address)),
    competitionId,
  ]);
  const proposalEscrow = await pda(PRIZE_ESCROW_PROGRAM, [
    seed('escrow'),
    Uint8Array.from(enc.encode(k.wallet.address)),
    competitionId,
  ]);
  const proposal = await pda(PRIZE_ESCROW_PROGRAM, [
    seed('proposal'),
    Uint8Array.from(enc.encode(k.wallet.address)),
    competitionId,
  ]);
  const market = await pda(SIDE_MARKET_PROGRAM, [seed('market'), competitionId]);
  return {
    keys: k,
    mint: MAKEFUN_MINT,
    decimals: MAKEFUN_DECIMALS,
    competitionId,
    escrow,
    vault: await tokenAccountOf(escrow),
    escrowConfig: await pda(PRIZE_ESCROW_PROGRAM, [seed('config')]),
    escrowEventAuthority: await pda(PRIZE_ESCROW_PROGRAM, [seed('event')]),
    receipt: await pda(PRIZE_ESCROW_PROGRAM, [
      seed('claim'),
      Uint8Array.from(enc.encode(escrow)),
      Uint8Array.from(enc.encode(k.wallet.address)),
    ]),
    proposal,
    proposalVault: await tokenAccountOf(proposal),
    proposalEscrow,
    market,
    marketVault: await pda(SIDE_MARKET_PROGRAM, [
      seed('vault'),
      Uint8Array.from(enc.encode(market)),
    ]),
    marketFees: await pda(SIDE_MARKET_PROGRAM, [seed('fees'), Uint8Array.from(enc.encode(market))]),
    ticket: await pda(SIDE_MARKET_PROGRAM, [
      seed('ticket'),
      Uint8Array.from(enc.encode(market)),
      Uint8Array.from(enc.encode(k.wallet.address)),
    ]),
    marketConfig: await pda(SIDE_MARKET_PROGRAM, [seed('config')]),
    marketEventAuthority: await pda(SIDE_MARKET_PROGRAM, [seed('event')]),
    claimLookupTable: randomAddress(),
    tokenAccounts: {
      wallet: await tokenAccountOf(k.wallet.address),
      other: await tokenAccountOf(k.other.address),
      payout: await tokenAccountOf(k.payout.address),
      stranger: await tokenAccountOf(k.stranger.address),
      prizeWallet: await tokenAccountOf(k.prizeWallet.address),
      fund: await tokenAccountOf(k.fund.address),
      creator: await tokenAccountOf(k.creator.address),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The chain before a transaction

/** Starting balances: lamports of each wallet and base units of each token account. */
export const BALANCES: {
  readonly walletLamports: bigint;
  readonly walletUsdc: bigint;
  readonly houseLamports: bigint;
  readonly prizeWalletUsdc: bigint;
  readonly vaultUsdc: bigint;
  readonly marketVaultUsdc: bigint;
} = {
  walletLamports: 50_000_000n,
  walletUsdc: 100_000_000n,
  houseLamports: 5_000_000_000n,
  prizeWalletUsdc: 1_000_000_000n,
  vaultUsdc: 500_000_000n,
  marketVaultUsdc: 200_000_000n,
};

/** Which optional accounts exist before the transaction. */
export interface WorldAccountsOptions {
  /** The creator's token account (a house-paid quote is only made when it exists). Default false. */
  creatorTokenAccount?: boolean;
  /** The wallet's ticket on the market (a first buy opens it). Default true. */
  ticket?: boolean;
  /** The wallet's claim receipt from an earlier claim. Default false. */
  receipt?: boolean;
  /** The payout wallet's token account. Default false. */
  payoutTokenAccount?: boolean;
  /** The wallet's own token account (a first claim creates it). Default true. */
  walletTokenAccount?: boolean;
  /** The stranger's token account. Default false. */
  strangerTokenAccount?: boolean;
}

function systemAccount(lamports: bigint): AccountOwnerInfo {
  return { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports };
}

/** A token account of the fixtures' mint, rent paid. */
export function tokenAccountInfo(
  owner: Address,
  amount: bigint,
  mint: Address = MAKEFUN_MINT,
): AccountOwnerInfo {
  return {
    programOwner: TOKEN_PROGRAM_ADDRESS,
    lamports: RENT.tokenAccount,
    token: { owner, mint, delegate: null, delegatedAmount: 0n, closeAuthority: null, amount },
  };
}

function programAccount(loader: Address): AccountOwnerInfo {
  return { programOwner: loader, lamports: 1_141_440n };
}

/**
 * Every account of the world as it stands before a transaction: an address absent from the map
 * does not exist.
 */
export function worldAccounts(
  world: MakefunWorld,
  options: WorldAccountsOptions = {},
): Map<Address, AccountOwnerInfo> {
  const k = world.keys;
  const t = world.tokenAccounts;
  const m = new Map<Address, AccountOwnerInfo>();
  m.set(k.wallet.address, systemAccount(BALANCES.walletLamports));
  if (options.walletTokenAccount !== false) {
    m.set(t.wallet, tokenAccountInfo(k.wallet.address, BALANCES.walletUsdc));
  }
  if (options.strangerTokenAccount === true) {
    m.set(t.stranger, tokenAccountInfo(k.stranger.address, 0n));
  }
  m.set(k.other.address, systemAccount(10_000_000n));
  m.set(k.payout.address, systemAccount(10_000_000n));
  if (options.payoutTokenAccount === true) m.set(t.payout, tokenAccountInfo(k.payout.address, 0n));
  for (const house of [k.houseFeePayer, k.prizeWallet, k.operator, k.curator]) {
    m.set(house.address, systemAccount(BALANCES.houseLamports));
  }
  m.set(k.compliance.address, systemAccount(10_000_000n));
  m.set(t.prizeWallet, tokenAccountInfo(k.prizeWallet.address, BALANCES.prizeWalletUsdc));
  m.set(t.fund, tokenAccountInfo(k.fund.address, 0n));
  if (options.creatorTokenAccount === true)
    m.set(t.creator, tokenAccountInfo(k.creator.address, 0n));
  m.set(world.mint, { programOwner: TOKEN_PROGRAM_ADDRESS, lamports: RENT.mint });
  m.set(world.escrow, { programOwner: PRIZE_ESCROW_PROGRAM, lamports: 5_000_000n });
  m.set(world.vault, tokenAccountInfo(world.escrow, BALANCES.vaultUsdc));
  m.set(world.escrowConfig, { programOwner: PRIZE_ESCROW_PROGRAM, lamports: 2_000_000n });
  if (options.receipt === true) {
    m.set(world.receipt, { programOwner: PRIZE_ESCROW_PROGRAM, lamports: RENT.receipt });
  }
  m.set(world.market, { programOwner: SIDE_MARKET_PROGRAM, lamports: 3_000_000n });
  m.set(world.marketVault, tokenAccountInfo(world.market, BALANCES.marketVaultUsdc));
  m.set(world.marketFees, tokenAccountInfo(world.market, 0n));
  m.set(world.marketConfig, { programOwner: SIDE_MARKET_PROGRAM, lamports: 2_000_000n });
  if (options.ticket !== false) {
    m.set(world.ticket, { programOwner: SIDE_MARKET_PROGRAM, lamports: RENT.ticket });
  }
  m.set(world.claimLookupTable, {
    programOwner: ADDRESS_LOOKUP_TABLE_PROGRAM,
    lamports: 3_000_000n,
  });
  m.set(PRIZE_ESCROW_PROGRAM, programAccount(BPF_LOADER_UPGRADEABLE));
  m.set(SIDE_MARKET_PROGRAM, programAccount(BPF_LOADER_UPGRADEABLE));
  m.set(TOKEN_PROGRAM_ADDRESS, programAccount(BPF_LOADER_2));
  m.set(ASSOCIATED_TOKEN_PROGRAM_ADDRESS, programAccount(BPF_LOADER_2));
  m.set(ENTRY_FEE_MEMO_PROGRAM, programAccount(BPF_LOADER_2));
  m.set(SYSTEM_PROGRAM_ADDRESS, programAccount(NATIVE_LOADER));
  m.set(COMPUTE_BUDGET_PROGRAM_ADDRESS, programAccount(NATIVE_LOADER));
  return m;
}

/**
 * The chain's answers a `fakeReader` replays for a set of fixtures: the accounts before, the lookup
 * tables, the blockhashes still valid and one canned simulation per wire.
 */
export interface MakefunChainState {
  /** Each account before the transaction; an absent address does not exist. */
  accounts: ReadonlyMap<Address, AccountOwnerInfo>;
  /** Each lookup table's addresses. */
  lookupTables: Readonly<Record<Address, readonly Address[]>>;
  /** Blockhashes `isBlockhashValid` answers true for. */
  blockhashes: readonly string[];
  /** The canned simulation of each wire, keyed by its base64 wire (slots empty). */
  simulations: ReadonlyMap<string, CannedSimulation>;
}

/** One state over several fixtures: later accounts and tables win, blockhashes and simulations add. */
export function mergeChainStates(...states: readonly MakefunChainState[]): MakefunChainState {
  const accounts = new Map<Address, AccountOwnerInfo>();
  const lookupTables: Record<Address, readonly Address[]> = {};
  const blockhashes = new Set<string>();
  const simulations = new Map<string, CannedSimulation>();
  for (const s of states) {
    for (const [a, info] of s.accounts) accounts.set(a, info);
    Object.assign(lookupTables, s.lookupTables);
    for (const b of s.blockhashes) blockhashes.add(b);
    for (const [wire, sim] of s.simulations) simulations.set(wire, sim);
  }
  return { accounts, lookupTables, blockhashes: [...blockhashes], simulations };
}

// ---------------------------------------------------------------------------------------------
// Instructions and wires

const noopSigners = new Map<Address, TransactionSigner>();

/** One no-op signer per address, so kit sees one signer object for each signing address. */
export function noop(a: Address): TransactionSigner {
  let s = noopSigners.get(a);
  if (s === undefined) {
    s = createNoopSigner(a);
    noopSigners.set(a, s);
  }
  return s;
}

/** An account meta; a signer role carries the address's no-op signer. */
export function meta(a: Address, role: AccountRole): AccountMeta {
  const signer = role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER;
  return signer ? ({ address: a, role, signer: noop(a) } as AccountMeta) : { address: a, role };
}

/** An instruction as a fixture states it: its program, accounts (address and role) and data. */
export interface StatedInstruction {
  programAddress: Address;
  accounts: readonly { address: Address; role: AccountRole }[];
  data: Uint8Array;
}

/** A compiled Make.fun-shaped transaction, every signature slot empty. */
export interface MakefunTransaction {
  name: string;
  version: 'legacy' | 0;
  /** Standard base64 of the wire, as Make.fun answers a quote. */
  wire: string;
  /** The message bytes exactly as compiled: what each signer signs. */
  messageBytes: Uint8Array;
  feePayer: Address;
  /** The required signers in slot order. */
  signers: readonly Address[];
  /** The message's static accounts in order. */
  staticAccounts: readonly Address[];
  /** Every account in account-key order: static, then loaded writable, then loaded read-only. */
  accountKeys: readonly Address[];
  /** The instructions as built, every account an address with its role. */
  instructions: readonly StatedInstruction[];
  blockhash: string;
  lastValidBlockHeight: bigint;
  /** The lookup tables it loads from (empty for legacy). */
  lookupTables: Readonly<Record<Address, readonly Address[]>>;
  /** The chain around it, with its canned simulation. */
  chain: MakefunChainState;
  /** Its canned simulation answer (also in `chain.simulations` under `wire`). */
  simulation: CannedSimulation;
}

/** A fresh lifetime: a random blockhash and a last valid block height. */
export function freshLifetime(): { blockhash: Blockhash; lastValidBlockHeight: bigint } {
  return { blockhash: blockhash(randomAddress()), lastValidBlockHeight: 320_000_150n };
}

function stated(ix: Instruction): StatedInstruction {
  return {
    programAddress: ix.programAddress,
    accounts: (ix.accounts ?? []).map((a) => ({ address: a.address, role: a.role })),
    data: Uint8Array.from(ix.data ?? []),
  };
}

/** What a fixture builder hands `compileFixture`. */
export interface FixtureInput {
  name: string;
  version: 'legacy' | 0;
  feePayer: Address;
  instructions: readonly Instruction[];
  /** A v0 message's lookup table and its addresses. */
  lookupTable?: { address: Address; addresses: readonly Address[] };
  /** The accounts before the transaction. */
  before: Map<Address, AccountOwnerInfo>;
  /** What the transaction does to the accounts, on a copy of `before` after the fee is paid. */
  effect: (ledger: Ledger) => void;
  unitsConsumed: bigint;
}

/** Compile a fixture with kit, decode its account order, and simulate it on the ledger. */
export function compileFixture(input: FixtureInput): MakefunTransaction {
  const lifetime = freshLifetime();
  let compiled: Transaction;
  if (input.version === 'legacy') {
    if (input.lookupTable !== undefined) throw new RangeError('a legacy message loads no table');
    compiled = compileTransaction(
      pipe(
        createTransactionMessage({ version: 'legacy' }),
        (m) => setTransactionMessageFeePayer(input.feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(input.instructions, m),
      ),
    );
  } else {
    const v0 = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(input.feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(input.instructions, m),
    );
    compiled = compileTransaction(
      input.lookupTable === undefined
        ? v0
        : compressTransactionMessageUsingAddressLookupTables(v0, {
            [input.lookupTable.address]: [...input.lookupTable.addresses],
          }),
    );
  }
  const messageBytes = Uint8Array.from(compiled.messageBytes);
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const staticAccounts = [...decoded.staticAccounts];
  const lookupTables: Record<Address, readonly Address[]> = {};
  const loadedWritable: Address[] = [];
  const loadedReadonly: Address[] = [];
  const lookups = 'addressTableLookups' in decoded ? (decoded.addressTableLookups ?? []) : [];
  for (const lookup of lookups) {
    const table = input.lookupTable;
    if (table === undefined || table.address !== lookup.lookupTableAddress) {
      throw new RangeError(`the wire loads from a table the fixture did not name`);
    }
    lookupTables[table.address] = table.addresses;
    for (const i of lookup.writableIndexes) loadedWritable.push(at(table.addresses, i));
    for (const i of lookup.readonlyIndexes) loadedReadonly.push(at(table.addresses, i));
  }
  const accountKeys = [...staticAccounts, ...loadedWritable, ...loadedReadonly];
  const signers = staticAccounts.slice(0, decoded.header.numSignerAccounts);
  const wire = getBase64EncodedWireTransaction(compiled);
  const feePayer = at(staticAccounts, 0);
  const instructions = input.instructions.map(stated);

  const ledger = new Ledger(input.before);
  ledger.burn(feePayer, feeOf(instructions, signers.length));
  input.effect(ledger);
  const simulation = cannedSimulation({
    wire,
    accountKeys,
    before: input.before,
    after: ledger.accounts,
    unitsConsumed: input.unitsConsumed,
    logs: instructions.flatMap((ix) => [
      `Program ${ix.programAddress} invoke [1]`,
      `Program ${ix.programAddress} success`,
    ]),
  });
  const accounts = new Map(input.before);
  if (input.lookupTable !== undefined) {
    accounts.set(input.lookupTable.address, {
      programOwner: ADDRESS_LOOKUP_TABLE_PROGRAM,
      lamports: 3_000_000n,
    });
  }
  return {
    name: input.name,
    version: input.version,
    wire,
    messageBytes,
    feePayer,
    signers,
    staticAccounts,
    accountKeys,
    instructions,
    blockhash: lifetime.blockhash,
    lastValidBlockHeight: lifetime.lastValidBlockHeight,
    lookupTables,
    chain: {
      accounts,
      lookupTables,
      blockhashes: [lifetime.blockhash],
      simulations: new Map([[wire, simulation]]),
    },
    simulation,
  };
}

function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`no entry ${i}`);
  return v;
}

/**
 * The network fee: 5 000 lamports a signature plus the priority fee, the price (micro-lamports per
 * unit) times the unit limit (the instruction's, else 200 000 per instruction that is not a compute
 * budget one), rounded up.
 */
export function feeOf(instructions: readonly StatedInstruction[], signatures: number): bigint {
  let price = 0n;
  let limit: bigint | null = null;
  let others = 0n;
  for (const ix of instructions) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS) {
      others += 1n;
      continue;
    }
    const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    if (ix.data[0] === 2) limit = BigInt(view.getUint32(1, true));
    if (ix.data[0] === 3) price = view.getBigUint64(1, true);
  }
  const units = limit ?? (others * 200_000n > 1_400_000n ? 1_400_000n : others * 200_000n);
  const priority = (price * units + 999_999n) / 1_000_000n;
  return LAMPORTS_PER_SIGNATURE * BigInt(signatures) + priority;
}

// ---------------------------------------------------------------------------------------------
// The ledger a fixture's effect runs on

/** A copy of the accounts a fixture's effect moves lamports and tokens on. */
export class Ledger {
  readonly accounts: Map<Address, AccountOwnerInfo>;

  constructor(accounts: ReadonlyMap<Address, AccountOwnerInfo>) {
    this.accounts = new Map();
    for (const [a, info] of accounts) {
      this.accounts.set(
        a,
        info.token === undefined ? { ...info } : { ...info, token: { ...info.token } },
      );
    }
  }

  private get(a: Address): AccountOwnerInfo {
    const info = this.accounts.get(a);
    if (info === undefined) throw new RangeError(`no account ${a} on the fixture's ledger`);
    return info;
  }

  private token(a: Address): TokenAccountState {
    const token = this.get(a).token;
    if (token === undefined) throw new RangeError(`${a} is not a token account`);
    return token;
  }

  /** Take `lamports` from `from` (a fee). */
  burn(from: Address, lamports: bigint): void {
    const info = this.get(from);
    if (info.lamports < lamports) throw new RangeError(`${from} cannot pay ${lamports} lamports`);
    info.lamports -= lamports;
  }

  /** A System transfer. */
  lamports(from: Address, to: Address, lamports: bigint): void {
    this.burn(from, lamports);
    const target = this.accounts.get(to);
    if (target === undefined) this.accounts.set(to, systemAccount(lamports));
    else target.lamports += lamports;
  }

  /** Create `a` with `info`, its lamports paid by `funder`; an existing account is kept (idempotent). */
  create(a: Address, info: AccountOwnerInfo, funder: Address): void {
    if (this.accounts.has(a)) return;
    this.burn(funder, info.lamports);
    this.accounts.set(
      a,
      info.token === undefined ? { ...info } : { ...info, token: { ...info.token } },
    );
  }

  /** A token transfer between two token accounts. */
  tokens(from: Address, to: Address, amount: bigint): void {
    const source = this.token(from);
    if (source.amount < amount) throw new RangeError(`${from} cannot send ${amount}`);
    source.amount -= amount;
    this.token(to).amount += amount;
  }

  /** Close `a`, its lamports to `to` (a token account must hold nothing). */
  close(a: Address, to: Address): void {
    const info = this.get(a);
    if (info.token !== undefined && info.token.amount !== 0n) {
      throw new RangeError(`${a} still holds ${info.token.amount}`);
    }
    this.accounts.delete(a);
    const target = this.accounts.get(to);
    if (target === undefined) this.accounts.set(to, systemAccount(info.lamports));
    else target.lamports += info.lamports;
  }

  /** Set a token account's delegate. */
  delegate(a: Address, delegate: Address | null, amount: bigint): void {
    const token = this.token(a);
    token.delegate = delegate;
    token.delegatedAmount = delegate === null ? 0n : amount;
  }
}

// ---------------------------------------------------------------------------------------------
// Canned simulations

/**
 * What `simulateTransaction` (signature checks off) answers for one wire: balances in account-key
 * order with the fee already taken from the fee payer, and the state of every account after it.
 * {@link simulationAnswer} turns it into the `SimulationResult` for the addresses a gate asks for.
 */
export interface CannedSimulation {
  wire: string;
  accountKeys: readonly Address[];
  unitsConsumed: bigint;
  preLamports: readonly bigint[];
  postLamports: readonly bigint[];
  preTokenBalances: readonly SimulatedTokenBalance[];
  postTokenBalances: readonly SimulatedTokenBalance[];
  logs: readonly string[];
  /** Each account before; an absent address does not exist. */
  before: ReadonlyMap<Address, AccountOwnerInfo>;
  /** Each account after; an absent address does not exist (never made, or closed). */
  after: ReadonlyMap<Address, AccountOwnerInfo>;
}

function tokenBalances(
  keys: readonly Address[],
  state: ReadonlyMap<Address, AccountOwnerInfo>,
): SimulatedTokenBalance[] {
  const rows: SimulatedTokenBalance[] = [];
  keys.forEach((a, accountIndex) => {
    const token = state.get(a)?.token;
    if (token !== undefined) {
      rows.push({ accountIndex, mint: token.mint, owner: token.owner, amount: token.amount });
    }
  });
  return rows;
}

/** A canned simulation from the accounts before and after. */
export function cannedSimulation(input: {
  wire: string;
  accountKeys: readonly Address[];
  before: ReadonlyMap<Address, AccountOwnerInfo>;
  after: ReadonlyMap<Address, AccountOwnerInfo>;
  unitsConsumed: bigint;
  logs: readonly string[];
}): CannedSimulation {
  const lamportsOf = (state: ReadonlyMap<Address, AccountOwnerInfo>) =>
    input.accountKeys.map((a) => state.get(a)?.lamports ?? 0n);
  return {
    wire: input.wire,
    accountKeys: input.accountKeys,
    unitsConsumed: input.unitsConsumed,
    preLamports: lamportsOf(input.before),
    postLamports: lamportsOf(input.after),
    preTokenBalances: tokenBalances(input.accountKeys, input.before),
    postTokenBalances: tokenBalances(input.accountKeys, input.after),
    logs: input.logs,
    before: input.before,
    after: input.after,
  };
}

/** The `SimulationResult` a reader answers for `addresses` (each account's state after, or null). */
export function simulationAnswer(
  sim: CannedSimulation,
  addresses: readonly Address[],
): SimulationResult {
  return {
    ok: true,
    unitsConsumed: sim.unitsConsumed,
    preLamports: sim.preLamports,
    postLamports: sim.postLamports,
    preTokenBalances: sim.preTokenBalances,
    postTokenBalances: sim.postTokenBalances,
    postAccounts: addresses.map((a) => sim.after.get(a) ?? null),
    logs: sim.logs,
  };
}

/**
 * The policy every fixture of this folder is judged under. It writes limits a new wallet does not
 * have by default: 25 USDC a transaction, 100 a day, and a 100 000-lamport daily allowance for the
 * network fees the wallet pays itself. Beside them it keeps the wallet's own defaults: a
 * 10 000 000-lamport SOL cap, which covers a first claim's and a bounty deposit's rents, and
 * 2 500 bps of unlisted legs. Nothing is pinned beyond the rails file, and mainnet USDC is the only
 * mint.
 */
export function makefunPolicy(overrides: Partial<GatePolicy> = {}): GatePolicy {
  return {
    self_fee_lamports_per_day: 100_000n,
    sol_cap_lamports: 10_000_000n,
    unlisted_leg_bps: 2500,
    mints: {},
    payout_wallets: [],
    x402: { origins: [], unlisted_per_day_usdc: 0n },
    relays: [],
    send_to: [],
    text_allow_effects: [],
    per_tx_usdc: 25_000_000n,
    per_day_usdc: 100_000_000n,
    ...overrides,
  };
}

/** What `makefunReader` changes from the fixture's own chain. */
export interface MakefunReaderOptions
  extends Pick<
    FakeChainState,
    'blockhashes' | 'balances' | 'fail' | 'lookupTables' | 'lamportsPerByte'
  > {
  /**
   * Answer every simulate with this (a canned simulation, a variant of one such as
   * `withDelegate`'s, or a `failedSimulation`) instead of each wire's own.
   */
  simulation?: CannedSimulation | SimulationResult;
}

/**
 * A `fakeReader` over a Make.fun fixture's chain, or several merged by `mergeChainStates`: the
 * accounts before, the lookup tables, the blockhashes still valid, and each wire's canned
 * simulation, found by its wire or by the SHA-256 of its message bytes (so a wire whose slots were
 * filled still finds it). `options` replace the parts they name.
 */
export function makefunReader(
  source: MakefunTransaction | MakefunChainState,
  options: MakefunReaderOptions = {},
): FakeReader {
  const chain = 'chain' in source ? source.chain : source;
  const { simulation, ...rest } = options;
  const answer =
    (sim: CannedSimulation) =>
    (_wire: string, addresses: readonly Address[]): SimulationResult =>
      simulationAnswer(sim, addresses);
  const simulations: Record<string, ReaderSimulation> = {};
  if (simulation === undefined) {
    for (const [wire, sim] of chain.simulations) {
      simulations[wire] = answer(sim);
      simulations[messageSha256Of(wire)] = answer(sim);
    }
  }
  return fakeReader({
    accounts: Object.fromEntries(chain.accounts),
    lookupTables: chain.lookupTables,
    blockhashes: chain.blockhashes,
    simulations,
    ...(simulation === undefined
      ? {}
      : { simulation: 'ok' in simulation ? simulation : answer(simulation) }),
    ...rest,
  });
}

/** Lowercase hex SHA-256 of a base64 wire's message bytes. */
function messageSha256Of(wire: string): string {
  const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  return createHash('sha256').update(new Uint8Array(messageBytes)).digest('hex');
}

/** The same simulation with a token account's delegate set after it (an `authority_change`). */
export function withDelegate(
  sim: CannedSimulation,
  tokenAccount: Address,
  delegate: Address,
  amount: bigint,
): CannedSimulation {
  const ledger = new Ledger(sim.after);
  ledger.delegate(tokenAccount, delegate, amount);
  return cannedSimulation({ ...sim, after: ledger.accounts });
}

/** The same transaction's simulation as a failure (an `ok: false` answer). */
export function failedSimulation(error: string, logs: readonly string[] = []): SimulationResult {
  return { ok: false, error, logs };
}

/**
 * The wallet-relative change a simulation shows: its lamports, and per mint the base units over
 * the token accounts it owns (negative is out).
 */
export function walletDelta(
  sim: CannedSimulation,
  wallet: Address,
): { lamports: bigint; tokens: Map<Address, bigint> } {
  const i = sim.accountKeys.indexOf(wallet);
  const lamports = i < 0 ? 0n : (sim.postLamports[i] ?? 0n) - (sim.preLamports[i] ?? 0n);
  const tokens = new Map<Address, bigint>();
  for (const row of sim.preTokenBalances) {
    if (row.owner === wallet) tokens.set(row.mint, (tokens.get(row.mint) ?? 0n) - row.amount);
  }
  for (const row of sim.postTokenBalances) {
    if (row.owner === wallet) tokens.set(row.mint, (tokens.get(row.mint) ?? 0n) + row.amount);
  }
  return { lamports, tokens };
}

// ---------------------------------------------------------------------------------------------
// The rails file

/**
 * How the test rails classify a step-up `Change`, as Make.fun's own payload does: the username
 * change is the one profile-only change and is allowed; the payout pin goes only toward a pinned
 * payout wallet; everything else is held: wallets, sign-in and recovery methods (an email or
 * phone is both), sessions, keys, a merge, admin power. First match decides; no match is held.
 */
export const TEST_CHANGE_RULES: readonly (readonly [prefix: string, answer: PrefixThen])[] = [
  ["pin this account's rewards to the wallet ", 'payout_after_prefix'],
  ["clear this account's payout pin to the wallet ", 'hold'],
  ['change the username from ', 'allow'],
  ['set the email to ', 'hold'],
  ['set the phone to ', 'hold'],
  ['clear the email', 'hold'],
  ['clear the phone', 'hold'],
  ['create the API key ', 'hold'],
  ['create an API key ', 'hold'],
  ['change the API key ', 'hold'],
  ['change the unnamed API key', 'hold'],
  ['delete the API key ', 'hold'],
  ['delete the unnamed API key', 'hold'],
  ['add the wallet ', 'hold'],
  ['remove the wallet ', 'hold'],
  ['add a ', 'hold'],
  ['remove the ', 'hold'],
  ['allow admin changes ', 'hold'],
];

/** The texts Make.fun's rails file lists: every text `./texts.ts` builds. */
export function makefunRailsTexts(): RailsText[] {
  const entryFields = (extra: Record<string, RailsText['fields'][string]>) => ({
    Domain: 'origin_host' as const,
    Competition: 'any' as const,
    Repo: 'any' as const,
    Source: 'any' as const,
    Commit: 'any' as const,
    Transcripts: 'any' as const,
    Wallet: 'self' as const,
    ...extra,
  });
  return [
    {
      id: 'siws',
      first_line: '{host} wants you to sign in with your Solana account:',
      shape: 'lines',
      effect: 'sign_in',
      max_bytes: 1024,
      statements: [
        'Sign in to make.fun. No transaction, no fee.',
        'Link this wallet to your make.fun account. No transaction, no fee.',
        'Create an API key for your make.fun account. No transaction, no fee.',
      ],
      fields: {
        [ADDRESS_LINE]: 'self',
        [STATEMENT_LINE]: 'any',
        URI: 'origin_url',
        Version: 'one_of:1',
        'Chain ID': 'cluster',
        Nonce: 'any',
        'Issued At': 'fresh_s:600',
        'Expiration Time': 'max_ttl_s:600',
      },
    },
    {
      id: 'connect',
      first_line: '{host} wants you to connect your Solana account:',
      shape: 'lines',
      effect: 'connect',
      max_bytes: 1024,
      statements: [
        'Connect this wallet to the make.fun account that approves the code below. Your agent will enter competitions as that account. No transaction, no fee.',
      ],
      fields: {
        [ADDRESS_LINE]: 'self',
        [STATEMENT_LINE]: 'any',
        URI: 'origin_url',
        'Chain ID': 'cluster',
        Code: 'any',
        'Issued At': 'fresh_s:900',
        'Expiration Time': 'max_ttl_s:900',
      },
    },
    {
      id: 'merge',
      first_line: "{host} wants you to merge your Solana account's make.fun account:",
      shape: 'lines',
      effect: 'merge',
      max_bytes: 2048,
      fields: {
        [ADDRESS_LINE]: 'self',
        [STATEMENT_LINE]: 'any',
        URI: 'origin_url',
        'Chain ID': 'cluster',
        Code: 'any',
        Nonce: 'any',
        'Issued At': 'fresh_s:900',
        'Expiration Time': 'max_ttl_s:900',
      },
      optional: ['Code'],
    },
    {
      id: 'entry-v1',
      first_line: 'make.fun entry v1',
      shape: 'lines',
      effect: 'entry',
      max_bytes: 2048,
      fields: entryFields({ Nonce: 'any', 'Issued At': 'fresh_s:600' }),
      optional: ['Repo', 'Source'],
    },
    {
      id: 'entry-v2',
      first_line: 'make.fun entry v2',
      shape: 'lines',
      effect: 'entry',
      max_bytes: 2048,
      fields: entryFields({
        Payout: 'pinned_payout',
        Delegation: 'any',
        Nonce: 'any',
        'Issued At': 'fresh_s:600',
      }),
      optional: ['Repo', 'Source'],
    },
    {
      id: 'entry-v3',
      first_line: 'make.fun entry v3',
      shape: 'lines',
      effect: 'entry',
      max_bytes: 2048,
      fields: entryFields({
        Payout: 'pinned_payout',
        Delegation: 'any',
        Nonce: 'any',
        'Issued At': 'fresh_s:600',
        Terms: 'any',
      }),
      optional: ['Repo', 'Source', 'Payout', 'Delegation'],
    },
    {
      id: 'wallet',
      first_line: 'make.fun wallet v1',
      shape: 'lines',
      effect: 'register_wallet',
      max_bytes: 1024,
      fields: { Domain: 'origin_host', Account: 'any', Wallet: 'self', 'Issued At': 'fresh_s:600' },
    },
    {
      id: 'account-change',
      first_line: 'make.fun account change v1',
      shape: 'segments',
      effect: 'account_change',
      max_bytes: 1024,
      fields: {
        Change: {
          by_prefix: TEST_CHANGE_RULES.map(([prefix, answer]) => prefixRule(prefix, answer)),
        },
        Domain: 'origin_host',
        Account: 'any',
        Wallet: 'self',
        'Chain ID': 'cluster',
        Nonce: 'any',
        'Issued At': 'fresh_s:300',
        'Expiration Time': 'max_ttl_s:300',
      },
    },
    {
      id: 'delegation',
      first_line: 'make.fun delegation v1',
      shape: 'segments',
      effect: 'delegation',
      max_bytes: 1024,
      fields: {
        Domain: 'origin_host',
        Payout: 'pinned_payout',
        Agent: 'not_self',
        Competitions: 'any',
        Nonce: 'any',
        'Issued At': 'fresh_s:600',
        'Expiration Time': 'max_ttl_s:7776000',
      },
    },
    {
      id: 'revocation',
      first_line: 'make.fun revocation v1',
      shape: 'segments',
      effect: 'revocation',
      max_bytes: 1024,
      fields: {
        Domain: 'origin_host',
        Payout: 'pinned_payout',
        Delegation: 'any',
        Then: 'one_of:hold|release',
        'Issued At': 'fresh_s:600',
      },
    },
  ];
}

/** The payload `testRails` signs: Make.fun's rails naming the fixture's own house keys. */
export function makefunRailsPayload(keys: MakefunKeys): RailsPayload {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  return {
    v: 1,
    id: 'make.fun',
    version: 1,
    issued_at: '2026-11-23T12:00:00.000Z',
    cluster: MAKEFUN_CHAIN,
    origins: [MAKEFUN_ORIGIN],
    // Make.fun's own lists: the curator pays a sponsor deposit's fee, and it and the market
    // operator co-sign beside the escrow's compliance key.
    fee_payers: [
      keys.houseFeePayer.address,
      keys.prizeWallet.address,
      keys.curator.address,
      keys.operator.address,
    ],
    cosigners: [keys.compliance.address, keys.curator.address, keys.operator.address],
    programs: {
      prize_escrow: {
        id: PRIZE_ESCROW_PROGRAM,
        // The sponsor deposit and withdrawal are listed.
        instructions: [
          { name: 'claim', discriminator: hex(DISCRIMINATORS.claim) },
          { name: 'request_claim', discriminator: hex(DISCRIMINATORS.request_claim) },
          { name: 'submit_proposal', discriminator: hex(DISCRIMINATORS.submit_proposal) },
          { name: 'close_proposal', discriminator: hex(DISCRIMINATORS.close_proposal) },
        ],
      },
      side_market: {
        id: SIDE_MARKET_PROGRAM,
        instructions: [
          { name: 'trade', discriminator: hex(DISCRIMINATORS.trade) },
          { name: 'open_ticket', discriminator: hex(DISCRIMINATORS.open_ticket) },
        ],
      },
    },
    accounts: { fund: keys.fund.address, prize_wallet: keys.prizeWallet.address },
    mints: [MAKEFUN_MINT],
    memo_prefixes: [ENTRY_FEE_MEMO_PREFIX],
    texts: makefunRailsTexts(),
  };
}

/** A signed test rails file and what a wallet makes of it once it verified. */
export interface TestRails {
  payload: RailsPayload;
  /** The exact bytes the envelope signs. */
  payloadBytes: Uint8Array;
  envelope: RailsEnvelope;
  /** The envelope as the file served at the well-known path. */
  file: string;
  /** The verified payload with its signer pinned, as the gate receives it. */
  pinned: PinnedRails;
}

/**
 * `testRails(keys)`: a signed envelope over Make.fun's rails payload naming the fixture's own house
 * keys, signed by `keys.railsSigner`. `change` edits the payload before it is signed (a fee payer
 * dropped, a program instruction listed, a version raised).
 */
export async function testRails(
  keys: MakefunKeys,
  change?: (payload: RailsPayload) => RailsPayload,
): Promise<TestRails> {
  const base = makefunRailsPayload(keys);
  const payload = change === undefined ? base : change(base);
  const payloadBytes = encodeRailsPayload(payload);
  const envelope = await sealRails(payloadBytes, [keys.railsSigner]);
  return {
    payload,
    payloadBytes,
    envelope,
    file: serializeRailsEnvelope(envelope),
    pinned: { payload, signers: [keys.railsSigner.address] },
  };
}
