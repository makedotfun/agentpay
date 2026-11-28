import { type Address, isAddress, isSignature, type Signature } from '@solana/kit';
import { z } from 'zod';
import { TEXT_EFFECTS, type TextEffect } from '../contract.ts';

/**
 * The rails file: what a counterparty (Make.fun) publishes so that an agentpay wallet can tell its
 * transactions and texts from anyone else's.
 *
 * The file a site serves at {@link RAILS_WELL_KNOWN_PATH} is a {@link RailsEnvelope}: the payload's
 * exact bytes in base64 plus Ed25519 signatures over those bytes. The payload is UTF-8 JSON matching
 * {@link RailsPayloadSchema}. A wallet verifies the signatures over the bytes as they came and only
 * then parses them (`openRails` in `./envelope.ts`); it never re-serialises parsed JSON to check a
 * signature, so the publisher may lay the JSON out however it likes.
 *
 * Make.fun builds against this file and `./fixtures/makefun.example.json` by absolute path: the
 * field names here are fixed, and a change to them breaks Make.fun's build, so it is never made
 * on agentpay's side alone.
 */

/** Where a site serves its signed rails envelope, under its origin. */
export const RAILS_WELL_KNOWN_PATH = '/.well-known/agentpay-rails.json';

/** The payload format this module reads (`v`). */
export const RAILS_PAYLOAD_FORMAT = 1;

/** The placeholder in a text's `first_line` that stands for the host of one of `origins`. */
export const HOST_PLACEHOLDER = '{host}';

/**
 * Pseudo-field of a `lines` text: the bare base58 address on the line right under the first line
 * (the "<host> wants you to … your Solana account:" layout of SIWS, connect and merge).
 */
export const ADDRESS_LINE = '(address)';

/**
 * Pseudo-field of a `lines` text: the statement, one line set off by a blank line before and
 * after it, after the first line (and the address line when there is one). When the entry lists
 * `statements`, the statement must equal one of them exactly.
 */
export const STATEMENT_LINE = '(statement)';

/**
 * The programs no rails file may list as its own: the runtime's builtins, the
 * loaders, the precompiles and the shared programs every payment uses (Token, Token-2022,
 * Associated Token, both Memo ids, Compute Budget, Address Lookup Table, Lighthouse). A rails file
 * lists only the counterparty's own programs: listing one of these would let it explain, and pin
 * the accounts of, what every other party's transactions do too.
 */
export const BUILTIN_PROGRAM_IDS: readonly Address[] = [
  '11111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
  'ComputeBudget111111111111111111111111111111',
  'AddressLookupTab1e1111111111111111111111111',
  'BPFLoader1111111111111111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'LoaderV411111111111111111111111111111111111',
  'NativeLoader1111111111111111111111111111111',
  'Config1111111111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95',
  'Ed25519SigVerify111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111',
  'Secp256r1SigVerify1111111111111111111111111',
] as Address[];

/** True for a program no rails file may list ({@link BUILTIN_PROGRAM_IDS}). */
export function isBuiltinProgram(id: string): boolean {
  return (BUILTIN_PROGRAM_IDS as readonly string[]).includes(id);
}

/** What a `by_prefix` field answers for a value no listed prefix matches. */
export const BY_PREFIX_DEFAULT: PrefixThen = 'hold';

export type TextShape = 'lines' | 'segments';

export const TEXT_SHAPES: readonly TextShape[] = ['lines', 'segments'];

/**
 * A field rule. Each names what the field's value must be; the text recogniser applies them.
 *
 * - `self`: an address equal to the signing wallet.
 * - `not_self`: an address other than the signing wallet.
 * - `origin_host`: the host of one of `origins` (ASCII case-insensitive).
 * - `origin_url`: an absolute URL whose origin is one of `origins` (any path and query).
 * - `cluster`: equal to the payload's `cluster`.
 * - `pinned_payout`: an address; the text is allowed only when it is the signing wallet or a payout
 *   wallet the owner pinned in the policy, and held otherwise.
 * - `fresh_s:<n>`: an RFC 3339 time at most n seconds before now and not ahead of now (beyond the
 *   recogniser's clock-skew allowance).
 * - `max_ttl_s:<n>`: an RFC 3339 time after now and at most n seconds after the text's
 *   `Issued At` (after now, when the text has none).
 * - `one_of:<a>|<b>…`: exactly one of the listed values.
 * - `any`: present once, any value.
 */
