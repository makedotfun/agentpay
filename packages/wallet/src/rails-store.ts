import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { readCapped } from '@agentpay/sdk';
import { type RuleId, resolveChain } from '@agentpay/solana/contract';
import {
  BUILTIN_PUBLISHERS,
  decodePayloadBase64,
  HOST_PLACEHOLDER,
  isBuiltinPublisher,
  isLoopbackRailsOrigin,
  isRailsOrigin,
  type ListedPublisher,
  type OpenedRails,
  openRails,
  publisherById,
  publisherFor,
  RAILS_WELL_KNOWN_PATH,
  RailsError,
  type RailsPayload,
  type RailsPublisher,
  railsForOrigin,
  railsIdOf,
  railsOriginOf,
  railsUpdate,
  railsUrl,
  type SignedRailsPayload,
  sameParty,
  standsInFor,
} from '@agentpay/solana/rails';
import {
  type RailsAddAnswer,
  type RailsEntry,
  type RailsPending,
  type RailsPendingAccept,
  WalletError,
} from './api.ts';
import { loadPolicy, OWNER_CHANGES } from './policy.ts';

/**
 * The rails the wallet pinned: each signed envelope stored exactly as it came at
 * `<AGENTPAY_HOME>/rails/<id>.<cluster>.json` (0600, in a 0700 directory).
 *
 * A rails file speaks only for its own origins. Every file's `origins` are hosts of its own `id`
 * (the id itself or a subdomain of it, and never one that falls under another known publisher more
 * specific than its own), and no text's first line or statement spells another known publisher's
 * id, unless both are one party: built-ins of one registrable name (Make.fun's site and dev site
 * share their headers), or a loopback site the owner lists as standing in for one
 * (`stands_in_for`). Fetched from an origin, its `id` is that origin's hostname and its `origins`
 * list that origin. No two pinned ids on one cluster share an origin, a fee payer or cosigner key,
 * or a program.
 *
 * The first pin of an `id` on a cluster needs nobody only for a publisher agentpay ships or the
 * owner lists under `rails.publishers` in `policy.json`, and then only when the file is signed by
 * one of the publisher's keys or, with none on record, was fetched from the publisher's own origin
 * (TLS, or loopback for a listed test origin): a local file never sets a publisher's keys. Anything
 * else is `RAILS_NEEDS_OWNER` (exit 5) naming the policy field. Once agentpay ships a built-in
 * publisher's keys, every file for it is signed by those keys alone.
 *
 * A later file must be signed by a pinned key (with shipped keys, a shipped one) at a higher
 * `version` (`railsUpdate`): a narrowing or a key rotation applies by itself; a
 * widening the wallet's gate and caps bound applies by itself when it was fetched from one of the
 * pinned file's own origins; anything else is held. What the wallet signs for on a program's word
 * (a program, an instruction of a program, a fee payer) is added by itself only when the file is
 * signed by a key agentpay ships for the publisher or the owner lists for it under
 * `rails.publishers[].keys`: a key the wallet learned from the publisher's own file
 * (at the first fetch, or rotated in by a later file) holds it for the owner, since a program can
 * act one way when simulated and another when it lands. A held update leaves the pin as it is, is kept
 * beside it as `<id>.<cluster>.pending.json` (0600) with its held lines and when it was first
 * seen, which `rails list` and `status` show, and is `RAILS_NEEDS_OWNER` until the owner lists
 * its entry under `rails.accept`. No flag, variable or tool changes that split.
 *
 * An entry accepts the file the owner saw, never a label: it names the file by
 * its digest, `<id>@<version>#<digest>` ({@link railsAcceptEntry}), and applies a file only when
 * its id, version and digest all match. The digest covers the signed file as it came, cluster
 * included, so another file arriving under that version (or the same version on another cluster)
 * is held in the pending file's place under an entry of its own, whatever was listed before it
 * came. `rails list` and `status` print, for each pending file, its `entry` and what the listed
 * entries do for it now (`accept`, `accept_why`), in the words its hold gives.
 *
 * `ensureRails` pins an origin's rails on first use, and `refreshRails` fetches a pinned one's
 * again: when a signing operation's pinned file cannot explain the bytes, and
 * before judging when the pin was last fetched over 6 hours ago. A fetch that fails changes
 * nothing.
 *
 * Every read verifies again: a stored file that no longer verifies is `RAILS_UNREADABLE` naming
 * it, never skipped. Only `pinnedRails`, `ensureRails` and `refreshRails` run on the signing path.
 *
 * A fetched file the store refuses is said by its class ({@link RAILS_REFUSALS}) and a count, in
 * words the wallet holds, and never in a word of its own: no key it names, no value, no path into
 * it, no string from it. Nothing has verified it, and whoever answers at the publisher's origin
 * could otherwise put sentences of their choosing before the agent and the owner in the wallet's
 * voice. A file read from a path the owner names is refused with what it holds, as it was read.
 */

/** Under `<AGENTPAY_HOME>`. */
export const RAILS_DIR = 'rails';
/** The most a rails file may be, fetched or read. */
export const RAILS_MAX_BYTES = 1_048_576;
export const RAILS_FETCH_TIMEOUT_MS = 10_000;
/** How long a first use (`ensureRails`) or a refetch (`refreshRails`) waits for a rails file. */
export const RAILS_FIRST_USE_TIMEOUT_MS = 3_000;
/** A pin last fetched longer ago than this is fetched again before a signing operation judges. */
export const RAILS_STALE_AFTER_MS: number = 6 * 60 * 60 * 1000;
/** How long that stale-pin fetch may take: Make.fun's provider kills a signer at 10 s. */
export const RAILS_STALE_TIMEOUT_MS = 2_000;
/**
 * A process fetches one publisher's file again at most this often (`refreshRails`): once for a
 * one-shot CLI call; a long-running signer (the MCP server, the signer daemon) still meets a
 * publisher's next update.
 */
export const RAILS_REFETCH_EVERY_MS: number = 10 * 60 * 1000;

/**
 * The first answers a signing operation refetches the rails for and judges once more: the
 * pinned file could not explain what it was asked to sign.
 */
export const RAILS_REFETCH_RULES: ReadonlySet<string> = new Set<RuleId>([
  'text_unrecognised',
  'unexplained_instruction',
  'unlisted_program_instruction',
  'destination_needs_owner',
  'fee_payer_not_pinned',
  'mint_not_allowed',
]);

/**
 * Why the store refuses a rails file, from a fixed list the code owns: `format`, no envelope or
 * payload this release reads, or a fetched one past {@link RAILS_FETCHED_CAPS}; `signature`, a
 * signature that does not verify, or none; `key`, signed by no key that speaks for its id;
 * `cluster`, another cluster's; `version`, not newer than the pin; `size`, over `RAILS_MAX_BYTES`;
 * `origin`, it speaks for an origin not its own; `text`, one of its texts spells another
 * publisher; `shared`, an origin, a key or a program another pinned id holds. A fetched file it
 * refuses is said by these alone.
 */
export const RAILS_REFUSALS = [
  'format',
  'signature',
  'key',
  'cluster',
  'version',
  'size',
  'origin',
  'text',
  'shared',
] as const;
export type RailsRefusal = (typeof RAILS_REFUSALS)[number];

const REFUSAL_WORDS: Readonly<Record<RailsRefusal, string>> = {
  format: 'its format',
  signature: 'its signature',
  key: 'its signing key',
  cluster: 'its cluster',
  version: 'a version not newer than the pin',
  size: 'its size',
  origin: 'the origins it speaks for',
  text: 'a text spelling another publisher',
  shared: 'what another rails id holds',
};

/**
 * What a refusal of class `refusal` is said as: its fixed words, and how many problems when
 * `count` is given (the store counts a format's problems only).
 */
export function railsRefusalWords(refusal: RailsRefusal, count?: number): string {
  const words = REFUSAL_WORDS[refusal];
  return count === undefined
    ? words
    : `${words} (${count} ${count === 1 ? 'problem' : 'problems'})`;
}

/** The most a refused refetch's note says, in characters. */
const REFUSED_NOTE_MAX = 160;

/**
 * The note of a refetched file the store refused: the pinned rails' id, the refusal's class and
 * count, and that the pinned version stays in use, naming that version and its cluster while the
 * note fits in 160 characters. Every word is the wallet's: the id, version and cluster are the
 * pin's, never the refused file's.
 */
export function railsRefusedNote(
  id: string,
  version: number,
  cluster: string,
  refusal: RailsRefusal,
  count?: number,
): string {
  const words = railsRefusalWords(refusal, count);
  const said = `the rails file ${id} serves now was refused for ${words}`;
  const notes = [
    `${said}, so version ${version} pinned on ${cluster} stays in use`,
    `${said}, so the pinned version ${version} stays in use`,
    `${said}; the pinned version stays in use`,
    // A rails id is at most 64 characters, so this one always fits.
    `${id}: rails file refused for ${words}; the pinned version stays in use`,
  ];
  return notes.find((note) => note.length <= REFUSED_NOTE_MAX) ?? (notes[3] as string);
}

