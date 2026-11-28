import { z } from 'zod';

/**
 * The signer command contract: the verbs, their flags, the one JSON line each answers and the exit
 * codes. agentpay owns it and Make.fun's provider calls it; a change here changes what that
 * provider relies on, so it is never made on one side alone.
 *
 * - stdout is always exactly one JSON line (`formatLine`); a caller allows `SIGNER_TIMEOUT_MS`.
 * - The message bytes are never rewritten: `sign-transaction` fills only this wallet's slot and
 *   leaves every other slot as it came. `--allow-add` is parsed and recorded, and adds nothing.
 * - What the caller passes (`--max-out`, `--expect`, `--expect-message-sha256`, `--origin`) only
 *   narrows; a disagreement with the bytes is exit 4 `assertion_mismatch`.
 * - Amounts on a line are decimal strings of base units (USDC has `USDC_DECIMALS`), never numbers.
 */

// ---------------------------------------------------------------------------------------------
// Chains

/** Solana mainnet-beta, CAIP-2. Bare `--chain solana` means this one. */
export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
/** Solana devnet, CAIP-2. */
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
/** USDC (Circle) on mainnet and devnet. */
export const USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_MINT_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
export const USDC_DECIMALS = 6;

export type ChainFamily = 'solana' | 'evm';

export interface ResolvedChain {
  /** The CAIP-2 id, as every answer prints it. */
  id: string;
  family: ChainFamily;
  /** The named Solana cluster, or null for any other id (a local validator's, or EVM). */
  cluster: 'mainnet' | 'devnet' | null;
  /** USDC's mint on a named Solana cluster; elsewhere the rails and policy name the mints. */
  usdcMint: string | null;
}

const BASE58 = '1-9A-HJ-NP-Za-km-z';
/** A Solana CAIP-2 reference is the first 32 base58 characters of the genesis hash. */
const SOLANA_CAIP2 = new RegExp(`^solana:[${BASE58}]{32}$`);
const EVM_CAIP2 = /^eip155:[1-9]\d{0,19}$/;

/**
 * `--chain` to a chain: a CAIP-2 `solana:<genesis prefix>`, the bare family `solana` (mainnet), or
 * an `eip155:<id>` (only `address` and `wallet new` serve an EVM wallet). One key serves every
 * Solana cluster; the chain picks the rails and the mint. Anything else is null (exit 2
 * `chain_unsupported`).
 */