export type SimpleFieldRule =
  | 'self'
  | 'not_self'
  | 'origin_host'
  | 'origin_url'
  | 'cluster'
  | 'pinned_payout'
  | 'any'
  | `fresh_s:${number}`
  | `max_ttl_s:${number}`
  | `one_of:${string}`;

export const SIMPLE_FIELD_RULES: readonly SimpleFieldRule[] = [
  'self',
  'not_self',
  'origin_host',
  'origin_url',
  'cluster',
  'pinned_payout',
  'any',
];

/**
 * What a `by_prefix` match answers: `allow`; `hold` (exit 5, for the owner); or
 * `payout_after_prefix`: the value after the prefix starts with a base58 address (ended by a space
 * or the end of the value) that must be the signing wallet or a pinned payout wallet, else held.
 */
export type PrefixThen = 'allow' | 'hold' | 'payout_after_prefix';

export const PREFIX_THENS: readonly PrefixThen[] = ['allow', 'hold', 'payout_after_prefix'];

export interface PrefixRule {
  prefix: string;
  then: PrefixThen;
}

/**
 * A rule over a free-text field (Make.fun's step-up `Change`): the first listed prefix the value
 * starts with decides; a value no prefix matches is held ({@link BY_PREFIX_DEFAULT}). At most one
 * field of a text entry carries one.
 */
export interface ByPrefixRule {
  by_prefix: PrefixRule[];
}

export type FieldRule = SimpleFieldRule | ByPrefixRule;

/**
 * One text a wallet may be asked to sign, recognised by its first line.
 *
 * `lines`: LF-joined lines, no CR, no trailing newline. Line 1 is `first_line`; then the address
 * line when `fields` lists {@link ADDRESS_LINE}; then a blank line, the statement and a blank line
 * when `fields` lists {@link STATEMENT_LINE}; then one `<Name>: <value>` line per field.
 *
 * `segments`: one line of `; `-joined segments: the first is `first_line`, each other is
 * `<Name>: <value>`.
 *
 * Every field in `fields` must appear exactly once, except those named in `optional`, which may
 * be absent (and appear at most once); a field `fields` does not name is a refusal.
 */
export interface RailsText {
  id: string;
  /** Exact; {@link HOST_PLACEHOLDER} stands for the host of one of `origins`. */
  first_line: string;
  shape: TextShape;
  effect: TextEffect;
  /** The cap on the text's UTF-8 length. */
  max_bytes: number;
  /** For a `lines` text with a statement: the statement must be exactly one of these. */
  statements?: string[];
  fields: Record<string, FieldRule>;
  /** Names in `fields` that may be absent. */
  optional?: string[];
}

export interface RailsInstruction {
  name: string;
  /** The instruction's 8-byte discriminator as 16 lowercase hex characters. */
  discriminator: string;
}

export interface RailsProgram {
  id: Address;
  /** The program's instructions a wallet may sign; any other instruction of it is held. */
  instructions: RailsInstruction[];
}

/** The signed payload. */
export interface RailsPayload {
  v: 1;
  /** The rails file's name: lowercase letters, digits, `.`, `_` and `-`, as `make.fun`. */
  id: string;
  /** Rises with every file published under this `id`. */
  version: number;
  /** RFC 3339, UTC. */
  issued_at: string;
  /** The CAIP-2 chain id these rails are for, as `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. */
  cluster: string;
  /** Web origins (`https://host[:port]`, or `http:` on loopback) the texts and requests come from. */
  origins: string[];
  /** Keys that may pay a transaction's network fee on these rails. */
  fee_payers: Address[];
  /** Keys that may co-sign a transaction on these rails without paying for it. */
  cosigners: Address[];
  /** Programs whose listed instructions the wallet may sign, by name. */
  programs: Record<string, RailsProgram>;
  /** The counterparty's own accounts a payment may go to, by name: each the owner address. */
  accounts: Record<string, Address>;
  /** Token mints the rails pay in. */
  mints: Address[];
  /** A memo on these rails must start with one of these. */
  memo_prefixes: string[];
  texts: RailsText[];
}

