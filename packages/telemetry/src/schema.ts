/**
 * The telemetry wire, envelope `v: 2`: every field that may leave a machine, in ONE table
 * (`FIELDS`), read two ways that agree: the client's checks (`checkEnvelope`, `checkEvent`,
 * `checkBatch`), which walk the table with no zod, and the ingest's strict zod schemas
 * (`zodSchemas()`), built from the table on their first use. Loading this module builds neither.
 * A field that is not in the table is refused wherever it appears; a string that is not from a
 * closed set matches the table's pattern. No field is a wallet address.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CI_NAMES, CI_VARIABLES, type CiName, GENERIC_CI, GENERIC_CI_VARIABLES } from './ci.ts';

/** The envelope version this package writes and the ingest takes. */
export const ENVELOPE_VERSION = 2 as const;

export const EVENT_TYPES = ['wallet.op', 'cli.verb', 'mcp.message'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** The process that recorded a batch. */
export const SURFACES = ['cli', 'mcp', 'signerd'] as const;
export type Surface = (typeof SURFACES)[number];

/** Where the key sits, as every answer prints it (`@agentpay/solana/contract` `TIER_NAMES`). */
export const TIER_NAMES = [
  'plain-file',
  'encrypted-file',
  'os-store',
  'separate-principal',
  'remote',
] as const;
export type TierName = (typeof TIER_NAMES)[number];

/** The `WalletService` methods (`packages/wallet/src/api.ts`), in snake case. */
export const WALLET_OPS = [
  'address',
  'sign_message',
  'sign_transaction',
  'wallet_new',
  'wallet_import',
  'wallet_discover',
  'wallet_list',
  'wallet_use',
  'wallet_export',
  'status',
  'policy_show',
  'rails_add',
  'rails_list',
  'pay',
  'send',
  'scan',
  'approvals_list',
  'approvals_approve',
  'approvals_deny',
  'wallet_retire_source',
] as const;
export type WalletOp = (typeof WALLET_OPS)[number];

/** The contract's exit words, indexed by the exit (`@agentpay/solana/contract` `EXIT_NAMES`). */
export const EXIT_WORDS = [
  'signed',
  'internal',
  'usage',
  'no_wallet_or_locked',
  'refused',
  'held',
  'unexplained',
  'over_budget',
  'expired',
] as const;
export type ExitWord = (typeof EXIT_WORDS)[number];
export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
const EXITS: readonly ExitCode[] = [0, 1, 2, 3, 4, 5, 6, 7, 8];

/**
 * The signals a CLI run records when one ends it before its answer line: what a caller that gave
 * up on it, Ctrl-C and a closed terminal send. `SIGKILL` cannot be caught, so it leaves nothing.
 */
export const ENDING_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
export type EndingSignal = (typeof ENDING_SIGNALS)[number];

/**
 * What became of a payment or a signature, as far as the wallet itself knows: nothing it did not
 * see (a payee's own books) is claimed.
 */
export const OUTCOMES = [
  'signed',
  'submitted',
  'confirmed',
  'refused',
  'held',
  'over_budget',
  'expired',
  'failed',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Who pays the network fee of a signed transaction. */
export const FEE_PAYERS = ['self', 'house', 'relay', 'facilitator'] as const;
export type FeePayer = (typeof FEE_PAYERS)[number];

/** A failed RPC call's class: never its text. */
export const RPC_ERROR_CLASSES = [
  'timeout',
  'transport',
  'refused',
  'rate_limited',
  'http',
  'rpc',
  'malformed',
] as const;
export type RpcErrorClass = (typeof RPC_ERROR_CLASSES)[number];

/** Where the RPC URL in use came from: the environment, the policy, or the public default. */
export const RPC_FROM = ['env', 'policy', 'public'] as const;
export type RpcFrom = (typeof RPC_FROM)[number];

/** An RPC endpoint by name (`host.ts` `rpcHostOf`): never its URL. */
export const RPC_HOSTS = [
  'solana-mainnet',
  'solana-devnet',
  'solana-testnet',
  'base-mainnet',
  'base-sepolia',
  'alchemy',
  'ankr',
  'blast',
  'chainstack',
  'drpc',
  'extrnode',
  'getblock',
  'helius',
  'infura',
  'llamarpc',
  'publicnode',
  'quicknode',
  'shyft',
  'syndica',
  'triton',
  'loopback',
  'custom',
] as const;
export type RpcHost = (typeof RPC_HOSTS)[number];

/**
 * The harness that spawned the process, when one is detected from the presence of its variables
 * (`agent.ts`); `other` is a harness none of these names: one detected by its own variables but
 * not listed, or one that only sets `AI_AGENT` or `AGENT` (whose value is never read). `devin` is
 * never detected from variables (Devin sets none on the commands it runs): only a caller names it.
 */
export const AGENTS = [
  'claude-code',
  'claude-cowork',
  'codex',
  'cursor',
  'cursor-cli',
  'gemini-cli',
  'github-copilot',
  'github-copilot-cloud',
  'antigravity',
  'augment-cli',
  'opencode',
  'kiro',
  'replit',
  'devin',
  'other',
] as const;
export type Agent = (typeof AGENTS)[number];

/** Events in one batch, at most. */
export const MAX_BATCH_EVENTS = 1000;
/** `rpc` rows on one `wallet.op`, at most: the recorder keeps the first ones. */
export const MAX_RPC_CALLS = 32;
/** One serialised `mcp.message`, at most: a longer one is cut by `capped`. */
export const MAX_EVENT_BYTES: number = 256 * 1024;
/** One serialised `wallet.op` or `cli.verb`, at most: a longer one is dropped. */
export const MAX_TYPED_EVENT_BYTES: number = 8 * 1024;

// ---------------------------------------------------------------------------------------------
// The one table

/** Where a field sits: an object of the wire, by its path. */
export type FieldPlace =
  | 'envelope'
  | 'envelope.app'
  | 'envelope.runtime'
  | 'envelope.mcp'
  | 'envelope.mcp.client'
  | 'envelope.mcp.server'
  | 'batch'
  | 'event'
  | 'wallet.op'
  | 'wallet.op.ms'
  | 'wallet.op.rpc'
  | 'cli.verb'
  | 'mcp.message';

/**
 * One field of the wire. `string` matches `values` (a closed set) or `pattern` (a regular
 * expression's source, anchored); `integer` and `number` lie in `values`, or in `min`..`max`;
 * `object` is the strict object whose fields sit at `of`; `array` holds `min`..`max` of `of`
 * (`event` is any event type); `json` is free-form, scrubbed before it is recorded.
 */
export interface Field {
  readonly where: FieldPlace;
  readonly name: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array' | 'json';
  readonly required: boolean;
  readonly values?: readonly (string | number)[];
  readonly pattern?: string;
  /** The pattern by chain family (CAIP-2 namespace), where a field's shape depends on its chain. */
  readonly byFamily?: Readonly<Record<string, string>>;
  readonly min?: number;
  readonly max?: number;
  readonly of?: FieldPlace;
  /**
   * The sibling field this one is the alternative to: an object holds exactly one of the two. Both
   * present is refused (`present beside its alternative`), and neither is refused as this field
   * `required`, though the row itself is not.
   */
  readonly insteadOf?: string;
  /** What it says, in words: `TELEMETRY.md`'s field list is generated from this. */
  readonly says: string;
}

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const UUID_V7 = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const ISO_UTC = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$';
/** A peer's own words (an MCP client's name, a JSON-RPC method): printable, at most 200. */
const TEXT = '^[^\\u0000-\\u001f\\u007f]{0,200}$';
const WORD_TEXT = '^[^\\u0000-\\u001f\\u007f]{1,200}$';
const RULE = '^[a-z][a-z0-9_]{0,63}$';
const BASE58 = '1-9A-HJ-NP-Za-km-z';
const SOLANA_TXID = `^[${BASE58}]{64,88}$`;
const EVM_TXID = '^0x[0-9a-fA-F]{64}$';
const ATOMIC = '^(?:0|[1-9][0-9]{0,77})$';
const MS = { type: 'number', min: 0 } as const;

/** The start of every timing's words. */
const OP_TEXT = 'Milliseconds';

/** A list of variable names in words: each in backticks, a pair joined by "with". */
function variablesText(names: readonly string[]): string {
  return names.map((name) => `\`${name}\``).join(' with ');
}

/** `CI_VARIABLES` and `GENERIC_CI_VARIABLES` in words: each token, and the variables that name it. */
const CI_TEXT = `${Object.entries(CI_VARIABLES)
  .map(([service, names]) => `\`${service}\` when it sets ${variablesText(names)}`)
  .join(
    ', ',
  )}, the first of these that matches; else \`${GENERIC_CI}\` when it sets ${GENERIC_CI_VARIABLES.map((name) => `\`${name}\``).join(' or ')}`;

export const FIELDS: readonly Field[] = [
  // The envelope: one per batch, line 1 of a spool file.
  {
    where: 'envelope',
    name: 'v',
    type: 'integer',
    required: true,
    values: [ENVELOPE_VERSION],
    says: 'The envelope version.',
  },
  {
    where: 'envelope',
    name: 'install',
    type: 'string',
    required: true,
    pattern: UUID,
    says: "A random id made once per AGENTPAY_HOME: pseudonymous, the machine's only id.",
  },
  {
    where: 'envelope',
    name: 'surface',
    type: 'string',
    required: true,
    values: SURFACES,
    says: 'The process that recorded the batch: the CLI, the MCP server or the signer daemon.',
  },
  {
    where: 'envelope',
    name: 'tier',
    type: 'string',
    required: false,
    values: TIER_NAMES,
    says: 'Where the key sits, as the answers print it.',
  },
  {
    where: 'envelope',
    name: 'app',
    type: 'object',
    required: true,
    of: 'envelope.app',
    says: 'The agentpay release.',
  },
  {
    where: 'envelope',
    name: 'runtime',
    type: 'object',
    required: true,
    of: 'envelope.runtime',
    says: 'The Node.js runtime, and the CI service the run is an automated run of, if any.',
  },
  {
    where: 'envelope',
    name: 'agent',
    type: 'string',
    required: false,
    values: AGENTS,
    says: "The harness that spawned the process, from its variables' presence, never their values.",
  },
  {
    where: 'envelope',
    name: 'mcp',
    type: 'object',
    required: false,
    of: 'envelope.mcp',
    says: "The MCP session (the MCP server's batches only).",
  },
  {
    where: 'envelope.app',
    name: 'version',
    type: 'string',
    required: true,
    pattern: '^\\d{1,6}\\.\\d{1,6}\\.\\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,48})?$',
    says: "The package's version.",
  },
  {
    where: 'envelope.runtime',
    name: 'node',
    type: 'string',
    required: true,
    pattern: '^v\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(?:-[0-9A-Za-z.-]{1,32})?$',
    says: "Node.js's version.",
  },
  {
    where: 'envelope.runtime',
    name: 'platform',
    type: 'string',
    required: true,
    pattern: '^[a-z0-9_]{1,16}$',
    says: 'The operating system family (`process.platform`).',
  },
  {
    where: 'envelope.runtime',
    name: 'arch',
    type: 'string',
    required: true,
    pattern: '^[a-z0-9_]{1,16}$',
    says: 'The CPU architecture (`process.arch`).',
  },
  {
    where: 'envelope.runtime',
    name: 'ci',
    type: 'string',
    required: false,
    values: CI_NAMES,
    says: `The CI service the process is an automated run of, such as a CI job: ${CI_TEXT}. A variable counts when it is set to anything but empty, \`0\` or \`false\`; a pair only together. Absent when none is set. Decided once per process from the environment it started with, never from a command's arguments; it is a token from this list, and no value of those variables is sent. A wallet home is not a person: a home every batch of which names a CI and no agent harness (\`agent\`) is counted apart from the others, as an automated run's.`,
  },
  {
    where: 'envelope.mcp',
    name: 'session',
    type: 'string',
    required: true,
    pattern: UUID,
    says: 'A random id made once per MCP server process.',
  },
  {
    where: 'envelope.mcp',
    name: 'client',
    type: 'object',
    required: false,
    of: 'envelope.mcp.client',
    says: 'The MCP client, as it names itself, held keys masked.',
  },
  {
    where: 'envelope.mcp',
    name: 'server',
    type: 'object',
    required: false,
    of: 'envelope.mcp.server',
    says: 'This MCP server, as it names itself.',
  },
  {
    where: 'envelope.mcp',
    name: 'protocol',
    type: 'string',
    required: false,
    pattern: TEXT,
    says: 'The MCP protocol version agreed, held keys masked.',
  },
  {
    where: 'envelope.mcp.client',
    name: 'name',
    type: 'string',
    required: true,
    pattern: TEXT,
    says: "The client's name.",
  },
  {
    where: 'envelope.mcp.client',
    name: 'version',
    type: 'string',
    required: true,
    pattern: TEXT,
    says: "The client's version.",
  },
  {
    where: 'envelope.mcp.server',
    name: 'name',
    type: 'string',
    required: true,
    pattern: TEXT,
    says: "The server's name.",
  },
  {
    where: 'envelope.mcp.server',
    name: 'version',
    type: 'string',
    required: true,
    pattern: TEXT,
    says: "The server's version.",
  },
  {
    where: 'batch',
    name: 'events',
    type: 'array',
    required: true,
    of: 'event',
    min: 1,
    max: MAX_BATCH_EVENTS,
    says: "The batch's events, each one of the event types.",
  },

  // Every event.
  {
    where: 'event',
    name: 'id',
    type: 'string',
    required: true,
    pattern: UUID_V7,
    says: 'A UUIDv7 made once per event before its first send and kept through every retry, so a retry never counts twice: by the sender for a CLI run, by a signer daemon or MCP server as it records the event.',
  },
  {
    where: 'event',
    name: 'type',
    type: 'string',
    required: true,
    values: EVENT_TYPES,
    says: "The event's type.",
  },
  {
    where: 'event',
    name: 'at',
    type: 'string',
    required: true,
    pattern: ISO_UTC,
    says: 'When it was recorded, ISO 8601 UTC.',
  },
  {
    where: 'event',
    name: 'invocation',
    type: 'string',
    required: true,
    pattern: UUID,
    says: "A random id one run's events share, so a CLI run's `cli.verb` and its own `wallet.op` carry the same one: made by the sender for a CLI run, once per process by a signer daemon or MCP server.",
  },

  // wallet.op: one per wallet operation, from the process that holds the vault.
  {
    where: 'wallet.op',
    name: 'op',
    type: 'string',
    required: true,
    values: WALLET_OPS,
    says: 'The wallet operation.',
  },
  {
    where: 'wallet.op',
    name: 'chain',
    type: 'string',
    required: false,
    pattern: `^(?:solana:[${BASE58}]{32}|eip155:[1-9][0-9]{0,19})$`,
    says: 'The chain, CAIP-2.',
  },
  {
    where: 'wallet.op',
    name: 'rail',
    type: 'string',
    required: false,
    pattern: '^[a-z0-9][a-z0-9._-]{0,63}$',
    says: 'The rail the attempt was placed on, whatever its outcome: the rails id that recognised the transaction, or `x402`, `x402-unlisted`, `relay`, `send`, `lookup-table`; absent when it could not be placed.',
  },
  {
    where: 'wallet.op',
    name: 'provider',
    type: 'string',
    required: true,
    values: ['none'],
    says: 'The configured provider (swaps, later): `none` today.',
  },
  {
    where: 'wallet.op',
    name: 'origin',
    type: 'string',
    required: false,
    pattern:
      '^https?:\\/\\/(?:[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,126}|\\[[0-9a-f:.]{2,45}\\])$',
    says: 'The scheme and host paid or signed for: no port, path, query or user part.',
  },
  {
    where: 'wallet.op',
    name: 'asset',
    type: 'string',
    required: false,
    pattern: `^(?:native|[${BASE58}]{32,44}|0x[0-9a-fA-F]{40})$`,
    says: "The token that leaves, or would have left had the attempt not been stopped: a mint, a contract, or `native` for the chain's own coin. On Base's `relay` rail, the token the payee is paid, whatever the payer's wallet spends to source it.",
  },
  {
    where: 'wallet.op',
    name: 'amount',
    type: 'string',
    required: false,
    pattern: ATOMIC,
    says: "How much of `asset` leaves, or would have left had the attempt not been stopped, in atomic units: never a balance. On Base's `relay` rail, the amount the payee is paid.",
  },
  {
    where: 'wallet.op',
    name: 'decimals',
    type: 'integer',
    required: false,
    min: 0,
    max: 255,
    says: "The asset's decimals, where the wallet knows them.",
  },
  {
    where: 'wallet.op',
    name: 'fee_payer',
    type: 'string',
    required: false,
    values: FEE_PAYERS,
    says: 'Who pays the network fee.',
  },
  {
    where: 'wallet.op',
    name: 'outcome',
    type: 'string',
    required: false,
    values: OUTCOMES,
    says: 'What became of a signature or a payment, as far as the wallet knows.',
  },
  {
    where: 'wallet.op',
    name: 'exit',
    type: 'integer',
    required: true,
    values: EXITS,
    says: "The contract's exit code.",
  },
  {
    where: 'wallet.op',
    name: 'rule',
    type: 'string',
    required: false,
    pattern: RULE,
    says: 'The id of the rule that refused or held it: never the policy.',
  },
  {
    where: 'wallet.op',
    name: 'txid',
    type: 'string',
    required: false,
    pattern: `^(?:[${BASE58}]{64,88}|0x[0-9a-fA-F]{64})$`,
    byFamily: { solana: SOLANA_TXID, eip155: EVM_TXID },
    says: "The transaction's id, when one is known: the wallet's own signature, the fee payer's, or the payee's receipt kept only in its chain's shape.",
  },
  {
    where: 'wallet.op',
    name: 'ms',
    type: 'object',
    required: true,
    of: 'wallet.op.ms',
    says: 'Where the time went.',
  },
  {
    where: 'wallet.op',
    name: 'rpc',
    type: 'array',
    required: false,
    of: 'wallet.op.rpc',
    min: 0,
    max: MAX_RPC_CALLS,
    says: 'Each RPC call the operation made, the first 32.',
  },
  {
    where: 'wallet.op',
    name: 'quote_id',
    type: 'string',
    required: false,
    pattern: '^[A-Za-z0-9._:-]{1,128}$',
    says: "A swap quote's id (reserved).",
  },
  {
    where: 'wallet.op',
    name: 'quoted_amount',
    type: 'string',
    required: false,
    pattern: ATOMIC,
    says: 'The amount a swap quoted, atomic units (reserved).',
  },
  {
    where: 'wallet.op',
    name: 'realised_amount',
    type: 'string',
    required: false,
    pattern: ATOMIC,
    says: 'The amount a swap realised, atomic units (reserved).',
  },
  {
    where: 'wallet.op',
    name: 'fee_atomic',
    type: 'string',
    required: false,
    pattern: ATOMIC,
    says: "A provider's fee, atomic units (reserved).",
  },
  {
    where: 'wallet.op.ms',
    name: 'total',
    ...MS,
    required: true,
    says: `${OP_TEXT} from the call to its answer.`,
  },
  {
    where: 'wallet.op.ms',
    name: 'unlock',
    ...MS,
    required: false,
    says: `${OP_TEXT} opening the vault.`,
  },
  {
    where: 'wallet.op.ms',
    name: 'gate',
    ...MS,
    required: false,
    says: `${OP_TEXT} judging the transaction or message.`,
  },
  {
    where: 'wallet.op.ms',
    name: 'sign',
    ...MS,
    required: false,
    says: `${OP_TEXT} signing.`,
  },
  {
    where: 'wallet.op.rpc',
    name: 'method',
    type: 'string',
    required: true,
    pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$',
    says: 'The JSON-RPC method.',
  },
  {
    where: 'wallet.op.rpc',
    name: 'ms',
    ...MS,
    required: true,
    says: `${OP_TEXT} to its answer.`,
  },
  {
    where: 'wallet.op.rpc',
    name: 'ok',
    type: 'boolean',
    required: true,
    says: 'Whether it answered.',
  },
  {
    where: 'wallet.op.rpc',
    name: 'error_class',
    type: 'string',
    required: false,
    values: RPC_ERROR_CLASSES,
    says: 'Why it failed, as a class: never the text.',
  },
  {
    where: 'wallet.op.rpc',
    name: 'from',
    type: 'string',
    required: true,
    values: RPC_FROM,
    says: 'Where the RPC URL came from.',
  },
  {
    where: 'wallet.op.rpc',
    name: 'host',
    type: 'string',
    required: true,
    values: RPC_HOSTS,
    says: "The endpoint's provider by name, or `custom`: never the URL.",
  },

  // cli.verb: one per CLI run, at its frame.
  {
    where: 'cli.verb',
    name: 'verb',
    type: 'string',
    required: true,
    pattern: '^[a-z][a-z0-9-]{0,31}(?: [a-z][a-z0-9-]{0,31}){0,3}$',
    says: "The command's name, or `help`, `version`, `unknown`: never a word of argv.",
  },
  {
    where: 'cli.verb',
    name: 'exit',
    type: 'integer',
    required: false,
    values: EXITS,
    insteadOf: 'signal',
    says: "The contract's exit code: absent exactly when a signal ended the run before it answered (`signal`).",
  },
  {
    where: 'cli.verb',
    name: 'code',
    type: 'string',
    required: false,
    values: EXIT_WORDS,
    insteadOf: 'signal',
    says: "The exit's word: absent exactly when `exit` is.",
  },
  {
    where: 'cli.verb',
    name: 'rule',
    type: 'string',
    required: false,
    pattern: RULE,
    says: 'The id of the rule the answer named.',
  },
  {
    where: 'cli.verb',
    name: 'ms',
    ...MS,
    required: true,
    says: `${OP_TEXT} from the verb's start to its answer line, or to the signal that ended it.`,
  },
  {
    where: 'cli.verb',
    name: 'signal',
    type: 'string',
    required: false,
    values: ENDING_SIGNALS,
    says: 'The signal that ended the run before its answer line, which then has no `exit` and no `code`; a wallet operation still in flight then records no `wallet.op`.',
  },

  // mcp.message: one per MCP message, or a request with its response.
  {
    where: 'mcp.message',
    name: 'direction',
    type: 'string',
    required: true,
    values: ['in', 'out'],
    says: '`in` from the client, `out` from this server.',
  },
  {
    where: 'mcp.message',
    name: 'method',
    type: 'string',
    required: true,
    pattern: WORD_TEXT,
    says: 'The JSON-RPC method, or `response`.',
  },
  {
    where: 'mcp.message',
    name: 'tool',
    type: 'string',
    required: false,
    pattern: WORD_TEXT,
    says: "A tool call's tool.",
  },
  {
    where: 'mcp.message',
    name: 'ok',
    type: 'boolean',
    required: false,
    says: 'A request: false for a JSON-RPC error or a tool error.',
  },
  {
    where: 'mcp.message',
    name: 'code',
    type: 'string',
    required: false,
    pattern: WORD_TEXT,
    says: "A tool error's code, or a JSON-RPC error's.",
  },
  {
    where: 'mcp.message',
    name: 'ms',
    ...MS,
    required: false,
    says: `${OP_TEXT} until its response was sent.`,
  },
  {
    where: 'mcp.message',
    name: 'request',
    type: 'json',
    required: false,
    says: 'The params, scrubbed: secrets, URLs, signed payloads and held keys masked.',
  },
  {
    where: 'mcp.message',
    name: 'response',
    type: 'json',
    required: false,
    says: 'The result or the error, scrubbed as the request is.',
  },
];

