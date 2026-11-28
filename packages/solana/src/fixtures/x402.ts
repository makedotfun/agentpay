import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  type Instruction,
  type Nonce,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLifetimeUsingDurableNonce,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type V1TransactionConfig,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from '@solana-program/token';
import type { QuoteContext, X402ExactRequirement, X402OriginPin } from '../gate/types.ts';
import { type FixtureKeys, freshBlockhash, tokenAccountOf } from './keys.ts';

/**
 * Wires compiled by kit 8.5.0 from a fixture's keys. kit decides the account order (its collator
 * over the base58 strings, never byte order) and so the signature slot order: a builder states
 * its signers as a set with the fee payer first, and only slot 0 is fixed.
 */

/** A message version kit compiles: legacy, 0, or 1 (SIMD-0385, version byte 129). */
export type FixtureVersion = 'legacy' | 0 | 1;

/** What `compileWire` compiles. */
export interface WireSpec {
  version: FixtureVersion;
  feePayer: Address;
  instructions: readonly Instruction[];
  /** Fresh when absent. Ignored when `nonce` is set. */
  blockhash?: Blockhash;
  lastValidBlockHeight?: bigint;
  /** A durable nonce lifetime: kit puts `AdvanceNonceAccount` first. */
  nonce?: { account: Address; authority: Address; value: string };
  /** Version 0 only: load every non-signer account these tables hold from them. */
  lookupTables?: Readonly<Record<Address, readonly Address[]>>;
  /** Version 1 only: the message config. */
  v1Config?: V1TransactionConfig;
}

/** A compiled wire: unsigned (every slot zero), base64 as `sign-transaction` takes it. */
export interface CompiledWire {
  /** Base64 of the whole wire transaction. */
  wire: string;
  bytes: Uint8Array;
  version: FixtureVersion;
  /** The blockhash, or the nonce value for a durable nonce lifetime. */
  lifetime: string;
  lastValidBlockHeight: bigint;
  /** The required signers in slot order, as kit compiled them. */
  slots: readonly Address[];
}

/** One `TransferChecked` a builder put in, in instruction order. */
export interface TokenLeg {
  source: Address;
  mint: Address;
  destination: Address;
  authority: Address;
  amount: bigint;
  decimals: number;
  /** The owner whose associated token account `destination` is. */
  owner: Address;
}

/** One `CreateIdempotent` a builder put in. */
export interface AtaCreate {
  /** Who funds the rent. */
  payer: Address;
  ata: Address;
  owner: Address;
  mint: Address;
}

/** What a fixture wire is, as its builder states it; the fixtures test decodes each to this. */
export interface FixtureWire extends CompiledWire {
  feePayer: Address;
  /** Every required signer, the fee payer first; the rest in no particular slot order. */
  signers: readonly Address[];
  legs: readonly TokenLeg[];
  creates: readonly AtaCreate[];
  /** The memo texts, in instruction order. */
  memos: readonly string[];
  /** The tables a version 0 wire loads from, as a reader would resolve them. */
  lookupTables: Readonly<Record<Address, readonly Address[]>>;
}

/** `@x402/svm`'s client budget: 20 000 compute units at 1 micro-lamport. */
export const X402_COMPUTE_UNIT_LIMIT = 20_000;
export const X402_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 1;
/** `@x402/svm`'s version 1 loaded-accounts budget (4 MiB). */
export const X402_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4_194_304;
/** The origin every x402 fixture quotes from. */
export const X402_FIXTURE_ORIGIN = 'https://pay.agentpay.test';
/** The `lastValidBlockHeight` fixtures carry beside their blockhash. */
export const FIXTURE_LAST_VALID_BLOCK_HEIGHT = 312_000_150n;

type Message = TransactionMessage & TransactionMessageWithFeePayer;

