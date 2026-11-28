import { AgentpayError, ErrorCode } from '@agentpay/core';
import {
  type AddressAnswer,
  type AllowAdd,
  type ChainFamily,
  type EffectsLine,
  type Expect,
  type FailureAnswer,
  FailureAnswerSchema,
  failure,
  type HijackBound,
  type RuleId,
  type ScanAnswer,
  type SignMessageAnswer,
  type SignTransactionAnswer,
  type Tier,
  type WalletNewAnswer,
  type WireEncoding,
} from '@agentpay/solana/contract';
import type { QuoteContext } from '@agentpay/solana/gate';
import { z } from 'zod';
import type { ApprovalEntry } from './approvals.ts';
import type { UnlockKind } from './envelope.ts';
import type { CapsFrom, PolicyFile } from './policy.ts';

/**
 * The one service the `agentpay` CLI and the MCP server call: everything that touches a key, the
 * policy, the spend window or the rails store goes through it (`openWalletService`, the service
 * step). The contract verbs answer the contract's own lines from `@agentpay/solana/contract`; the
 * others answer the lines below. Amounts on a line are decimal strings of base units.
 *
 * A method never throws: every failure resolves as the contract's `FailureAnswer`, a `WalletError`
 * through `failureOf`, so the CLI prints it as its one line and exit, and the MCP returns it as a
 * tool error's body.
 */

// ---------------------------------------------------------------------------------------------
// Errors

export type WalletErrorCode =
  /** No wallet by that name or address, or none in use for the family. */
  | 'NO_WALLET'
  /** The unlock source the vault names has no secret, or it does not open the vault. */
  | 'LOCKED'
  /** A wallet name that is not a `WALLET_NAME`. */
  | 'WALLET_NAME_INVALID'
  /** The name, or the address, is already in the vault. */
  | 'WALLET_EXISTS'
  /** An import source that holds no key this build reads, or whose public half disagrees. */
  | 'KEY_INVALID'
  /** An input the caller got wrong that no narrower code names. */
  | 'USAGE'
  /** A `--chain` that is not a CAIP-2 id this build serves, or not one of the wallet's family. */
  | 'CHAIN_UNSUPPORTED'
  /** Missing or unsafe configuration: an RPC URL, a malformed `AGENTPAY_BUDGET_*`, a home in a git worktree. */
  | 'CONFIG'
  /** A payment that needs the operator's own budget (Base, an unlisted origin or address) and has none. */
  | 'NO_BUDGET'
  /**
   * A rails file to add that does not verify, is signed by a key not pinned, is not newer, speaks
   * for an origin or a publisher that is not its own, or shares a key, program or origin with
   * another pinned id.
   */
  | 'RAILS_REFUSED'
  /**
   * A rails pin only the owner can lift: a first pin for a publisher agentpay
   * does not ship and the policy does not list (`rails.publishers`), or an update that widens
   * what is pinned and is not in `rails.accept`.
   */
  | 'RAILS_NEEDS_OWNER'
  /**
   * `rails add <origin>` of a publisher agentpay knows, whose origin served no rails file that
   * opens (the fetch failed, or found no file, or one that does not verify), as first use answers it.
   */
  | 'NO_RAILS'
  /** A stored rails file that no longer verifies: named, never skipped. */
  | 'RAILS_UNREADABLE'
  /** The chain could not be read (RPC down, timed out, or an error answer). */
  | 'CHAIN_READ_FAILED'
  /** A vault file that is not a well-formed v1 envelope. */
  | 'VAULT_INVALID'
  /** A vault file or directory that group or other can reach, or that is not a regular file. */
  | 'VAULT_UNSAFE'
  /** `policy.json` cannot be read, parsed or checked: nothing is signed until it is fixed. */
  | 'POLICY_INVALID'
  /** The spend ledger cannot be read, parsed or locked: nothing is paid until it can. */
  | 'LEDGER_UNREADABLE'
  /**
   * The wallet holds too little of an asset to pay or send: the message names the asset, the
   * chain, what is needed, what is held and the address to fund.
   */
  | 'INSUFFICIENT_FUNDS'
  /** Nothing an x402 402 offers is on a chain, asset or scheme this wallet pays. */
  | 'NO_PAYABLE_OFFER'
  /** The payee gave no answer; the message says whether a payment was signed, and its id. */
  | 'PAYEE_UNREACHABLE'
  /** The payee refused the paid request; the payment stays counted until it provably never landed. */
  | 'PAYEE_REFUSED'
  /** A send's relay answered no usable quote, or refused the signed send. */
  | 'RELAY_FAILED';

/**
 * The contract rule each code answers as (its exit follows from the rule): 3 for a missing or
 * locked wallet, 2 for what the caller or operator can fix by calling or configuring differently,
 * 4 for a payment the wallet's funds or the payee's terms rule out, 5 for a rails pin held for the
 * owner, 6 for the chain, 1 for files of the wallet's own that cannot be trusted and a payee that
 * gave no answer.
 */
