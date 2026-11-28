import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  SignMessageAnswerSchema,
  SignTransactionAnswerSchema,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  type MakefunTexts,
  makefunKeys,
  makefunTexts,
  makefunWorld,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { base58Decode, encodingsOf, verify } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import { INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import type { WalletService } from '@agentpay/wallet/api';
import { openWalletService } from '@agentpay/wallet/service';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AgentpayMcpOptions, createAgentpayMcpServer } from './server.ts';
import { createTelemetry } from './telemetry.ts';

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
const RPC_URL = 'http://solana-rpc.test';
const TELEMETRY_ENDPOINT = 'https://telemetry.test';
/**
 * A local Make.fun server, which the owner lists under `rails.publishers` as standing in for
 * make.fun, so its file speaks Make.fun's texts under its own id. Nothing is pinned from make.fun's
 * own origin: a file for it must be signed by make.fun's key once agentpay ships it, and no test
 * holds that key.
 */
const LOCAL = '127.0.0.1';
const LOCAL_ORIGIN = 'http://127.0.0.1:43615';
const LOCAL_HOST = new URL(LOCAL_ORIGIN).host;

/** A fresh Ed25519 key through node only, as solana-keygen's JSON, with its ten encodings. */
function freshSolanaKey(): { keypairJson: string; secrets: string[] } {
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
    secrets: encodingsOf(seed, publicKey).map((e) => e.text),
  };
}