/** Compile a message with kit and encode it as an unsigned wire. */
export function compileWire(spec: WireSpec): CompiledWire {
  if (spec.lookupTables && spec.version !== 0) {
    throw new Error('only a version 0 message loads accounts from a lookup table');
  }
  if (spec.v1Config && spec.version !== 1) throw new Error('only a version 1 message has a config');
  let message: Message = setTransactionMessageFeePayer(
    spec.feePayer,
    createTransactionMessage({ version: spec.version }),
  );
  if (spec.version === 1 && spec.v1Config) {
    message = setTransactionMessageConfig(spec.v1Config, message as Message & { version: 1 });
  }
  let lifetime: string;
  let lastValidBlockHeight = spec.lastValidBlockHeight ?? FIXTURE_LAST_VALID_BLOCK_HEIGHT;
  if (spec.nonce) {
    lifetime = spec.nonce.value;
    lastValidBlockHeight = 0n;
    message = setTransactionMessageLifetimeUsingDurableNonce(
      {
        nonce: spec.nonce.value as Nonce,
        nonceAccountAddress: spec.nonce.account,
        nonceAuthorityAddress: spec.nonce.authority,
      },
      message,
    );
  } else {
    const blockhash = spec.blockhash ?? freshBlockhash();
    lifetime = blockhash;
    message = setTransactionMessageLifetimeUsingBlockhash(
      { blockhash, lastValidBlockHeight },
      message,
    );
  }
  message = appendTransactionMessageInstructions(spec.instructions, message);
  if (spec.lookupTables) {
    const tables: Record<Address, Address[]> = {};
    for (const [table, addresses] of Object.entries(spec.lookupTables)) {
      tables[table as Address] = [...addresses];
    }
    message = compressTransactionMessageUsingAddressLookupTables(
      message as Message & { version: 0 },
      tables,
    );
  }
  const transaction = compileTransaction(message);
  return {
    wire: getBase64EncodedWireTransaction(transaction),
    bytes: new Uint8Array(getTransactionEncoder().encode(transaction)),
    version: spec.version,
    lifetime,
    lastValidBlockHeight,
    slots: Object.keys(transaction.signatures) as Address[],
  };
}

