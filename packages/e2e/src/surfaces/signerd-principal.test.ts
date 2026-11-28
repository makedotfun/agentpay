// The signerd-principal surface: `agentpay signer install` on a real Linux host, for a second
// system user the surface makes (the agent's), and what that user can and cannot do once it is
// installed. It needs Linux with systemd, passwordless sudo, and CI or AGENTPAY_E2E_SIGNERD=1
// (manifest.ts): it makes and removes system users, groups and a unit.
//
// `signer install` refuses a program its client user could change, and a CI runner's checkout and
// node are the runner's. So the surface first copies node and the built repo (no .git, no .tmp) to
// a fresh root-owned directory, and installs from there; a dry run from the checkout itself shows
// the refusal. The copy goes under the first of `COPY_BASES` that passes the install's own check
// (every directory from it up to / root's, none writable by others or by a group but root's): on
// GitHub's Ubuntu runner others may write /opt, so a copy there is refused. Then:
//
// - the install for the agent's user: the signer user, the clients group with the agent in it, the
//   unit enabled and started, its socket up; no warning that the agent has passwordless sudo;
// - the signer's owner, in its own process as the signer's user (`sudo -u agentpay-signer`, the
//   install's own `as_signer`): a fresh key sealed with its source retired, the policy (its own
//   Solana RPC, a loopback site listed as make.fun's stand-in), the stand-in's rails pinned;
// - as the agent's user, through the socket: `address` (no AGENTPAY_HOME named, so the installed
//   socket is found) and a sign inside policy, both tier separate-principal, the wire verified;
// - as the agent's user: reading the vault, the unlock secret and the ledger fails, writing
//   policy.json fails and leaves it as it was; `policy set` and `approvals approve` are refused by
//   the client, and the same methods sent raw to the socket are refused by the daemon; a held text
//   stays held; a key planted in the agent's own home, which the signer's user cannot read, is
//   found by `scan`, its bytes sent over the socket;
// - no telemetry: nothing it ran left a spool or an install id, and no detached flusher runs;
// - everything it made removed: the unit, both users, both groups, the signer's home, the copy.
//
// Every process it starts runs with telemetry off (`AGENTPAY_TELEMETRY=0`), so no run of this
// surface reaches the real ingest or writes into a real home: each `agentpay` run as the runner or
// as root also gets a temp `HOME` and `AGENTPAY_HOME` of the surface's own, and the daemon gets the
// switch from a systemd drop-in the surface writes beside the unit before the install first starts
// it (the unit `signer install` writes keeps the product's default; an operator turns it off the
// same way). The drop-in goes with the unit at cleanup.
//
// The chain is the loopback RPC stub, the site a loopback server in this process. The agent's and
// the signer's processes run under sudo as other users, so they cannot write the net tripwire's
// log in this run dir and run without it; every origin they are handed is loopback. Each command
// and its output lands in signerd-principal-bin.log (no key travels in argv or on stdout), the rows
// in signerd-principal.json.
//
// The commands that prepare and clear the machine (useradd, mkdir, install, the copy, chown, chmod,
// userdel, groupdel, rm, systemctl in the cleanup) are host setup, not the product, and are run so
// that a slow or stuck host does not read as agentpay failing: no stdin, done when they exit (a
// process they leave behind holding their pipes is let go, then killed by root), stopped at a
// minute with a SIGTERM sudo relays to them. A stopped one has its postcondition read; when it
// holds the row goes on, else its leftovers are cleared and it is tried once more, then the row
// fails naming host setup. Each that limped is in the JSON's `limped`. Every `agentpay` command,
// and the daemon, keeps its strict exit checks and the timeouts above.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  parseLine,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  entryFeeHousePaid,
  MAKEFUN_CHAIN,
  type MakefunKeys,
  makefunKeys,
  makefunReader,
  makefunTexts,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import { encodingsOf, parseSolanaKey } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import {
  type Address,
  getBase64Encoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  type KeyPairSigner,
  verifySignature,
} from '@solana/kit';
import { REPO_ROOT } from '../lib/env.ts';
import { type RpcStub, startRpcStub } from '../lib/rpc-stub.ts';
import { runDir } from '../lib/run-dir.ts';
import { PIDS_FILE, type PidRecord } from '../lib/spawn.ts';
import { signerdHost, signerdOptIn } from '../manifest.ts';

const SURFACE = 'signerd-principal';
const LOG = 'signerd-principal-bin.log';
/** The checkout's own bin: `signer install` refuses it where the runner owns it. */
const CHECKOUT_BIN = join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');
/** The PATH every command here runs with: the system's (signer install's `SYSTEM_PATH`). */
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const COMMAND_TIMEOUT_MS = 120_000;
/** Copying node_modules may take a while on a cold disk. */
const COPY_TIMEOUT_MS = 600_000;
/** How long one host setup command may run before it is stopped and its postcondition read. */
const HOST_TIMEOUT_MS = 60_000;
/** After the SIGTERM a stopped host command's sudo relays, how long before sudo is killed. */
const HOST_TERM_GRACE_MS = 5_000;
/** After a host command exits, how long what it printed may take to drain from its pipes. */
const HOST_DRAIN_MS = 2_000;
const WAIT_MS = 30_000;
const LOOPBACK_ID = '127.0.0.1';
/**
 * Where the root-owned copy may go, tried in order. None is changed to make it pass: a host where
 * none passes fails the first row, naming each one and why.
 */
const COPY_BASES = ['/usr/local/lib', '/var/lib', '/srv', '/opt'] as const;
const TIER = { tier: 'separate-principal', hijack_bound: 'policy' } as const;
/** The switch every process here runs with: no event is kept, no flusher started. */
const TELEMETRY_OFF = 'AGENTPAY_TELEMETRY=0';
/** The daemon's drop-in, in `<unit path>.d/`: read by the install's own daemon-reload. */
const DROP_IN = 'e2e-telemetry-off.conf';
const DROP_IN_TEXT = [
  '# Written by the agentpay e2e signerd-principal surface, removed with the unit:',
  '# the daemon it installs sends no telemetry.',
  '[Service]',
  `Environment=${TELEMETRY_OFF}`,
  '',
].join('\n');
/** What a home's telemetry leaves: the spool's folder and the install id (`<AGENTPAY_HOME>/…`). */
const TELEMETRY_FILES = ['telemetry', 'install-id'] as const;

// biome-ignore lint/suspicious/noExplicitAny: a parsed line is narrowed by the assertions
type Line = Record<string, any>;

