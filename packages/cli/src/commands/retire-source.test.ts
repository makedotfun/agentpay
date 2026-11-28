import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema } from '@agentpay/solana/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, run } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * `agentpay wallet retire-source --name N` through `run()` over the real wallet service: an
 * existing user's `<name>.key` is sealed on first use and kept, `status` names it,
 * and only the owner at a terminal, typing the address back, removes it. A temp `AGENTPAY_HOME`
 * and `HOME` on the file unlock tier; the key is made here and never printed.
 */

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-retire-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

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

async function cli(argv: readonly string[], stdin: CliStdin = stdinOf('')): Promise<Ran> {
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
      fetch: async () => new Response('', { status: 404 }),
    },
  });
  expect(writes, 'exactly one stdout line').toHaveLength(1);
  const text = writes[0] ?? '';
  return { exit, text, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

function refused(ran: Ran, exit: number, rule: string) {
  const failure = FailureAnswerSchema.parse(ran.line);
  expect(failure.rule, failure.why).toBe(rule);
  expect(ran.exit).toBe(exit);
  return failure;
}

describe('wallet retire-source', () => {
  it('is listed directly after wallet export', () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names[names.indexOf('wallet export') + 1]).toBe('wallet retire-source');
  });

  it('keeps a legacy .key until the owner, at a terminal, types the address back', async () => {
    const wallets = join(env.AGENTPAY_HOME as string, 'wallets');
    mkdirSync(wallets, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const keyPath = join(wallets, 'payer.key');
    const keyText = `0x${key.toString('hex')}\n`;
    writeFileSync(keyPath, keyText, { mode: 0o600 });
    writeFileSync(join(wallets, 'active'), 'payer\n', { mode: 0o600 });
    const secrets = [key.toString('hex'), key.toString('hex').toUpperCase()];

    // First use seals it and keeps it; status says where the plaintext is.
    const status = await cli(['status']);
    expect(status.exit, status.text).toBe(0);
    const copies = status.line.key_copies as Array<Record<string, unknown>>;
    expect(copies).toEqual([expect.objectContaining({ wallet: 'payer', plaintext: keyPath })]);
    const address = String(copies[0]?.address);
    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(String(copies[0]?.says)).toContain('agentpay wallet retire-source --name payer');
    expect(readFileSync(keyPath, 'utf8')).toBe(keyText);

    // No terminal: refused before anything is read.
    const piped = refused(await cli(['wallet', 'retire-source', '--name', 'payer']), 2, 'usage');
    expect(piped.why).toContain('interactive terminal');
    expect(existsSync(keyPath)).toBe(true);

    // A terminal, the wrong address: refused, kept.
    refused(
      await cli(['wallet', 'retire-source', '--name', 'payer'], stdinOf('not it\n', true)),
      2,
      'usage',
    );
    expect(existsSync(keyPath)).toBe(true);

    const ran = await cli(
      ['wallet', 'retire-source', '--name', 'payer'],
      stdinOf(`${address}\n`, true),
    );
    expect(ran.exit, ran.text).toBe(0);
    expect(ran.line).toMatchObject({ ok: true, wallet: 'payer', address, retired: keyPath });
    expect(ran.stderr).toContain(`Type its address (${address})`);
    expect(existsSync(keyPath)).toBe(false);
    for (const secret of secrets) {
      expect(ran.text).not.toContain(secret);
      expect(ran.stderr).not.toContain(secret);
      expect(status.text).not.toContain(secret);
    }

    const after = await cli(['status']);
    const line = (after.line.key_copies as Array<Record<string, unknown>>)[0];
    expect(line).toMatchObject({ wallet: 'payer', plaintext: null });
    expect(String(line?.says)).toContain('no other copy of this key exists');
  }, 60_000);
});
