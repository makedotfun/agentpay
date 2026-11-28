import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { EXIT_MEANING, type FailureAnswer, resolveChain } from '@agentpay/solana/contract';
import type { Recorder } from '@agentpay/telemetry/api';
import type { ExportConfirm, WalletService } from '@agentpay/wallet/api';
import {
  openWalletService,
  serviceSocketOf,
  type WalletServiceOptions,
  walletHomeOf,
} from '@agentpay/wallet/service';
import pkg from '../package.json' with { type: 'json' };
import { addressCommand } from './commands/address.ts';
import { allowanceRequestCommand, allowanceShowCommand } from './commands/allowance.ts';
import {
  approvalsApproveCommand,
  approvalsDenyCommand,
  approvalsListCommand,
} from './commands/approvals.ts';
import { payCommand, type RepeatedCall } from './commands/pay.ts';
import {
  policyPayoutAddCommand,
  policyPayoutRemoveCommand,
  policySetCommand,
  policyShowCommand,
} from './commands/policy.ts';
import { railsAddCommand, railsListCommand, railsRemoveCommand } from './commands/rails.ts';
import { scanCommand } from './commands/scan.ts';
import { sendCommand } from './commands/send.ts';
import { signMessageCommand } from './commands/sign-message.ts';
import { signTransactionCommand } from './commands/sign-transaction.ts';
import { signerInstallCommand } from './commands/signer-install.ts';
import { type NoteCall, signerdCommand } from './commands/signerd.ts';
import { statusCommand } from './commands/status.ts';
import { telemetryFlushCommand, telemetryStatusCommand } from './commands/telemetry.ts';
import { walletImportCommand, walletNewCommand } from './commands/wallet.ts';
import {
  type OwnerCall,
  type TerminalCall,
  walletDiscoverCommand,
  walletExportCommand,
  walletListCommand,
  walletRetireSourceCommand,
  walletRotateCommand,
  walletUseCommand,
} from './commands/wallet-admin.ts';
import {
  type CliIo,
  type Command,
  type FlagValue,
  frame,
  isFailure,
  type Line,
  readStdin,
  refuse,
} from './frame.ts';
import { QUIET_VERBS } from './telemetry.ts';

/**
 * `agentpay <verb> [flags]`: the command table and the argv parser (`node:util` `parseArgs`, no
 * dependency). Every run answers exactly one JSON line on stdout and exits with its code
 * (`frame`): an unknown verb is exit 2 `unknown_verb`, an unknown flag exit 2 `unknown_flag`, any
 * other argv the verb does not take exit 2 `usage`. `agentpay` with no verb prints the usage on
 * standard error and answers `unknown_verb`; `--help` prints it and `--version` the version, on
 * standard error, each answering an `ok` line (exit 0).
 *
 * A flag its spec marks `repeat` (`pay --header`) may be given more than once; every other flag
 * given twice is exit 2 `usage`.
 *
 * No verb takes a key on argv, and no refusal repeats an argument's value: a
 * mistyped flag may hold anything. The verbs name the flag and what it takes; as a last guard, a
 * refusal's `why` (and a note on standard error) that still holds a long value given on argv has
 * it replaced by the flag's name before it is printed.
 */

/** Every verb, in the order usage lists them. A verb of two words is a group and its verb. */
export const COMMANDS: readonly Command[] = [
  addressCommand,
  signMessageCommand,
  signTransactionCommand,
  payCommand,
  sendCommand,
  allowanceRequestCommand,
  allowanceShowCommand,
  walletNewCommand,
  walletImportCommand,
  walletDiscoverCommand,
  walletListCommand,
  walletUseCommand,
  walletExportCommand,
  walletRetireSourceCommand,
  railsAddCommand,
  railsListCommand,
  statusCommand,
  policyShowCommand,
  scanCommand,
  telemetryStatusCommand,
  telemetryFlushCommand,
  approvalsListCommand,
  approvalsApproveCommand,
  approvalsDenyCommand,
  policySetCommand,
  policyPayoutAddCommand,
  policyPayoutRemoveCommand,
  walletRotateCommand,
  railsRemoveCommand,
  signerdCommand,
  signerInstallCommand,
];

