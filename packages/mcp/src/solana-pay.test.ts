import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { type ChannelSigner, fromViemAccount } from '@agentpay/sdk';
import { SOLANA_MAINNET, USDC_MINT_MAINNET } from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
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
import {
  type Address,
  concat,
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentpayMcpOptions, createAgentpayMcpServer } from './server.ts';

/**
 * agentpay_fetch on the wallet's `pay`, and agentpay_status with the Solana wallet:
 * a Solana `exact` 402 paid from the vault's Solana wallet through the wallet's gate and counted
 * in the one spend window beside a Base payment; a Solana 402 paid with no Base key or RPC at
 * all; status with only a Solana wallet; and a configured AGENTPAY_CHANNEL_DEPOSIT still opening a
 * channel through the tool. The Solana chain is a JSON-RPC fake over a fixture's accounts, Base a
 * viem custom transport; nothing reaches a network, and every key is made here, on the file tier.
 */

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

const RPC_URL = 'http://solana-rpc.test';
const ORIGIN = 'https://payee.test';
const SOLANA_PATH = '/v1/report';
const BASE_PATH = '/v1/echo';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const PRICE = 1_500_000n; // 1.5 USDC on Solana
const BASE_PRICE = '10000'; // 0.01 USDC on Base
const ONE_USDC = 1_000_000n;
const RECEIVER: Address = getAddress('0x00000000000000000000000000000000000000b0');
const AUTHORIZER: Address = getAddress('0x00000000000000000000000000000000000000a1');

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-mcp-solana-pay-'));
  mkdirSync(join(root, 'user'));
  // The file unlock tier and a temp HOME: never the OS keychain or the developer's own files.
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: RPC_URL,
    AGENTPAY_TELEMETRY: '0',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(options: AgentpayMcpOptions): Promise<Client> {
  const server = createAgentpayMcpServer({ env, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'solana-pay.test', version: '0.0.0' });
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

const BASE_EXACT = {
  scheme: 'exact',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: BASE_PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 60,
  extra: { name: 'USD Coin', version: '2', paymentFlow: 'upfront' },
};

const CHANNEL = {
  scheme: 'batch-settlement',
  network: 'eip155:8453',
  asset: ADDR.USDC,
  amount: BASE_PRICE,
  payTo: RECEIVER,
  maxTimeoutSeconds: 300,
  extra: { name: 'USD Coin', version: '2', receiverAuthorizer: AUTHORIZER, withdrawDelay: 86_400 },
};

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

function spendsIn(): { paymentId: string; amount: string }[] {
  const file = join(env.AGENTPAY_HOME as string, 'wallets', 'mcp-spend.json');
  return (
    JSON.parse(readFileSync(file, 'utf8')) as { spends: { paymentId: string; amount: string }[] }
  ).spends;
}

// ---------------------------------------------------------------------------------------------
// Base: the chain as a viem custom transport

const CHANNELS_ABI = parseAbi([
  'function channels(bytes32 channelId) view returns (uint128 balance, uint128 totalClaimed)',
  'function pendingWithdrawals(bytes32 channelId) view returns (uint128 amount, uint40 initiatedAt)',
  'function refundNonce(bytes32 channelId) view returns (uint256)',
]);
const USDC_ABI = [
  ...erc20Abi,
  ...parseAbi(['function isBlacklisted(address account) view returns (bool)']),
];

/** Base as a paying fetch reads it: chain id, code, USDC and WETH, the channels contract. */
function baseChain(usdc: bigint) {
  const calls: string[] = [];
  const client = createClient({
    transport: custom(
      {
        async request({ method, params }) {
          calls.push(method);
          switch (method) {
            case 'eth_chainId':
              return numberToHex(8453);
            case 'eth_getCode':
              return concat(['0xef0100', ADDR.CALIBUR]);
            case 'eth_getTransactionCount':
              return numberToHex(0);
            case 'eth_getBlockByNumber':
              return {
                number: numberToHex(53_746_400),
                hash: `0x${'11'.repeat(32)}`,
                timestamp: numberToHex(Math.floor(Date.now() / 1000)),
                transactions: [],
              };
            case 'eth_call': {
              const { to, data } = (params as [{ to: Address; data: Hex }])[0];
              if (isAddressEqual(to, ADDR.X402_BATCH_SETTLEMENT)) {
                const call = decodeFunctionData({ abi: CHANNELS_ABI, data });
                const result =
                  call.functionName === 'channels'
                    ? [0n, 0n]
                    : call.functionName === 'pendingWithdrawals'
                      ? [0n, 0]
                      : 0n;
                return encodeFunctionResult({
                  abi: CHANNELS_ABI,
                  functionName: call.functionName,
                  result,
                } as Parameters<typeof encodeFunctionResult>[0]);
              }
              if (!isAddressEqual(to, ADDR.USDC) && !isAddressEqual(to, ADDR.WETH)) {
                throw new Error(`unexpected eth_call to ${to}`);
              }
              const call = decodeFunctionData({ abi: USDC_ABI, data });
              if (call.functionName === 'isBlacklisted') {
                return encodeFunctionResult({
                  abi: USDC_ABI,
                  functionName: 'isBlacklisted',
                  result: false,
                });
              }
              if (call.functionName !== 'balanceOf')
                throw new Error(`unexpected ${call.functionName}`);
              return encodeFunctionResult({
                abi: erc20Abi,
                functionName: 'balanceOf',
                result: isAddressEqual(to, ADDR.USDC) ? usdc : 0n,
              });
            }
          }
          throw new Error(`unexpected RPC ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, calls };
}

// ---------------------------------------------------------------------------------------------

describe('agentpay_fetch on the wallet: a Solana 402', () => {
  it('pays with no Base key, Base RPC or budget at all, through the gate, counted once', async () => {
    let site = world({});
    const client = await connect({ fetch: (input, init) => site.fetch(input, init) });
    const { keys, rpc } = await solanaWallet(client);
    site = world({ [SOLANA_PATH]: () => [solanaAccept(keys)] }, rpc);

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${SOLANA_PATH}`,
      method: 'GET',
      maxPrice: '2',
    });

    expect(fetched.isError).toBe(false);
    expect(fetched.body).toMatchObject({
      status: 200,
      statusText: '',
      body: JSON.stringify({ paid: SOLANA_PATH }),
      bodyEncoding: 'utf8',
      paid: [{ scheme: 'exact', network: SOLANA_MAINNET, amount: '1.5' }],
    });
    expect(fetched.body).not.toHaveProperty('unsettled');
    expect(fetched.body).not.toHaveProperty('ok');
    // The payee got the wallet's signature in its slot, the sponsor's left for it.
    expect(site.signatures).toHaveLength(1);
    const wire = decodeWire(decoded(site.signatures[0] as string).payload.transaction, 'base64');
    expect(wire.feePayer).toBe(keys.sponsor);
    const slots = Object.fromEntries(wire.signers.map((s) => [s.address, s.signature]));
    expect(slots[keys.wallet]).not.toBeNull();
    expect(slots[keys.sponsor]).toBeNull();
    // Counted once, under its message bytes, in the one window.
    const spends = spendsIn();
    expect(spends).toHaveLength(1);
    expect(spends[0]).toMatchObject({ amount: PRICE.toString() });
    expect(spends[0]?.paymentId.startsWith('sol_')).toBe(true);
  });

  it('signs nothing above maxPrice: the failure line as the wallet gives it', async () => {
    let site = world({});
    const client = await connect({ fetch: (input, init) => site.fetch(input, init) });
    const { keys, rpc } = await solanaWallet(client);
    site = world({ [SOLANA_PATH]: () => [solanaAccept(keys)] }, rpc);

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${SOLANA_PATH}`,
      method: 'GET',
      maxPrice: 1,
    });

    expect(fetched.isError).toBe(true);
    expect(fetched.body).toMatchObject({ ok: false, exit: 7, rule: 'over_budget' });
    expect(site.signatures).toEqual([]);
  });

  it('is held for the owner at an origin the policy does not list, with its approval id', async () => {
    let site = world({});
    const client = await connect({ fetch: (input, init) => site.fetch(input, init) });
    const { keys, rpc } = await solanaWallet(client);
    writeFileSync(
      join(env.AGENTPAY_HOME as string, 'policy.json'),
      JSON.stringify({ v: 1, x402: { origins: [], unlisted_per_day_usdc: '0' } }),
      { mode: 0o600 },
    );
    site = world({ [SOLANA_PATH]: () => [solanaAccept(keys)] }, rpc);

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${SOLANA_PATH}`,
      method: 'GET',
      maxPrice: '2',
    });

    expect(fetched.isError).toBe(true);
    expect(fetched.body).toMatchObject({ ok: false, exit: 5 });
    expect(fetched.body.approval_id).toEqual(expect.any(String));
    expect(site.signatures).toEqual([]);
  });
});

