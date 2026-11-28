import type { Address } from '@solana/kit';
import type { Expect, RuleOf, TextEffect } from '../contract.ts';
import type { RailsPayload } from '../rails/schema.ts';
import type { RailKind } from './rules.ts';

/**
 * What the gate judges against and what it answers. Types only: the rules and the RPC reader
 * build against these. The gate runs before any key is touched; the
 * caps (exit 7) are applied by the wallet's spend window, which counts what an `allow` carries.
 *
 * Units: USDC amounts are bigint USDC units (6 decimals), SOL amounts bigint lamports, token
 * amounts bigint base units. Addresses from the policy or a quote are base58 strings; those read
 * off the bytes, the chain or a parsed rails payload are kit `Address`es.
 */

// ---------------------------------------------------------------------------------------------
// Policy

/**
 * The Solana slice of `<AGENTPAY_HOME>/policy.json`, as `toGatePolicy()` hands it to the gate,
 * after any `AGENTPAY_BUDGET_*` narrowing.
 */
export interface GatePolicy {
  /**
   * Lamports a day this wallet may pay as its own fee (5 000 a signature plus priority fee); null
   * where the owner wrote none: no daily limit on the fees it pays for itself.
   */
  self_fee_lamports_per_day: bigint | null;
  /** The most lamports one transaction may take from this wallet (rent included). */
  sol_cap_lamports: bigint;
  /** Unlisted legs beside a pinned leg may total at most this share of the transaction's total. */
  unlisted_leg_bps: number;
  /** Mints allowed beyond the pinned rails' and the chain's USDC, by CAIP-2 chain id. */
  mints: Readonly<Record<string, readonly string[]>>;
  /** The owner's payout wallets: a control text or a leg toward one is allowed. */
  payout_wallets: readonly string[];
  x402: {
    /** The x402 origins the owner pinned, each with the network, payee and fee payer it uses. */
    origins: readonly X402OriginPin[];
    /** USDC units a day an x402 origin the policy does not list may take before it is held. */
    unlisted_per_day_usdc: bigint;
  };
  /** Relays a 0-SOL send may use: their fee payer and the token owner their fee leg goes to. */
  relays: readonly RelayPin[];
  /** Owner addresses a `send` may pay without a hold. */
  send_to: readonly string[];
  /** Held text effects the owner allowed (`texts.allow_effects` in the file). */
  text_allow_effects: readonly TextEffect[];
  /** USDC units one transaction may send out; null where nobody set one. */
  per_tx_usdc: bigint | null;
  /**
   * USDC units over any rolling 24 h (the window applies it; the gate reads it for `why`); null
   * where nobody set one.
   */
  per_day_usdc: bigint | null;
  /**
   * The owner's token account this wallet may pay from as its SPL delegate. Absent, a
   * transfer this wallet authorises comes from its own token account only.
   */
  allowance?: GateAllowance;
  /**
   * Caps on mints other than the chain's USDC, by CAIP-2 chain id then mint. Only the
   * chain's USDC counts against the USDC caps; a transfer of any other allowed mint is held for
   * the owner unless its mint is named here, and the wallet's spend window counts it against this
   * cap alone. Absent or empty: no other mint is capped, so every one is held.
   */
  mint_caps?: Readonly<Record<string, Readonly<Record<string, MintCap>>>>;
}

/** What one transaction and any rolling 24 h may send of one mint, in its base units. */
export interface MintCap {
  per_tx: bigint;
  per_day: bigint;
}

export interface X402OriginPin {
  origin: string;
  /** CAIP-2. */
  network: string;
  pay_to: string;
  fee_payer: string;
}

export interface RelayPin {
  origin: string;
  fee_payer: string;
  fee_to: string;
}

/**
 * An allowance: the owner approved this wallet (`ApproveChecked`) as the delegate of its token
 * account for some amount of `mint`. The amount left is the chain's (the account's
 * `delegatedAmount`), never the policy's.
 */
export interface GateAllowance {
  /** The token owner who approved: never this wallet, never a fee payer. */
  owner: string;
  mint: string;
  /** The owner's token account the delegation is on (Token program). */
  token_account: string;
}

// ---------------------------------------------------------------------------------------------
// Pinned rails

/**
 * A rails file whose envelope verified: the payload (as `RailsPayloadSchema` parses it) and the
 * signer keys pinned for it. Only a verified payload ever reaches the gate.
 */