export const WALLET_ERROR_RULE: Readonly<Record<WalletErrorCode, RuleId>> = {
  NO_WALLET: 'no_wallet',
  LOCKED: 'locked',
  WALLET_NAME_INVALID: 'usage',
  WALLET_EXISTS: 'usage',
  KEY_INVALID: 'usage',
  USAGE: 'usage',
  CHAIN_UNSUPPORTED: 'chain_unsupported',
  CONFIG: 'usage',
  NO_BUDGET: 'usage',
  RAILS_REFUSED: 'usage',
  RAILS_NEEDS_OWNER: 'rails_needs_owner',
  NO_RAILS: 'no_rails',
  RAILS_UNREADABLE: 'internal',
  CHAIN_READ_FAILED: 'chain_read_failed',
  VAULT_INVALID: 'internal',
  VAULT_UNSAFE: 'internal',
  POLICY_INVALID: 'internal',
  LEDGER_UNREADABLE: 'internal',
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  NO_PAYABLE_OFFER: 'no_payable_offer',
  PAYEE_UNREACHABLE: 'payee_unreachable',
  PAYEE_REFUSED: 'payee_refused',
  RELAY_FAILED: 'internal',
};

export const WALLET_ERROR_CODES: readonly WalletErrorCode[] = Object.keys(
  WALLET_ERROR_RULE,
) as WalletErrorCode[];

/**
 * The wallet package's one error class. Its message is written for the operator and never holds
 * key material: a refusal names the file, the setting or the command that fixes it.
 */
export class WalletError extends Error {
  override readonly name = 'WalletError';
  readonly code: WalletErrorCode;

  constructor(code: WalletErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }

  /** The contract rule this error answers as. */
  get rule(): RuleId {
    return WALLET_ERROR_RULE[this.code];
  }
}

/**
 * Any throw as the contract's failure line: a `WalletError` by its rule with its message, the spend
 * window's `BUDGET_EXCEEDED` as exit 7 `over_budget`, a refusal a peer answered as `payee_refused`
 * whatever code it chose (a relay answering `BUDGET_EXCEEDED` is not this wallet's window), and
 * anything else as exit 1 `internal` with no detail, since an unexpected error may come from the
 * key path.
 */
export function failureOf(error: unknown): FailureAnswer {
  if (error instanceof WalletError) return failure(error.rule, error.message);
  if (error instanceof AgentpayError && isPeerAnswered(error)) {
    // Its detail is the SDK's `<METHOD> <origin> answered <status> <CODE>`, none of the peer's words.
    return failure('payee_refused', error.detail);
  }
  if (error instanceof AgentpayError && error.code === ErrorCode.BUDGET_EXCEEDED) {
    return failure('over_budget', error.detail);
  }
  return failure('internal', 'internal error');
}

/**
 * Whether `error` carries the mark the SDK's `PeerRefusal` sets on a refusal a peer answered, as
 * the SDK's `isPeerRefusal` reads it (any copy of the SDK). Read here without loading the SDK: the
 * vault's own modules import this one and never the SDK.
 */
function isPeerAnswered(error: Error): boolean {
  const { peer, code, status } = error as { peer?: unknown; code?: unknown; status?: unknown };
  return peer === true && typeof code === 'string' && typeof status === 'number';
}

// ---------------------------------------------------------------------------------------------
// Unlock

/**
 * Where a vault's unlock secret comes from (the unlock step builds them). The envelope records the
 * kind it was sealed with, and an open asks that source only.
 */
export interface UnlockSource {
  readonly kind: UnlockKind;
  /**
   * Where the secret lives, for `status` and for masking: the unlock file's or passphrase file's
   * path, `fd <n>`, or the OS store's service name. Never the secret.
   */
  readonly where: string;
  /**
   * The bytes scrypt stretches into the vault key. With `create` (sealing), a source that holds
   * none makes and stores one first; without it, a missing secret throws `WalletError` `LOCKED`
   * naming `where`, never a new one.
   */
  secret(options: { create: boolean }): Promise<Uint8Array>;
  /**
   * The secret read again from where it lives, past anything held (a seal is
   * read back with a freshly read secret, never the value it was sealed with). Never makes one.
   * Absent, the vault asks `forOpen` of the same kind.
   */
  reread?(): Promise<Uint8Array>;
}

/**
 * What `status` prints of a wallet's key source: an unlock kind and where it is, or `env-key` for
 * the operator's `AGENTPAY_KEY_FILE` (its path) or `AGENTPAY_PRIVATE_KEY` (the variable's name).
 */
export interface UnlockSourceInfo {
  kind: UnlockKind | 'env-key';
  where: string;
}

// ---------------------------------------------------------------------------------------------
// Inputs

/** `address [--wallet W] [--chain C]`. */
export interface AddressInput {
  /** A CAIP-2 id or bare `solana`; `eip155:<id>` answers the EVM wallet in use. Default `solana`. */
  chain?: string;
  /** A wallet name or its address; default the family's wallet in use. */
  wallet?: string;
}

/** `sign-message`: the exact bytes to sign, from stdin or the MCP tool's `message`. */
export interface SignMessageInput {
  /** Never rewritten. */
  bytes: Uint8Array;
  chain: string;
  wallet?: string;
  /** An assertion and an audit label, never a grant. */
  origin?: string;
  keepTrailingNewline?: boolean;
}

