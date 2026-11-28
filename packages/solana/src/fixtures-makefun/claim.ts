import {
  AccountRole,
  type Address,
  fixEncoderSize,
  getAddressEncoder,
  getArrayEncoder,
  getBytesEncoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getStructEncoder,
  getU8Encoder,
  getU32Encoder,
  getU64Encoder,
  type Instruction,
} from '@solana/kit';
import { ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS } from '@solana-program/address-lookup-table';
import { getSetComputeUnitLimitInstruction } from '@solana-program/compute-budget';
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { rentExemptAt } from '../fixtures/reader.ts';
import {
  compileFixture,
  DISCRIMINATORS,
  type Ledger,
  type MakefunTransaction,
  type MakefunWorld,
  meta,
  noop,
  PRIZE_ESCROW_PROGRAM,
  RENT,
  tokenAccountInfo,
  tokenAccountOf,
  worldAccounts,
} from './rails.ts';

/**
 * Make.fun's prize-escrow transactions, as they land on chain: `claim` as the clearance shape (the
 * claimant pays, the compliance key co-signs), the house-paid shape, the top-up shape (the prize
 * wallet pays and sends the claimant its rent, the claim, then a deduction to the prize wallet's
 * token account), with a forward leg, and as v0 through the house's lookup table; `request_claim`;
 * the claimant's own lookup table a deep proof needs (create and extend, then deactivate and
 * close); and the sponsor's deposit (`submit_proposal`) and withdrawal (`close_proposal`), which
 * the test rails list. Each carries the canned simulation a `fakeReader` replays.
 */

/** `claim`'s accounts by name. */
export interface ClaimAccounts {
  claimant: Address;
  payer: Address;
  /** The compliance key, or the escrow program id when the escrow has none. */
  compliance: Address;
  escrow: Address;
  mint: Address;
  vault: Address;
  claimantTokenAccount: Address;
  receipt: Address;
  tokenProgram: Address;
  associatedTokenProgram: Address;
  systemProgram: Address;
  config: Address;
  eventAuthority: Address;
  program: Address;
}

/** `claim`'s accounts in the generated client's order, with their roles. */
export const CLAIM_ACCOUNTS: readonly (readonly [name: keyof ClaimAccounts, role: AccountRole])[] =
  [
    ['claimant', AccountRole.READONLY_SIGNER],
    ['payer', AccountRole.WRITABLE_SIGNER],
    ['compliance', AccountRole.READONLY_SIGNER],
    ['escrow', AccountRole.WRITABLE],
    ['mint', AccountRole.READONLY],
    ['vault', AccountRole.WRITABLE],
    ['claimantTokenAccount', AccountRole.WRITABLE],
    ['receipt', AccountRole.WRITABLE],
    ['tokenProgram', AccountRole.READONLY],
    ['associatedTokenProgram', AccountRole.READONLY],
    ['systemProgram', AccountRole.READONLY],
    ['config', AccountRole.WRITABLE],
    ['eventAuthority', AccountRole.READONLY],
    ['program', AccountRole.READONLY],
  ];

/** `request_claim`'s accounts in the generated client's order, with their roles. */
export const REQUEST_CLAIM_ACCOUNTS: readonly (readonly [name: string, role: AccountRole])[] = [
  ['claimant', AccountRole.READONLY_SIGNER],
  ['payer', AccountRole.WRITABLE_SIGNER],
  ['escrow', AccountRole.READONLY],
  ['receipt', AccountRole.WRITABLE],
  ['systemProgram', AccountRole.READONLY],
  ['config', AccountRole.READONLY],
  ['eventAuthority', AccountRole.READONLY],
  ['program', AccountRole.READONLY],
];

/** `submit_proposal`'s accounts in the generated client's order, with their roles. */
export const SUBMIT_PROPOSAL_ACCOUNTS: readonly (readonly [name: string, role: AccountRole])[] = [
  ['sponsor', AccountRole.WRITABLE_SIGNER],
  ['curator', AccountRole.READONLY_SIGNER],
  ['proposal', AccountRole.WRITABLE],
  ['mint', AccountRole.READONLY],
  ['sponsorTokenAccount', AccountRole.WRITABLE],
  ['proposalVault', AccountRole.WRITABLE],
  ['escrow', AccountRole.READONLY],
  ['config', AccountRole.WRITABLE],
  ['tokenProgram', AccountRole.READONLY],
  ['associatedTokenProgram', AccountRole.READONLY],
  ['systemProgram', AccountRole.READONLY],
  ['eventAuthority', AccountRole.READONLY],
  ['program', AccountRole.READONLY],
];

