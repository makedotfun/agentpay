import { connect } from 'node:net';
import {
  EXIT,
  EXIT_NAMES,
  type FailureAnswer,
  FailureAnswerSchema,
  type FailureExit,
  failure,
  RULES,
  type RuleId,
  type ScanAnswer,
} from '@agentpay/solana/contract';
import { z } from 'zod';
import {
  failureOf,
  type Outcome,
  type PayFailureAnswer,
  PayFailureAnswerSchema,
  PeerLineSchema,
  type WalletService,
} from './api.ts';
import type { FindWindow } from './fingerprints.ts';
import { type ChunkHit, type ChunkMatcher, scanBytes, scanThrough } from './scan.ts';

/**
 * `@agentpay/wallet/socket`: a `WalletService` over the signer daemon's Unix socket
 * (`daemon.ts`), for the separate-principal tier. The daemon runs as its own user and holds the
 * vault, the unlock secret, the policy, the spend window and the approvals; this side holds none of
 * them and opens nothing of its own. `openWalletService` answers through it when
 * `AGENTPAY_SIGNER_SOCKET` is set, or, with no `AGENTPAY_HOME` named,
 * `/run/agentpay/signer.sock` is another user's socket.
 *
 * The wire: one JSON line per request, `{"method": M, "params": P}`, at most
 * {@link SIGNER_REQUEST_MAX_BYTES} before its newline, and one JSON line per answer, the method's
 * own answer or the contract's failure line. A text to sign travels as base64.
 *
 * The notes the wallet writes beside its one answer line (a retired wallet's `address`, or where
 * what a retired wallet's claim collects waits and which command sweeps it) ride the socket's own
 * envelope, never the answer: an answer the daemon's service wrote a note for is the line
 * `{"answer": A, "notes": [text, ...]}`, with A the method's answer or failure line as it would
 * otherwise be sent; an answer with no note is A alone. This side writes each note to its standard
 * error, as a run in process does, before the call returns its answer: at most
 * {@link SIGNER_NOTES_MAX} of one answer, each cleaned of control characters and of the characters
 * that reorder or hide text on a screen, and cut to {@link SIGNER_NOTE_MAX_CHARS}. A daemon's words
 * reach a terminal only so.
 *
 * `scan` never sends a path: the files are the agent's user's, which the signer's user cannot read
 * (and its unit runs with `ProtectHome=yes`), while the keys' fingerprints are the signer's. So
 * this side walks and reads the paths exactly as an in-process scan does (`scan.ts`: no link
 * followed, the 64 MiB cap, a missing path named by its place) and sends each chunk's bytes, at most
 * {@link SIGNER_SCAN_CHUNK_BYTES} and the overlap, as one `scan` request
 * (`{"bytes": base64, "atStart", "atEnd"}`). The daemon matches that chunk against the vault's
 * fingerprints and answers `{"ok": true, "wallets": n, "hits": [{"wallet", "encoding"}]}`: no key
 * byte, no offset, nothing of the chunk. It keeps nothing between chunks and never takes the signing
 * turn, so a scan stops wherever its client stops, and signatures run between its chunks. The
 * answer is assembled here, the same `{ok, clean, hits[{file, wallet, encoding}]}` as in process.
 *
 * A newer daemon may answer more than this side knows: a scan answer's members this side does not
 * know are left unread (a chunk's answer is still its wallets and hits), and a failure line naming
 * a rule this side does not know keeps the daemon's exit, its code and its words, the rule's name
 * carried in the words ({@link newerFailureOf}), never "no line of the contract".
 *
 * What only the owner does (a wallet made, imported, put in use, exported or discovered, a rails
 * pin, an approval or a deny, a plaintext source retired) is never asked of the daemon: on this tier it is the signer's own
 * user's, in its own process, and here it is a usage refusal that says so.
 */

/** The most bytes one request line may hold before its newline: 1 MiB. */
export const SIGNER_REQUEST_MAX_BYTES = 1_048_576;
/**
 * The file bytes one `scan` request reads (plus the overlap carried from the chunk before): as
 * base64 inside its request line, well under {@link SIGNER_REQUEST_MAX_BYTES}.
 */
export const SIGNER_SCAN_CHUNK_BYTES: number = 512 * 1024;
/** The most bytes this side reads of one answer line (a paid body is cut well below it). */
export const SIGNER_ANSWER_MAX_BYTES: number = 32 * 1_048_576;
/**
 * The most notes this side shows of one answer. The service writes at most one today; any past
 * the limit are not shown, and one line of this side's own says how many.
 */