export function resolveChain(input: string): ResolvedChain | null {
  const id = input === 'solana' ? SOLANA_MAINNET : input;
  if (id === SOLANA_MAINNET) {
    return { id, family: 'solana', cluster: 'mainnet', usdcMint: USDC_MINT_MAINNET };
  }
  if (id === SOLANA_DEVNET) {
    return { id, family: 'solana', cluster: 'devnet', usdcMint: USDC_MINT_DEVNET };
  }
  if (SOLANA_CAIP2.test(id)) return { id, family: 'solana', cluster: null, usdcMint: null };
  if (EVM_CAIP2.test(id)) return { id, family: 'evm', cluster: null, usdcMint: null };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Verbs and flags

/** The verbs of the contract; `wallet new` is two words on argv. */
export const VERBS = ['address', 'sign-message', 'sign-transaction', 'wallet new', 'scan'] as const;
export type Verb = (typeof VERBS)[number];

export const WIRE_ENCODINGS = ['base64', 'base58'] as const;
export type WireEncoding = (typeof WIRE_ENCODINGS)[number];

/** What `--allow-add` may name. Recorded only: this build adds nothing to a message. */
export const ALLOW_ADD = ['cu-limit', 'cu-price', 'lighthouse'] as const;
export type AllowAdd = (typeof ALLOW_ADD)[number];

/** A caller allows this long for one verb to answer. */
export const SIGNER_TIMEOUT_MS = 10_000;
/** stdin is read whole up to this many bytes; more is exit 2 `stdin_too_large`. */
export const STDIN_MAX_BYTES = 1_048_576;

export interface FlagSpec {
  type: 'string' | 'boolean';
  /** Absent is exit 2 `usage`. */
  required?: boolean;
  /** The closed set a string flag takes (each comma-separated item, when `list`). */
  values?: readonly string[];
  /** A comma-separated list of `values`. */
  list?: boolean;
  /** A string flag that may be given more than once (`--header K:V`), each value kept in order. */
  repeat?: boolean;
  /** The value when the flag is absent. */
  default?: string;
  /** What it holds, for usage text. */
  meaning: string;
}

export interface VerbSpec {
  flags: Readonly<Record<string, FlagSpec>>;
  /** Flags that may not be given together. */
  exclusive: readonly (readonly string[])[];
  /**
   * stdin: `text` is the exact UTF-8 bytes to sign (a TTY is exit 2 `stdin_tty`), `wire` a wire
   * transaction with its signature slots in `--encoding`, `none` is not read.
   */
  stdin: 'none' | 'text' | 'wire';
  /** `paths`: one or more paths (none is exit 2 `usage`). */
  positionals: 'none' | 'paths';
}

const chainFlag = (required: boolean): FlagSpec => ({
  type: 'string',
  required,
  ...(required ? {} : { default: 'solana' }),
  meaning: 'a CAIP-2 id or the bare family `solana` (mainnet)',
});
const walletFlag: FlagSpec = { type: 'string', meaning: 'a wallet name or its address' };
const originFlag: FlagSpec = {
  type: 'string',
  meaning: 'the site origin: an assertion and an audit label, never a grant',
};
/**
 * `--rpc <url>` of `wallet new` and `wallet import`: an RPC for the chain being set up, written
 * into the policy only when no policy file exists yet, since whoever makes the wallet is its first
 * owner. With a policy file there it is exit 2 `usage`: the policy's `rpc` field is the wallet
 * owner's to change.
 */
export const rpcFlag: FlagSpec = {
  type: 'string',
  repeat: true,
  meaning:
    "an RPC URL for the chain being set up, written to a new wallet home's first policy (rpc, " +
    'and solana.rpc for a Solana chain); refused once a policy file exists',
};

/** Each verb's flags, stdin and positionals. No flag takes a key and no answer prints one. */
export const VERB_SPECS: Readonly<Record<Verb, VerbSpec>> = {
  address: {
    flags: { wallet: walletFlag, chain: chainFlag(false) },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  'sign-message': {
    flags: {
      chain: chainFlag(true),
      wallet: walletFlag,
      origin: originFlag,
      'keep-trailing-newline': {
        type: 'boolean',
        meaning: 'sign text that ends in a newline (refused by default: exit 2)',
      },
    },
    exclusive: [],
    stdin: 'text',
    positionals: 'none',
  },
  'sign-transaction': {
    flags: {
      chain: chainFlag(true),
      wallet: walletFlag,
      origin: originFlag,
      encoding: {
        type: 'string',
        values: WIRE_ENCODINGS,
        default: 'base64',
        meaning: 'the encoding of the wire on stdin and in the answer',
      },
      'max-out': {
        type: 'string',
        meaning: 'the most USDC this transaction may send out, in USDC (`parseUsdcAmount`)',
      },
      expect: {
        type: 'string',
        meaning: '`@<file>` holding an `Expect` JSON: legs, memo and fee payer the bytes must show',
      },
      'expect-message-sha256': {
        type: 'string',
        meaning: 'the lowercase hex SHA-256 the message bytes must have',
      },
      'allow-add': {
        type: 'string',
        values: ALLOW_ADD,
        list: true,
        meaning: 'additions the caller would accept (recorded; nothing is added)',
      },
    },
    exclusive: [['expect', 'expect-message-sha256']],
    stdin: 'wire',
    positionals: 'none',
  },
  'wallet new': {
    flags: {
      chain: chainFlag(true),
      name: { type: 'string', meaning: 'the new wallet name (default the family, then -2, -3)' },
      rpc: rpcFlag,
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  scan: { flags: {}, exclusive: [], stdin: 'none', positionals: 'paths' },
};

const USDC_AMOUNT = /^(0|[1-9]\d{0,18})(?:\.(\d{1,6}))?$/;

/** A `--max-out` USDC amount (`1.5`, at most 6 decimals) to USDC units; malformed is null. */
export function parseUsdcAmount(text: string): bigint | null {
  const m = USDC_AMOUNT.exec(text);
  if (!m?.[1]) return null;
  return BigInt(m[1]) * 10n ** BigInt(USDC_DECIMALS) + BigInt((m[2] ?? '').padEnd(6, '0'));
}

// ---------------------------------------------------------------------------------------------
// Exits, tiers, rules

/** Each exit code by the `code` word a failure carries. */
export const EXIT = {
  signed: 0,
  internal: 1,
  usage: 2,
  no_wallet_or_locked: 3,
  refused: 4,
  held: 5,
  unexplained: 6,
  over_budget: 7,
  expired: 8,
} as const;
export type ExitName = keyof typeof EXIT;
export type ExitCode = (typeof EXIT)[ExitName];
export type FailureCode = Exclude<ExitName, 'signed'>;
export type FailureExit = Exclude<ExitCode, 0>;

/** The `code` word of each exit, indexed by the exit: `EXIT_NAMES[EXIT[x]] === x`. */
export const EXIT_NAMES = [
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

/** What each exit means, in the contract's words. */
export const EXIT_MEANING: Readonly<Record<ExitCode, string>> = {
  0: 'signed',
  1: 'internal error',
  2: 'usage',
  3: 'no wallet or locked',
  4: 'refused by policy',
  5: 'held for the owner',
  6: 'cannot decode or explain',
  7: 'over budget',
  8: 'expired',
};

/**
 * Where the key sits, printed on every answer. `hijack_bound` says what bounds a hijacked agent:
 * `balance` where the policy, the ledger and the unlock secret are in the agent's reach (so the
 * real limit is what the wallet holds), `policy` where another principal holds them.
 */
export const TIERS = {
  'plain-file': { hijack_bound: 'balance' },
  'encrypted-file': { hijack_bound: 'balance' },
  'os-store': { hijack_bound: 'balance' },
  'separate-principal': { hijack_bound: 'policy' },
  remote: { hijack_bound: 'policy' },
} as const;
export type Tier = keyof typeof TIERS;
export type HijackBound = (typeof TIERS)[Tier]['hijack_bound'];
export const TIER_NAMES = [
  'plain-file',
  'encrypted-file',
  'os-store',
  'separate-principal',
  'remote',
] as const;

export function hijackBoundOf(tier: Tier): HijackBound {
  return TIERS[tier].hijack_bound;
}

/**
 * The closed list of rule ids a failure names, each with its exit. The gate's order and the text
 * recognisers, the simulated path, the window and the CLI frame use these and no
 * other.
 */
export const RULES = {
  // 1: internal
  internal: 1,
  /**
   * A payee that gave no answer to the request or its paid retry; the `why` says whether a payment
   * was signed first, and its payment id.
   */
  payee_unreachable: 1,
  // 2: usage
  usage: 2,
  unknown_verb: 2,
  unknown_flag: 2,
  chain_unsupported: 2,
  stdin_tty: 2,
  stdin_too_large: 2,
  trailing_newline: 2,
  // 3: no wallet or locked
  no_wallet: 3,
  locked: 3,
  /**
   * The wallet asked for was rotated out (`agentpay wallet rotate`): it signs only its transfer to
   * its successor and a transaction the gate allows outright in which every token transfer of its
   * own, at the top level or inside a program's call, goes to its successor or to a destination
   * its owner listed, and which loses it no more of a mint, net, than those transfers send. This
   * was a text, a payment, a send, a transaction with a token transfer of its own to anywhere else
   * or one that loses it more of a mint, net, than its own transfers send, or one the gate would
   * hold. Whoever names it for those names the successor instead. The failure carries the
   * successor's address as `successor`; `address` still answers for it.
   */
  wallet_retired: 3,
  // 4: refused by policy
  not_a_signer: 4,
  durable_nonce: 4,
  wallet_is_fee_payer: 4,
  fee_payer_not_pinned: 4,
  unknown_signer: 4,
  wallet_role: 4,
  mint_not_allowed: 4,
  destination_not_allowed: 4,
  memo_not_allowed: 4,
  assertion_mismatch: 4,
  authority_change: 4,
  text_field: 4,
  relay_required: 4,
  /**
   * The wallet holds too little to pay or send: the `why` names the asset, the chain, what is
   * needed, what is held and the address to fund. Nothing was signed.
   */
  insufficient_funds: 4,
  /** Nothing an x402 402 offers is on a chain, asset or scheme this wallet pays. */
  no_payable_offer: 4,
  /**
   * What an x402 402 offers on Solana is an asset of a token program this wallet does not pay
   * with: it pays legacy SPL Token assets only, never Token-2022. Nothing was built or signed.
   */
  token_program_unsupported: 4,
  /**
   * The payee refused the paid request: the `why` carries its code, and the payment stays counted
   * until it provably never landed.
   */
  payee_refused: 4,
  /** A retired wallet asked to sign anything but a transfer of its USDC to its successor. */
  retired_wallet: 4,
  // 5: held for the owner
  x402_origin_unlisted: 5,
  destination_needs_owner: 5,
  unlisted_program_instruction: 5,
  control_text: 5,
  /**
   * A rails file the wallet would pin or apply only with the owner: a first pin for a publisher the
   * policy does not list, or an update that widens what is pinned.
   */
  rails_needs_owner: 5,
  /**
   * A transfer of a mint that is not the chain's USDC and has no cap in the policy's
   * `solana.mint_caps`; the intent's counterparty and mint are the mint.
   */
  mint_needs_owner: 5,
  // 6: cannot decode or explain
  undecodable: 6,
  lookups_unresolved: 6,
  unexplained_instruction: 6,
  simulation_failed: 6,
  chain_read_failed: 6,
  transaction_as_text: 6,
  text_unreadable: 6,
  text_unrecognised: 6,
  /** Nothing is pinned for the origin asked about; the `why` names `agentpay rails add`. */
  no_rails: 6,
  /** A text that names no origin, judged without `--origin`: no rails file may claim it. */
  origin_needed: 6,
  // 7: over budget
  over_budget: 7,
  self_fee_over_budget: 7,
  /**
   * A transaction that would pay more SOL beyond its network fee than `solana.sol_cap_lamports`
   * (a cap says the same thing whichever asset it counts). The gate decides it before
   * any key is unsealed; its `why` names every SOL cap the transaction is over.
   */
  sol_out: 7,
  /**
   * Rent the wallet would fund, for the token accounts or the address lookup tables it pays for,
   * above `solana.sol_cap_lamports` (the same kind of fact as `sol_out`, answered the same way).
   * The gate decides it before any key is unsealed; its `why` names every SOL cap the rent is over.
   * Rent the wallet would fund on a transaction another key pays for is never this: no cap allows
   * it, and it is `wallet_role`.
   */
  rent_not_allowed: 7,
  // 8: expired
  expired: 8,
} as const;
export type RuleId = keyof typeof RULES;
/** The rule ids that answer with exit `E`. */
export type RuleOf<E extends FailureExit> = {
  [K in RuleId]: (typeof RULES)[K] extends E ? K : never;
}[RuleId];

// ---------------------------------------------------------------------------------------------
// The one JSON line each verb answers

const DECIMAL = /^(0|[1-9]\d*)$/;
const SOLANA_ADDRESS = new RegExp(`^[${BASE58}]{32,44}$`);
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE = new RegExp(`^[${BASE58}]{64,88}$`);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

const solanaAddress = z.string().regex(SOLANA_ADDRESS, 'expected a base58 Solana address');
const anyAddress = z
  .string()
  .refine((s) => SOLANA_ADDRESS.test(s) || EVM_ADDRESS.test(s), 'expected an address');
const units = z.string().regex(DECIMAL, 'expected a decimal integer string of base units');
const label = z.string().min(1);
const tier = z.enum(TIER_NAMES);
const hijackBound = z.enum(['balance', 'policy']);

/** `address` and `wallet new`. `chain` is the CAIP-2 id; `wallet` the wallet's name. */
export interface AddressAnswer {
  ok: true;
  address: string;
  wallet: string;
  chain: string;
  tier: Tier;
}
export type WalletNewAnswer = AddressAnswer;

export const AddressAnswerSchema: z.ZodType<AddressAnswer> = z
  .strictObject({
    ok: z.literal(true),
    address: anyAddress,
    wallet: label,
    chain: z.string().regex(CAIP2, 'expected a CAIP-2 id'),
    tier,
  })
  .refine(
    (a) =>
      a.chain.startsWith('eip155:') ? EVM_ADDRESS.test(a.address) : SOLANA_ADDRESS.test(a.address),
    { message: "the address is not one of the chain's family", path: ['address'] },
  );
/** `wallet new` answers the same line as `address`; it never prompts and never prints a key. */
export const WalletNewAnswerSchema: z.ZodType<WalletNewAnswer> = AddressAnswerSchema;

/** One token leg the wallet sends: base units of `mint`, to the token account `to` when known. */
export interface TokenOutLine {
  mint: string;
  amount: string;
  to?: string;
}

/** What the signed bytes do to this wallet: tokens out, lamports out (fee and rent), who pays. */
export interface EffectsLine {
  token_out: TokenOutLine[];
  lamports_out: string;
  fee_payer: string;
}

export const EffectsLineSchema: z.ZodType<EffectsLine> = z.strictObject({
  token_out: z.array(
    z.strictObject({ mint: solanaAddress, amount: units, to: solanaAddress.optional() }),
  ),
  lamports_out: units,
  fee_payer: solanaAddress,
});

/**
 * `sign-transaction` signed. `wire` is the transaction from stdin in the same encoding with this
 * wallet's slot filled; `signature` that slot (base58); `rail` the pinned counterparty that names
 * it (a rails id, an x402 origin, a relay origin, or `send`).
 */
export interface SignTransactionAnswer {
  ok: true;
  wire: string;
  signature: string;
  signer: string;
  message_sha256: string;
  rail: string;
  effects: EffectsLine;
  tier: Tier;
  hijack_bound: HijackBound;
}

const boundMatchesTier = (a: { tier: Tier; hijack_bound: HijackBound }): boolean =>
  TIERS[a.tier].hijack_bound === a.hijack_bound;
const boundIssue = { message: "hijack_bound is not the tier's", path: ['hijack_bound'] };

export const SignTransactionAnswerSchema: z.ZodType<SignTransactionAnswer> = z
  .strictObject({
    ok: z.literal(true),
    wire: z.string().min(1),
    signature: z.string().regex(SIGNATURE, 'expected a base58 signature'),
    signer: solanaAddress,
    message_sha256: z.string().regex(SHA256_HEX, 'expected lowercase hex SHA-256'),
    rail: label,
    effects: EffectsLineSchema,
    tier,
    hijack_bound: hijackBound,
  })
  .refine(boundMatchesTier, boundIssue);

/** The text effects a rails file's `texts[]` entry may carry (`rails/schema.ts` reads it). */
export const TEXT_EFFECTS = [
  'sign_in',
  'connect',
  'entry',
  'register_wallet',
  'account_change',
  'delegation',
  'revocation',
  'merge',
] as const;
export type TextEffect = (typeof TEXT_EFFECTS)[number];

/** Which pinned text a signed message was: the rails id, its `texts[]` entry id, the effect. */
export interface Recognised {
  rail: string;
  text: string;
  effect: TextEffect;
}

/** `sign-message` signed: `signature` is the 64-byte Ed25519 signature of the exact bytes. */
export interface SignMessageAnswer {
  ok: true;
  signature: string;
  signer: string;
  recognised: Recognised;
  tier: Tier;
  hijack_bound: HijackBound;
}

export const SignMessageAnswerSchema: z.ZodType<SignMessageAnswer> = z
  .strictObject({
    ok: z.literal(true),
    signature: z.string().regex(SIGNATURE, 'expected a base58 signature'),
    signer: solanaAddress,
    recognised: z.strictObject({ rail: label, text: label, effect: z.enum(TEXT_EFFECTS) }),
    tier,
    hijack_bound: hijackBound,
  })
  .refine(boundMatchesTier, boundIssue);

/** One file holding a held key: the file and the wallet's address, never the key or where. */
export interface ScanHit {
  file: string;
  wallet: string;
  encoding: string;
}

/** `scan` exits 0 clean or not: the answer is `clean`. */
export interface ScanAnswer {
  ok: true;
  clean: boolean;
  hits: ScanHit[];
}

export const ScanAnswerSchema: z.ZodType<ScanAnswer> = z
  .strictObject({
    ok: z.literal(true),
    clean: z.boolean(),
    hits: z.array(z.strictObject({ file: label, wallet: anyAddress, encoding: label })),
  })
  .refine((a) => a.clean === (a.hits.length === 0), {
    message: 'clean must say whether there are hits',
    path: ['clean'],
  });

/**
 * Every verb's failure. `code` is the exit's word, `rule` the closed rule id, `why` one sentence
 * (an exit 5 names the command or policy field that lifts it), `approval_id` when the owner can
 * approve the intent, `successor` when the wallet asked for was rotated out.
 */
export interface FailureAnswer {
  ok: false;
  code: FailureCode;
  exit: FailureExit;
  rule: RuleId;
  why: string;
  approval_id?: string;
  /**
   * The x402 payments a failed `pay` signed and sent (`payee_refused`, and `payee_unreachable`
   * when one was signed): the ids the same request with the same Idempotency-Key re-sends.
   */
  payment_ids?: string[];
  /**
   * `wallet_retired` only, and always with it: the address of the wallet the retired one was
   * rotated out in favour of, the wallet to name instead.
   */
  successor?: string;
}

const RULE_IDS = Object.keys(RULES) as [RuleId, ...RuleId[]];
const FAILURE_CODES = EXIT_NAMES.slice(1) as unknown as [FailureCode, ...FailureCode[]];

export const FailureAnswerSchema: z.ZodType<FailureAnswer> = z
  .strictObject({
    ok: z.literal(false),
    code: z.enum(FAILURE_CODES),
    exit: z.literal([1, 2, 3, 4, 5, 6, 7, 8] as const),
    rule: z.enum(RULE_IDS),
    why: z.string().min(1),
    approval_id: label.optional(),
    payment_ids: z.array(label).min(1).optional(),
    successor: solanaAddress.optional(),
  })
  .refine((f) => EXIT[f.code] === f.exit, { message: "code is not the exit's", path: ['code'] })
  .refine((f) => RULES[f.rule] === f.exit, { message: "rule is not the exit's", path: ['rule'] })
  .refine((f) => (f.rule === 'wallet_retired') === (f.successor !== undefined), {
    message: 'successor comes with rule wallet_retired, and only with it',
    path: ['successor'],
  });

/**
 * The failure line for a rule: its code and exit follow from the rule. Its `why` passes
 * {@link boundedWhy} on the way out.
 */
export function failure(rule: RuleId, why: string, approvalId?: string): FailureAnswer {
  const exit = RULES[rule];
  return {
    ok: false,
    code: EXIT_NAMES[exit] as FailureCode,
    exit,
    rule,
    why: boundedWhy(why),
    ...(approvalId === undefined ? {} : { approval_id: approvalId }),
  };
}

// ---------------------------------------------------------------------------------------------
// Remote text

/**
 * The most characters a failure's `why` carries. The wallet's own sentences stay under it: the
 * longest, a held rails update's (each held change, the digest and the policy file's path the
 * owner lists it under, then the owner's step, which comes last), runs past 1000 with a long
 * home path, and a cut there would drop the step. It is a guard, not the fix: an answer from a
 * host reaches a `why` only as a status, a numeric code, a short token, a variant from a fixed
 * list or a count, and this bounds whatever slips past that.
 */
export const WHY_MAX_CHARS = 8000;

/** Control characters (C0, DEL, C1): a terminal or a log reader acts on them. */
const CONTROL = /\p{Cc}/gu;

/**
 * A `why` as an answer carries it: each control character a space, and cut to
 * {@link WHY_MAX_CHARS} characters, the last of them `…` when it was cut.
 */
export function boundedWhy(why: string): string {
  const clean = why.replace(CONTROL, ' ');
  if (clean.length <= WHY_MAX_CHARS) return clean;
  let cut = clean.slice(0, WHY_MAX_CHARS - 1);
  // Never end on half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * A short token an answer from a host may carry into the wallet's words: a code, a scheme or a
 * version, the shape `pay` takes from a payee's offer. Anything longer, or with a space or a
 * control character in it, is a sentence, and is never repeated.
 */
export const SHORT_TOKEN: RegExp = /^[A-Za-z0-9:._-]{1,96}$/;

/** `value` when it is a string of {@link SHORT_TOKEN}'s shape, else undefined. */
export function shortTokenOf(value: unknown): string | undefined {
  return typeof value === 'string' && SHORT_TOKEN.test(value) ? value : undefined;
}

/** Solana's `TransactionError` variants that carry nothing. */
const TRANSACTION_ERRORS: ReadonlySet<string> = new Set([
  'AccountInUse',
  'AccountLoadedTwice',
  'AccountNotFound',
  'ProgramAccountNotFound',
  'InsufficientFundsForFee',
  'InvalidAccountForFee',
  'AlreadyProcessed',
  'BlockhashNotFound',
  'CallChainTooDeep',
  'MissingSignatureForFee',
  'InvalidAccountIndex',
  'SignatureFailure',
  'InvalidProgramForExecution',
  'SanitizeFailure',
  'ClusterMaintenance',
  'AccountBorrowOutstanding',
  'WouldExceedMaxBlockCostLimit',
  'UnsupportedVersion',
  'InvalidWritableAccount',
  'WouldExceedMaxAccountCostLimit',
  'WouldExceedAccountDataBlockLimit',
  'TooManyAccountLocks',
  'AddressLookupTableNotFound',
  'InvalidAddressLookupTableOwner',
  'InvalidAddressLookupTableData',
  'InvalidAddressLookupTableIndex',
  'InvalidRentPayingAccount',
  'WouldExceedMaxVoteCostLimit',
  'WouldExceedAccountDataTotalLimit',
  'MaxLoadedAccountsDataSizeExceeded',
  'InvalidLoadedAccountsDataSizeLimit',
  'ResanitizationNeeded',
  'UnbalancedTransaction',
  'ProgramCacheHitMaxLimit',
  'CommitCancelled',
]);

/** Solana's `TransactionError` variants that carry an account index (`{ account_index }`). */
const TRANSACTION_ERRORS_AT_ACCOUNT: ReadonlySet<string> = new Set([
  'InsufficientFundsForRent',
  'ProgramExecutionTemporarilyRestricted',
]);

/** Solana's `InstructionError` variants; `Custom` carries a u32 and is read on its own. */
const INSTRUCTION_ERRORS: ReadonlySet<string> = new Set([
  'GenericError',
  'InvalidArgument',
  'InvalidInstructionData',
  'InvalidAccountData',
  'AccountDataTooSmall',
  'InsufficientFunds',
  'IncorrectProgramId',
  'MissingRequiredSignature',
  'AccountAlreadyInitialized',
  'UninitializedAccount',
  'UnbalancedInstruction',
  'ModifiedProgramId',
  'ExternalAccountLamportSpend',
  'ExternalAccountDataModified',
  'ReadonlyLamportChange',
  'ReadonlyDataModified',
  'DuplicateAccountIndex',
  'ExecutableModified',
  'RentEpochModified',
  'NotEnoughAccountKeys',
  'AccountDataSizeChanged',
  'AccountNotExecutable',
  'AccountBorrowFailed',
  'AccountBorrowOutstanding',
  'DuplicateAccountOutOfSync',
  'InvalidError',
  'ExecutableDataModified',
  'ExecutableLamportChange',
  'ExecutableAccountNotRentExempt',
  'UnsupportedProgramId',
  'CallDepth',
  'MissingAccount',
  'ReentrancyNotAllowed',
  'MaxSeedLengthExceeded',
  'InvalidSeeds',
  'InvalidRealloc',
  'ComputationalBudgetExceeded',
  'PrivilegeEscalation',
  'ProgramEnvironmentSetupFailure',
  'ProgramFailedToComplete',
  'ProgramFailedToCompile',
  'Immutable',
  'IncorrectAuthority',
  'BorshIoError',
  'AccountNotRentExempt',
  'InvalidAccountOwner',
  'ArithmeticOverflow',
  'UnsupportedSysvar',
  'IllegalOwner',
  'MaxAccountsDataAllocationsExceeded',
  'MaxAccountsExceeded',
  'MaxInstructionTraceLengthExceeded',
  'BuiltinProgramsMustConsumeComputeUnits',
]);

/** What a transaction error the wallet cannot name is called. */
export const UNRECOGNISED_TRANSACTION_ERROR = 'an unrecognised transaction error';

/** `value` as an integer in 0..max, or null (a JSON number, or a bigint as the readers parse). */
function indexIn(value: unknown, max: number): number | null {
  const n = typeof value === 'bigint' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;
}

/**
 * A transaction's `err`, as an RPC answers it (a simulation's, a signature status's, a refused
 * send's preflight), in words from a fixed list: the variant's name, with its instruction or
 * account index and an instruction error's name or `Custom` code, e.g.
 * `InstructionError at instruction 2: Custom 1`. Anything else, the text a variant may carry
 * included, is {@link UNRECOGNISED_TRANSACTION_ERROR}.
 */
export function transactionErrorName(err: unknown): string {
  if (typeof err === 'string') {
    return TRANSACTION_ERRORS.has(err) ? err : UNRECOGNISED_TRANSACTION_ERROR;
  }
  if (err === null || typeof err !== 'object' || Array.isArray(err)) {
    return UNRECOGNISED_TRANSACTION_ERROR;
  }
  const entries = Object.entries(err);
  if (entries.length !== 1) return UNRECOGNISED_TRANSACTION_ERROR;
  const [[variant, value]] = entries as [[string, unknown]];
  if (variant === 'InstructionError' && Array.isArray(value) && value.length === 2) {
    const at = indexIn(value[0], 255);
    const inner = instructionErrorName(value[1]);
    return at === null || inner === null
      ? UNRECOGNISED_TRANSACTION_ERROR
      : `InstructionError at instruction ${at}: ${inner}`;
  }
  if (variant === 'DuplicateInstruction') {
    const at = indexIn(value, 255);
    return at === null ? UNRECOGNISED_TRANSACTION_ERROR : `${variant} at instruction ${at}`;
  }
  if (TRANSACTION_ERRORS_AT_ACCOUNT.has(variant)) {
    const account =
      value !== null && typeof value === 'object'
        ? indexIn((value as Record<string, unknown>).account_index, 255)
        : null;
    return account === null ? UNRECOGNISED_TRANSACTION_ERROR : `${variant} at account ${account}`;
  }
  return UNRECOGNISED_TRANSACTION_ERROR;
}

/** An `InstructionError`'s own variant: its name, `Custom <u32>`, or null for anything else. */
function instructionErrorName(inner: unknown): string | null {
  if (typeof inner === 'string') return INSTRUCTION_ERRORS.has(inner) ? inner : null;
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return null;
  const entries = Object.entries(inner);
  if (entries.length !== 1) return null;
  const [[variant, value]] = entries as [[string, unknown]];
  if (variant === 'Custom') {
    const code = indexIn(value, 0xffff_ffff);
    return code === null ? null : `Custom ${code}`;
  }
  // An older node's BorshIoError carries a text: the name stands, the text never does.
  return variant === 'BorshIoError' ? variant : null;
}

/**
 * A rotated-out wallet's failure line: exit 3 `wallet_retired`, with the address of the
 * wallet to name instead as `successor`.
 */
export function walletRetired(why: string, successor: string): FailureAnswer {
  return { ...failure('wallet_retired', why), successor };
}

export interface AnswerByVerb {
  address: AddressAnswer;
  'sign-message': SignMessageAnswer;
  'sign-transaction': SignTransactionAnswer;
  'wallet new': WalletNewAnswer;
  scan: ScanAnswer;
}
export type Answer = AnswerByVerb[Verb] | FailureAnswer;

/** The success schema of each verb; any verb may instead answer `FailureAnswerSchema`. */
export const ANSWER_SCHEMAS: { readonly [V in Verb]: z.ZodType<AnswerByVerb[V]> } = {
  address: AddressAnswerSchema,
  'sign-message': SignMessageAnswerSchema,
  'sign-transaction': SignTransactionAnswerSchema,
  'wallet new': WalletNewAnswerSchema,
  scan: ScanAnswerSchema,
};

/** An answer as the one stdout line: JSON with no newline inside, then `\n`. */
export function formatLine(answer: Answer): string {
  const json = JSON.stringify(answer);
  if (json.includes('\n')) throw new Error('an answer line holds a newline');
  return `${json}\n`;
}

/**
 * One stdout line back to the verb's answer or a failure; throws when it is not exactly one JSON
 * line (at most one trailing `\n`) of either shape.
 */
export function parseLine<V extends Verb>(verb: V, line: string): AnswerByVerb[V] | FailureAnswer {
  const text = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (text.includes('\n')) throw new Error('expected exactly one line');
  const json: unknown = JSON.parse(text);
  const failed = typeof json === 'object' && json !== null && 'ok' in json && json.ok === false;
  return failed ? FailureAnswerSchema.parse(json) : ANSWER_SCHEMAS[verb].parse(json);
}

// ---------------------------------------------------------------------------------------------
// --expect

/**
 * agentpay's own `--expect @file` schema: the legs (destination token account and base units), the
 * memo and the fee payer the bytes must show. It only narrows: every field given must agree.
 */
export interface Expect {
  to?: { token_account: string; amount: string }[];
  memo?: string;
  fee_payer?: string;
}

export const ExpectSchema: z.ZodType<Expect> = z.strictObject({
  to: z.array(z.strictObject({ token_account: solanaAddress, amount: units })).optional(),
  memo: z.string().optional(),
  fee_payer: solanaAddress.optional(),
});