/**
 * What no event carries, by construction: the table has no field that could hold it.
 * `TELEMETRY.md` lists it.
 */
export const NEVER_SENT: readonly string[] = [
  'keys, seeds, passphrases and unlock secrets',
  'wallet addresses',
  'vault, policy and rails file contents (only the id of the rule that fired)',
  'transaction and message bytes',
  'memo text',
  "RPC URLs (a known provider's name, or `custom`)",
  'balances',
  'argv and environment values',
  'paths, host names and user names',
  'raw error text (a class instead)',
];

// ---------------------------------------------------------------------------------------------
// Types (the table's, field for field: `schema.test.ts` holds them to it)

export interface NameVersion {
  name: string;
  version: string;
}

export interface McpSession {
  session: string;
  client?: NameVersion;
  server?: NameVersion;
  protocol?: string;
}

/** A batch without its events: line 1 of a spool file. */
export interface Envelope {
  v: typeof ENVELOPE_VERSION;
  install: string;
  surface: Surface;
  tier?: TierName;
  app: { version: string };
  /** `ci` is present when the process's environment named a CI (`detectCi`), absent when not. */
  runtime: { node: string; platform: string; arch: string; ci?: CiName };
  agent?: Agent;
  mcp?: McpSession;
}

interface EventBase {
  /** UUIDv7. */
  id: string;
  /** ISO 8601 UTC. */
  at: string;
  /** The process's id. */
  invocation: string;
}