/**
 * The owner's verbs that change this machine's own home: on the separate-principal tier (a signer's
 * socket in use) they are refused here, since the vault, the policy, the rails and the approvals
 * are the signer's own user's.
 */
const OWNER_ONLY: readonly string[] = [
  'approvals approve',
  'approvals deny',
  'policy set',
  'policy payout add',
  'policy payout remove',
  'wallet rotate',
  'rails remove',
];

/** The bin's version, from its manifest. */
export const VERSION: string = pkg.version;

/** What a verb's one positional is, for usage. */
const POSITIONAL: Readonly<Record<string, string>> = {
  pay: '<url>',
  'wallet use': '<name or address>',
  'rails add': '<origin or file>',
  'approvals approve': '<id>',
  'approvals deny': '<id>',
  'policy set': '<field> <value>',
  'policy payout add': '<address>',
  'policy payout remove': '<address>',
  'rails remove': '<id>',
};

/** Opens the wallet service a verb runs over; tests pass a fake one. */
export type OpenService = (options: WalletServiceOptions) => WalletService;

/**
 * Runs one verb over `io` and answers its exit code; `bin.ts` exits with it. `open` opens the
 * wallet service (default `openWalletService`), once the verb's argv has been checked.
 */
export function run(
  argv: readonly string[],
  io: CliIo,
  open: OpenService = openWalletService,
): Promise<number> {
  return frame(io, () => dispatch(argv, io, open));
}

/** The usage text `agentpay`, `agentpay --help` and `agentpay -h` print on standard error. */
export function usage(): string {
  const verbs = COMMANDS.map((command) => {
    const { spec } = command;
    const words = [`  agentpay ${command.name}`];
    if (spec.positionals === 'one') words.push(POSITIONAL[command.name] ?? '<argument>');
    if (spec.positionals === 'paths') words.push(POSITIONAL[command.name] ?? '<path>...');
    for (const [name, flag] of Object.entries(spec.flags)) {
      const value =
        flag.type === 'boolean'
          ? ''
          : ` ${flag.values === undefined ? '<value>' : flag.values.join(flag.list === true ? ',' : '|')}`;
      const word = flag.required === true ? `--${name}${value}` : `[--${name}${value}]`;
      words.push(flag.repeat === true ? `${word}...` : word);
    }
    if (spec.stdin !== 'none') words.push(spec.stdin === 'text' ? '< text' : '< wire');
    return words.join(' ');
  });
  const exits = Object.entries(EXIT_MEANING)
    .map(([code, meaning]) => `${code} ${meaning}`)
    .join(', ');
  return [
    `agentpay ${VERSION}: a wallet that keeps its keys on this machine.`,
    '',
    'usage:',
    ...verbs,
    '  agentpay --help | --version',
    '',
    `The owner's verbs (${OWNER_ONLY.join(', ')}) change this machine's own wallet home; over a`,
    "signer's socket (AGENTPAY_SIGNER_SOCKET, or the installed one) they are refused here. Those",
    'that widen what the wallet signs, and rails remove, need an interactive terminal and a typed',
    'confirmation.',
    '',
    "allowance request prints the owner's approve of this wallet as an unsigned transaction, for",
    'the owner to sign and send in its own wallet: nothing here signs an approve. Once it lands, the',
    "owner records it with policy set allowance on the vault's own user, and pay draws on it only",
    "when this wallet's own USDC is short. An allowance draw is refused beside a pinned program's",
    'instruction (the simulated path counts only accounts the wallet owns), and the fee payer may',
    "never be the allowance's owner. allowance show reads what it lets the wallet move now.",
    '',
    'By default each run leaves pseudonymous telemetry (the verb, its exit and timing, and each',
    "wallet operation's chain, rail, amount, outcome and transaction id; never a key, a wallet",
    'address, argv or a path) for telemetry flush to send later: AGENTPAY_TELEMETRY=0 turns it',
    'off, AGENTPAY_TELEMETRY=log prints each payload on standard error and sends nothing, and',
    'TELEMETRY.md lists every field.',
    '',
    'Every verb prints exactly one JSON line on standard output and exits with its code:',
    `${exits}.`,
    '',
  ].join('\n');
}