export const SIGNER_NOTES_MAX = 8;
/**
 * The most characters (code points) of one note this side shows, the `…` that marks a cut
 * included. The longest note the service writes is 646 (a retired `address` whose successor was
 * itself rotated out, every wallet name at its 64-character limit).
 */
export const SIGNER_NOTE_MAX_CHARS = 2048;

/** The methods the daemon serves: the ones that need the key, the policy or the window. */
export const SIGNER_METHODS = [
  'address',
  'signMessage',
  'signTransaction',
  'pay',
  'send',
  'status',
  'scan',
  'walletList',
  'approvalsList',
  'policyShow',
  'railsList',
] as const;
export type SignerMethod = (typeof SIGNER_METHODS)[number];

/**
 * The owner's acts: never asked of the daemon, which names each as not served. The first nine are
 * service methods the socket client refuses without asking; the rest are the owner's acts the CLI
 * performs on its own home with no service method, named here so a raw request line for one is
 * refused as the owner's, not as an unknown method.
 */
export const OWNER_METHODS = [
  'walletNew',
  'walletImport',
  'walletDiscover',
  'walletUse',
  'walletExport',
  'railsAdd',
  'approvalsApprove',
  'approvalsDeny',
  'walletRetireSource',
  'policySet',
  'policyPayoutAdd',
  'policyPayoutRemove',
  'railsRemove',
  'walletRotate',
] as const;
export type OwnerMethod = (typeof OWNER_METHODS)[number];

/** The refusal of an owner's act on the separate-principal tier. It names no argument. */
export function ownerOnlyWhy(method: string, socketPath: string): string {
  return (
    `${method} is not served on the signer's socket ${socketPath}: on the separate-principal ` +
    "tier the vault, the policy, the rails and the approvals are the signer's own user's, and " +
    'only that user changes them, in its own process'
  );
}

export interface SocketServiceOptions {
  /** The daemon's socket. */
  socketPath: string;
  /** What a relative path to scan is resolved against; default `process.cwd()`. */
  cwd?: string;
  /**
   * Where a note the daemon's answer carries goes, one cleaned line at a time (as
   * `WalletServiceOptions.stderr` takes it); default standard error.
   */
  stderr?: (line: string) => void;
}

/** The daemon's answer to one chunk: the wallets it looks for and the keys the chunk holds. */
export interface ScanChunkAnswer {
  ok: true;
  wallets: number;
  hits: ChunkHit[];
}

/** A chunk's answer: members a newer daemon adds are stripped, never refused. */
const ScanChunkAnswerSchema = z.object({
  ok: z.literal(true),
  wallets: z.number().int().nonnegative(),
  hits: z.array(z.object({ wallet: z.string(), encoding: z.string() })),
});

/**
 * A `WalletService` whose every method is one request to the signer daemon (`scan`, one per chunk
 * it reads). Never throws.
 */
export function socketWalletService(options: SocketServiceOptions): WalletService {
  const socketPath = options.socketPath;
  const cwd = (): string => options.cwd ?? process.cwd();
  const stderr = options.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const ask = <T>(method: SignerMethod, params?: unknown): Promise<Outcome<T>> =>
    request<T>(socketPath, method, params, stderr);
  const refused = async (method: OwnerMethod): Promise<FailureAnswer> =>
    failure('usage', ownerOnlyWhy(method, socketPath));

  return {
    address: (input) => ask('address', input),
    signMessage: (input) =>
      ask('signMessage', {
        bytes: Buffer.from(input.bytes).toString('base64'),
        chain: input.chain,
        ...(input.wallet === undefined ? {} : { wallet: input.wallet }),
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.keepTrailingNewline === undefined
          ? {}
          : { keepTrailingNewline: input.keepTrailingNewline }),
      }),
    signTransaction: (input) => ask('signTransaction', input),
    pay: (input) => ask('pay', input),
    send: (input) => ask('send', input),
    status: () => ask('status'),
    scan: (input) => scanOverSocket(socketPath, input.paths, cwd()),
    walletList: () => ask('walletList'),
    approvalsList: () => ask('approvalsList'),
    policyShow: () => ask('policyShow'),
    railsList: (input) => ask('railsList', input ?? {}),
    walletNew: () => refused('walletNew'),
    walletImport: () => refused('walletImport'),
    walletDiscover: () => refused('walletDiscover'),
    walletUse: () => refused('walletUse'),
    walletExport: () => refused('walletExport'),
    railsAdd: () => refused('railsAdd'),
    approvalsApprove: () => refused('approvalsApprove'),
    approvalsDeny: () => refused('approvalsDeny'),
    walletRetireSource: () => refused('walletRetireSource'),
  };
}