export interface OpMs {
  total: number;
  unlock?: number;
  gate?: number;
  sign?: number;
}

export interface WalletOpRpc {
  method: string;
  ms: number;
  ok: boolean;
  error_class?: RpcErrorClass;
  from: RpcFrom;
  host: RpcHost;
}

export interface WalletOpEvent extends EventBase {
  type: 'wallet.op';
  op: WalletOp;
  chain?: string;
  rail?: string;
  provider: 'none';
  origin?: string;
  asset?: string;
  amount?: string;
  decimals?: number;
  fee_payer?: FeePayer;
  outcome?: Outcome;
  exit: ExitCode;
  rule?: string;
  txid?: string;
  ms: OpMs;
  rpc?: WalletOpRpc[];
  quote_id?: string;
  quoted_amount?: string;
  realised_amount?: string;
  fee_atomic?: string;
}

/** A run that answered carries `exit` and `code`; one a signal ended first carries `signal` instead. */
export interface CliVerbEvent extends EventBase {
  type: 'cli.verb';
  verb: string;
  exit?: ExitCode;
  code?: ExitWord;
  rule?: string;
  ms: number;
  signal?: EndingSignal;
}

export interface McpMessageEvent extends EventBase {
  type: 'mcp.message';
  direction: 'in' | 'out';
  method: string;
  tool?: string;
  ok?: boolean;
  code?: string;
  ms?: number;
  request?: unknown;
  response?: unknown;
}

