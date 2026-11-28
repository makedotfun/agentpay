import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { SOLANA_MAINNET, USDC_MINT_MAINNET } from '@agentpay/solana/contract';
import {
  type FixtureKeyOptions,
  type FixtureKeys,
  fixtureChain,
  fixtureKeys,
  freshBlockhash,
} from '@agentpay/solana/fixtures';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type Address, createClient, custom, getAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentpayMcpOptions, createAgentpayMcpServer } from './server.ts';

/**
 * agentpay_fetch builds its Base half lazily: the Base chain is read only once a 402 offers Base.
 * With a Base payer, a Base RPC and the operator's budget all configured but the Base RPC down, a
 * 402 that offers only Solana is paid all the same and Base is asked nothing; a 402 that offers
 * Base still answers the chain's failure, naming the Base RPC. The Solana chain is a JSON-RPC fake
 * over a fixture's accounts, Base a viem transport that fails every request; nothing reaches a
 * network, and every key is made here, on the file tier.
 */

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

const RPC_URL = 'http://solana-rpc.test';
const ORIGIN = 'https://payee.test';
const SOLANA_PATH = '/v1/report';
const BASE_PATH = '/v1/echo';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const PRICE = 1_500_000n; // 1.5 USDC on Solana
const RECEIVER: Address = getAddress('0x00000000000000000000000000000000000000b0');

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-mcp-lazy-base-'));
  mkdirSync(join(root, 'user'));
  // The file unlock tier and a temp HOME: never the OS keychain or the developer's own files.
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: RPC_URL,
    AGENTPAY_TELEMETRY: '0',
    // Base is configured in full: an RPC, the operator's budget, and (below) an EVM wallet.
    AGENTPAY_BASE_RPC_URL: 'http://base-rpc.test',
    AGENTPAY_BUDGET_PER_CALL: '2',
    AGENTPAY_BUDGET_PER_DAY: '10',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(options: AgentpayMcpOptions): Promise<Client> {
  const server = createAgentpayMcpServer({ env, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'pay-lazy-base.test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return {
    isError: result.isError === true,
    body: JSON.parse(result.content[0]?.text ?? '') as Answer,
  };
}

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64');
const decoded = (header: string): Answer => JSON.parse(Buffer.from(header, 'base64').toString());

// ---------------------------------------------------------------------------------------------
// Solana: the chain as JSON-RPC, and the payee's accept

/** A Solana RPC over a fixture's chain: its accounts, and one blockhash still valid. */
function solanaRpc(accounts: Readonly<Record<string, AccountOwnerInfo>>, blockhash: string) {
  const methods: string[] = [];
  const handle = async (body: string): Promise<Response> => {
    const request = JSON.parse(body) as { id: unknown; method: string; params?: unknown[] };
    methods.push(request.method);
    const context = { slot: 1 };
    const first = request.params?.[0];
    let answer: Record<string, unknown>;
    switch (request.method) {
      case 'getGenesisHash':
        answer = { result: MAINNET_GENESIS };
        break;
      case 'getLatestBlockhash':
        answer = { result: { context, value: { blockhash, lastValidBlockHeight: 1_000 } } };
        break;
      case 'isBlockhashValid':
        answer = { result: { context, value: first === blockhash } };
        break;
      case 'getBlockHeight':
        answer = { result: 900 };
        break;
      case 'getSignatureStatuses':
        answer = { result: { context, value: (first as string[]).map(() => null) } };
        break;
      case 'getMultipleAccounts':
        answer = {
          result: { context, value: (first as string[]).map((a) => accountJson(accounts[a])) },
        };
        break;
      case 'getBalance':
        answer = { result: { context, value: Number(accounts[first as string]?.lamports ?? 0n) } };
        break;
      case 'getTokenAccountBalance': {
        const token = accounts[first as string]?.token;
        answer =
          token === undefined
            ? { error: { code: -32602, message: 'Invalid param: could not find account' } }
            : {
                result: {
                  context,
                  value: { amount: token.amount.toString(), decimals: 6, uiAmountString: '0' },
                },
              };
        break;
      }
      default:
        answer = { error: { code: -32601, message: `${request.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, ...answer });
  };
  return { handle, methods };
}

/** An account as `getMultipleAccounts` answers it with `jsonParsed`. */
function accountJson(info: AccountOwnerInfo | undefined): unknown {
  if (info === undefined) return null;
  const base = {
    owner: info.programOwner,
    lamports: Number(info.lamports),
    executable: false,
    rentEpoch: 0,
    space: info.token === undefined ? 0 : 165,
  };
  const token = info.token;
  if (token === undefined) return { ...base, data: ['', 'base64'] };
  return {
    ...base,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner: token.owner,
          mint: token.mint,
          state: 'initialized',
          isNative: false,
          tokenAmount: { amount: token.amount.toString(), decimals: 6, uiAmountString: '0' },
        },
      },
    },
  };
}

/** The payee's x402 `exact` accept on Solana mainnet, sponsored by the fixture's sponsor. */
function solanaAccept(keys: FixtureKeys) {
  return {
    scheme: 'exact',
    network: SOLANA_MAINNET,
    asset: USDC_MINT_MAINNET,
    amount: PRICE.toString(),
    payTo: keys.payee,
    maxTimeoutSeconds: 60,
    extra: { feePayer: keys.sponsor },
  };
}

/**
 * The payee at ORIGIN, the Solana RPC at RPC_URL: one fetch, as the server takes it. A path's
 * request without a PAYMENT-SIGNATURE is answered 402 with its accepts; with one, 200.
 */
function world(routes: Record<string, () => unknown[]>, rpc?: ReturnType<typeof solanaRpc>) {
  const signatures: string[] = [];
  const fetch = vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith(RPC_URL)) {
      if (rpc === undefined) throw new Error('no Solana RPC in this test');
      return rpc.handle(await request.text());
    }
    const { pathname } = new URL(request.url);
    const accepts = routes[pathname];
    if (accepts === undefined) throw new Error(`unexpected request to ${request.url}`);
    const header = request.headers.get('payment-signature');
    if (header === null) {
      return new Response('{}', {
        status: 402,
        headers: {
          'payment-required': base64({
            x402Version: 2,
            resource: { url: request.url, description: 'paid', mimeType: 'application/json' },
            accepts: accepts(),
          }),
        },
      });
    }
    signatures.push(header);
    const payload = decoded(header);
    const settled = {
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: payload.accepted.network,
      ...(payload.accepted.scheme === 'batch-settlement'
        ? { extra: { chargedAmount: payload.accepted.amount } }
        : {}),
    };
    return new Response(JSON.stringify({ paid: pathname }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'payment-response': base64(settled) },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, signatures };
}

/** A Solana wallet made through the tool, its fixture keys, a policy pinning ORIGIN, and its chain. */
async function solanaWallet(client: Client, policy: Record<string, unknown> = {}) {
  const made = await call(client, 'agentpay_wallet_create', { name: 'sol', chain: 'solana' });
  expect(made.body).toMatchObject({ ok: true, wallet: 'sol' });
  const keys = await fixtureKeys({
    wallet: made.body.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  writeFileSync(
    join(env.AGENTPAY_HOME as string, 'policy.json'),
    JSON.stringify({
      v: 1,
      x402: {
        origins: [
          { origin: ORIGIN, network: SOLANA_MAINNET, pay_to: keys.payee, fee_payer: keys.sponsor },
        ],
      },
      ...policy,
    }),
    { mode: 0o600 },
  );
  const blockhash = freshBlockhash();
  const state = await fixtureChain(keys);
  return { keys, rpc: solanaRpc(state.accounts ?? {}, blockhash) };
}

/** An x402 `exact` accept on Base, which only a Base payer can take. */
const BASE_EXACT = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: '10000',
  payTo: RECEIVER,
  maxTimeoutSeconds: 60,
  extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
};

/** A Base RPC that is down: every request fails, and each method asked is recorded. */
function baseDown() {
  const asked: string[] = [];
  const client = createClient({
    transport: custom(
      {
        async request({ method }) {
          asked.push(method);
          throw new Error('connect ECONNREFUSED base-rpc.test');
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, asked };
}

describe('agentpay_fetch with the Base RPC down', () => {
  it('pays a 402 that offers only Solana, and asks Base nothing', async () => {
    const base = baseDown();
    let site = world({});
    const client = await connect({
      client: base.client,
      fetch: (input, init) => site.fetch(input, init),
    });
    const evm = await call(client, 'agentpay_wallet_create', { name: 'evm', chain: 'base' });
    expect(evm.body).toMatchObject({ ok: true, in_use: true });
    const { keys, rpc } = await solanaWallet(client);
    site = world({ [SOLANA_PATH]: () => [solanaAccept(keys)] }, rpc);

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${SOLANA_PATH}`,
      method: 'GET',
      maxPrice: '2',
    });

    expect(fetched.isError, JSON.stringify(fetched.body)).toBe(false);
    expect(fetched.body).toMatchObject({
      status: 200,
      paid: [{ scheme: 'exact', network: SOLANA_MAINNET, amount: '1.5' }],
    });
    expect(site.signatures).toHaveLength(1);
    expect(base.asked).toEqual([]);
  });

  it('a 402 that offers Base reads the chain then, and answers its failure naming the Base RPC', async () => {
    const base = baseDown();
    let site = world({});
    const client = await connect({
      client: base.client,
      fetch: (input, init) => site.fetch(input, init),
    });
    await call(client, 'agentpay_wallet_create', { name: 'evm', chain: 'base' });
    const { rpc } = await solanaWallet(client);
    site = world({ [BASE_PATH]: () => [BASE_EXACT] }, rpc);

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${BASE_PATH}`,
      method: 'GET',
      maxPrice: '0.05',
    });

    expect(fetched.isError).toBe(true);
    expect(fetched.body).toMatchObject({ ok: false, rule: 'chain_read_failed' });
    expect(fetched.body.why).toContain('AGENTPAY_BASE_RPC_URL');
    expect(base.asked).toContain('eth_chainId');
    expect(site.signatures).toEqual([]);
  });
});
