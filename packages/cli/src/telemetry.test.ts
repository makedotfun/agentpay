import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58Encode } from '@agentpay/solana/keys';
import type { OpTrace, Recorder } from '@agentpay/telemetry/api';
import { LOG_PREFIX, LOG_SCREEN_FAILED } from '@agentpay/telemetry/recorder';
import type { WalletService } from '@agentpay/wallet/api';
import { openWalletService, type WalletServiceOptions } from '@agentpay/wallet/service';
import { traceService } from '@agentpay/wallet/telemetry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run, VERSION } from './cli.ts';
import type { CliSettled, CliStdin, CliTelemetry } from './frame.ts';
import { cliTelemetry, endOnSignal, QUIET_VERBS, type SignalledProcess } from './telemetry.ts';

// Pass-through spies: the disk a run's telemetry touches is counted.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const names = [
    'readFileSync',
    'writeFileSync',
    'renameSync',
    'readdirSync',
    'statSync',
    'lstatSync',
    'fstatSync',
    'existsSync',
    'accessSync',
    'mkdirSync',
    'openSync',
    'writeSync',
    'unlinkSync',
    'rmSync',
    'appendFileSync',
    'opendirSync',
  ] as const;
  const spied: Record<string, unknown> = { ...actual };
  for (const name of names) spied[name] = vi.fn(actual[name] as (...args: never[]) => unknown);
  return { ...spied, default: spied };
});

const fs = await import('node:fs');

// A pass-through spy: when the run's recorder is made is counted.
vi.mock('@agentpay/telemetry/recorder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agentpay/telemetry/recorder')>();
  return { ...actual, createRecorder: vi.fn(actual.createRecorder) };
});

const { createRecorder } = await import('@agentpay/telemetry/recorder');

/** The `node:fs` calls a budget counts, by name, as the spies saw them since `clearDisk`. */
const DISK = [
  'readFileSync',
  'writeFileSync',
  'renameSync',
  'readdirSync',
  'statSync',
  'lstatSync',
  'fstatSync',
  'existsSync',
  'accessSync',
  'mkdirSync',
  'openSync',
  'writeSync',
  'unlinkSync',
  'rmSync',
  'appendFileSync',
  'opendirSync',
] as const;

function clearDisk(): void {
  for (const name of DISK) vi.mocked(fs[name]).mockClear();
}

function diskCalls(): Record<string, string[]> {
  const calls: Record<string, string[]> = {};
  for (const name of DISK) {
    const seen = vi.mocked(fs[name]).mock.calls.map(([path]) => String(path));
    if (seen.length > 0) calls[name] = seen;
  }
  return calls;
}

/**
 * The CLI's telemetry through `run()`, with a real `cliTelemetry` over a temp `AGENTPAY_HOME` and a
 * fake wallet service: the line and the exit never change with telemetry on, off, logged or
 * broken; one run spools one raw capture holding its `cli.verb` (and the `wallet.op` its service
 * recorded), with no install id, no id and no invocation (the flusher stamps them); nothing of
 * argv is spooled; `off` makes no install id and removes a spool; `log` prints after the line and
 * spools nothing; an unwritable home changes nothing. Spool files are read as lines of JSON and
 * compared field by field.
 */

const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
/** A well-formed Solana address for the fake service to answer (no key behind it). */
const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

let root: string;
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-telemetry-'));
  home = join(root, 'agentpay');
  mkdirSync(join(root, 'user'));
  env = { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh key-shaped word (base58 of 64 random bytes), made for this run and never a key. */
function keyShaped(): string {
  return base58Encode(new Uint8Array(randomBytes(64)));
}

const emptyStdin: CliStdin = {
  isTTY: false,
  async *[Symbol.asyncIterator]() {},
};

/** The fake service's one method; every other is absent (no test calls one). */
function fakeService(): WalletService {
  return {
    address: async () => ({
      ok: true,
      address: ADDRESS,
      wallet: 'main',
      chain: MAINNET,
      tier: 'encrypted-file',
    }),
  } as unknown as WalletService;
}

/** What the run opened its service with, and an opener that traces it as the real one does. */
function opener(traced: boolean) {
  const opened: WalletServiceOptions[] = [];
  const open = (options: WalletServiceOptions): WalletService => {
    opened.push(options);
    const service = fakeService();
    return traced && options.telemetry !== undefined
      ? traceService(service, options.telemetry)
      : service;
  };
  return { opened, open };
}

interface Ran {
  exit: number;
  stdout: string[];
  stderr: string;
  /** stdout and stderr writes in the order they came. */
  order: { to: 'stdout' | 'stderr'; text: string }[];
}

async function cli(
  argv: readonly string[],
  telemetry: CliTelemetry | undefined,
  open = opener(true).open,
): Promise<Ran> {
  const ran: Ran = { exit: -1, stdout: [], stderr: '', order: [] };
  ran.exit = await run(
    argv,
    {
      stdin: emptyStdin,
      stdout: (text) => {
        ran.stdout.push(text);
        ran.order.push({ to: 'stdout', text });
      },
      stderr: (text) => {
        ran.stderr += text;
        ran.order.push({ to: 'stderr', text });
      },
      env,
      cwd: root,
      ...(telemetry === undefined ? {} : { telemetry }),
    },
    open,
  );
  return ran;
}

/** A real `cliTelemetry` over this test's env, its `log` lines going to `logged`. */
function real(extra: Record<string, string> = {}, logged?: (text: string) => void): CliTelemetry {
  return cliTelemetry({
    env: { ...env, ...extra },
    version: VERSION,
    ...(logged === undefined ? {} : { stderr: logged }),
  });
}

type Json = Record<string, unknown>;

/** A captured event as a raw capture holds it. */
interface Captured {
  type: string;
  at: number;
  fields: Json;
}

interface Spooled {
  name: string;
  /** The raw capture's header: what only the run knew. */
  header: Json;
  events: Captured[];
  text: string;
}

/** Spool files under the home, by name, each as its header and events (each line parsed). */
function spooled(): Spooled[] {
  const dir = join(home, 'telemetry', 'spool');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson'))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), 'utf8');
      const [header = {}, ...events] = text
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Json);
      return { name, header, events: events as unknown as Captured[], text };
    });
}