/** A rails file refused (`RAILS_REFUSED`), with the class and count a note says it by. */
class RailsFileRefused extends WalletError {
  readonly refusal: RailsRefusal;
  readonly count: number | undefined;

  constructor(refusal: RailsRefusal, message: string, count?: number) {
    super('RAILS_REFUSED', message);
    this.refusal = refusal;
    this.count = count;
  }
}

/** `<id>.<cluster>.json`; an id may hold dots, a Solana CAIP-2 cluster never does. */
const STORED_NAME = /^([a-z0-9][a-z0-9._-]{0,63})\.(solana:[1-9A-HJ-NP-Za-km-z]{32})\.json$/;
/** A rails id: a publisher's host name, as a stored file's name spells it. */
const RAILS_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A stored pin, or a file kept beside it for the same id and cluster (a pending update). */
const KEPT_FOR_ID =
  /^([a-z0-9][a-z0-9._-]{0,63})\.solana:[1-9A-HJ-NP-Za-km-z]{32}(?:\.[^/]+)?\.json$/;
/** What a held update is kept as, beside its pin (`KEPT_FOR_ID` names it too). */
const PENDING_SUFFIX = '.pending.json';

/** A verified stored rails file: the payload, its signers and where it is. */
export interface PinnedRails extends SignedRailsPayload {
  path: string;
}

/** What the store reads of the policy: who publishes rails, which widenings the owner accepted. */
export interface RailsTrust {
  /** `rails.publishers`. */
  publishers: readonly ListedPublisher[];
  /** `rails.accept`: `<id>@<version>#<digest>` each ({@link railsAcceptEntry}). */
  accept: readonly string[];
  /** The policy file, as a refusal names it. */
  path: string;
}

export interface RailsStoreOptions {
  /** `AGENTPAY_HOME`. */
  home: string;
  /** Default the global `fetch`; tests inject one. */
  fetch?: typeof fetch;
  /** Default `RAILS_FETCH_TIMEOUT_MS`; a first use waits at most `RAILS_FIRST_USE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** The policy's rails section; default read from `<home>/policy.json` at each add. */
  trust?: () => RailsTrust;
  /**
   * The publishers agentpay ships, with their keys: default `BUILTIN_PUBLISHERS`. Only a test
   * passes another list: no test holds the secret of a key agentpay ships, so one that pins from a
   * built-in origin ships a key it made, or none, to prove either side of the shipped-keys rule.
   */
  builtins?: readonly RailsPublisher[];
  /** Default the wall clock: a pin's age, a held update's first sight. */
  now?: () => Date;
  /**
   * Where a note for whoever runs the wallet goes, one line each: a refetched file the store
   * refused, while the pin stays (`refreshRails`), by its class and count ({@link railsRefusedNote}).
   * Default standard error, as the service's own notes. Never a key, and never a word of the file.
   */
  note?: (line: string) => void;
}

/**
 * What `refreshRails` did: nothing new (`already`), a newer file applied
 * (`updated`), a newer file held for the owner (`held`, its `why` naming its `rails.accept` entry and
 * the held lines), or nothing fetched that could be weighed (`no_rails`, with why). Only `updated`
 * changes what judges; nothing here is a refusal of its own. A `no_rails` whose publisher served a
 * file the store refused (a format this release does not read, a signature or key it does not
 * take, another cluster's) carries `note`, which is its `why` too: the refusal's class and count,
 * and that the pin stays in use, as the store's note says it ({@link railsRefusedNote}).
 */
export type RefreshRailsAnswer =
  | { applied: 'already' | 'updated'; id: string; origin: string }
  | { applied: 'held'; id: string; origin: string; why: string }
  | { applied: 'no_rails'; origin: string; why: string; note?: string };

/** A held update as it is kept: the publisher's file as it came, and what the wallet made of it. */
interface PendingRecord {
  v: 1;
  id: string;
  cluster: string;
  version: number;
  held: string[];
  first_seen: string;
  /** Where it came from: the URL fetched, or the file read. */
  from: string;
  /** The signed envelope, exactly as it came: what its `rails.accept` entry's digest covers. */
  file: string;
}

/**
 * The digest a `rails.accept` entry names a rails file by: the whole sha256 of
 * the signed file as it came, 64 lowercase hex characters, over its UTF-8 text: the text a pending
 * record keeps (`file`), the store evaluates, and a pin is written from.
 */
function railsFileDigest(file: string): string {
  return createHash('sha256').update(file, 'utf8').digest('hex');
}

/** The `rails.accept` entry that accepts `file`, version `version` of the rails `id`, and no other. */
function railsAcceptEntry(id: string, version: number, file: string): string {
  return `${id}@${version}#${railsFileDigest(file)}`;
}

/**
 * What `ensureRails` did: the origin's rails are pinned (`already`, or just now), or the contract
 * rule and `why` a signing operation answers with (`no_rails` naming the lift, `rails_needs_owner`,
 * or `usage` for an `--origin` that is no origin).
 */
export type EnsureRailsAnswer =
  | {
      ok: true;
      applied: 'already' | RailsAddAnswer['applied'];
      /** The rails id now pinned for the origin. */
      id: string;
      origin: string;
    }
  | { ok: false; rule: Extract<RuleId, 'no_rails' | 'rails_needs_owner' | 'usage'>; why: string };