/** Tells the run's telemetry which verb this is (a name from the table, never a word of argv). */
function told(io: CliIo, verb: string): void {
  try {
    io.telemetry?.verb(verb);
  } catch {
    // Telemetry never reaches the answer.
  }
}

/**
 * The recorder the verb's wallet service records through: the run's, except for a verb that
 * records nothing (`QUIET_VERBS`), or none.
 */
function recorderOf(io: CliIo, verb: string): Recorder | undefined {
  if (QUIET_VERBS.includes(verb)) return undefined;
  try {
    return io.telemetry?.recorder;
  } catch {
    return undefined;
  }
}

async function dispatch(argv: readonly string[], io: CliIo, open: OpenService): Promise<Line> {
  const [first] = argv;
  if (first === undefined) io.stderr(usage());
  if (argv.length === 1 && (first === '--help' || first === '-h')) {
    told(io, 'help');
    io.stderr(usage());
    const answer = { ok: true, verbs: COMMANDS.map((c) => c.name) };
    return answer;
  }
  if (argv.length === 1 && first === '--version') {
    told(io, 'version');
    io.stderr(`agentpay ${VERSION}\n`);
    const answer = { ok: true, version: VERSION };
    return answer;
  }
  const found = commandOf(argv);
  if (!('command' in found)) {
    told(io, 'unknown');
    return found;
  }
  const { command, rest } = found;
  told(io, command.name);
  const recorder = recorderOf(io, command.name);
  const parsed = parseFlags(command, rest);
  if (!('flags' in parsed)) return parsed;
  const given = parsed.given;
  const scrub = (text: string) => scrubbed(text, given, io.cwd);
  let stdin: Uint8Array = new Uint8Array(0);
  if (command.spec.stdin !== 'none') {
    const read = await readStdin(io.stdin);
    if (!(read instanceof Uint8Array)) return read;
    stdin = read;
  }
  // On the command line the environment is the caller's, the agent's own, so it may only narrow
  // what the wallet allows. The run's recorder goes to the service, so its `wallet.op` shares the
  // `cli.verb`'s invocation.
  const options: WalletServiceOptions = {
    ...io.service,
    ...(recorder === undefined ? {} : { telemetry: recorder }),
    env: io.env,
    envOwner: 'caller',
    cwd: io.cwd,
    stderr: (line) => io.stderr(`${scrub(line)}\n`),
  };
  const service = open(options);
  const call: TerminalCall & RepeatedCall & NoteCall & OwnerCall = {
    flags: parsed.flags,
    repeated: parsed.repeated,
    positionals: parsed.positionals,
    stdin,
    service,
    env: io.env,
    cwd: io.cwd,
    terminal: terminalOf(io),
    stderr: (text) => io.stderr(scrub(text)),
    owner: {
      socket: serviceSocketOf(options),
      home: walletHomeOf(io.env),
      options,
    },
  };
  const line = await command.run(call);
  if (!isFailure(line)) return line;
  const refusal: FailureAnswer = { ...line, why: scrub(line.why) };
  return refusal;
}

/**
 * The terminal on standard input, for `wallet export` and `wallet retire-source`: interactive only when stdin is a TTY; a
 * question is written to standard error and answered by the next line typed (an input that ends
 * first answers what it held). Only a person at a terminal sees the question, which names the
 * file as given: no agent reaches it.
 */
function terminalOf(io: CliIo): ExportConfirm {
  return {
    interactive: io.stdin.isTTY === true,
    ask: async (prompt) => {
      io.stderr(prompt);
      const decoder = new TextDecoder();
      let typed = '';
      for await (const chunk of io.stdin) {
        typed += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        const end = typed.indexOf('\n');
        if (end >= 0) return typed.slice(0, end).replace(/\r$/, '');
      }
      return typed;
    },
  };
}

/** A word typed on argv, repeated in a refusal only when it looks like a verb or flag name. */
function said(word: string, fallback: string): string {
  return /^-{0,2}[a-z][a-z0-9-]{0,30}$/.test(word) ? word : fallback;
}

function verbList(commands: readonly Command[]): string {
  return commands.map((c) => c.name).join(', ');
}

/**
 * The verb argv names (one word, or a group and its verb, `policy payout add` a group of two) and
 * the argv after it: the longest name argv starts with.
 */
