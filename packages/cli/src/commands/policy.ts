import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FailureAnswer } from '@agentpay/solana/contract';
import { type HeldLock, takeFileLock } from '@agentpay/telemetry/file-lock';
import { failureOf, WalletError } from '@agentpay/wallet/api';
import {
  addPayout,
  loadPolicy,
  type PolicyFile,
  type PolicyJson,
  PolicySchema,
  parsePolicy,
  policyPath,
  removePayout,
  updatePolicy,
} from '@agentpay/wallet/policy';
import { LOCK_STALE_MS, LOCK_WAIT_MS } from '@agentpay/wallet/unlock';
import { type Command, type CommandCall, type Line, refuse } from '../frame.ts';
import { isRefusal, needsTerminal, ownerHomeOf, terminalOf } from './wallet-admin.ts';

/**
 * The owner's policy verbs, each one JSON line:
 *
 * - `policy show`: the policy file's `path`, whether it `exists` (with none the defaults are in
 *   force, and no USDC limit or self-fee allowance), the `policy` in force (its `rails.publishers`, the sites whose rails pin by
 *   themselves, and `rails.accept`, the widening updates the owner accepted, included), and the
 *   caps after any `AGENTPAY_BUDGET_*` narrowing with who set them. It reads; nothing changes.
 * - `policy set <field> <value>`: sets the dotted field (`caps.per_tx_usdc`,
 *   `solana.sol_cap_lamports`, `send_to`, `solana.rpc.<chain>`, ...) of `<AGENTPAY_HOME>/policy.json`.
 *   The value is read as JSON when that fits the schema (a number, a list, an object), else as the
 *   text typed. It is generic over the policy schema: the whole file is checked again after the
 *   change, so any field the schema has can be set, and nothing else.
 * - `policy payout add <address>` and `policy payout remove <address>`: the owner's payout wallets.
 *
 * A change that widens what the wallet signs (a cap or an allowance raised, a
 * payee, publisher, relay, origin, mint or text effect added, an RPC changed, `rails.accept`) is
 * the wallet owner's: it shows the old and the new value at an interactive terminal on standard
 * input and asks for the field's name to be typed back; with no terminal it is exit 2 `usage` and
 * nothing is written. A USDC limit or the self-fee allowance taken away widens too: its absence is
 * no limit. A change that only narrows (a cap lowered or written where there was
 * none, a payee removed) needs none. The
 * verbs act on this machine's own home: over a signer's socket they are refused, and none is an
 * MCP tool.
 *
 * Every read-modify-write of the policy holds `<AGENTPAY_HOME>/policy.lock`, the lock pattern the
 * unlock secret's first write uses; the file is replaced in one rename. No refusal repeats an
 * argument's value.
 */

export const policyShowCommand: Command = {
  name: 'policy show',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => call.service.policyShow(),
};

// ---------------------------------------------------------------------------------------------
// The lock

/** `<AGENTPAY_HOME>/policy.lock`: held while the policy is read, changed and replaced. */
export const POLICY_LOCK = 'policy.lock';
const LOCK_POLL_MS = 20;

/**
 * Runs `task` holding `<home>/policy.lock` (`@agentpay/telemetry/file-lock`, as the unlock secret's
 * first write holds `unlock.lock`: made `wx`, owner-only, naming this pid and host, removed after
 * while it is still this one). A lock naming a pid of this host is held for as long as that pid
 * runs, however old; a gone pid's is broken at once; `LOCK_STALE_MS` judges only a lock naming no
 * pid, another host's, or text naming nobody; a lone pid is an earlier release's lock, read as
 * this host's. A wait of `waitMs` (`LOCK_WAIT_MS`; only a shorter one is taken, which a test
 * passes) is exit 3 `locked`, naming the lock file and the pid and host it names.
 */