/** A recorder whose every method throws. */
function throwingRecorder(): Recorder {
  const fail = (): never => {
    throw new Error('recorder failure');
  };
  const trace: OpTrace = { set: fail, phase: fail, rpc: fail, end: fail };
  return {
    mode: 'on',
    invocation: 'x',
    op: () => trace,
    verb: fail,
    message: fail,
    tier: fail,
    closeSync: fail,
    close: fail,
  };
}

/** A `CliTelemetry` whose every touch throws, its recorder included. */
function throwingTelemetry(): CliTelemetry {
  return {
    recorder: throwingRecorder(),
    verb: () => {
      throw new Error('verb failure');
    },
    settled: () => {
      throw new Error('settled failure');
    },
  };
}

const ARGVS: readonly (readonly string[])[] = [
  ['address'],
  ['address', '--chain', 'solana'],
  ['--version'],
  ['--help'],
  [],
  ['frobnicate'],
  ['address', '--nope'],
];

describe('the line and the exit', () => {
  it('are the same with telemetry absent, on, off, logged and throwing', async () => {
    for (const argv of ARGVS) {
      const plain = await cli(argv, undefined);
      expect(plain.stdout, argv.join(' ')).toHaveLength(1);
      const variants: [string, CliTelemetry][] = [
        ['on', real()],
        ['off', real({ AGENTPAY_TELEMETRY: 'off' })],
        ['log', real({ AGENTPAY_TELEMETRY: 'log' }, () => {})],
        ['throwing', throwingTelemetry()],
      ];
      for (const [label, telemetry] of variants) {
        const ran = await cli(argv, telemetry);
        expect(ran.stdout, `${label}: ${argv.join(' ')}`).toEqual(plain.stdout);
        expect(ran.exit, `${label}: ${argv.join(' ')}`).toBe(plain.exit);
        expect(ran.stderr, `${label}: ${argv.join(' ')}`).toBe(plain.stderr);
      }
    }
  });

  it('are the same when the home cannot be written, and nothing is spooled', async () => {
    const blocker = join(root, 'a-file');
    writeFileSync(blocker, 'not a directory');
    env.AGENTPAY_HOME = join(blocker, 'home');
    const plain = await cli(['address'], undefined);
    const ran = await cli(['address'], real());
    expect(ran.stdout).toEqual(plain.stdout);
    expect(ran.exit).toBe(plain.exit);
    expect(existsSync(join(blocker, 'home'))).toBe(false);
  });

  it('are written before telemetry is told how the run settled', async () => {
    const seen: string[] = [];
    let result: CliSettled | undefined;
    const telemetry: CliTelemetry = {
      verb: (name) => seen.push(`verb ${name}`),
      started: () => seen.push('started'),
      answering: () => seen.push('answering'),
      settled: (settled) => {
        seen.push('settled');
        result = settled;
      },
    };
    const exit = await run(
      ['frobnicate'],
      {
        stdin: emptyStdin,
        stdout: () => {
          seen.push('stdout');
        },
        stderr: () => {},
        env,
        cwd: root,
        telemetry,
      },
      opener(false).open,
    );
    expect(exit).toBe(2);
    // Before the line it is only told where the frame is: its start, and the line being fixed.
    expect(seen).toEqual(['started', 'verb unknown', 'answering', 'stdout', 'settled']);
    expect(result).toMatchObject({ exit: 2, code: 'usage', rule: 'unknown_verb' });
    expect(typeof result?.ms).toBe('number');
  });
});