describe('agentpay_fetch on the wallet: Solana and Base in one window', () => {
  it('counts a Solana payment and a Base payment from the vault in the same window', async () => {
    let site = world({});
    const base = baseChain(ONE_USDC);
    env = {
      ...env,
      AGENTPAY_BASE_RPC_URL: 'http://base-rpc.test',
      AGENTPAY_BUDGET_PER_CALL: '2',
      AGENTPAY_BUDGET_PER_DAY: '10',
    };
    const client = await connect({
      client: base.client,
      fetch: (input, init) => site.fetch(input, init),
    });
    const evm = await call(client, 'agentpay_wallet_create', { name: 'evm', chain: 'base' });
    expect(evm.body).toMatchObject({ ok: true, in_use: true });
    const { keys, rpc } = await solanaWallet(client);
    site = world(
      { [SOLANA_PATH]: () => [solanaAccept(keys)], [BASE_PATH]: () => [BASE_EXACT] },
      rpc,
    );

    const onBase = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${BASE_PATH}`,
      method: 'GET',
      maxPrice: '0.05',
    });
    const onSolana = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${SOLANA_PATH}`,
      method: 'GET',
      maxPrice: '2',
    });

    expect(onBase.body).toMatchObject({
      status: 200,
      paid: [{ scheme: 'exact', network: 'eip155:8453', amount: '0.01' }],
    });
    expect(onSolana.body).toMatchObject({
      status: 200,
      paid: [{ scheme: 'exact', network: SOLANA_MAINNET, amount: '1.5' }],
    });
    // The Base payment was signed by the vault's EVM wallet.
    const authorization = decoded(site.signatures[0] as string).payload.authorization;
    expect(getAddress(authorization.from)).toBe(getAddress(evm.body.address));
    // One window: both payments in wallets/mcp-spend.json, each family's budget left the less.
    const spends = spendsIn();
    expect(spends.map((spend) => spend.amount).sort()).toEqual([BASE_PRICE, PRICE.toString()]);
    const status = await call(client, 'agentpay_status');
    expect(status.isError).toBe(false);
    expect(status.body.budget).toEqual({ perCall: '2', perDay: '10', leftToday: '8.49' });
    expect(status.body.solana.budget).toEqual({ perCall: '2', perDay: '10', leftToday: '8.49' });
  });
});