/** The rent a first claim makes its funder pay: the receipt and the claimant's token account. */
export const FIRST_CLAIM_RENT: bigint = RENT.receipt + RENT.tokenAccount;

/** `claim`'s data: discriminator, `totalAmount` u64, `amount` u64, `proof` as u32 count and siblings. */
export function claimData(
  totalAmount: bigint,
  amount: bigint,
  proof: readonly Uint8Array[],
): Uint8Array {
  return Uint8Array.from(
    getStructEncoder([
      ['discriminator', fixEncoderSize(getBytesEncoder(), 8)],
      ['totalAmount', getU64Encoder()],
      ['amount', getU64Encoder()],
      ['proof', getArrayEncoder(fixEncoderSize(getBytesEncoder(), 32))],
    ]).encode({ discriminator: DISCRIMINATORS.claim, totalAmount, amount, proof: [...proof] }),
  );
}

/** `request_claim`'s data: discriminator, `totalAmount` u64, `proof`. */
export function requestClaimData(totalAmount: bigint, proof: readonly Uint8Array[]): Uint8Array {
  return Uint8Array.from(
    getStructEncoder([
      ['discriminator', fixEncoderSize(getBytesEncoder(), 8)],
      ['totalAmount', getU64Encoder()],
      ['proof', getArrayEncoder(fixEncoderSize(getBytesEncoder(), 32))],
    ]).encode({ discriminator: DISCRIMINATORS.request_claim, totalAmount, proof: [...proof] }),
  );
}

function freshProof(depth = 2): Uint8Array[] {
  return Array.from({ length: depth }, () => crypto.getRandomValues(new Uint8Array(32)));
}

/** The `claim` instruction: accounts in the generated order, a missing compliance key the program id. */
export function claimInstruction(a: ClaimAccounts, data: Uint8Array): Instruction {
  const noCompliance = a.compliance === a.program;
  return {
    programAddress: PRIZE_ESCROW_PROGRAM,
    accounts: CLAIM_ACCOUNTS.map(([name, role]) =>
      meta(a[name], name === 'compliance' && noCompliance ? AccountRole.READONLY : role),
    ),
    data,
  };
}

export type ClaimShape = 'clearance' | 'house' | 'top-up';

export interface ClaimOptions {
  /** The leaf's total. Default 25 USDC. */
  totalAmount?: bigint;
  /** What this claim takes; 0 is the rest of the leaf. Default 0. */
  amount?: bigint;
  /** Default two fresh siblings. */
  proof?: readonly Uint8Array[];
  /** Whether the escrow has a compliance key that co-signs. Default true. */
  compliance?: boolean;
  /**
   * A `SetComputeUnitLimit` first (Make.fun's first legacy shape), or null for none. Default
   * 120 000, none on a top-up (whose shape is exactly transfer, claim, deduction).
   */
  computeUnitLimit?: number | null;
  /** Forward what the claim takes (less a top-up's deduction) to this owner's token account. */
  forward?: Address;
  /** A top-up's USDC deduction to the prize wallet. Default 0.50 USDC. */
  deduct?: bigint;
  /** The lamports a top-up sends the claimant. Default exactly the rent it then pays. */
  toClaimant?: bigint;
  /** A top-up's spare lamports to a forward's destination. Default 1 000 000 with a forward. */
  spare?: bigint;
}

/** A claim fixture: the transaction, the claim's named accounts and amounts, and its legs. */
export interface ClaimFixture extends MakefunTransaction {
  shape: ClaimShape;
  claim: {
    accounts: ClaimAccounts;
    totalAmount: bigint;
    amount: bigint;
    proof: readonly Uint8Array[];
    /** What the claim moves from the vault to the claimant. */
    takes: bigint;
  };
  forward: { destination: Address; tokenAccount: Address; amount: bigint } | null;
  topUp: {
    wallet: Address;
    tokenAccount: Address;
    toClaimant: bigint;
    deduct: bigint;
    spare: { to: Address; lamports: bigint } | null;
  } | null;
  /** The lamports of rent the claim's funder pays. */
  rent: bigint;
}