function commandOf(
  argv: readonly string[],
): { command: Command; rest: readonly string[] } | FailureAnswer {
  const [first, second] = argv;
  if (first === undefined) {
    return refuse('unknown_verb', `agentpay needs a verb: ${verbList(COMMANDS)}`);
  }
  for (const words of [3, 2, 1]) {
    if (argv.length < words) continue;
    const name = argv.slice(0, words).join(' ');
    const named = COMMANDS.find((c) => c.name === name);
    if (named !== undefined) return { command: named, rest: argv.slice(words) };
  }
  // A group (`wallet`, `policy payout`) without one of its verbs: the longest group argv names.
  const groupOf = (prefix: string) => COMMANDS.filter((c) => c.name.startsWith(`${prefix} `));
  const pair = second === undefined ? undefined : `${first} ${second}`;
  const inner = pair === undefined ? [] : groupOf(pair);
  const [prefix, group, next] =
    pair !== undefined && inner.length > 0
      ? [pair, inner, argv[2]]
      : [first, groupOf(first), second];
  if (group.length > 0) {
    const verbs = group.map((c) => c.name.slice(prefix.length + 1)).join(', ');
    return refuse(
      'unknown_verb',
      next === undefined
        ? `${prefix} needs a verb: ${verbs}`
        : `${prefix} ${said(next, 'that')} is not a verb: ${prefix} takes ${verbs}`,
    );
  }
  return refuse(
    'unknown_verb',
    `${said(first, 'that')} is not an agentpay verb: use one of ${verbList(COMMANDS)}`,
  );
}

/** A value typed on argv, and how a refusal names it instead: its flag, or "the argument". */
export interface Given {
  value: string;
  label: string;
}

interface Parsed {
  flags: Record<string, FlagValue>;
  /** Every value of a flag its spec marks `repeat`, in argv order (its first is in `flags`). */
  repeated: Record<string, string[]>;
  positionals: string[];
  /** The values typed on argv that a refusal must not repeat (not a closed set's). */
  given: Given[];
}

/**
 * argv after the verb, checked against the verb's spec: each flag known, given once, a string
 * flag with its value and a boolean with none; required flags present; closed sets and lists
 * within their values; exclusive flags apart; the positionals the verb takes. Defaults fill what
 * is absent.
 */