export interface RailsSignature {
  /** The signer's Ed25519 public key, base58. */
  key: Address;
  /** The Ed25519 signature over the exact payload bytes, base58. */
  sig: Signature;
}

/** The file served at {@link RAILS_WELL_KNOWN_PATH}. */
export interface RailsEnvelope {
  /** Standard padded base64 of the exact payload bytes. */
  payload: string;
  signatures: RailsSignature[];
}

// ——— the zod schemas ———

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const RAILS_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TEXT_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const FIELD_NAME = /^[A-Z][A-Za-z0-9]*( [A-Za-z0-9]+)*$/;
const HEX16 = /^[0-9a-f]{16}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** CAIP-2 for the `solana` namespace: a 32-character genesis-hash reference. */
const SOLANA_CAIP2 = /^solana:[1-9A-HJ-NP-Za-km-z]{32}$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const SECONDS_RULE = /^(fresh_s|max_ttl_s):([1-9][0-9]{0,9})$/;
const ONE_OF_RULE = /^one_of:(.+)$/;

const MAX_TEXT_BYTES = 65_536;

const address = z.custom<Address>(
  (v) => typeof v === 'string' && isAddress(v),
  'expected a base58 Solana address (32 bytes)',
);

const signature = z.custom<Signature>(
  (v) => typeof v === 'string' && isSignature(v),
  'expected a base58 Ed25519 signature (64 bytes)',
);

/** A string with no line feed and no carriage return. */
const oneLine = z
  .string()
  .min(1)
  .refine((s) => !/[\r\n]/.test(s), 'expected one line');

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** `https://host[:port]` exactly as `URL.origin` writes it, or `http:` on a loopback host. */
export function isRailsOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
}

/** The alternatives of a `one_of:` rule, or null for any other rule. */
export function oneOfValues(rule: FieldRule): string[] | null {
  if (typeof rule !== 'string') return null;
  const m = ONE_OF_RULE.exec(rule);
  return m?.[1] === undefined ? null : m[1].split('|');
}

/** The seconds of a `fresh_s:` or `max_ttl_s:` rule, or null for any other rule. */
export function ruleSeconds(
  rule: FieldRule,
): { kind: 'fresh_s' | 'max_ttl_s'; seconds: number } | null {
  if (typeof rule !== 'string') return null;
  const m = SECONDS_RULE.exec(rule);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  return { kind: m[1] as 'fresh_s' | 'max_ttl_s', seconds: Number(m[2]) };
}

function isSimpleRule(v: string): v is SimpleFieldRule {
  if ((SIMPLE_FIELD_RULES as readonly string[]).includes(v)) return true;
  if (SECONDS_RULE.test(v)) return true;
  const alternatives = oneOfValues(v as SimpleFieldRule);
  if (alternatives === null) return false;
  return (
    alternatives.every((a) => a.length > 0 && !/[\r\n]/.test(a)) &&
    new Set(alternatives).size === alternatives.length
  );
}

const simpleRule = z.custom<SimpleFieldRule>(
  (v) => typeof v === 'string' && isSimpleRule(v),
  `expected a field rule: ${SIMPLE_FIELD_RULES.join(', ')}, fresh_s:<n>, max_ttl_s:<n> or one_of:<a>|<b>`,
);

/**
 * One `by_prefix` entry. `then` is the rails file's own field name, which Make.fun writes too;
 * build entries here rather than as `{ then: … }` literals, which Biome flags as thenables.
 */
export function prefixRule(prefix: string, then: PrefixThen): PrefixRule {
  return { prefix, then };
}

const prefixRuleSchema: z.ZodType<PrefixRule> = z.strictObject({
  prefix: z
    .string()
    .min(1)
    .refine((s) => !/[\r\n]/.test(s), 'expected one line'),
  // biome-ignore lint/suspicious/noThenProperty: `then` is the rails schema's field name; a PrefixRule is never awaited.
  then: z.enum(['allow', 'hold', 'payout_after_prefix']),
});