async function claimFixture(
  world: MakefunWorld,
  shape: ClaimShape,
  o: ClaimOptions,
  version: 'legacy' | 0,
): Promise<ClaimFixture> {
  const k = world.keys;
  const wallet = k.wallet.address;
  const totalAmount = o.totalAmount ?? 25_000_000n;
  const amount = o.amount ?? 0n;
  const proof = o.proof ?? freshProof();
  const takes = amount !== 0n ? amount : totalAmount;
  const feePayer =
    shape === 'clearance'
      ? wallet
      : shape === 'house'
        ? k.houseFeePayer.address
        : k.prizeWallet.address;
  // Who funds what the claim creates: the fee payer, except on a top-up, where the claimant does
  // with the SOL the prize wallet sent it.
  const funder = shape === 'top-up' ? wallet : feePayer;
  const accounts: ClaimAccounts = {
    claimant: wallet,
    payer: funder,
    compliance: o.compliance === false ? PRIZE_ESCROW_PROGRAM : k.compliance.address,
    escrow: world.escrow,
    mint: world.mint,
    vault: world.vault,
    claimantTokenAccount: world.tokenAccounts.wallet,
    receipt: world.receipt,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    systemProgram: SYSTEM_PROGRAM_ADDRESS,
    config: world.escrowConfig,
    eventAuthority: world.escrowEventAuthority,
    program: PRIZE_ESCROW_PROGRAM,
  };
  const claimIx = claimInstruction(accounts, claimData(totalAmount, amount, proof));

  const deduct = shape === 'top-up' ? (o.deduct ?? 500_000n) : 0n;
  const forward =
    o.forward === undefined
      ? null
      : {
          destination: o.forward,
          tokenAccount: await tokenAccountOf(o.forward, world.mint),
          amount: takes - deduct,
        };
  const forwardIxs: Instruction[] =
    forward === null
      ? []
      : [
          getCreateAssociatedTokenIdempotentInstruction({
            payer: noop(funder),
            ata: forward.tokenAccount,
            owner: forward.destination,
            mint: world.mint,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          }),
          getTransferCheckedInstruction({
            source: accounts.claimantTokenAccount,
            mint: world.mint,
            destination: forward.tokenAccount,
            authority: noop(wallet),
            amount: forward.amount,
            decimals: world.decimals,
          }),
        ];
  const rent = FIRST_CLAIM_RENT + (forward === null ? 0n : RENT.tokenAccount);
  const topUp =
    shape !== 'top-up'
      ? null
      : {
          wallet: k.prizeWallet.address,
          tokenAccount: world.tokenAccounts.prizeWallet,
          toClaimant: o.toClaimant ?? rent,
          deduct,
          spare:
            forward === null ? null : { to: forward.destination, lamports: o.spare ?? 1_000_000n },
        };

  const instructions: Instruction[] = [];
  const limit =
    o.computeUnitLimit === undefined ? (shape === 'top-up' ? null : 120_000) : o.computeUnitLimit;
  if (limit !== null) instructions.push(getSetComputeUnitLimitInstruction({ units: limit }));
  if (topUp !== null) {
    instructions.push(
      getTransferSolInstruction({
        source: noop(topUp.wallet),
        destination: wallet,
        amount: topUp.toClaimant,
      }),
    );
    if (topUp.spare !== null) {
      instructions.push(
        getTransferSolInstruction({
          source: noop(topUp.wallet),
          destination: topUp.spare.to,
          amount: topUp.spare.lamports,
        }),
      );
    }
    instructions.push(
      claimIx,
      getTransferCheckedInstruction({
        source: accounts.claimantTokenAccount,
        mint: world.mint,
        destination: topUp.tokenAccount,
        authority: noop(wallet),
        amount: topUp.deduct,
        decimals: world.decimals,
      }),
      ...forwardIxs,
    );
  } else {
    instructions.push(claimIx, ...forwardIxs);
  }

  const lookupTable =
    version === 0
      ? {
          address: world.claimLookupTable,
          addresses: [
            accounts.escrow,
            accounts.mint,
            accounts.vault,
            accounts.claimantTokenAccount,
            accounts.receipt,
            accounts.tokenProgram,
            accounts.associatedTokenProgram,
            accounts.systemProgram,
            accounts.config,
            accounts.eventAuthority,
          ],
        }
      : undefined;
  const fixture = compileFixture({
    name: `claim, ${shape}${forward === null ? '' : ', forwarded'}${version === 0 ? ', v0 via lookup table' : ''}`,
    version,
    feePayer,
    instructions,
    ...(lookupTable === undefined ? {} : { lookupTable }),
    before: worldAccounts(world, { walletTokenAccount: false }),
    unitsConsumed: forward === null ? 62_000n : 91_000n,
    effect: (ledger: Ledger) => {
      if (topUp !== null) {
        ledger.lamports(topUp.wallet, wallet, topUp.toClaimant);
        if (topUp.spare !== null)
          ledger.lamports(topUp.wallet, topUp.spare.to, topUp.spare.lamports);
      }
      ledger.create(
        accounts.receipt,
        { programOwner: PRIZE_ESCROW_PROGRAM, lamports: RENT.receipt },
        funder,
      );
      ledger.create(accounts.claimantTokenAccount, tokenAccountInfo(wallet, 0n), funder);
      ledger.tokens(accounts.vault, accounts.claimantTokenAccount, takes);
      if (topUp !== null) ledger.tokens(accounts.claimantTokenAccount, topUp.tokenAccount, deduct);
      if (forward !== null) {
        ledger.create(forward.tokenAccount, tokenAccountInfo(forward.destination, 0n), funder);
        ledger.tokens(accounts.claimantTokenAccount, forward.tokenAccount, forward.amount);
      }
    },
  });
  return {
    ...fixture,
    shape,
    claim: { accounts, totalAmount, amount, proof, takes },
    forward,
    topUp,
    rent,
  };
}