export async function withPolicyLock<T>(
  home: string,
  task: () => Promise<T>,
  waitMs: number = LOCK_WAIT_MS,
): Promise<T | FailureAnswer> {
  if (!Number.isInteger(waitMs) || waitMs <= 0 || waitMs > LOCK_WAIT_MS) {
    throw new RangeError(
      `waitMs ${waitMs} is no whole number of milliseconds from 1 to ${LOCK_WAIT_MS}`,
    );
  }
  const path = join(home, POLICY_LOCK);
  let held: HeldLock;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    held = await takeFileLock(path, {
      staleMs: LOCK_STALE_MS,
      barePid: true,
      waitMs,
      pollMs: LOCK_POLL_MS,
      refuse: ({ words }) =>
        new WalletError(
          'LOCKED',
          `the policy lock ${path} has been held for over ${waitMs} ms ${words}; ` +
            'nothing was changed',
        ),
    });
  } catch (error) {
    if (error instanceof WalletError) return failureOf(error);
    return refuse(
      'internal',
      `${path} could not be taken (${(error as NodeJS.ErrnoException).code ?? 'error'}): nothing was changed`,
    );
  }
  try {
    return await task();
  } finally {
    held.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Reading and judging a change

/** The policy file's own JSON (`{ "v": 1 }` with none) and its text, checked against the schema. */
interface Current {
  path: string;
  /** The file's text, or null with no file: a change is written only over the same text. */
  text: string | null;
  json: PolicyJson;
  /** The file with every default filled. */
  file: PolicyFile;
}

function readCurrent(home: string): Current {
  const path = policyPath(home);
  let text: string | null;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
    }
    text = null;
  }
  let json: unknown = { v: 1 };
  if (text !== null) {
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new WalletError('POLICY_INVALID', `${path} is not JSON: ${(error as Error).message}`);
    }
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new WalletError('POLICY_INVALID', `${path} is not a JSON object`);
  }
  const file = parsePolicy(json, path);
  return { path, text, json: json as PolicyJson, file };
}

/** The policy file's text now, or null with none. */
function textNow(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  }
}

/** A segment of a `policy set` field: a field name, or a CAIP-2 chain id or a mint under one. */
const KEY_SEGMENT = /^[A-Za-z0-9_:-]+$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `json` with the field at `segments` set to `value`, making the objects on the way. */
function setAt(json: PolicyJson, segments: readonly string[], value: unknown): void {
  let at: PolicyJson = json;
  for (const [i, segment] of segments.slice(0, -1).entries()) {
    const next = Object.hasOwn(at, segment) ? at[segment] : undefined;
    if (next === undefined) {
      const made: PolicyJson = {};
      at[segment] = made;
      at = made;
    } else if (isObject(next)) {
      at = next;
    } else {
      throw new WalletError(
        'USAGE',
        `${segments.slice(0, i + 1).join('.')} is not an object, so a field under it cannot be set`,
      );
    }
  }
  at[segments[segments.length - 1] ?? ''] = value;
}

/** The value at `segments` of a checked policy, or undefined. */
function valueAt(file: unknown, segments: readonly string[]): unknown {
  let at: unknown = file;
  for (const segment of segments) {
    if (!isObject(at) || !Object.hasOwn(at, segment)) return undefined;
    at = at[segment];
  }
  return at;
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => same(a[key], b[key]));
  }
  return false;
}

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** `a` and `b` compared as decimal numbers (`"25"`, `"0.5"`, base units), or null when either is not one. */
function compareDecimal(a: string, b: string): number | null {
  const x = DECIMAL.exec(a);
  const y = DECIMAL.exec(b);
  if (x === null || y === null) return null;
  const places = Math.max((x[2] ?? '').length, (y[2] ?? '').length);
  const scaled = (m: RegExpExecArray) => BigInt(`${m[1]}${(m[2] ?? '').padEnd(places, '0')}`);
  const diff = scaled(x) - scaled(y);
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
}

/**
 * Fields whose values are ranked from the narrowest: a change down the list narrows, up it widens.
 * `solana.priority_fee`: `fixed` pays the floor, `auto` may pay more in fees,
 * inside the caps.
 */
const RANKED: Readonly<Record<string, readonly string[]>> = { priority_fee: ['fixed', 'auto'] };

