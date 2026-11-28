// The Solana house: a Make.fun-shaped stand-in on the local validator, built from agentpay's
// Make.fun fixtures (`@agentpay/solana/fixtures-makefun`: the keys, the world's escrow, the
// entry-fee split and memo, the signed test rails), never from Make.fun. Its fee payer is the run's
// HOUSE key, read from a solana-keygen file. At boot it opens, at its own cost, the token accounts
// every entry fee pays into (the escrow's vault, the fund's and the creator's, for each mint it
// takes): a house-paid quote is answered only when every destination exists (Make.fun's rule).
//
// What it serves, on 127.0.0.1:
// - `GET /.well-known/agentpay-rails.json`: Make.fun's rails as the fixtures' `testRails` signs
//   them, under this site's own id (`127.0.0.1`) and origin, for the validator's cluster, its
//   mints, its HOUSE fee payer, and its escrow listed among its accounts (the escrow program is
//   not on the validator, so its vault is pinned by the escrow's address). A wallet's owner lists
//   this site as standing in for make.fun, which only a loopback site may do.
// - `POST /entry-fee/quote` `{wallet, slug?, amount?, fund?, creator?, mint?}`: the house-paid
//   entry fee: a legacy message, HOUSE the fee payer and first signer, the wallet second, a
//   memo `make.fun entry fee <slug>` on SPL Memo v3, then `TransferChecked` of the pot to the vault
//   (the quote's reference read-only on it), of the fund's and the creator's shares; unsigned.
// - `POST /entry-fee/submit` `{wire}`: takes the wallet-signed wire, checks it (the message bytes
//   are ones it issued, byte for byte; the wallet's signature verifies; its own slot is empty),
//   co-signs as fee payer, lands it and answers the signature once it is confirmed.
// - `GET /x402/entry-fee/<slug>`: the entry fee's x402 door. Unpaid, a 402 whose one `exact` accept
//   asks the whole fee to the escrow with the fund's and the creator's `splits`, HOUSE as
//   `feePayer`, the memo, a recent blockhash and `transactionVersions: [0]`. Paid, the wallet's
//   transaction is checked by the door's static rules (`checkDoorPayment`), co-signed, landed, and
//   answered 200 with a PAYMENT-RESPONSE.
// - `GET /x402/refuse/<slug>`: the same door with no splits, whose paid request is checked and then
//   refused with a 402 and never landed: a payee that refuses a payment after the wallet signed it.
// - `GET /house/log`: what it issued, landed and refused.
//
// The same file is the child (`node --import <net tripwire> solana-house.ts`) and the launcher the
// surface imports (`startSolanaHouse`).
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { EntryFeeQuote, MakefunKeys, MakefunWorld } from '@agentpay/solana/fixtures-makefun';
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Rpc,
  type Signature,
  type SignatureBytes,
  type SolanaRpcApi,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Transaction,
  verifySignature,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import { getAddMemoInstruction, LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { poll } from '../lib/poll.ts';
import { launchSolanaActor, type SolanaActor } from './solana-payee.ts';

/** Rails id of a loopback site: its hostname. */
export const HOUSE_RAILS_ID = '127.0.0.1';
export const RAILS_PATH = '/.well-known/agentpay-rails.json';
export const QUOTE_PATH = '/entry-fee/quote';
export const SUBMIT_PATH = '/entry-fee/submit';
export const DOOR_PATH = '/x402/entry-fee';
export const REFUSE_PATH = '/x402/refuse';
export const LOG_PATH = '/house/log';
export const SETUP_PATH = '/house/setup';
/** Make.fun's entry-fee memo prefix (the fixtures' `ENTRY_FEE_MEMO_PREFIX`). */
export const ENTRY_FEE_PREFIX = 'make.fun entry fee ';
/** The memo program every memo here is on: SPL Memo v3, in Agave 3.1.10's genesis. */
export const HOUSE_MEMO_PROGRAM: Address = LEGACY_MEMO_PROGRAM_ADDRESS_V3;
/** The house's caps on a door payment's compute budget: it pays for it. */
export const DOOR_MAX_COMPUTE_UNITS = 200_000;
export const DOOR_MAX_PRICE_MICROLAMPORTS = 50_000n;
/** The error the refusing door answers its paid request with: not a refusal of the bytes. */
export const REFUSED_ERROR = 'entry_closed';

const HOUSE_APP = fileURLToPath(import.meta.url);
const ENV = {
  keyFile: 'AGENTPAY_HOUSE_KEY_FILE',
  rpcUrl: 'AGENTPAY_HOUSE_RPC_URL',
  chain: 'AGENTPAY_HOUSE_CHAIN',
  mints: 'AGENTPAY_HOUSE_MINTS',
} as const;
const TAG = '[solana-house]';
const DECIMALS = 6;
const TRANSFER_CHECKED = 12;
const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;

// ———————————————————————————————————————————————————————————————————————————————————————
// What the house builds and checks (pure, unit-tested in solana-actors.test.ts)

/** The accounts of one mint an entry fee pays into. */
export interface HouseAccounts {
  mint: Address;
  /** The escrow's associated token account: the pot's leg. */
  vault: Address;
  /** The fund wallet's associated token account. */
  fund: Address;
  /** The creator's associated token account. */
  creator: Address;
}

/** The associated token account of `owner` for `mint` (an off-curve owner, as an escrow, too). */
export async function ata(owner: Address, mint: Address): Promise<Address> {
  const [found] = await findAssociatedTokenPda({
    owner,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return found;
}

/**
 * The fixtures' world for one mint and one wallet: the vault and token accounts derived for
 * `mint`, the wallet the payer and HOUSE the house fee payer, so `entryFeePlan` prices a quote for
 * them with Make.fun's split rule.
 */
export async function worldFor(
  world: MakefunWorld,
  mint: Address,
  wallet: Address,
): Promise<MakefunWorld> {
  const keys = world.keys;
  return {
    ...world,
    keys: { ...keys, wallet: createNoopSigner(wallet) as unknown as KeyPairSigner },
    mint,
    decimals: DECIMALS,
    vault: await ata(world.escrow, mint),
    tokenAccounts: {
      wallet: await ata(wallet, mint),
      other: await ata(keys.other.address, mint),
      payout: await ata(keys.payout.address, mint),
      stranger: await ata(keys.stranger.address, mint),
      prizeWallet: await ata(keys.prizeWallet.address, mint),
      fund: await ata(keys.fund.address, mint),
      creator: await ata(keys.creator.address, mint),
    },
  };
}

export interface EntryFeeWireInput {
  quote: EntryFeeQuote;
  feePayer: Address;
  blockhash: string;
  lastValidBlockHeight: bigint;
}

/**
 * The house-paid entry fee's instructions, as Make.fun's server builds them with the house
 * paying: the memo, the pot's leg to the vault carrying the reference read-only, the fund's leg,
 * the creator's leg to an account that already exists (no create on a house-paid quote).
 */
export function entryFeeInstructions(q: EntryFeeQuote): Instruction[] {
  const wallet = createNoopSigner(q.payer);
  const transfer = (destination: Address, amount: bigint): Instruction =>
    getTransferCheckedInstruction({
      source: q.payerTokenAccount,
      mint: q.mint,
      destination,
      authority: wallet,
      amount,
      decimals: q.decimals,
    });
  const legs: Instruction[] = [];
  if (q.pot > 0n) {
    const pot = transfer(q.vault, q.pot);
    legs.push({
      ...pot,
      accounts: [...(pot.accounts ?? []), { address: q.reference, role: AccountRole.READONLY }],
    });
  }
  if (q.fund > 0n && q.fundAccount !== null) legs.push(transfer(q.fundAccount, q.fund));
  if (q.creator > 0n && q.creatorAccount !== null) legs.push(transfer(q.creatorAccount, q.creator));
  return [getAddMemoInstruction({ memo: q.memo }, { programAddress: HOUSE_MEMO_PROGRAM }), ...legs];
}

/** The unsigned house-paid entry fee: a legacy message, the house's and the wallet's slots empty. */
export function entryFeeTransaction(input: EntryFeeWireInput): Transaction {
  const message = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: input.blockhash as Blockhash,
          lastValidBlockHeight: input.lastValidBlockHeight,
        },
        m,
      ),
    (m) => appendTransactionMessageInstructions(entryFeeInstructions(input.quote), m),
  );
  return compileTransaction(message);
}