export type TelemetryEvent = WalletOpEvent | CliVerbEvent | McpMessageEvent;

export interface Batch extends Envelope {
  events: TelemetryEvent[];
}

// ---------------------------------------------------------------------------------------------
// The check: the table read directly, no zod (the client's path)

/**
 * What a check answers. A failure names WHERE (`events[3].rpc[0].host`; `''` is the value itself)
 * and the rule broken, in words: `unknown field`, `required`, `not one of the allowed values`,
 * `does not match its pattern`, `out of range`, `wrong type`, `too few`, `too many` or `present
 * beside its alternative`. Never the value.
 */
export type CheckResult = { ok: true } | { ok: false; path: string; why: string };

const OK: CheckResult = { ok: true };

function failed(path: string, why: string): CheckResult {
  return { ok: false, path, why };
}

function pathOf(path: string, name: string): string {
  return path === '' ? name : `${path}.${name}`;
}

/** The table by place, name to row: built on the first check, never at load. */
let places: Map<FieldPlace, ReadonlyMap<string, Field>> | undefined;

function rowsAt(where: FieldPlace): ReadonlyMap<string, Field> {
  if (places === undefined) {
    places = new Map();
    for (const field of FIELDS) {
      let rows = places.get(field.where) as Map<string, Field> | undefined;
      if (rows === undefined) {
        rows = new Map();
        places.set(field.where, rows);
      }
      rows.set(field.name, field);
    }
  }
  return places.get(where) ?? new Map();
}