/** Whether `after` ranks above `before` in `ranks`; a value not ranked widens. */
function ranksUp(ranks: readonly string[], before: unknown, after: unknown): boolean {
  const was = ranks.indexOf(String(before));
  const now = ranks.indexOf(String(after));
  return was < 0 || now < 0 || now > was;
}

/**
 * Fields whose absence is no limit: the USDC limits (`caps.per_tx_usdc`,
 * `caps.per_day_usdc`; a `budget` always has both) and `solana.self_fee_lamports_per_day`. Taking
 * one away widens, and giving one where there was none narrows.
 */
const LIMITS: ReadonlySet<string> = new Set([
  'per_tx_usdc',
  'per_day_usdc',
  'self_fee_lamports_per_day',
]);

/** Whether a limit (`LIMITS`) moved from `before` to `after` widens: absent is the widest. */
function limitWidens(before: unknown, after: unknown): boolean {
  if (after === undefined) return before !== undefined;
  if (before === undefined) return false;
  return widens(before, after);
}

/**
 * True when `after` lets the wallet sign anything `before` did not: a number or an amount raised,
 * an entry added to a list (a payee, publisher, relay, origin, mint, effect, accepted update; an
 * entry changed counts as one added), a field that was absent given (a budget, a chain's RPC or
 * mints), a limit taken away (`LIMITS`), a ranked field moved up its ranks (`RANKED`), any other
 * value changed. Only what is unchanged, lowered, removed from a list, a limit given, or another
 * field taken away narrows. Over the policy with every default filled, so a field the file leaves
 * out compares as its default (a limit has none).
 */
export function widens(before: unknown, after: unknown): boolean {
  if (same(before, after)) return false;
  if (after === undefined) return false;
  if (before === undefined) return true;
  if (typeof before === 'number' && typeof after === 'number') return after > before;
  if (typeof before === 'string' && typeof after === 'string') {
    const order = compareDecimal(after, before);
    return order === null || order > 0;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    return after.some((item) => !before.some((had) => same(had, item)));
  }
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].some((key) => {
      if (LIMITS.has(key)) return limitWidens(before[key], after[key]);
      const ranks = Object.hasOwn(RANKED, key) ? RANKED[key] : undefined;
      if (ranks === undefined || same(before[key], after[key])) {
        return widens(before[key], after[key]);
      }
      return after[key] !== undefined && ranksUp(ranks, before[key], after[key]);
    });
  }
  return true;
}

/**
 * The USDC limits the file itself puts in force, before any variable narrows them:
 * each number its `caps` write, else its `budget`'s, else none (undefined). A change that
 * writes a cap for the first time may raise it over a `budget` that set it, so this is judged
 * beside the fields.
 */
function capsOf(file: PolicyFile): { perTx: string | undefined; perDay: string | undefined } {
  const perDay = file.caps.per_day_usdc ?? file.budget?.per_day_usdc;
  const set = file.caps.per_tx_usdc ?? file.budget?.per_tx_usdc;
  const perTx =
    set !== undefined && perDay !== undefined && (compareDecimal(set, perDay) ?? 0) > 0
      ? perDay
      : set;
  return { perTx, perDay };
}

/** True when the change from `before` to `after` widens what the wallet signs. */
function changeWidens(before: Current, after: { json: PolicyJson; file: PolicyFile }): boolean {
  if (widens(before.file, after.file)) return true;
  const was = capsOf(before.file);
  const now = capsOf(after.file);
  return limitWidens(was.perTx, now.perTx) || limitWidens(was.perDay, now.perDay);
}

/** The schema's issues with `json`, as a refusal names them. */
function issuesOf(json: PolicyJson): string | undefined {
  const checked = PolicySchema.safeParse(json);
  if (checked.success) return undefined;
  return checked.error.issues
    .map(
      (issue) =>
        `${issue.path.join('.') || 'policy'}: ${
          // Its message names the keys, and the only one the file did not have is the one given.
          issue.code === 'unrecognized_keys' ? 'has no such field as the one given' : issue.message
        }`,
    )
    .join('; ');
}