/** A split of the door's x402 `exact` accept: its payee and amount. */
export interface DoorSplit {
  payTo: string;
  amount: string;
}

/** The door's accept for an entry fee: the remainder to the escrow, the splits beside it. */
export interface DoorRequirement {
  scheme: 'exact';
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    feePayer: string;
    memo: string;
    recentBlockhash: string;
    lastValidBlockHeight: number;
    transactionVersions: [0];
    splits?: DoorSplit[];
  };
}

export interface DoorRequirementInput {
  network: string;
  mint: Address;
  quote: EntryFeeQuote;
  escrow: Address;
  feePayer: Address;
  fundWallet: Address;
  creatorWallet: Address;
  blockhash: string;
  lastValidBlockHeight: bigint;
  /** False for the refusing door: the whole fee to the escrow. */
  splits: boolean;
}

export function doorRequirement(input: DoorRequirementInput): DoorRequirement {
  const { quote } = input;
  const splits: DoorSplit[] = [];
  if (input.splits && quote.fund > 0n) {
    splits.push({ payTo: input.fundWallet, amount: quote.fund.toString() });
  }
  if (input.splits && quote.creator > 0n) {
    splits.push({ payTo: input.creatorWallet, amount: quote.creator.toString() });
  }
  return {
    scheme: 'exact',
    network: input.network,
    asset: input.mint,
    amount: quote.amount.toString(),
    payTo: input.escrow,
    maxTimeoutSeconds: 60,
    extra: {
      feePayer: input.feePayer,
      memo: quote.memo,
      recentBlockhash: input.blockhash,
      lastValidBlockHeight: Number(input.lastValidBlockHeight),
      transactionVersions: [0],
      ...(splits.length === 0 ? {} : { splits }),
    },
  };
}