/** A file to pin, as it came: its text, where it came from, and the origin when it was fetched. */
interface Source {
  text: string;
  where: string;
  origin?: string;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/** The most of a stored file's own words a refusal quotes, in characters. */
const QUOTE_MAX = 160;

/**
 * `text` as a refusal may quote it: each control character (C0, DEL and C1) a space, and cut to
 * `QUOTE_MAX` characters, an ellipsis marking the cut. For a stored file, verified as it was
 * stored, whose schema errors name its own keys: a line break or a terminal escape never reaches
 * whoever reads the refusal, nor more than a line of the file.
 */
function plainQuote(text: string): string {
  const plain = [...text]
    .map((c) => {
      const code = c.charCodeAt(0);
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : c;
    })
    .join('');
  const chars = [...plain];
  return chars.length <= QUOTE_MAX ? plain : `${chars.slice(0, QUOTE_MAX - 1).join('')}…`;
}

/**
 * `from` refused for `refusal`. A fetched file is said by its class and `count`, then `said`:
 * words the wallet holds (the origin it fetched, a pinned or known publisher's id, a policy field),
 * never the file's. A file read from a path the owner named is refused with `local`, which may
 * quote what it holds.
 */
function refusedFile(
  from: Source,
  refusal: RailsRefusal,
  local: string,
  said?: string,
  count?: number,
): RailsFileRefused {
  const message =
    from.origin === undefined
      ? local
      : `${from.where} is refused for ${railsRefusalWords(refusal, count)}` +
        (said === undefined ? '' : `: ${said}`);
  return new RailsFileRefused(refusal, message, count);
}

/**
 * The most of a fetched rails file the store lets the schema read. The schema weighs every pair of
 * a file's texts by their first lines, each `{host}` read as every origin the file lists, so its
 * work grows with the square of the texts and of the origins and with each line's length: past
 * these, a file is refused for its format before the schema reads it, one problem for each cap it
 * is past, and a file within them is judged as any other. These are limits of the file's format:
 * a released wallet keeps them, so a publisher's file past one is refused by every wallet in the
 * field. Each is several times what Make.fun's file holds (10 texts, one origin, first lines of at
 * most 65 characters, field names of at most 15), texts most of all, since a publisher adds them as
 * it adds ways to sign in or pay. With every cap met, the schema's comparisons are about 290,000
 * short steps, a few milliseconds.
 *
 * The file's other lists are capped too, since the gate reads each one against every transaction
 * on its rail (a wallet-paid transfer is matched by deriving each listed account's token account
 * for each mint it moves): fee payers, cosigners, programs and each program's instructions, the
 * accounts (each name holds one address), mints and memo prefixes. Make.fun's file holds 3 fee
 * payers, 3 cosigners, 2 programs of 8 and 2 instructions, 2 accounts, 1 mint and 1 memo prefix.
 */
export const RAILS_FETCHED_CAPS = {
  /** Texts. */
  texts: 64,
  /** Origins listed. */
  origins: 8,
  /** A text's first line, in characters, with each `{host}` read as the longest host listed. */
  firstLine: 256,
  /** The name of a text's field, in characters. */
  fieldName: 64,
  /** Fee payers. */
  feePayers: 32,
  /** Cosigners. */
  cosigners: 32,
  /** Programs. */
  programs: 16,
  /** One program's instructions. */
  instructions: 64,
  /** Accounts, each name one address. */
  accounts: 64,
  /** Mints. */
  mints: 32,
  /** Memo prefixes. */
  memoPrefixes: 32,
} as const;

/** The number of entries in a payload member: an array's items, an object's keys, else none. */
function entriesIn(member: unknown): number {
  if (Array.isArray(member)) return member.length;
  if (typeof member === 'object' && member !== null) return Object.keys(member).length;
  return 0;
}

/**
 * How many of {@link RAILS_FETCHED_CAPS} a fetched file's payload is past, read with no schema and
 * looking at no more texts, origins or programs than the caps allow; zero when it is within them, or
 * is no envelope whose payload is JSON: `openRails` refuses that as it always has, by its signature
 * first. A program past the instructions cap counts once, however many are.
 */
function pastFetchedCaps(text: string): number {
  let payload: unknown;
  try {
    const envelope: unknown = JSON.parse(text);
    const encoded = (envelope as { payload?: unknown } | null)?.payload;
    if (typeof encoded !== 'string') return 0;
    const bytes = decodePayloadBase64(encoded);
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return 0;
  }
  if (typeof payload !== 'object' || payload === null) return 0;
  const { texts, origins, fee_payers, cosigners, programs, accounts, mints, memo_prefixes } =
    payload as Record<string, unknown>;
  const programList =
    typeof programs === 'object' && programs !== null && !Array.isArray(programs)
      ? Object.values(programs)
      : [];
  const longProgram = programList
    .slice(0, RAILS_FETCHED_CAPS.programs)
    .some(
      (program) =>
        entriesIn((program as { instructions?: unknown } | null)?.instructions) >
        RAILS_FETCHED_CAPS.instructions,
    );
  const pastLists = [
    entriesIn(fee_payers) > RAILS_FETCHED_CAPS.feePayers,
    entriesIn(cosigners) > RAILS_FETCHED_CAPS.cosigners,
    entriesIn(programs) > RAILS_FETCHED_CAPS.programs,
    longProgram,
    entriesIn(accounts) > RAILS_FETCHED_CAPS.accounts,
    entriesIn(mints) > RAILS_FETCHED_CAPS.mints,
    entriesIn(memo_prefixes) > RAILS_FETCHED_CAPS.memoPrefixes,
  ].filter(Boolean).length;
  const listed = Array.isArray(origins) ? origins : [];
  const written = Array.isArray(texts) ? texts : [];
  let hostMax = 0;
  for (const origin of listed.slice(0, RAILS_FETCHED_CAPS.origins)) {
    try {
      // As the schema reads `{host}`: the origin's host and port.
      if (typeof origin === 'string') hostMax = Math.max(hostMax, new URL(origin).host.length);
    } catch {
      // No URL: the schema refuses it, and reads it as no host.
    }
  }
  let longLine = false;
  let longName = false;
  for (const entry of written.slice(0, RAILS_FETCHED_CAPS.texts)) {
    const { first_line: line, fields } = (entry ?? {}) as {
      first_line?: unknown;
      fields?: unknown;
    };
    if (typeof line === 'string') {
      const hosts = line.split(HOST_PLACEHOLDER).length - 1;
      const read = line.length + hosts * Math.max(0, hostMax - HOST_PLACEHOLDER.length);
      if (read > RAILS_FETCHED_CAPS.firstLine) longLine = true;
    }
    if (typeof fields === 'object' && fields !== null) {
      if (Object.keys(fields).some((name) => name.length > RAILS_FETCHED_CAPS.fieldName)) {
        longName = true;
      }
    }
  }
  return (
    pastLists +
    [
      written.length > RAILS_FETCHED_CAPS.texts,
      listed.length > RAILS_FETCHED_CAPS.origins,
      longLine,
      longName,
    ].filter(Boolean).length
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

/**
 * `rails add`'s source as an origin, or undefined when it is a file path. A refusal names what the
 * argument must be, never the argument: an agent may put anything there.
 */
function originOf(source: string): string | undefined {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(source)) return undefined;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new WalletError(
      'USAGE',
      'rails add takes an https origin (as https://make.fun) or a file path, and the argument ' +
        'given starts as a URL but is not one',
    );
  }
  const bare =
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    (url.pathname === '/' || url.pathname === RAILS_WELL_KNOWN_PATH);
  if (!bare) {
    throw new WalletError(
      'USAGE',
      'rails add takes the origin alone (as https://make.fun), with no path, query or ' +
        `credentials: its ${RAILS_WELL_KNOWN_PATH} is fetched`,
    );
  }
  if (!isRailsOrigin(url.origin)) {
    throw new WalletError(
      'USAGE',
      'rails add takes an https origin (as https://make.fun); http is taken on loopback only',
    );
  }
  return url.origin;
}

/** True when `host` is `id` or a subdomain of it. */
function hostOfId(host: string, id: string): boolean {
  return host === id || host.endsWith(`.${id}`);
}

/**
 * True when `text` spells the host `id` (ASCII case-insensitive) as a host of its own: not inside
 * a longer label (`notmake.fun`) nor a longer name (`make.fun.example`); a subdomain of it
 * (`www.make.fun`) spells it too.
 */
function spellsHost(text: string, id: string): boolean {
  const lower = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  for (let at = lower.indexOf(id); at >= 0; at = lower.indexOf(id, at + 1)) {
    const before = lower[at - 1];
    const after = lower.slice(at + id.length);
    const joinedBefore = before !== undefined && /[a-z0-9-]/.test(before);
    const joinedAfter = /^[a-z0-9-]/.test(after) || /^\.[a-z0-9]/.test(after);
    if (!joinedBefore && !joinedAfter) return true;
  }
  return false;
}

/** The keys a file names: its fee payers and cosigners. */
function keysOf(payload: RailsPayload): Set<string> {
  return new Set([...payload.fee_payers, ...payload.cosigners]);
}

/**
 * How a held first pin of `id` is lifted: the wallet owner lists its site under
 * `rails.publishers`, by its id and origin. It names the field and whose it is, and prints no JSON
 * to paste and no command to run. For a loopback origin it also says what a local
 * copy of a built-in publisher's site needs ({@link standInLift}).
 */
function liftFor(id: string, origin: string | undefined, trust: RailsTrust): string {
  const at = origin ?? `https://${id}`;
  const standIn = isLoopbackRailsOrigin(at) ? `; ${standInLift()}` : '';
  return (
    `the wallet owner lists the site under rails.publishers in ${trust.path}, by its id ${id} ` +
    `and its origin ${at} (and its keys, for a file added from a path)${standIn}; ` +
    OWNER_CHANGES
  );
}

/**
 * What `rails.accept` does for the file whose entry is `entry`, version `version` of rails `id`:
 * `entry` listed, another entry for the same id and version listed (naming another file), or none.
 */
function acceptOf(
  entry: string,
  id: string,
  version: number,
  trust: RailsTrust,
): { accept: RailsPendingAccept; others: string[] } {
  if (trust.accept.includes(entry)) return { accept: 'listed', others: [] };
  const others = trust.accept.filter((listed) => listed.startsWith(`${id}@${version}#`));
  return { accept: others.length > 0 ? 'not_this_file' : 'none', others };
}

/**
 * What `rails.accept` does for a pending file, in the words both its hold and `status` give, the
 * owner's step first and why after. `entry` is the file's own `<id>@<version>#<digest>`, and
 * `others` the entries listed for its id and version that name another file. Each names the field
 * and whose it is, and no command or JSON.
 */
function acceptWords(
  accept: RailsPendingAccept,
  entry: string,
  others: readonly string[],
  version: number,
  trust: RailsTrust,
): string {
  if (accept === 'listed') {
    return (
      `The wallet owner accepted it by listing ${entry} under rails.accept in ${trust.path}: the ` +
      'wallet applies it the next time it fetches this file, and taking the entry out leaves it ' +
      `waiting; ${OWNER_CHANGES}`
    );
  }
  const step =
    `The wallet owner accepts it by listing ${entry} under rails.accept in ${trust.path}, exactly ` +
    `as written here and in the wallet's status; ${OWNER_CHANGES}. An entry names the one file it ` +
    'accepts by the digest after its #, so one without it, or naming another file, applies nothing';
  if (accept === 'none') return step;
  const listed = others.join(' and ');
  return (
    `${step}: ${listed} ${others.length === 1 ? 'is' : 'are'} listed there, naming another ` +
    `version ${version} file than this one, so the wallet holds this one in its place`
  );
}

/**
 * A loopback site serving a local copy of a built-in publisher's site is pinned
 * only with `stands_in_for` on its `rails.publishers` entry, naming that publisher.
 */
function standInLift(): string {
  return (
    "a local copy of a built-in publisher's site also needs stands_in_for on that entry, naming " +
    `the publisher it stands in for (${BUILTIN_PUBLISHERS.map((p) => p.id).join(' or ')})`
  );
}

export class RailsStore {
  readonly home: string;
  /** `<home>/rails`. */
  readonly dir: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly trust: () => RailsTrust;
  private readonly builtins: readonly RailsPublisher[];
  private readonly now: () => Date;
  private readonly note: (line: string) => void;
  /**
   * This process's refetches, by cluster and the origin fetched: when, and what each answered
   * (`refreshRails` fetches one at most every `RAILS_REFETCH_EVERY_MS`).
   */
  private readonly refetched = new Map<
    string,
    { at: number; answer: Promise<RefreshRailsAnswer> }
  >();