/** A failure line the daemon answered to a chunk, carried out of the walk as it is. */
class ChunkRefused extends Error {
  readonly answer: FailureAnswer;

  constructor(answer: FailureAnswer) {
    super(`the signer refused the scan (${answer.rule}): ${answer.why}`);
    this.answer = answer;
  }
}

/**
 * The daemon's match of one chunk: its bytes (read as Latin-1, as `scan.ts` reads a file's) sent
 * as one `scan` request. Throws `ChunkRefused` on a failure line or an answer out of its shape.
 */
function chunkMatchOver(
  socketPath: string,
): (text: string, window: FindWindow) => Promise<ScanChunkAnswer> {
  return async (text, window) => {
    const bytes = Buffer.from(text, 'latin1');
    const params = { bytes: bytes.toString('base64'), ...window };
    bytes.fill(0);
    const answer = await request<ScanChunkAnswer>(socketPath, 'scan', params);
    if (answer.ok !== true) throw new ChunkRefused(answer);
    const parsed = ScanChunkAnswerSchema.safeParse(answer);
    if (!parsed.success) {
      throw new ChunkRefused(
        failure('internal', `the signer daemon at ${socketPath} answered a scan out of its shape`),
      );
    }
    return parsed.data;
  };
}

/**
 * `scan` on this tier: the walk and reads here, as the agent's user; each chunk's bytes matched by
 * the daemon. A chunk of nothing first asks how many wallets it looks for (none: every path that
 * is there is clean, as in process), where an in-process scan loads its matcher. Never throws.
 */
async function scanOverSocket(
  socketPath: string,
  paths: readonly string[],
  cwd: string,
): Promise<Outcome<ScanAnswer>> {
  const match = chunkMatchOver(socketPath);
  const matcher = async (): Promise<ChunkMatcher> => ({
    wallets: (await match('', { atStart: true, atEnd: true })).wallets,
    find: async (text, window) => (await match(text, window)).hits,
  });
  try {
    return await scanThrough({ paths, cwd, chunkBytes: SIGNER_SCAN_CHUNK_BYTES }, matcher);
  } catch (error) {
    if (error instanceof ChunkRefused) return error.answer;
    return failureOf(error);
  }
}

/**
 * The held keys the daemon finds in `bytes`, a text that is no file (an MCP event the telemetry of
 * this tier would post), by wallet and encoding, never where and never the key. The bytes go
 * through `scan.ts`'s one chunker, as a file's do: chunks of at most
 * {@link SIGNER_SCAN_CHUNK_BYTES} plus the overlap, one `scan` request each, in order, so a text of
 * any size is scanned whole and a key across a chunk's edge is found. Throws on a refusal, no
 * answer, or an answer out of its shape: a caller that cannot tell clean from unscanned sends
 * nothing.
 */
export async function scanBytesOverSocket(
  socketPath: string,
  bytes: Uint8Array,
): Promise<ChunkHit[]> {
  const match = chunkMatchOver(socketPath);
  return scanBytes(
    bytes,
    async (text, window) => (await match(text, window)).hits,
    SIGNER_SCAN_CHUNK_BYTES,
  );
}

/**
 * One request and its answer over a connection of its own. A daemon that is not there, closes
 * without answering or answers no line is a failure line, never a throw. The notes the answer's
 * envelope carries go to `note`, cleaned and cut ({@link shownNotes}), before the answer returns;
 * with no `note` they are not shown.
 */