/** One leg a door payment must carry: to `payTo`'s token account, exactly `amount`. */
export interface DoorLeg {
  payTo: Address;
  destination: Address;
  amount: bigint;
}

/** The legs in 7.4's order: the remainder to `payTo`, then each split. */
export async function doorLegs(requirement: DoorRequirement): Promise<DoorLeg[]> {
  const mint = requirement.asset as Address;
  const splits = requirement.extra.splits ?? [];
  const total = BigInt(requirement.amount);
  const remainder = splits.reduce((left, s) => left - BigInt(s.amount), total);
  const legs = [
    { payTo: requirement.payTo as Address, amount: remainder },
    ...splits.map((s) => ({ payTo: s.payTo as Address, amount: BigInt(s.amount) })),
  ];
  return Promise.all(
    legs.map(async (leg) => ({ ...leg, destination: await ata(leg.payTo, mint) })),
  );
}

export type DoorVerdict =
  | { ok: true; client: Address; transaction: Transaction; legs: DoorLeg[] }
  | { ok: false; error: string; detail: string };

/** A compiled instruction read back: its program, its accounts and its data. */
interface ReadInstruction {
  program: Address;
  accounts: Address[];
  data: Uint8Array;
}

function u64(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(at, true);
}

function u32(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(at, true);
}

/** True when `bytes` is absent or all zeros: a signature slot nobody filled. */
function emptySlot(bytes: SignatureBytes | null | undefined): boolean {
  return bytes === null || bytes === undefined || bytes.every((b) => b === 0);
}

/**
 * The static check of a door payment, as Make.fun's verifier makes it: a version-0 message with
 * no lookup table; `extra.feePayer` its fee payer and first signer, named in no instruction; the
 * signers the client and the house alone; the challenge's blockhash; a compute unit limit then a
 * price, inside the house's caps (both, always: the x402 SVM spec requires both on a version-0
 * payment); one `TransferChecked` per leg, in order, from the client's own token account with the
 * client as authority, to the token account of that leg's `payTo`, for exactly the leg's amount,
 * of the challenge's mint at 6 decimals; one memo equal to `extra.memo`; nothing else. The
 * client's signature verifies over the message bytes and the house's slot is empty.
 */