/** The clearance claim: legacy, the claimant the fee payer and payer, the compliance key co-signing. */
export function claimClearance(world: MakefunWorld, o: ClaimOptions = {}): Promise<ClaimFixture> {
  return claimFixture(world, 'clearance', o, 'legacy');
}

/** The house-paid claim: the house fee payer pays the fee and the rents. */
export function claimHousePaid(world: MakefunWorld, o: ClaimOptions = {}): Promise<ClaimFixture> {
  return claimFixture(world, 'house', o, 'legacy');
}

/**
 * The top-up claim: the prize wallet pays the fee and sends the claimant exactly the rent it pays,
 * then the claim, then `TransferChecked` of the deduction to the prize wallet's token account.
 */
export function claimTopUp(world: MakefunWorld, o: ClaimOptions = {}): Promise<ClaimFixture> {
  return claimFixture(world, 'top-up', o, 'legacy');
}

/**
 * A claim with a forward leg: after it, `CreateIdempotent` of `destination`'s token account and
 * `TransferChecked` of what the claim took to it, the claimant authorising. Default the clearance
 * shape.
 */
export function claimForward(
  world: MakefunWorld,
  destination: Address,
  o: Omit<ClaimOptions, 'forward'> & { shape?: ClaimShape } = {},
): Promise<ClaimFixture> {
  return claimFixture(world, o.shape ?? 'clearance', { ...o, forward: destination }, 'legacy');
}

/**
 * The clearance claim as v0 through the house's lookup table (escrow, mint, vault, the claimant's
 * token account, receipt, the token, associated-token and system programs, config and event
 * authority). An offline reader cannot resolve it; `chain.lookupTables` holds the table.
 */
export function claimV0(
  world: MakefunWorld,
  o: ClaimOptions & { shape?: ClaimShape } = {},
): Promise<ClaimFixture> {
  return claimFixture(world, o.shape ?? 'clearance', o, 0);
}

/** A `request_claim` fixture. */
export interface RequestClaimFixture extends MakefunTransaction {
  totalAmount: bigint;
  proof: readonly Uint8Array[];
}

