import {
  AccountRole,
  type Address,
  decompileTransactionMessage,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { beforeAll, describe, expect, it } from 'vitest';
import { fakeReader } from '../fixtures/reader.ts';
import {
  accountChangeText,
  CHANGES,
  CLAIM_ACCOUNTS,
  CLOSE_PROPOSAL_ACCOUNTS,
  claimClearance,
  claimForward,
  claimHousePaid,
  claimLookupTable,
  claimLookupTableTeardown,
  claimTopUp,
  claimV0,
  closeProposal,
  closeProposalData,
  connectText,
  DISCRIMINATORS,
  delegationText,
  ENTRY_FEE_MEMO_PROGRAM,
  EXAMPLE,
  entryFeeExtraInstruction,
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  entryFeeWrongMemo,
  entryFeeX402Door,
  entryV1Text,
  entryV2Text,
  entryV3DelegatedText,
  entryV3Text,
  FIRST_CLAIM_RENT,
  LAMPORTS_PER_SIGNATURE,
  lookupTableRentAt,
  MAKEFUN_CHAIN,
  type MakefunTransaction,
  type MakefunWorld,
  makefunTexts,
  makefunWorld,
  mergeChainStates,
  mergeText,
  OPEN_TICKET_ACCOUNTS,
  PRIZE_ESCROW_PROGRAM,
  RENT,
  REQUEST_CLAIM_ACCOUNTS,
  requestClaim,
  revocationText,
  SIDE_MARKET_PROGRAM,
  SIWS_STATEMENTS,
  type StatedInstruction,
  SUBMIT_PROPOSAL_ACCOUNTS,
  simulationAnswer,
  siwsText,
  submitProposal,
  TRADE_ACCOUNTS,
  testRails,
  trade,
  walletDelta,
  walletText,
  withDelegate,
} from '../fixtures-makefun.ts';
import { tokenAccountRent } from '../gate/rules.ts';
import { openRails } from '../rails/envelope.ts';
import { HOST_PLACEHOLDER, RailsPayloadSchema } from '../rails/schema.ts';

// ---------------------------------------------------------------------------------------------
// The worked example of each text, copied byte for byte. Only the v3 Terms value differs: the
// example's has 65 hex characters, Make.fun takes a sha256's 64, so it is the example's first 64.

const SIWS_EXAMPLE = `make.fun wants you to sign in with your Solana account:
7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj

Create an API key for your make.fun account. No transaction, no fee.

URI: https://make.fun
Version: 1
Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
Nonce: 9f2c41a7b3e05d68
Issued At: 2026-11-23T04:15:00.000Z
Expiration Time: 2026-11-23T04:25:00.000Z`;

const ENTRY_V1_EXAMPLE = `make.fun entry v1
Domain: make.fun
Competition: paid-bounty
Repo: https://github.com/alice/bot
Commit: 3f786850e387550fdab836ed7e6dc881de23001b
Transcripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj
Nonce: 0a1b2c3d4e5f6071
Issued At: 2026-11-23T04:15:00.000Z`;

const ENTRY_V2_EXAMPLE = `make.fun entry v2
Domain: make.fun
Competition: paid-bounty
Source: bundle sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Commit: 3f786850e387550fdab836ed7e6dc881de23001b
Transcripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj
Payout: 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM
Delegation: 5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68
Nonce: 1a2b3c4d5e6f7081
Issued At: 2026-11-23T04:15:00.000Z`;

const ENTRY_V3_EXAMPLE = `make.fun entry v3
Domain: make.fun
Competition: rehosted-patch-01
Source: bundle sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Commit: 3f786850e387550fdab836ed7e6dc881de23001b
Transcripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj
Nonce: 2a3b4c5d6e7f8091
Issued At: 2026-11-23T04:15:00.000Z
Terms: 0d7c2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d`;

const ENTRY_V3_DELEGATED_EXAMPLE = `make.fun entry v3
Domain: make.fun
Competition: paid-bounty
Source: bundle sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Commit: 3f786850e387550fdab836ed7e6dc881de23001b
Transcripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj
Payout: 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM
Delegation: 5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68
Nonce: 1a2b3c4d5e6f7081
Issued At: 2026-11-23T04:15:00.000Z
Terms: 0d7c2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d`;

const WALLET_EXAMPLE = `make.fun wallet v1
Domain: make.fun
Account: 0190f5c0-0000-7000-8000-0000000000d7
Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj
Issued At: 2026-11-23T04:15:00.000Z`;

const STEP_UP_EXAMPLE = `make.fun account change v1; Change: create the API key "ci", good for 30 days; Domain: make.fun; Account: @swift-ibis-88; Wallet: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj; Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp; Nonce: 5f2c41a7b3e05d689f2c41a7b3e05d68; Issued At: 2026-11-23T04:15:00.000Z; Expiration Time: 2026-11-23T04:20:00.000Z`;

const DELEGATION_EXAMPLE = `make.fun delegation v1; Domain: make.fun; Payout: 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM; Agent: 7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj; Competitions: *; Nonce: 0a1b2c3d4e5f6071; Issued At: 2026-11-23T04:15:00.000Z; Expiration Time: 2026-12-23T04:15:00.000Z`;

const REVOCATION_EXAMPLE = `make.fun revocation v1; Domain: make.fun; Payout: 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM; Delegation: 5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68; Then: release; Issued At: 2026-11-23T04:15:00.000Z`;

const MERGE_EXAMPLE = `make.fun wants you to merge your Solana account's make.fun account:
7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj

Merge the make.fun account @old (0190f5c0-0000-7000-8000-0000000000d7) into @new (0190f5c0-0000-7000-8000-0000000000e1). Its entries, rewards and history move there and @old will point to it. This cannot be undone. No transaction, no fee.

URI: https://make.fun/profile?tab=keys
Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
Nonce: 5f2c41a7b3e05d689f2c41a7b3e05d68
Issued At: 2026-11-23T04:15:00.000Z
Expiration Time: 2026-11-23T04:30:00.000Z`;

const CONNECT_EXAMPLE = `make.fun wants you to connect your Solana account:
7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj

Connect this wallet to the make.fun account that approves the code below. Your agent will enter competitions as that account. No transaction, no fee.

URI: https://make.fun/connect
Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
Code: BCDF-GHJK
Issued At: 2026-11-23T04:15:00.000Z
Expiration Time: 2026-11-23T04:30:00.000Z`;

describe('Make.fun texts', () => {
  it('builds each worked example byte for byte', () => {
    expect(siwsText()).toBe(SIWS_EXAMPLE);
    expect(entryV1Text()).toBe(ENTRY_V1_EXAMPLE);
    expect(entryV2Text()).toBe(ENTRY_V2_EXAMPLE);
    expect(entryV3Text()).toBe(ENTRY_V3_EXAMPLE);
    expect(entryV3DelegatedText()).toBe(ENTRY_V3_DELEGATED_EXAMPLE);
    expect(walletText()).toBe(WALLET_EXAMPLE);
    expect(accountChangeText()).toBe(STEP_UP_EXAMPLE);
    expect(delegationText()).toBe(DELEGATION_EXAMPLE);
    expect(revocationText()).toBe(REVOCATION_EXAMPLE);
    expect(mergeText()).toBe(MERGE_EXAMPLE);
    expect(connectText()).toBe(CONNECT_EXAMPLE);
  });

  it('builds SIWS with each of the three statements and nothing else changed', () => {
    for (const purpose of ['sign_in', 'link', 'key'] as const) {
      const lines = siwsText({ purpose }).split('\n');
      expect(lines[3]).toBe(SIWS_STATEMENTS[purpose]);
      expect(lines.filter((_, i) => i !== 3)).toEqual(
        SIWS_EXAMPLE.split('\n').filter((_, i) => i !== 3),
      );
    }
    expect(SIWS_STATEMENTS.sign_in).toBe('Sign in to make.fun. No transaction, no fee.');
    expect(SIWS_STATEMENTS.link).toBe(
      'Link this wallet to your make.fun account. No transaction, no fee.',
    );
  });

  it('builds the grant-target merge with its Code line and the connect URI', () => {
    const lines = mergeText({ target: { kind: 'grant', code: 'BCDF-GHJK' } }).split('\n');
    expect(lines[3]).toBe(
      'Merge the make.fun account @old (0190f5c0-0000-7000-8000-0000000000d7) into the make.fun account that approves code BCDF-GHJK. Its entries, rewards and history move there and @old will point to it. This cannot be undone. No transaction, no fee.',
    );
    expect(lines.slice(5)).toEqual([
      'URI: https://make.fun/connect',
      'Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      'Code: BCDF-GHJK',
      'Nonce: 5f2c41a7b3e05d689f2c41a7b3e05d68',
      'Issued At: 2026-11-23T04:15:00.000Z',
      'Expiration Time: 2026-11-23T04:30:00.000Z',
    ]);
  });

  it("gives the line counts Make.fun's builders write for each entry version", () => {
    expect(entryV1Text().split('\n')).toHaveLength(9);
    expect(entryV2Text().split('\n')).toHaveLength(11);
    expect(entryV3Text().split('\n')).toHaveLength(10);
    expect(entryV3DelegatedText().split('\n')).toHaveLength(12);
  });

  it('words each Change family as Make.fun does', () => {
    const w = EXAMPLE.wallet;
    const p = EXAMPLE.payout;
    expect(CHANGES.apiKeyCreate()).toBe('create the API key "ci", good for 30 days');
    expect(CHANGES.apiKeyCreateUnnamed(7)).toBe('create an API key with no name, good for 7 days');
    expect(CHANGES.apiKeyChange()).toBe(
      'change the API key "ci": rename it to "x", turn it off, make it expire in 30 days',
    );
    expect(CHANGES.apiKeyDelete()).toBe('delete the API key "ci"');
    expect(CHANGES.walletAdd(w)).toBe(`add the wallet ${w} to this account`);
    expect(CHANGES.signInAdd()).toBe('add a GitHub sign-in to this account');
    expect(CHANGES.walletRemove(w, p)).toBe(
      `remove the wallet ${w} from this account, delete the API keys it made or confirmed, and make ${p} its primary wallet`,
    );
    expect(CHANGES.walletRemove(w)).toBe(
      `remove the wallet ${w} from this account and delete the API keys it made or confirmed`,
    );
    expect(CHANGES.signInRemove()).toBe('remove the password sign-in from this account');
    expect(CHANGES.contact()).toBe('set the email to "ada@example.org" and clear the phone');
    expect(CHANGES.username()).toBe('change the username from @old to @new');
    expect(CHANGES.payoutPin(p, w, '2026-12-23T04:15:00.000Z')).toBe(
      `pin this account's rewards to the wallet ${p} (agent ${w}, every competition, until 2026-12-23T04:15:00.000Z)`,
    );
    expect(CHANGES.payoutPin(p, w, '2026-12-23T04:15:00.000Z', ['a', 'b', 'c'])).toContain(
      '(agent ',
    );
    expect(CHANGES.payoutPin(p, w, 'x', ['a', 'b', 'c'])).toContain(', competitions a, b and c, ');
    expect(CHANGES.payoutPinClear(p)).toBe(
      `clear this account's payout pin to the wallet ${p} (entries signed from now on pay the wallet that signs them)`,
    );
    expect(CHANGES.adminSession()).toBe(
      'allow admin changes from this browser session for 24 hours',
    );
  });

  it('makes every text for a wallet: LF only, no trailing newline, a rails first line each', async () => {
    const world = await makefunWorld();
    const rails = await testRails(world.keys);
    const k = world.keys;
    const texts = makefunTexts({
      wallet: k.wallet.address,
      other: k.other.address,
      payout: k.payout.address,
      issuedAt: '2026-11-23T04:15:00.000Z',
    });
    const all = [
      ...Object.entries(texts).filter(([, v]) => typeof v === 'string'),
      ...Object.entries(texts.accountChange),
    ] as [string, string][];
    expect(all).toHaveLength(16 + 13);
    const firstLines = rails.payload.texts.map((t) => ({
      shape: t.shape,
      line: t.first_line.replace(HOST_PLACEHOLDER, 'make.fun'),
      max: t.max_bytes,
    }));
    for (const [name, text] of all) {
      expect(text, name).not.toMatch(/\r|\n$/);
      const lines = text.includes('\n');
      const head = lines ? text.split('\n')[0] : text.split('; ')[0];
      const entry = firstLines.find((f) => f.line === head);
      expect(entry, `${name}: ${head}`).toBeDefined();
      expect(entry?.shape).toBe(lines ? 'lines' : 'segments');
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(entry?.max ?? 0);
    }
    expect(texts.walletOther).toContain(`Wallet: ${k.other.address}`);
    expect(texts.walletSelf).toContain(`Wallet: ${k.wallet.address}`);
    expect(texts.entryV2).toContain(`Payout: ${k.payout.address}`);
    expect(texts.delegation).toContain(`Payout: ${k.wallet.address}; Agent: ${k.other.address}`);
    // Step-up texts are printable ASCII on one line, at most 1 024 bytes.
    for (const text of Object.values(texts.accountChange)) {
      expect(text).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Wires

interface Decoded {
  version: 'legacy' | 0;
  signatures: Record<string, unknown>;
  staticAccounts: readonly Address[];
  numSigners: number;
  lookups: readonly { lookupTableAddress: Address }[];
  feePayer: Address;
  instructions: {
    programAddress: Address;
    accounts: { address: Address; role: AccountRole }[];
    data: Uint8Array;
  }[];
}

function decode(fx: MakefunTransaction): Decoded {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(fx.wire));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const tables: Record<Address, Address[]> = {};
  for (const [table, addresses] of Object.entries(fx.lookupTables)) {
    tables[table as Address] = [...addresses];
  }
  const message = decompileTransactionMessage(compiled, { addressesByLookupTableAddress: tables });
  expect(Buffer.from(tx.messageBytes).equals(Buffer.from(fx.messageBytes))).toBe(true);
  // A legacy and a v0 message type their instructions apart; one array type maps both.
  const instructions: readonly Instruction[] = message.instructions;
  return {
    version: compiled.version as 'legacy' | 0,
    signatures: tx.signatures,
    staticAccounts: compiled.staticAccounts,
    numSigners: compiled.header.numSignerAccounts,
    lookups: 'addressTableLookups' in compiled ? (compiled.addressTableLookups ?? []) : [],
    feePayer: message.feePayer.address,
    instructions: instructions.map((ix) => ({
      programAddress: ix.programAddress,
      accounts: (ix.accounts ?? []).map((a) => ({ address: a.address, role: a.role })),
      data: Uint8Array.from(ix.data ?? []),
    })),
  };
}

function mergedRoles(fx: MakefunTransaction): Map<Address, AccountRole> {
  const signer = new Set<Address>([fx.feePayer]);
  const writable = new Set<Address>([fx.feePayer]);
  for (const ix of fx.instructions) {
    for (const a of ix.accounts) {
      if (a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER) {
        signer.add(a.address);
      }
      if (a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER) {
        writable.add(a.address);
      }
    }
  }
  const roles = new Map<Address, AccountRole>();
  for (const ix of fx.instructions) {
    for (const a of [{ address: ix.programAddress }, ...ix.accounts]) {
      const s = signer.has(a.address);
      const w = writable.has(a.address);
      roles.set(
        a.address,
        s
          ? w
            ? AccountRole.WRITABLE_SIGNER
            : AccountRole.READONLY_SIGNER
          : w
            ? AccountRole.WRITABLE
            : AccountRole.READONLY,
      );
    }
  }
  return roles;
}

/** The wire decodes to the instructions the fixture states, each account in its merged role. */
function expectDecodesAsStated(fx: MakefunTransaction): Decoded {
  const d = decode(fx);
  expect(d.version).toBe(fx.version);
  expect(d.feePayer).toBe(fx.feePayer);
  expect(d.staticAccounts).toEqual(fx.staticAccounts);
  expect(d.staticAccounts.slice(0, d.numSigners)).toEqual(fx.signers);
  expect(Object.keys(d.signatures)).toEqual(fx.signers);
  for (const sig of Object.values(d.signatures)) expect(sig).toBeNull();
  const roles = mergedRoles(fx);
  expect(d.instructions).toHaveLength(fx.instructions.length);
  fx.instructions.forEach((want: StatedInstruction, i) => {
    const got = d.instructions[i];
    expect(got?.programAddress).toBe(want.programAddress);
    expect(got?.accounts.map((a) => a.address)).toEqual(want.accounts.map((a) => a.address));
    expect(got?.accounts.map((a) => a.role)).toEqual(
      want.accounts.map((a) => roles.get(a.address)),
    );
    expect(Buffer.from(got?.data ?? []).toString('hex')).toBe(
      Buffer.from(want.data).toString('hex'),
    );
  });
  // The canned simulation covers every account key and is filed under the wire.
  expect(fx.chain.simulations.get(fx.wire)).toBe(fx.simulation);
  expect(fx.chain.blockhashes).toContain(fx.blockhash);
  expect(fx.simulation.preLamports).toHaveLength(fx.accountKeys.length);
  expect(fx.simulation.postLamports).toHaveLength(fx.accountKeys.length);
  return d;
}

function u64(n: bigint): string {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b.toString('hex');
}

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex');
}

function transferCheckedHex(amount: bigint, decimals = 6): string {
  return `0c${u64(amount)}${decimals.toString(16).padStart(2, '0')}`;
}

async function ata(owner: Address, mint: Address): Promise<Address> {
  const [found] = await findAssociatedTokenPda({
    owner,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return found;
}

/** Lamports the fee payer pays as the network fee with no priority fee. */
function baseFee(fx: MakefunTransaction): bigint {
  return LAMPORTS_PER_SIGNATURE * BigInt(fx.signers.length);
}

let world: MakefunWorld;
let wallet: Address;

beforeAll(async () => {
  world = await makefunWorld();
  wallet = world.keys.wallet.address;
});

describe('entry fee', () => {
  it('the wallet-paid quote: legacy, memo then pot and fund legs, the reference on the first, the wallet alone', () => {
    const fx = entryFeeQuote(world);
    const d = expectDecodesAsStated(fx);
    expect(fx.signers).toEqual([wallet]);
    expect(d.lookups).toHaveLength(0);
    const [memo, pot, fund, ...rest] = d.instructions;
    expect(rest).toHaveLength(0);
    expect(memo?.programAddress).toBe(ENTRY_FEE_MEMO_PROGRAM);
    expect(ENTRY_FEE_MEMO_PROGRAM).toBe('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    expect(memo?.accounts).toEqual([]);
    expect(new TextDecoder().decode(memo?.data)).toBe('make.fun entry fee paid-bounty');
    expect(pot?.programAddress).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(pot?.accounts.map((a) => a.address)).toEqual([
      world.tokenAccounts.wallet,
      world.mint,
      world.vault,
      wallet,
      fx.quote.reference,
    ]);
    expect(pot?.accounts[4]?.role).toBe(AccountRole.READONLY);
    expect(hex(pot?.data ?? new Uint8Array())).toBe(transferCheckedHex(4_250_000n));
    expect(fund?.accounts.map((a) => a.address)).toEqual([
      world.tokenAccounts.wallet,
      world.mint,
      world.tokenAccounts.fund,
      wallet,
    ]);
    expect(hex(fund?.data ?? new Uint8Array())).toBe(transferCheckedHex(750_000n));
    expect(fx.quote.pot + fx.quote.fund + fx.quote.creator).toBe(fx.quote.amount);
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.lamports).toBe(-baseFee(fx));
    expect(delta.tokens.get(world.mint)).toBe(-5_000_000n);
  });

  it('a creator share: CreateIdempotent funded by the wallet, then the creator leg', async () => {
    const fx = entryFeeQuote(world, { creator: 1_000_000n });
    const d = expectDecodesAsStated(fx);
    const [, , , create, creator] = d.instructions;
    expect(create?.programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect(hex(create?.data ?? new Uint8Array())).toBe('01');
    expect(create?.accounts.map((a) => a.address)).toEqual([
      wallet,
      await ata(world.keys.creator.address, world.mint),
      world.keys.creator.address,
      world.mint,
      SYSTEM_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
    ]);
    expect(creator?.accounts[2]?.address).toBe(world.tokenAccounts.creator);
    expect(hex(creator?.data ?? new Uint8Array())).toBe(transferCheckedHex(1_000_000n));
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(-baseFee(fx) - RENT.tokenAccount);
  });

  it('the house-paid quote: the house first and fee payer, the wallet second, nothing created', () => {
    const fx = entryFeeHousePaid(world, { creator: 1_000_000n });
    const d = expectDecodesAsStated(fx);
    expect(fx.signers).toEqual([world.keys.houseFeePayer.address, wallet]);
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      ENTRY_FEE_MEMO_PROGRAM,
      TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
    ]);
    expect(d.instructions[1]?.accounts.at(-1)?.address).toBe(fx.quote.reference);
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(0n);
    expect(walletDelta(fx.simulation, wallet).tokens.get(world.mint)).toBe(-5_000_000n);
  });

  it("the entry fee's x402 door: v0, no table, the house named in no instruction", async () => {
    const fx = entryFeeX402Door(world, { creator: 1_000_000n });
    const d = expectDecodesAsStated(fx);
    const house = world.keys.houseFeePayer.address;
    expect(d.version).toBe(0);
    expect(d.lookups).toHaveLength(0);
    expect(fx.signers).toEqual([house, wallet]);
    for (const ix of d.instructions) {
      expect(ix.accounts.map((a) => a.address)).not.toContain(house);
    }
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      ENTRY_FEE_MEMO_PROGRAM,
    ]);
    const r = fx.requirement;
    expect(r).toMatchObject({
      scheme: 'exact',
      network: MAKEFUN_CHAIN,
      asset: world.mint,
      amount: '5000000',
      payTo: world.escrow,
      maxTimeoutSeconds: 60,
    });
    expect(r.extra).toMatchObject({
      feePayer: house,
      memo: 'make.fun entry fee paid-bounty',
      recentBlockhash: fx.blockhash,
      transactionVersions: [0],
    });
    expect(r.extra).not.toHaveProperty('ataCreationRequired');
    const legs = [
      { payTo: r.payTo, amount: BigInt(r.amount) - 750_000n - 1_000_000n },
      ...(r.extra.splits ?? []).map((s) => ({ payTo: s.payTo, amount: BigInt(s.amount) })),
    ];
    const transfers = d.instructions.filter((ix) => ix.programAddress === TOKEN_PROGRAM_ADDRESS);
    expect(transfers).toHaveLength(legs.length);
    for (const [i, leg] of legs.entries()) {
      const t = transfers[i];
      expect(t?.accounts).toHaveLength(4);
      expect(t?.accounts[0]?.address).toBe(world.tokenAccounts.wallet);
      expect(t?.accounts[2]?.address).toBe(await ata(leg.payTo as Address, world.mint));
      expect(t?.accounts[3]?.address).toBe(wallet);
      expect(hex(t?.data ?? new Uint8Array())).toBe(transferCheckedHex(leg.amount));
    }
    expect(new TextDecoder().decode(d.instructions.at(-1)?.data)).toBe(r.extra.memo);
  });

  it('the wrong-leg, wrong-memo and extra-instruction variants differ from the quote only there', () => {
    const quote = entryFeeQuote(world);
    const wrongLeg = entryFeeWrongLeg(world);
    const dl = expectDecodesAsStated(wrongLeg);
    expect(dl.instructions[1]?.accounts[2]?.address).toBe(world.tokenAccounts.stranger);
    expect(dl.instructions[1]?.accounts[2]?.address).not.toBe(quote.quote.vault);

    const wrongMemo = entryFeeWrongMemo(world, { feePayer: 'house' });
    const dm = expectDecodesAsStated(wrongMemo);
    expect(wrongMemo.signers[0]).toBe(world.keys.houseFeePayer.address);
    expect(new TextDecoder().decode(dm.instructions[0]?.data)).toBe('make.fun prize paid-bounty');

    const approve = entryFeeExtraInstruction(world);
    const da = expectDecodesAsStated(approve);
    expect(da.instructions).toHaveLength(4);
    expect(da.instructions[3]?.programAddress).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(da.instructions[3]?.data[0]).toBe(4);
    expect(da.instructions[3]?.accounts.map((a) => a.address)).toEqual([
      world.tokenAccounts.wallet,
      world.keys.stranger.address,
      wallet,
    ]);
    expect(approve.simulation.after.get(world.tokenAccounts.wallet)?.token?.delegate).toBe(
      world.keys.stranger.address,
    );

    const sol = entryFeeExtraInstruction(world, { extra: 'system-transfer' });
    const ds = expectDecodesAsStated(sol);
    expect(ds.instructions[3]?.programAddress).toBe(SYSTEM_PROGRAM_ADDRESS);
    expect(hex(ds.instructions[3]?.data ?? new Uint8Array())).toBe(`02000000${u64(1_000_000n)}`);
    expect(walletDelta(sol.simulation, wallet).lamports).toBe(-baseFee(sol) - 1_000_000n);
  });
});

describe('claims', () => {
  function claimOf(d: Decoded) {
    const ix = d.instructions.find((i) => i.programAddress === PRIZE_ESCROW_PROGRAM);
    if (ix === undefined) throw new Error('no claim instruction');
    return ix;
  }

  it('the clearance claim: accounts in the generated order, the claimant paying, compliance co-signing', async () => {
    const fx = await claimClearance(world);
    const d = expectDecodesAsStated(fx);
    expect(fx.feePayer).toBe(wallet);
    expect([...fx.signers].sort()).toEqual([wallet, world.keys.compliance.address].sort());
    const ix = claimOf(d);
    const a = fx.claim.accounts;
    expect(ix.accounts.map((m) => m.address)).toEqual(CLAIM_ACCOUNTS.map(([name]) => a[name]));
    expect(ix.accounts.map((m) => m.address)).toEqual([
      wallet,
      wallet,
      world.keys.compliance.address,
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
      PRIZE_ESCROW_PROGRAM,
    ]);
    expect(world.vault).toBe(await ata(world.escrow, world.mint));
    const proof = fx.claim.proof.map((p) => hex(p)).join('');
    expect(hex(ix.data)).toBe(
      `${hex(DISCRIMINATORS.claim)}${u64(25_000_000n)}${u64(0n)}02000000${proof}`,
    );
    expect(d.instructions[0]?.programAddress).toBe(COMPUTE_BUDGET_PROGRAM_ADDRESS);
    // Mainnet's rents, (128 + bytes) × 5 080: the receipt 74 bytes, the token account 165, the
    // ticket 118, the proposal 559, the mint 82.
    expect(RENT).toEqual({
      receipt: 1_026_160n,
      tokenAccount: 1_488_440n,
      ticket: 1_249_680n,
      proposal: 3_489_960n,
      mint: 1_066_800n,
    });
    // The token account's rent is what a reader modelling mainnet answers for 165 bytes.
    expect(await tokenAccountRent(fakeReader())).toBe(RENT.tokenAccount);
    expect(FIRST_CLAIM_RENT).toBe(2_514_600n);
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.lamports).toBe(-(2_514_600n + baseFee(fx)));
    expect(delta.tokens.get(world.mint)).toBe(25_000_000n);
  });

  it('the house-paid claim: the house pays the fee and the rents, the wallet nothing', async () => {
    const fx = await claimHousePaid(world);
    const d = expectDecodesAsStated(fx);
    expect(fx.feePayer).toBe(world.keys.houseFeePayer.address);
    expect(claimOf(d).accounts[1]?.address).toBe(world.keys.houseFeePayer.address);
    expect(fx.signers).toHaveLength(3);
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(0n);
    expect(walletDelta(fx.simulation, wallet).tokens.get(world.mint)).toBe(25_000_000n);
  });

  it('a claim without a compliance key names the program in its place', async () => {
    const fx = await claimClearance(world, { compliance: false });
    const d = expectDecodesAsStated(fx);
    expect(claimOf(d).accounts[2]).toEqual({
      address: PRIZE_ESCROW_PROGRAM,
      role: AccountRole.READONLY,
    });
    expect(fx.signers).toEqual([wallet]);
  });

  it('the top-up claim: transfer in, claim, deduction out, the wallet netting zero lamports', async () => {
    const fx = await claimTopUp(world);
    const d = expectDecodesAsStated(fx);
    const prize = world.keys.prizeWallet.address;
    expect(fx.feePayer).toBe(prize);
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      SYSTEM_PROGRAM_ADDRESS,
      PRIZE_ESCROW_PROGRAM,
      TOKEN_PROGRAM_ADDRESS,
    ]);
    expect(d.instructions[0]?.accounts.map((a) => a.address)).toEqual([prize, wallet]);
    expect(hex(d.instructions[0]?.data ?? new Uint8Array())).toBe(`02000000${u64(2_514_600n)}`);
    expect(claimOf(d).accounts[1]?.address).toBe(wallet);
    expect(d.instructions[2]?.accounts.map((a) => a.address)).toEqual([
      world.tokenAccounts.wallet,
      world.mint,
      world.tokenAccounts.prizeWallet,
      wallet,
    ]);
    expect(hex(d.instructions[2]?.data ?? new Uint8Array())).toBe(transferCheckedHex(500_000n));
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.lamports).toBe(0n);
    expect(delta.tokens.get(world.mint)).toBe(24_500_000n);
  });

  it('a forward leg: CreateIdempotent of the destination and TransferChecked of what the claim took', async () => {
    const dest = world.keys.payout.address;
    const fx = await claimForward(world, dest);
    const d = expectDecodesAsStated(fx);
    const [create, send] = d.instructions.slice(-2);
    const destAta = await ata(dest, world.mint);
    expect(create?.programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect(create?.accounts.map((a) => a.address).slice(0, 3)).toEqual([wallet, destAta, dest]);
    expect(send?.accounts.map((a) => a.address)).toEqual([
      world.tokenAccounts.wallet,
      world.mint,
      destAta,
      wallet,
    ]);
    expect(hex(send?.data ?? new Uint8Array())).toBe(transferCheckedHex(25_000_000n));
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.tokens.get(world.mint)).toBe(0n);
    expect(delta.lamports).toBe(-(2_514_600n + RENT.tokenAccount + baseFee(fx)));
    expect(fx.forward).toEqual({ destination: dest, tokenAccount: destAta, amount: 25_000_000n });
  });

  it('a top-up claim forwarded: the spare to the destination, the forward less the deduction', async () => {
    const dest = world.keys.stranger.address;
    const fx = await claimForward(world, dest, { shape: 'top-up' });
    const d = expectDecodesAsStated(fx);
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      SYSTEM_PROGRAM_ADDRESS,
      SYSTEM_PROGRAM_ADDRESS,
      PRIZE_ESCROW_PROGRAM,
      TOKEN_PROGRAM_ADDRESS,
      ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
    ]);
    expect(fx.forward?.amount).toBe(24_500_000n);
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(0n);
  });

  it('the v0 claim loads its accounts through the house lookup table', async () => {
    const fx = await claimV0(world);
    const d = expectDecodesAsStated(fx);
    expect(d.version).toBe(0);
    expect(d.lookups.map((l) => l.lookupTableAddress)).toEqual([world.claimLookupTable]);
    expect(fx.lookupTables[world.claimLookupTable]).toContain(world.vault);
    expect(fx.chain.lookupTables[world.claimLookupTable]).toEqual(
      fx.lookupTables[world.claimLookupTable],
    );
    expect(fx.staticAccounts).not.toContain(world.vault);
    expect(fx.accountKeys).toContain(world.vault);
    expect(fx.accountKeys.length).toBeGreaterThan(fx.staticAccounts.length);
    expect(claimOf(d).accounts[5]?.address).toBe(world.vault);
    expect(walletDelta(fx.simulation, wallet).tokens.get(world.mint)).toBe(25_000_000n);
  });

  it('request_claim: its accounts and data', () => {
    const fx = requestClaim(world);
    const d = expectDecodesAsStated(fx);
    const ix = claimOf(d);
    expect(ix.accounts).toHaveLength(REQUEST_CLAIM_ACCOUNTS.length);
    expect(ix.accounts.map((a) => a.address)).toEqual([
      wallet,
      wallet,
      world.escrow,
      world.receipt,
      SYSTEM_PROGRAM_ADDRESS,
      world.escrowConfig,
      world.escrowEventAuthority,
      PRIZE_ESCROW_PROGRAM,
    ]);
    expect(hex(ix.data)).toBe(
      `${hex(DISCRIMINATORS.request_claim)}${u64(25_000_000n)}02000000${fx.proof.map(hex).join('')}`,
    );
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(-(RENT.receipt + baseFee(fx)));
  });

  it('submit_proposal: the wallet as sponsor, the curator paying, its discriminator listed', async () => {
    const fx = submitProposal(world);
    const rails = await testRails(world.keys);
    const d = expectDecodesAsStated(fx);
    expect(fx.feePayer).toBe(world.keys.curator.address);
    expect(fx.signers).toEqual([world.keys.curator.address, wallet]);
    const ix = claimOf(d);
    expect(ix.accounts).toHaveLength(SUBMIT_PROPOSAL_ACCOUNTS.length);
    expect(ix.accounts[0]?.address).toBe(wallet);
    expect(ix.accounts[4]?.address).toBe(world.tokenAccounts.wallet);
    expect(hex(ix.data.slice(0, 8))).toBe('e026d234a796dd96');
    expect(hex(ix.data.slice(8, 24))).toBe(hex(world.competitionId));
    // 8 + 16 + terms (8 + 32 + 4×32 + 4 + 1 + 8 + 8×8) + 8 + 8
    expect(ix.data).toHaveLength(8 + 16 + 245 + 16);
    const listed = rails.payload.programs.prize_escrow?.instructions;
    expect(listed).toContainEqual({ name: 'submit_proposal', discriminator: 'e026d234a796dd96' });
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.tokens.get(world.mint)).toBe(-50_000_000n);
    expect(delta.lamports).toBe(-(RENT.proposal + RENT.tokenAccount));
  });

  it('close_proposal: the wallet signs and pays its own withdrawal, USDC and rents back in', async () => {
    const fx = closeProposal(world);
    const rails = await testRails(world.keys);
    const d = expectDecodesAsStated(fx);
    expect(fx.feePayer).toBe(wallet);
    expect(fx.signers).toEqual([wallet]);
    const ix = claimOf(d);
    expect(ix.accounts.map((a) => a.address)).toEqual([
      wallet,
      world.proposal,
      world.proposalVault,
      world.mint,
      wallet,
      world.tokenAccounts.wallet,
      world.escrowConfig,
      TOKEN_PROGRAM_ADDRESS,
      ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      SYSTEM_PROGRAM_ADDRESS,
      wallet,
      world.escrowEventAuthority,
      PRIZE_ESCROW_PROGRAM,
    ]);
    expect(ix.accounts).toHaveLength(CLOSE_PROPOSAL_ACCOUNTS.length);
    expect(hex(ix.data.slice(0, 8))).toBe('d5b28b1332bf52f5');
    expect(ix.data).toHaveLength(8 + 32);
    expect(rails.payload.programs.prize_escrow?.instructions).toContainEqual({
      name: 'close_proposal',
      discriminator: 'd5b28b1332bf52f5',
    });
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.tokens.get(world.mint)).toBe(fx.total);
    expect(delta.lamports).toBe(RENT.proposal + RENT.tokenAccount - baseFee(fx));
    // The proposal and its vault are closed after it.
    expect(fx.simulation.after.has(world.proposal)).toBe(false);
    expect(fx.simulation.after.has(world.proposalVault)).toBe(false);
    expect(() => closeProposalData(new Uint8Array(31))).toThrow(RangeError);
  });
});