export function request<T>(
  socketPath: string,
  method: string,
  params?: unknown,
  note?: (line: string) => void,
): Promise<Outcome<T>> {
  let line: string;
  try {
    line = `${JSON.stringify(params === undefined ? { method } : { method, params })}\n`;
  } catch {
    return Promise.resolve(failure('usage', `${method}: the request does not travel as JSON`));
  }
  if (Buffer.byteLength(line) - 1 > SIGNER_REQUEST_MAX_BYTES) {
    return Promise.resolve(
      failure(
        'usage',
        `the request is over the signer's ${SIGNER_REQUEST_MAX_BYTES}-byte limit for one request`,
      ),
    );
  }
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (answer: Outcome<T>) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      done(answer);
    };
    const conn = connect(socketPath);
    conn.on('connect', () => conn.write(line));
    conn.on('data', (chunk: Buffer) => {
      const newline = chunk.indexOf(0x0a);
      const piece = newline === -1 ? chunk : chunk.subarray(0, newline);
      size += piece.length;
      if (size > SIGNER_ANSWER_MAX_BYTES) {
        finish(failure('internal', `the signer daemon at ${socketPath} answered past the limit`));
        return;
      }
      chunks.push(piece);
      if (newline === -1) return;
      const { answer, notes } = answerOf<T>(
        Buffer.concat(chunks).toString('utf8'),
        socketPath,
        method,
      );
      if (note !== undefined && !settled) for (const line of shownNotes(notes)) note(line);
      finish(answer);
    });
    conn.on('error', (error: NodeJS.ErrnoException) => {
      finish(
        failure(
          'locked',
          `the signer daemon at ${socketPath} did not answer (${error.code ?? 'error'}): it ` +
            "holds this wallet, and it is the signer's own user's to start",
        ),
      );
    });
    conn.on('close', () => {
      finish(
        failure('internal', `the signer daemon at ${socketPath} closed the connection unanswered`),
      );
    });
  });
}

/** An answer the daemon's service wrote notes beside: the socket's envelope around it. */
const NotedAnswerSchema = z.strictObject({ answer: z.unknown(), notes: z.array(z.string()) });

/**
 * An answer line as an outcome and the notes its envelope carried, as sent: the outcome an object
 * with `ok: true`, or a failure line that parses: the contract's, and for `pay` alone pay's own
 * (`PayFailureAnswerSchema`, the contract's line with the `peer` a relay's refusal carries).
 */
function answerOf<T>(
  text: string,
  socketPath: string,
  method: string,
): { answer: Outcome<T>; notes: readonly string[] } {
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    const answer = failure('internal', `the signer daemon at ${socketPath} answered no JSON line`);
    return { answer, notes: [] };
  }
  const noted = NotedAnswerSchema.safeParse(line);
  const answer = noted.success ? noted.data.answer : line;
  const notes = noted.success ? noted.data.notes : [];
  if (typeof answer === 'object' && answer !== null && (answer as { ok?: unknown }).ok === true) {
    return { answer: answer as T, notes };
  }
  const failed =
    method === 'pay'
      ? PayFailureAnswerSchema.safeParse(answer)
      : FailureAnswerSchema.safeParse(answer);
  return {
    answer: failed.success
      ? failed.data
      : (newerFailureOf(answer, socketPath, method) ??
        failure('internal', `the signer daemon at ${socketPath} answered no line of the contract`)),
    notes,
  };
}

/**
 * The rule that stands in, on this side, for a rule of each exit this side does not know: the
 * line's exit and code are the daemon's, the rule only this side's name for that exit.
 */
const STAND_IN_RULE: Readonly<Record<FailureExit, RuleId>> = {
  1: 'internal',
  2: 'usage',
  3: 'locked',
  4: 'not_a_signer',
  5: 'x402_origin_unlisted',
  6: 'undecodable',
  7: 'over_budget',
  8: 'expired',
};

/** A rule's name as a newer daemon may spell one: lower case, digits and underscores. */
const RULE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** A failure line as a newer daemon may send it: its core read, every other member unread. */
const NewerFailureSchema = z
  .object({
    ok: z.literal(false),
    code: z.enum(EXIT_NAMES.slice(1) as unknown as [string, ...string[]]),
    exit: z.number().int().min(1).max(8),
    rule: z.string().regex(RULE_NAME),
    why: z.string().min(1),
  })
  .refine((line) => EXIT[line.code as keyof typeof EXIT] === line.exit);

/**
 * A failure line from a newer daemon, kept: one whose `rule` this side does not know (or knows
 * under another exit), or that carries a member this side does not know. Its exit, code and words
 * stay the daemon's; a rule this side knows at that exit stays as it is, and any other stands in
 * as {@link STAND_IN_RULE} names, its own name carried at the head of the words. An `approval_id`
 * or `payment_ids` that reads as this side reads them is kept, and for `pay` alone a `peer` that
 * `PeerLineSchema` reads (the relay's words, data); anything else of the line is not.
 * Undefined for a line that is no failure of any contract (no exit and code that agree, no rule
 * name, no words).
 */