describe('on', () => {
  it('spools one raw capture with one cli.verb named for the command, no id and no install id', async () => {
    const ran = await cli(['address'], real(), opener(false).open);
    expect(ran.exit).toBe(0);
    const files = spooled();
    expect(files).toHaveLength(1);
    const { header, events }: Pick<Spooled, 'header' | 'events'> = files[0] ?? {
      header: {},
      events: [],
    };
    expect(events).toHaveLength(1);
    const event = events[0] ?? { type: '', at: 0, fields: {} };
    expect(Object.keys(event).sort()).toEqual(['at', 'fields', 'type']);
    expect(event.type).toBe('cli.verb');
    expect(typeof event.at).toBe('number');
    expect(event.fields.verb).toBe('address');
    expect(event.fields.exit).toBe(0);
    expect(event.fields.code).toBe('signed');
    expect('rule' in event.fields).toBe(false);
    expect(typeof event.fields.ms).toBe('number');
    expect(event.fields.ms).toBeGreaterThanOrEqual(0);
    expect(header).toEqual({
      capture: 1,
      surface: 'cli',
      app: { version: VERSION },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
    });
    // The install id is the flusher's to make: no signing run reads or makes it.
    expect(existsSync(join(home, 'install-id'))).toBe(false);
  });

  it('names a refusal by its exit, code and rule', async () => {
    await cli(['address', '--nope'], real());
    const [event] = spooled()[0]?.events ?? [];
    expect(event?.type).toBe('cli.verb');
    expect(event?.fields).toMatchObject({
      verb: 'address',
      exit: 2,
      code: 'usage',
      rule: 'unknown_flag',
    });
  });

  it('spools help and version by those names', async () => {
    await cli(['--help'], real());
    await cli(['--version'], real());
    const verbs = spooled().flatMap((file) => file.events.map((event) => event.fields.verb));
    expect(verbs.sort()).toEqual(['help', 'version']);
  });

  it('spools an unknown verb as unknown, and nothing of argv', async () => {
    const word = keyShaped();
    const flag = `secret${randomBytes(6).toString('hex')}`;
    await cli([word, `--${flag}`, 'valueword'], real());
    await cli(['frobnicate'], real());
    await cli([], real());
    const files = spooled();
    expect(files).toHaveLength(3);
    for (const file of files) {
      expect(file.events).toHaveLength(1);
      expect(file.events[0]?.fields).toMatchObject({
        verb: 'unknown',
        exit: 2,
        rule: 'unknown_verb',
      });
      for (const typed of [word, flag, 'valueword', 'frobnicate']) {
        expect(file.text).not.toContain(typed);
      }
    }
  });

  it("holds the run's wallet.op and cli.verb in one file: one invocation, the flusher's to give", async () => {
    const { opened, open } = opener(true);
    const telemetry = real();
    await cli(['address'], telemetry, open);
    expect(opened[0]?.telemetry).toBe(telemetry.recorder);
    const files = spooled();
    expect(files).toHaveLength(1);
    const events = files[0]?.events ?? [];
    expect(events.map((event) => event.type)).toEqual(['wallet.op', 'cli.verb']);
    expect(events[0]?.fields).toMatchObject({ op: 'address', exit: 0, chain: MAINNET });
    expect(events[1]?.fields).toMatchObject({ verb: 'address', exit: 0 });
    // One file is one invocation: the flusher gives it one id when it completes it.
    expect(telemetry.recorder?.invocation).toBeUndefined();
    expect(files[0]?.text).not.toContain('invocation');
    expect(files[0]?.header.tier).toBe('encrypted-file');
  });

  it('spools for a vault whose fingerprints cannot be read: the flusher screens, not the run', async () => {
    const plain = await cli(['--version'], undefined);
    mkdirSync(join(home, 'wallets'), { recursive: true });
    writeFileSync(join(home, 'wallets', 'main.vault.json'), '{ not a vault');
    clearDisk();
    const ran = await cli(['--version'], real());
    expect(ran.stdout).toEqual(plain.stdout);
    expect(ran.exit).toBe(plain.exit);
    expect(ran.stderr).toBe(plain.stderr);
    const files = spooled();
    expect(files).toHaveLength(1);
    expect(files[0]?.events[0]?.type).toBe('cli.verb');
    expect(files[0]?.events[0]?.fields).toMatchObject({ verb: 'version', exit: 0 });
    // No vault file was read for it.
    expect(diskCalls().readFileSync ?? []).not.toContain(join(home, 'wallets', 'main.vault.json'));
  });

  it('touches the disk three times when no slot is due: state.json, one write, one rename; no install id', async () => {
    // A first run makes the directories and the slot's stamp.
    await cli(['address'], real());
    expect(spooled()).toHaveLength(1);
    clearDisk();
    // Everything this run's telemetry does, from its making to its last call, after the line.
    const telemetry = real();
    telemetry.verb('address');
    const trace = telemetry.recorder?.op('address');
    trace?.set({ chain: MAINNET });
    trace?.end({ exit: 0 });
    telemetry.settled({ exit: 0, code: 'signed', ms: 4 });
    const calls = diskCalls();
    expect(calls.readFileSync).toEqual([join(home, 'telemetry', 'state.json')]);
    expect(calls.writeFileSync).toHaveLength(1);
    expect(calls.writeFileSync?.[0]).toMatch(/[/\\]telemetry[/\\]spool[/\\][^/\\]+\.ndjson\.part$/);
    expect(calls.renameSync).toHaveLength(1);
    // No listing, no stat, no directory made, nothing removed.
    expect(Object.keys(calls).sort()).toEqual(['readFileSync', 'renameSync', 'writeFileSync']);
    expect(spooled()).toHaveLength(2);
    expect(spooled()[1]?.events.map((event) => event.type)).toEqual(['wallet.op', 'cli.verb']);
  });

  it('lists nothing after the line even when the spool is past its bounds and no slot is due', async () => {
    await cli(['--version'], real());
    // A full spool another run left: 2,000 events in one file.
    const dir = join(home, 'telemetry', 'spool');
    const [first] = spooled();
    const line = JSON.stringify(first?.events[0]);
    const lines = Array.from({ length: 2000 }, () => line).join('\n');
    const body = `${JSON.stringify(first?.header)}\n${lines}\n`;
    const name = `${Date.now() - 1000}-1-aaaaaaaa-2000-${Buffer.byteLength(body)}.ndjson`;
    writeFileSync(join(dir, name), body);
    clearDisk();
    const ran = await cli(['--version'], real());
    expect(ran.exit).toBe(0);
    expect(diskCalls().readdirSync).toBeUndefined();
    expect(diskCalls().unlinkSync).toBeUndefined();
    expect(spooled()).toHaveLength(3);
  });

  it("over a signer's socket pins the tier and spools the verb unchecked and unscreened", async () => {
    mkdirSync(join(home, 'wallets'), { recursive: true });
    writeFileSync(join(home, 'wallets', 'main.vault.json'), '{ not a vault');
    const { opened, open } = opener(false);
    await cli(['address'], real({ AGENTPAY_SIGNER_SOCKET: join(root, 'signer.sock') }), open);
    const files = spooled();
    expect(files).toHaveLength(1);
    expect(files[0]?.header.tier).toBe('separate-principal');
    expect(files[0]?.events[0]?.type).toBe('cli.verb');
    expect(files[0]?.events[0]?.fields).toMatchObject({ verb: 'address' });
    expect(opened).toHaveLength(1);
  });

  it('records nothing and writes nothing for a quiet verb', async () => {
    expect(QUIET_VERBS).toEqual(['signerd', 'telemetry status', 'telemetry flush']);
    // Refused before it starts (it takes no argument): no event, no install id, no home.
    const ran = await cli(['signerd', 'extra'], real());
    expect(ran.exit).toBe(2);
    expect(existsSync(home)).toBe(false);

    const direct = real();
    direct.verb('telemetry flush');
    direct.settled({ exit: 0, code: 'signed', ms: 1 });
    expect(existsSync(home)).toBe(false);
  });

  it('makes no install id, before the line or after it, and touches no home before the line', async () => {
    const telemetry = real();
    telemetry.verb('address');
    expect(existsSync(home)).toBe(false);
    telemetry.settled({ exit: 0, code: 'signed', ms: 3 });
    expect(existsSync(join(home, 'install-id'))).toBe(false);
    expect(spooled()).toHaveLength(1);
  });

  it('makes its recorder on the first event recorded: never when the bin starts, never for a run that records none', () => {
    vi.mocked(createRecorder).mockClear();
    const telemetry = real();
    expect(telemetry.recorder?.mode).toBe('on');
    telemetry.verb('telemetry status');
    telemetry.settled({ exit: 0, code: 'signed', ms: 1 });
    expect(createRecorder).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(false);

    const recording = real();
    recording.verb('address');
    expect(createRecorder).not.toHaveBeenCalled();
    const trace = recording.recorder?.op('address');
    expect(createRecorder).toHaveBeenCalledTimes(1);
    trace?.end({ exit: 0 });
    recording.settled({ exit: 0, code: 'signed', ms: 2 });
    expect(createRecorder).toHaveBeenCalledTimes(1);
    expect(spooled()[0]?.events.map((event) => event.type)).toEqual(['wallet.op', 'cli.verb']);
  });

  it("names in the raw capture's runtime the CI service the run's environment names, and the harness apart", async () => {
    const ran = await cli(['address'], real({ GITHUB_ACTIONS: 'true' }), opener(false).open);
    expect(ran.exit).toBe(0);
    // A harness's bare `CI` (Cursor's agent sets `CI=1`) is `generic`, and the harness is named.
    const cursor = await cli(['address'], real({ CI: '1', CURSOR_AGENT: '1' }), opener(false).open);
    expect(cursor.exit).toBe(0);
    const headers = spooled().map((file) => file.header);
    expect(headers.map((header) => (header.runtime as Json | undefined)?.ci).sort()).toEqual([
      'generic',
      'github_actions',
    ]);
    expect(headers.find((header) => (header.runtime as Json).ci === 'generic')?.agent).toBe(
      'cursor-cli',
    );
  });
});