/** `request_claim`, sent by the claimant itself: the claimant pays the fee and the receipt's rent. */
export function requestClaim(
  world: MakefunWorld,
  o: { totalAmount?: bigint; proof?: readonly Uint8Array[] } = {},
): RequestClaimFixture {
  const wallet = world.keys.wallet.address;
  const totalAmount = o.totalAmount ?? 25_000_000n;
  const proof = o.proof ?? freshProof();
  const named: Record<string, Address> = {
    claimant: wallet,
    payer: wallet,
    escrow: world.escrow,
    receipt: world.receipt,
    systemProgram: SYSTEM_PROGRAM_ADDRESS,
    config: world.escrowConfig,
    eventAuthority: world.escrowEventAuthority,
    program: PRIZE_ESCROW_PROGRAM,
  };
  const ix: Instruction = {
    programAddress: PRIZE_ESCROW_PROGRAM,
    accounts: REQUEST_CLAIM_ACCOUNTS.map(([name, role]) => meta(named[name] as Address, role)),
    data: requestClaimData(totalAmount, proof),
  };
  const fixture = compileFixture({
    name: 'request_claim',
    version: 'legacy',
    feePayer: wallet,
    instructions: [ix],
    before: worldAccounts(world),
    unitsConsumed: 24_000n,
    effect: (ledger) =>
      ledger.create(
        world.receipt,
        { programOwner: PRIZE_ESCROW_PROGRAM, lamports: RENT.receipt },
        wallet,
      ),
  });
  return { ...fixture, totalAmount, proof };
}

/** The `EscrowTerms` a sponsor proposal carries (the generated client's struct). */
export interface EscrowTerms {
  total: bigint;
  rulesSha256: Uint8Array;
  resolver: Address;
  compliance: Address;
  arbiter: Address;
  refundTo: Address;
  regraders: readonly Address[];
  k: number;
  bondLamports: bigint;
  entriesDeadline: bigint;
  finalEnd: bigint;
  resolveDeadline: bigint;
  challengeWindow: bigint;
  attestWindow: bigint;
  holdWindow: bigint;
  claimWindow: bigint;
  hardDeadline: bigint;
}

/** `submit_proposal`'s data: discriminator, competition id, terms, `opensAt`, `reviewDeadline`. */
export function submitProposalData(
  competitionId: Uint8Array,
  terms: EscrowTerms,
  opensAt: bigint,
  reviewDeadline: bigint,
): Uint8Array {
  const termsEncoder = getStructEncoder([
    ['total', getU64Encoder()],
    ['rulesSha256', fixEncoderSize(getBytesEncoder(), 32)],
    ['resolver', getAddressEncoder()],
    ['compliance', getAddressEncoder()],
    ['arbiter', getAddressEncoder()],
    ['refundTo', getAddressEncoder()],
    ['regraders', getArrayEncoder(getAddressEncoder())],
    ['k', getU8Encoder()],
    ['bondLamports', getU64Encoder()],
    ['entriesDeadline', getI64Encoder()],
    ['finalEnd', getI64Encoder()],
    ['resolveDeadline', getI64Encoder()],
    ['challengeWindow', getI64Encoder()],
    ['attestWindow', getI64Encoder()],
    ['holdWindow', getI64Encoder()],
    ['claimWindow', getI64Encoder()],
    ['hardDeadline', getI64Encoder()],
  ]);
  return Uint8Array.from(
    getStructEncoder([
      ['discriminator', fixEncoderSize(getBytesEncoder(), 8)],
      ['competitionId', fixEncoderSize(getBytesEncoder(), 16)],
      ['terms', termsEncoder],
      ['opensAt', getI64Encoder()],
      ['reviewDeadline', getI64Encoder()],
    ]).encode({
      discriminator: DISCRIMINATORS.submit_proposal,
      competitionId,
      terms: { ...terms, regraders: [...terms.regraders] },
      opensAt,
      reviewDeadline,
    }),
  );
}

/** A `submit_proposal` fixture: a sponsor deposit, which the test rails list. */
export interface SubmitProposalFixture extends MakefunTransaction {
  terms: EscrowTerms;
}

/**
 * `submit_proposal`: the wallet as sponsor deposits `total` (default 50 USDC, above the fixture
 * policy's 25 USDC a transaction) into a proposal's vault and pays its rents (the proposal's and
 * the vault's); the curator is the fee payer and co-signs.
 */