  constructor(options: RailsStoreOptions) {
    this.home = resolve(options.home);
    this.dir = join(this.home, RAILS_DIR);
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? RAILS_FETCH_TIMEOUT_MS;
    this.trust =
      options.trust ??
      (() => {
        const loaded = loadPolicy(this.home, {});
        return { ...loaded.file.rails, path: loaded.path };
      });
    this.builtins = options.builtins ?? BUILTIN_PUBLISHERS;
    this.now = options.now ?? (() => new Date());
    this.note = options.note ?? ((line: string) => void process.stderr.write(`${line}\n`));
  }

  /** Where the rails `id` on `cluster` is stored. */
  pathOf(id: string, cluster: string): string {
    return join(this.dir, `${id}.${cluster}.json`);
  }

  /** Where a held update of the rails `id` on `cluster` is kept, beside its pin. */
  pendingPathOf(id: string, cluster: string): string {
    return join(this.dir, `${id}.${cluster}${PENDING_SUFFIX}`);
  }

  /**
   * Pins a rails file: `source` is an origin (`https:`, or `http:` on loopback; its well-known
   * file is fetched) or a local path. Refused (`RAILS_REFUSED`): a file that does not verify,
   * speaks for an origin or a publisher not its own, shares a key, program or origin with another
   * pinned id, or, as an update, is signed by no pinned key or is not newer. Held for the owner
   * (`RAILS_NEEDS_OWNER`): a first pin of a publisher nobody listed, or one from a local file that
   * no key on record signed; an update that widens what is pinned and that no `rails.accept` entry
   * accepts (an entry names the one file it accepts by id, version and digest).
   *
   * An origin is judged before anything is fetched: one whose publisher agentpay does not ship,
   * the policy does not list and no pinned file names is held with no request sent to it. For a
   * known one, a fetch that fails or serves no file that opens is `NO_RAILS` (exit 6), as first
   * use answers it.
   */
  async addRails(source: string): Promise<RailsAddAnswer> {
    const origin = originOf(source);
    if (origin === undefined) {
      const from = this.readSource(source);
      return this.pin(from, this.opened(from), this.trust());
    }
    const trust = this.trust();
    const id = railsIdOf(origin);
    if (publisherFor(origin, trust.publishers) === null && !this.pinnedAnywhere(id)) {
      // Nothing is sent to a site nobody vouched for: whatever it serves, its pin is the owner's.
      throw new WalletError(
        'RAILS_NEEDS_OWNER',
        `${origin} is no rails publisher agentpay ships or the policy lists, so its first pin is ` +
          `the owner's and nothing was fetched from it: ${liftFor(id, origin, trust)}`,
      );
    }
    let from: Source;
    let next: OpenedRails;
    try {
      from = await this.fetchSource(origin, this.timeoutMs);
      next = this.opened(from);
    } catch (error) {
      if (!(error instanceof WalletError) || error.code !== 'RAILS_REFUSED') throw error;
      throw new WalletError(
        'NO_RAILS',
        `${origin} serves no rails file that opens, so nothing was pinned: ${error.message}`,
      );
    }
    return this.pin(from, next, trust);
  }

  /** True when a rails file of `id` is stored for any cluster (an update needs no listing). */
  private pinnedAnywhere(id: string): boolean {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (errno(error) === 'ENOENT') return false;
      throw error;
    }
    return names.some((name) => STORED_NAME.exec(name)?.[1] === id);
  }