describe('agentpay_fetch on the wallet: a Base channel', () => {
  it('opens a channel through the tool when AGENTPAY_CHANNEL_DEPOSIT is set', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const real = fromViemAccount(account);
    const signer = {
      address: real.address,
      signTypedData: vi.fn(real.signTypedData as unknown as ChannelSigner['signTypedData']),
      signAuthorization: vi.fn(real.signAuthorization),
    } satisfies ChannelSigner;
    const base = baseChain(ONE_USDC);
    const site = world({ [BASE_PATH]: () => [BASE_EXACT, CHANNEL] });
    env = {
      ...env,
      AGENTPAY_BASE_RPC_URL: 'http://base-rpc.test',
      AGENTPAY_BUDGET_PER_CALL: '0.05',
      AGENTPAY_BUDGET_PER_DAY: '1',
      AGENTPAY_CHANNEL_DEPOSIT: '0.5',
    };
    const client = await connect({ client: base.client, signer, fetch: site.fetch });

    const fetched = await call(client, 'agentpay_fetch', {
      url: `${ORIGIN}${BASE_PATH}`,
      method: 'GET',
      maxPrice: '0.05',
    });

    expect(fetched.body).toMatchObject({
      status: 200,
      paid: [{ scheme: 'batch-settlement', network: 'eip155:8453', amount: '0.01' }],
    });
    const [open] = site.signatures.map(decoded);
    expect(open?.accepted.scheme).toBe('batch-settlement');
    expect(open?.payload.type).toBe('deposit');
    expect(open?.payload.deposit).toMatchObject({ amount: '500000' });
    expect(signer.signTypedData).toHaveBeenCalled();
  });
});