export function submitProposal(
  world: MakefunWorld,
  o: { total?: bigint } = {},
): SubmitProposalFixture {
  const k = world.keys;
  const wallet = k.wallet.address;
  const total = o.total ?? 50_000_000n;
  const opensAt = 1_795_000_000n;
  const terms: EscrowTerms = {
    total,
    rulesSha256: crypto.getRandomValues(new Uint8Array(32)),
    resolver: k.curator.address,
    compliance: k.compliance.address,
    arbiter: k.houseFeePayer.address,
    refundTo: wallet,
    regraders: [],
    k: 0,
    bondLamports: 0n,
    entriesDeadline: opensAt + 7n * 86_400n,
    finalEnd: opensAt + 8n * 86_400n,
    resolveDeadline: opensAt + 9n * 86_400n,
    challengeWindow: 600n,
    attestWindow: 86_400n,
    holdWindow: 86_400n,
    claimWindow: 30n * 86_400n,
    hardDeadline: opensAt + 60n * 86_400n,
  };
  const named: Record<string, Address> = {
    sponsor: wallet,
    curator: k.curator.address,
    proposal: world.proposal,
    mint: world.mint,
    sponsorTokenAccount: world.tokenAccounts.wallet,
    proposalVault: world.proposalVault,
    escrow: world.proposalEscrow,
    config: world.escrowConfig,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    systemProgram: SYSTEM_PROGRAM_ADDRESS,
    eventAuthority: world.escrowEventAuthority,
    program: PRIZE_ESCROW_PROGRAM,
  };
  const ix: Instruction = {
    programAddress: PRIZE_ESCROW_PROGRAM,
    accounts: SUBMIT_PROPOSAL_ACCOUNTS.map(([name, role]) => meta(named[name] as Address, role)),
    data: submitProposalData(world.competitionId, terms, opensAt, opensAt + 86_400n),
  };
  const fixture = compileFixture({
    name: 'submit_proposal (a sponsor deposit)',
    version: 'legacy',
    feePayer: k.curator.address,
    instructions: [ix],
    before: worldAccounts(world),
    unitsConsumed: 70_000n,
    effect: (ledger) => {
      ledger.create(
        world.proposal,
        { programOwner: PRIZE_ESCROW_PROGRAM, lamports: RENT.proposal },
        wallet,
      );
      ledger.create(world.proposalVault, tokenAccountInfo(world.proposal, 0n), wallet);
      ledger.tokens(world.tokenAccounts.wallet, world.proposalVault, total);
    },
  });
  return { ...fixture, terms };
}

/** `close_proposal`'s accounts in the generated client's order, with their roles. */
export const CLOSE_PROPOSAL_ACCOUNTS: readonly (readonly [name: string, role: AccountRole])[] = [
  ['authority', AccountRole.WRITABLE_SIGNER],
  ['proposal', AccountRole.WRITABLE],
  ['proposalVault', AccountRole.WRITABLE],
  ['mint', AccountRole.READONLY],
  ['sponsor', AccountRole.WRITABLE],
  ['sponsorTokenAccount', AccountRole.WRITABLE],
  ['config', AccountRole.WRITABLE],
  ['tokenProgram', AccountRole.READONLY],
  ['associatedTokenProgram', AccountRole.READONLY],
  ['systemProgram', AccountRole.READONLY],
  ['destination', AccountRole.WRITABLE],
  ['eventAuthority', AccountRole.READONLY],
  ['program', AccountRole.READONLY],
];

/** `close_proposal`'s data: discriminator, then the 32-byte `reasonSha256`. */
export function closeProposalData(reasonSha256: Uint8Array): Uint8Array {
  if (reasonSha256.length !== 32) throw new RangeError('reasonSha256 is 32 bytes');
  return Uint8Array.from([...DISCRIMINATORS.close_proposal, ...reasonSha256]);
}

/** A `close_proposal` fixture: the sponsor's withdrawal of what an open proposal holds. */
export interface CloseProposalFixture extends MakefunTransaction {
  /** USDC units the proposal's vault returns to the wallet's token account. */
  total: bigint;
}

/**
 * `close_proposal`: the wallet, as the proposal's sponsor, signs and sends its
 * withdrawal; it is the fee payer and the authority. The vault's `total` returns to the wallet's
 * own token account and the proposal's and the vault's rents to the wallet (`destination`): USDC
 * and lamports in, nothing out but the fee.
 */