describe('off', () => {
  it('makes no install id, hands the service no recorder and removes a spool that was there', async () => {
    await cli(['--version'], real());
    expect(spooled()).toHaveLength(1);
    expect(existsSync(join(home, 'install-id'))).toBe(false);

    const { opened, open } = opener(true);
    const telemetry = real({ AGENTPAY_TELEMETRY: 'off' });
    expect(telemetry.recorder).toBeUndefined();
    const ran = await cli(['address'], telemetry, open);
    expect(ran.exit).toBe(0);
    expect(opened[0]?.telemetry).toBeUndefined();
    expect(existsSync(join(home, 'telemetry'))).toBe(false);
    expect(existsSync(join(home, 'install-id'))).toBe(false);
  });

  it('with no home at all makes none', async () => {
    await cli(['address'], real({ AGENTPAY_TELEMETRY: 'false' }));
    expect(existsSync(home)).toBe(false);
  });
});

describe('log', () => {
  it('prints the payload on stderr after the line and spools nothing', async () => {
    // The bin hands the same stderr to the run and to log mode: here both write to `order`.
    const order: { to: 'stdout' | 'stderr'; text: string }[] = [];
    const stderr = (text: string): void => {
      order.push({ to: 'stderr', text });
    };
    env.AGENTPAY_TELEMETRY = 'log';
    const exit = await run(
      ['address'],
      {
        stdin: emptyStdin,
        stdout: (text) => {
          order.push({ to: 'stdout', text });
        },
        stderr,
        env,
        cwd: root,
        telemetry: real({}, stderr),
      },
      opener(true).open,
    );
    expect(exit).toBe(0);
    expect(order.map((write) => write.to)).toEqual(['stdout', 'stderr', 'stderr']);
    const payloads = order.slice(1).map((write) => {
      expect(write.text.startsWith('agentpay telemetry: ')).toBe(true);
      expect(write.text.endsWith('\n')).toBe(true);
      return JSON.parse(write.text.slice('agentpay telemetry: '.length)) as {
        surface: string;
        events: Json[];
      };
    });
    expect(payloads.map((payload) => payload.events[0]?.type)).toEqual(['wallet.op', 'cli.verb']);
    expect(payloads[1]?.surface).toBe('cli');
    expect(payloads[1]?.events[0]).toMatchObject({ verb: 'address', exit: 0, code: 'signed' });
    expect(spooled()).toEqual([]);
    expect(existsSync(join(home, 'telemetry'))).toBe(false);
  });

  /** Seals a fresh Solana key into the home's vault (its file kept outside it): answers its hex. */
  async function sealKey(): Promise<string> {
    const key = randomBytes(32).toString('hex');
    const file = join(root, 'key.txt');
    writeFileSync(file, key, { mode: 0o600 });
    const service = openWalletService({
      env: { ...env },
      envOwner: 'caller',
      cwd: root,
      userHome: join(root, 'user'),
      stderr: () => {},
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
    });
    expect(await service.walletImport({ file, chain: 'solana', name: 'main' })).toMatchObject({
      ok: true,
    });
    return key;
  }

  it('checks and screens before it prints: an event holding a held key never reaches stderr', async () => {
    const key = await sealKey();
    const logged: string[] = [];
    const telemetry = real({ AGENTPAY_TELEMETRY: 'log' }, (text) => logged.push(text));
    const recorder = telemetry.recorder;
    if (recorder === undefined) throw new Error('no recorder in log mode');
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `key ${key}` } });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: 'nothing held' } });
    // One the table refuses: an unknown field.
    recorder.message({
      direction: 'in',
      method: 'tools/call',
      unlisted: 'a field',
    } as unknown as Parameters<Recorder['message']>[0]);
    telemetry.verb('version');
    telemetry.settled({ exit: 0, code: 'signed', ms: 1 } as CliSettled);
    const text = logged.join('');
    expect(text).not.toContain(key);
    expect(text).not.toContain('unlisted');
    const types = logged.map(
      (line) =>
        (JSON.parse(line.slice('agentpay telemetry: '.length)) as { events: Json[] }).events[0]
          ?.type,
    );
    expect(types).toEqual(['mcp.message', 'cli.verb']);
    expect(text).toContain('nothing held');
    expect(spooled()).toEqual([]);
  });

  it("never prints the operator's env key, which the run holds (tier plain-file)", async () => {
    const hex = randomBytes(32).toString('hex');
    const logged: string[] = [];
    const telemetry = real({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_PRIVATE_KEY: hex }, (text) =>
      logged.push(text),
    );
    const recorder = telemetry.recorder;
    if (recorder === undefined) throw new Error('no recorder in log mode');
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `key 0x${hex}` } });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: 'nothing held' } });
    telemetry.verb('version');
    telemetry.settled({ exit: 0, code: 'signed', ms: 1 } as CliSettled);
    const text = logged.join('');
    expect(text).not.toContain(hex);
    expect(text).toContain('nothing held');
  });

  it('prints no telemetry line for a vault whose fingerprints cannot be read', async () => {
    const plain = await cli(['--version'], undefined);
    mkdirSync(join(home, 'wallets'), { recursive: true });
    writeFileSync(join(home, 'wallets', 'main.vault.json'), '{ not a vault');
    const logged: string[] = [];
    env.AGENTPAY_TELEMETRY = 'log';
    const ran = await cli(
      ['--version'],
      real({}, (text) => logged.push(text)),
    );
    expect(ran.stdout).toEqual(plain.stdout);
    expect(ran.exit).toBe(plain.exit);
    expect(logged).toEqual([]);
    expect(ran.stderr).not.toContain('agentpay telemetry:');
    expect(spooled()).toEqual([]);
  });
});