/** `sign-transaction`: the flags as given; the service parses and checks them (exit 2). */
export interface SignTransactionInput {
  /** The wire transaction with its signature slots, in `encoding`. */
  transaction: string;
  chain: string;
  /** Default `base64`; the answer's `wire` uses the same. */
  encoding?: WireEncoding;
  wallet?: string;
  origin?: string;
  /** `--max-out`: USDC, as `parseUsdcAmount` reads it. */
  maxOut?: string;
  /** `--expect`, already read from its file. Not with `expectMessageSha256`. */
  expect?: Expect;
  /** `--expect-message-sha256`, lowercase hex. */
  expectMessageSha256?: string;
  /** `--allow-add`: recorded; nothing is added. */
  allowAdd?: readonly AllowAdd[];
  /**
   * The x402 quote or send intent the transaction was built for (`pay`, `send`, the MCP's
   * payments; no CLI flag sets it). The gate judges the transaction bound to it, and a transaction
   * given one is signed only as judged under it.
   */
  quote?: QuoteContext;
}

/** `wallet new --chain C [--name N] [--rpc URL]...`. */
export interface WalletNewInput {
  chain: string;
  /** Default the family, then `<family>-2`, `-3`. */
  name?: string;
  /**
   * RPC URLs for `chain`, written into the home's first policy (`rpc[chain]`, and the first as
   * `solana.rpc[chain]` for a Solana chain) only when no policy file exists yet: whoever makes the
   * wallet is its first owner. With a policy file there it is `USAGE`.
   */
  rpc?: readonly string[];
}

/** `wallet import --file P`: a path, never key material. */
export interface WalletImportInput {
  file: string;
  name?: string;
  /**
   * The family, when the file's form could be either (64 hex characters is a Solana seed or an
   * EVM key): a CAIP-2 id, bare `solana`, or `eip155:<id>`.
   */
  chain?: string;
  /**
   * Overwrite and unlink the source after a test signature with the sealed key. Only `true` does:
   * never implied by the file's name or where it sits.
   */
  retireSource?: boolean;
  /**
   * RPC URLs for `chain`, which they need, written into the home's first policy as `wallet new`'s
   * `rpc` is; with a policy file there it is `USAGE`.
   */
  rpc?: readonly string[];
}

export interface WalletDiscoverInput {
  /** Where `./makefun-keypair.json` and `../makefun-keypair.json` are looked for. */
  cwd?: string;
}

export interface WalletUseInput {
  name: string;
}

/**
 * The terminal an owner's act asks for its confirmation: `wallet export` and
 * `approvals approve` (the CLI's `process.stdin` and standard error; `terminalConfirm` builds it).
 * No MCP tool has one, and no socket carries one.
 */
export interface ExportConfirm {
  /** True only when standard input is an interactive terminal. */
  interactive: boolean;
  /** Shows `prompt` to the person at the terminal and answers the line they type. */
  ask(prompt: string): Promise<string>;
}

/** `wallet export --name N --out P`: the CLI's admin verb, never an MCP tool. */
export interface WalletExportInput {
  /** The wallet's name or its address. */
  name: string;
  /** Where the key file is written: a new file, outside any git worktree. */
  out: string;
  confirm: ExportConfirm;
}

/**
 * `wallet retire-source --name N`: the owner's verb, never an MCP tool. It
 * overwrites and removes the plaintext copy of a wallet's key on record (a migrated `<name>.key`,
 * or the source an import kept) once the address is typed back at a terminal.
 */
export interface WalletRetireSourceInput {
  /** The wallet's name or its address. */
  name: string;
  confirm: ExportConfirm;
}

/**
 * `rails add <origin or file>`. A pin or a widening update the owner must lift is lifted in the
 * policy (`rails.publishers`, `rails.accept`), never by a flag.
 */
export interface RailsAddInput {
  /** An `https:` origin (or `http:` on loopback), whose well-known rails file is fetched, or a path. */
  source: string;
}

export interface RailsListInput {
  /** Only the rails of this chain. */
  chain?: string;
}

/**
 * `pay`: one HTTP request that pays its x402 402 within `maxPrice`. A Solana accept is paid from
 * the Solana wallet through the gate with its quote bound; a Base accept from the EVM wallet, when
 * `AGENTPAY_BASE_RPC_URL` and the operator's budget are set.
 */
export interface PayInput {
  /** An `http:` or `https:` URL. */
  url: string;
  /** The HTTP method, as sent. */
  method: string;
  headers?: Readonly<Record<string, string>>;
  /** Not with `GET` or `HEAD`. */
  body?: string;
  /** The most this request may pay, in USDC as `parseUsdcAmount` reads it (`0.25`). */
  maxPrice: string;
  /** The Solana wallet to pay from (a name or its address); default the Solana wallet in use. */
  wallet?: string;
}

/** `send`: USDC from a Solana wallet to an owner address the policy lists. */
export interface SendInput {
  /** The recipient: an owner address (base58), never a token account. */
  to: string;
  /** USDC, as `parseUsdcAmount` reads it (`1.5`). */
  amount: string;
  /** A Solana CAIP-2 id or bare `solana` (mainnet). */
  chain: string;
  /** A wallet name or its address; default the Solana wallet in use. */
  wallet?: string;
  /**
   * A relay origin from the policy's `relays`: its relayer pays the fee, and its fee leg is counted
   * in the caps beside the amount. Without one, the wallet pays its own fee in SOL.
   */
  relay?: string;
  /** `--max-out`: the most USDC the whole send may take out, a relay's fee included. */
  maxOut?: string;
}

/**
 * `scan <path>...`: files and directories to look through for a key the vault holds, by its
 * fingerprints and without unlocking. A relative path is the service's `cwd`'s.
 */