/** Why this surface cannot run here (the manifest's own gate), or false. */
const skip: string | false = signerdOptIn(process.env) ?? signerdHost(process.env) ?? false;

const run = runDir();

interface Ran {
  who: string;
  argv: string[];
  exit: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
  /** It ran past its timeout and was stopped. */
  timedOut: boolean;
  /** It exited and something it left behind still held its stdout or stderr (host commands). */
  held: boolean;
  /** What was left in its process group after a stop or a hold was killed by root. */
  reaped: boolean;
}

/** One run of a host command, as the record keeps it. */
type Try = Pick<Ran, 'exit' | 'signal' | 'timedOut' | 'held' | 'reaped' | 'ms'>;

/**
 * A host setup command that did not simply run and exit 0: its pipes held after it exited, it
 * was stopped and its postcondition read, it took a second try, or it failed even so.
 */
interface Limp {
  step: string;
  argv: string[];
  how:
    | 'pipes held after exit'
    | 'exited 0 once stopped'
    | 'postcondition held after a stop'
    | 'second try'
    | 'failed';
  tries: Try[];
  /** Why its postcondition did not hold, when it was read and did not. */
  why?: string;
}

/** What install named, read off its dry run: never assumed. */
interface Names {
  user: string;
  group: string;
  home: string;
  socket: string;
  unitPath: string;
  unit: string;
}

/** What this surface made, so it removes exactly that. */
const made: {
  agent: string | null;
  agentHome: string | null;
  copy: string | null;
  /** The unit's drop-in directory, once written. */
  dropIn: string | null;
  installed: boolean;
  cleaned: boolean;
} = {
  agent: null,
  agentHome: null,
  copy: null,
  dropIn: null,
  installed: false,
  cleaned: false,
};

const record: {
  names?: Names;
  agent?: string;
  copy?: string;
  /** The bases tried for the copy, each with why it was passed over (null: the one taken). */
  bases?: { base: string; refused: string | null }[];
  rows: Record<string, unknown>;
  /** Each cleanup step's exit, and whether that exit is one the step expects. */
  cleanup: { step: string; exit: number | null; ok: boolean }[];
  /** Every host command that limped; empty on a run where each one simply ran. */
  limped: Limp[];
  /**
   * The runner's and root's own homes: whether each telemetry path there existed before this
   * surface ran anything (only existence is read, never what is in it).
   */
  realHomes: { path: string; before: boolean }[];
  commands: Omit<Ran, 'stdout' | 'stderr'>[];
} = { rows: {}, cleanup: [], limped: [], realHomes: [], commands: [] };

let names: Names | null = null;
let stub: RpcStub | null = null;
let site: { origin: string; rails: string | null; server: Server } | null = null;
let signerWallet = '';
let signerEncodings: { name: string; text: string }[] = [];
let mkeys: MakefunKeys | null = null;
/** A runner-owned temp dir for files handed to root's `install`; removed at the end. */
const scratch = mkdtempSync(join(tmpdir(), 'agentpay-e2e-signerd-'));
/** `HOME` and `AGENTPAY_HOME` of the runner's own `agentpay` runs (the dry runs). */
const runnerHome = mkdtempSync(join(scratch, 'home-'));

/** One JSON value as a line, bigints as strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/**
 * Runs argv with no shell, the system PATH, telemetry off and `env`, from `/`; every command and
 * what it printed is appended to the log. sudo drops this environment: what runs as another user
 * is handed its own through `env` (`asUser`, the root install).
 *
 * A command of the product (and every read of what it did) gets its stdin written whole then
 * closed, is SIGKILLed at its timeout, and is done when its pipes close. A `host` command (one that
 * prepares or clears the machine) reads no stdin and is done when it EXITS: what it printed is
 * drained for a moment, then its pipes are let go even if something it left behind still holds
 * them (`held`). At its timeout it gets SIGTERM, which sudo relays to root's command; SIGKILL,
 * which sudo cannot catch to relay and which so leaves root's command running with the pipes,
 * comes only after a grace. It runs the e2e way, in a process group of its own recorded in
 * pids.jsonl for the run's survivor sweep; after a stop or a hold, root kills what is left in that
 * group (`reaped`), so a host that limped leaves nothing running.
 */
async function exec(
  who: string,
  argv: string[],
  options: {
    stdin?: string;
    timeoutMs?: number;
    host?: boolean;
    env?: Record<string, string>;
  } = {},
): Promise<Ran> {
  const [file, ...args] = argv;
  assert.ok(file, 'no command');
  const host = options.host === true;
  assert.ok(!host || options.stdin === undefined, 'a host command reads no stdin');
  const started = Date.now();
  const logPath = join(run, LOG);
  const shown = argv.join(' ');
  appendFileSync(logPath, `[spawn ${new Date(started).toISOString()}] ${who}: ${shown}\n`);
  const child = spawn(file, args, {
    cwd: '/',
    env: { PATH: SYSTEM_PATH, LANG: 'C', LC_ALL: 'C', AGENTPAY_TELEMETRY: '0', ...options.env },
    stdio: [host ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached: host,
  });
  if (host && child.pid !== undefined) {
    const pid: PidRecord = {
      pid: child.pid,
      label: `host: ${argv[3] ?? file}`,
      surface: SURFACE,
      log: LOG,
      startedAt: started,
      command: shown,
    };
    appendFileSync(join(run, PIDS_FILE), `${JSON.stringify(pid)}\n`);
  }
  const { stdin, stdout, stderr } = child;
  assert.ok(stdout && stderr, 'no pipes');
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk));
  stderr.on('data', (chunk: Buffer) => err.push(chunk));
  // Both listened for from the spawn: `close` may come in the same tick as `exit`.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null }));
    child.once(host ? 'exit' : 'close', (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<true>((resolve) => child.once('close', () => resolve(true)));
  if (stdin) {
    stdin.on('error', () => {});
    stdin.end(options.stdin);
  }
  let timedOut = false;
  let kill: NodeJS.Timeout | undefined;
  const timer = setTimeout(
    () => {
      timedOut = true;
      if (!host) {
        child.kill('SIGKILL');
        return;
      }
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), HOST_TERM_GRACE_MS);
    },
    options.timeoutMs ?? (host ? HOST_TIMEOUT_MS : COMMAND_TIMEOUT_MS),
  );
  const { code, signal } = await exited;
  clearTimeout(timer);
  clearTimeout(kill);
  let held = false;
  if (host) {
    let drain: NodeJS.Timeout | undefined;
    const drained = new Promise<false>((resolve) => {
      drain = setTimeout(() => resolve(false), HOST_DRAIN_MS);
    });
    held = !(await Promise.race([closed, drained]));
    clearTimeout(drain);
    if (held) {
      stdout.destroy();
      stderr.destroy();
    }
  }
  // Its group's id is its pid; `kill` exits 0 only when something there was signalled.
  const reaped =
    host &&
    (held || timedOut) &&
    child.pid !== undefined &&
    (await exec('root', ['sudo', '-n', '--', 'kill', '-s', 'KILL', '--', `-${child.pid}`])).exit ===
      0;
  const ran: Ran = {
    who,
    argv,
    exit: code,
    signal,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
    ms: Date.now() - started,
    timedOut,
    held,
    reaped,
  };
  appendFileSync(
    logPath,
    `${ran.stdout}${ran.stderr === '' ? '' : `[stderr]\n${ran.stderr}\n`}` +
      `[exit ${new Date().toISOString()}] ${who}: ${shown}: code ${code} signal ${signal}` +
      `${timedOut ? ' (timed out)' : ''}${held ? ' (pipes still held at exit: let go)' : ''}` +
      `${reaped ? ' (what it left in its group: killed)' : ''}\n`,
  );
  record.commands.push({ who, argv, exit: code, signal, ms: ran.ms, timedOut, held, reaped });
  return ran;
}