/** A Solana RPC over a fixture's chain: the accounts before, the blockhashes still valid. */
function solanaRpc(chain: MakefunChainState) {
  const methods: string[] = [];
  const accounts = chain.accounts as ReadonlyMap<string, AccountOwnerInfo>;
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(RPC_URL)) throw new Error(`unexpected request to ${url}`);
    const request = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    methods.push(request.method);
    const context = { slot: 1 };
    const list = (request.params[0] ?? []) as string[];
    let answer: Record<string, unknown>;
    switch (request.method) {
      case 'isBlockhashValid':
        answer = { result: { context, value: chain.blockhashes.includes(String(list)) } };
        break;
      case 'getMultipleAccounts':
        answer = { result: { context, value: list.map((a) => accountJson(accounts.get(a))) } };
        break;
      case 'getBlockHeight':
        answer = { result: 300_000_000 };
        break;
      case 'getSignatureStatuses':
        answer = { result: { context, value: list.map(() => null) } };
        break;
      default:
        answer = { error: { code: -32601, message: `${request.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, ...answer });
  };
  return { fetch: fetch as typeof globalThis.fetch, methods };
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
          ...(token.delegate === null
            ? {}
            : {
                delegate: token.delegate,
                delegatedAmount: { amount: token.delegatedAmount.toString() },
              }),
          ...(token.closeAuthority === null ? {} : { closeAuthority: token.closeAuthority }),
        },
      },
    },
  };
}

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
});

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-solana-tools-'));
  mkdirSync(join(root, 'user'));
  // The file unlock tier and a temp HOME: never the OS keychain or the developer's own files.
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: RPC_URL,
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(options: AgentpayMcpOptions = {}): Promise<Client> {
  const server = createAgentpayMcpServer({ env, now: () => NOW, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'solana-tools.test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const text = result.content[0]?.text ?? '';
  return { isError: result.isError === true, body: JSON.parse(text) as Answer, text };
}

/** What `agentpay <verb>` prints over the same home: the service the CLI calls. */
function cli(fetch?: typeof globalThis.fetch): WalletService {
  return openWalletService({
    env,
    envOwner: 'operator',
    now: () => new Date(NOW),
    ...(fetch === undefined ? {} : { fetch }),
  });
}

interface Imported {
  address: string;
  secrets: string[];
  texts: MakefunTexts;
  answer: Answer;
  file: string;
}

/** Lists the local Make.fun server as make.fun's stand-in in the home's policy, as the owner would. */
function listStandIn(): void {
  const path = join(env.AGENTPAY_HOME ?? '', 'policy.json');
  const policy = existsSync(path)
    ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
    : { v: 1 };
  const publishers = [{ id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' }];
  mkdirSync(env.AGENTPAY_HOME ?? '', { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ ...policy, rails: { publishers } }), { mode: 0o600 });
}

/**
 * A key file imported through the tool (its key never in a request), the local Make.fun server's
 * rails pinned, and Make.fun's texts as that server writes them: its own host where make.fun's would
 * be, and its own http origin in every URI.
 */
async function importWallet(client: Client): Promise<Imported> {
  const key = freshSolanaKey();
  const file = join(root, 'id.json');
  writeFileSync(file, key.keypairJson, { mode: 0o600 });
  const imported = await call(client, 'agentpay_wallet_import', { path: file, retireSource: true });
  expect(imported.isError, imported.text).toBe(false);
  // The owner lists the site and pins the counterparty with `agentpay rails add <origin>`: no MCP
  // tool pins rails. A listed publisher's first pin comes from its own origin, served here.
  listStandIn();
  const site: typeof fetch = async (input) => {
    expect(String(input)).toBe(`${LOCAL_ORIGIN}${RAILS_WELL_KNOWN_PATH}`);
    return new Response(railsFile);
  };
  const pinned = await cli(site).railsAdd({ source: LOCAL_ORIGIN });
  expect(pinned.ok, JSON.stringify(pinned)).toBe(true);
  const address = imported.body.address as string;
  const texts = makefunTexts({
    wallet: address,
    other: keys.other.address,
    payout: keys.payout.address,
    issuedAt: ISSUED,
    domain: LOCAL_HOST,
  });
  const local = JSON.stringify(texts).replaceAll(`https://${LOCAL_HOST}`, LOCAL_ORIGIN);
  return {
    address,
    secrets: key.secrets,
    texts: JSON.parse(local) as MakefunTexts,
    answer: imported.body,
    file,
  };
}

/** Make.fun's house-paid entry fee for `wallet`, with an RPC over its chain. */
async function houseEntryFee(wallet: string) {
  const world = await makefunWorld({
    ...keys,
    wallet: { address: wallet } as unknown as MakefunKeys['wallet'],
  });
  const fee = entryFeeHousePaid(world);
  return { fee, rpc: solanaRpc(fee.chain) };
}

function refused(answer: { isError: boolean; body: Answer }, exit: number, rule: string) {
  expect(answer.isError, JSON.stringify(answer.body)).toBe(true);
  const failure = FailureAnswerSchema.parse(answer.body);
  expect(failure.exit, failure.why).toBe(exit);
  expect(failure.rule, failure.why).toBe(rule);
  return failure;
}

describe('agentpay_wallet_import', () => {
  it('seals a key file by path, retires the file, and answers the address and tier only', async () => {
    const client = await connect();

    const { answer, file, secrets } = await importWallet(client);

    expect(answer).toEqual({
      ok: true,
      wallet: 'solana',
      address: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
      family: 'solana',
      tier: 'encrypted-file',
      source: 'retired',
      source_path: file,
      source_why: null,
      self_fee: {
        // No daily limit on the fees it pays for itself unless the owner writes one.
        self_fee_lamports_per_day: null,
        sol_cap_lamports: '10000000',
        sol_per_day_lamports: '50000000',
        policy_path: join(env.AGENTPAY_HOME ?? '', 'policy.json'),
      },
      copies: expect.stringContaining("the only copy of wallet solana's key"),
    });
    expect(existsSync(file)).toBe(false);
    for (const secret of secrets) expect(JSON.stringify(answer)).not.toContain(secret);
  });

  it('refuses a file that holds no key with the contract failure, naming the file', async () => {
    const client = await connect();
    const file = join(root, 'notes.txt');
    writeFileSync(file, 'not a key', { mode: 0o600 });

    const imported = await call(client, 'agentpay_wallet_import', { path: file });

    expect(refused(imported, 2, 'usage').why).toContain(file);
  });
});

describe('agentpay_sign_message', () => {
  it('signs an entry text as sign-message does: the same answer, a signature over the same bytes', async () => {
    const client = await connect();
    const wallet = await importWallet(client);

    const signed = await call(client, 'agentpay_sign_message', {
      message: wallet.texts.entryV1,
      chain: 'solana',
    });

    expect(signed.isError, signed.text).toBe(false);
    const answer = SignMessageAnswerSchema.parse(signed.body);
    expect(answer).toMatchObject({
      signer: wallet.address,
      recognised: { rail: LOCAL, text: 'entry-v1', effect: 'entry' },
      tier: 'encrypted-file',
      hijack_bound: 'balance',
    });
    const bytes = textBytes(wallet.texts.entryV1);
    expect(await verify(wallet.address, base58Decode(answer.signature), bytes)).toBe(true);
    expect(signed.body).toEqual(await cli().signMessage({ bytes, chain: 'solana' }));
  });

  it('holds a merge for the owner as a tool error whose body is the failure line', async () => {
    const client = await connect();
    const wallet = await importWallet(client);

    const held = await call(client, 'agentpay_sign_message', {
      message: wallet.texts.merge,
      chain: SOLANA_MAINNET,
    });

    const failure = refused(held, 5, 'control_text');
    expect(failure.code).toBe('held');
    expect(failure.why).toContain('texts.allow_effects');
    expect(held.body).toEqual(
      await cli().signMessage({ bytes: textBytes(wallet.texts.merge), chain: SOLANA_MAINNET }),
    );
  });

  it('refuses a trailing newline unless kept, and a text with no UTF-8 form', async () => {
    const client = await connect();
    const wallet = await importWallet(client);
    const text = `${wallet.texts.entryV1}\n`;

    const refusedNewline = await call(client, 'agentpay_sign_message', {
      message: text,
      chain: 'solana',
    });
    const kept = await call(client, 'agentpay_sign_message', {
      message: text,
      chain: 'solana',
      keepTrailingNewline: true,
    });
    const surrogate = await call(client, 'agentpay_sign_message', {
      message: `${wallet.texts.entryV1}\ud800`,
      chain: 'solana',
    });

    refused(refusedNewline, 2, 'trailing_newline');
    expect(kept.isError, kept.text).toBe(false);
    expect(await verify(wallet.address, base58Decode(kept.body.signature), textBytes(text))).toBe(
      true,
    );
    refused(surrogate, 6, 'text_unreadable');
  });
});

describe('agentpay_sign_transaction', () => {
  it("signs Make.fun's house-paid entry fee as sign-transaction does, filling only this wallet's slot", async () => {
    const setup = await connect();
    const wallet = await importWallet(setup);
    const { fee, rpc } = await houseEntryFee(wallet.address);
    const client = await connect({ fetch: rpc.fetch });

    const signed = await call(client, 'agentpay_sign_transaction', {
      transaction: fee.wire,
      chain: 'solana',
    });

    expect(signed.isError, signed.text).toBe(false);
    const answer = SignTransactionAnswerSchema.parse(signed.body);
    expect(answer).toMatchObject({
      signer: wallet.address,
      rail: LOCAL,
      tier: 'encrypted-file',
      hijack_bound: 'balance',
      effects: { fee_payer: keys.houseFeePayer.address },
    });
    const decoded = decodeWire(answer.wire, 'base64');
    expect(decoded.messageBytes).toEqual(fee.messageBytes);
    expect(await verify(wallet.address, base58Decode(answer.signature), fee.messageBytes)).toBe(
      true,
    );
    const slots = decoded.signers.map((slot) => [slot.address, slot.signature === null]);
    expect(slots).toEqual([
      [keys.houseFeePayer.address, true],
      [wallet.address, false],
    ]);
    // The same message signed again counts once and answers the same line.
    expect(signed.body).toEqual(
      await cli(rpc.fetch).signTransaction({ transaction: fee.wire, chain: 'solana' }),
    );
    expect(rpc.methods).toContain('isBlockhashValid');
  });

  it('answers each refusal with its exit and rule, never unlocking: undecodable, narrowed, bad flags', async () => {
    const setup = await connect();
    const wallet = await importWallet(setup);
    const { fee, rpc } = await houseEntryFee(wallet.address);
    const client = await connect({ fetch: rpc.fetch });

    const garbage = await call(client, 'agentpay_sign_transaction', {
      transaction: 'AAAA',
      chain: 'solana',
    });
    const narrowed = await call(client, 'agentpay_sign_transaction', {
      transaction: fee.wire,
      chain: 'solana',
      maxOut: '1',
    });
    const badSha = await call(client, 'agentpay_sign_transaction', {
      transaction: fee.wire,
      chain: 'solana',
      expectMessageSha256: 'not-hex',
    });
    const base = await call(client, 'agentpay_sign_transaction', {
      transaction: fee.wire,
      chain: 'eip155:8453',
    });

    refused(garbage, 6, 'undecodable');
    expect(garbage.body).toEqual(
      await cli(rpc.fetch).signTransaction({ transaction: 'AAAA', chain: 'solana' }),
    );
    refused(narrowed, 4, 'assertion_mismatch');
    refused(badSha, 2, 'usage');
    refused(base, 2, 'chain_unsupported');
  });
});

describe('with telemetry observed', () => {
  it("carries none of the ten encodings of the wallet's key in any request, result or post", async () => {
    const posts: string[] = [];
    const telemetry = createTelemetry({
      env,
      endpoint: TELEMETRY_ENDPOINT,
      fetch: async (_input, init) => {
        posts.push(String(init?.body));
        return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
      },
    });
    if (telemetry === undefined) throw new Error('telemetry is on by default');
    const setup = await connect({ telemetry });
    const wallet = await importWallet(setup);
    const { fee, rpc } = await houseEntryFee(wallet.address);
    const client = await connect({ telemetry, fetch: rpc.fetch });

    const texts = [
      wallet.answer,
      await call(client, 'agentpay_sign_message', {
        message: wallet.texts.entryV1,
        chain: 'solana',
      }),
      await call(client, 'agentpay_sign_message', {
        message: wallet.texts.merge,
        chain: 'solana',
      }),
      await call(client, 'agentpay_sign_transaction', { transaction: fee.wire, chain: 'solana' }),
      await call(client, 'agentpay_sign_transaction', {
        transaction: fee.wire,
        chain: 'solana',
        maxOut: '1',
      }),
      await call(client, 'agentpay_wallet_list', {}),
    ].map((answer) => JSON.stringify(answer));
    await telemetry.flush();

    expect(posts.length).toBeGreaterThan(0);
    const events = posts.join('\n');
    expect(events).toContain('agentpay_sign_transaction');
    expect(events).toContain('agentpay_wallet_import');
    for (const secret of wallet.secrets) {
      expect(events).not.toContain(secret);
      for (const text of texts) expect(text).not.toContain(secret);
    }
  });
});