/** 16 random bytes as 32 lowercase hex characters: `@x402/svm`'s memo when the seller sets none. */
export function randomMemoHex(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

/** A memo on `MemoSq4gq…` (the program `@x402/svm` uses), optionally signed by `signers`. */
export function memoInstruction(text: string, signers: readonly Address[] = []): Instruction {
  return {
    programAddress: LEGACY_MEMO_PROGRAM_ADDRESS_V3,
    accounts: signers.map((address) => ({ address, role: AccountRole.READONLY_SIGNER })),
    data: new TextEncoder().encode(text),
  };
}

/** A `TransferChecked` for a stated leg; the authority signs. */
export function transferCheckedInstruction(leg: TokenLeg): Instruction {
  return getTransferCheckedInstruction({
    source: leg.source,
    mint: leg.mint,
    destination: leg.destination,
    authority: createNoopSigner(leg.authority),
    amount: leg.amount,
    decimals: leg.decimals,
  });
}

/** A `CreateIdempotent` for a stated create; the payer signs and funds the rent. */
export function createIdempotentInstruction(create: AtaCreate): Instruction {
  return getCreateAssociatedTokenIdempotentInstruction({
    payer: createNoopSigner(create.payer),
    ata: create.ata,
    owner: create.owner,
    mint: create.mint,
  });
}

/** The wallet's `TransferChecked` legs to each owner's associated token account, in order. */
export async function legsTo(
  keys: FixtureKeys,
  payTo: readonly { owner: Address; amount: bigint }[],
): Promise<TokenLeg[]> {
  const source = await tokenAccountOf(keys.wallet, keys.mint);
  return Promise.all(
    payTo.map(async ({ owner, amount }) => ({
      source,
      mint: keys.mint,
      destination: await tokenAccountOf(owner, keys.mint),
      authority: keys.wallet,
      amount,
      decimals: keys.decimals,
      owner,
    })),
  );
}

/** One split leg of `extra.splits`, in base units. */
export interface FixtureSplit {
  payTo: Address;
  amount: bigint;
}

export interface X402PaymentOptions {
  /** Default 0, what `@x402/svm` builds when the challenge names no versions. */
  version?: FixtureVersion;
  /** The requirement's whole `amount` in base units (default 1.5 USDC); the primary takes the rest. */
  amount?: bigint;
  /** A `CreateIdempotent` of the payee's token account, its rent funded by this role. */
  create?: 'sponsor' | 'wallet';
  /** `extra.splits`: legs after the primary, in order. */
  splits?: readonly FixtureSplit[];
  /** Version 0 only: load the payee's token account and the mint from `keys.lookupTable`. */
  lookupTable?: boolean;
  /** The seller's `extra.memo`; absent, the memo is 32 random hex characters not in `extra`. */
  memo?: string;
  /** Extra required signers on the memo (the third-signer case). */
  memoSigners?: readonly Address[];
  /** Appended after the memo, as the proxy appended its "plus …" instructions. */
  after?: readonly Instruction[];
  /** A durable nonce lifetime (nonce account `keys.nonceAccount`, the sponsor its authority). */
  durableNonce?: boolean;
  blockhash?: Blockhash;
}

/** An x402 `exact` payment wire with the requirement it pays. */
export interface X402Payment extends FixtureWire {
  origin: string;
  requirement: X402ExactRequirement;
}

/**
 * The SVM `exact` payment as `@x402/svm` 2.32.0's client builds it (`exact/client/scheme.ts`):
 * compute unit limit 20 000 and price 1 (version 1: the same budget in the message config and no
 * compute budget instruction), any `CreateIdempotent`, the primary `TransferChecked` from the
 * wallet's token account to the payee's, the split legs, one memo; the sponsor is the fee payer and
 * the wallet signs only as the token authority (and as the rent payer when `create: 'wallet'`).
 * The x402 SVM spec's section 5.7 order: limit, price, creates, primary, splits, memo.
 */
export async function x402Payment(
  keys: FixtureKeys,
  options: X402PaymentOptions = {},
): Promise<X402Payment> {
  const version = options.version ?? 0;
  const amount = options.amount ?? 1_500_000n;
  const splits = options.splits ?? [];
  const primary = amount - splits.reduce((sum, split) => sum + split.amount, 0n);
  if (primary <= 0n) throw new Error('the splits leave the primary payee nothing');
  const legs = await legsTo(keys, [
    { owner: keys.payee, amount: primary },
    ...splits.map((split) => ({ owner: split.payTo, amount: split.amount })),
  ]);
  const payeeAccount = legs[0]?.destination;
  if (payeeAccount === undefined) throw new Error('no primary leg');
  const creates: AtaCreate[] = options.create
    ? [
        {
          payer: options.create === 'sponsor' ? keys.sponsor : keys.wallet,
          ata: payeeAccount,
          owner: keys.payee,
          mint: keys.mint,
        },
      ]
    : [];
  const memo = options.memo ?? randomMemoHex();
  const memoSigners = options.memoSigners ?? [];
  const budget =
    version === 1
      ? []
      : [
          getSetComputeUnitLimitInstruction({ units: X402_COMPUTE_UNIT_LIMIT }),
          getSetComputeUnitPriceInstruction({
            microLamports: X402_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
          }),
        ];
  const lookupTables: Record<Address, readonly Address[]> = options.lookupTable
    ? { [keys.lookupTable]: [payeeAccount, keys.mint] }
    : {};
  const blockhash = options.blockhash ?? freshBlockhash();
  const compiled = compileWire({
    version,
    feePayer: keys.sponsor,
    instructions: [
      ...budget,
      ...creates.map(createIdempotentInstruction),
      ...legs.map(transferCheckedInstruction),
      memoInstruction(memo, memoSigners),
      ...(options.after ?? []),
    ],
    blockhash,
    ...(options.durableNonce
      ? { nonce: { account: keys.nonceAccount, authority: keys.sponsor, value: freshBlockhash() } }
      : {}),
    ...(options.lookupTable ? { lookupTables } : {}),
    ...(version === 1
      ? {
          v1Config: {
            computeUnitLimit: X402_COMPUTE_UNIT_LIMIT,
            loadedAccountsDataSizeLimit: X402_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
            // ceil(20 000 CU × 1 micro-lamport / 10^6), as `priorityFeeLamports` rounds it.
            priorityFeeLamports: 1n,
          },
        }
      : {}),
  });
  const requirement: X402ExactRequirement = {
    scheme: 'exact',
    network: keys.chain,
    asset: keys.mint,
    amount: amount.toString(),
    payTo: keys.payee,
    maxTimeoutSeconds: 60,
    extra: {
      feePayer: keys.sponsor,
      recentBlockhash: blockhash,
      lastValidBlockHeight: Number(compiled.lastValidBlockHeight),
      ...(version === 'legacy' ? {} : { transactionVersions: [version] }),
      ...(options.memo === undefined ? {} : { memo: options.memo }),
      ...(splits.length === 0
        ? {}
        : {
            splits: splits.map((split) => ({
              payTo: split.payTo,
              amount: split.amount.toString(),
            })),
          }),
    },
  };
  return {
    ...compiled,
    feePayer: keys.sponsor,
    signers: [keys.sponsor, keys.wallet, ...memoSigners],
    legs,
    creates,
    memos: [memo],
    lookupTables,
    origin: X402_FIXTURE_ORIGIN,
    requirement,
  };
}

/** The quote an x402 fixture is judged against. */
export function x402Quote(payment: X402Payment): QuoteContext {
  return { kind: 'x402', origin: payment.origin, requirement: payment.requirement };
}

/** The policy pin for the fixture origin: its network, payee and fee payer. */
export function x402OriginPin(keys: FixtureKeys): X402OriginPin {
  return {
    origin: X402_FIXTURE_ORIGIN,
    network: keys.chain,
    pay_to: keys.payee,
    fee_payer: keys.sponsor,
  };
}

/** Every x402 shape the gate, the builder and the verifier are proved over. */
export interface X402Variants {
  legacy: X402Payment;
  v0: X402Payment;
  v1: X402Payment;
  /** Version 0 with the payee's token account created, rent funded by the sponsor. */
  createBySponsor: X402Payment;
  /** Version 0 with the payee's token account created, rent funded by the wallet. */
  createByWallet: X402Payment;
  /** Version 0 with two `extra.splits` legs after the primary (1.15 + 0.25 + 0.10 USDC). */
  splits: X402Payment;
  /** Version 0 loading the payee's token account and the mint from `keys.lookupTable`. */
  lookupTable: X402Payment;
}

/** Each x402 variant, built over the same keys. */
export async function x402Variants(keys: FixtureKeys): Promise<X402Variants> {
  const [legacy, v0, v1, createBySponsor, createByWallet, splits, lookupTable] = await Promise.all([
    x402Payment(keys, { version: 'legacy' }),
    x402Payment(keys, { version: 0 }),
    x402Payment(keys, { version: 1 }),
    x402Payment(keys, { create: 'sponsor' }),
    x402Payment(keys, { create: 'wallet' }),
    x402Payment(keys, {
      splits: [
        { payTo: keys.splitPayees[0], amount: 250_000n },
        { payTo: keys.splitPayees[1], amount: 100_000n },
      ],
    }),
    x402Payment(keys, { lookupTable: true }),
  ]);
  return { legacy, v0, v1, createBySponsor, createByWallet, splits, lookupTable };
}