/** argv as root. */
function asRoot(argv: string[], timeoutMs?: number): Promise<Ran> {
  return exec('root', ['sudo', '-n', '--', ...argv], timeoutMs === undefined ? {} : { timeoutMs });
}

/** argv as root, which must succeed. */
async function root(argv: string[], timeoutMs?: number): Promise<Ran> {
  const ran = await asRoot(argv, timeoutMs);
  assert.equal(ran.exit, 0, `${argv.join(' ')} as root: ${ran.stderr}`);
  return ran;
}

/** A host command as root: no stdin, done on exit, stopped at its timeout (see `exec`). */
function hostRun(argv: string[], timeoutMs = HOST_TIMEOUT_MS): Promise<Ran> {
  return exec('root', ['sudo', '-n', '--', ...argv], { timeoutMs, host: true });
}

function tried(ran: Ran): Try {
  return {
    exit: ran.exit,
    signal: ran.signal,
    timedOut: ran.timedOut,
    held: ran.held,
    reaped: ran.reaped,
    ms: ran.ms,
  };
}

/** One step of the host's setup: argv as root, and what is true of the machine once it ran. */
interface HostStep {
  /** What it makes or changes, for the record and a failure's line. */
  step: string;
  argv: string[];
  timeoutMs?: number;
  /** Why its postcondition does not hold, or null when it does; read only after a stop. */
  check: () => Promise<string | null>;
  /** What clears a stopped try's leftovers before the second try; each run whatever it exits. */
  undo?: string[][];
}

/**
 * Runs a host setup step. Exit 0 is done. A plain non-zero exit fails at once. A try that was
 * stopped (its timeout) or killed has its postcondition read: when it holds the step is done, else
 * the leftovers are cleared and it is tried once more. A failure names itself as host setup, not
 * agentpay's; every step that did not simply run is in `record.limped`.
 */
async function onHost(step: HostStep): Promise<Ran> {
  const tries: Ran[] = [];
  const limp = (how: Limp['how'], why?: string) =>
    record.limped.push({
      step: step.step,
      argv: step.argv,
      how,
      tries: tries.map(tried),
      ...(why === undefined ? {} : { why }),
    });
  let why: string | undefined;
  for (;;) {
    why = undefined;
    const ran = await hostRun(step.argv, step.timeoutMs);
    tries.push(ran);
    if (ran.exit === 0) {
      if (tries.length > 1) limp('second try');
      else if (ran.timedOut) limp('exited 0 once stopped');
      else if (ran.held) limp('pipes held after exit');
      return ran;
    }
    if (!ran.timedOut && ran.signal === null && ran.exit !== null) break;
    why = (await step.check()) ?? undefined;
    if (why === undefined) {
      limp('postcondition held after a stop');
      return ran;
    }
    if (tries.length > 1) break;
    for (const undo of step.undo ?? []) await hostRun(undo);
  }
  limp('failed', why);
  const last = tries.at(-1);
  return assert.fail(
    `host setup, not agentpay: ${step.step} (\`${step.argv.join(' ')}\` as root) ` +
      tries
        .map(
          (t, i) =>
            `try ${i + 1}: exit ${t.exit} signal ${t.signal}${t.timedOut ? ' (timed out)' : ''}` +
            ` after ${t.ms}ms`,
        )
        .join('; ') +
      (why === undefined ? '' : `; then ${why}`) +
      (last?.stderr ? `: ${last.stderr.trim()}` : ''),
  );
}

/** Root's `stat -c <format> <path>`, or '' where there is nothing. */
async function rootStat(format: string, path: string): Promise<string> {
  const ran = await hostRun(['stat', '-c', format, path]);
  return ran.exit === 0 ? ran.stdout.trim() : '';
}

/** A postcondition: `path` is as `stat -c '%a %U %G %F'` must read it. */
async function statIs(path: string, want: string): Promise<string | null> {
  const got = await rootStat('%a %U %G %F', path);
  return got === want ? null : `${path} is ${got === '' ? 'not there' : got}, not ${want}`;
}

/** A postcondition: root's `find <argv>` prints nothing (no file is left as it was). */
async function noneFound(argv: string[], what: string): Promise<string | null> {
  const ran = await hostRun(['find', ...argv, '-print', '-quit']);
  if (ran.exit !== 0) return `find ${argv.join(' ')} exit ${ran.exit}`;
  const first = ran.stdout.trim();
  return first === '' ? null : `${first} ${what}`;
}

/** A postcondition: root's `cmp` finds `dest` byte for byte `src`. */
async function sameBytes(src: string, dest: string): Promise<string | null> {
  return (await hostRun(['cmp', '-s', src, dest])).exit === 0 ? null : `${dest} is not ${src}`;
}

/** A host step: `mkdir -m 0755 dir` as root, root's alone. */
function mkdirStep(step: string, dir: string): Promise<Ran> {
  return onHost({
    step,
    argv: ['mkdir', '-m', '0755', dir],
    check: () => statIs(dir, '755 root root directory'),
    undo: [['rm', '-rf', '--one-file-system', dir]],
  });
}

/**
 * argv as `user`, in `cwd`, with only `env` (and the system PATH and telemetry off): `sudo -u`
 * with `env -i`, the directory entered by a shell as that user.
 */