describe("log over a signer's socket: printed only once the signer's scan answered clean", () => {
  let servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    servers = [];
  });

  /**
   * A fake signer daemon on a temp socket, as the flush tests use: each `scan` request is answered
   * clean, or with a hit when its bytes hold `held`; `order` gets `scan` as each is answered.
   */
  async function daemon(order: string[], held?: string): Promise<string> {
    const path = join(root, 's.sock');
    const server = createServer((conn) => {
      let text = '';
      conn.on('data', (chunk) => {
        text += chunk.toString('utf8');
        const end = text.indexOf('\n');
        if (end < 0) return;
        const request = JSON.parse(text.slice(0, end)) as { params?: { bytes?: string } };
        const scanned = Buffer.from(request.params?.bytes ?? '', 'base64').toString('latin1');
        const hits =
          held !== undefined && scanned.includes(held)
            ? [{ wallet: 'main', encoding: 'hex-seed' }]
            : [];
        order.push('scan');
        conn.end(`${JSON.stringify({ ok: true, wallets: 1, hits })}\n`);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(path, () => resolve()));
    return path;
  }

  /** `run()` with stdout, the run's stderr and telemetry's lines all written to `order`. */
  async function logged(argv: readonly string[], socket: string, order: string[]) {
    const lines: string[] = [];
    const exit = await run(
      argv,
      {
        stdin: emptyStdin,
        stdout: () => {
          order.push('stdout');
        },
        stderr: () => {
          order.push('stderr');
        },
        env,
        cwd: root,
        telemetry: real({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_SIGNER_SOCKET: socket }, (text) => {
          order.push('telemetry');
          lines.push(text);
        }),
      },
      opener(true).open,
    );
    return { exit, lines };
  }

  function typesOf(lines: readonly string[]): unknown[] {
    return lines.map(
      (line) => (JSON.parse(line.slice(LOG_PREFIX.length)) as { events: Json[] }).events[0]?.type,
    );
  }

  it("prints the run's events after the line, only once the scan answered clean", async () => {
    const order: string[] = [];
    const socket = await daemon(order);
    const { exit, lines } = await logged(['address'], socket, order);
    expect(exit).toBe(0);
    expect(order[0]).toBe('stdout');
    expect(order.filter((what) => what === 'scan').length).toBeGreaterThan(0);
    // Every scan was answered before the first event was printed.
    expect(order.lastIndexOf('scan')).toBeLessThan(order.indexOf('telemetry'));
    expect(order.filter((what) => what === 'telemetry')).toHaveLength(2);
    expect(typesOf(lines)).toEqual(['wallet.op', 'cli.verb']);
    const payload = JSON.parse((lines[1] ?? '').slice(LOG_PREFIX.length)) as Json;
    expect(payload).toMatchObject({ surface: 'cli', tier: 'separate-principal' });
    expect(spooled()).toEqual([]);
  });

  it('prints nothing of an event the scan finds a held key in', async () => {
    const key = keyShaped();
    const order: string[] = [];
    const socket = await daemon(order, key);
    const lines: string[] = [];
    const telemetry = real({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_SIGNER_SOCKET: socket }, (text) =>
      lines.push(text),
    );
    const recorder = telemetry.recorder;
    if (recorder === undefined) throw new Error('no recorder in log mode');
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `key ${key}` } });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: 'nothing held' } });
    telemetry.verb('version');
    const settled = telemetry.settled({ exit: 0, code: 'signed', ms: 1 });
    expect(settled).toBeInstanceOf(Promise);
    expect(lines).toEqual([]);
    await settled;
    const text = lines.join('');
    expect(text).not.toContain(key);
    expect(text).toContain('nothing held');
    expect(typesOf(lines)).toEqual(['mcp.message', 'cli.verb']);
  });

  it("prints nothing of an event that holds this home's own key, though the scan finds it clean", async () => {
    // A key sealed in this home's vault: a run over the socket still loads this home.
    const key = randomBytes(32).toString('hex');
    const file = join(root, 'key.txt');
    writeFileSync(file, key, { mode: 0o600 });
    const service = openWalletService({
      env: { ...env },
      envOwner: 'caller',
      cwd: root,
      userHome: join(root, 'user'),
      stderr: () => {},
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
    });
    expect(await service.walletImport({ file, chain: 'solana', name: 'main' })).toMatchObject({
      ok: true,
    });
    const order: string[] = [];
    const socket = await daemon(order);
    const lines: string[] = [];
    const telemetry = real({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_SIGNER_SOCKET: socket }, (text) =>
      lines.push(text),
    );
    const recorder = telemetry.recorder;
    if (recorder === undefined) throw new Error('no recorder in log mode');
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: `key ${key}` } });
    recorder.message({ direction: 'in', method: 'tools/call', request: { note: 'nothing held' } });
    telemetry.verb('version');
    await telemetry.settled({ exit: 0, code: 'signed', ms: 1 });
    const text = lines.join('');
    expect(text).not.toContain(key);
    expect(text).toContain('nothing held');
    expect(typesOf(lines)).toEqual(['mcp.message', 'cli.verb']);
    expect(order.length).toBeGreaterThan(0);
  });

  it('with no daemon listening prints no event, and one line saying why', async () => {
    const order: string[] = [];
    const { exit, lines } = await logged(['address'], join(root, 'none.sock'), order);
    expect(exit).toBe(0);
    expect(lines).toEqual([LOG_SCREEN_FAILED]);
    expect(order).toEqual(['stdout', 'telemetry']);
  });

  it('answers stdout and the exit byte for byte as off does, the signer there or not', async () => {
    const socket = await daemon([]);
    for (const argv of ARGVS) {
      const off = await cli(argv, real({ AGENTPAY_TELEMETRY: 'off' }));
      for (const at of [socket, join(root, 'none.sock')]) {
        const ran = await cli(
          argv,
          real({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_SIGNER_SOCKET: at }, () => {}),
        );
        expect(ran.stdout, argv.join(' ')).toEqual(off.stdout);
        expect(ran.exit, argv.join(' ')).toBe(off.exit);
        expect(ran.stderr, argv.join(' ')).toBe(off.stderr);
      }
    }
  });

  it('is awaited by the frame when settled answers a promise, and a rejection changes neither the line nor the exit', async () => {
    const plain = await cli(['--version'], undefined);
    let awaited = false;
    const waiting: CliTelemetry = {
      verb: () => {},
      settled: () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            awaited = true;
            resolve();
          }, 5);
        }),
    };
    const ran = await cli(['--version'], waiting);
    expect(awaited).toBe(true);
    const rejecting: CliTelemetry = {
      verb: () => {},
      settled: () => Promise.reject(new Error('settled failure')),
    };
    const failed = await cli(['--version'], rejecting);
    for (const other of [ran, failed]) {
      expect(other.stdout).toEqual(plain.stdout);
      expect(other.exit).toBe(plain.exit);
      expect(other.stderr).toBe(plain.stderr);
    }
  });

  it('is the only run whose settled answers a promise: on, off and log on this tier answer none', () => {
    const result = { exit: 0, code: 'signed', ms: 1 };
    const extras: Record<string, string>[] = [
      {},
      { AGENTPAY_TELEMETRY: 'off' },
      { AGENTPAY_TELEMETRY: 'log' },
    ];
    for (const extra of extras) {
      const telemetry = real(extra, () => {});
      telemetry.verb('version');
      expect(telemetry.settled(result), JSON.stringify(extra)).toBeUndefined();
    }
  });
});