const byPrefixRule: z.ZodType<ByPrefixRule> = z
  .strictObject({ by_prefix: z.array(prefixRuleSchema).min(1) })
  .refine(
    (r) => new Set(r.by_prefix.map((p) => p.prefix)).size === r.by_prefix.length,
    'by_prefix lists a prefix twice',
  );

export const FieldRuleSchema: z.ZodType<FieldRule> = z.union([simpleRule, byPrefixRule]);

function unique<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

/**
 * Each line a text's `first_line` stands for, as the recogniser reads it: every
 * {@link HOST_PLACEHOLDER} the host (`host[:port]`) of one of `origins`, the same one for every
 * placeholder; ASCII lowercase, since the recogniser takes the host in any case. A first line
 * with no placeholder stands for itself alone. An origin that is no URL stands for nothing.
 */
export function firstLineExpansions(firstLine: string, origins: readonly string[]): string[] {
  const lower = (v: string) => v.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const parts = firstLine.split(HOST_PLACEHOLDER);
  if (parts.length === 1) return [lower(firstLine)];
  const out = new Set<string>();
  for (const origin of origins) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      continue;
    }
    out.add(lower(parts.join(host)));
  }
  return [...out];
}

/**
 * True when two texts' first lines could be told apart only by what follows them:
 * some line one stands for ({@link firstLineExpansions}, over `origins`) equals, starts or is
 * the start of some line the other stands for. So `{host} account change v1` meets
 * `make.fun account change v1` when `make.fun` is one of `origins`. One file never lists two such
 * texts, and an update that adds one beside a pinned text is the owner's.
 */
export function firstLinesOverlap(a: string, b: string, origins: readonly string[]): boolean {
  const theirs = firstLineExpansions(b, origins);
  return firstLineExpansions(a, origins).some((x) =>
    theirs.some((y) => x.startsWith(y) || y.startsWith(x)),
  );
}

const uniqueAddresses = z.array(address).refine(unique, 'lists an address twice');

export const RailsTextSchema: z.ZodType<RailsText> = z
  .strictObject({
    id: z.string().regex(TEXT_ID, 'expected a text id: lowercase letters, digits, _ and -'),
    first_line: oneLine,
    shape: z.enum(['lines', 'segments']),
    effect: z.enum(TEXT_EFFECTS),
    max_bytes: z.int().min(1).max(MAX_TEXT_BYTES),
    statements: z.array(oneLine).min(1).refine(unique, 'lists a statement twice').optional(),
    fields: z.record(z.string(), FieldRuleSchema),
    optional: z.array(z.string()).refine(unique, 'names a field twice').optional(),
  })
  .superRefine((t, ctx) => {
    const names = Object.keys(t.fields);
    if (names.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: 'a text lists at least one field',
      });
    }
    for (const name of names) {
      const pseudo = name === ADDRESS_LINE || name === STATEMENT_LINE;
      if (pseudo && t.shape !== 'lines') {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', name],
          message: `${name} is a field of a lines text only`,
        });
      } else if (!pseudo && !FIELD_NAME.test(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', name],
          message: 'expected a field name: words of letters and digits, the first capitalised',
        });
      }
    }
    if (names.filter((n) => typeof t.fields[n] !== 'string').length > 1) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'at most one field is by_prefix' });
    }
    if (t.statements !== undefined && !(STATEMENT_LINE in t.fields)) {
      ctx.addIssue({
        code: 'custom',
        path: ['statements'],
        message: `statements need the ${STATEMENT_LINE} field`,
      });
    }
    for (const name of t.optional ?? []) {
      if (!(name in t.fields)) {
        ctx.addIssue({
          code: 'custom',
          path: ['optional'],
          message: `optional names ${name}, which fields does not list`,
        });
      }
    }
    if (t.shape === 'segments' && t.first_line.includes('; ')) {
      ctx.addIssue({
        code: 'custom',
        path: ['first_line'],
        message: 'the first segment of a segments text holds no "; "',
      });
    }
  });

