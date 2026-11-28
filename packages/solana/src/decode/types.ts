import type { Address, SignatureBytes, V1TransactionConfig } from '@solana/kit';

/**
 * A wire transaction as the gate reads it. The decoder fills every field, its `instructions`
 * through the instruction readers with no pinned programs: a pinned
 * program's instruction reads `unknown` until `classifyInstructions` re-reads it with the rails'
 * programs, and `instructions` is empty while lookups are `unresolved`. Types only: no behaviour.
 *
 * `messageBytes` are kept exactly as they came: a signature is made over them and the answer's
 * wire is rebuilt from them, never from a re-serialised message.
 */
export interface DecodedTransaction {
  /** `legacy`, or the version byte's number (0, or 1 for the SIMD-0385 layout, byte 129). */
  version: TransactionVersion;
  messageBytes: Uint8Array;
  /** Lowercase hex SHA-256 of `messageBytes`. */
  messageSha256: string;
  /**
   * The required signers in slot order (the static account order), each with the signature its
   * slot carries or null when empty. A wire is rebuilt with only this wallet's slot changed.
   */
  signers: readonly SignerSlot[];
  /** The first signer. */
  feePayer: Address;
  /**
   * Every account the message names, in account-key order: static, then those loaded from lookup
   * tables (writable, then read-only). While `unresolved` the loaded ones are missing.
   */
  accounts: readonly AccountView[];
  /** A version 0 message's lookup tables (empty for legacy and version 1, which has none). */
  addressTableLookups: readonly AddressTableLookup[];
  /** True while a lookup table is not resolved through `ChainReader.lookupTables` (exit 6). */
  unresolved: boolean;
  lifetime: Lifetime;
  /** A version 1 message's config values (compute unit limit, priority fee, …). */
  v1Config?: V1TransactionConfig;
  instructions: readonly InstructionView[];
}

export type TransactionVersion = 'legacy' | 0 | 1;

export interface SignerSlot {
  address: Address;
  signature: SignatureBytes | null;
}

export interface AccountView {
  address: Address;
  signer: boolean;
  writable: boolean;
  /** Where a loaded account came from, or null for a static account. */
  lookup: { table: Address; index: number } | null;
}

export interface AddressTableLookup {
  table: Address;
  writableIndexes: readonly number[];
  readonlyIndexes: readonly number[];
}

/**
 * The message's lifetime token. A durable nonce (an `AdvanceNonceAccount` first, kit's
 * `isAdvanceNonceAccountInstruction`) is `nonce`, and the gate refuses it (`durable_nonce`).
 */
export type Lifetime =
  | { kind: 'blockhash'; blockhash: string }
  | { kind: 'nonce'; nonce: string; nonceAccount: Address; nonceAuthority: Address };

/** What every classified instruction carries: its position, program, accounts and data. */
export interface InstructionBase {
  /** Its index in the message. */
  index: number;
  programAddress: Address;
  /** Its accounts, resolved to addresses, in the instruction's order. */
  accounts: readonly Address[];
  data: Uint8Array;
}

/** A System `Transfer`. */
export interface SystemTransferView extends InstructionBase {
  kind: 'system-transfer';
  from: Address;
  to: Address;
  lamports: bigint;
}

/** A System `AdvanceNonceAccount`. */
export interface AdvanceNonceView extends InstructionBase {
  kind: 'system-advance-nonce';
  nonceAccount: Address;
  nonceAuthority: Address;
}

/** Any other System instruction. */
export interface SystemOtherView extends InstructionBase {
  kind: 'system-other';
}

/** A Token (`TokenkegQ…`) `TransferChecked`; accounts after the fourth are `extraAccounts`. */
export interface TokenTransferCheckedView extends InstructionBase {
  kind: 'token-transfer-checked';
  source: Address;
  mint: Address;
  destination: Address;
  authority: Address;
  amount: bigint;
  decimals: number;
  /** Accounts appended after the authority (a reference, multisig signers), in order. */
  extraAccounts: readonly Address[];
}

/** Any other Token instruction (`Approve`, `SetAuthority`, `CloseAccount`, …). */
export interface TokenOtherView extends InstructionBase {
  kind: 'token-other';
  /** The token program client's name for it, or null when it does not identify. */
  instruction: string | null;
}

/** An Associated Token `CreateIdempotent` (discriminator 1). */
export interface AtaCreateIdempotentView extends InstructionBase {
  kind: 'ata-create-idempotent';
  payer: Address;
  ata: Address;
  owner: Address;
  mint: Address;
}

/** Any other Associated Token instruction (`Create` included). */
export interface AtaOtherView extends InstructionBase {
  kind: 'ata-other';
}

/** A memo on one of the three memo programs, its data read as UTF-8. */
export interface MemoView extends InstructionBase {
  kind: 'memo';
  program: Address;
  text: string;
}

/** Compute Budget `SetComputeUnitLimit`. */
export interface ComputeUnitLimitView extends InstructionBase {
  kind: 'compute-unit-limit';
  units: number;
}

/** Compute Budget `SetComputeUnitPrice`, in micro-lamports per compute unit. */
export interface ComputeUnitPriceView extends InstructionBase {
  kind: 'compute-unit-price';
  microLamports: bigint;
}

/** Any other Compute Budget instruction. */
export interface ComputeBudgetOtherView extends InstructionBase {
  kind: 'compute-budget-other';
}

/** A Lighthouse assertion: the first data byte (2 to 17) is its tag. */
export interface LighthouseAssertionView extends InstructionBase {
  kind: 'lighthouse-assertion';
  tag: number;
}

/** Any other Lighthouse instruction. */
export interface LighthouseOtherView extends InstructionBase {
  kind: 'lighthouse-other';
}

/** An instruction of a program a pinned rails file names; judged by simulation. */
export interface PinnedProgramView extends InstructionBase {
  kind: 'pinned';
  /** The program's name in the rails file's `programs`. */
  programName: string;
  /** The first 8 data bytes, lowercase hex (16 characters). */
  discriminator: string;
}

/** Anything else, Token-2022 included: the gate answers exit 6 `unexplained_instruction`. */
export interface UnknownInstructionView extends InstructionBase {
  kind: 'unknown';
}

export type InstructionView =
  | SystemTransferView
  | AdvanceNonceView
  | SystemOtherView
  | TokenTransferCheckedView
  | TokenOtherView
  | AtaCreateIdempotentView
  | AtaOtherView
  | MemoView
  | ComputeUnitLimitView
  | ComputeUnitPriceView
  | ComputeBudgetOtherView
  | LighthouseAssertionView
  | LighthouseOtherView
  | PinnedProgramView
  | UnknownInstructionView;

export type InstructionKind = InstructionView['kind'];