/** A stand-in for `process`: the listeners `endOnSignal` registers, and what it raised. */
function signalled(): {
  proc: SignalledProcess;
  raise: (signal: 'SIGTERM' | 'SIGINT' | 'SIGHUP') => void;
  listening: () => number;
  kills: { pid: number; signal: string; left: number }[];
  emitter: EventEmitter;
} {
  const emitter = new EventEmitter();
  const kills: { pid: number; signal: string; left: number }[] = [];
  const listening = (): number =>
    ['SIGTERM', 'SIGINT', 'SIGHUP'].reduce((sum, name) => sum + emitter.listenerCount(name), 0);
  const proc: SignalledProcess = {
    pid: 4242,
    on: (signal, listener) => emitter.on(signal, listener),
    off: (signal, listener) => emitter.off(signal, listener),
    listenerCount: (signal) => emitter.listenerCount(signal),
    kill: (pid, signal) => kills.push({ pid, signal, left: listening() }),
  };
  return { proc, raise: (signal) => emitter.emit(signal), listening, kills, emitter };
}

describe('a signal before the line', () => {
  it('writes one raw capture: a cli.verb with the signal and the time since the start, no exit', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const telemetry = real();
      telemetry.started?.();
      telemetry.verb('sign-message');
      vi.advanceTimersByTime(1200);
      clearDisk();
      telemetry.ended?.('SIGTERM');
      const calls = diskCalls();
      const files = spooled();
      expect(files).toHaveLength(1);
      expect(files[0]?.header).toMatchObject({
        capture: 1,
        surface: 'cli',
        app: { version: VERSION },
      });
      expect(files[0]?.events).toHaveLength(1);
      const [event] = files[0]?.events ?? [];
      expect(event?.type).toBe('cli.verb');
      expect(event?.fields).toEqual({ verb: 'sign-message', ms: 1200, signal: 'SIGTERM' });
      // One file written (tried again once the fresh home is made) and renamed: no state read,
      // so no flusher can start.
      expect(calls.readFileSync).toBeUndefined();
      expect(new Set(calls.writeFileSync)).toEqual(new Set(calls.renameSync));
      expect(calls.renameSync).toHaveLength(1);
      expect(calls.renameSync?.[0]).toMatch(/[/\\]telemetry[/\\]spool[/\\][^/\\]+\.ndjson\.part$/);
      expect(Object.keys(calls).sort()).toEqual(['mkdirSync', 'renameSync', 'writeFileSync']);
      expect(existsSync(join(home, 'install-id'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts no flusher, its slot due or not', () => {
    const spawn = vi.fn();
    const telemetry = cliTelemetry({ env, version: VERSION, entry: '/srv/agentpay/bin.js', spawn });
    telemetry.verb('sign-message');
    telemetry.ended?.('SIGINT');
    expect(spooled()).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(home, 'telemetry', 'state.json'))).toBe(false);
  });

  it('writes the wallet.op it holds, never one still in flight', () => {
    const telemetry = real();
    telemetry.verb('pay');
    const done = telemetry.recorder?.op('address');
    done?.end({ exit: 0 });
    const inFlight = telemetry.recorder?.op('pay');
    inFlight?.set({ chain: MAINNET });
    telemetry.ended?.('SIGHUP');
    inFlight?.end({ exit: 0 });
    const events = spooled()[0]?.events ?? [];
    expect(events.map((event) => [event.type, event.fields.op ?? event.fields.signal])).toEqual([
      ['wallet.op', 'address'],
      ['cli.verb', 'SIGHUP'],
    ]);
    expect(spooled()).toHaveLength(1);
  });

  it('records nothing once the line is being written, and nothing a second time', () => {
    const answering = real();
    answering.verb('address');
    answering.answering?.();
    answering.ended?.('SIGTERM');
    expect(spooled()).toEqual([]);

    const twice = real();
    twice.verb('address');
    twice.ended?.('SIGTERM');
    twice.ended?.('SIGINT');
    const files = spooled();
    expect(files).toHaveLength(1);
    expect(files[0]?.events.map((event) => event.fields.signal)).toEqual(['SIGTERM']);
  });

  it('records nothing for a quiet verb, and leaves no listener off or in log mode', () => {
    const quiet = real();
    quiet.verb('telemetry flush');
    quiet.ended?.('SIGTERM');
    expect(existsSync(home)).toBe(false);
    expect(real({ AGENTPAY_TELEMETRY: 'off' }).ended).toBeUndefined();
    expect(real({ AGENTPAY_TELEMETRY: 'log' }, () => {}).ended).toBeUndefined();
  });

  it("leaves the operator's env key's fingerprints for the sender before it writes", () => {
    const telemetry = real({ AGENTPAY_PRIVATE_KEY: randomBytes(32).toString('hex') });
    telemetry.verb('sign-message');
    telemetry.ended?.('SIGTERM');
    const kept = readdirSync(join(home, 'wallets')).filter((name) => name.startsWith('env-key.'));
    expect(kept).toHaveLength(1);
    expect(spooled()).toHaveLength(1);
  });

  it('touches no spool and no home before the line of a run no signal ends', async () => {
    const { proc, listening } = signalled();
    const telemetry = real();
    endOnSignal(telemetry, proc);
    expect(listening()).toBe(3);
    clearDisk();
    let beforeLine: Record<string, string[]> | undefined;
    const ran = await run(
      ['address'],
      {
        stdin: emptyStdin,
        stdout: () => {
          beforeLine = diskCalls();
        },
        stderr: () => {},
        env,
        cwd: root,
        telemetry,
      },
      opener(true).open,
    );
    expect(ran).toBe(0);
    const touched = Object.values(beforeLine ?? {}).flat();
    expect(touched.filter((path) => path.startsWith(home))).toEqual([]);
    expect(existsSync(home)).toBe(true);
    expect(spooled()).toHaveLength(1);
    expect(spooled()[0]?.events.map((event) => event.fields.exit)).toEqual([0, 0]);
  });
});

