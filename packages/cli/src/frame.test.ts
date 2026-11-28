import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  STDIN_MAX_BYTES,
} from '@agentpay/solana/contract';
import { base58Encode } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, run } from './cli.ts';
import { type CliIo, type CliStdin, frame, INTERNAL, readStdin, settle } from './frame.ts';

/**
 * The frame through `run()`: one JSON line on stdout for every argv, the exit it names, argv the
 * verb does not take refused with exit 2 (never repeating a value), stdin read whole under its
 * cap and refused from a terminal, and anything thrown answered as exit 1 with no detail. Every
 * home is a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier.
 */

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-frame-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: 'http://127.0.0.1:43601',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh key-shaped word (base58 of 64 random bytes), made for this run and never a key. */
function keyShaped(): string {
  return base58Encode(new Uint8Array(randomBytes(64)));
}

/** stdin holding `chunks`; `state.reads` counts how often it was iterated. */
function stdinOf(chunks: readonly (Uint8Array | string)[], isTTY = false) {
  const state = { reads: 0 };
  const stdin: CliStdin = {
    isTTY,
    async *[Symbol.asyncIterator]() {
      state.reads++;
      yield* chunks;
    },
  };
  return { stdin, state };
}

interface Ran {
  exit: number;
  /** Every stdout write, in order. */
  writes: string[];
  stderr: string;
  line: Record<string, unknown>;
}