export interface ScanInput {
  /** One or more. */
  paths: readonly string[];
}

/**
 * `approvals approve <id>`: the wallet owner's act. It needs `confirm` at an
 * interactive terminal with the id typed back; with none it is a usage refusal. Never an MCP tool,
 * never served on the signer's socket.
 */
export interface ApprovalsApproveInput {
  /** The `approval_id` a hold answered. */
  id: string;
  /**
   * The most one signature may ask, in base units of the record's mint, a decimal string; default
   * the amount the hold asked. Only for an intent that asks an amount.
   */
  ceiling?: string;
  /** How long the approval lasts, in milliseconds; default 15 minutes. */
  ttlMs?: number;
  /** How many signatures it lets through; default 1. */
  uses?: number;
  confirm: ExportConfirm;
}

/** `approvals deny <id>`: narrows, so it needs no terminal. */
export interface ApprovalsDenyInput {
  id: string;
}

// ---------------------------------------------------------------------------------------------
// Answers beyond the contract's

/** The fee a Solana wallet may pay itself, as the policy in force sets it. */
export interface SelfFeeLine {
  /** Lamports a day (`solana.self_fee_lamports_per_day`), or null: the owner set no daily limit. */
  self_fee_lamports_per_day: string | null;
  /** The most lamports one transaction may take from the wallet (`solana.sol_cap_lamports`). */
  sol_cap_lamports: string;
  /**
   * Lamports a day the wallet may pay beyond network fees: rent it funds, a System transfer a
   * pinned program takes (`solana.sol_per_day_lamports`).
   */
  sol_per_day_lamports: string;
  /** Where to change them: `<AGENTPAY_HOME>/policy.json` (0 and 0 is the strict mode). */
  policy_path: string;
}

export interface WalletImportAnswer {
  ok: true;
  wallet: string;
  address: string;
  family: ChainFamily;
  tier: Tier;
  /**
   * `retired`: the source file was overwritten and unlinked. `kept`: a plaintext copy of the key
   * still sits at `source_path`, and `source_why` says why. The import succeeded either way.
   */
  source: 'retired' | 'kept';
  /** The source file's absolute path. */
  source_path: string;
  /** Why the source was kept (not asked, or retiring it failed after the seal); null when retired. */
  source_why: string | null;
  /** A Solana wallet's self-paid fee allowance in force; null for an EVM wallet. */
  self_fee: SelfFeeLine | null;
  /**
   * Where the key's copies are now: with the source kept, that the plaintext is
   * still at `source_path` and is the leak the wallet was made to stop; retired, where the only
   * copy is (on the keychain tier, that it needs this machine's keychain) and that `wallet export`
   * is the owner's step for a backup.
   */
  copies: string;
}

/** A key file found on this machine, by address only. */
export interface DiscoveredKey {
  path: string;
  family: ChainFamily;
  address: string;
  /** The vault's wallet holding this address, or null. */
  wallet: string | null;
}

export interface WalletDiscoverAnswer {
  ok: true;
  found: DiscoveredKey[];
}

export interface WalletEntry {
  name: string;
  family: ChainFamily;
  address: string;
  unlock: UnlockKind;
  /** ISO times. */
  created_at: string;
  retired: string | null;
  /** The family's wallet in use. */
  in_use: boolean;
}

export interface WalletListAnswer {
  ok: true;
  wallets: WalletEntry[];
}

export interface WalletUseAnswer {
  ok: true;
  wallet: string;
  family: ChainFamily;
  address: string;
}

/** What `wallet retire-source` answers: the file removed and where the key's only copy is now. */
export interface WalletRetireSourceAnswer {
  ok: true;
  wallet: string;
  address: string;
  /** The plaintext file that was overwritten and removed. */
  retired: string;
  /** Where the key is now, as `WalletImportAnswer.copies` says it after a retirement. */
  copies: string;
}

/** What `wallet export` answers: where the key file is and whose it is, nothing of the key. */
export interface WalletExportAnswer {
  ok: true;
  address: string;
  /** The file's absolute path. */
  path: string;
}

/**
 * The caps in force, in USDC base units, after any `AGENTPAY_BUDGET_*` narrowing. A limit nobody set
 * is null: no such limit.
 */
export interface CapsLine {
  per_tx_usdc: string | null;
  per_day_usdc: string | null;
  /** The settings that narrowed them. */
  narrowed_by: string[];
  /**
   * The operator's own budget, which opens Base, x402 origins the policy does not list and sends to
   * unlisted addresses, inside it; null when none is set.
   */
  operator_budget: { per_tx_usdc: string; per_day_usdc: string; from: string[] } | null;
  /** With no operator budget: the exact settings that set one. */
  operator_budget_needs: string | null;
  /**
   * Who set the caps: `file`, the file's `caps` (the budget variables only narrow
   * them, `narrowed_by`); `budget`, the operator's budget, since the file names no `caps`; `none`,
   * nobody, so no USDC limit but what `narrowed_by` set.
   */
  caps_from: CapsFrom;
  /** The settings that set them; empty when nobody did. */
  caps_set_by: string[];
}

export interface PolicyShowAnswer {
  ok: true;
  /** `<AGENTPAY_HOME>/policy.json`. */
  path: string;
  /** False when there is no file and the defaults are in force. */
  exists: boolean;
  policy: PolicyFile;
  caps: CapsLine;
  /** Which RPC each kind of read uses, per Solana chain. */
  rpc_reads: RpcReadsLine[];
}

