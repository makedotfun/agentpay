import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodingsOf } from '@agentpay/solana/keys';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentpayMcpServer } from './server.ts';

/**
 * On the MCP side, agentpay_wallet_import never retires its source unless the call
 * says `retireSource: true`, whatever the file is called or wherever it sits (a model calls this
 * tool), and no tool retires a plaintext copy later: that is the owner's terminal verb. File tier,
 * temp homes, keys made here.
 */

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-mcp-import-retire-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_TELEMETRY: '0',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const server = createAgentpayMcpServer({
    env,
    fetch: async () => {
      throw new Error('no network in these tests');
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'import-retire.test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const text = result.content[0]?.text ?? '';
  return { isError: result.isError === true, body: JSON.parse(text) as Answer, text };
}

/** A Make.fun kit key file inside a git repository: the case the old default retired. */
function kitKeyInRepo(name: string): { file: string; text: string; secrets: string[] } {
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const encodings = encodingsOf(seed, new Uint8Array(spki.subarray(spki.length - 32)));
  const repo = join(root, name);
  mkdirSync(join(repo, '.git'), { recursive: true });
  const file = join(repo, 'makefun-keypair.json');
  const text = encodings.find((e) => e.name === 'json-keypair')?.text ?? '';
  writeFileSync(file, text, { mode: 0o600 });
  return { file, text, secrets: encodings.map((e) => e.text) };
}

describe('agentpay_wallet_import never retires without the argument', () => {
  it('keeps a makefun-keypair.json in a git repository, and says the plaintext is still there', async () => {
    const client = await connect();
    const kit = kitKeyInRepo('repo');

    const imported = await call(client, 'agentpay_wallet_import', { path: kit.file });

    expect(imported.isError, imported.text).toBe(false);
    expect(imported.body).toMatchObject({ ok: true, source: 'kept', source_path: kit.file });
    expect(imported.body.copies).toContain(`a plaintext copy of this key is still at ${kit.file}`);
    expect(imported.body.copies).toContain('the leak this wallet was made to stop');
    expect(readFileSync(kit.file, 'utf8')).toBe(kit.text);
    for (const secret of kit.secrets) expect(imported.text).not.toContain(secret);

    // `false` keeps it too.
    const second = kitKeyInRepo('other');
    const kept = await call(client, 'agentpay_wallet_import', {
      path: second.file,
      name: 'second',
      retireSource: false,
    });
    expect(kept.body).toMatchObject({ ok: true, source: 'kept' });
    expect(existsSync(second.file)).toBe(true);
  });

  it('retires it only with retireSource: true', async () => {
    const client = await connect();
    const kit = kitKeyInRepo('repo');
    const imported = await call(client, 'agentpay_wallet_import', {
      path: kit.file,
      retireSource: true,
    });
    expect(imported.body).toMatchObject({ ok: true, source: 'retired', source_why: null });
    expect(imported.body.copies).toContain("a backup is the wallet owner's step, at a terminal");
    expect(existsSync(kit.file)).toBe(false);
  });

  it('offers no tool that retires a plaintext copy: that is the owner’s terminal verb', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).filter((n) => /retire|export/.test(n))).toEqual([]);
  });
});