export function closeProposal(
  world: MakefunWorld,
  o: { total?: bigint } = {},
): CloseProposalFixture {
  const k = world.keys;
  const wallet = k.wallet.address;
  const total = o.total ?? 50_000_000n;
  const named: Record<string, Address> = {
    authority: wallet,
    proposal: world.proposal,
    proposalVault: world.proposalVault,
    mint: world.mint,
    sponsor: wallet,
    sponsorTokenAccount: world.tokenAccounts.wallet,
    config: world.escrowConfig,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    systemProgram: SYSTEM_PROGRAM_ADDRESS,
    destination: wallet,
    eventAuthority: world.escrowEventAuthority,
    program: PRIZE_ESCROW_PROGRAM,
  };
  const ix: Instruction = {
    programAddress: PRIZE_ESCROW_PROGRAM,
    accounts: CLOSE_PROPOSAL_ACCOUNTS.map(([name, role]) => meta(named[name] as Address, role)),
    data: closeProposalData(crypto.getRandomValues(new Uint8Array(32))),
  };
  const before = worldAccounts(world);
  before.set(world.proposal, { programOwner: PRIZE_ESCROW_PROGRAM, lamports: RENT.proposal });
  before.set(world.proposalVault, tokenAccountInfo(world.proposal, total));
  const fixture = compileFixture({
    name: 'close_proposal (a sponsor withdrawal)',
    version: 'legacy',
    feePayer: wallet,
    instructions: [ix],
    before,
    unitsConsumed: 40_000n,
    effect: (ledger) => {
      ledger.tokens(world.proposalVault, world.tokenAccounts.wallet, total);
      ledger.close(world.proposalVault, wallet);
      ledger.close(world.proposal, wallet);
    },
  });
  return { ...fixture, total };
}

// ---------------------------------------------------------------------------------------------
// The claimant's own lookup table

/** A lookup table's header (`LOOKUP_TABLE_META_SIZE`); each address it holds adds 32 bytes. */
const LOOKUP_TABLE_META_BYTES = 56;

/** The rent-exempt minimum of a lookup table holding `count` addresses, as mainnet reads it. */
export function lookupTableRentAt(count: number, lamportsPerByte?: bigint): bigint {
  return rentExemptAt(LOOKUP_TABLE_META_BYTES + 32 * count, lamportsPerByte);
}

/** A lookup-table fixture: the transaction, the table, what it holds and the rent the wallet pays. */
export interface LookupTableFixture extends MakefunTransaction {
  table: Address;
  /** The addresses the table holds once the transaction lands. */
  addresses: readonly Address[];
  /** Lamports of rent the wallet pays for the table (mainnet's figure; 0 for a teardown). */
  rent: bigint;
}

export interface ClaimLookupTableOptions {
  /** The create's payer. Default the wallet, as Make.fun's CLI builds it. */
  payer?: Address;
  /** The table's authority. Default the wallet. */
  authority?: Address;
  /** A `SetComputeUnitLimit` first, or null for none. Default none, as Make.fun's CLI sends it. */
  computeUnitLimit?: number | null;
  /** A third instruction after the extend: `FreezeLookupTable`, or a System transfer to a stranger. */
  extra?: 'freeze' | 'system-transfer';
}

/** `CreateLookupTable`'s data: tag 0 (u32), the recent slot (u64), the table's bump. */
function createLookupTableData(recentSlot: bigint, bump: number): Uint8Array {
  return Uint8Array.from([
    ...getU32Encoder().encode(0),
    ...getU64Encoder().encode(recentSlot),
    bump,
  ]);
}

/** `ExtendLookupTable`'s data: tag 2 (u32), the address count (u64), the addresses. */
function extendLookupTableData(addresses: readonly Address[]): Uint8Array {
  return Uint8Array.from([
    ...getU32Encoder().encode(2),
    ...getU64Encoder().encode(BigInt(addresses.length)),
    ...addresses.flatMap((a) => [...getAddressEncoder().encode(a)]),
  ]);
}

/** The addresses Make.fun's CLI stores in the lookup table for the wallet's claim. */
function claimLookupAddresses(world: MakefunWorld): Address[] {
  return [
    world.escrow,
    world.mint,
    world.vault,
    world.tokenAccounts.wallet,
    world.receipt,
    TOKEN_PROGRAM_ADDRESS,
    ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    SYSTEM_PROGRAM_ADDRESS,
    world.escrowConfig,
    world.escrowEventAuthority,
  ];
}

/**
 * The lookup table Make.fun's CLI makes before a claim whose proof is too deep for a legacy claim:
 * ONE legacy transaction, the wallet its fee payer, with `CreateLookupTable` (table, the wallet as
 * authority, the wallet as payer, System program; the table derived from the authority and a recent
 * slot) then `ExtendLookupTable` (table, authority, payer, System program) with the claim's ten
 * addresses. The wallet pays the fee and the rent of the table at its full size.
 */