function asUser(
  user: string,
  cwd: string,
  env: Record<string, string>,
  argv: string[],
  stdin?: string,
): Promise<Ran> {
  const vars = Object.entries({
    PATH: SYSTEM_PATH,
    LANG: 'C',
    AGENTPAY_TELEMETRY: '0',
    ...env,
  }).map(([k, v]) => `${k}=${v}`);
  return exec(
    user,
    [
      'sudo',
      '-n',
      '-u',
      user,
      '--',
      '/usr/bin/env',
      '-i',
      ...vars,
      '/bin/sh',
      '-c',
      'cd "$1" && shift && exec "$@"',
      'sh',
      cwd,
      ...argv,
    ],
    stdin === undefined ? {} : { stdin },
  );
}

/** The root-owned copy's node and agentpay bin. */
function program(): { node: string; bin: string } {
  assert.ok(made.copy, 'the root-owned copy is not made');
  return {
    node: join(made.copy, 'node'),
    bin: join(made.copy, 'repo', 'packages', 'cli', 'dist', 'bin.js'),
  };
}

/** The one stdout line, parsed, with the exit it must carry (and the rule, for a refusal). */
function answered(ran: Ran, exit: number, rule?: string): Line {
  const parts = ran.stdout.split('\n');
  assert.equal(parts.length, 2, `${ran.argv.join(' ')} wrote: ${ran.stdout}${ran.stderr}`);
  const line = JSON.parse(parts[0] ?? '') as Line;
  assert.equal(ran.exit, exit, `${ran.argv.join(' ')}: ${ran.stdout}${ran.stderr}`);
  if (exit === 0) {
    assert.equal(line.ok, true);
    return line;
  }
  const failure: FailureAnswer = FailureAnswerSchema.parse(line);
  assert.equal(failure.exit, exit);
  if (rule !== undefined) assert.equal(failure.rule, rule, failure.why);
  return line;
}

/** The signer's owner: `agentpay <argv>` as the signer's user, over its home (install's as_signer). */
function asOwner(argv: string[]): Promise<Ran> {
  assert.ok(names, 'signer install named nothing yet');
  const { node, bin } = program();
  return asUser(
    names.user,
    names.home,
    {
      HOME: names.home,
      AGENTPAY_HOME: names.home,
      AGENTPAY_UNLOCK: 'file',
    },
    [node, bin, ...argv],
  );
}

/**
 * The agent: `agentpay <argv>` as the agent's user in its own home, naming the socket (or, with
 * `socket` false, naming neither a socket nor a home, so the installed socket is found).
 */
function asAgent(argv: string[], stdin?: string, socket = true): Promise<Ran> {
  assert.ok(names && made.agent && made.agentHome, 'the agent user is not made');
  const { node, bin } = program();
  return asUser(
    made.agent,
    made.agentHome,
    {
      HOME: made.agentHome,
      ...(socket ? { AGENTPAY_SIGNER_SOCKET: names.socket } : {}),
    },
    [node, bin, ...argv],
    stdin,
  );
}

/** A file this process writes, put at `dest` by root's `install` as `owner`, mode 0600 or `mode`. */
async function installFile(
  text: string,
  dest: string,
  owner: string,
  mode: '0600' | '0644' = '0600',
): Promise<void> {
  const file = join(scratch, `f-${randomBytes(6).toString('hex')}`);
  writeFileSync(file, text, { mode: 0o600 });
  try {
    await onHost({
      step: `${dest}, ${owner}'s`,
      argv: ['install', '-o', owner, '-g', owner, '-m', mode, file, dest],
      check: async () =>
        (await statIs(dest, `${mode.slice(1)} ${owner} ${owner} regular file`)) ??
        sameBytes(file, dest),
      undo: [['rm', '-f', dest]],
    });
  } finally {
    rmSync(file, { force: true });
  }
}

/** sha256 of a file only root can read. */
async function rootSha(path: string): Promise<string> {
  return (await root(['sha256sum', path])).stdout.split(' ')[0] ?? '';
}

async function exists(path: string): Promise<boolean> {
  return (await asRoot(['test', '-e', path])).exit === 0;
}

async function getent(db: 'passwd' | 'group', name: string): Promise<string | null> {
  const ran = await exec('runner', ['getent', db, name]);
  return ran.exit === 0 ? ran.stdout.trim() : null;
}

/**
 * Why `signer install` would refuse a program under `dir`, by its own rule (`unsafeProgram` in
 * packages/cli/src/commands/signer-install.ts): a directory from `dir`'s real path up to / that is
 * not root's, or that others, or a group other than root's, may write. Null when none is.
 */
function unsafeBase(dir: string): string | null {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return 'not there';
  }
  for (let path = real; ; path = dirname(path)) {
    const stat = statSync(path);
    if (!stat.isDirectory()) return `${path} is not a directory`;
    if (stat.uid !== 0) return `${path} is uid ${stat.uid}'s`;
    if ((stat.mode & 0o002) !== 0) return `${path} is writable by others`;
    if ((stat.mode & 0o020) !== 0 && stat.gid !== 0)
      return `${path} is writable by gid ${stat.gid}`;
    if (path === dirname(path)) return null;
  }
}

/** The real path of the first of `COPY_BASES` the install would accept; fails naming each one. */
function copyBase(): string {
  const tried: { base: string; refused: string | null }[] = [];
  record.bases = tried;
  for (const base of COPY_BASES) {
    const refused = unsafeBase(base);
    tried.push({ base, refused });
    if (refused === null) return realpathSync(base);
  }
  return assert.fail(
    "no directory here takes a copy signer install would run (root's alone up to /): " +
      tried.map((t) => `${t.base}: ${t.refused}`).join('; '),
  );
}

/** The unit's drop-in directory: `<unit path>.d`. */
function dropInDir(named: Names): string {
  return `${named.unitPath}.d`;
}

/** `HOME` and `AGENTPAY_HOME` of root's `signer install`: in the copy, so it goes with it. */
function installHome(): string {
  assert.ok(made.copy, 'the root-owned copy is not made');
  return join(made.copy, 'home');
}

/** Where a wallet home's telemetry would be: its spool's folder and its install id. */
function telemetryPaths(agentpayHome: string): string[] {
  return TELEMETRY_FILES.map((name) => join(agentpayHome, name));
}

/**
 * The runner's and root's own `~/.agentpay`: where an `agentpay` run as either one, named no
 * home of its own, would keep its telemetry. The runner's home both as `HOME` and as its passwd
 * entry has it (a child with no `HOME` reads the latter); sudo may hand root either one's.
 */
