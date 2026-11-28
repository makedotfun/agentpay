import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { fromViemAccount } from '@agentpay/sdk';
import { FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  numberToHex,
  parseAbi,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentpayMcpOptions, createAgentpayMcpServer } from './server.ts';

// retire: 'Wallets' — the MCP's own Wallets class and its `.key` files are gone:
// the vault's tests hold its rules (owner-only files, names that cannot leave the directory, an
// unreadable file named, never skipped), and the cases below prove them through the tools.

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

let root: string;
let home: string;
let wallets: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-wallets-'));
  home = join(root, 'agentpay');
  wallets = join(home, 'wallets');
  mkdirSync(join(root, 'user'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The file unlock tier and a temp HOME: no test reaches the OS keychain or the developer's files. */
function envOf(extra: Record<string, string> = {}): Record<string, string> {
  return { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file', ...extra };
}

async function connect(options: AgentpayMcpOptions = {}): Promise<Client> {
  const server = createAgentpayMcpServer({ env: envOf(), ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'wallets.test', version: '0.0.0' });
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

/** A tool error whose body is the contract's failure object, with this exit and rule. */
function refused(answer: { isError: boolean; body: Answer }, exit: number, rule: string) {
  expect(answer.isError, JSON.stringify(answer.body)).toBe(true);
  const failure = FailureAnswerSchema.parse(answer.body);
  expect(failure.exit, failure.why).toBe(exit);
  expect(failure.rule, failure.why).toBe(rule);
  return failure;
}

/** A `<name>.key` as the MCP server's `Wallets.create` wrote it before the vault: hex, 0600. */
function legacyKey(name: string, key: Hex): string {
  mkdirSync(wallets, { recursive: true, mode: 0o700 });
  const file = join(wallets, `${name}.key`);
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return file;
}

describe('wallet tools over the vault', () => {
  it('creates a first Base wallet sealed in the vault, in use, so a key-less server pays from it later', async () => {
    const client = await connect();

    const created = await call(client, 'agentpay_wallet_create', { name: 'main' });

    expect(created.isError).toBe(false);
    expect(created.body).toEqual({
      ok: true,
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
      wallet: 'main',
      chain: 'eip155:8453',
      tier: 'encrypted-file',
      family: 'evm',
      in_use: true,
    });
    const vaultFile = join(wallets, 'main.vault.json');
    expect(statSync(wallets).mode & 0o777).toBe(0o700);
    expect(statSync(vaultFile).mode & 0o777).toBe(0o600);
    expect(existsSync(join(wallets, 'main.key'))).toBe(false);
    expect(created.text).not.toMatch(/[0-9a-fA-F]{64}/);

    // A new process, the same AGENTPAY_HOME: the wallet is still the one in use.
    const listed = await call(await connect(), 'agentpay_wallet_list');
    expect(listed.isError).toBe(false);
    expect(listed.body.payer).toEqual({
      source: 'wallet',
      wallet: 'main',
      address: created.body.address,
      tier: 'encrypted-file',
    });
    expect(listed.body.wallets).toEqual([
      {
        name: 'main',
        family: 'evm',
        address: created.body.address,
        unlock: 'file',
        created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        retired: null,
        in_use: true,
      },
    ]);
    expect(listed.body.dir).toBe(wallets);
    expect(listed.body.install_id).toBeUndefined();
  });

  it('creates a Solana wallet with chain: solana, in use for Solana, the Base payer left alone', async () => {
    const client = await connect();
    const base = await call(client, 'agentpay_wallet_create', { name: 'main' });

    const solana = await call(client, 'agentpay_wallet_create', { name: 'sol', chain: 'solana' });

    expect(solana.body).toEqual({
      ok: true,
      address: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
      wallet: 'sol',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
      family: 'solana',
      in_use: true,
    });
    const listed = await call(client, 'agentpay_wallet_list');
    expect(listed.body.payer.address).toBe(base.body.address);
    expect(listed.body.wallets.map((w: Answer) => [w.name, w.family, w.in_use])).toEqual([
      ['main', 'evm', true],
      ['sol', 'solana', true],
    ]);
    expect(readFileSync(join(wallets, 'active.solana'), 'utf8').trim()).toBe('sol');
  });

  it('keeps the first wallet in use until agentpay_wallet_use switches, here and in later sessions', async () => {
    const client = await connect();
    const first = await call(client, 'agentpay_wallet_create', { name: 'first' });
    const second = await call(client, 'agentpay_wallet_create', { name: 'second' });
    expect(second.body.in_use).toBe(false);

    const used = await call(client, 'agentpay_wallet_use', { name: 'second' });

    expect(used.body).toEqual({
      ok: true,
      wallet: 'second',
      family: 'evm',
      address: second.body.address,
    });
    const listed = await call(client, 'agentpay_wallet_list');
    expect(listed.body.payer.address).toBe(second.body.address);
    expect(listed.body.wallets.map((w: Answer) => [w.name, w.in_use])).toEqual([
      ['first', false],
      ['second', true],
    ]);
    expect(first.body.address).not.toBe(second.body.address);
    const later = await call(await connect(), 'agentpay_wallet_list');
    expect(later.body.payer.wallet).toBe('second');
  });

  it('creates and switches with use: true', async () => {
    const client = await connect();
    await call(client, 'agentpay_wallet_create', { name: 'first' });

    const second = await call(client, 'agentpay_wallet_create', { name: 'second', use: true });

    expect(second.body.in_use).toBe(true);
    expect((await call(client, 'agentpay_wallet_list')).body.payer.wallet).toBe('second');
  });

  it('refuses a name already taken and one that does not exist, as the contract answers', async () => {
    const client = await connect();
    const first = await call(client, 'agentpay_wallet_create', { name: 'main' });

    const again = await call(client, 'agentpay_wallet_create', { name: 'main' });
    const missing = await call(client, 'agentpay_wallet_use', { name: 'nope' });

    expect(refused(again, 2, 'usage').why).toContain('already');
    refused(missing, 3, 'no_wallet');
    expect((await call(client, 'agentpay_wallet_list')).body.payer.address).toBe(
      first.body.address,
    );
  });

  it('refuses a path-like name by schema', async () => {
    const client = await connect();

    const result = (await client.callTool({
      name: 'agentpay_wallet_create',
      arguments: { name: '../../etc/key' },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(existsSync(wallets) ? readdirSync(wallets) : []).toEqual([]);
  });

  it('names a vault file group or other can read in its refusal, never skips it', async () => {
    const client = await connect();
    await call(client, 'agentpay_wallet_create', { name: 'good' });
    await call(client, 'agentpay_wallet_create', { name: 'bad' });
    const bad = join(wallets, 'bad.vault.json');
    chmodSync(bad, 0o644);

    const listed = await call(client, 'agentpay_wallet_list');

    const failure = refused(listed, 1, 'internal');
    expect(failure.why).toContain(bad);
    expect(failure.why).toContain('chmod 600');
  });

  it('lets AGENTPAY_KEY_FILE take precedence, as tier plain-file: create stays out of use, switching is refused', async () => {
    const file = join(root, 'payer.key');
    const key = generatePrivateKey();
    writeFileSync(file, key, { mode: 0o600 });
    const client = await connect({ env: envOf({ AGENTPAY_KEY_FILE: file }) });

    const created = await call(client, 'agentpay_wallet_create', { name: 'spare' });
    const forced = await call(client, 'agentpay_wallet_create', { name: 'other', use: true });
    const switched = await call(client, 'agentpay_wallet_use', { name: 'spare' });
    const listed = await call(client, 'agentpay_wallet_list');

    expect(created.body).toMatchObject({ ok: true, in_use: false, pinned_by: 'AGENTPAY_KEY_FILE' });
    expect(refused(forced, 2, 'usage').why).toContain('AGENTPAY_KEY_FILE');
    refused(switched, 2, 'usage');
    expect(listed.body.payer).toEqual({
      source: 'AGENTPAY_KEY_FILE',
      address: privateKeyToAccount(key).address,
      tier: 'plain-file',
    });
    expect(listed.body.wallets.map((w: Answer) => w.name)).toEqual(['spare']);
  });

  it('switches the Solana wallet while AGENTPAY_KEY_FILE pins the Base payer', async () => {
    const file = join(root, 'payer.key');
    writeFileSync(file, generatePrivateKey(), { mode: 0o600 });
    const client = await connect({ env: envOf({ AGENTPAY_KEY_FILE: file }) });
    await call(client, 'agentpay_wallet_create', { name: 'one', chain: 'solana' });
    const two = await call(client, 'agentpay_wallet_create', { name: 'two', chain: 'solana' });

    const used = await call(client, 'agentpay_wallet_use', { name: two.body.address });

    expect(used.body).toEqual({
      ok: true,
      wallet: 'two',
      family: 'solana',
      address: two.body.address,
    });
  });

  it('seals a .key an earlier version wrote, keeps it, and says so beside what Base needs', async () => {
    const key = generatePrivateKey();
    const file = legacyKey('kept', key);
    const client = await connect();

    const status = await call(client, 'agentpay_status');

    // The plaintext copy is the owner's to know of, even with Base not set up.
    expect(status.isError).toBe(false);
    expect(status.body.base.error.code).toBe('CONFIG');
    expect(status.body.base.error.message).toContain('agentpay_wallet_use one of kept');
    expect(status.body.keyCopies).toEqual([
      expect.objectContaining({
        wallet: 'kept',
        address: privateKeyToAccount(key).address,
        sealed: join(wallets, 'kept.vault.json'),
        plaintext: file,
        unread: null,
      }),
    ]);
    expect(status.body.keyCopies[0].says).toContain('agentpay wallet retire-source --name kept');
    expect(status.text).not.toContain(key.slice(2));
    expect(existsSync(file)).toBe(true);
    expect(statSync(join(wallets, 'kept.vault.json')).mode & 0o777).toBe(0o600);
    const listed = await call(client, 'agentpay_wallet_list');
    expect(listed.body.wallets).toEqual([
      expect.objectContaining({
        name: 'kept',
        family: 'evm',
        address: privateKeyToAccount(key).address,
        in_use: false,
      }),
    ]);
    expect(listed.text).not.toContain(key.slice(2));
  });

  it('refuses to switch away from an injected signer', async () => {
    const signer = fromViemAccount(privateKeyToAccount(generatePrivateKey()));
    const client = await connect({ signer });
    const created = await call(client, 'agentpay_wallet_create', { name: 'main' });

    const switched = await call(client, 'agentpay_wallet_use', { name: 'main' });
    const listed = await call(client, 'agentpay_wallet_list');

    expect(created.body).toMatchObject({ in_use: false, pinned_by: 'signer' });
    refused(switched, 2, 'usage');
    expect(listed.body.payer).toEqual({ source: 'signer', address: signer.address });
  });

  it('keeps one daily budget across vault wallets, so switching never starts a fresh one', async () => {
    const env = envOf({
      AGENTPAY_BUDGET_PER_CALL: '1',
      AGENTPAY_BUDGET_PER_DAY: '2',
      AGENTPAY_BASE_RPC_URL: 'http://rpc.test',
    });
    const setup = await connect({ env });
    await call(setup, 'agentpay_wallet_create', { name: 'first' });
    await call(setup, 'agentpay_wallet_create', { name: 'second' });
    // Today's budget, spent: the one spends file every vault wallet (and Solana) shares.
    writeFileSync(
      join(wallets, 'mcp-spend.json'),
      JSON.stringify({ v: 1, spends: [{ paymentId: 'spent', amount: '2000000', at: Date.now() }] }),
      { mode: 0o600 },
    );
    const client = await connect({ env });
    const pay = { payee: 'https://seller.test', amount: '0.5' };

    const before = await call(client, 'agentpay_pay', pay);
    await call(client, 'agentpay_wallet_use', { name: 'second' });
    const after = await call(client, 'agentpay_pay', pay);
    const restarted = await call(await connect({ env }), 'agentpay_pay', pay);

    expect(before.body.error.code).toBe('BUDGET_EXCEEDED');
    expect(after.body.error.code).toBe('BUDGET_EXCEEDED');
    expect(restarted.body.error.code).toBe('BUDGET_EXCEEDED');
  });

  it('pays from a .key an earlier version wrote: sealed on the first run, the same address paying', async () => {
    const key = generatePrivateKey();
    const payer = privateKeyToAccount(key).address;
    const file = legacyKey('main', key);
    writeFileSync(join(wallets, 'active'), 'main\n', { mode: 0o600 });
    const payee = x402Payee();
    const client = await connect({
      env: envOf({
        AGENTPAY_BASE_RPC_URL: 'http://rpc.test',
        AGENTPAY_BUDGET_PER_CALL: '0.05',
        AGENTPAY_BUDGET_PER_DAY: '0.25',
      }),
      client: baseChain(payer),
      fetch: payee.fetch,
    });

    const fetched = await call(client, 'agentpay_fetch', {
      url: PAYEE_URL,
      method: 'GET',
      maxPrice: '0.05',
    });

    expect(fetched.isError, fetched.text).toBe(false);
    expect(fetched.body).toMatchObject({
      status: 200,
      paid: [{ scheme: 'exact', amount: '0.01' }],
    });
    expect(payee.signatures).toHaveLength(1);
    const authorization = JSON.parse(
      Buffer.from(payee.signatures[0] ?? '', 'base64').toString('utf8'),
    ).payload.authorization;
    expect(getAddress(authorization.from)).toBe(payer);
    // Sealed and kept: the owner retires it at a terminal.
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(wallets, 'main.vault.json'))).toBe(true);
    const listed = await call(client, 'agentpay_wallet_list');
    expect(listed.body.payer).toEqual({
      source: 'wallet',
      wallet: 'main',
      address: payer,
      tier: 'encrypted-file',
    });
    // The payment counted in the one window of the vault's wallets.
    const spends = JSON.parse(readFileSync(join(wallets, 'mcp-spend.json'), 'utf8'));
    expect(spends.spends.map((spend: Answer) => spend.amount)).toEqual(['10000']);
  });
});

const PAYEE_URL = 'http://payee.test/v1/echo';
const RECEIVER: Address = getAddress('0x00000000000000000000000000000000000000b0');
const USDC_ABI = [
  ...erc20Abi,
  ...parseAbi(['function isBlacklisted(address account) view returns (bool)']),
];

/** Base as an exact USDC payment reads it: the chain id, a plain EOA, the payer's USDC. */
function baseChain(payer: Address) {
  return createClient({
    transport: custom(
      {
        async request({ method, params }) {
          switch (method) {
            case 'eth_chainId':
              return numberToHex(8453);
            case 'eth_getCode':
              return '0x';
            case 'eth_call': {
              const { to, data } = (params as [{ to: Address; data: Hex }])[0];
              if (!isAddressEqual(to, ADDR.USDC)) throw new Error(`unexpected eth_call to ${to}`);
              const call = decodeFunctionData({ abi: USDC_ABI, data });
              if (call.functionName === 'isBlacklisted') {
                return encodeFunctionResult({
                  abi: USDC_ABI,
                  functionName: 'isBlacklisted',
                  result: false,
                });
              }
              if (call.functionName === 'balanceOf' && isAddressEqual(call.args[0], payer)) {
                return encodeFunctionResult({
                  abi: erc20Abi,
                  functionName: 'balanceOf',
                  result: 1_000_000n,
                });
              }
              throw new Error(`unexpected ${call.functionName}`);
            }
          }
          throw new Error(`unexpected RPC ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
}

/** A payee that answers 402 with one exact accept until a PAYMENT-SIGNATURE arrives, then 200. */
function x402Payee() {
  const signatures: string[] = [];
  const required = {
    x402Version: 2,
    resource: { url: PAYEE_URL, description: 'echo', mimeType: 'application/json' },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: ADDR.USDC,
        amount: '10000',
        payTo: RECEIVER,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
      },
    ],
  };
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const signature = request.headers.get('payment-signature');
    if (signature === null) {
      return new Response('{}', {
        status: 402,
        headers: {
          'payment-required': Buffer.from(JSON.stringify(required)).toString('base64'),
        },
      });
    }
    signatures.push(signature);
    return Response.json({ echo: true });
  };
  return { fetch: fetch as typeof globalThis.fetch, signatures };
}