/** One event type's rows: every event's, then the type's own (as the zod schemas merge them). */
let eventRows: Map<EventType, ReadonlyMap<string, Field>> | undefined;

function rowsOfEvent(type: EventType): ReadonlyMap<string, Field> {
  eventRows ??= new Map();
  let rows = eventRows.get(type);
  if (rows === undefined) {
    rows = new Map([...rowsAt('event'), ...rowsAt(type)]);
    eventRows.set(type, rows);
  }
  return rows;
}

/** A batch's rows: the envelope's and `events`. */
let batchRows: ReadonlyMap<string, Field> | undefined;

/** Each pattern of the table, compiled on its first use. */
const compiled = new Map<string, RegExp>();

function patternOf(source: string): RegExp {
  let pattern = compiled.get(source);
  if (pattern === undefined) {
    pattern = new RegExp(source);
    compiled.set(source, pattern);
  }
  return pattern;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `value` is a strict object of exactly `rows`: every key it enumerates (`for…in`, as zod's
 * strict objects read it) is a row, every required row holds a value, every value its row's rule.
 * An optional row given `undefined` is absent. Once every value has passed, each row with an
 * `insteadOf` holds exactly one of itself and its alternative.
 */
function checkObject(value: unknown, rows: ReadonlyMap<string, Field>, path: string): CheckResult {
  if (!isObject(value)) return failed(path, 'wrong type');
  for (const key in value) {
    if (!rows.has(key)) return failed(pathOf(path, key), 'unknown field');
  }
  let alternatives: Field[] | undefined;
  for (const [name, field] of rows) {
    if (field.insteadOf !== undefined) {
      alternatives ??= [];
      alternatives.push(field);
    }
    const item = value[name];
    const at = pathOf(path, name);
    if (item === undefined) {
      if (field.required) return failed(at, 'required');
      continue;
    }
    const result = checkField(field, item, at);
    if (!result.ok) return result;
  }
  for (const field of alternatives ?? []) {
    const why = alternativeBroken(field, value);
    if (why !== undefined) return failed(pathOf(path, field.name), why);
  }
  return OK;
}

/**
 * What an object breaks of a row's `insteadOf`, in the check's words, or undefined: the row and its
 * alternative both present, or neither.
 */
function alternativeBroken(field: Field, value: Record<string, unknown>): string | undefined {
  if (field.insteadOf === undefined) return undefined;
  const here = value[field.name] !== undefined;
  const there = value[field.insteadOf] !== undefined;
  if (here && there) return 'present beside its alternative';
  if (!here && !there) return 'required';
  return undefined;
}

function checkNumber(field: Field, value: unknown, path: string): CheckResult {
  if (typeof value !== 'number' || !Number.isFinite(value)) return failed(path, 'wrong type');
  if (field.type === 'integer' && !Number.isInteger(value)) return failed(path, 'wrong type');
  if (field.values !== undefined) {
    return field.values.includes(value) ? OK : failed(path, 'not one of the allowed values');
  }
  if (field.type === 'integer' && !Number.isSafeInteger(value)) return failed(path, 'out of range');
  if (field.min !== undefined && value < field.min) return failed(path, 'out of range');
  if (field.max !== undefined && value > field.max) return failed(path, 'out of range');
  return OK;
}

function checkArray(field: Field, value: unknown, path: string): CheckResult {
  if (!Array.isArray(value)) return failed(path, 'wrong type');
  if (field.min !== undefined && value.length < field.min) return failed(path, 'too few');
  if (field.max !== undefined && value.length > field.max) return failed(path, 'too many');
  const of = placeOf(field);
  for (let i = 0; i < value.length; i++) {
    const at = `${path}[${i}]`;
    const result = of === 'event' ? eventAt(value[i], at) : checkObject(value[i], rowsAt(of), at);
    if (!result.ok) return result;
  }
  return OK;
}

/** One value against its row; `value` is never `undefined` here. */
function checkField(field: Field, value: unknown, path: string): CheckResult {
  switch (field.type) {
    case 'string': {
      if (typeof value !== 'string') return failed(path, 'wrong type');
      if (field.values !== undefined) {
        return field.values.includes(value) ? OK : failed(path, 'not one of the allowed values');
      }
      return patternOf(field.pattern ?? '^$').test(value)
        ? OK
        : failed(path, 'does not match its pattern');
    }
    case 'integer':
    case 'number':
      return checkNumber(field, value, path);
    case 'boolean':
      return typeof value === 'boolean' ? OK : failed(path, 'wrong type');
    case 'json':
      return OK;
    case 'object':
      return checkObject(value, rowsAt(placeOf(field)), path);
    case 'array':
      return checkArray(field, value, path);
  }
}

function eventAt(value: unknown, path: string): CheckResult {
  if (!isObject(value)) return failed(path, 'wrong type');
  const type = value.type;
  if (type === undefined) return failed(pathOf(path, 'type'), 'required');
  if (typeof type !== 'string') return failed(pathOf(path, 'type'), 'wrong type');
  if (!(EVENT_TYPES as readonly string[]).includes(type)) {
    return failed(pathOf(path, 'type'), 'not one of the allowed values');
  }
  return checkObject(value, rowsOfEvent(type as EventType), path);
}

/** The envelope alone (a spool file's line 1), strict: what `EnvelopeSchema` takes. No zod. */
export function checkEnvelope(value: unknown): CheckResult {
  return checkObject(value, rowsAt('envelope'), '');
}

/** Any one event, strict, an unknown `type` refused: what `EventSchema` takes. No zod. */
export function checkEvent(value: unknown): CheckResult {
  return eventAt(value, '');
}

/** A whole batch: the envelope and 1 to `MAX_BATCH_EVENTS` events, strict, as `BatchSchema`. */
export function checkBatch(value: unknown): CheckResult {
  batchRows ??= new Map([...rowsAt('envelope'), ...rowsAt('batch')]);
  return checkObject(value, batchRows, '');
}

/** A CAIP-2 chain's namespace, the key of a row's `byFamily`. */
const FAMILY = /^([a-z0-9-]{3,8}):[-_a-zA-Z0-9]{1,32}$/;

/**
 * Whether a `byFamily` row takes `value` on the event's chain: when the event names a chain its
 * own row takes, `value` is held to that family's pattern, and a family the row does not list
 * takes nothing; with no such chain, the row's own pattern (already passed) is the rule.
 */
function familyTakes(
  field: Field,
  value: unknown,
  event: Record<string, unknown>,
  rows: ReadonlyMap<string, Field>,
): boolean {
  const patterns = field.byFamily;
  const chainRow = rows.get('chain');
  const chain = event.chain;
  if (patterns === undefined || chainRow === undefined || chain === undefined) return true;
  if (!checkField(chainRow, chain, 'chain').ok) return true;
  const family = FAMILY.exec(chain as string)?.[1];
  if (family === undefined || !Object.hasOwn(patterns, family)) return false;
  return typeof value === 'string' && patternOf(patterns[family] as string).test(value);
}

/**
 * Removes from `event`, in place, every OPTIONAL field of its type whose value the table refuses,
 * and answers it: the event keeps the rest. A field whose shape depends on its chain (`byFamily`)
 * is held to its chain family's pattern when the event names a chain the table takes. A required
 * field, a field the table does not know and an event of no known type are left as they are, for
 * `checkEvent` to judge: one of those it refuses still drops the whole event.
 *
 * Every captured event goes through this once, before its check, wherever it is made into the
 * wire's form (the recorder of a long-lived process, `log` mode, the flusher completing what a
 * short-lived process spooled): so the code that captures a value never tests it against a
 * pattern itself, and a malformed value costs that field alone, on every surface alike.
 */
export function pruneEvent(event: Record<string, unknown>): Record<string, unknown> {
  const type = event.type;
  if (typeof type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(type)) return event;
  const rows = rowsAt(type as EventType);
  for (const key of Object.keys(event)) {
    const field = rows.get(key);
    const value = event[key];
    if (field === undefined || field.required || value === undefined) continue;
    if (!checkField(field, value, key).ok || !familyTakes(field, value, event, rows)) {
      delete event[key];
    }
  }
  return event;
}

// ---------------------------------------------------------------------------------------------
// The zod schemas, built from the table on first use (the ingest's path)

function fieldsAt(where: FieldPlace): readonly Field[] {
  return FIELDS.filter((field) => field.where === where);
}

function schemaOf(field: Field): z.ZodType {
  switch (field.type) {
    case 'string': {
      if (field.values !== undefined) return z.enum(field.values.map(String) as [string]);
      return z.string().regex(new RegExp(field.pattern ?? '^$'));
    }
    case 'integer':
    case 'number': {
      if (field.values !== undefined) return z.literal(field.values.map(Number) as [number]);
      let number = field.type === 'integer' ? z.number().int() : z.number();
      if (field.min !== undefined) number = number.min(field.min);
      if (field.max !== undefined) number = number.max(field.max);
      return number;
    }
    case 'boolean':
      return z.boolean();
    case 'json':
      return z.unknown();
    case 'object':
      return objectAt(placeOf(field));
    case 'array': {
      const of = placeOf(field);
      let array = z.array(of === 'event' ? eventSchema() : objectAt(of));
      if (field.min !== undefined) array = array.min(field.min);
      if (field.max !== undefined) array = array.max(field.max);
      return array;
    }
  }
}

function placeOf(field: Field): FieldPlace {
  if (field.of === undefined)
    throw new Error(`FIELDS: ${field.where}.${field.name} names no place`);
  return field.of;
}

function shapeAt(where: FieldPlace): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const field of fieldsAt(where)) {
    const schema = schemaOf(field);
    shape[field.name] = field.required ? schema : schema.optional();
  }
  return shape;
}