/**
 * Where a chain's RPC URL came from: the variable; the policy (its `solana.rpc`, else the first
 * URL its `rpc` lists for the chain); or the public endpoint.
 */
export type RpcFrom = 'AGENTPAY_SOLANA_RPC_URL' | 'policy' | 'public';

/**
 * Which RPC each kind of read uses on one Solana chain, each by its origin only
 * (a path or query may hold an API key).
 */
export interface RpcReadsLine {
  /** CAIP-2. */
  chain: string;
  /** The pre-sign checks' reads (accounts, simulation, blockhash), and a payment's own. */
  pre_sign: string;
  pre_sign_from: RpcFrom;
  /**
   * The owner-only reads, whose answers free budget: the finalized slot read
   * before each signature, and the wallet's history when a cap is checked. The owner's RPC.
   */
  owner_reads: string;
  owner_reads_from: RpcFrom;
}

/** One balance the RPC answered, in base units. */
export interface BalanceLine {
  /** The chain the RPC serves (CAIP-2). */
  chain: string;
  asset: 'USDC' | 'SOL' | 'ETH';
  amount: string;
  /** The RPC it was read from, by origin only (a path or query may hold an API key). */
  rpc: string;
  rpc_from: RpcFrom;
}

export interface StatusWallet {
  family: ChainFamily;
  /** The family's wallet in use, or null for none. */
  wallet: string | null;
  address: string | null;
  tier: Tier | null;
  hijack_bound: HijackBound | null;
  unlock_source: UnlockSourceInfo | null;
  /** What the RPC answered; empty when it did not, which never fails `status`. */
  balances: BalanceLine[];
  /** Why there are no balances, when the RPC did not answer. */
  balances_error?: string;
  /**
   * Where else this key is: the export made of it, the plaintext an import
   * kept, or that no other copy exists and how to make one. Null with no wallet, and for the
   * operator's env key (a file of the operator's own).
   */
  backup: string | null;
}

/** A pinned rails file. */
export interface RailsEntry {
  id: string;
  /**
   * The built-in publisher this pin stands in for, when the policy lists its
   * loopback site under `rails.publishers` with `stands_in_for`; absent for every other pin.
   */
  stands_in_for?: string;
  /** CAIP-2. */
  cluster: string;
  version: number;
  issued_at: string;
  /** The pinned signer keys, base58. */
  signers: string[];
  /** The site origins the pinned file speaks for (`https://host[:port]`). */
  origins: string[];
  path: string;
  /**
   * A newer version of the same rails, signed by the publisher, that holds a change only the
   * wallet owner may accept: kept beside the pin, never judged by, until the owner
   * lists its `entry`, `<id>@<version>#<digest>`, under `rails.accept` (`accept`
   * says what the listed entries do for it now). Absent when none waits.
   */
  pending?: RailsPending;
}

/** A held rails update, as `rails list` and `status` show it beside its pin. */
export interface RailsPending {
  version: number;
  /** Each change only the owner may accept, with why. */
  held: string[];
  /** RFC 3339: when this wallet first fetched that version. */
  first_seen: string;
  /** The file kept (0600), the publisher's signed file inside it as it came. */
  path: string;
  /**
   * The `rails.accept` entry that accepts this file and no other: `<id>@<version>#<digest>`, the
   * digest the sha256 of the signed file as it came (the UTF-8 text kept in `path`), all 64
   * lowercase hex characters. Another file arriving under the same version has another entry.
   */
  entry: string;
  /** What `rails.accept` does for this file now: see {@link RailsPendingAccept}. */
  accept: RailsPendingAccept;
  /**
   * The same in words, the owner's step first, as the hold of this file words it: no command, no
   * JSON.
   */
  accept_why: string;
}

/**
 * What `rails.accept` does for a held rails update now (an entry names the one
 * file it accepts by its digest):
 *
 * - `none`: no entry names this id and version; listing `entry` accepts this file.
 * - `listed`: `entry` is listed, and the wallet applies this file the next time it fetches it.
 * - `not_this_file`: an entry for this id and version is listed, naming another file's digest: it
 *   applies nothing to this one, and listing `entry` accepts this file.
 */
export type RailsPendingAccept = 'none' | 'listed' | 'not_this_file';

/**
 * Where one wallet's key is, as `status` lists it for every wallet in the vault
 * and every `<name>.key` an earlier version left that could not be sealed.
 */
export interface KeyCopiesLine {
  wallet: string;
  /** Null for a `.key` that could not be read. */
  address: string | null;
  /** The vault file that seals it here, or null when it is not sealed. */
  sealed: string | null;
  /**
   * A plaintext copy on disk: the migrated `<name>.key` kept beside the vault, or the source an
   * import kept; null when none is known to be there.
   */
  plaintext: string | null;
  /** The latest `wallet export` on record, or null. */
  exported: { path: string; at: string; present: boolean } | null;
  /** Why a `.key` could not be read or sealed (it is kept as it was); null otherwise. */
  unread: string | null;
  /** The same in one sentence; with none of the above, that no other copy exists. */
  says: string;
}