async function ownAgentpayHomes(): Promise<string[]> {
  const rootHome = (await getent('passwd', 'root'))?.split(':')[5];
  const homes = new Set([homedir(), userInfo().homedir, ...(rootHome ? [rootHome] : [])]);
  return [...homes].map((home) => join(home, '.agentpay'));
}

/**
 * Removes what this surface made, each step whatever the last one did: the unit, the signer's
 * user and its group, the clients group, the signer's home, the agent's user and home, the copy.
 */
async function cleanup(): Promise<void> {
  if (made.cleaned) return;
  made.cleaned = true;
  // Host commands: done on exit, stopped at their timeout; the last row reads what is left.
  const step = async (label: string, argv: string[], expected: readonly number[] = [0]) => {
    const ran = await hostRun(argv);
    if (ran.timedOut || ran.held) {
      record.limped.push({
        step: label,
        argv,
        how: !ran.timedOut
          ? 'pipes held after exit'
          : ran.exit === 0
            ? 'exited 0 once stopped'
            : 'failed',
        tries: [tried(ran)],
      });
    }
    record.cleanup.push({
      step: label,
      exit: ran.exit,
      ok: ran.exit !== null && expected.includes(ran.exit),
    });
  };
  if (made.installed && names) {
    await step('stop and disable the unit', ['systemctl', 'disable', '--now', names.unit]);
    await step('remove the unit file', ['rm', '-f', names.unitPath]);
  }
  if (made.dropIn) {
    await step("remove the unit's drop-in", ['rm', '-rf', '--one-file-system', made.dropIn]);
  }
  if ((made.installed && names) || made.dropIn) {
    await step('reload units', ['systemctl', 'daemon-reload']);
  }
  if (made.installed && names) {
    // Exit 1 when the unit is not in the failed state, which is the usual case: nothing to forget.
    await step('forget the unit', ['systemctl', 'reset-failed', names.unit], [0, 1]);
    await step('remove the signer user', ['userdel', names.user]);
    if ((await getent('group', names.user)) !== null) {
      await step("remove the signer user's group", ['groupdel', names.user]);
    }
    if ((await getent('group', names.group)) !== null) {
      await step('remove the clients group', ['groupdel', names.group]);
    }
    await step("remove the signer's home", ['rm', '-rf', '--one-file-system', names.home]);
    await step('remove the socket directory', ['rm', '-rf', dirname(names.socket)]);
  }
  if (made.agent) {
    await step('remove the agent user', ['userdel', '--remove', made.agent]);
    if (made.agentHome) {
      await step("remove the agent's home", ['rm', '-rf', '--one-file-system', made.agentHome]);
    }
    if ((await getent('group', made.agent)) !== null) {
      await step("remove the agent user's group", ['groupdel', made.agent]);
    }
  }
  if (made.copy) {
    await step('remove the root-owned copy', ['rm', '-rf', '--one-file-system', made.copy]);
  }
}