describe('side-market trades', () => {
  function tradeOf(d: Decoded) {
    const ix = d.instructions.at(-1);
    if (ix === undefined) throw new Error('no trade');
    return ix;
  }

  it('a buy: the operator pays, the wallet signs read-only, USDC out to vault and fees', () => {
    const fx = trade(world);
    const d = expectDecodesAsStated(fx);
    const operator = world.keys.operator.address;
    expect(fx.signers).toEqual([operator, wallet]);
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      SIDE_MARKET_PROGRAM,
    ]);
    const ix = tradeOf(d);
    expect(ix.accounts).toHaveLength(TRADE_ACCOUNTS.length);
    expect(ix.accounts.map((a) => a.address)).toEqual([
      wallet,
      operator,
      world.marketConfig,
      world.market,
      world.mint,
      world.marketVault,
      world.marketFees,
      world.ticket,
      world.tokenAccounts.wallet,
      TOKEN_PROGRAM_ADDRESS,
      SYSTEM_PROGRAM_ADDRESS,
      world.marketEventAuthority,
      SIDE_MARKET_PROGRAM,
    ]);
    const limitHex = u64(fx.limit);
    expect(hex(ix.data)).toBe(`${hex(DISCRIMINATORS.trade)}0000${u64(10n)}${limitHex}`);
    expect(ix.data).toHaveLength(26);
    const delta = walletDelta(fx.simulation, wallet);
    expect(delta.tokens.get(world.mint)).toBe(-fx.usdcOut);
    expect(fx.usdcOut).toBe(2_040_000n);
    expect(delta.lamports).toBe(0n);
  });

  it('a first buy carries open_ticket; the operator pays the ticket', () => {
    const fx = trade(world, { openTicket: true, priorityMicroLamports: 10_000n });
    const d = expectDecodesAsStated(fx);
    expect(d.instructions.map((ix) => ix.programAddress)).toEqual([
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      SIDE_MARKET_PROGRAM,
      SIDE_MARKET_PROGRAM,
    ]);
    const open = d.instructions[2];
    expect(open?.accounts).toHaveLength(OPEN_TICKET_ACCOUNTS.length);
    expect(hex(open?.data ?? new Uint8Array())).toBe(
      `${hex(DISCRIMINATORS.open_ticket)}${hex(Uint8Array.from(getAddressEncoder().encode(wallet)))}`,
    );
    expect(open?.accounts.map((a) => a.address)).toEqual([
      world.keys.operator.address,
      world.marketConfig,
      world.market,
      world.ticket,
      SYSTEM_PROGRAM_ADDRESS,
      world.marketEventAuthority,
      SIDE_MARKET_PROGRAM,
    ]);
    const operator = world.keys.operator.address;
    const i = fx.accountKeys.indexOf(operator);
    const paid = (fx.simulation.preLamports[i] ?? 0n) - (fx.simulation.postLamports[i] ?? 0n);
    // 2 signatures, 10 000 µ-lamports × 400 000 units = 4 000 lamports priority, the ticket's rent.
    expect(paid).toBe(10_000n + 4_000n + RENT.ticket);
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(0n);
  });

  it('a sell: a negative delta for YES, USDC back to the wallet, none out', () => {
    const fx = trade(world, { side: 'sell' });
    const d = expectDecodesAsStated(fx);
    const data = Buffer.from(tradeOf(d).data);
    expect(data.readBigInt64LE(10)).toBe(-10n);
    expect(fx.usdcOut).toBe(0n);
    expect(walletDelta(fx.simulation, wallet).tokens.get(world.mint)).toBe(2_000_000n);
    const noBuy = trade(world, { side: 'buy', outcome: 'no' });
    expect(Buffer.from(tradeOf(decode(noBuy)).data).readBigInt64LE(10)).toBe(-10n);
    const sellWithTicket = trade(world, { side: 'sell', openTicket: true });
    expectDecodesAsStated(sellWithTicket);
  });
});