export async function claimLookupTable(
  world: MakefunWorld,
  o: ClaimLookupTableOptions = {},
): Promise<LookupTableFixture> {
  const wallet = world.keys.wallet.address;
  const authority = o.authority ?? wallet;
  const payer = o.payer ?? wallet;
  const recentSlot = 320_000_000n;
  const [table, bump] = await getProgramDerivedAddress({
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
    seeds: [getAddressEncoder().encode(authority), getU64Encoder().encode(recentSlot)],
  });
  const addresses = claimLookupAddresses(world);
  const accounts = (role: AccountRole) => [
    meta(table, AccountRole.WRITABLE),
    meta(authority, role),
    meta(payer, AccountRole.WRITABLE_SIGNER),
    meta(SYSTEM_PROGRAM_ADDRESS, AccountRole.READONLY),
  ];
  const instructions: Instruction[] = [];
  if (o.computeUnitLimit !== undefined && o.computeUnitLimit !== null) {
    instructions.push(getSetComputeUnitLimitInstruction({ units: o.computeUnitLimit }));
  }
  instructions.push(
    {
      programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
      accounts: accounts(AccountRole.READONLY_SIGNER),
      data: createLookupTableData(recentSlot, bump),
    },
    {
      programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
      accounts: accounts(AccountRole.READONLY_SIGNER),
      data: extendLookupTableData(addresses),
    },
  );
  if (o.extra === 'freeze') {
    instructions.push({
      programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
      accounts: [meta(table, AccountRole.WRITABLE), meta(authority, AccountRole.READONLY_SIGNER)],
      data: Uint8Array.from(getU32Encoder().encode(1)),
    });
  } else if (o.extra === 'system-transfer') {
    instructions.push(
      getTransferSolInstruction({
        source: noop(wallet),
        destination: world.keys.stranger.address,
        amount: 1_000n,
      }),
    );
  }
  const header = lookupTableRentAt(0);
  const rent = lookupTableRentAt(addresses.length);
  const fixture = compileFixture({
    name: `the claimant's lookup table, create and extend${o.extra === undefined ? '' : `, then ${o.extra}`}`,
    version: 'legacy',
    feePayer: wallet,
    instructions,
    before: worldAccounts(world),
    unitsConsumed: 4_500n,
    effect: (ledger) => {
      ledger.create(
        table,
        { programOwner: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS, lamports: header },
        payer,
      );
      ledger.lamports(payer, table, rent - header);
      if (o.extra === 'system-transfer')
        ledger.lamports(wallet, world.keys.stranger.address, 1_000n);
    },
  });
  return { ...fixture, table, addresses, rent };
}

/**
 * The claimant's lookup table taken down, one legacy transaction the wallet pays for:
 * `DeactivateLookupTable` (table, the wallet as authority), or, once deactivated,
 * `CloseLookupTable` (table, authority, the wallet as the recipient of its lamports). The table
 * exists before, holding the claim's addresses and their rent; `recipient` sends a close's lamports
 * elsewhere.
 */
export async function claimLookupTableTeardown(
  world: MakefunWorld,
  action: 'deactivate' | 'close',
  o: { recipient?: Address } = {},
): Promise<LookupTableFixture> {
  const wallet = world.keys.wallet.address;
  const recipient = o.recipient ?? wallet;
  const made = await claimLookupTable(world);
  const { table, addresses } = made;
  const ix: Instruction = {
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
    accounts: [
      meta(table, AccountRole.WRITABLE),
      meta(wallet, AccountRole.READONLY_SIGNER),
      ...(action === 'close' ? [meta(recipient, AccountRole.WRITABLE)] : []),
    ],
    data: Uint8Array.from(getU32Encoder().encode(action === 'close' ? 4 : 3)),
  };
  const before = worldAccounts(world);
  before.set(table, {
    programOwner: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
    lamports: lookupTableRentAt(addresses.length),
  });
  const fixture = compileFixture({
    name: `the claimant's lookup table, ${action}`,
    version: 'legacy',
    feePayer: wallet,
    instructions: [ix],
    before,
    unitsConsumed: 1_500n,
    effect: (ledger) => {
      if (action === 'close') ledger.close(table, recipient);
    },
  });
  return {
    ...fixture,
    chain: {
      ...fixture.chain,
      lookupTables: { ...fixture.chain.lookupTables, [table]: addresses },
    },
    table,
    addresses,
    rent: 0n,
  };
}