export const RailsInstructionSchema: z.ZodType<RailsInstruction> = z.strictObject({
  name: z.string().regex(NAME, 'expected an instruction name in snake_case'),
  discriminator: z.string().regex(HEX16, 'expected 16 lowercase hex characters'),
});

export const RailsProgramSchema: z.ZodType<RailsProgram> = z
  .strictObject({ id: address, instructions: z.array(RailsInstructionSchema).min(1) })
  .superRefine((p, ctx) => {
    if (!unique(p.instructions.map((i) => i.name))) {
      ctx.addIssue({
        code: 'custom',
        path: ['instructions'],
        message: 'names an instruction twice',
      });
    }
    if (!unique(p.instructions.map((i) => i.discriminator))) {
      ctx.addIssue({
        code: 'custom',
        path: ['instructions'],
        message: 'lists a discriminator twice',
      });
    }
  });

export const RailsPayloadSchema: z.ZodType<RailsPayload> = z
  .strictObject({
    v: z.literal(RAILS_PAYLOAD_FORMAT),
    id: z.string().regex(RAILS_ID, 'expected a rails id: lowercase letters, digits, ., _ and -'),
    version: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    issued_at: z.string().regex(RFC3339_UTC, 'expected an RFC 3339 UTC time'),
    cluster: z.string().regex(SOLANA_CAIP2, 'expected a solana CAIP-2 chain id'),
    origins: z
      .array(z.string().refine(isRailsOrigin, 'expected an https origin (http on loopback)'))
      .min(1)
      .refine(unique, 'lists an origin twice'),
    fee_payers: uniqueAddresses,
    cosigners: uniqueAddresses,
    programs: z.record(
      z.string().regex(NAME, 'expected a program name in snake_case'),
      RailsProgramSchema,
    ),
    accounts: z.record(z.string().regex(NAME, 'expected an account name in snake_case'), address),
    mints: uniqueAddresses,
    memo_prefixes: z.array(oneLine).refine(unique, 'lists a memo prefix twice'),
    texts: z.array(RailsTextSchema),
  })
  .superRefine((p, ctx) => {
    if (!unique(p.texts.map((t) => t.id))) {
      ctx.addIssue({ code: 'custom', path: ['texts'], message: 'names a text id twice' });
    }
    p.texts.forEach((text, i) => {
      const other = p.texts
        .slice(0, i)
        .find((t) => firstLinesOverlap(t.first_line, text.first_line, p.origins));
      if (other !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['texts', i, 'first_line'],
          message: `the texts ${other.id} and ${text.id} have first lines that are equal or one the start of the other, with {host} read as each of the file's origins`,
        });
      }
    });
    if (!unique(Object.values(p.programs).map((program) => program.id))) {
      ctx.addIssue({ code: 'custom', path: ['programs'], message: 'lists a program id twice' });
    }
    for (const [name, program] of Object.entries(p.programs)) {
      if (isBuiltinProgram(program.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['programs', name, 'id'],
          message: `${program.id} is a builtin program, which no rails file may list as its own`,
        });
      }
    }
    if (Number.isNaN(Date.parse(p.issued_at))) {
      ctx.addIssue({ code: 'custom', path: ['issued_at'], message: 'not a real time' });
    }
  });

export const RailsSignatureSchema: z.ZodType<RailsSignature> = z.strictObject({
  key: address,
  sig: signature,
});

export const RailsEnvelopeSchema: z.ZodType<RailsEnvelope> = z.strictObject({
  payload: z.string().min(1).regex(BASE64, 'expected standard padded base64'),
  signatures: z
    .array(RailsSignatureSchema)
    .min(1)
    .refine((s) => unique(s.map((x) => x.key)), 'lists a signing key twice'),
});

/** The well-known URL of an origin's rails file. */
export function railsUrl(origin: string): string {
  return new URL(RAILS_WELL_KNOWN_PATH, origin).href;
}

/** The 16-hex discriminator of an instruction from its first 8 data bytes. */
export function discriminatorHex(bytes: ArrayLike<number>): string {
  if (bytes.length < 8) throw new RangeError('a discriminator is 8 bytes');
  let hex = '';
  for (let i = 0; i < 8; i++) hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  return hex;
}
