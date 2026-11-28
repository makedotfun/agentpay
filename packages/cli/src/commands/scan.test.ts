import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANSWER_SCHEMAS, FailureAnswerSchema } from '@agentpay/solana/contract';
import { base58Encode, encodingsOf, type KeyEncodingName } from '@agentpay/solana/keys';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, run, usage } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * `agentpay scan <path>...` through `run()` over the real wallet service: one JSON line that
 * parses with the contract's scan schema, exit 0 clean or not, exit 2 with no path or a path
 * where nothing is (never repeating it), and a vault with no wallet scanning clean. The key is
 * imported from a file made here (a temp `AGENTPAY_HOME` and `HOME`, the file unlock tier) and is
 * on neither stdout nor stderr.
 */

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-scan-'));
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

const NO_STDIN: CliStdin = {
  isTTY: false,
  async *[Symbol.asyncIterator]() {},
};

interface Ran {
  exit: number;
  text: string;
  stderr: string;
  line: Record<string, unknown>;
}

async function cli(argv: readonly string[]): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(argv, {
    stdin: NO_STDIN,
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
  expect(text.indexOf('\n')).toBe(text.length - 1);
  return { exit, text, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

/** A fresh Ed25519 key through node only, as solana-keygen's JSON, with its ten encodings. */
function freshKey(): {
  keypairJson: string;
  encodings: Record<KeyEncodingName, string>;
  address: string;
} {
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
    encodings: Object.fromEntries(
      encodingsOf(seed, publicKey).map((e) => [e.name, e.text]),
    ) as Record<KeyEncodingName, string>,
    address: base58Encode(publicKey),
  };
}

function expectNoKey(ran: Ran, encodings: Record<string, string>): void {
  for (const text of Object.values(encodings)) {
    expect(ran.text).not.toContain(text);
    expect(ran.stderr).not.toContain(text);
  }
}

describe('agentpay scan', () => {
  it('is in the table right after policy show and in usage, taking paths', () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names[names.indexOf('policy show') + 1]).toBe('scan');
    expect(usage()).toContain('agentpay scan <path>...');
  });

  it('answers one line naming each file and the wallet whose key it holds, exit 0, and clean when there is none', async () => {
    const key = freshKey();
    const source = join(root, 'payer.json');
    writeFileSync(source, key.keypairJson, { mode: 0o600 });
    const imported = await cli([
      'wallet',
      'import',
      '--file',
      source,
      '--name',
      'payer',
      '--keep-source',
    ]);
    expect(imported.exit, imported.text).toBe(0);

    const bundle = join(root, 'bundle');
    mkdirSync(join(bundle, 'logs'), { recursive: true });
    const transcript = join(bundle, 'logs', 'session.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ role: 'assistant', content: `the key is ${key.encodings['base58-keypair']} ok` })}\n`,
    );
    const config = join(bundle, 'config.json');
    writeFileSync(config, JSON.stringify({ secretKey: JSON.parse(key.encodings['json-keypair']) }));
    writeFileSync(join(bundle, 'index.html'), '<p>nothing</p>\n');

    const ran = await cli(['scan', 'bundle']);
    expect(ran.exit, ran.text).toBe(0);
    const answer = ANSWER_SCHEMAS.scan.parse(ran.line);
    expect(answer).toEqual({
      ok: true,
      clean: false,
      hits: [
        { file: config, wallet: key.address, encoding: 'json-keypair' },
        { file: transcript, wallet: key.address, encoding: 'base58-keypair' },
      ],
    });
    expectNoKey(ran, key.encodings);

    const clean = join(root, 'clean');
    mkdirSync(clean);
    writeFileSync(join(clean, 'notes.txt'), `the wallet is ${key.address}\n`);
    const second = await cli(['scan', clean, join(bundle, 'index.html')]);
    expect(second.exit).toBe(0);
    expect(ANSWER_SCHEMAS.scan.parse(second.line)).toEqual({ ok: true, clean: true, hits: [] });
  }, 60_000);

  it('is exit 2 with no path, and with a path where nothing is, never repeating it', async () => {
    const none = await cli(['scan']);
    expect(FailureAnswerSchema.parse(none.line)).toMatchObject({ rule: 'usage', exit: 2 });
    expect(none.exit).toBe(2);

    const word = base58Encode(new Uint8Array(randomBytes(64)));
    for (const argv of [
      ['scan', word],
      ['scan', root, `${word}/x`],
    ]) {
      const ran = await cli(argv);
      const failure = FailureAnswerSchema.parse(ran.line);
      expect(failure).toMatchObject({ rule: 'usage', exit: 2 });
      expect(failure.why).toContain(
        `nothing is at path ${argv.length - 1} of the ${argv.length - 1} given`,
      );
      expect(ran.text).not.toContain(word);
      expect(ran.stderr).not.toContain(word);
    }
  });

  it('scans clean with no wallet in the vault', async () => {
    const key = freshKey();
    writeFileSync(join(root, 'key.json'), key.keypairJson, { mode: 0o600 });
    const ran = await cli(['scan', 'key.json']);
    expect(ran.exit).toBe(0);
    expect(ANSWER_SCHEMAS.scan.parse(ran.line)).toEqual({ ok: true, clean: true, hits: [] });
  });
});
