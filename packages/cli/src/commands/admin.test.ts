import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import { base58Decode, base58Encode, encodingsOf } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../../package.json' with { type: 'json' };
import { COMMANDS, run, scrubbed } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * The owner's verbs through `run()` over the real wallet service: `wallet discover`, `wallet
 * list`, `wallet use`, `wallet export`, `status` and `policy show`, the bare `agentpay`, `--help`
 * and `--version`, and that no argument's value comes back on stdout or stderr.
 * Every home is a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier; keys are made here and
 * never printed; the network answers 404 to everything, so `status` reads no balance.
 */

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-admin-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    // `signerd` builds its own telemetry from this env: off, it makes no install id and no queue.
    AGENTPAY_TELEMETRY: '0',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** stdin holding `text`, a terminal or not. */
function stdinOf(text: string, isTTY = false): CliStdin {
  return {
    isTTY,
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield text;
    },
  };
}

interface Ran {
  exit: number;
  text: string;
  stderr: string;
  line: Record<string, unknown>;
}

interface RunOptions {
  stdin?: CliStdin;
  cwd?: string;
}

async function cli(argv: readonly string[], options: RunOptions = {}): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(argv, {
    stdin: options.stdin ?? stdinOf(''),
    stdout: (text) => {
      writes.push(text);
    },
    stderr: (text) => {
      stderr += text;
    },
    env,
    cwd: options.cwd ?? root,
    service: {
      userHome: join(root, 'user'),
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch: async () => new Response('', { status: 404 }),
    },
  });
  expect(writes, 'exactly one stdout line').toHaveLength(1);
  const text = writes[0] ?? '';
  expect(text.indexOf('\n')).toBe(text.length - 1);
  return { exit, text, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

function ok(ran: Ran): Record<string, unknown> {
  expect(ran.exit, ran.text).toBe(0);
  expect(ran.line.ok).toBe(true);
  return ran.line;
}

function refused(ran: Ran, exit: number, rule: string) {
  const failure = FailureAnswerSchema.parse(ran.line);
  expect(failure.rule, failure.why).toBe(rule);
  expect(failure.exit).toBe(exit);
  expect(ran.exit).toBe(exit);
  return failure;
}

/** A fresh Ed25519 key through node only, as solana-keygen's JSON, with its ten encodings. */
function freshSolanaKey(): { keypairJson: string; encodings: string[]; address: string } {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return {
    keypairJson: JSON.stringify([...seed, ...publicKey]),
    encodings: encodingsOf(seed, publicKey).map((e) => e.text),
    address: base58Encode(publicKey),
  };
}

function expectNoKey(ran: Ran, encodings: readonly string[]): void {
  for (const encoding of encodings) {
    expect(ran.text).not.toContain(encoding);
    expect(ran.stderr).not.toContain(encoding);
  }
}

function statusWallet(line: Record<string, unknown>, family: string): Record<string, unknown> {
  const wallets = line.wallets as Record<string, unknown>[];
  const found = wallets.find((w) => w.family === family);
  if (found === undefined) throw new Error(`status has no ${family} line`);
  return found;
}

describe('agentpay with no verb, --help and --version', () => {
  it('prints usage on stderr with no verb, and answers one unknown_verb line, exit 2', async () => {
    const ran = await cli([]);
    expect(refused(ran, 2, 'unknown_verb').why).toContain('address, sign-message');
    expect(ran.stderr).toContain('usage:');
    for (const command of COMMANDS) expect(ran.stderr).toContain(`agentpay ${command.name}`);
    expect(ran.stderr).toContain('wallet export --name <value> --out <value>');
    expect(ran.stderr).toContain('5 held for the owner');
  });

  it('prints usage on stderr for --help and -h, exit 0', async () => {
    for (const flag of ['--help', '-h']) {
      const ran = await cli([flag]);
      expect(ok(ran)).toEqual({ ok: true, verbs: COMMANDS.map((c) => c.name) });
      expect(ran.stderr).toContain('usage:');
      expect(ran.stderr).toContain('agentpay status');
    }
  });

  it('prints the version on stderr for --version, exit 0', async () => {
    const ran = await cli(['--version']);
    expect(ok(ran)).toEqual({ ok: true, version: pkg.version });
    expect(ran.stderr).toBe(`agentpay ${pkg.version}\n`);
  });

  it('registers the admin verbs in the table', () => {
    const names = COMMANDS.map((c) => c.name);
    for (const name of [
      'wallet discover',
      'wallet list',
      'wallet use',
      'wallet export',
      'wallet retire-source',
      'status',
      'policy show',
    ]) {
      expect(names).toContain(name);
    }
  });
});

describe('wallet discover', () => {
  it("finds Make.fun's and the Solana CLI's key files under a temp HOME and the working directory, by address only", async () => {
    const user = join(root, 'user');
    const app = join(root, 'work', 'app');
    mkdirSync(join(user, '.makefun', 'keypairs'), { recursive: true });
    mkdirSync(join(user, '.config', 'solana'), { recursive: true });
    mkdirSync(app, { recursive: true });
    const places = [
      join(user, '.makefun', 'keypairs', 'a.json'),
      join(app, 'makefun-keypair.json'),
      join(root, 'work', 'makefun-keypair.json'),
      join(user, '.config', 'solana', 'id.json'),
    ];
    const keys = places.map((path) => {
      const key = freshSolanaKey();
      writeFileSync(path, key.keypairJson, { mode: 0o600 });
      return key;
    });
    writeFileSync(join(user, '.makefun', 'keypairs', 'notes.json'), '{"not": "a key"}');
    const encodings = keys.flatMap((k) => k.encodings);

    const ran = await cli(['wallet', 'discover'], { cwd: app });
    expect(ok(ran)).toEqual({
      ok: true,
      found: places.map((path, i) => ({
        path,
        family: 'solana',
        address: keys[i]?.address,
        wallet: null,
      })),
    });
    expectNoKey(ran, encodings);
    for (const path of places) expect(readFileSync(path, 'utf8')).toBeTruthy();

    // Once one is sealed, discover names the wallet that holds it.
    ok(await cli(['wallet', 'import', '--file', places[3] ?? '', '--keep-source'], { cwd: app }));
    const again = ok(await cli(['wallet', 'discover'], { cwd: app }));
    expect((again.found as Record<string, unknown>[])[3]).toMatchObject({
      address: keys[3]?.address,
      wallet: 'solana',
    });
  }, 60_000);

  it('answers none in an empty HOME', async () => {
    const empty = join(root, 'empty');
    mkdirSync(join(empty, 'here'), { recursive: true });
    expect(ok(await cli(['wallet', 'discover'], { cwd: join(empty, 'here') }))).toEqual({
      ok: true,
      found: [],
    });
  });
});

describe('wallet list and wallet use', () => {
  it('switches the Solana wallet in use and leaves the EVM one', async () => {
    const first = ok(await cli(['wallet', 'new', '--chain', 'solana']));
    const second = ok(await cli(['wallet', 'new', '--chain', 'solana', '--name', 'payer']));
    const evm = ok(await cli(['wallet', 'new', '--chain', 'eip155:8453']));

    const before = ok(await cli(['wallet', 'list']));
    expect(
      (before.wallets as Record<string, unknown>[]).map((w) => [w.name, w.family, w.in_use]),
    ).toEqual(
      expect.arrayContaining([
        ['solana', 'solana', true],
        ['payer', 'solana', false],
        ['evm', 'evm', true],
      ]),
    );
    expect(before.wallets).toHaveLength(3);

    expect(ok(await cli(['wallet', 'use', 'payer']))).toEqual({
      ok: true,
      wallet: 'payer',
      family: 'solana',
      address: second.address,
    });
    expect(ok(await cli(['address'])).address).toBe(second.address);
    expect(ok(await cli(['address', '--chain', 'eip155:8453'])).address).toBe(evm.address);

    const after = ok(await cli(['wallet', 'list']));
    const inUse = Object.fromEntries(
      (after.wallets as Record<string, unknown>[]).map((w) => [w.name, w.in_use]),
    );
    expect(inUse).toEqual({ solana: false, payer: true, evm: true });

    // By address too, and back.
    expect(ok(await cli(['wallet', 'use', String(first.address)])).wallet).toBe('solana');
    expect(ok(await cli(['address'])).address).toBe(first.address);
    expect(ok(await cli(['address', '--chain', 'eip155:8453'])).address).toBe(evm.address);
  }, 60_000);

  it('is exit 3 for a wallet the vault does not hold, and exit 2 without exactly one name', async () => {
    ok(await cli(['wallet', 'new', '--chain', 'solana']));
    refused(await cli(['wallet', 'use', 'nobody']), 3, 'no_wallet');
    refused(await cli(['wallet', 'use']), 2, 'usage');
    refused(await cli(['wallet', 'use', 'a', 'b']), 2, 'usage');
  }, 60_000);
});

describe('status', () => {
  it('carries the tier, the hijack bound, the unlock source and that no other copy of a new key exists', async () => {
    const made = ok(await cli(['wallet', 'new', '--chain', 'solana']));
    const line = ok(await cli(['status']));
    expect(line.home).toBe(env.AGENTPAY_HOME);
    expect(line.policy_path).toBe(join(env.AGENTPAY_HOME ?? '', 'policy.json'));
    const solana = statusWallet(line, 'solana');
    expect(solana).toMatchObject({
      wallet: 'solana',
      address: made.address,
      tier: 'encrypted-file',
      hijack_bound: 'balance',
      unlock_source: { kind: 'file', where: join(env.AGENTPAY_HOME ?? '', 'unlock') },
      balances: [],
    });
    expect(solana.backup).toContain('no other copy of this key exists');
    expect(solana.backup).toContain('agentpay wallet export --name solana');
    expect(statusWallet(line, 'evm')).toMatchObject({ wallet: null, tier: null });
    expect(line.note).toEqual(expect.stringContaining('near-empty wallet'));
  }, 60_000);

  it('answers with no wallet at all', async () => {
    const line = ok(await cli(['status']));
    expect(statusWallet(line, 'solana')).toMatchObject({
      wallet: null,
      tier: null,
      hijack_bound: null,
      unlock_source: null,
    });
  });
});

describe('policy show', () => {
  it("prints the policy file's path, the defaults in force, and rails.publishers and rails.accept", async () => {
    const path = join(env.AGENTPAY_HOME ?? '', 'policy.json');
    const none = ok(await cli(['policy', 'show']));
    expect(none).toMatchObject({
      path,
      exists: false,
      policy: { rails: { publishers: [], accept: [] } },
    });
    // No USDC limit unless someone writes one: the defaults set none.
    expect(none.caps).toMatchObject({ caps_from: 'none', per_tx_usdc: null, per_day_usdc: null });

    mkdirSync(env.AGENTPAY_HOME ?? '', { recursive: true });
    const rails = {
      publishers: [{ id: 'pub.example', origin: 'https://pub.example' }],
      accept: ['make.fun@2#9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'],
    };
    writeFileSync(path, JSON.stringify({ v: 1, rails }), { mode: 0o600 });
    const shown = ok(await cli(['policy', 'show']));
    expect(shown).toMatchObject({ path, exists: true, policy: { rails } });
  });

  it('takes no argument', async () => {
    refused(await cli(['policy', 'show', 'extra']), 2, 'usage');
    refused(await cli(['policy']), 2, 'unknown_verb');
  });
});

describe('wallet export', () => {
  it('is exit 2 usage with no terminal on stdin, writing nothing', async () => {
    ok(await cli(['wallet', 'new', '--chain', 'solana']));
    const out = join(root, 'backup.json');
    const f = refused(
      await cli(['wallet', 'export', '--name', 'solana', '--out', out]),
      2,
      'usage',
    );
    expect(f.why).toContain('interactive terminal');
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it('writes the key at a terminal once the address is typed back, and status then names the file', async () => {
    const made = ok(await cli(['wallet', 'new', '--chain', 'solana']));
    const address = String(made.address);
    const out = join(root, 'backup.json');

    const wrong = await cli(['wallet', 'export', '--name', 'solana', '--out', 'backup.json'], {
      stdin: stdinOf('not the address\n', true),
    });
    refused(wrong, 2, 'usage');
    expect(existsSync(out)).toBe(false);

    const ran = await cli(['wallet', 'export', '--name', 'solana', '--out', 'backup.json'], {
      stdin: stdinOf(`${address}\n`, true),
    });
    expect(ok(ran)).toEqual({ ok: true, address, path: out });
    expect(ran.stderr).toContain(`Type its address (${address})`);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const bytes = JSON.parse(readFileSync(out, 'utf8')) as number[];
    expect(bytes).toHaveLength(64);
    expect(base58Encode(Uint8Array.from(bytes.slice(32)))).toBe(address);
    const encodings = encodingsOf(Uint8Array.from(bytes.slice(0, 32)), base58Decode(address)).map(
      (e) => e.text,
    );
    expectNoKey(ran, encodings);

    const status = await cli(['status']);
    expect(statusWallet(ok(status), 'solana').backup).toContain(`exported to ${out}`);
    expectNoKey(status, encodings);
  }, 60_000);
});

describe('no argument value comes back', () => {
  /** A payee the network answers 404 for: nothing is paid. */
  const PAYEE = 'https://pay.example.test/report';
  /** A recipient that is a valid address and no wallet's. */
  const RECIPIENT = base58Encode(new Uint8Array(randomBytes(32)));
  /** Valid argv for each verb, with the flags or argument a run may replace by a key. */
  const VERBS: {
    argv: string[];
    flags: string[];
    positional?: boolean;
    stdin?: string;
    tty?: boolean;
    /** A working directory under the temp root to run from. */
    cwd?: string;
  }[] = [
    { argv: ['address'], flags: ['wallet', 'chain'] },
    {
      argv: ['sign-message', '--chain', 'solana'],
      flags: ['chain', 'wallet', 'origin'],
      stdin: 'hello',
    },
    {
      argv: ['sign-transaction', '--chain', 'solana'],
      flags: [
        'chain',
        'wallet',
        'origin',
        'encoding',
        'max-out',
        'expect',
        'expect-message-sha256',
        'allow-add',
      ],
      stdin: 'AQID',
    },
    {
      argv: ['pay', PAYEE, '--max-price', '1'],
      flags: ['max-price', 'method', 'header', 'data', 'wallet'],
    },
    { argv: ['pay', '--max-price', '1'], flags: [], positional: true },
    {
      argv: ['send', '--to', RECIPIENT, '--amount', '1'],
      flags: ['to', 'amount', 'chain', 'relay', 'wallet', 'max-out'],
    },
    // The approve's blockhash is never read: the network answers 404.
    {
      argv: ['allowance', 'request', '--owner', RECIPIENT, '--amount', '1'],
      flags: ['owner', 'amount', 'chain', 'wallet'],
    },
    { argv: ['wallet', 'new', '--chain', 'solana'], flags: ['chain', 'name', 'rpc'] },
    {
      argv: ['wallet', 'import', '--file', 'notes.txt'],
      flags: ['file', 'name', 'chain', 'rpc'],
    },
    { argv: ['wallet', 'use'], flags: [], positional: true },
    { argv: ['wallet', 'export', '--name', 'solana', '--out', 'out.json'], flags: ['name', 'out'] },
    {
      argv: ['wallet', 'export', '--name', 'solana', '--out', 'out.json'],
      flags: ['name'],
      tty: true,
    },
    { argv: ['wallet', 'retire-source', '--name', 'solana'], flags: ['name'] },
    { argv: ['wallet', 'retire-source', '--name', 'solana'], flags: ['name'], tty: true },
    { argv: ['rails', 'add'], flags: [], positional: true },
    { argv: ['rails', 'list'], flags: ['chain'] },
    { argv: ['scan'], flags: [], positional: true },
    { argv: ['approvals', 'approve'], flags: [], positional: true },
    { argv: ['approvals', 'approve'], flags: [], positional: true, tty: true },
    {
      argv: ['approvals', 'approve', 'ap_0000000000000000'],
      flags: ['ceiling', 'ttl', 'uses'],
      tty: true,
    },
    { argv: ['approvals', 'deny'], flags: [], positional: true },
    { argv: ['policy', 'set', 'caps.per_tx_usdc'], flags: [], positional: true },
    { argv: ['policy', 'set', 'caps.per_tx_usdc'], flags: [], positional: true, tty: true },
    { argv: ['policy', 'payout', 'add'], flags: [], positional: true },
    { argv: ['policy', 'payout', 'add'], flags: [], positional: true, tty: true },
    { argv: ['policy', 'payout', 'remove'], flags: [], positional: true },
    // Each refused before anything changes: no wallet by that name, --chain without --sweep.
    { argv: ['wallet', 'rotate', '--wallet', 'nobody'], flags: ['wallet', 'name', 'relay'] },
    { argv: ['wallet', 'rotate'], flags: ['chain'] },
    { argv: ['rails', 'remove'], flags: [], positional: true },
    { argv: ['rails', 'remove'], flags: [], positional: true, tty: true },
    // Run where no directory is, so the daemon cannot listen and answers at once.
    { argv: ['signerd'], flags: ['socket'], cwd: 'absent' },
    // Refused before --root is read: root is no client user (and only Linux installs).
    { argv: ['signer', 'install', '--client-user', 'root'], flags: ['root'] },
    { argv: ['signer', 'install', '--client-user', 'agent'], flags: ['client-user'] },
  ];

  /** `argv` with `--flag` set to `value` (replacing it when given, else added). */
  function withFlag(argv: readonly string[], flag: string, value: string): string[] {
    const at = argv.indexOf(`--${flag}`);
    if (at >= 0) return [...argv.slice(0, at + 1), value, ...argv.slice(at + 2)];
    return [...argv, `--${flag}`, value];
  }

  /** The verb `argv` names: the longest command name it starts with. */
  function verbOf(argv: readonly string[]): string | undefined {
    return COMMANDS.map((c) => c.name)
      .filter((name) => `${argv.join(' ')} `.startsWith(`${name} `))
      .sort((a, b) => b.length - a.length)[0];
  }

  it('covers every verb that takes a string flag or an argument', () => {
    const covered = new Set(VERBS.map((v) => verbOf(v.argv)));
    for (const command of COMMANDS) {
      const takesText =
        command.spec.positionals !== 'none' ||
        Object.values(command.spec.flags).some((f) => f.type === 'string');
      if (takesText) expect(covered, command.name).toContain(command.name);
      for (const [name, flag] of Object.entries(command.spec.flags)) {
        if (flag.type !== 'string') continue;
        const flags = VERBS.filter((v) => verbOf(v.argv) === command.name).flatMap((v) => v.flags);
        expect(flags, `${command.name} --${name}`).toContain(name);
      }
    }
  });

  it('a key-shaped string in any string flag or argument of any verb is on neither stdout nor stderr', async () => {
    ok(await cli(['wallet', 'new', '--chain', 'solana']));
    writeFileSync(join(root, 'notes.txt'), 'not a key', { mode: 0o600 });
    const shapes = [
      base58Encode(new Uint8Array(randomBytes(64))),
      Buffer.from(randomBytes(32)).toString('hex'),
      `0x${Buffer.from(randomBytes(32)).toString('hex')}`,
    ];
    let runs = 0;
    for (const key of shapes) {
      for (const value of [key, `@${key}`]) {
        for (const verb of VERBS) {
          const cases = [
            ...verb.flags.map((flag) => withFlag(verb.argv, flag, value)),
            ...(verb.positional === true ? [[...verb.argv, value]] : []),
          ];
          for (const argv of cases) {
            const ran = await cli(argv, {
              stdin: stdinOf(verb.stdin ?? '', verb.tty === true),
              ...(verb.cwd === undefined ? {} : { cwd: join(root, verb.cwd) }),
            });
            runs++;
            expect(ran.text, argv.join(' ')).not.toContain(key);
            expect(ran.stderr, argv.join(' ')).not.toContain(key);
          }
        }
      }
    }
    expect(runs).toBeGreaterThan(100);

    // A chain id is no secret: a refusal names a CAIP-2 id given to --chain as it is, though it
    // is longer than the scrub's floor; a key-shaped string after `solana:` is no chain id.
    const custom = 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z';
    const named = await cli(['send', '--to', RECIPIENT, '--amount', '1', '--chain', custom]);
    expect(named.text).toContain(custom);
    expect(named.text).not.toContain('the value given to --chain');
    const shaped = `solana:${shapes[0]}`;
    const hidden = await cli(['send', '--to', RECIPIENT, '--amount', '1', '--chain', shaped]);
    expect(hidden.text).not.toContain(shapes[0]);
    expect(hidden.stderr).not.toContain(shapes[0]);
  }, 120_000);

  it('the service itself repeats no value: each refusal names the flag or argument instead', async () => {
    ok(await cli(['wallet', 'new', '--chain', 'solana']));
    const key = base58Encode(new Uint8Array(randomBytes(64)));
    const tty = stdinOf('', true);
    const cases: [string[], number, string, string, RunOptions?][] = [
      [['address', '--wallet', key], 3, 'no_wallet', 'name or address given'],
      [['wallet', 'use', key], 3, 'no_wallet', 'name or address given'],
      [['wallet', 'import', '--file', key], 2, 'usage', 'no file at the path given'],
      [['wallet', 'new', '--chain', 'solana', '--name', `@${key}`], 2, 'usage', 'the name given'],
      [
        ['wallet', 'export', '--name', 'solana', '--out', `${key}/backup.json`],
        2,
        'usage',
        'no directory is there',
        { stdin: tty },
      ],
      [
        ['wallet', 'export', '--name', key, '--out', 'backup.json'],
        3,
        'no_wallet',
        'name or address given',
        { stdin: tty },
      ],
      [
        ['wallet', 'retire-source', '--name', key],
        3,
        'no_wallet',
        'name or address given',
        { stdin: tty },
      ],
      [
        ['sign-transaction', '--chain', 'solana', '--expect', `@${key}`],
        2,
        'usage',
        'no file can be read at the path given',
        { stdin: stdinOf('AQID') },
      ],
      [['rails', 'add', key], 2, 'usage', 'no file at the path given'],
      [['scan', key], 2, 'usage', 'nothing is at path 1 of the 1 given'],
      [['scan', root, `@${key}`], 2, 'usage', 'nothing is at path 2 of the 2 given'],
      [['pay', key, '--max-price', '1'], 2, 'usage', 'the URL given'],
      [['pay', PAYEE, '--max-price', key], 2, 'usage', 'the maxPrice (--max-price) given'],
      [['pay', PAYEE, '--max-price', '1', '--method', `@${key}`], 2, 'usage', 'the method given'],
      [['pay', PAYEE, '--max-price', '1', '--header', key], 2, 'usage', 'a --header given'],
      [
        ['pay', PAYEE, '--max-price', '1', '--data', `@${key}`],
        2,
        'usage',
        'no file can be read at the path given',
      ],
      [['send', '--to', key, '--amount', '1'], 2, 'usage', 'the --to given'],
      [['send', '--to', RECIPIENT, '--amount', key], 2, 'usage', 'the --amount given'],
      [
        ['send', '--to', RECIPIENT, '--amount', '1', '--max-out', key],
        2,
        'usage',
        'the --max-out given',
      ],
      [
        ['send', '--to', RECIPIENT, '--amount', '1', '--relay', key],
        4,
        'fee_payer_not_pinned',
        'the --relay given',
      ],
      [
        ['allowance', 'request', '--owner', key, '--amount', '1'],
        2,
        'usage',
        'the owner given is not a Solana address',
      ],
      [
        ['allowance', 'request', '--owner', RECIPIENT, '--amount', key],
        2,
        'usage',
        'the amount given is not a USDC amount',
      ],
      [
        ['allowance', 'request', '--owner', RECIPIENT, '--amount', '1', '--wallet', key],
        3,
        'no_wallet',
        'name or address given',
      ],
      [
        ['allowance', 'request', '--owner', RECIPIENT, '--amount', '1', '--chain', key],
        2,
        'chain_unsupported',
        'the chain given is not a Solana chain',
      ],
      [['approvals', 'deny', key], 2, 'usage', 'that id is no approval'],
      [['approvals', 'approve', key], 2, 'usage', 'that id is no approval', { stdin: tty }],
      [
        ['policy', 'set', 'caps.per_tx_usdc', key],
        2,
        'usage',
        'caps.per_tx_usdc: expected a USDC amount',
      ],
      [['policy', 'set', key, '1'], 2, 'usage', 'has no such field as the one given'],
      [['policy', 'payout', 'add', key], 2, 'usage', 'the address given is not one'],
      [['rails', 'remove', key], 2, 'usage', 'a rails id is a publisher host name', { stdin: tty }],
      [['wallet', 'rotate', '--name', key], 2, 'usage', 'has the form of a key'],
    ];
    for (const [argv, exit, rule, says, options] of cases) {
      const ran = await cli(argv, options);
      const f = refused(ran, exit, rule);
      expect(f.why, argv.join(' ')).toContain(says);
      expect(ran.text, argv.join(' ')).not.toContain(key);
      // Not the scrub's doing: the refusal never held the value.
      expect(f.why, argv.join(' ')).not.toContain('the value given to');
      expect(f.why, argv.join(' ')).not.toContain('the argument given');
    }

    // A long path to a file that exists is a file's name, not a key: the refusal names it.
    const notes = join(root, 'a-file-with-a-long-enough-name.txt');
    writeFileSync(notes, 'not a key', { mode: 0o600 });
    expect(refused(await cli(['wallet', 'import', '--file', notes]), 2, 'usage').why).toContain(
      notes,
    );
  }, 60_000);

  it('the last guard replaces a long value a refusal would repeat, in every form, and keeps what may stay', () => {
    const key = base58Encode(new Uint8Array(randomBytes(64)));
    const given = [{ value: `@${key}`, label: 'the value given to --expect' }];
    const text = `a ${key} b "${key}" c ${join(root, key)} d "@${key}"`;
    const out = scrubbed(text, given, root);
    expect(out).not.toContain(key);
    expect(out).toBe(
      'a the value given to --expect b the value given to --expect c the value given to ' +
        '--expect d the value given to --expect',
    );
    const notes = join(root, 'a-file-with-a-long-enough-name.txt');
    writeFileSync(notes, 'x');
    const custom = 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z';
    const kept = [
      { value: 'short', label: 'x' },
      { value: 'https://pub.example/a-long-enough-path-to-pass', label: 'x' },
      { value: notes, label: 'x' },
      { value: custom, label: 'x' },
      { value: SOLANA_MAINNET, label: 'x' },
    ];
    const plain = `short https://pub.example/a-long-enough-path-to-pass ${notes} ${custom} ${SOLANA_MAINNET}`;
    expect(scrubbed(plain, kept, root)).toBe(plain);
    const chainShaped = [{ value: `solana:${key}`, label: 'the value given to --chain' }];
    expect(scrubbed(`not on solana:${key}`, chainShaped, root)).toBe(
      'not on the value given to --chain',
    );
  });
});