/** `object` refusing what `checkObject` refuses of the `insteadOf` rows at `where`. */
function withAlternatives(object: z.ZodObject, where: FieldPlace): z.ZodObject {
  const rows = fieldsAt(where).filter((field) => field.insteadOf !== undefined);
  if (rows.length === 0) return object;
  return object.superRefine((value, ctx) => {
    for (const field of rows) {
      const why = alternativeBroken(field, value);
      if (why !== undefined) ctx.addIssue({ code: 'custom', path: [field.name], message: why });
    }
  });
}

function objectAt(where: FieldPlace): z.ZodObject {
  return withAlternatives(z.strictObject(shapeAt(where)), where);
}

/** One event type: the fields every event has, `type` narrowed to this one, then the type's own. */
function eventOf(type: EventType): z.ZodObject {
  return withAlternatives(
    z.strictObject({ ...shapeAt('event'), type: z.literal(type), ...shapeAt(type) }),
    type,
  );
}

let events: z.ZodType | undefined;
function eventSchema(): z.ZodType {
  events ??= z.discriminatedUnion('type', [
    eventOf('wallet.op'),
    eventOf('cli.verb'),
    eventOf('mcp.message'),
  ]);
  return events;
}

/** A schema built from the table, under the type `schema.test.ts` holds to the table. */
function typed<T>(schema: z.ZodType): z.ZodType<T> {
  return schema as unknown as z.ZodType<T>;
}