export async function checkDoorPayment(
  wire: string,
  requirement: DoorRequirement,
): Promise<DoorVerdict> {
  const fail = (error: string, detail: string): DoorVerdict => ({ ok: false, error, detail });
  let transaction: Transaction;
  try {
    transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire)) as Transaction;
  } catch {
    return fail('invalid_exact_svm_payload_transaction_could_not_be_decoded', 'not a transaction');
  }
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (message.version !== 0) {
    return fail('invalid_exact_svm_payload_transaction', `a ${message.version} message, not v0`);
  }
  if ((message.addressTableLookups ?? []).length > 0) {
    return fail('invalid_exact_svm_payload_transaction', 'it loads a lookup table');
  }
  const keys = message.staticAccounts;
  const feePayer = requirement.extra.feePayer as Address;
  if (keys[0] !== feePayer) {
    return fail('invalid_exact_svm_payload_missing_fee_payer', `its fee payer is ${keys[0]}`);
  }
  if (message.header.numSignerAccounts !== 2) {
    return fail(
      'invalid_exact_svm_payload_excessive_signers',
      `${message.header.numSignerAccounts} signers, not the client and the house`,
    );
  }
  const client = keys[1] as Address;
  if (message.lifetimeToken !== requirement.extra.recentBlockhash) {
    return fail('invalid_exact_svm_payload_transaction', 'not the challenge blockhash');
  }
  const read: ReadInstruction[] = message.instructions.map((ix) => ({
    program: keys[ix.programAddressIndex] as Address,
    accounts: (ix.accountIndices ?? []).map((i) => keys[i] as Address),
    data: Uint8Array.from(ix.data ?? []),
  }));
  if (read.some((ix) => ix.accounts.includes(feePayer))) {
    return fail(
      'invalid_exact_svm_payload_transaction_fee_payer_transferring_funds',
      'the fee payer is named in an instruction',
    );
  }
  const legs = await doorLegs(requirement);
  if (read.length !== 3 + legs.length) {
    return fail(
      'invalid_exact_svm_payload_transaction_instructions_length',
      `${read.length} instructions, not 2 compute budget, ${legs.length} legs and a memo`,
    );
  }
  const [limit, price] = read;
  if (
    limit?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS ||
    limit.data[0] !== SET_COMPUTE_UNIT_LIMIT ||
    limit.data.length !== 5
  ) {
    return fail(
      'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction',
      'the first instruction is not a compute unit limit',
    );
  }
  if (u32(limit.data, 1) > DOOR_MAX_COMPUTE_UNITS) {
    return fail(
      'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high',
      `a limit of ${u32(limit.data, 1)} units`,
    );
  }
  if (
    price?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS ||
    price.data[0] !== SET_COMPUTE_UNIT_PRICE ||
    price.data.length !== 9
  ) {
    return fail(
      'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction',
      'the second instruction is not a compute unit price',
    );
  }
  if (u64(price.data, 1) > DOOR_MAX_PRICE_MICROLAMPORTS) {
    return fail(
      'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high',
      `a price of ${u64(price.data, 1)} micro-lamports a unit`,
    );
  }
  const mint = requirement.asset as Address;
  const source = await ata(client, mint);
  for (const [i, leg] of legs.entries()) {
    const ix = read[2 + i] as ReadInstruction;
    const [from, ixMint, to, authority] = ix.accounts;
    const transfer =
      ix.program === TOKEN_PROGRAM_ADDRESS &&
      ix.data[0] === TRANSFER_CHECKED &&
      ix.data.length === 10 &&
      ix.accounts.length === 4;
    if (!transfer) {
      return fail('invalid_exact_svm_payload_no_transfer_instruction', `instruction ${2 + i}`);
    }
    if (from !== source || authority !== client) {
      return fail(
        'invalid_exact_svm_payload_transaction',
        `leg ${i} is not from the client's own token account with the client as authority`,
      );
    }
    if (ixMint !== mint || ix.data[9] !== DECIMALS) {
      return fail('invalid_exact_svm_payload_mint_mismatch', `leg ${i} moves another mint`);
    }
    if (to !== leg.destination) {
      return fail('invalid_exact_svm_payload_recipient_mismatch', `leg ${i} pays ${to}`);
    }
    if (u64(ix.data, 1) !== leg.amount) {
      return fail(
        'invalid_exact_svm_payload_amount_mismatch',
        `leg ${i} moves ${u64(ix.data, 1)}, not ${leg.amount}`,
      );
    }
  }
  const memo = read[read.length - 1] as ReadInstruction;
  if (
    memo.program !== HOUSE_MEMO_PROGRAM ||
    new TextDecoder().decode(memo.data) !== requirement.extra.memo
  ) {
    return fail('invalid_exact_svm_payload_memo_mismatch', 'the memo is not extra.memo');
  }
  const signatures = transaction.signatures;
  if (!emptySlot(signatures[feePayer])) {
    return fail('invalid_exact_svm_payload_transaction', "the house's slot is already filled");
  }
  const signature = signatures[client];
  if (
    emptySlot(signature) ||
    !(await verifySignature(
      await getPublicKeyFromAddress(client),
      signature as SignatureBytes,
      transaction.messageBytes,
    ))
  ) {
    return fail('invalid_exact_svm_payload_signature_invalid', "the client's signature");
  }
  return { ok: true, client, transaction, legs };
}

export type IssuedVerdict =
  | { ok: true; wallet: Address; transaction: Transaction }
  | { ok: false; error: string; detail: string };