  /**
   * The files `removeRails(id)` removes: each stored `<id>.<cluster>.json` and any file kept beside
   * one for the same id and cluster (`<id>.<cluster>.<anything>.json`, as a pending update), read by
   * name only, so a pin that no longer verifies is listed too. An id that is no rails id's form is
   * `USAGE`, naming no value; nothing pinned answers `[]`.
   */
  keptFor(id: string): string[] {
    if (!RAILS_ID.test(id)) {
      throw new WalletError(
        'USAGE',
        'a rails id is a publisher host name, as make.fun (rails list names them), and the id ' +
          'given is not one',
      );
    }
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (errno(error) === 'ENOENT') return [];
      throw error;
    }
    return names
      .sort()
      .filter((name) => KEPT_FOR_ID.exec(name)?.[1] === id)
      .map((name) => join(this.dir, name));
  }

  /**
   * Drops the pin of rails `id` on every cluster (`rails remove <id>`, the owner's verb): the files
   * {@link keptFor} names, and answers those it removed. With first use pinning a known publisher
   * by itself, this resets trust in `id`: its next pin is a first pin.
   */
  removeRails(id: string): string[] {
    const removed: string[] = [];
    for (const path of this.keptFor(id)) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (errno(error) === 'ENOENT') continue;
        throw error;
      }
      removed.push(path);
    }
    return removed;
  }

  /**
   * First use: makes sure rails are pinned for `origin` on `chain` before a
   * signing operation judges against them. Pinned already: `already`, nothing fetched. Otherwise,
   * for a publisher agentpay ships or the policy lists, its file is fetched (within
   * `RAILS_FIRST_USE_TIMEOUT_MS`) and pinned as `addRails` would. Anything else answers the rule a
   * signing operation refuses with, its `why` naming the lift: an unknown origin fetches nothing.
   */
  async ensureRails(origin: string, chain: string): Promise<EnsureRailsAnswer> {
    const cluster = this.clusterOf(chain);
    const wanted = railsOriginOf(origin);
    if (wanted === null) {
      return {
        ok: false,
        rule: 'usage',
        why:
          '--origin takes a site origin, as https://host[:port] (http on loopback only), and the ' +
          'value given is not one',
      };
    }
    const [pinned] = railsForOrigin(wanted, this.stored(cluster));
    if (pinned !== undefined) {
      return { ok: true, applied: 'already', id: pinned.payload.id, origin: wanted };
    }
    const nothing = `no rails are pinned for ${wanted} on ${cluster}`;
    const trust = this.trust();
    const publisher = publisherFor(wanted, trust.publishers);
    if (publisher === null) {
      return {
        ok: false,
        rule: 'no_rails',
        why:
          `${nothing}, and ${wanted} is no rails publisher agentpay ships or the policy lists: ` +
          liftFor(railsIdOf(wanted), wanted, trust),
      };
    }
    let from: Source;
    let next: OpenedRails;
    try {
      from = await this.fetchSource(wanted, Math.min(this.timeoutMs, RAILS_FIRST_USE_TIMEOUT_MS));
      next = this.opened(from);
    } catch (error) {
      if (!(error instanceof WalletError) || error.code !== 'RAILS_REFUSED') throw error;
      return {
        ok: false,
        rule: 'no_rails',
        why: `${nothing}, and the site serves no rails file that opens: ${error.message}`,
      };
    }
    if (next.payload.cluster !== cluster) {
      // The cluster it names is the file's own word, and is not repeated.
      return {
        ok: false,
        rule: 'no_rails',
        why:
          `${nothing}: the rails file ${wanted} serves is refused for ` +
          `${railsRefusalWords('cluster')}, which is not ${cluster}`,
      };
    }
    try {
      const answer = await this.pin(from, next, trust);
      // Just fetched: a refetch in this process has nothing newer to find for a while.
      this.refetched.set(`${cluster} ${wanted}`, {
        at: this.now().getTime(),
        answer: Promise.resolve({ applied: 'already', id: answer.id, origin: wanted }),
      });
      return { ok: true, applied: answer.applied, id: answer.id, origin: wanted };
    } catch (error) {
      if (error instanceof WalletError && error.code === 'RAILS_NEEDS_OWNER') {
        return { ok: false, rule: 'rails_needs_owner', why: error.message };
      }
      if (error instanceof WalletError && error.code === 'RAILS_REFUSED') {
        // A fetched file's refusal: its class, in the wallet's words alone.
        return { ok: false, rule: 'no_rails', why: `${nothing}: ${error.message}` };
      }
      throw error;
    }
  }

  /**
   * The refetch: fetches the publisher's file of the rails pinned for `origin` on
   * `chain` again, from the pinned file's own origin, and weighs it as `addRails` would (a bounded
   * widening applies, the rest is held beside the pin). `stale`: only when the pin was last
   * fetched over `RAILS_STALE_AFTER_MS` ago, within `RAILS_STALE_TIMEOUT_MS`; otherwise within
   * `RAILS_FIRST_USE_TIMEOUT_MS`. One origin is fetched at most every `RAILS_REFETCH_EVERY_MS` in a
   * process: a later call answers what that fetch did (`updated` as `already`). A fetch that fails,
   * is slow or serves nothing newer changes nothing and answers `no_rails` or `already`: it is
   * never a refusal.
   */
  async refreshRails(
    origin: string,
    chain: string,
    options: { stale?: boolean } = {},
  ): Promise<RefreshRailsAnswer> {
    const wanted = railsOriginOf(origin);
    if (wanted === null) {
      return { applied: 'no_rails', origin, why: 'the origin given is no rails origin' };
    }
    let cluster: string;
    let pin: PinnedRails | undefined;
    let trust: RailsTrust;
    try {
      cluster = this.clusterOf(chain);
      [pin] = railsForOrigin(wanted, this.stored(cluster));
      trust = this.trust();
    } catch (error) {
      if (!(error instanceof WalletError)) throw error;
      return { applied: 'no_rails', origin: wanted, why: error.message };
    }
    if (pin === undefined) {
      return {
        applied: 'no_rails',
        origin: wanted,
        why: `no rails are pinned for ${wanted} on ${cluster}`,
      };
    }
    const { id } = pin.payload;
    if (options.stale === true && !this.isStale(pin.path)) {
      return { applied: 'already', id, origin: wanted };
    }
    const from = ownOriginOf(pin.payload, trust);
    if (from === null) {
      return {
        applied: 'no_rails',
        origin: wanted,
        why: `the rails ${id} pinned on ${cluster} list no origin of their own to fetch from`,
      };
    }
    const key = `${cluster} ${from}`;
    const at = this.now().getTime();
    const earlier = this.refetched.get(key);
    if (earlier !== undefined && at - earlier.at < RAILS_REFETCH_EVERY_MS) {
      const answer = await earlier.answer;
      return answer.applied === 'updated' ? { ...answer, applied: 'already' } : answer;
    }
    const timeoutMs = Math.min(
      this.timeoutMs,
      options.stale === true ? RAILS_STALE_TIMEOUT_MS : RAILS_FIRST_USE_TIMEOUT_MS,
    );
    const answer = this.refetch(from, cluster, trust, timeoutMs, wanted, pin);
    this.refetched.set(key, { at, answer });
    return answer;
  }

  /**
   * One refetch of `from`'s file, weighed against the pin; see {@link refreshRails}. A file served
   * and refused (it does not open, is over the size, is another cluster's, or is refused as a pin)
   * is said in a note (`RailsStoreOptions.note`, and the answer's `note` and `why`): the pin stays
   * in use, and whoever runs the wallet learns the class of the refusal and how many problems, in
   * the wallet's words alone ({@link railsRefusedNote}). A fetch that fails is no note: a network
   * that is down says nothing about the publisher's file.
   */
  private async refetch(
    from: string,
    cluster: string,
    trust: RailsTrust,
    timeoutMs: number,
    origin: string,
    pin: PinnedRails,
  ): Promise<RefreshRailsAnswer> {
    const refused = (refusal: RailsRefusal, count?: number): RefreshRailsAnswer => {
      const note = railsRefusedNote(pin.payload.id, pin.payload.version, cluster, refusal, count);
      try {
        this.note(note);
      } catch {
        // A note that cannot be written is never the signing operation's failure.
      }
      return { applied: 'no_rails', origin, why: note, note };
    };
    let source: Source;
    try {
      source = await this.fetchSource(from, timeoutMs);
    } catch (error) {
      if (error instanceof RailsFileRefused) return refused(error.refusal, error.count);
      if (!(error instanceof WalletError)) throw error;
      return { applied: 'no_rails', origin, why: error.message };
    }
    try {
      const next = this.opened(source);
      if (next.payload.cluster !== cluster) return refused('cluster');
      const answer = await this.pin(source, next, trust);
      return {
        applied: answer.applied === 'unchanged' ? 'already' : 'updated',
        id: answer.id,
        origin,
      };
    } catch (error) {
      // Every refusal of the file on this path is classed: none carries the file's words here.
      if (error instanceof RailsFileRefused) return refused(error.refusal, error.count);
      if (!(error instanceof WalletError)) throw error;
      if (error.code === 'RAILS_NEEDS_OWNER') {
        // Held only once a key that speaks for the id signed it (see `pin`).
        return { applied: 'held', id: railsIdOf(from), origin, why: error.message };
      }
      return { applied: 'no_rails', origin, why: error.message };
    }
  }

  /** True when the pin at `path` was last fetched (or written) over `RAILS_STALE_AFTER_MS` ago. */
  private isStale(path: string): boolean {
    let fetchedAt: number;
    try {
      fetchedAt = lstatSync(path).mtimeMs;
    } catch (error) {
      if (errno(error) === 'ENOENT') return false;
      throw error;
    }
    return this.now().getTime() - fetchedAt > RAILS_STALE_AFTER_MS;
  }

  /**
   * The verified rails pinned for a Solana chain (a CAIP-2 id or bare `solana`), by id. A stored
   * file that no longer verifies, or whose payload is not the one its name says, is
   * `RAILS_UNREADABLE` naming it.
   */
  pinnedRails(chain: string): PinnedRails[] {
    return this.stored(this.clusterOf(chain));
  }

  /**
   * Every pinned rails file, or a Solana chain's only, as `rails list` and `status` print them: a
   * pin of a loopback site the policy lists as a stand-in names the built-in it stands in for, and
   * a pin with a held update beside it names that update (`pending`), with the `rails.accept`
   * entry that accepts it and what the listed entries do for it now.
   */
  listRails(chain?: string): RailsEntry[] {
    const files = chain === undefined ? this.stored(undefined) : this.pinnedRails(chain);
    if (files.length === 0) return [];
    const trust = this.trust();
    return files.map((r) => {
      const entry = entryOf(r, r.path, trust.publishers);
      const pending = this.pendingOf(r.payload, trust);
      return pending === undefined ? entry : { ...entry, pending };
    });
  }

  /**
   * The held update kept beside the pin of `pinned`, as `rails list` shows it: one that still
   * verifies, of the same id and cluster, newer than the pin. Anything else kept there is not a
   * held update (a newer pin superseded it, or it was changed by hand) and is not shown: it judges
   * nothing either way, and the next write of that pin removes it.
   *
   * With it, the `rails.accept` entry that accepts it, digest included, and what the listed entries
   * do for it now, in its hold's words.
   */
  private pendingOf(pinned: RailsPayload, trust: RailsTrust): RailsPending | undefined {
    const { id, cluster } = pinned;
    const record = this.readPending(id, cluster);
    if (record === undefined || record.version <= pinned.version) return undefined;
    const entry = railsAcceptEntry(id, record.version, record.file);
    const { accept, others } = acceptOf(entry, id, record.version, trust);
    return {
      version: record.version,
      held: [...record.held],
      first_seen: record.first_seen,
      path: this.pendingPathOf(id, cluster),
      entry,
      accept,
      accept_why: acceptWords(accept, entry, others, record.version, trust),
    };
  }

  /** The held update kept for `id` on `cluster`, verified again; undefined for none or a bad one. */
  private readPending(id: string, cluster: string): PendingRecord | undefined {
    let text: string;
    try {
      const path = this.pendingPathOf(id, cluster);
      if (!lstatSync(path).isFile()) return undefined;
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const record = JSON.parse(text) as Partial<PendingRecord>;
      if (
        record.v !== 1 ||
        typeof record.file !== 'string' ||
        typeof record.first_seen !== 'string' ||
        typeof record.from !== 'string' ||
        !Array.isArray(record.held) ||
        !record.held.every((line) => typeof line === 'string')
      ) {
        return undefined;
      }
      const opened = openRails(record.file);
      const { payload } = opened;
      if (payload.id !== id || payload.cluster !== cluster || payload.version !== record.version) {
        return undefined;
      }
      return record as PendingRecord;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof RailsError) return undefined;
      throw error;
    }
  }

  /**
   * Keeps a held update beside its pin, owner-only: the file as it came (what its
   * `rails.accept` entry's digest covers), its held lines, and when this wallet first saw that file
   * (kept when the same file is held again). A file arriving in its place replaces it.
   */
  private keepPending(from: Source, next: OpenedRails, held: readonly string[]): string {
    const { id, cluster, version } = next.payload;
    const path = this.pendingPathOf(id, cluster);
    const kept = this.readPending(id, cluster);
    const same = kept !== undefined && kept.version === version && kept.file === from.text;
    const record: PendingRecord = {
      v: 1,
      id,
      cluster,
      version,
      held: [...held],
      first_seen: same ? kept.first_seen : this.now().toISOString(),
      from: from.where,
      file: from.text,
    };
    this.write(path, `${JSON.stringify(record, null, 2)}\n`);
    return path;
  }

  /** Removes the update kept for `id` on `cluster` once a pin at `version` or later supersedes it. */
  private dropPendingUpTo(id: string, cluster: string, version: number): void {
    const path = this.pendingPathOf(id, cluster);
    const kept = this.readPending(id, cluster);
    if (kept !== undefined && kept.version > version) return;
    try {
      // Only a file is removed: anything else there is no update this store kept.
      if (lstatSync(path).isFile()) unlinkSync(path);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }

  /** Records a fetch that found the pin current (or its update held): the pin's age restarts. */
  private fetchedNow(path: string): void {
    const now = this.now();
    utimesSync(path, now, now);
  }

  // ——— pinning ———

  private clusterOf(chain: string): string {
    const resolved = resolveChain(chain);
    if (resolved === null || resolved.family !== 'solana') {
      throw new WalletError(
        'CHAIN_UNSUPPORTED',
        "rails are Solana's: --chain takes solana or a solana:<genesis> CAIP-2 id",
      );
    }
    return resolved.id;
  }

  /**
   * The source's envelope, verified; one that does not is `RAILS_REFUSED`, naming where it came
   * from: fetched, by its class (`signature`, or `format` with how many problems the schema found
   * as it read the file), since the envelope's errors quote the file's own keys before any
   * signature is checked. A fetched file past {@link RAILS_FETCHED_CAPS} is refused for its format
   * before the schema reads it.
   */
  private opened(from: Source): OpenedRails {
    if (from.origin !== undefined) {
      const past = pastFetchedCaps(from.text);
      if (past > 0) {
        throw refusedFile(
          from,
          'format',
          `${from.where} holds more entries in a list, or a longer first line or field name, ` +
            'than a fetched rails file may',
          undefined,
          past,
        );
      }
    }
    try {
      return openRails(from.text);
    } catch (error) {
      if (!(error instanceof RailsError)) throw error;
      const local = `${from.where}: ${error.message}`;
      if (error.code === 'bad_signature' || error.code === 'no_signers') {
        throw refusedFile(from, 'signature', local);
      }
      throw refusedFile(from, 'format', local, undefined, error.problems);
    }
  }

  /** The checks every file passes, first pin or update, then the pin or the update itself. */
  private async pin(from: Source, next: OpenedRails, trust: RailsTrust): Promise<RailsAddAnswer> {
    const { id, cluster } = next.payload;
    this.checkOwnWord(from, next.payload, trust);
    const shipped = this.shippedKeys(id);
    const unshipped = next.signers.filter((key) => !shipped.includes(key));
    if (shipped.length > 0 && unshipped.length > 0) {
      // With its keys shipped, a publisher speaks only by those keys.
      throw refusedFile(
        from,
        'key',
        `${from.where} is signed by ${unshipped.join(', ')}, which is no key agentpay ships for ` +
          `${id} (${shipped.join(', ')})`,
        `it is signed by a key agentpay does not ship for ${id}`,
      );
    }
    const path = this.pathOf(id, cluster);
    const pinned = this.readStored(path);
    if (pinned === undefined) {
      // A file claiming what another pinned id holds is refused, whoever would lift a hold.
      this.checkNoSharing(from, next.payload);
      this.checkFirstPin(from, next, trust);
      this.write(path, from.text);
      this.dropPendingUpTo(id, cluster, next.payload.version);
      return answerOf(next, path, 'pinned', trust);
    }
    if (sameBytes(pinned.payloadBytes, next.payloadBytes)) {
      if (from.origin !== undefined) this.fetchedNow(path);
      return answerOf(pinned, path, 'unchanged', trust);
    }
    // Who speaks for the id: the keys pinned now, or, once agentpay ships its keys, those.
    const trusted: readonly string[] = shipped.length > 0 ? shipped : pinned.signers;
    if (!next.signers.some((key) => trusted.includes(key))) {
      throw refusedFile(
        from,
        'key',
        `${from.where} is signed by ${next.signers.join(', ')}, not by the key pinned for ${id} on ` +
          `${cluster} (${pinned.signers.join(', ')})`,
        `no key that speaks for ${id} signed it`,
      );
    }
    if (!(next.payload.version > pinned.payload.version)) {
      throw refusedFile(
        from,
        'version',
        `${from.where} is version ${next.payload.version} of ${id}, not newer than the pinned ` +
          `version ${pinned.payload.version}`,
        `version ${pinned.payload.version} is pinned`,
      );
    }
    const update = railsUpdate(pinned, next, {
      usdcMint: resolveChain(cluster)?.usdcMint ?? null,
      trusted,
    });
    // The owner's entry names this very file, by id, version and digest.
    const entry = railsAcceptEntry(id, next.payload.version, from.text);
    const owners = acceptOf(entry, id, next.payload.version, trust);
    if (update.kind === 'widening' && owners.accept !== 'listed') {
      // What the gate and caps bound applies by itself, only as the publisher serves it from the
      // pinned file's own origin; a file read from a path waits for the owner. Of that, a program,
      // an instruction or a fee payer applies only under keys the wallet did not learn from the
      // publisher's own file.
      const fetched = from.origin !== undefined && pinned.payload.origins.includes(from.origin);
      const unvouched =
        fetched && update.held.length < update.widenings.length
          ? this.unvouchedAdditions(pinned.payload, next, trust)
          : [];
      const held = fetched ? [...update.held, ...unvouched] : update.widenings;
      if (held.length > 0) {
        const kept = this.keepPending(from, next, held);
        if (from.origin !== undefined) this.fetchedNow(path);
        const how = fetched
          ? ''
          : `, and it was not fetched from ${id}'s own origin, so nothing in it applies by itself`;
        const learned = unvouched.length > 0 ? `. ${this.learnedKeysWhy(id)}` : '';
        const step = acceptWords(owners.accept, entry, owners.others, next.payload.version, trust);
        // The owner's step before the held lines: the file sets how many there are, and a cut
        // downstream keeps the start.
        throw new WalletError(
          'RAILS_NEEDS_OWNER',
          `version ${next.payload.version} of ${id} on ${cluster} holds what only the wallet ` +
            `owner may accept${how}: version ${pinned.payload.version} stays pinned, and version ` +
            `${next.payload.version} is kept beside it at ${kept}. ${step}${learned}` +
            heldChangesOf(next.payload.version, id, held),
        );
      }
    }
    this.checkNoSharing(from, next.payload);
    this.write(path, from.text);
    this.dropPendingUpTo(id, cluster, next.payload.version);
    return answerOf(next, path, 'updated', trust);
  }

  /** The keys agentpay ships for publisher `id`: empty for one it does not ship, or ships none of. */
  private shippedKeys(id: string): readonly string[] {
    return this.builtins.find((p) => p.id === id)?.keys ?? [];
  }

  /** True when the owner may list keys for publisher `id`: one agentpay does not ship (policy.ts). */
  private ownerListsKeysOf(id: string): boolean {
    return !isBuiltinPublisher(id) && !this.builtins.some((p) => p.id === id);
  }

  /**
   * True when an update of publisher `id` is signed by a key agentpay ships for it,
   * or one the owner lists for it under `rails.publishers[].keys` (only for a publisher agentpay
   * does not ship: a release alone sets a built-in's keys). False when the wallet knows its signers
   * only from the publisher's own file: set at its first fetch, or rotated in by a later file. Read
   * from the shipped list and the policy as they are at each update, never from what a pin
   * recorded: a pin written before the wallet told these keys apart counts as learned unless a
   * list names its keys, a key the owner lists later counts from then on, and one the owner drops
   * stops counting.
   */
  private signedByVouchedKey(id: string, signers: readonly string[], trust: RailsTrust): boolean {
    const listed = this.ownerListsKeysOf(id)
      ? (trust.publishers.find((p) => p.id === id)?.keys ?? [])
      : [];
    const vouched = [...this.shippedKeys(id), ...listed];
    return signers.some((key) => vouched.includes(key));
  }

  /**
   * What an update adds that the wallet would sign on a program's word (a program,
   * or one changed under a pinned name; an instruction of a program; a fee payer), each as a held
   * line, when the file's signers are keys the wallet learned from the publisher's own file
   * ({@link signedByVouchedKey}). None when a key agentpay ships or the owner lists signed it: then the
   * gate and the caps bound it like any other widening. A new text, a mint, an account and the
   * rest are weighed by `railsUpdate` alone.
   */
  private unvouchedAdditions(old: RailsPayload, next: OpenedRails, trust: RailsTrust): string[] {
    const { id } = next.payload;
    if (this.signedByVouchedKey(id, next.signers, trust)) return [];
    const why = `(signed by keys learned from ${id}'s own file)`;
    const out: string[] = [];
    for (const [name, program] of Object.entries(next.payload.programs)) {
      const was = old.programs[name];
      if (was === undefined || was.id !== program.id) {
        out.push(`programs.${name} added or changed ${why}`);
        continue;
      }
      const listed = new Set(was.instructions.map((i) => `${i.name}:${i.discriminator}`));
      for (const ix of program.instructions) {
        if (!listed.has(`${ix.name}:${ix.discriminator}`)) {
          out.push(`programs.${name}.${ix.name} added or changed ${why}`);
        }
      }
    }
    const payers = next.payload.fee_payers.filter((key) => !old.fee_payers.includes(key));
    if (payers.length > 0) out.push(`fee_payers widened by ${payers.join(', ')} ${why}`);
    return out;
  }

  /**
   * Why a held program, instruction or fee payer waits, after the owner's step: which keys
   * would have added it by themselves, and that the gate's simulation does not bound a program the
   * wallet has no one's word for.
   */
  private learnedKeysWhy(id: string): string {
    const lift = this.ownerListsKeysOf(id)
      ? `a key shipped with this wallet for ${id} or one the wallet owner lists for it under ` +
        'rails.publishers'
      : `a key shipped with this wallet for ${id}, and none is shipped for it yet`;
    return (
      'A program, an instruction of a program or a fee payer is added by itself only when the ' +
      `file is signed by ${lift}: ${id}'s keys were learned from its own file, and a program can ` +
      'act one way when simulated and another when it lands'
    );
  }

  /**
   * The file speaks only for its own origins and in its own name. Its
   * `origins` are all hosts of its `id`, and none falls under another known publisher more
   * specific than its own (`dev.make.fun`, itself a publisher, may list `https://dev.make.fun`;
   * `make.fun` may not). Fetched, its `id` is the origin's hostname and its `origins` list the
   * origin. No text's first line or statement spells another known publisher's id, except one of
   * the same party (see `sameParty`: a built-in's, or for a listed loopback stand-in, the one it
   * stands in for).
   *
   * Fetched, a refusal names the class and what the wallet holds: the origin it fetched, its id
   * (by then the origin's hostname), the known publisher it spelled. Never an origin, a text or a
   * field the file wrote.
   */
  private checkOwnWord(from: Source, payload: RailsPayload, trust: RailsTrust): void {
    const { id } = payload;
    const refuse = (refusal: RailsRefusal, local: string, said: string): never => {
      throw refusedFile(from, refusal, `${from.where}: ${local}`, said);
    };
    if (from.origin !== undefined) {
      const host = railsIdOf(from.origin);
      if (id !== host) {
        refuse(
          'origin',
          `it names the rails ${id}, and ${from.origin} speaks only for ${host}`,
          `it names another rails id, and ${from.origin} speaks only for ${host}`,
        );
      }
      if (!payload.origins.includes(from.origin)) {
        refuse(
          'origin',
          `it came from ${from.origin}, which its origins (${payload.origins.join(', ')}) do not list`,
          `it came from ${from.origin}, which its origins do not list`,
        );
      }
    }
    const known = this.knownIds(trust);
    const others = known.filter((other) => other !== id);
    for (const origin of payload.origins) {
      const host = new URL(origin).hostname;
      if (!hostOfId(host, id)) {
        refuse(
          'origin',
          `it lists the origin ${origin}, which is not ${id}'s own`,
          `an origin it lists is not ${id}'s own`,
        );
      }
      // The host belongs to the most specific known publisher it falls under: a file may list it
      // only when that is the file's own id (`dev.make.fun` under `make.fun` is its own).
      const owner = known
        .filter((publisher) => hostOfId(host, publisher))
        .sort((a, b) => b.length - a.length)[0];
      if (owner !== undefined && owner !== id) {
        refuse(
          'origin',
          `it lists the origin ${origin}, which is the publisher ${owner}'s, not ${id}'s`,
          `an origin it lists is the publisher ${owner}'s, not ${id}'s`,
        );
      }
    }
    for (const text of payload.texts) {
      for (const [field, value] of [
        ['first_line', text.first_line],
        ...(text.statements ?? []).map((statement) => ['statements', statement] as const),
      ] as const) {
        const named = others.find(
          (other) => spellsHost(value, other) && !sameParty(id, other, trust.publishers),
        );
        if (named !== undefined) {
          // A loopback site the owner listed without `stands_in_for` may be a local copy of a
          // built-in's: that field is the way on. Any other site has none.
          const listed = trust.publishers.find((p) => p.id === id);
          const way =
            listed !== undefined &&
            listed.stands_in_for === undefined &&
            isLoopbackRailsOrigin(listed.origin) &&
            isBuiltinPublisher(named)
              ? `; ${standInLift()} in ${trust.path}, and ${OWNER_CHANGES}`
              : '';
          refuse(
            'text',
            `its text ${text.id} spells the publisher ${named} in its ${field}, and ${id} speaks ` +
              `only for itself${way}`,
            `one of its texts spells the publisher ${named}, and ${id} speaks only for itself${way}`,
          );
        }
      }
    }
  }

  /** The ids of every publisher the wallet knows: built in, listed, or pinned on any cluster. */
  private knownIds(trust: RailsTrust): string[] {
    const ids = new Set<string>([
      ...BUILTIN_PUBLISHERS.map((p) => p.id),
      ...trust.publishers.map((p) => p.id),
    ]);
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
    for (const name of names) {
      const match = STORED_NAME.exec(name);
      if (match?.[1] !== undefined) ids.add(match[1]);
    }
    return [...ids];
  }

  /**
   * A first pin needs nobody only for a known publisher's file: signed by one of its keys, or, with
   * none on record, fetched from its own origin. Else the owner's (`RAILS_NEEDS_OWNER`), or refused
   * when the publisher's keys did not sign it.
   */
  private checkFirstPin(from: Source, next: OpenedRails, trust: RailsTrust): void {
    const { id, cluster } = next.payload;
    const publisher: RailsPublisher | null =
      from.origin === undefined
        ? publisherById(id, trust.publishers)
        : publisherFor(from.origin, trust.publishers);
    if (publisher === null) {
      throw new WalletError(
        'RAILS_NEEDS_OWNER',
        `${from.where}: ${id} is no rails publisher agentpay ships or the policy lists, so its ` +
          `first pin on ${cluster} is the owner's: ${liftFor(id, from.origin, trust)}`,
      );
    }
    const shipped = this.shippedKeys(publisher.id);
    const keys = shipped.length > 0 ? shipped : publisher.keys;
    if (keys.length > 0) {
      if (!next.signers.some((key) => keys.includes(key))) {
        throw refusedFile(
          from,
          'key',
          `${from.where} is signed by ${next.signers.join(', ')}, not by a key of the publisher ` +
            `${id} (${keys.join(', ')})`,
          `no key of the publisher ${id} signed it`,
        );
      }
      return;
    }
    if (from.origin === undefined) {
      const builtin = BUILTIN_PUBLISHERS.some((p) => p.id === id);
      throw new WalletError(
        'RAILS_NEEDS_OWNER',
        `${from.where}: a local file never sets a publisher's keys, and none is on record for ${id}: ` +
          (builtin
            ? `it is pinned from its site, ${publisher.origin}, not from a file`
            : `it is pinned from its site, ${publisher.origin}, or the wallet owner lists its ` +
              `keys under rails.publishers in ${trust.path}; ${OWNER_CHANGES}`),
      );
    }
    if (from.origin !== publisher.origin) {
      throw new WalletError(
        'RAILS_NEEDS_OWNER',
        `${from.where}: ${id}'s keys are set only by a fetch from its own origin, ${publisher.origin}`,
      );
    }
  }

  /** No two pinned ids on one cluster share an origin, a fee payer or cosigner key, or a program. */
  private checkNoSharing(from: Source, payload: RailsPayload): void {
    const keys = keysOf(payload);
    const programs = new Set(Object.values(payload.programs).map((p) => p.id as string));
    for (const other of this.stored(payload.cluster)) {
      if (other.payload.id === payload.id) continue;
      const clash =
        payload.origins.find((o) => other.payload.origins.includes(o)) ??
        [...keysOf(other.payload)].find((key) => keys.has(key)) ??
        Object.values(other.payload.programs)
          .map((p) => p.id as string)
          .find((program) => programs.has(program));
      if (clash !== undefined) {
        throw refusedFile(
          from,
          'shared',
          `${from.where}: ${clash} is pinned for ${other.payload.id} on ${payload.cluster}, and an ` +
            `origin, a key or a program belongs to one rails id only`,
          `an origin, a key or a program it lists is pinned for ${other.payload.id}, and each ` +
            'belongs to one rails id only',
        );
      }
    }
  }

  // ——— the files ———

  private stored(cluster: string | undefined): PinnedRails[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (errno(error) === 'ENOENT') return [];
      throw error;
    }
    const out: PinnedRails[] = [];
    for (const name of names.sort()) {
      const match = STORED_NAME.exec(name);
      if (match === null || (cluster !== undefined && match[2] !== cluster)) continue;
      const path = join(this.dir, name);
      const opened = this.readStored(path);
      if (opened === undefined) continue;
      if (opened.payload.id !== match[1] || opened.payload.cluster !== match[2]) {
        throw new WalletError(
          'RAILS_UNREADABLE',
          `${path} holds ${opened.payload.id} on ${opened.payload.cluster}, not what its name says`,
        );
      }
      out.push({ payload: opened.payload, signers: opened.signers, path });
    }
    return out;
  }

  /** A stored file, verified again; undefined when there is none. */
  private readStored(path: string): OpenedRails | undefined {
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw error;
    }
    if (!stat.isFile()) {
      throw new WalletError('RAILS_UNREADABLE', `${path} is not a regular file`);
    }
    if ((stat.mode & 0o022) !== 0) {
      throw new WalletError(
        'RAILS_UNREADABLE',
        `${path} is mode 0${(stat.mode & 0o777).toString(8)}: group or other can change it; ` +
          `run chmod 600 ${path}`,
      );
    }
    try {
      return openRails(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error instanceof RailsError) {
        throw new WalletError(
          'RAILS_UNREADABLE',
          `${path} no longer verifies (${plainQuote(error.message)}); remove it and add the ` +
            'rails again',
        );
      }
      throw error;
    }
  }

  /** Writes `text` as it came, owner-only, through a temp file renamed over the old one. */
  private write(path: string, text: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.dir, `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  }

  private readSource(source: string): Source {
    const path = resolve(source);
    let size: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) throw new WalletError('RAILS_REFUSED', `${path} is not a regular file`);
      size = stat.size;
    } catch (error) {
      if (error instanceof WalletError) throw error;
      // Nothing could be found there: the argument may be anything an agent typed, so it is not
      // repeated. A path is named only once a file is known to be at it.
      const code = errno(error) ?? 'error';
      throw new WalletError(
        'RAILS_REFUSED',
        'rails add takes an https origin or the path of a rails file, and ' +
          (code === 'ENOENT' || code === 'ENOTDIR'
            ? 'there is no file at the path given (an origin starts with https://)'
            : `the path given could not be read (${code})`),
      );
    }
    if (size > RAILS_MAX_BYTES) {
      throw new WalletError('RAILS_REFUSED', `${path} is over ${RAILS_MAX_BYTES} bytes`);
    }
    return { text: readFileSync(path, 'utf8'), where: path };
  }

  private async fetchSource(origin: string, timeoutMs: number): Promise<Source> {
    const url = railsUrl(origin);
    const oversize = () =>
      new RailsFileRefused(
        'size',
        `${url} is refused for ${railsRefusalWords('size')}: it is over ${RAILS_MAX_BYTES} bytes`,
      );
    // Said in fixed words: what the host or its runtime wrote is never repeated.
    const unfetched = (why: string) =>
      new WalletError('RAILS_REFUSED', `${url} could not be fetched: ${why}`);
    const began = Date.now();
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.fetch(url, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal,
      });
    } catch (error) {
      throw unfetched(
        (error as Error | undefined)?.name === 'TimeoutError'
          ? `it did not answer within ${timeoutMs} ms`
          : 'no answer came',
      );
    }
    if (!response.ok) {
      throw new WalletError('RAILS_REFUSED', `${url} answered HTTP ${response.status}`);
    }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > RAILS_MAX_BYTES) throw oversize();
    // Read as a stream and cancelled one byte past the cap: a host that declares no length, or a
    // false one, cannot have the wallet buffer more than the cap for as long as the timeout runs.
    let read: Awaited<ReturnType<typeof readCapped>>;
    try {
      read = await readCapped(response, {
        maxBytes: RAILS_MAX_BYTES,
        timeoutMs: Math.max(0, timeoutMs - (Date.now() - began)),
        signal,
      });
    } catch {
      throw unfetched('its body could not be read');
    }
    if (read.kind === 'too_large') throw oversize();
    if (read.kind === 'timed_out') {
      throw unfetched(`its body did not arrive within ${timeoutMs} ms`);
    }
    // Decoded as `response.text()` decodes: a byte that is not UTF-8 reads as U+FFFD, and the
    // envelope's own check refuses what that leaves.
    return { text: new TextDecoder().decode(read.bytes), where: url, origin };
  }
}

/**
 * A pin as `rails list`, `status` and `rails add` show it: with `stands_in_for` when the policy
 * lists its id as a loopback site standing in for a built-in publisher.
 */
function entryOf(
  rails: SignedRailsPayload,
  path: string,
  publishers: readonly ListedPublisher[],
): RailsEntry {
  const listed = publishers.find((p) => p.id === rails.payload.id);
  const stood = listed === undefined ? null : standsInFor(listed);
  return {
    id: rails.payload.id,
    ...(stood === null ? {} : { stands_in_for: stood }),
    cluster: rails.payload.cluster,
    version: rails.payload.version,
    issued_at: rails.payload.issued_at,
    signers: [...rails.signers],
    origins: [...rails.payload.origins],
    path,
  };
}

/** What a signing operation's refetch of the rails it is judged by came to. */
export interface RailsRefetched {
  /** A newer file applied: the pins are read again and the same bytes judged once more. */
  updated: boolean;
  /** Each newer file held for the owner, by its `why` (naming its `rails.accept` entry and lines). */
  held: string[];
  /**
   * Each file a publisher served that the store refused, by its note (the refusal's class and
   * count, and that the pin stays in use, in at most 160 characters and none of the file's words):
   * what the store said as it refused it, for an answer to carry beside it.
   */
  refused: string[];
}

/**
 * Refetches the rails pinned for each of `origins` on `chain` together (`refreshRails`): `stale`,
 * only those last fetched over `RAILS_STALE_AFTER_MS` ago. A store with no refetch (a test's or a
 * retired wallet's) fetches nothing.
 */
export async function refetchRails(
  rails: Partial<Pick<RailsStore, 'refreshRails'>>,
  origins: readonly string[],
  chain: string,
  stale: boolean,
): Promise<RailsRefetched> {
  if (rails.refreshRails === undefined || origins.length === 0) {
    return { updated: false, held: [], refused: [] };
  }
  const answers = await Promise.all(
    [...new Set(origins)].map((origin) => rails.refreshRails?.(origin, chain, { stale })),
  );
  return {
    updated: answers.some((a) => a?.applied === 'updated'),
    held: answers.flatMap((a) => (a?.applied === 'held' ? [a.why] : [])),
    refused: answers.flatMap((a) =>
      a?.applied === 'no_rails' && a.note !== undefined ? [a.note] : [],
    ),
  };
}

/** Where a held update's `why` turns from the owner's step to the lines it holds. */
const HELD_CHANGES = '. The changes version ';

/**
 * The end of a held update's `why`: the lines version `version` of `id` holds for the owner, each
 * as `railsUpdate` or the store words it. Said after the owner's step, since a publisher's file
 * sets how many there are.
 */
function heldChangesOf(version: number, id: string, held: readonly string[]): string {
  return `${HELD_CHANGES}${version} of ${id} holds: ${held.join('; ')}`;
}

/**
 * A held update's `why` as its step (everything the wallet says before the held lines: the
 * versions, where it is kept, the `rails.accept` entry, the policy file and whose it is) and its
 * held lines. The step holds no word of the file but its id, so the first {@link HELD_CHANGES} in
 * it is where the lines start.
 */
function splitHeld(why: string): { step: string; changes: string } {
  const at = why.indexOf(HELD_CHANGES);
  return at < 0 ? { step: why, changes: '' } : { step: why.slice(0, at), changes: why.slice(at) };
}

/**
 * The `rails_needs_owner` answer of bytes the pinned rails cannot explain (their first answer's
 * `rule`) while the publisher's newer rails wait for the owner: each held update's `why`, which
 * names the policy field and whose it is. With more than one, every update's step comes before
 * any update's held lines.
 */
export function heldRailsWhy(rule: string, held: readonly string[]): string {
  const parts = held.map(splitHeld);
  return (
    `the rails pinned now cannot explain this (${rule}), and the newer rails its publisher ` +
    `serves wait for the wallet owner: ${parts.map((p) => p.step).join('; and ')}` +
    parts.map((p) => p.changes).join('')
  );
}

/**
 * A signing answer's `why` with the held or refused rails sentence ({@link heldRailsWhy},
 * {@link refusedRailsWhy}) added, last: after every step the answer's own words name (the policy
 * file, whose it is, the budget that would open it, the approval), since a held update's lines
 * are as many as a publisher's file lists, and whatever cuts the answer keeps its start.
 */
export function withRailsWhy(why: string, rails: string | undefined): string {
  return rails === undefined ? why : `${why}; and ${rails}`;
}

/**
 * What a signing answer adds to its own words when the pinned rails could not explain the bytes
 * and the newer file its publisher serves was refused, held for nobody: each refusal as the store's
 * note says it (`RailsRefetched.refused`), so the answer says why no newer rails judged it. A note
 * holds only the wallet's words ({@link railsRefusedNote}), so a hold that stores this answer's
 * `why` stores nothing the refused file wrote.
 */
export function refusedRailsWhy(refused: readonly string[]): string {
  return refused.join('; and ');
}

/** The origins of the pinned rails whose sites `text` spells by host (a text without `--origin`). */
export function originsSpelledIn(text: string, rails: readonly SignedRailsPayload[]): string[] {
  const lower = text.toLowerCase();
  return rails.flatMap((r) => {
    const named = r.payload.origins.some((o) => lower.includes(new URL(o).host));
    return named && r.payload.origins[0] !== undefined ? [r.payload.origins[0]] : [];
  });
}

/**
 * The origin a pinned file's publisher serves it from: the publisher's own (built in or listed)
 * when the file lists it, else the first origin the file lists whose host is its id; null when
 * none is.
 */
function ownOriginOf(payload: RailsPayload, trust: RailsTrust): string | null {
  const listed = publisherById(payload.id, trust.publishers)?.origin;
  if (listed !== undefined && payload.origins.includes(listed)) return listed;
  return payload.origins.find((origin) => railsIdOf(origin) === payload.id) ?? null;
}

function answerOf(
  rails: SignedRailsPayload,
  path: string,
  applied: RailsAddAnswer['applied'],
  trust: RailsTrust,
): RailsAddAnswer {
  return { ok: true, ...entryOf(rails, path, trust.publishers), applied };
}