export interface StatusAnswer {
  ok: true;
  /** `AGENTPAY_HOME`: the vault, the unlock file, the policy and the rails are under it. */
  home: string;
  wallets: StatusWallet[];
  /**
   * When `AGENTPAY_SOLANA_RPC_URL` is set: that it serves every Solana chain (the policy's
   * `solana.rpc` is not read), and which chain it answered it serves. Null when it is not set.
   */
  rpc_note: string | null;
  /** Which RPC each kind of read uses, per Solana chain. */
  rpc_reads: RpcReadsLine[];
  /**
   * Said once when the owner's RPC is a public endpoint on a chain: that the owner-only reads go
   * there, the wallet's address with them when a cap is checked, and the policy field that names
   * another. Null otherwise.
   */
  owner_rpc_note: string | null;
  caps: CapsLine & {
    /** USDC base units left of the rolling 24 h, or null with no daily limit. */
    left_today_usdc: string | null;
    /** `solana.self_fee_lamports_per_day`, or null: no daily limit on self-paid fees. */
    self_fee_lamports_per_day: string | null;
    /** Lamports left of it over the rolling 24 h, or null with no such limit. */
    self_fee_left_lamports: string | null;
    /** The most lamports one transaction may take from the wallet (`solana.sol_cap_lamports`). */
    sol_cap_lamports: string;
    /** Lamports a day the wallet may pay beyond network fees (`solana.sol_per_day_lamports`). */
    sol_per_day_lamports: string;
    /** Lamports left of the rolling 24 h's cap on SOL paid beyond network fees. */
    sol_left_lamports: string;
    /**
     * Caps on mints other than the chain's USDC (`solana.mint_caps`), by CAIP-2 chain then mint,
     * base units as decimal strings; every other mint is held for the owner.
     */
    mint_caps: Record<string, Record<string, { per_tx: string; per_day: string }>>;
  };
  rails: RailsEntry[];
  policy_path: string;
  /**
   * On the balance-bound tiers: that the real limits are a near-empty wallet and payouts pinned to
   * the owner, since the policy, the ledger and the unlock secret are in the agent's reach.
   */
  note: string | null;
  /** Where each wallet's key is, every wallet in the vault. */
  key_copies: KeyCopiesLine[];
  /** Why `key_copies` could not list the vault's wallets, when it could not. */
  key_copies_error?: string;
  /**
   * The delegate allowance the policy names, with what it lets the Solana wallet in use move now
   * as the chain has it; null when the policy names none. The wallet service answers it on every
   * `status` (absent only from a status made without the service).
   */
  allowance?: AllowanceLine | null;
}

/**
 * The policy's `allowance` as the chain has it now: the owner's token account this wallet
 * pays x402 from as its SPL delegate. Amounts are base units of the mint, as decimal strings; what
 * is left is the chain's delegated amount, never a figure the policy keeps.
 */
export interface AllowanceLine {
  owner: string;
  mint: string;
  token_account: string;
  /** The Solana chain whose USDC the mint is (CAIP-2), or null when it is no chain's USDC. */
  chain: string | null;
  /** The Solana wallet in use, the delegate the approve must name; null with none in use. */
  delegate: string | null;
  /** Whether a payment can draw on it now: the account is the allowance, delegating to `delegate`. */
  usable: boolean;
  /** Base units the delegate may still move (the account's delegated amount); null unread. */
  delegated_amount: string | null;
  /** Base units the account holds; null unread. */
  balance: string | null;
  /** The smaller of the two: the most one payment may draw now; "0" when it is not usable. */
  spendable: string;
  /** Why it is not usable or could not be read; null when it is usable. */
  why: string | null;
}

/** `allowance show`: the policy's allowance as `status` reads it. */
export interface AllowanceShowAnswer {
  ok: true;
  /** The policy file that names it (the signer's own, over its socket). */
  policy_path: string;
  /** Null when the policy names no allowance. */
  allowance: AllowanceLine | null;
}

/** `allowance request --owner A --amount N [--chain C] [--wallet W]`. */
export interface AllowanceRequestInput {
  /** The owner whose token account the approve is on: its fee payer and only signer. */
  owner: string;
  /** Decimal USDC the owner lets this wallet move (`2`, `0.5`). */
  amount: string;
  /** CAIP-2, or the bare `solana` (mainnet); default `solana`. */
  chain?: string;
  /** The Solana wallet to approve, by name or address; default the one in use. */
  wallet?: string;
}

/**
 * The owner's `ApproveChecked`, unsigned, for the owner to sign and send in the owner's own
 * wallet. Nothing here signs it: this wallet is named only as the delegate.
 */
export interface AllowanceRequestAnswer {
  ok: true;
  /** CAIP-2. */
  chain: string;
  /** The wallet's name and the address to approve: the delegate. */
  wallet: string;
  delegate: string;
  /** Who signs: the owner, the approve's fee payer and only signer. */
  owner: string;
  mint: string;
  /** The owner's token account the delegation is on. */
  token_account: string;
  /** Base units of the mint. */
  amount: string;
  decimals: number;
  /** The version-0 transaction as a base64 wire, every signature slot empty. */
  transaction: string;
  encoding: 'base64';
  /** The transaction's lifetime: the owner signs and sends it before this blockhash lapses. */
  blockhash: string;
  last_valid_block_height: string;
  /** The policy field the owner records once the approve lands, and its value. */
  policy_field: 'allowance';
  allowance: { owner: string; mint: string; token_account: string };
  /** What happens next and what the allowance cannot do, in prose. */
  note: string;
}