export interface PinnedRails {
  payload: RailsPayload;
  /** The base58 public keys that signed it and are pinned for its id. */
  signers: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// What the caller says the transaction is for

/** An x402 `exact` split leg (`extra.splits`): the remainder goes to the primary `payTo`. */
export interface X402Split {
  payTo: string;
  amount: string;
  memo?: string;
  /** The split's token account may be created by the fee payer (the SVM `exact` spec, 5.4). */
  ataCreationRequired?: boolean;
}

/** The `extra` of an SVM `exact` requirement; other keys are kept. */
export interface X402ExactExtra {
  feePayer?: string;
  memo?: string;
  recentBlockhash?: string;
  lastValidBlockHeight?: number;
  transactionVersions?: readonly number[];
  splits?: readonly X402Split[];
  /** The primary `payTo`'s token account may be created by the fee payer (the SVM `exact` spec, 5.4). */
  ataCreationRequired?: boolean;
  [key: string]: unknown;
}

/**
 * An x402 v2 `exact` payment requirement on Solana, declared structurally (the gate
 * imports nothing from `@x402/*`). `amount` is base units of `asset` (a mint).
 */
export interface X402ExactRequirement {
  scheme?: 'exact';
  /** CAIP-2. */
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra: X402ExactExtra;
}

/** The quote or intent a transaction is judged against, when there is one. */
export type QuoteContext =
  | { kind: 'x402'; origin: string; requirement: X402ExactRequirement }
  | {
      kind: 'send';
      /** The recipient's owner address. */
      to: string;
      mint: string;
      amount: bigint;
      /** The relay origin paying the fee for a 0-SOL send. */
      relay?: string;
    };

/**
 * What the caller passed: each field only narrows, and a disagreement with the bytes is exit 4
 * `assertion_mismatch`.
 */
export interface Narrowing {
  /** USDC units (`--max-out`). */
  maxOut?: bigint;
  /** `--expect @file`. */
  expect?: Expect;
  /** `--expect-message-sha256`, lowercase hex. */
  expectMessageSha256?: string;
  /** `--origin`. */
  origin?: string;
}

// ---------------------------------------------------------------------------------------------
// Reading the chain

/** The mint and authorities of a token account (Token program, 165 bytes). */
export interface TokenAccountState {
  /** The token owner (the wallet that controls it). */
  owner: Address;
  mint: Address;
  delegate: Address | null;
  /** Base units the delegate may move. */
  delegatedAmount: bigint;
  closeAuthority: Address | null;
  amount: bigint;
}

/** One account's owner program, and for a token account its token state. */
export interface AccountOwnerInfo {
  /** The program that owns the account. */
  programOwner: Address;
  lamports: bigint;
  /** Present when the account is a token account. */
  token?: TokenAccountState;
}

/** A row of `preTokenBalances` / `postTokenBalances`. */
export interface SimulatedTokenBalance {
  /** Its index in account-key order. */
  accountIndex: number;
  mint: Address;
  owner: Address | null;
  amount: bigint;
}

/**
 * An SPL Token `Transfer` or `TransferChecked` (Token or Token-2022) a program made inside its own
 * call (an inner instruction), as the simulation answered it.
 */
export interface SimulatedInnerTransfer {
  /** The index of the top-level instruction whose call made it. */
  index: number;
  /** The token program it called. */
  program: Address;
  /** The token account it leaves. */
  source: Address;
  /** The token account it goes to. */
  destination: Address;
  /** The account that authorised it (the source's owner or delegate, or a multisig). */
  authority: Address;
  /** The mint a `TransferChecked` names; null for a plain `Transfer`, which names none. */
  mint: Address | null;
  /** Base units. */
  amount: bigint;
}

/**
 * A simulation with signature checks off. Balances are in account-key order (static, then loaded
 * writable, then loaded read-only); `postAccounts` follows the requested `addresses`, null for an
 * account that does not exist after the transaction (a closed one).
 */
export type SimulationResult =
  | {
      ok: true;
      unitsConsumed: bigint | null;
      preLamports: readonly bigint[];
      postLamports: readonly bigint[];
      preTokenBalances: readonly SimulatedTokenBalance[];
      postTokenBalances: readonly SimulatedTokenBalance[];
      postAccounts: readonly (AccountOwnerInfo | null)[];
      logs: readonly string[];
      /**
       * Every token transfer the transaction's programs made inside their calls, in the order the
       * answer lists them (empty for none). Absent when the answer carries no inner instructions
       * or one it carries cannot be read: then those transfers cannot be judged. The gate does
       * not read it; a retired wallet's own legs do.
       */
      innerTransfers?: readonly SimulatedInnerTransfer[];
    }
  | {
      ok: false;
      /** The RPC's error, as JSON text. */
      error: string;
      logs: readonly string[];
    };

/**
 * The gate's only way to the chain, injected (the package holds no connection). Any method may
 * throw a reader error, which the gate answers as exit 6 `chain_read_failed`, never as an allow.
 */
export interface ChainReader {
  /** Each table's addresses; a table that does not exist is absent from the answer. */
  lookupTables(tables: readonly Address[]): Promise<Record<Address, Address[]>>;
  /** Each account's owner info, or null when it does not exist. */
  accountOwners(addresses: readonly Address[]): Promise<Map<Address, AccountOwnerInfo | null>>;
  /** Simulate a base64 wire, returning the post state of `addresses`. */
  simulate(wireBase64: string, addresses: readonly Address[]): Promise<SimulationResult>;
  isBlockhashValid(blockhash: string): Promise<boolean>;
  /** Lamports. */
  balance(address: Address): Promise<bigint>;
  /** Base units in a token account, or null when it does not exist. */
  tokenBalance(tokenAccount: Address): Promise<bigint | null>;
  /**
   * The chain's rent-exempt minimum, in lamports, of an account of `bytes` data bytes
   * (`getMinimumBalanceForRentExemption`). Read, never assumed: it is the cluster's own figure
   * (mainnet and devnet read (128 + bytes) x 5 080 on 2026-11-24, a local solana-test-validator
   * 3.1.10 (128 + bytes) x 6 960). Asked only by a transaction that funds an account.
   */
  rentExemptLamports(bytes: number): Promise<bigint>;
  /**
   * The prioritization fees (micro-lamports a compute unit) recent slots saw for transactions that
   * write `writable` (`getRecentPrioritizationFees`, up to 150 slots). The gate never asks it: a
   * builder that prices its own transaction does, and a reader without it, or a
   * read that fails, leaves the price at its floor.
   */
  recentPrioritizationFees?(writable: readonly Address[]): Promise<readonly bigint[]>;
}

/** One transaction in an address's history, as `LapseReader.history` answers it. */
export interface HistoryTransaction {
  /** Its first signature (the fee payer's): the transaction id. */
  signature: string;
  slot: bigint;
  /** The lowercase hex SHA-256 of its message bytes, whoever signed it and in what order. */
  messageSha256: string;
}

/** An address's transactions from a slot on, newest first, and whether that is all of them. */
export interface AddressHistory {
  transactions: readonly HistoryTransaction[];
  /**
   * False when the history was cut short: the RPC's page limit came before the slot, the
   * candidates were more than the reader fetches, or the RPC's ledger starts after the slot. A
   * history that is not complete proves nothing missing.
   */
  complete: boolean;
}

/**
 * The reads that releasing a sponsored transaction's count takes (what it counted is freed once it
 * provably never landed), beside the gate's `ChainReader`. A transaction another key pays the fee
 * of has that key's signature for its id, which this wallet never sees, so whether it landed is
 * read off the wallet's own history.
 *
 * "Lapsed" is proven against finality. At signing the wallet reads the block height
 * at `processed` (the newest the node knows): any blockhash the transaction carries was produced at
 * or before it, so the transaction cannot land after that height plus 150. Only once the
 * `finalized` block height is past that bound is anything else read: then a blockhash no longer
 * valid at `finalized` and a finalized history of the wallet from the slot it was signed at that
 * does not hold its message prove it never lands. Before the bound both reads say nothing (a fresh
 * blockhash is not in the finalized bank yet, a just-landed transaction is not in the finalized
 * history yet). Any method may throw a `ChainReadError`; a caller frees nothing then.
 */
export interface LapseReader {
  /**
   * The finalized slot now: a transaction signed after this read can land only in a later slot,
   * so it bounds the history a release reads.
   */
  finalizedSlot(): Promise<bigint>;
  /**
   * The block height the node sees at `commitment` (`getBlockHeight`): `processed` at signing (the
   * bound a spend is recorded with), `finalized` when a release asks whether the bound has passed.
   */
  blockHeight(commitment: 'processed' | 'finalized'): Promise<bigint>;
  /** Whether `blockhash` is still valid at `finalized` (`isBlockhashValid`). */
  blockhashValidAtFinalized(blockhash: string): Promise<boolean>;
  /** `address`'s transactions from `fromSlot` on, at `finalized`, each with its message hash. */
  history(address: string, fromSlot: bigint): Promise<AddressHistory>;
}

// ---------------------------------------------------------------------------------------------
// Decisions

/** One token leg out of the wallet. */
export interface TokenOut {
  mint: Address;
  amount: bigint;
  /** The destination token account, when the leg is a transfer the bytes name. */
  to?: Address;
}

/** What a transaction does to this wallet; the contract's `effects` line, in code units. */
export interface Effects {
  token_out: readonly TokenOut[];
  /**
   * Lamports this wallet pays: fee, priority fee, rent, transfers. What it pays beyond its own
   * network fee (`solBeyondFees`) counts against `sol_per_day_lamports` in the spend window.
   */
  lamports_out: bigint;
  fee_payer: Address;
}

/**
 * Where the gate placed a transaction, told to a listener (`JudgeTransactionInput.onPlaced`): the
 * counterparty that names the rail and what named it, the two words an allow carries, and, once
 * they are decoded, the effects. A record of the attempt reads it; no answer does.
 */
export interface Placed {
  rail: string;
  railKind: RailKind;
  effects?: Effects;
}

/** The intent an exit 5 holds, for the owner's approval. */
export interface HeldIntent {
  /** The rail, when one was named before the hold. */
  rail?: string;
  /** The fee payer, the x402 origin, the unlisted destination, or the text's target. */
  counterparty: string;
  mint?: string;
  /** Base units asked. */
  ceiling?: bigint;
}

/**
 * The gate's refusals over `solana.sol_cap_lamports`: `sol_out` (what a simulated transaction pays
 * beyond its fee) and `rent_not_allowed` (the rent the wallet would fund). Both answer exit 7
 * `over_budget` and both carry their numbers in `solOut`.
 */
export type SolCapRule = 'sol_out' | 'rent_not_allowed';

/**
 * What the gate refuses: every exit-4 rule, and the per-transaction SOL cap's rules
 * (`SolCapRule`), which the gate decides before any key is unsealed and which answer exit 7
 * `over_budget`. A refusal's exit is its rule's (`RULES`), never its kind's.
 */
export type RefuseRule = RuleOf<4> | SolCapRule;

/**
 * A SOL-cap refusal's numbers (`SolCapRule`), so the wallet can name every SOL cap the transaction
 * is over (its daily budget is the spend window's, which the gate does not read).
 */
export interface SolOut {
  /** Lamports the wallet would pay beyond its own network fee. */
  lamports: bigint;
  /** `sol_cap_lamports`, which they are above. */
  cap: bigint;
  /**
   * What those lamports are, when they are rent alone (`rent_not_allowed`): `of rent for the token
   * accounts it funds`, or `of rent for its address lookup tables`.
   */
  rent?: string;
}
export type HoldRule = RuleOf<5>;
export type UnexplainedRule = RuleOf<6>;

/** The gate's one answer for a transaction, made before any key is touched. */
export type GateDecision =
  | {
      kind: 'allow';
      /** The pinned counterparty that names the rail (the contract's `rail`). */
      rail: string;
      /**
       * What named the rail. `x402-unlisted` is an x402 origin the policy does not list, allowed
       * because its quote fits `x402.unlisted_per_day_usdc`: the window counts it against that
       * allowance as well as the caps.
       */
      railKind: RailKind;
      effects: Effects;
      /**
       * USDC units the window counts against the caps: the chain's USDC out alone.
       * Any other mint out is `otherMintsOut(effects.token_out, chain)`, counted against its
       * `mint_caps` entry.
       */
      usdcOut: bigint;
      /** Lamports the wallet pays as its own fee, for the window's self-fee counter. */
      selfFeeLamports: bigint;
      messageSha256: string;
    }
  | {
      kind: 'refuse';
      rule: RefuseRule;
      why: string;
      /** For a `SolCapRule`: what the wallet would pay beyond its fee, and the cap it is above. */
      solOut?: SolOut;
    }
  | {
      kind: 'hold';
      rule: HoldRule;
      /** Names the command or policy field that lifts it. */
      why: string;
      intent: HeldIntent;
    }
  | {
      kind: 'unexplained';
      rule: UnexplainedRule;
      why: string;
      /** The instruction that could not be explained, for `unexplained_instruction`. */
      instruction?: { index: number; program: Address };
    }
  | { kind: 'expired'; rule: 'expired'; why: string };

/** The text gate's answer for `sign-message`. */
export type TextDecision =
  | {
      kind: 'allow';
      /** The rails id, the `texts[]` entry id and its effect (the contract's `recognised`). */
      rail: string;
      text: string;
      effect: TextEffect;
    }
  | { kind: 'usage'; rule: 'trailing_newline'; why: string }
  | { kind: 'refuse'; rule: RefuseRule; why: string }
  | { kind: 'hold'; rule: HoldRule; why: string; intent: HeldIntent }
  | { kind: 'unexplained'; rule: UnexplainedRule; why: string };