/**
 * A house-paid entry fee as it comes back: the exact message bytes the house issued, its own slot
 * (the first) empty, the wallet's (the second) filled with a signature that verifies.
 */
export async function checkIssuedWire(
  wire: string,
  issued: Uint8Array,
  feePayer: Address,
): Promise<IssuedVerdict> {
  const fail = (error: string, detail: string): IssuedVerdict => ({ ok: false, error, detail });
  let transaction: Transaction;
  try {
    transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire)) as Transaction;
  } catch {
    return fail('not_a_transaction', 'the wire does not decode');
  }
  const bytes = Uint8Array.from(transaction.messageBytes);
  if (bytes.length !== issued.length || bytes.some((b, i) => b !== issued[i])) {
    return fail('not_issued', 'these message bytes are not the quote the house issued');
  }
  const slots = Object.keys(transaction.signatures) as Address[];
  if (slots.length !== 2 || slots[0] !== feePayer) {
    return fail('signers', 'the house is not the first of two signers');
  }
  const wallet = slots[1] as Address;
  if (!emptySlot(transaction.signatures[feePayer])) {
    return fail('signers', "the house's slot is already filled");
  }
  const signature = transaction.signatures[wallet];
  if (
    emptySlot(signature) ||
    !(await verifySignature(
      await getPublicKeyFromAddress(wallet),
      signature as SignatureBytes,
      transaction.messageBytes,
    ))
  ) {
    return fail('signature', "the wallet's signature does not verify");
  }
  return { ok: true, wallet, transaction };
}

/** `transaction` with `address`'s slot filled, every other slot and the slot order as they came. */
export function fillSlot(
  transaction: Transaction,
  address: Address,
  signature: SignatureBytes,
): Transaction {
  return Object.freeze({
    messageBytes: transaction.messageBytes,
    signatures: Object.freeze({ ...transaction.signatures, [address]: signature }),
  }) as Transaction;
}

/** SHA-256 of the message bytes, lowercase hex: the wallet's spend id after `sol_`. */
export function messageSha256(transaction: Transaction): string {
  return createHash('sha256').update(Uint8Array.from(transaction.messageBytes)).digest('hex');
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The launcher

/** What `GET /house/setup` answers: the accounts and keys a wallet's owner pins. */
export interface HouseSetup {
  origin: string;
  railsId: string;
  chain: string;
  house: Address;
  escrow: Address;
  fundWallet: Address;
  creatorWallet: Address;
  railsSigner: Address;
  accounts: HouseAccounts[];
  /** The boot transaction that opened them, at the house's cost. */
  setupSignature: string;
}

/** One thing the house did, as `GET /house/log` lists it. */
export interface HouseEvent {
  at: string;
  kind: 'issued' | 'landed' | 'refused' | 'rejected';
  route: string;
  mint?: string;
  wallet?: string;
  amount?: string;
  signature?: string;
  messageSha256?: string;
  blockhash?: string;
  error?: string;
  detail?: string;
}

export interface SolanaHouseOptions {
  rpcUrl: string;
  /** CAIP-2 id of the validator: devnet's. */
  chain: string;
  /** HOUSE's solana-keygen file. */
  keyFile: string;
  house: Address;
  /** Every mint an entry fee may be paid in; its accounts are opened at boot. */
  mints: readonly Address[];
}

export interface SolanaHouse extends SolanaActor {
  setup: HouseSetup;
  log(): Promise<HouseEvent[]>;
}

/** The house on the validator, hidden under the net tripwire. Needs `pnpm -r build`. */
export async function startSolanaHouse(
  run: string,
  opts: SolanaHouseOptions,
): Promise<SolanaHouse> {
  const actor = await launchSolanaActor<HouseSetup>({
    name: 'solana-house',
    run,
    script: HOUSE_APP,
    env: {
      [ENV.keyFile]: opts.keyFile,
      [ENV.rpcUrl]: opts.rpcUrl,
      [ENV.chain]: opts.chain,
      [ENV.mints]: opts.mints.join(','),
    },
    readyPath: SETUP_PATH,
    ready: (body) => {
      const setup = body as HouseSetup;
      if (setup.house !== opts.house) return `house ${setup.house}, not ${opts.house}`;
      if (setup.accounts.length !== opts.mints.length) return 'not every mint is open';
      return setup;
    },
    origin: (setup) => ({ house: setup.house, escrow: setup.escrow, chain: setup.chain }),
    // the boot transaction is often the validator's first: 4 to 6 s to confirm
    timeoutMs: 120_000,
  });
  return {
    ...actor,
    setup: actor.doc,
    log: async () => {
      const res = await fetch(`${actor.url}${LOG_PATH}`);
      return ((await res.json()) as { events: HouseEvent[] }).events;
    },
  };
}

// ———————————————————————————————————————————————————————————————————————————————————————
// The child

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** `transaction` sent and polled to `confirmed`; throws with the chain's error. */
async function land(rpc: Rpc<SolanaRpcApi>, transaction: Transaction): Promise<Signature> {
  const signature = getSignatureFromTransaction(transaction);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: 'base64',
      preflightCommitment: 'confirmed',
    })
    .send();
  const status = await poll(
    async () => (await rpc.getSignatureStatuses([signature]).send()).value[0] ?? null,
    (s) =>
      s !== null &&
      (s.err !== null ||
        s.confirmationStatus === 'confirmed' ||
        s.confirmationStatus === 'finalized'),
    { what: `${signature} to reach confirmed`, timeoutMs: 60_000, intervalMs: 100 },
  );
  if (status?.err !== null && status?.err !== undefined) {
    throw new Error(`${signature} failed on chain: ${JSON.stringify(status.err)}`);
  }
  return signature;
}