export interface RailsAddAnswer extends RailsEntry {
  ok: true;
  /** `pinned`: a first add; `updated`: a newer file applied; `unchanged`: the same file again. */
  applied: 'pinned' | 'updated' | 'unchanged';
}

export interface RailsListAnswer {
  ok: true;
  rails: RailsEntry[];
}

/** One payment `pay` sent. */
export interface PaymentLine {
  /** The x402 payment-identifier it carries. */
  payment_id: string;
  scheme: string;
  /** CAIP-2. */
  network: string;
  /** USDC units. */
  amount: string;
  /**
   * What paid it: `own`, the wallet's own token account; `allowance`, the owner's token account
   * the policy's `allowance` names, drawn as its delegate (only when its own USDC was short).
   */
  source: PaySource;
  /** With `source: 'allowance'`: the owner whose account paid. */
  allowance_owner?: string;
}

/** Where a payment came from. */
export type PaySource = 'own' | 'allowance';

/** What the payee answered the request `pay` sent. */
export interface PayAnswer {
  ok: true;
  /**
   * The payee's HTTP status. A 402 here asked for no payment this wallet could read; a paid
   * request the payee answers with a 402 is the failure `payee_refused` instead.
   */
  status: number;
  status_text: string;
  headers: Record<string, string>;
  /**
   * UTF-8 for a textual content type (its control characters other than tab, CR and LF replaced
   * by U+FFFD), else base64. Read for as long as it keeps arriving, with no deadline on the whole:
   * only up to `MAX_BODY_BYTES`, and only while no 30 s pass without a byte.
   */
  body: string;
  body_encoding: 'utf8' | 'base64';
  /**
   * Present when the body was cut: the length the payee declared where it covers what was read,
   * else, for a body cut at its size, the bytes pulled before the read stopped (a lower bound); a
   * body cut by a silence that declared no length has none.
   */
  body_bytes?: number;
  /** Present when the body was cut, with `truncated_by` saying what cut it. */
  truncated?: true;
  /**
   * With `truncated`: what cut the body. `size`: it passed `MAX_BODY_BYTES`, and the rest was
   * never pulled. `idle`: no byte arrived for 30 s, and `body` is what had arrived by then.
   */
  truncated_by?: 'size' | 'idle';
  /** The payments the payee took. */
  paid: PaymentLine[];
  /**
   * Payments the payee answered with a 402 before it took another: still counted, since it may yet
   * settle them.
   */
  unsettled: PaymentLine[];
}

/**
 * A refusal a payee's relay answered, as it answered it: the relay's HTTP status, its code and its
 * own sentence (`detail`, cut to 300 characters and its control characters replaced; absent when
 * it gave none). The relay's words, carried as data exactly as a paid `body` is the payee's: they
 * are never the wallet's `why` and pick no verdict, exit or rule.
 */
export interface PeerLine {
  status: number;
  code: string;
  detail?: string;
}

/** `pay`'s failure line: the contract's, and `peer` when a payee's relay refused the payment. */
export type PayFailureAnswer = FailureAnswer & { peer?: PeerLine };

/** The most characters of a relay's code `peer` carries, its ellipsis aside. */
export const PEER_LINE_CODE_MAX_CHARS = 64;

/**
 * The most characters of a relay's sentence `peer` carries, its ellipsis aside: the SDK's own cut
 * (its `PEER_DETAIL_MAX_CHARS`), written here since the modules that read this one never load the
 * SDK.
 */
export const PEER_LINE_DETAIL_MAX_CHARS = 300;

/** A text of a peer's as `peer` carries it: on one line, no control character, cut to `max`. */
const peerText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max + 1)
    .regex(/^\P{Cc}*$/u);

/** `peer` as a reader holds it: an HTTP status, a code, and the relay's sentence when it gave one. */
export const PeerLineSchema: z.ZodType<PeerLine> = z.strictObject({
  status: z.number().int().min(100).max(599),
  code: peerText(PEER_LINE_CODE_MAX_CHARS),
  detail: peerText(PEER_LINE_DETAIL_MAX_CHARS).optional(),
});

/**
 * `pay`'s failure line as a reader holds it: the signer contract's failure line exactly
 * (`FailureAnswerSchema`, strict), and beside it, for `pay` only, an optional `peer` that
 * `PeerLineSchema` reads. The contract's line itself does not change: a signer verb's failure
 * line with a `peer` is still no line of the contract. The line is answered as given.
 */
export const PayFailureAnswerSchema: z.ZodType<PayFailureAnswer> = z.custom<PayFailureAnswer>(
  (value) => {
    if (typeof value !== 'object' || value === null) return false;
    const { peer, ...line } = value as Record<string, unknown>;
    if (!FailureAnswerSchema.safeParse(line).success) return false;
    return !Object.hasOwn(value, 'peer') || PeerLineSchema.safeParse(peer).success;
  },
  { message: "not pay's failure line: the contract's, with at most a peer beside it" },
);

/**
 * Where a send stands: `settled` (the relay's receipt; the wallet read no chain), `confirmed` or
 * `finalized` (a self-paid send seen at that commitment), `failed` (it landed with an error: the
 * fee was paid, no USDC moved), `expired` (its blockhash lapsed and the chain does not hold it: it
 * never lands) or `pending` (sent, its landing not seen yet: `why` says what resolves it; it is
 * never signed again).
 */