describe('canned simulations and chain state', () => {
  it('answers postAccounts for the addresses asked, null for one that does not exist', async () => {
    const fx = await claimClearance(world);
    const answer = simulationAnswer(fx.simulation, [
      world.tokenAccounts.wallet,
      world.tokenAccounts.stranger,
    ]);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.postAccounts[0]?.token?.owner).toBe(wallet);
    expect(answer.postAccounts[0]?.token?.amount).toBe(25_000_000n);
    expect(answer.postAccounts[1]).toBeNull();
    expect(answer.postTokenBalances.some((b) => b.owner === wallet)).toBe(true);
    expect(answer.preTokenBalances.some((b) => b.owner === wallet)).toBe(false);
  });

  it('withDelegate sets a delegate on the wallet token account after the transaction', () => {
    const fx = trade(world);
    const sim = withDelegate(
      fx.simulation,
      world.tokenAccounts.wallet,
      world.keys.stranger.address,
      1n,
    );
    expect(sim.after.get(world.tokenAccounts.wallet)?.token?.delegate).toBe(
      world.keys.stranger.address,
    );
    expect(fx.simulation.after.get(world.tokenAccounts.wallet)?.token?.delegate).toBeNull();
    expect(sim.postLamports).toEqual(fx.simulation.postLamports);
  });

  it('merges several fixtures into one state a fakeReader replays', async () => {
    const a = entryFeeQuote(world);
    const b = await claimV0(world);
    const merged = mergeChainStates(a.chain, b.chain);
    expect(merged.simulations.get(a.wire)).toBe(a.simulation);
    expect(merged.simulations.get(b.wire)).toBe(b.simulation);
    expect(merged.blockhashes).toEqual(expect.arrayContaining([a.blockhash, b.blockhash]));
    expect(merged.lookupTables[world.claimLookupTable]).toBeDefined();
    expect(merged.accounts.get(world.escrow)?.programOwner).toBe(PRIZE_ESCROW_PROGRAM);
  });
});