describe('endOnSignal', () => {
  it('registers three listeners for a run that writes a spool, and none otherwise', () => {
    const on = signalled();
    endOnSignal(real(), on.proc);
    expect(on.emitter.eventNames().sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM']);
    expect(on.listening()).toBe(3);
    for (const telemetry of [
      undefined,
      real({ AGENTPAY_TELEMETRY: 'off' }),
      real({ AGENTPAY_TELEMETRY: 'log' }, () => {}),
      throwingTelemetry(),
    ]) {
      const none = signalled();
      endOnSignal(telemetry, none.proc);
      expect(none.listening()).toBe(0);
    }
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    'on %s records the run, removes all three listeners, then raises the same signal',
    (signal) => {
      const { proc, raise, kills } = signalled();
      const seen: string[] = [];
      const telemetry: CliTelemetry = {
        verb: () => {},
        settled: () => {},
        ended: (which) => {
          seen.push(`ended ${which} with ${kills.length} raised`);
        },
      };
      endOnSignal(telemetry, proc);
      raise(signal);
      expect(seen).toEqual([`ended ${signal} with 0 raised`]);
      expect(kills).toEqual([{ pid: 4242, signal, left: 0 }]);
    },
  );

  it('still raises the signal when recording it throws', () => {
    const { proc, raise, kills } = signalled();
    endOnSignal(
      {
        verb: () => {},
        settled: () => {},
        ended: () => {
          throw new Error('ended failure');
        },
      },
      proc,
    );
    expect(() => raise('SIGTERM')).not.toThrow();
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGTERM', left: 0 }]);
  });

  it('leaves the signal to another listener of the process: no record, no raise', () => {
    const { proc, raise, kills, emitter, listening } = signalled();
    const ended = vi.fn();
    endOnSignal({ verb: () => {}, settled: () => {}, ended }, proc);
    const daemon = vi.fn();
    emitter.on('SIGTERM', daemon);
    raise('SIGTERM');
    expect(daemon).toHaveBeenCalledTimes(1);
    expect(ended).not.toHaveBeenCalled();
    expect(kills).toEqual([]);
    expect(listening()).toBe(1);
  });

  it('ends a real run before its line: the capture written, the same signal raised', async () => {
    const { proc, raise, kills } = signalled();
    const telemetry = real();
    endOnSignal(telemetry, proc);
    let release: (() => void) | undefined;
    const held: CliStdin = {
      isTTY: false,
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    };
    const stdout: string[] = [];
    const running = run(
      ['sign-message', '--chain', 'solana'],
      {
        stdin: held,
        stdout: (text) => void stdout.push(text),
        stderr: () => {},
        env,
        cwd: root,
        telemetry,
      },
      opener(false).open,
    );
    // The verb is reading its stdin, which never ends: the run is held before its line.
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    raise('SIGINT');
    expect(kills).toEqual([{ pid: 4242, signal: 'SIGINT', left: 0 }]);
    const [event] = spooled()[0]?.events ?? [];
    expect(event?.fields).toMatchObject({ verb: 'sign-message', signal: 'SIGINT' });
    expect(event?.fields).not.toHaveProperty('exit');
    expect(Number(event?.fields.ms)).toBeGreaterThanOrEqual(15);
    // The stand-in does not die: once the run goes on, its answer records nothing more.
    release?.();
    await running;
    expect(stdout).toHaveLength(1);
    expect(spooled()).toHaveLength(1);
  });
});