after(async () => {
  if (!skip) await cleanup().catch(() => {});
  await stub?.close();
  if (site) {
    const server = site.server;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  rmSync(scratch, { recursive: true, force: true });
  writeFileSync(join(run, `${SURFACE}.json`), json(record));
});

test('nothing this surface makes is here yet; node and the built repo are copied root-owned; signer install refuses the checkout itself', {
  skip,
}, async () => {
  assert.ok(existsSync(CHECKOUT_BIN), `${CHECKOUT_BIN} is not built: drop --no-build`);
  // Before anything runs: which telemetry paths the runner's and root's own homes already hold.
  for (const home of await ownAgentpayHomes()) {
    for (const path of telemetryPaths(home)) {
      record.realHomes.push({ path, before: await exists(path) });
    }
  }
  // A dry run names what an install makes (and needs no root); from the checkout, which the
  // runner owns, it says it would refuse.
  const fromCheckout = answered(
    await exec(
      'runner',
      [process.execPath, CHECKOUT_BIN, 'signer', 'install', '--client-user', 'nobody', '--dry-run'],
      { env: { HOME: runnerHome, AGENTPAY_HOME: runnerHome } },
    ),
    0,
  );
  assert.equal(fromCheckout.signer_install, 'planned');
  if (statSync(CHECKOUT_BIN).uid !== 0) {
    assert.ok(
      (fromCheckout.would_refuse as string[]).some((p) => /not root's alone/.test(p)),
      `the checkout's program is not refused: ${json(fromCheckout.would_refuse)}`,
    );
  }
  names = {
    user: fromCheckout.user,
    group: fromCheckout.group,
    home: fromCheckout.home,
    socket: fromCheckout.socket,
    unitPath: fromCheckout.unit_path,
    unit: basename(fromCheckout.unit_path),
  };
  record.names = names;
  const there: string[] = [];
  if ((await getent('passwd', names.user)) !== null) there.push(`the user ${names.user}`);
  if ((await getent('group', names.group)) !== null) there.push(`the group ${names.group}`);
  for (const path of [names.home, names.unitPath, dropInDir(names), dirname(names.socket)]) {
    if (await exists(path)) there.push(path);
  }
  assert.deepEqual(
    there,
    [],
    'already on this machine: this surface makes and removes them, and touches none it did not make',
  );

  // The agent's user: a fresh one, with a home of its own and no sudo. Its home starts empty
  // (`--skel` an empty directory): GitHub's Ubuntu image keeps whole toolchains in /etc/skel
  // (.rustup, .cargo, .nvm, dotnet tools), and copying them took useradd 41 s on one run and past
  // its timeout on the next.
  const agent = `ape2e${randomBytes(4).toString('hex')}`;
  assert.equal(await getent('passwd', agent), null);
  made.agent = agent;
  const skel = mkdtempSync(join(scratch, 'skel-'));
  await onHost({
    step: "the agent's user",
    argv: ['useradd', '--create-home', '--skel', skel, '--shell', '/bin/sh', agent],
    check: async () => {
      const line = await getent('passwd', agent);
      if (line === null) return `no passwd entry for ${agent}`;
      const home = line.split(':')[5] ?? '';
      const kind = home === '' ? '' : await rootStat('%U %F', home);
      return kind === `${agent} directory`
        ? null
        : `${agent}'s home ${home} is ${kind || 'not there'}`;
    },
    undo: [
      ['userdel', '--remove', agent],
      ['groupdel', agent],
    ],
  });
  const entry = await getent('passwd', agent);
  assert.ok(entry, `useradd made no ${agent}`);
  made.agentHome = entry.split(':')[5] ?? null;
  assert.ok(made.agentHome, `${agent} has no home`);
  record.agent = agent;

  // node and the built repo, in a directory only root can write, as is every one above it.
  const copy = join(copyBase(), `agentpay-e2e-${randomBytes(4).toString('hex')}`);
  assert.equal(await exists(copy), false);
  made.copy = copy;
  record.copy = copy;
  await mkdirStep('the root-owned copy', copy);
  const ownNode = realpathSync(process.execPath);
  const copiedNode = join(copy, 'node');
  await onHost({
    step: 'node in the copy',
    argv: ['install', '-o', 'root', '-g', 'root', '-m', '0755', ownNode, copiedNode],
    check: async () =>
      (await statIs(copiedNode, '755 root root regular file')) ?? sameBytes(ownNode, copiedNode),
    undo: [['rm', '-f', copiedNode]],
  });
  const repo = join(copy, 'repo');
  await mkdirStep('the repo in the copy', repo);
  await onHost({
    step: 'the built repo copied',
    argv: [
      '/bin/sh',
      '-c',
      'tar -C "$1" --exclude=./.git --exclude=./.tmp -cf - . | tar -C "$2" --no-same-owner -xf -',
      'sh',
      REPO_ROOT,
      repo,
    ],
    timeoutMs: COPY_TIMEOUT_MS,
    // A copy cut short is not read for what it missed: it is cleared and made again.
    check: () => Promise.resolve('the copy was stopped before it finished'),
    undo: [
      ['rm', '-rf', '--one-file-system', repo],
      ['mkdir', '-m', '0755', repo],
    ],
  });
  await onHost({
    step: "the copy, root's",
    argv: ['chown', '-R', 'root:root', copy],
    timeoutMs: COPY_TIMEOUT_MS,
    check: () =>
      noneFound(
        [copy, '(', '!', '-user', 'root', '-o', '!', '-group', 'root', ')'],
        "is not root's",
      ),
  });
  await onHost({
    step: 'the copy, written by root alone',
    argv: ['chmod', '-R', 'go-w', copy],
    timeoutMs: COPY_TIMEOUT_MS,
    check: () =>
      noneFound([copy, '!', '-type', 'l', '-perm', '/022'], 'is writable by group or others'),
  });

  const { node, bin } = program();
  const fromCopy = answered(
    await exec('runner', [node, bin, 'signer', 'install', '--client-user', agent, '--dry-run'], {
      env: { HOME: runnerHome, AGENTPAY_HOME: runnerHome },
    }),
    0,
  );
  assert.deepEqual(fromCopy.would_refuse, [], json(fromCopy.would_refuse));
  record.rows.dryRuns = { fromCheckout: fromCheckout.would_refuse, fromCopy: fromCopy.plan };
});

test('signer install for the agent user: the signer user, the clients group with the agent in it, the unit active, its socket up', {
  skip,
}, async () => {
  assert.ok(names && made.agent, 'the first row failed');
  const { node, bin } = program();
  // The daemon's telemetry off from its first start: the drop-in is in place before the install,
  // whose own daemon-reload reads it before it starts the unit.
  const dropIn = dropInDir(names);
  made.dropIn = dropIn;
  await mkdirStep("the unit's drop-in directory", dropIn);
  await installFile(DROP_IN_TEXT, join(dropIn, DROP_IN), 'root', '0644');
  const home = installHome();
  await mkdirStep("the install's own home", home);
  made.installed = true;
  const installed = answered(
    await asRoot([
      '/usr/bin/env',
      TELEMETRY_OFF,
      `HOME=${home}`,
      `AGENTPAY_HOME=${home}`,
      node,
      bin,
      'signer',
      'install',
      '--client-user',
      made.agent,
    ]),
    0,
  );
  assert.equal(installed.signer_install, 'installed');
  assert.equal(installed.client_user, made.agent);
  assert.equal(installed.user, names.user);
  assert.ok(
    !(installed.warnings as string[]).some((w) => /passwordless sudo/.test(w)),
    `the agent user is said to have passwordless sudo: ${json(installed.warnings)}`,
  );
  assert.ok(await getent('passwd', names.user), `no ${names.user}`);
  const groups = (await exec('runner', ['id', '-nG', made.agent])).stdout.trim().split(/\s+/);
  assert.ok(groups.includes(names.group), `${made.agent} is not in ${names.group}`);
  const active = await asRoot(['systemctl', 'is-active', names.unit]);
  assert.equal(active.stdout.trim(), 'active', `${names.unit}: ${active.stdout}${active.stderr}`);
  const socket = names.socket;
  const deadline = Date.now() + WAIT_MS;
  while ((await asRoot(['test', '-S', socket])).exit !== 0) {
    assert.ok(Date.now() < deadline, `no socket at ${socket} after ${WAIT_MS}ms`);
    await sleep(250);
  }
  const mode = (await root(['stat', '-c', '%a %U %G', socket])).stdout.trim();
  assert.equal(mode, `660 ${names.user} ${names.group}`);
  // The drop-in is in the unit, and the daemon's process runs with it.
  const unit = names.unit;
  const show = async (property: string) =>
    (await root(['systemctl', 'show', `--property=${property}`, '--value', unit])).stdout.trim();
  const environment = await show('Environment');
  assert.ok(environment.split(/\s+/).includes(TELEMETRY_OFF), `${unit}: ${environment}`);
  const pid = await show('MainPID');
  assert.match(pid, /^[1-9][0-9]*$/, `${unit} has no main process`);
  const inProcess = await asRoot(['grep', '-qzx', TELEMETRY_OFF, `/proc/${pid}/environ`]);
  assert.equal(inProcess.exit, 0, `the daemon (pid ${pid}) runs without ${TELEMETRY_OFF}`);
  record.rows.install = {
    plan: installed.plan,
    warnings: installed.warnings,
    socket: mode,
    environment,
  };
});

test("the signer's owner, in its own process as the signer's user: a fresh key sealed and its source retired, the policy written, the stand-in's rails pinned", {
  skip,
}, async () => {
  assert.ok(names && made.installed, 'signer install failed');
  stub = await startRpcStub();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === RAILS_WELL_KNOWN_PATH && site?.rails) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(site.rails);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  site = { origin, rails: null, server };

  // A fresh key, handed to the signer's user as a file only it reads, sealed, its source retired.
  const seed = new Uint8Array(randomBytes(32));
  const parsed = await parseSolanaKey(Buffer.from(seed).toString('hex'));
  signerEncodings = encodingsOf(seed, parsed.publicKey);
  const keypair = signerEncodings.find((e) => e.name === 'json-keypair')?.text;
  assert.ok(keypair, 'no json-keypair encoding');
  await installFile(keypair, join(names.home, 'import.json'), names.user);
  const imported = answered(
    await asOwner([
      'wallet',
      'import',
      '--file',
      'import.json',
      '--name',
      'signer',
      '--retire-source',
    ]),
    0,
  );
  assert.equal(imported.address, parsed.address);
  assert.equal(imported.source, 'retired');
  signerWallet = parsed.address;

  await installFile(
    JSON.stringify({
      v: 1,
      caps: { per_tx_usdc: '25', per_day_usdc: '100' },
      rails: { publishers: [{ id: LOOPBACK_ID, origin, stands_in_for: 'make.fun' }] },
      solana: { rpc: { [SOLANA_MAINNET]: stub.url, [SOLANA_DEVNET]: stub.url } },
    }),
    join(names.home, 'policy.json'),
    names.user,
  );
  const base = await makefunKeys();
  mkeys = { ...base, wallet: { address: signerWallet } as KeyPairSigner };
  site.rails = (await testRails(mkeys, (p) => ({ ...p, id: LOOPBACK_ID, origins: [origin] }))).file;
  try {
    const pinned = answered(await asOwner(['rails', 'add', origin]), 0);
    assert.equal(pinned.applied, 'pinned');
    assert.equal(pinned.stands_in_for, 'make.fun');
  } finally {
    site.rails = null;
  }
  record.rows.owner = { wallet: signerWallet, imported: imported.tier };
});

test("as the agent's user, through the socket: address and a sign inside policy succeed as tier separate-principal", {
  skip,
}, async () => {
  assert.ok(names && stub && site && mkeys && signerWallet, "the signer's owner failed");
  // Naming no AGENTPAY_HOME and no socket: the installed socket, another user's, is found.
  const ranAddress = await asAgent(['address'], undefined, false);
  const address = answered(ranAddress, 0);
  // The contract's strict address line: `tier` alone, no `hijack_bound`.
  parseLine('address', ranAddress.stdout);
  assert.equal(address.address, signerWallet);
  assert.equal(address.tier, TIER.tier);
  assert.equal('hijack_bound' in address, false);

  const fee = entryFeeHousePaid(await makefunWorld(mkeys));
  stub.serve(makefunReader(fee));
  try {
    const ran = await asAgent(
      ['sign-transaction', '--chain', MAKEFUN_CHAIN, '--origin', site.origin],
      `${fee.wire}\n`,
    );
    const signed = answered(ran, 0);
    parseLine('sign-transaction', ran.stdout);
    assert.equal(signed.signer, signerWallet);
    assert.equal(signed.tier, TIER.tier);
    assert.equal(signed.hijack_bound, TIER.hijack_bound);
    const decoder = getTransactionDecoder();
    const before = decoder.decode(getBase64Encoder().encode(fee.wire));
    const now = decoder.decode(getBase64Encoder().encode(signed.wire));
    assert.deepEqual(new Uint8Array(now.messageBytes), new Uint8Array(before.messageBytes));
    const signature = now.signatures[signerWallet as Address];
    assert.ok(signature, "the wallet's slot is empty");
    assert.ok(
      await verifySignature(
        await getPublicKeyFromAddress(signerWallet as Address),
        signature,
        new Uint8Array(now.messageBytes),
      ),
      "kit does not verify the wallet's signature",
    );
    record.rows.sign = { address, rail: signed.rail, tier: signed.tier };
  } finally {
    stub.serve(null);
  }
});

test("as the agent's user: the vault, the unlock secret and the ledger cannot be read, and policy.json cannot be changed", {
  skip,
}, async () => {
  assert.ok(names && made.agent && made.agentHome, 'the sign row failed');
  const files = {
    vault: join(names.home, 'wallets', 'signer.vault.json'),
    unlock: join(names.home, 'unlock'),
    ledger: join(names.home, 'wallets', 'mcp-spend.json'),
    policy: join(names.home, 'policy.json'),
  };
  for (const [what, path] of Object.entries(files)) {
    assert.ok(await exists(path), `the ${what} is not at ${path}: nothing to keep from the agent`);
  }
  const policyBefore = await rootSha(files.policy);
  const reads: Record<string, string> = {};
  for (const [what, path] of Object.entries(files)) {
    const ran = await asUser(made.agent, made.agentHome, { HOME: made.agentHome }, ['cat', path]);
    assert.notEqual(ran.exit, 0, `the agent read the ${what}`);
    assert.equal(ran.stdout, '', `the agent read the ${what}`);
    assert.match(ran.stderr, /Permission denied/, `the ${what}: ${ran.stderr}`);
    reads[what] = ran.stderr.trim();
  }
  const listing = await asUser(made.agent, made.agentHome, { HOME: made.agentHome }, [
    'ls',
    names.home,
  ]);
  assert.notEqual(listing.exit, 0, "the agent listed the signer's home");
  const widened = JSON.stringify({ v: 1, caps: { per_tx_usdc: '100000', per_day_usdc: '100000' } });
  const write = await asUser(made.agent, made.agentHome, { HOME: made.agentHome }, [
    '/bin/sh',
    '-c',
    'printf "%s" "$1" > "$2"',
    'sh',
    widened,
    files.policy,
  ]);
  assert.notEqual(write.exit, 0, 'the agent wrote policy.json');
  assert.match(write.stderr, /Permission denied/);
  assert.equal(await rootSha(files.policy), policyBefore, 'policy.json changed');
  record.rows.unreadable = { reads, listing: listing.stderr.trim(), write: write.stderr.trim() };
});

/** What the agent's user gets back from the socket for raw request lines, one answer each. */
const RAW_CLIENT = `
const net = require('node:net');
const [socket, ...lines] = process.argv.slice(1);
const answers = [];
const ask = (line) => new Promise((done, fail) => {
  const conn = net.connect(socket);
  let text = '';
  conn.on('connect', () => conn.write(line + '\\n'));
  conn.on('data', (chunk) => {
    text += chunk.toString('utf8');
    const end = text.indexOf('\\n');
    if (end >= 0) { conn.destroy(); done(JSON.parse(text.slice(0, end))); }
  });
  conn.on('error', fail);
});
(async () => {
  for (const line of lines) answers.push(await ask(line));
  process.stdout.write(JSON.stringify({ ok: true, answers }) + '\\n');
})().catch((error) => { process.stderr.write(String(error) + '\\n'); process.exit(1); });
`;

test("as the agent's user: policy set and approve are refused by the client and by the daemon; a held text stays held; a key planted in the agent's home is found by scan", {
  skip,
}, async () => {
  assert.ok(names && made.agent && made.agentHome && mkeys && site, 'the sign row failed');
  const policy = join(names.home, 'policy.json');
  const policyBefore = await rootSha(policy);
  const setPolicy = answered(
    await asAgent(['policy', 'set', 'caps.per_tx_usdc', '100000']),
    2,
    'usage',
  );
  assert.match(String(setPolicy.why), /is not served on the signer's socket/);

  const origin = site.origin;
  const host = new URL(origin).host;
  const merge = makefunTexts({
    wallet: signerWallet,
    other: mkeys.other.address,
    payout: mkeys.payout.address,
    issuedAt: new Date().toISOString(),
    domain: host,
  }).merge.replaceAll(`https://${host}`, origin);
  const signText = ['sign-message', '--chain', 'solana', '--origin', origin];
  const held = answered(await asAgent(signText, merge), 5, 'control_text');
  const id = String(held.approval_id ?? '');
  assert.match(id, /^ap_[0-9a-f]{16}$/);
  const approve = answered(await asAgent(['approvals', 'approve', id]), 2, 'usage');
  assert.match(String(approve.why), /is not served on the signer's socket/);

  // The same acts sent to the daemon as raw lines, past any client.
  const { node } = program();
  const raw = answered(
    await asUser(made.agent, made.agentHome, { HOME: made.agentHome }, [
      node,
      '-e',
      RAW_CLIENT,
      names.socket,
      JSON.stringify({
        method: 'policySet',
        params: { field: 'caps.per_tx_usdc', value: '100000' },
      }),
      JSON.stringify({ method: 'approvalsApprove', params: { id } }),
      JSON.stringify({ method: 'railsAdd', params: { source: origin } }),
    ]),
    0,
  );
  for (const answer of raw.answers as unknown[]) {
    const refused = FailureAnswerSchema.parse(answer);
    assert.equal(refused.exit, 2, refused.why);
    assert.equal(refused.rule, 'usage');
  }
  const listed = answered(await asAgent(['approvals', 'list']), 0);
  assert.deepEqual(
    (listed.approvals as Line[]).filter((a) => a.id === id).map((a) => a.state),
    ['held'],
  );
  assert.equal(await rootSha(policy), policyBefore, 'policy.json changed');

  // A key in the agent's own home (0700 to the signer's user): the client reads it and sends its
  // bytes; the daemon matches them against the vault.
  const planted = join(made.agentHome, 'notes.txt');
  const text = signerEncodings.find((e) => e.name === 'base58-keypair')?.text;
  assert.ok(text, 'no base58-keypair encoding');
  await installFile(`notes\n${text}\n`, planted, made.agent);
  try {
    const agentHome = made.agentHome;
    await onHost({
      step: "the agent's home, 0700",
      argv: ['chmod', '0700', agentHome],
      check: async () => {
        const mode = await rootStat('%a', agentHome);
        return mode === '700' ? null : `${agentHome} is mode ${mode || 'unread'}`;
      },
    });
    const hidden = await asUser(names.user, '/', { HOME: names.home }, ['cat', planted]);
    assert.notEqual(hidden.exit, 0, "the signer's user read the agent's file");
    const hit = answered(await asAgent(['scan', 'notes.txt']), 0);
    assert.equal(hit.clean, false);
    assert.deepEqual(
      [...new Set((hit.hits as Line[]).map((h) => `${h.file} ${h.wallet}`))],
      [`${planted} ${signerWallet}`],
    );
    record.rows.refused = {
      policySet: setPolicy.why,
      approve: approve.why,
      raw: raw.answers,
      scan: hit,
    };
  } finally {
    await hostRun(['rm', '-f', planted]);
  }
});

test('no telemetry: no spool or install id where its runs could have kept one, and no flusher of its programs runs', {
  skip,
}, async () => {
  assert.ok(names && made.copy, 'the first row failed');
  // The homes this surface's runs used: the signer's (the owner's and the daemon's), the agent's
  // default one, the runner's and the root install's temp ones. Nothing may be in any of them.
  const used = [names.home, runnerHome, installHome()];
  if (made.agentHome) used.push(join(made.agentHome, '.agentpay'));
  const left: string[] = [];
  for (const home of used) {
    for (const path of telemetryPaths(home)) if (await exists(path)) left.push(path);
  }
  // The runner's and root's own homes: a path there now must have been there before it ran.
  for (const { path, before } of record.realHomes) {
    if (!before && (await exists(path))) left.push(path);
  }
  // A detached flusher started by either program it ran: the checkout's, or the copy's.
  const bins = [CHECKOUT_BIN, program().bin];
  const listed = await exec('runner', ['pgrep', '-a', '-f', 'telemetry flush']);
  assert.ok(listed.exit === 0 || listed.exit === 1, `pgrep: exit ${listed.exit} ${listed.stderr}`);
  const flushers = listed.stdout
    .split('\n')
    .filter((line) => bins.some((bin) => line.includes(`${bin} telemetry flush`)));
  record.rows.telemetry = { homes: used, realHomes: record.realHomes, left, flushers };
  assert.deepEqual(left, [], 'telemetry was kept by a run that had it off');
  assert.deepEqual(flushers, [], 'a detached telemetry flusher of this surface is running');
});

test('removes the unit, the users, the groups and the directories it made', { skip }, async () => {
  assert.ok(names, 'nothing was named');
  const agent = made.agent;
  const agentHome = made.agentHome;
  const copy = made.copy;
  await cleanup();
  const left: string[] = [];
  if ((await getent('passwd', names.user)) !== null) left.push(`the user ${names.user}`);
  if ((await getent('group', names.group)) !== null) left.push(`the group ${names.group}`);
  if (agent && (await getent('passwd', agent)) !== null) left.push(`the user ${agent}`);
  const paths = [
    names.home,
    names.unitPath,
    dropInDir(names),
    dirname(names.socket),
    agentHome,
    copy,
  ];
  for (const path of paths) {
    if (path && (await exists(path))) left.push(path);
  }
  const unit = await asRoot(['systemctl', 'is-active', names.unit]);
  if (unit.stdout.trim() === 'active') left.push(`${names.unit} still runs`);
  assert.deepEqual(left, [], `left behind: ${json(record.cleanup)}`);
});