describe('agentpay_status with only a Solana wallet', () => {
  it('answers the Solana wallet, its tier, hijack bound, USDC and SOL, and what Base needs', async () => {
    let site = world({});
    const client = await connect({ fetch: (input, init) => site.fetch(input, init) });
    const { keys, rpc } = await solanaWallet(client);
    site = world({}, rpc);

    const status = await call(client, 'agentpay_status');

    expect(status.isError, JSON.stringify(status.body)).toBe(false);
    expect(status.body.base.error).toMatchObject({ code: 'CONFIG' });
    expect(status.body.base.error.message).toContain('AGENTPAY_KEY_FILE');
    expect(status.body).not.toHaveProperty('address');
    expect(status.body.solana).toMatchObject({
      wallet: 'sol',
      address: keys.wallet,
      tier: 'encrypted-file',
      hijackBound: 'balance',
      balances: [{ network: SOLANA_MAINNET, SOL: '0.05', USDC: '1000', rpc: RPC_URL }],
      // Nobody set a USDC limit, so there is none, and none is left of one.
      budget: { perCall: null, perDay: null, leftToday: null },
    });
    expect(status.body.solana.note).toContain('near-empty wallet');
    expect(status.body.solana).not.toHaveProperty('balancesError');
  });

  it('still fails with neither family set up, naming what sets the Base payer', async () => {
    const client = await connect({ fetch: world({}).fetch });

    const status = await call(client, 'agentpay_status');

    expect(status.isError).toBe(true);
    expect(status.body.error).toMatchObject({ code: 'CONFIG' });
    expect(status.body.error.message).toContain('AGENTPAY_KEY_FILE');
  });
});

describe('agentpay_fetch: a refused payment is free again once it provably never landed', () => {
  it('after the lapse, with the chain not holding it, the next fetch pays', async () => {
    let site = world({});
    const client = await connect({ fetch: (input, init) => site.fetch(input, init) });
    const { keys, rpc } = await solanaWallet(client, {
      caps: { per_tx_usdc: '2', per_day_usdc: '2' },
    });
    // The lapse reads on top of the fixture's chain, with its finality gap: the
    // block height at `processed` is 1 000 when the payment is signed, the finalized one 32 blocks
    // behind until the lapse, then past 1 000 + 150. They ask `isBlockhashValid` and
    // `getBlockHeight` at finalized, which kit sends with no config, where the gate's own read
    // names its commitment.
    const lapsed = { now: false };
    const chain: ReturnType<typeof solanaRpc> = {
      methods: rpc.methods,
      handle: async (body) => {
        const request = JSON.parse(body) as { id: unknown; method: string; params?: unknown[] };
        const answer = (result: unknown) => {
          rpc.methods.push(request.method);
          return Response.json({ jsonrpc: '2.0', id: request.id, result });
        };
        if (request.method === 'getSlot') return answer(1_000);
        if (request.method === 'getBlockHeight') {
          const processed = JSON.stringify(request.params ?? []).includes('processed');
          return answer(processed ? 1_000 : lapsed.now ? 1_151 : 968);
        }
        if (request.method === 'getSignaturesForAddress') return answer([]);
        if (request.method === 'getFirstAvailableBlock') return answer(0);
        if (lapsed.now && request.method === 'isBlockhashValid' && request.params?.length === 1) {
          return answer({ context: { slot: 1_000 }, value: false });
        }
        return rpc.handle(body);
      },
    };
    const paying = world({ [SOLANA_PATH]: () => [solanaAccept(keys)] }, chain);
    let refuse = true;
    site = {
      ...paying,
      fetch: (async (input: Request | string | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const paid = request.headers.get('payment-signature') !== null;
        if (refuse && paid && request.url.startsWith(ORIGIN)) {
          return new Response('{}', {
            status: 402,
            headers: {
              'payment-required': base64({
                x402Version: 2,
                error: 'payee_busy',
                resource: { url: request.url, description: 'paid', mimeType: 'application/json' },
                accepts: [solanaAccept(keys)],
              }),
            },
          });
        }
        return paying.fetch(input, init);
      }) as typeof globalThis.fetch,
    };
    const fetchWith = (key: string) =>
      call(client, 'agentpay_fetch', {
        url: `${ORIGIN}${SOLANA_PATH}`,
        method: 'GET',
        headers: { 'Idempotency-Key': key },
        maxPrice: '2',
      });

    // The payee refuses the signed payment: its 1.5 stays counted, and the day has 0.5 left.
    const refused = await fetchWith('order-1');
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatchObject({ ok: false, rule: 'payee_refused' });
    expect(refused.body.why).toContain('stays counted until its blockhash lapses');
    const [counted] = spendsIn();
    expect(counted).toMatchObject({ amount: PRICE.toString() });

    // Finality passed the bound, its blockhash lapsed and the wallet's history does not hold it:
    // the next fetch pays.
    refuse = false;
    lapsed.now = true;
    const fetched = await fetchWith('order-2');
    expect(fetched.isError, JSON.stringify(fetched.body)).toBe(false);
    expect(fetched.body).toMatchObject({ status: 200 });
    expect(rpc.methods).toContain('getSignaturesForAddress');
    const spends = spendsIn();
    expect(spends).toHaveLength(1);
    expect(spends[0]?.paymentId).not.toBe(counted?.paymentId);
  });
});