function parseFlags(command: Command, args: readonly string[]): Parsed | FailureAnswer {
  const { spec } = command;
  const options = Object.fromEntries(
    Object.entries(spec.flags).map(([name, flag]) => [name, { type: flag.type }]),
  );
  // Not strict: every token is checked below, with refusals that never repeat a value.
  const { tokens } = parseArgs({
    args: [...args],
    options,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const flags: Record<string, FlagValue> = {};
  const repeated: Record<string, string[]> = {};
  const positionals: string[] = [];
  const given: Given[] = [];
  for (const token of tokens) {
    if (token.kind === 'positional') {
      positionals.push(token.value);
      given.push({ value: token.value, label: 'the argument given' });
      continue;
    }
    if (token.kind !== 'option') continue;
    const flag = Object.hasOwn(spec.flags, token.name) ? spec.flags[token.name] : undefined;
    if (flag === undefined) {
      return refuse(
        'unknown_flag',
        `${said(token.rawName, 'a flag')} is not a flag of ${command.name}` +
          (Object.keys(spec.flags).length === 0
            ? ', which takes none'
            : `: it takes ${Object.keys(spec.flags)
                .map((n) => `--${n}`)
                .join(', ')}`),
      );
    }
    if (token.name in flags && flag.repeat !== true) {
      return refuse('usage', `--${token.name} is given twice`);
    }
    if (flag.type === 'boolean') {
      if (token.value !== undefined) return refuse('usage', `--${token.name} takes no value`);
      flags[token.name] = true;
      continue;
    }
    if (token.value === undefined || (!token.inlineValue && token.value.startsWith('-'))) {
      return refuse('usage', `--${token.name} needs a value: ${flag.meaning}`);
    }
    if (flag.repeat === true) {
      repeated[token.name] = [...(repeated[token.name] ?? []), token.value];
      flags[token.name] ??= token.value;
    } else {
      flags[token.name] = token.value;
    }
    if (flag.values === undefined) {
      given.push({ value: token.value, label: `the value given to --${token.name}` });
    }
  }

  for (const [name, flag] of Object.entries(spec.flags)) {
    const value = flags[name];
    if (value === undefined) {
      if (flag.required === true) {
        return refuse('usage', `${command.name} needs --${name}: ${flag.meaning}`);
      }
      if (flag.default !== undefined) flags[name] = flag.default;
      continue;
    }
    if (typeof value === 'string' && flag.values !== undefined) {
      const items = (repeated[name] ?? [value]).flatMap((one) =>
        flag.list === true ? one.split(',') : [one],
      );
      if (items.some((item) => !flag.values?.includes(item))) {
        return refuse(
          'usage',
          `--${name} takes ${flag.list === true ? 'a comma-separated list of ' : 'one of '}` +
            flag.values.join(', '),
        );
      }
    }
  }
  for (const group of spec.exclusive) {
    const named = group.filter((name) => wasGiven(name, tokens));
    if (named.length > 1) {
      return refuse(
        'usage',
        `${named.map((n) => `--${n}`).join(' and ')} may not be given together`,
      );
    }
  }

  const count = positionals.length;
  if (spec.positionals === 'none' && count > 0) {
    return refuse('usage', `${command.name} takes no argument beyond its flags (${count} given)`);
  }
  if (spec.positionals === 'one' && count !== 1) {
    return refuse('usage', `${command.name} takes exactly one argument (${count} given)`);
  }
  if (spec.positionals === 'paths' && count === 0) {
    return refuse('usage', `${command.name} takes one or more paths`);
  }
  return { flags, repeated, positionals, given };
}

/** Whether `name` was on argv, as opposed to filled by its default. */
function wasGiven(name: string, tokens: readonly { kind: string; name?: string }[]): boolean {
  return tokens.some((t) => t.kind === 'option' && t.name === name);
}

/**
 * The fewest characters any key this wallet reads is written in (32 bytes as base58 is 32 to 44,
 * as hex 64, as base64 44): a shorter value is no key, and replacing it would garble the text.
 */
const SHORTEST_KEY_TEXT = 32;

/** A dotted field of the policy: a field name, then parts of field names or chain ids. */
const POLICY_FIELD = /^[a-z_]+(?:\.[A-Za-z0-9_:-]+)+$/;

/**
 * True for a value a refusal may name as it is: shorter than any key, a chain id the contract's
 * own parser reads (a CAIP-2 id is no secret, and the reader needs it), an `http(s)` URL with no
 * credentials (an origin, which the lift for a held pin must name), a dotted policy field each of
 * whose parts is short or a chain id (`rpc.solana:<genesis>`, as `policy set` takes it), or the
 * path of something that exists (relative to `cwd`, `@` dropped as `--expect` takes it), which is a
 * file's name, not a key.
 */
function mayRepeat(value: string, cwd: string): boolean {
  if (value.length < SHORTEST_KEY_TEXT) return true;
  if (resolveChain(value) !== null) return true;
  if (
    POLICY_FIELD.test(value) &&
    value.split('.').every((part) => part.length < SHORTEST_KEY_TEXT || resolveChain(part) !== null)
  ) {
    return true;
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username === '' && url.password === '') return true;
    } catch {
      // Not a URL after all: judged as any other value.
    }
  }
  for (const path of new Set([value, value.replace(/^@/, '')])) {
    try {
      lstatSync(resolve(cwd, path));
      return true;
    } catch {
      // Nothing there.
    }
  }
  return false;
}

/**
 * `text` with every value typed on argv that it must not repeat replaced by how it was given (its
 * flag, or "the argument given"): as typed, as quoted JSON, and as the path it names from `cwd`.
 */
export function scrubbed(text: string, given: readonly Given[], cwd: string): string {
  let out = text;
  for (const { value, label } of given) {
    if (mayRepeat(value, cwd)) continue;
    const forms = new Set<string>();
    for (const form of [value, value.replace(/^@/, '')]) {
      if (form === '') continue;
      for (const shown of [resolve(cwd, form), form]) {
        forms.add(JSON.stringify(shown));
        forms.add(shown);
      }
    }
    for (const form of [...forms].sort((a, b) => b.length - a.length)) {
      out = out.replaceAll(form, label);
    }
  }
  return out;
}