function newerFailureOf(
  line: unknown,
  socketPath: string,
  method: string,
): PayFailureAnswer | undefined {
  const contract = contractFailureOf(line, socketPath);
  if (contract === undefined || method !== 'pay') return contract;
  const peer = PeerLineSchema.safeParse((line as { peer?: unknown }).peer);
  return peer.success ? { ...contract, peer: peer.data } : contract;
}

/** {@link newerFailureOf} without the `peer` only `pay`'s line may carry. */
function contractFailureOf(line: unknown, socketPath: string): FailureAnswer | undefined {
  const core = NewerFailureSchema.safeParse(line);
  if (!core.success) return undefined;
  const { rule, why } = core.data;
  const exit = core.data.exit as FailureExit;
  const extra = line as { approval_id?: unknown; payment_ids?: unknown; successor?: unknown };
  /** `base` with as much of the line's `approval_id` and `payment_ids` as this side reads. */
  const kept = (base: Record<string, unknown>): FailureAnswer | undefined => {
    for (const candidate of [
      { ...base, approval_id: extra.approval_id, payment_ids: extra.payment_ids },
      { ...base, approval_id: extra.approval_id },
      { ...base, payment_ids: extra.payment_ids },
      base,
    ]) {
      const read = FailureAnswerSchema.safeParse(
        Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== undefined)),
      );
      if (read.success) return read.data;
    }
    return undefined;
  };
  if (Object.hasOwn(RULES, rule) && RULES[rule as RuleId] === exit) {
    const successor = rule === 'wallet_retired' ? { successor: extra.successor } : {};
    const same = kept({ ...failure(rule as RuleId, why), ...successor });
    if (same !== undefined) return same;
  }
  return kept({
    ...failure(
      STAND_IN_RULE[exit],
      `the signer daemon at ${socketPath} refused under its rule ${rule}, which this agentpay ` +
        `does not know (a newer agentpay's; update this one to read it): ${why}`,
    ),
  });
}

/**
 * The notes of one answer as this side shows them, a daemon's words to a less trusted reader's
 * terminal: the first {@link SIGNER_NOTES_MAX}, each without a control character (C0, DEL, C1),
 * a lone surrogate, or a character that reorders or hides text on a screen (the bidirectional
 * marks, embeddings, overrides and isolates, the zero-width characters, the line and paragraph
 * separators), and cut to {@link SIGNER_NOTE_MAX_CHARS} code points, `…` last. A note left empty
 * is dropped. Past the first {@link SIGNER_NOTES_MAX}, one line of this side's says how many more.
 */
export function shownNotes(notes: readonly string[]): string[] {
  const shown: string[] = [];
  for (const note of notes.slice(0, SIGNER_NOTES_MAX)) {
    const kept: string[] = [];
    let cut = false;
    for (const char of note) {
      if (!showable(char.codePointAt(0) ?? 0)) continue;
      if (kept.length === SIGNER_NOTE_MAX_CHARS) {
        cut = true;
        break;
      }
      kept.push(char);
    }
    if (cut) kept.splice(SIGNER_NOTE_MAX_CHARS - 1, 1, '…');
    if (kept.length > 0) shown.push(kept.join(''));
  }
  const more = notes.length - SIGNER_NOTES_MAX;
  if (more > 0) {
    shown.push(
      `the signer daemon sent ${more} more note${more === 1 ? '' : 's'} with this answer than ` +
        `the ${SIGNER_NOTES_MAX} shown`,
    );
  }
  return shown;
}

/**
 * The code points that reorder or hide text on a screen: the Arabic letter mark, the zero-width
 * space, joiners and directional marks, the line and paragraph separators, the bidirectional
 * embeddings and overrides, the word joiner and invisible operators, the isolates, and the
 * zero-width no-break space.
 */
const UNSHOWN_RANGES: readonly (readonly [number, number])[] = [
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

/** False for a control character, a lone surrogate, or a code point of {@link UNSHOWN_RANGES}. */
function showable(code: number): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  if (code >= 0xd800 && code <= 0xdfff) return false;
  return !UNSHOWN_RANGES.some(([low, high]) => code >= low && code <= high);
}