describe('testRails', () => {
  it('signs a payload naming the fixture house keys, which the envelope verifies', async () => {
    const k = world.keys;
    const rails = await testRails(k);
    const opened = openRails(rails.file);
    expect(opened.signers).toEqual([k.railsSigner.address]);
    expect(Buffer.from(opened.payloadBytes).equals(Buffer.from(rails.payloadBytes))).toBe(true);
    expect(RailsPayloadSchema.safeParse(rails.payload).success).toBe(true);
    expect(rails.pinned).toEqual({ payload: rails.payload, signers: [k.railsSigner.address] });
    expect(rails.payload.fee_payers).toEqual([
      k.houseFeePayer.address,
      k.prizeWallet.address,
      k.curator.address,
      k.operator.address,
    ]);
    expect(rails.payload.cosigners).toEqual([
      k.compliance.address,
      k.curator.address,
      k.operator.address,
    ]);
    expect(rails.payload.accounts).toEqual({
      fund: k.fund.address,
      prize_wallet: k.prizeWallet.address,
    });
    // The claims, then the sponsor deposit and withdrawal.
    expect(rails.payload.programs.prize_escrow?.instructions).toEqual([
      { name: 'claim', discriminator: '3ec6d6c1d59f6cd2' },
      { name: 'request_claim', discriminator: '421a37881b8132fe' },
      { name: 'submit_proposal', discriminator: 'e026d234a796dd96' },
      { name: 'close_proposal', discriminator: 'd5b28b1332bf52f5' },
    ]);
    expect(rails.payload.programs.side_market?.instructions.map((i) => i.discriminator)).toEqual([
      'b2901ad8f1bbce82',
      '9a78a6459b6f1bcf',
    ]);
    expect(rails.payload.memo_prefixes).toEqual(['make.fun entry fee ']);
  });

  it('classifies every step-up Change: the username allowed, the pin by payout, the rest held', async () => {
    const k = world.keys;
    const rails = await testRails(k);
    const entry = rails.payload.texts.find((t) => t.id === 'account-change');
    const rule = entry?.fields.Change;
    if (rule === undefined || typeof rule === 'string') throw new Error('no by_prefix Change rule');
    const answer = (change: string) =>
      rule.by_prefix.find((p) => change.startsWith(p.prefix))?.then ?? 'hold';
    const w = k.wallet.address;
    const o = k.other.address;
    const p = k.payout.address;
    const answers = {
      apiKeyCreate: answer(CHANGES.apiKeyCreate()),
      apiKeyCreateUnnamed: answer(CHANGES.apiKeyCreateUnnamed()),
      apiKeyChange: answer(CHANGES.apiKeyChange()),
      apiKeyDelete: answer(CHANGES.apiKeyDelete()),
      walletAdd: answer(CHANGES.walletAdd(o)),
      signInAdd: answer(CHANGES.signInAdd()),
      walletRemove: answer(CHANGES.walletRemove(o, w)),
      signInRemove: answer(CHANGES.signInRemove()),
      contact: answer(CHANGES.contact()),
      username: answer(CHANGES.username()),
      payoutPin: answer(CHANGES.payoutPin(p, w, '2026-12-23T04:15:00.000Z')),
      payoutPinClear: answer(CHANGES.payoutPinClear(p)),
      adminSession: answer(CHANGES.adminSession()),
    } satisfies Record<keyof typeof CHANGES, string>;
    expect(answers).toEqual({
      apiKeyCreate: 'hold',
      apiKeyCreateUnnamed: 'hold',
      apiKeyChange: 'hold',
      apiKeyDelete: 'hold',
      walletAdd: 'hold',
      signInAdd: 'hold',
      walletRemove: 'hold',
      signInRemove: 'hold',
      contact: 'hold',
      username: 'allow',
      payoutPin: 'payout_after_prefix',
      payoutPinClear: 'hold',
      adminSession: 'hold',
    });
    expect(answer('set the phone to "+14155550132"')).toBe('hold');
    expect(answer('clear the email and clear the phone')).toBe('hold');
  });

  it('takes a change before signing: a fee payer dropped', async () => {
    const k = world.keys;
    const rails = await testRails(k, (p) => ({
      ...p,
      version: 2,
      fee_payers: p.fee_payers.filter((f) => f !== k.houseFeePayer.address),
    }));
    const opened = openRails(rails.file);
    expect(opened.payload.version).toBe(2);
    expect(opened.payload.fee_payers).not.toContain(k.houseFeePayer.address);
  });
});