/**
 * Shows the change at the terminal and asks for `typed` to be typed back; null when it was, else
 * the refusal. With no terminal it is the refusal of an owner's step.
 */
async function confirmed(
  call: CommandCall,
  act: string,
  shown: string,
  typed: string,
): Promise<FailureAnswer | null> {
  const terminal = terminalOf(call);
  if (terminal === undefined || !terminal.interactive) {
    return needsTerminal(act, `the field's name (${typed})`, 'nothing was changed');
  }
  const answer = await terminal.ask(
    `${shown}\nThis widens what the wallet signs. Type the field's name (${typed}) to change it: `,
  );
  if (answer.trim() !== typed) {
    return refuse('usage', "the field's name typed back does not match: nothing was changed");
  }
  return null;
}

/**
 * Writes the change under the policy's lock, only over the text it was judged against: a file
 * changed meanwhile (while the owner was asked) is refused, and nothing is written.
 */
async function written(
  home: string,
  current: Current,
  change: (json: PolicyJson) => void,
): Promise<PolicyFile | FailureAnswer> {
  return withPolicyLock(home, async () => {
    try {
      if (textNow(current.path) !== current.text) {
        throw new WalletError(
          'USAGE',
          `${current.path} changed while the change was judged: nothing was changed`,
        );
      }
      return updatePolicy(home, change);
    } catch (error) {
      return failureOf(error);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// policy set

export const policySetCommand: Command = {
  name: 'policy set',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'paths' },
  run: (call) => policySet(call),
};

async function policySet(call: CommandCall): Promise<Line> {
  if (call.positionals.length !== 2) {
    return refuse(
      'usage',
      `policy set takes a field and its value, as policy set caps.per_tx_usdc 10 ` +
        `(${call.positionals.length} given)`,
    );
  }
  const [key = '', text = ''] = call.positionals;
  const owner = ownerHomeOf(call, 'policy set');
  if (isRefusal(owner)) return owner;
  const segments = key.split('.');
  if (segments.some((s) => !KEY_SEGMENT.test(s) || FORBIDDEN_SEGMENTS.has(s))) {
    return refuse('usage', 'the field given is not a policy field, as caps.per_tx_usdc');
  }

  let current: Current;
  try {
    current = readCurrent(owner.home);
  } catch (error) {
    return failureOf(error);
  }
  // The value as JSON when that fits the schema, else as the text typed.
  const readings: { as: string; value: unknown }[] = [];
  try {
    const value: unknown = JSON.parse(text);
    if (value !== text) readings.push({ as: 'JSON', value });
  } catch {
    // Not JSON: only the text.
  }
  readings.push({ as: 'text', value: text });
  const failed: string[] = [];
  let chosen: { value: unknown; json: PolicyJson; file: PolicyFile } | undefined;
  for (const reading of readings) {
    const json = structuredClone(current.json);
    try {
      setAt(json, segments, reading.value);
    } catch (error) {
      return failureOf(error);
    }
    const issues = issuesOf(json);
    if (issues === undefined) {
      chosen = { value: reading.value, json, file: PolicySchema.parse(json) };
      break;
    }
    failed.push(readings.length === 1 ? issues : `read as ${reading.as}: ${issues}`);
  }
  if (chosen === undefined) {
    return refuse(
      'usage',
      `the change leaves ${current.path} invalid (${failed.join('; ')}): nothing was changed`,
    );
  }

  const old = valueAt(current.file, segments) ?? null;
  const now = valueAt(chosen.file, segments) ?? null;
  const widened = changeWidens(current, chosen);
  const answer = (changed: boolean) => ({
    ok: true,
    path: current.path,
    key,
    old,
    new: now,
    widened,
    changed,
  });
  if (same(current.json, chosen.json)) return answer(false);
  if (widened) {
    const refused = await confirmed(
      call,
      `policy set ${key}, which widens what the wallet signs,`,
      `The wallet owner's policy ${current.path}:\n  ${key}: ${JSON.stringify(old)} -> ${JSON.stringify(now)}`,
      key,
    );
    if (refused !== null) return refused;
  }
  const value = chosen.value;
  const done = await written(owner.home, current, (json) => setAt(json, segments, value));
  if (isRefusal(done)) return done;
  return answer(true);
}

// ---------------------------------------------------------------------------------------------
// policy payout add | remove

export const policyPayoutAddCommand: Command = {
  name: 'policy payout add',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => payoutAdd(call),
};

/** What a payout verb answers: the policy's path and the payout wallets listed now. */
interface PayoutLine extends Line {
  readonly ok: true;
  readonly path: string;
  readonly payout_wallets: readonly string[];
}

/** `policy payout add`'s answer: whether the address was added (false: it was listed already). */
interface PayoutAddedLine extends PayoutLine {
  readonly added: boolean;
}

/** `policy payout remove`'s answer: whether the address was removed (false: it was not listed). */
interface PayoutRemovedLine extends PayoutLine {
  readonly removed: boolean;
}

async function payoutAdd(call: CommandCall): Promise<PayoutAddedLine | Line> {
  const owner = ownerHomeOf(call, 'policy payout add');
  if (isRefusal(owner)) return owner;
  const address = call.positionals[0] ?? '';
  let current: Current;
  try {
    current = readCurrent(owner.home);
  } catch (error) {
    return failureOf(error);
  }
  if (current.file.payout_wallets.includes(address)) {
    return {
      ok: true,
      path: current.path,
      added: false,
      payout_wallets: current.file.payout_wallets,
    };
  }
  const json = structuredClone(current.json);
  const listed = Array.isArray(json.payout_wallets) ? json.payout_wallets : [];
  json.payout_wallets = [...listed, address];
  if (issuesOf(json) !== undefined) {
    return refuse(
      'usage',
      'policy payout add takes a Solana address (base58, 32 to 44 characters), and the address ' +
        'given is not one: nothing was changed',
    );
  }
  const refused = await confirmed(
    call,
    'policy payout add, which adds a payee the wallet pays without a hold,',
    `The wallet owner's policy ${current.path}:\n  payout_wallets: add ${address}`,
    'payout_wallets',
  );
  if (refused !== null) return refused;
  const done = await withPolicyLock(owner.home, async () => {
    try {
      if (textNow(current.path) !== current.text) {
        throw new WalletError(
          'USAGE',
          `${current.path} changed while the change was judged: nothing was changed`,
        );
      }
      return addPayout(owner.home, address);
    } catch (error) {
      return failureOf(error);
    }
  });
  if (typeof done !== 'boolean') return done;
  return payoutAnswer(owner.home, { added: done });
}

/** A payout verb's answer, read back from the policy file as it stands now. */
function payoutAnswer(home: string, what: { added: boolean }): PayoutAddedLine | Line;
function payoutAnswer(home: string, what: { removed: boolean }): PayoutRemovedLine | Line;
function payoutAnswer(
  home: string,
  what: { added: boolean } | { removed: boolean },
): PayoutAddedLine | PayoutRemovedLine | Line {
  try {
    const loaded = loadPolicy(home, {});
    return { ok: true, path: loaded.path, ...what, payout_wallets: loaded.file.payout_wallets };
  } catch (error) {
    return failureOf(error);
  }
}

export const policyPayoutRemoveCommand: Command = {
  name: 'policy payout remove',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => payoutRemove(call),
};

async function payoutRemove(call: CommandCall): Promise<PayoutRemovedLine | Line> {
  const owner = ownerHomeOf(call, 'policy payout remove');
  if (isRefusal(owner)) return owner;
  const address = call.positionals[0] ?? '';
  const done = await withPolicyLock(owner.home, async () => {
    try {
      return removePayout(owner.home, address);
    } catch (error) {
      return failureOf(error);
    }
  });
  if (typeof done !== 'boolean') return done;
  // The address is never repeated: the answer lists what stays.
  return payoutAnswer(owner.home, { removed: done });
}