function json(res: ServerResponse, status: number, body: unknown, headers = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

/** JSON with every object's keys sorted: an accept as the house compares it. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function amountOf(value: unknown, fallback?: bigint): bigint | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return fallback;
}

async function main(): Promise<void> {
  const fixtures = await import('@agentpay/solana/fixtures-makefun');
  const port = Number(required('PORT'));
  const origin = `http://127.0.0.1:${port}`;
  const chain = required(ENV.chain);
  const rpc = createSolanaRpc(required(ENV.rpcUrl));
  const mints = required(ENV.mints).split(',') as Address[];
  const raw = JSON.parse(readFileSync(required(ENV.keyFile), 'utf8')) as number[];
  const bytes = Uint8Array.from(raw);
  raw.fill(0);
  const house = await createKeyPairSignerFromBytes(bytes);
  bytes.fill(0);

  const base = await fixtures.makefunKeys();
  const keys: MakefunKeys = { ...base, houseFeePayer: house };
  const world = await fixtures.makefunWorld(keys);
  const accounts: HouseAccounts[] = [];
  for (const mint of mints) {
    accounts.push({
      mint,
      vault: await ata(world.escrow, mint),
      fund: await ata(keys.fund.address, mint),
      creator: await ata(keys.creator.address, mint),
    });
  }

  // Every destination an entry fee pays into, opened at the house's own cost.
  const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const opens = accounts.flatMap((a) =>
    [
      [a.vault, world.escrow],
      [a.fund, keys.fund.address],
      [a.creator, keys.creator.address],
    ].map(([account, owner]) =>
      getCreateAssociatedTokenIdempotentInstruction({
        payer: house,
        ata: account as Address,
        owner: owner as Address,
        mint: a.mint,
      }),
    ),
  );
  const setupTx = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(house, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      (m) => appendTransactionMessageInstructions(opens, m),
    ),
  );
  const setupSignature = await land(rpc, setupTx);

  const rails = await fixtures.testRails(keys, (p) => ({
    ...p,
    id: HOUSE_RAILS_ID,
    origins: [origin],
    cluster: chain,
    mints: [...mints],
    accounts: { ...p.accounts, escrow: world.escrow },
  }));
  const setup: HouseSetup = {
    origin,
    railsId: HOUSE_RAILS_ID,
    chain,
    house: house.address,
    escrow: world.escrow,
    fundWallet: keys.fund.address,
    creatorWallet: keys.creator.address,
    railsSigner: keys.railsSigner.address,
    accounts,
    setupSignature,
  };

  const events: HouseEvent[] = [];
  const note = (event: Omit<HouseEvent, 'at'>): void => {
    events.push({ at: new Date().toISOString(), ...event });
    console.log(`${TAG} ${event.kind} ${event.route}${event.error ? ` ${event.error}` : ''}`);
  };
  /** Message bytes (base64) the house issued, and what became of each. */
  const issued = new Map<string, { quote: EntryFeeQuote; landed: string | null }>();
  /** The door accepts it issued, by blockhash and memo: a payment is checked against the house's own. */
  const doors = new Map<string, DoorRequirement>();
  const doorKey = (r: Pick<DoorRequirement, 'extra'>): string =>
    `${r.extra?.recentBlockhash}|${r.extra?.memo}`;

  const quoteFor = async (
    wallet: Address,
    params: Record<string, unknown>,
  ): Promise<EntryFeeQuote> => {
    const mint = (typeof params.mint === 'string' ? params.mint : mints[0]) as Address;
    if (!mints.includes(mint)) throw new Error('the house takes no fee in that mint');
    const fee = amountOf(params.amount);
    const fund = amountOf(params.fund);
    const creator = amountOf(params.creator);
    return fixtures.entryFeePlan(await worldFor(world, mint, wallet), {
      ...(typeof params.slug === 'string' ? { slug: params.slug } : {}),
      ...(fee === undefined ? {} : { amount: fee }),
      ...(fund === undefined ? {} : { fund }),
      ...(creator === undefined ? {} : { creator }),
    });
  };

  const sign = async (transaction: Transaction): Promise<Transaction> =>
    fillSlot(
      transaction,
      house.address,
      await signBytes(house.keyPair.privateKey, transaction.messageBytes),
    );

  const door = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    refuse: boolean,
  ): Promise<void> => {
    const route = refuse ? REFUSE_PATH : DOOR_PATH;
    const slug = decodeURIComponent(url.pathname.slice(route.length + 1)) || 'paid-bounty';
    const header = req.headers['payment-signature'];
    const resource = { url: `${origin}${url.pathname}`, description: `entry fee ${slug}` };
    if (typeof header !== 'string') {
      const quote = await quoteFor(getAddressDecoder().decode(new Uint8Array(32)), {
        ...Object.fromEntries(url.searchParams),
        slug,
      });
      const { value: life } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
      const requirement = doorRequirement({
        network: chain,
        mint: quote.mint,
        quote,
        escrow: world.escrow,
        feePayer: house.address,
        fundWallet: keys.fund.address,
        creatorWallet: keys.creator.address,
        blockhash: life.blockhash,
        lastValidBlockHeight: life.lastValidBlockHeight,
        splits: !refuse,
      });
      doors.set(doorKey(requirement), requirement);
      const required402 = { x402Version: 2, resource, accepts: [requirement] };
      json(res, 402, required402, { 'payment-required': b64(required402) });
      return;
    }
    let paid: { accepted?: DoorRequirement; payload?: { transaction?: unknown } };
    try {
      paid = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    } catch {
      json(res, 400, { error: 'invalid_payment_signature' });
      return;
    }
    const accepted = paid.accepted;
    const requirement = accepted?.extra === undefined ? undefined : doors.get(doorKey(accepted));
    const wire = paid.payload?.transaction;
    const refuse402 = (error: string, detail: string): void => {
      note({ kind: refuse ? 'refused' : 'rejected', route, error, detail });
      const body = {
        x402Version: 2,
        error,
        resource,
        accepts: requirement === undefined ? [] : [requirement],
      };
      json(res, 402, body, { 'payment-required': b64(body) });
    };
    const same =
      requirement !== undefined &&
      accepted !== undefined &&
      (['scheme', 'network', 'asset', 'amount', 'payTo'] as const).every(
        (k) => accepted[k] === requirement[k],
      ) &&
      canonical(accepted.extra.splits ?? []) === canonical(requirement.extra.splits ?? []) &&
      accepted.extra.feePayer === requirement.extra.feePayer;
    if (requirement === undefined || !same) {
      refuse402('invalid_exact_svm_payload_transaction', 'not an accept this house issued');
      return;
    }
    if (typeof wire !== 'string') {
      refuse402('invalid_exact_svm_payload_transaction', 'no transaction');
      return;
    }
    const verdict = await checkDoorPayment(wire, requirement);
    if (!verdict.ok) {
      refuse402(verdict.error, verdict.detail);
      return;
    }
    if (refuse) {
      // Checked and signed by the wallet, and never landed: the house turns it away.
      events.push({
        at: new Date().toISOString(),
        kind: 'refused',
        route,
        mint: requirement.asset,
        wallet: verdict.client,
        amount: requirement.amount,
        messageSha256: messageSha256(verdict.transaction),
        blockhash: requirement.extra.recentBlockhash,
        error: REFUSED_ERROR,
      });
      doors.delete(doorKey(requirement));
      const body = { x402Version: 2, error: REFUSED_ERROR, resource, accepts: [requirement] };
      json(res, 402, body, { 'payment-required': b64(body) });
      return;
    }
    let signature: string;
    try {
      signature = await land(rpc, await sign(verdict.transaction));
    } catch (error) {
      refuse402('settle_failed', error instanceof Error ? error.message : String(error));
      return;
    }
    doors.delete(doorKey(requirement));
    note({
      kind: 'landed',
      route,
      mint: requirement.asset,
      wallet: verdict.client,
      amount: requirement.amount,
      signature,
      messageSha256: messageSha256(verdict.transaction),
      blockhash: requirement.extra.recentBlockhash,
    });
    const settled = {
      success: true,
      transaction: signature,
      network: chain,
      payer: verdict.client,
    };
    json(res, 200, { entered: slug, signature }, { 'payment-response': b64(settled) });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    if (req.method === 'GET' && path === RAILS_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(rails.file);
      return;
    }
    if (req.method === 'GET' && path === SETUP_PATH) return json(res, 200, setup);
    if (req.method === 'GET' && path === LOG_PATH) return json(res, 200, { events });
    if (req.method === 'POST' && path === QUOTE_PATH) {
      const body = await bodyOf(req);
      if (typeof body.wallet !== 'string') return json(res, 400, { error: 'wallet' });
      const quote = await quoteFor(body.wallet as Address, body);
      const { value: life } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
      const transaction = entryFeeTransaction({
        quote,
        feePayer: house.address,
        blockhash: life.blockhash,
        lastValidBlockHeight: life.lastValidBlockHeight,
      });
      const key = Buffer.from(transaction.messageBytes).toString('base64');
      issued.set(key, { quote, landed: null });
      note({
        kind: 'issued',
        route: QUOTE_PATH,
        mint: quote.mint,
        wallet: quote.payer,
        amount: quote.amount.toString(),
        messageSha256: messageSha256(transaction),
        blockhash: life.blockhash,
      });
      return json(res, 200, {
        wire: getBase64EncodedWireTransaction(transaction),
        message_sha256: messageSha256(transaction),
        blockhash: life.blockhash,
        lastValidBlockHeight: life.lastValidBlockHeight.toString(),
        quote,
      });
    }
    if (req.method === 'POST' && path === SUBMIT_PATH) {
      const body = await bodyOf(req);
      if (typeof body.wire !== 'string') return json(res, 400, { error: 'wire' });
      let messageKey: string;
      try {
        const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(body.wire));
        messageKey = Buffer.from(decoded.messageBytes).toString('base64');
      } catch {
        return json(res, 400, { error: 'not_a_transaction' });
      }
      const entry = issued.get(messageKey);
      if (entry === undefined) {
        note({ kind: 'rejected', route: SUBMIT_PATH, error: 'not_issued' });
        return json(res, 409, { error: 'not_issued' });
      }
      if (entry.landed !== null) {
        note({ kind: 'rejected', route: SUBMIT_PATH, error: 'already_landed' });
        return json(res, 409, { error: 'already_landed', signature: entry.landed });
      }
      const verdict = await checkIssuedWire(
        body.wire,
        new Uint8Array(Buffer.from(messageKey, 'base64')),
        house.address,
      );
      if (!verdict.ok) {
        note({ kind: 'rejected', route: SUBMIT_PATH, error: verdict.error });
        return json(res, 422, { error: verdict.error, detail: verdict.detail });
      }
      const signed = await sign(verdict.transaction);
      let signature: string;
      try {
        signature = await land(rpc, signed);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        note({ kind: 'rejected', route: SUBMIT_PATH, error: 'land_failed', detail });
        return json(res, 502, { error: 'land_failed', detail });
      }
      entry.landed = signature;
      note({
        kind: 'landed',
        route: SUBMIT_PATH,
        mint: entry.quote.mint,
        wallet: verdict.wallet,
        amount: entry.quote.amount.toString(),
        signature,
        messageSha256: messageSha256(verdict.transaction),
      });
      // The landed wire, both slots filled: what a replay of it would send.
      return json(res, 200, { signature, wire: getBase64EncodedWireTransaction(signed) });
    }
    if (req.method === 'GET' && path.startsWith(`${DOOR_PATH}/`)) return door(req, res, url, false);
    if (req.method === 'GET' && path.startsWith(`${REFUSE_PATH}/`))
      return door(req, res, url, true);
    json(res, 404, { error: 'not_found' });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`${TAG} ${req.method} ${req.url}:`, error);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
      else res.end();
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log(`${TAG} listening on ${origin}: house ${house.address}, escrow ${world.escrow}`);
  const stop = (signal: NodeJS.Signals): void => {
    console.log(`${TAG} ${signal}: closing`);
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(HOUSE_APP);
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((error: unknown) => {
    console.error(`${TAG} refusing to boot: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