describe("the claimant's own lookup table", () => {
  const ALT = 'AddressLookupTab1e1111111111111111111111111';
  const tagOf = (ix: StatedInstruction) =>
    new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint32(0, true);

  it("is the lookup table Make.fun's CLI makes: one legacy transaction, create then extend by ten addresses", async () => {
    const fx = await claimLookupTable(world);
    const wallet = world.keys.wallet.address;
    expect(fx.version).toBe('legacy');
    expect(fx.feePayer).toBe(wallet);
    expect(fx.signers).toEqual([wallet]);
    expect(fx.instructions.map((ix) => [ix.programAddress, tagOf(ix)])).toEqual([
      [ALT, 0],
      [ALT, 2],
    ]);
    const [create, extend] = fx.instructions as [StatedInstruction, StatedInstruction];
    expect(create.data).toHaveLength(13);
    expect(create.accounts.map((a) => a.address)).toEqual([
      fx.table,
      wallet,
      wallet,
      SYSTEM_PROGRAM_ADDRESS,
    ]);
    expect(extend.data).toHaveLength(12 + 32 * 10);
    expect(extend.data.subarray(12)).toEqual(
      Uint8Array.from(fx.addresses.flatMap((a) => [...getAddressEncoder().encode(a)])),
    );
    expect(fx.addresses).toContain(world.escrow);
    expect(fx.addresses).toContain(world.receipt);
    // The wallet pays the fee and the table's rent at its full size (mainnet's 2 560 320).
    expect(fx.rent).toBe(lookupTableRentAt(10));
    expect(lookupTableRentAt(10)).toBe(2_560_320n);
    expect(walletDelta(fx.simulation, wallet).lamports).toBe(-baseFee(fx) - fx.rent);
  });

  it('takes the table down: a deactivate costs the fee, a close returns its rent to the wallet', async () => {
    const wallet = world.keys.wallet.address;
    const off = await claimLookupTableTeardown(world, 'deactivate');
    expect(off.instructions.map(tagOf)).toEqual([3]);
    expect(off.chain.lookupTables[off.table]).toEqual(off.addresses);
    expect(walletDelta(off.simulation, wallet).lamports).toBe(-baseFee(off));
    const closed = await claimLookupTableTeardown(world, 'close');
    expect(closed.instructions.map(tagOf)).toEqual([4]);
    expect(walletDelta(closed.simulation, wallet).lamports).toBe(
      lookupTableRentAt(10) - baseFee(closed),
    );
  });
});