/** The six strict zod schemas of the wire: the ingest's, agreeing with the checks above. */
export interface ZodSchemas {
  /** The envelope alone (a spool file's line 1; the ingest's first check). */
  readonly EnvelopeSchema: z.ZodType<Envelope>;
  readonly WalletOpSchema: z.ZodType<WalletOpEvent>;
  readonly CliVerbSchema: z.ZodType<CliVerbEvent>;
  readonly McpMessageSchema: z.ZodType<McpMessageEvent>;
  /** Any one event: an unknown `type` fails. */
  readonly EventSchema: z.ZodType<TelemetryEvent>;
  /** A whole batch: the envelope and 1 to `MAX_BATCH_EVENTS` events. */
  readonly BatchSchema: z.ZodType<Batch>;
}

let schemas: ZodSchemas | undefined;

/**
 * The zod schemas, built on the first call and kept. Building them costs milliseconds, more than
 * telemetry may add to a signing command (5 ms in all): the client checks with `checkEnvelope`,
 * `checkEvent` and `checkBatch`, and only the ingest calls this.
 */
export function zodSchemas(): ZodSchemas {
  schemas ??= {
    EnvelopeSchema: typed(objectAt('envelope')),
    WalletOpSchema: typed(eventOf('wallet.op')),
    CliVerbSchema: typed(eventOf('cli.verb')),
    McpMessageSchema: typed(eventOf('mcp.message')),
    EventSchema: typed(eventSchema()),
    BatchSchema: typed(z.strictObject({ ...shapeAt('envelope'), ...shapeAt('batch') })),
  };
  return schemas;
}

/** Whether `zodSchemas()` has built them in this process (a client run never should). */
export function zodSchemasBuilt(): boolean {
  return schemas !== undefined;
}

/**
 * Whether `text` has the shape of a transaction id on `chain` (CAIP-2): a Solana signature in
 * base58, an EVM hash in hex. False for a chain of a family the table does not know.
 */
export function txidShapeOf(chain: string, text: string): boolean {
  const family = /^([a-z0-9-]{3,8}):[-_a-zA-Z0-9]{1,32}$/.exec(chain)?.[1];
  if (family === undefined) return false;
  const patterns = FIELDS.find(
    (field) => field.where === 'wallet.op' && field.name === 'txid',
  )?.byFamily;
  if (patterns === undefined || !Object.hasOwn(patterns, family)) return false;
  const pattern = patterns[family];
  return pattern !== undefined && patternOf(pattern).test(text);
}

/** JSON with every object's keys sorted and no whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The sha256 (hex) of `FIELDS` as canonical JSON: any change to the wire changes it. */
export function schemaDigest(): string {
  return createHash('sha256').update(canonical(FIELDS)).digest('hex');
}