async function cli(
  argv: readonly string[],
  stdin: CliStdin = stdinOf([]).stdin,
  overrides: Partial<CliIo> = {},
): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(argv, {
    stdin,
    stdout: (text) => {
      writes.push(text);
    },
    stderr: (text) => {
      stderr += text;
    },
    env,
    cwd: root,
    service: {
      userHome: join(root, 'user'),
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch: async () => {
        throw new Error('no network in these tests');
      },
    },
    ...overrides,
  });
  expect(writes, 'exactly one stdout write').toHaveLength(1);
  const text = writes[0] ?? '';
  expect(text.endsWith('\n')).toBe(true);
  expect(text.indexOf('\n')).toBe(text.length - 1);
  return { exit, writes, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

function refused(ran: Ran, exit: number, rule: string): FailureAnswer {
  const failure = FailureAnswerSchema.parse(ran.line);
  expect(failure.rule, failure.why).toBe(rule);
  expect(failure.exit).toBe(exit);
  expect(ran.exit).toBe(exit);
  return failure;
}

describe('the verb', () => {
  it('is exit 2 unknown_verb when absent, unknown, or a group without its verb', async () => {
    expect(refused(await cli([]), 2, 'unknown_verb').why).toContain('address, sign-message');
    refused(await cli(['frobnicate']), 2, 'unknown_verb');
    expect(refused(await cli(['wallet']), 2, 'unknown_verb').why).toContain('new, import');
    expect(refused(await cli(['rails']), 2, 'unknown_verb').why).toContain('add, list, remove');
    expect(refused(await cli(['policy', 'payout']), 2, 'unknown_verb').why).toBe(
      'policy payout needs a verb: add, remove',
    );
    expect(refused(await cli(['policy', 'payout', 'list']), 2, 'unknown_verb').why).toBe(
      'policy payout list is not a verb: policy payout takes add, remove',
    );
    expect(refused(await cli(['policy', 'frob']), 2, 'unknown_verb').why).toContain(
      'policy takes show, set, payout add, payout remove',
    );
  });

  it('never repeats a word that does not look like a verb', async () => {
    const word = keyShaped();
    expect(refused(await cli([word]), 2, 'unknown_verb').why).not.toContain(word);
    expect(refused(await cli(['wallet', word]), 2, 'unknown_verb').why).not.toContain(word);
  });

  it('serves every verb Make.fun runs, pay and send, and the wallet and rails verbs', () => {
    expect(COMMANDS.map((c) => c.name)).toEqual([
      'address',
      'sign-message',
      'sign-transaction',
      'pay',
      'send',
      'allowance request',
      'allowance show',
      'wallet new',
      'wallet import',
      'wallet discover',
      'wallet list',
      'wallet use',
      'wallet export',
      'wallet retire-source',
      'rails add',
      'rails list',
      'status',
      'policy show',
      'scan',
      'telemetry status',
      'telemetry flush',
      'approvals list',
      'approvals approve',
      'approvals deny',
      'policy set',
      'policy payout add',
      'policy payout remove',
      'wallet rotate',
      'rails remove',
      'signerd',
      'signer install',
    ]);
  });
});

/** A loopback site's origin: a flag or a positional that is refused before anything is fetched. */
const SITE = 'http://127.0.0.1:43617';

describe('flags', () => {
  it('is exit 2 unknown_flag for a flag the verb does not take: address has no --origin', async () => {
    const f = refused(await cli(['address', '--origin', SITE]), 2, 'unknown_flag');
    expect(f.why).toContain('--origin');
    expect(f.why).toContain('--wallet, --chain');
    refused(await cli(['address', '-w', 'solana']), 2, 'unknown_flag');
    refused(await cli(['rails', 'add', SITE, '--accept']), 2, 'unknown_flag');
  });

  it('never repeats the value of an unknown flag or a stray argument', async () => {
    const word = keyShaped();
    for (const argv of [
      ['address', `--key=${word}`],
      ['address', `--${word}`],
      ['address', word],
      ['sign-message', '--chain', 'solana', word],
    ]) {
      const ran = await cli(argv, stdinOf(['x']).stdin);
      expect(ran.exit, argv[0]).toBe(2);
      expect(ran.writes.join('')).not.toContain(word);
      expect(ran.stderr).not.toContain(word);
    }
  });

  it('is exit 2 usage for a flag given twice, a string with no value, a boolean with one', async () => {
    expect(
      refused(await cli(['address', '--chain', 'solana', '--chain', 'solana']), 2, 'usage').why,
    ).toContain('twice');
    expect(refused(await cli(['address', '--wallet']), 2, 'usage').why).toContain('--wallet');
    expect(
      refused(await cli(['address', '--wallet', '--chain', 'solana']), 2, 'usage').why,
    ).toContain('needs a value');
    refused(
      await cli(['sign-message', '--chain', 'solana', '--keep-trailing-newline=yes']),
      2,
      'usage',
    );
  });

  it('is exit 2 usage for a required flag absent, a value outside its set, exclusive flags', async () => {
    const wire = () => stdinOf(['AAAA']).stdin;
    expect(refused(await cli(['sign-message'], wire()), 2, 'usage').why).toContain('--chain');
    expect(refused(await cli(['wallet', 'new']), 2, 'usage').why).toContain('--chain');
    expect(refused(await cli(['wallet', 'import']), 2, 'usage').why).toContain('--file');
    const hex = await cli(['sign-transaction', '--chain', 'solana', '--encoding', 'hex'], wire());
    expect(refused(hex, 2, 'usage').why).toContain('base64, base58');
    const add = await cli(
      ['sign-transaction', '--chain', 'solana', '--allow-add', 'cu-limit,memo'],
      wire(),
    );
    expect(refused(add, 2, 'usage').why).toContain('cu-limit, cu-price, lighthouse');
    const both = await cli(
      [
        'sign-transaction',
        '--chain',
        'solana',
        '--expect',
        '@x.json',
        '--expect-message-sha256',
        'a'.repeat(64),
      ],
      wire(),
    );
    expect(refused(both, 2, 'usage').why).toContain('may not be given together');
    refused(
      await cli(['wallet', 'import', '--file', 'k.json', '--retire-source', '--keep-source']),
      2,
      'usage',
    );
  });

  it('is exit 2 usage for positionals the verb does not take', async () => {
    refused(await cli(['address', 'extra']), 2, 'usage');
    refused(await cli(['rails', 'add']), 2, 'usage');
    refused(await cli(['rails', 'add', SITE, 'http://127.0.0.1:43618']), 2, 'usage');
  });

  it('takes a flag as --name=value', async () => {
    refused(await cli(['address', '--chain=solana']), 3, 'no_wallet');
  });
});

describe('stdin', () => {
  it('is exit 2 stdin_tty for a verb that reads it, without reading', async () => {
    const tty = stdinOf(['text'], true);
    refused(await cli(['sign-message', '--chain', 'solana'], tty.stdin), 2, 'stdin_tty');
    refused(await cli(['sign-transaction', '--chain', 'solana'], tty.stdin), 2, 'stdin_tty');
    expect(tty.state.reads).toBe(0);
  });

  it('is never touched by a verb that reads none, a terminal included', async () => {
    const tty = stdinOf(['text'], true);
    refused(await cli(['address'], tty.stdin), 3, 'no_wallet');
    expect(tty.state.reads).toBe(0);
  });

  it('is exit 2 stdin_too_large past the cap, and reads exactly the cap whole', async () => {
    const half = new Uint8Array(STDIN_MAX_BYTES / 2);
    const over = stdinOf([half, half, new Uint8Array(1)]);
    refused(await cli(['sign-message', '--chain', 'solana'], over.stdin), 2, 'stdin_too_large');

    const whole = await readStdin(stdinOf([half, 'ab', half.subarray(2)]).stdin);
    expect(whole).toBeInstanceOf(Uint8Array);
    const bytes = whole as Uint8Array;
    expect(bytes.byteLength).toBe(STDIN_MAX_BYTES);
    expect(Array.from(bytes.subarray(half.length, half.length + 2))).toEqual([0x61, 0x62]);
  });
});

describe('a throw', () => {
  it('is exit 1 internal, with no message and no stack, in one line', async () => {
    const throwing: CliStdin = {
      // biome-ignore lint/correctness/useYield: it throws before its first chunk
      async *[Symbol.asyncIterator]() {
        throw new Error('boom at /some/path with a stack');
      },
    };
    const ran = await cli(['sign-message', '--chain', 'solana'], throwing);
    expect(ran.line).toEqual({
      ok: false,
      code: 'internal',
      exit: 1,
      rule: 'internal',
      why: 'internal error',
    });
    expect(ran.exit).toBe(1);
    expect(ran.writes[0]).not.toContain('boom');
    expect(ran.writes[0]).not.toContain('/some/path');
    expect(ran.stderr).toBe('');
  });

  it('settles a line that is neither an answer nor the contract failure as internal', () => {
    expect(settle({ ok: false, code: 'usage', exit: 3, rule: 'usage', why: 'x' }).exit).toBe(1);
    expect(settle(undefined).exit).toBe(1);
    expect(settle({ ok: true, n: 1n }).exit).toBe(1);
    expect(settle({ ok: true, address: 'a' })).toEqual({
      text: '{"ok":true,"address":"a"}\n',
      exit: 0,
    });
    expect(JSON.parse(settle(null).text)).toEqual(INTERNAL);
  });

  it('writes once even when stdout throws, and answers the exit', async () => {
    let writes = 0;
    const exit = await frame(
      {
        stdin: stdinOf([]).stdin,
        stdout: () => {
          writes++;
          throw new Error('EPIPE');
        },
        stderr: () => {},
        env,
        cwd: root,
      },
      async () => ({ ok: true }),
    );
    expect(exit).toBe(0);
    expect(writes).toBe(1);
  });
});