export type SendStatus = 'settled' | 'confirmed' | 'finalized' | 'failed' | 'expired' | 'pending';

export interface SendAnswer {
  ok: true;
  status: SendStatus;
  /** CAIP-2. */
  chain: string;
  /** The transaction's id: the fee payer's signature. */
  signature: string;
  /** The wallet that signed. */
  signer: string;
  to: string;
  mint: string;
  /** USDC units the recipient gets. */
  amount: string;
  /** USDC units of the relay's fee leg; "0" when the wallet paid its own fee. */
  fee: string;
  /** The relay origin, or null when the wallet paid its own fee. */
  relay: string | null;
  fee_payer: string;
  /** The relay's payment id (the send's memo), or null. */
  payment_id: string | null;
  message_sha256: string;
  effects: EffectsLine;
  /** For `pending`, `failed` and `expired`: what happened and what resolves it. */
  why: string | null;
  tier: Tier;
  hijack_bound: HijackBound;
}

/** `approvals list`: every record under `<AGENTPAY_HOME>/approvals/`, oldest first. */
export interface ApprovalsListAnswer {
  ok: true;
  approvals: ApprovalEntry[];
}

/** What `approvals approve` and `approvals deny` answer: the record as it is now. */
export interface ApprovalAnswer {
  ok: true;
  approval: ApprovalEntry;
}

// ---------------------------------------------------------------------------------------------
// The service

/** A method's answer: its success line, or the contract's failure line. */
export type Outcome<T> = T | FailureAnswer;

export interface WalletService {
  /** Never unlocks. */
  address(input: AddressInput): Promise<Outcome<AddressAnswer>>;
  /** Judges the text, then unlocks and signs the bytes exactly as given. */
  signMessage(input: SignMessageInput): Promise<Outcome<SignMessageAnswer>>;
  /** Gate, then the window, then unlock; fills only this wallet's slot. */
  signTransaction(input: SignTransactionInput): Promise<Outcome<SignTransactionAnswer>>;
  /** Never prompts, never prints key material; writes the default policy when there is none. */
  walletNew(input: WalletNewInput): Promise<Outcome<WalletNewAnswer>>;
  walletImport(input: WalletImportInput): Promise<Outcome<WalletImportAnswer>>;
  walletDiscover(input?: WalletDiscoverInput): Promise<Outcome<WalletDiscoverAnswer>>;
  /** Without unlocking. */
  walletList(): Promise<Outcome<WalletListAnswer>>;
  walletUse(input: WalletUseInput): Promise<Outcome<WalletUseAnswer>>;
  /**
   * The one way a key leaves the vault: needs a terminal and the address typed
   * back; writes a new 0600 file outside any git worktree. The CLI's verb only, never an MCP tool.
   */
  walletExport(input: WalletExportInput): Promise<Outcome<WalletExportAnswer>>;
  /** An unreachable RPC never fails it. */
  status(): Promise<Outcome<StatusAnswer>>;
  policyShow(): Promise<Outcome<PolicyShowAnswer>>;
  railsAdd(input: RailsAddInput): Promise<Outcome<RailsAddAnswer>>;
  railsList(input?: RailsListInput): Promise<Outcome<RailsListAnswer>>;
  /**
   * One request that pays its 402 within `maxPrice` and the caps: every Solana payment passes the
   * gate with its quote bound and counts once in the spend window. A payment that fails says what
   * happened: `insufficient_funds`, `no_payable_offer`, `payee_unreachable` or
   * `payee_refused`; `usage` is only for the caller's own arguments. A refusal a payee's relay
   * answered carries `peer`, the relay's own words as data.
   */
  pay(input: PayInput): Promise<PayAnswer | PayFailureAnswer>;
  /**
   * USDC to a payout wallet or a `send_to` entry (else exit 5), self-paid with SOL inside the
   * self-fee allowance, or through a pinned relay (else exit 4 `relay_required`). Too little USDC,
   * or too little SOL for a self-paid fee, is exit 4 `insufficient_funds`.
   */
  send(input: SendInput): Promise<Outcome<SendAnswer>>;
  /**
   * Whether a file under the paths holds a key the vault holds: files and
   * addresses only, never the key or where it is. Clean or not is `ok: true`; a path that is not
   * there, a file it cannot read or one over the size cap is refused, never passed over.
   */
  scan(input: ScanInput): Promise<Outcome<ScanAnswer>>;
  /** The held, approved and denied intents, with what each is now. Changes nothing. */
  approvalsList(): Promise<Outcome<ApprovalsListAnswer>>;
  /**
   * The wallet owner approves a held intent: only with `confirm` at an interactive
   * terminal and the id typed back, else exit 2. The CLI's verb only, never an MCP tool.
   */
  approvalsApprove(input: ApprovalsApproveInput): Promise<Outcome<ApprovalAnswer>>;
  /** Denies a held intent: it never passes, and the same intent held again answers its id. */
  approvalsDeny(input: ApprovalsDenyInput): Promise<Outcome<ApprovalAnswer>>;
  /**
   * Removes the plaintext copy of a wallet's key on record: the owner's act,
   * needing a terminal and the address typed back, as `walletExport` does. The CLI's verb only,
   * never an MCP tool; no answer tells its reader to run it.
   */
  walletRetireSource(input: WalletRetireSourceInput): Promise<Outcome<WalletRetireSourceAnswer>>;
}
