import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FailureAnswer, SOLANA_DEVNET, SOLANA_MAINNET } from '@agentpay/solana/contract';
import { base58Encode } from '@agentpay/solana/keys';
import {
  encodeRailsPayload,
  type RailsPayload,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome, StatusAnswer, StatusWallet, WalletService } from '../api.ts';
import { defaultPolicy, formatPolicy, policyPath } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { openWalletService, type WalletServiceOptions } from '../service.ts';
import {
  STAND_IN_ID,
  STAND_IN_ORIGIN,
  STAND_IN_PUBLISHER,
  shippedWith,
} from '../test-support/makefun-stand-in.ts';
import type { Env, KeyringEntry, KeyringModule } from '../unlock.ts';
import { SpendWindow } from '../window.ts';

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-status-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function silentStore(): Promise<never> {
  throw new Error('no OS store in these tests');
}

/** An OS store held in memory: never the developer's keychain. */
function memoryStore(): () => Promise<KeyringModule> {
  const store = new Map<string, string>();
  class AsyncEntry implements KeyringEntry {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}/${account}`;
    }
    async setPassword(password: string): Promise<void> {
      store.set(this.key, password);
    }
    async getPassword(): Promise<string | null> {
      return store.get(this.key) ?? null;
    }
  }
  const module: KeyringModule = { AsyncEntry };
  return async () => module;
}

const offline: typeof fetch = async () => {
  throw new Error('no network in these tests');
};

interface RpcRequest {
  id: unknown;
  method: string;
  params: unknown[];
}

/**
 * A Solana RPC in memory, answering by method from `answer` (a result, or a JSON-RPC error), and
 * the requests it was asked, by URL.
 */
function fakeRpc(
  answer: (url: string, request: RpcRequest) => { result: unknown } | { error: unknown },
): { fetch: typeof fetch; asked: Array<{ url: string; request: RpcRequest }> } {
  const asked: Array<{ url: string; request: RpcRequest }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const request = JSON.parse(String(init?.body)) as RpcRequest;
    asked.push({ url, request });
    const body = JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer(url, request) });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, asked };
}

let homes = 0;
function open(
  env: Env = {},
  extra: Partial<WalletServiceOptions> = {},
): { service: WalletService; home: string } {
  const home = join(root, `agentpay-${homes++}`);
  const service = openWalletService({
    env: { AGENTPAY_HOME: home, HOME: userHome, ...env },
    envOwner: 'operator',
    userHome,
    keyring: silentStore,
    fetch: offline,
    cwd: root,
    stderr: () => {},
    ...extra,
  });
  return { service, home };
}

function ok<T>(outcome: Outcome<T>): T {
  if ((outcome as { ok: boolean }).ok !== true) {
    throw new Error(`expected an ok answer, got ${JSON.stringify(outcome)}`);
  }
  return outcome as T;
}

function family(answer: StatusAnswer, name: 'solana' | 'evm'): StatusWallet {
  const wallet = answer.wallets.find((w) => w.family === name);
  if (wallet === undefined) throw new Error(`status has no ${name} line`);
  return wallet;
}

describe('status names the tier for each unlock source', () => {
  it('the unlock file: encrypted-file, bound by balance, the file named by path', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const made = ok(await service.walletNew({ chain: 'solana' }));
    const answer = ok(await service.status());
    expect(family(answer, 'solana')).toMatchObject({
      wallet: 'solana',
      address: made.address,
      tier: 'encrypted-file',
      hijack_bound: 'balance',
      unlock_source: { kind: 'file', where: join(home, 'unlock') },
    });
    expect(answer.note).toContain('tier encrypted-file');
    expect(answer.note).toContain(
      'the real limits are a near-empty wallet and payouts pinned to the owner',
    );
    expect(answer.note).toContain(`payout_wallets in ${policyPath(home)}`);
  }, 60_000);

  it('a passphrase file: encrypted-file, the passphrase file named, never its text', async () => {
    const passphrase = join(root, 'passphrase');
    const secret = `correct horse ${randomBytes(8).toString('hex')}`;
    writeFileSync(passphrase, `${secret}\n`, { mode: 0o600 });
    const { service } = open({ AGENTPAY_PASSPHRASE_FILE: passphrase });
    ok(await service.walletNew({ chain: 'solana' }));
    const answer = ok(await service.status());
    expect(family(answer, 'solana')).toMatchObject({
      tier: 'encrypted-file',
      hijack_bound: 'balance',
      unlock_source: { kind: 'passphrase', where: passphrase },
    });
    expect(JSON.stringify(answer)).not.toContain(secret);
  }, 60_000);

  it('the OS store: os-store, the store named by service and account', async () => {
    const { service } = open({}, { keyring: memoryStore() });
    ok(await service.walletNew({ chain: 'solana' }));
    const answer = ok(await service.status());
    expect(family(answer, 'solana')).toMatchObject({
      tier: 'os-store',
      hijack_bound: 'balance',
      unlock_source: {
        kind: 'os-store',
        // The keychain entry is named by an id stored in the home, never its path.
        where: expect.stringMatching(
          /^the OS store \(service agentpay, account agentpay-[0-9a-f]{32}\)$/,
        ),
      },
    });
    expect(answer.note).toContain('tier os-store');
  }, 60_000);

  it('the operator env key: the EVM wallet in use, plain-file, its file named and its key never', async () => {
    const key = randomBytes(32);
    const file = join(root, 'operator.key');
    writeFileSync(file, `0x${key.toString('hex')}\n`, { mode: 0o600 });
    const { service } = open({ AGENTPAY_UNLOCK: 'file', AGENTPAY_KEY_FILE: file });
    ok(await service.walletNew({ chain: 'solana' }));
    ok(await service.walletNew({ chain: 'eip155:8453' }));
    const answer = ok(await service.status());
    expect(family(answer, 'evm')).toEqual({
      family: 'evm',
      wallet: 'AGENTPAY_KEY_FILE',
      address: privateKeyToAccount(bytesToHex(key)).address,
      tier: 'plain-file',
      hijack_bound: 'balance',
      unlock_source: { kind: 'env-key', where: file },
      balances: [],
      backup: null,
    });
    expect(answer.note).toContain('tiers encrypted-file and plain-file');
    expect(JSON.stringify(answer)).not.toContain(key.toString('hex'));
  }, 60_000);

  it('no wallet: every line null, no note, and nothing written', async () => {
    const { service, home } = open();
    const answer = ok(await service.status());
    expect(answer.wallets).toEqual([
      {
        family: 'solana',
        wallet: null,
        address: null,
        tier: null,
        hijack_bound: null,
        unlock_source: null,
        balances: [],
        backup: null,
      },
      {
        family: 'evm',
        wallet: null,
        address: null,
        tier: null,
        hijack_bound: null,
        unlock_source: null,
        balances: [],
        backup: null,
      },
    ]);
    expect(answer.home).toBe(home);
    expect(answer.rpc_note).toBeNull();
    expect(answer.note).toBeNull();
    expect(answer.policy_path).toBe(policyPath(home));
    expect(answer.rails).toEqual([]);
  });
});

describe('status balances', () => {
  it('an unreachable RPC never fails status: the balances are left out and the reason named', async () => {
    const { service } = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await service.walletNew({ chain: 'solana' }));
    const solana = family(ok(await service.status()), 'solana');
    expect(solana.balances).toEqual([]);
    expect(solana.balances_error).toContain(SOLANA_MAINNET);
    expect(solana.balances_error).toContain('the RPC could not be reached');
  }, 60_000);

  it('reads SOL and USDC when the RPC answers; a chain that does not answer is named alone', async () => {
    const devnetUrl = 'http://127.0.0.1:1/devnet';
    const rpc = fakeRpc((url, request) => {
      if (url === devnetUrl) return { error: { code: -32603, message: 'Internal error' } };
      if (request.method === 'getBalance')
        return { result: { context: { slot: 9 }, value: 2_500_000 } };
      if (request.method === 'getTokenAccountBalance') {
        return {
          result: {
            context: { slot: 9 },
            value: { amount: '7250000', decimals: 6, uiAmount: 7.25, uiAmountString: '7.25' },
          },
        };
      }
      return { error: { code: -32601, message: 'Method not found' } };
    });
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' }, { fetch: rpc.fetch });
    const made = ok(await service.walletNew({ chain: 'solana' }));
    const policy = defaultPolicy();
    policy.solana.rpc = { [SOLANA_DEVNET]: devnetUrl };
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });

    const solana = family(ok(await service.status()), 'solana');
    const publicMainnet = { rpc: 'https://api.mainnet.solana.com', rpc_from: 'public' };
    expect(solana.balances).toEqual([
      { chain: SOLANA_MAINNET, asset: 'SOL', amount: '2500000', ...publicMainnet },
      { chain: SOLANA_MAINNET, asset: 'USDC', amount: '7250000', ...publicMainnet },
    ]);
    expect(solana.balances_error).toContain(SOLANA_DEVNET);
    expect(solana.balances_error).toContain('(http://127.0.0.1:1)');
    expect(solana.balances_error).not.toContain(SOLANA_MAINNET);

    const mainnet = rpc.asked.filter((a) => a.url === 'https://api.mainnet.solana.com');
    const balance = mainnet.find((a) => a.request.method === 'getBalance');
    expect(balance?.request.params[0]).toBe(made.address);
    const token = mainnet.find((a) => a.request.method === 'getTokenAccountBalance');
    expect(token?.request.params[0]).toEqual(expect.any(String));
    expect(token?.request.params[0]).not.toBe(made.address);
  }, 60_000);

  it('a wallet with no USDC token account holds 0 USDC', async () => {
    const rpc = fakeRpc((_url, request) =>
      request.method === 'getBalance'
        ? { result: { context: { slot: 9 }, value: 0 } }
        : { error: { code: -32602, message: 'Invalid param: could not find account' } },
    );
    const { service } = open({ AGENTPAY_UNLOCK: 'file' }, { fetch: rpc.fetch });
    ok(await service.walletNew({ chain: 'solana' }));
    const solana = family(ok(await service.status()), 'solana');
    const publicMainnet = { rpc: 'https://api.mainnet.solana.com', rpc_from: 'public' };
    expect(solana.balances).toEqual([
      { chain: SOLANA_MAINNET, asset: 'SOL', amount: '0', ...publicMainnet },
      { chain: SOLANA_MAINNET, asset: 'USDC', amount: '0', ...publicMainnet },
    ]);
    expect(solana.balances_error).toBeUndefined();
  }, 60_000);
});

type RailsSigner = Parameters<typeof sealRails>[1][number];

/** A throwaway Ed25519 rails signer, made fresh by node: never a real rails key. */
function throwawaySigner(): RailsSigner {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const address = base58Encode(new Uint8Array(spki.subarray(spki.length - 32)));
  const key: KeyObject = privateKey;
  const signer = {
    address,
    signMessages: async (messages: readonly { content: Uint8Array }[]) =>
      messages.map((m) => ({ [address]: Uint8Array.from(sign(null, m.content, key)) })),
  };
  // kit brands its address and signature types; these are the same strings and bytes.
  return signer as unknown as RailsSigner;
}

describe('status caps and rails', () => {
  it('the caps in force, what is left today of them and of the self-paid fee, and the pinned rails', async () => {
    const payload = JSON.parse(
      readFileSync(
        new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
        'utf8',
      ),
    ) as RailsPayload;
    const signer = throwawaySigner();
    const railsFile = serializeRailsEnvelope(
      await sealRails(encodeRailsPayload(payload), [signer]),
    );
    // Make.fun's site serves its rails: a built-in publisher's first pin comes from its origin.
    const makefun: typeof fetch = async (input, init) =>
      new URL(String(input)).origin === 'https://make.fun'
        ? new Response(railsFile)
        : offline(input, init);
    const { service, home } = open(
      { AGENTPAY_UNLOCK: 'file', AGENTPAY_BUDGET_PER_DAY: '15' },
      { fetch: makefun },
    );
    ok(await service.walletNew({ chain: 'solana' }));
    const policy = defaultPolicy();
    policy.caps = { per_tx_usdc: '5', per_day_usdc: '20' };
    policy.solana.self_fee_lamports_per_day = 100_000;
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });
    const window = new SpendWindow({
      perCall: 5_000_000n,
      perDay: 15_000_000n,
      selfFeeLamportsPerDay: 100_000n,
      file: join(home, 'wallets', 'mcp-spend.json'),
    });
    window.reserveTransaction('sol_spent', { amount: 3_000_000n, lamports: 20_000n });

    // Pinned by a rails store shipping this test's signer as Make.fun's key, so the pin holds
    // whatever key agentpay ships for Make.fun: status reads it as any pin.
    const store = new RailsStore({ home, fetch: makefun, builtins: shippedWith(signer.address) });
    const added = await store.addRails('https://make.fun');
    expect(added).toMatchObject({ applied: 'pinned', id: 'make.fun', version: 1 });

    const answer = ok(await service.status());
    expect(answer.caps).toEqual({
      per_tx_usdc: '5000000',
      per_day_usdc: '15000000',
      narrowed_by: ['AGENTPAY_BUDGET_PER_DAY'],
      operator_budget: null,
      operator_budget_needs: expect.stringContaining('AGENTPAY_BUDGET_PER_CALL is not set'),
      caps_from: 'file',
      caps_set_by: [`caps in ${policyPath(home)}`],
      left_today_usdc: '12000000',
      self_fee_lamports_per_day: '100000',
      self_fee_left_lamports: '80000',
      sol_cap_lamports: '10000000',
      sol_per_day_lamports: '50000000',
      sol_left_lamports: '50000000',
      mint_caps: {},
    });
    expect(answer.rails).toEqual([
      {
        id: 'make.fun',
        cluster: SOLANA_MAINNET,
        version: 1,
        issued_at: payload.issued_at,
        signers: [signer.address],
        origins: payload.origins,
        path: join(home, 'rails', `make.fun.${SOLANA_MAINNET}.json`),
      },
    ]);
    expect(ok(await service.railsList({ chain: 'solana' })).rails).toEqual(answer.rails);
  }, 60_000);

  it("a held rails update shows the rails.accept entry that names its file, and what the listed entries do for it, in its hold's words: a file swapped in under the same version before the entry is listed is not the one the entry applies", async () => {
    const payload = JSON.parse(
      readFileSync(
        new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
        'utf8',
      ),
    ) as RailsPayload;
    // Served by a local Make.fun server the owner lists as standing in for make.fun, whose keys
    // the wallet learns from its first file whatever key agentpay ships for Make.fun.
    payload.id = STAND_IN_ID;
    payload.origins = [STAND_IN_ORIGIN];
    const signer = throwawaySigner();
    const sealed = async (edit: (p: RailsPayload) => void = () => {}) => {
      const p = structuredClone(payload);
      edit(p);
      return serializeRailsEnvelope(await sealRails(encodeRailsPayload(p), [signer]));
    };
    // Two files numbered 2, each adding a mint that is not the chain's USDC: the owner's to accept.
    const [mintA, mintB] = [throwawaySigner().address, throwawaySigner().address];
    const v2 = (mint: string) => (p: RailsPayload) => {
      p.version = 2;
      p.mints.push(mint as never);
    };
    let served = await sealed();
    const standIn: typeof fetch = async (input, init) =>
      new URL(String(input)).origin === STAND_IN_ORIGIN
        ? new Response(served)
        : offline(input, init);
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' }, { fetch: standIn });
    ok(await service.walletNew({ chain: 'solana' }));
    const accept = (entries: string[]) => {
      const policy = defaultPolicy();
      policy.rails.publishers = [{ ...STAND_IN_PUBLISHER }];
      policy.rails.accept = entries;
      writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });
    };
    const pending = async () => {
      const rails = ok(await service.status()).rails;
      expect(ok(await service.railsList({ chain: 'solana' })).rails).toEqual(rails);
      return rails[0]?.pending;
    };
    const held = async () => {
      const f = (await service.railsAdd({ source: STAND_IN_ORIGIN })) as FailureAnswer;
      expect(f).toMatchObject({ exit: 5, rule: 'rails_needs_owner' });
      return f.why;
    };
    /** A hold names the owner's field and whose it is, never JSON or a command to run. */
    const ownersWords = (why: string) => {
      expect(why).toContain(`rails.accept in ${policyPath(home)}`);
      expect(why).toContain("the wallet owner's to change");
      for (const banned of ['{', '`', 'agentpay ']) expect(why, banned).not.toContain(banned);
    };
    accept([]);
    ok(await service.railsAdd({ source: STAND_IN_ORIGIN }));

    // A is held, and status shows it with the entry that accepts it.
    served = await sealed(v2(mintA));
    const heldA = await held();
    const a = await pending();
    expect(a).toMatchObject({ version: 2, accept: 'none' });
    const forA = a?.entry ?? '';
    expect(forA).toMatch(/^127\.0\.0\.1@2#[0-9a-f]{64}$/);
    expect(a?.accept_why).toContain(`The wallet owner accepts it by listing ${forA}`);
    // The hold says the owner's step as status does, before the lines it holds.
    expect(heldA).toContain(a?.accept_why ?? '?');
    expect(heldA.indexOf(a?.accept_why ?? '?')).toBeLessThan(
      heldA.indexOf(`mints widened (${mintA} is not the chain's USDC)`),
    );
    ownersWords(a?.accept_why ?? '');

    // Before the owner lists it, another file numbered 2 arrives: held in A's place, unmarked.
    served = await sealed(v2(mintB));
    await held();
    const forB = (await pending())?.entry ?? '';
    expect(forB).toMatch(/^127\.0\.0\.1@2#[0-9a-f]{64}$/);
    expect(forB).not.toBe(forA);

    // The owner lists the entry read for A: B, the file fetched, is not applied.
    accept([forA]);
    const heldB = await held();
    const b = await pending();
    expect(b).toMatchObject({
      version: 2,
      held: [`mints widened (${mintB} is not the chain's USDC)`],
      entry: forB,
      accept: 'not_this_file',
    });
    expect(heldB).toContain(b?.accept_why ?? '?');
    expect(heldB.endsWith(`: mints widened (${mintB} is not the chain's USDC)`)).toBe(true);
    expect(b?.accept_why).toContain(
      `The wallet owner accepts it by listing ${forB} under rails.accept in ${policyPath(home)}`,
    );
    expect(b?.accept_why).toContain(
      `${forA} is listed there, naming another version 2 file than this one`,
    );
    ownersWords(b?.accept_why ?? '');
    expect(ok(await service.status()).rails[0]).toMatchObject({ version: 1 });

    // An entry with no digest is refused with the policy, naming the form status prints.
    accept([]);
    writeFileSync(
      policyPath(home),
      JSON.stringify({
        v: 1,
        rails: { publishers: [STAND_IN_PUBLISHER], accept: ['127.0.0.1@2'] },
      }),
      { mode: 0o600 },
    );
    const noDigest = (await service.status()) as FailureAnswer;
    expect(noDigest).toMatchObject({ ok: false, exit: 1, rule: 'internal' });
    expect(noDigest.why).toContain('expected <rails id>@<version>#<digest>');

    // Listed by B's own entry, B applies.
    accept([forB]);
    expect((await pending())?.accept).toBe('listed');
    expect(ok(await service.railsAdd({ source: STAND_IN_ORIGIN }))).toMatchObject({
      applied: 'updated',
      version: 2,
    });
    expect(ok(await service.status()).rails[0]).not.toHaveProperty('pending');
  }, 60_000);

  it('a policy that does not parse fails status, naming the file', async () => {
    const { service, home } = open();
    mkdirSync(home, { recursive: true });
    writeFileSync(policyPath(home), '{"v": 1, "caps": {"per_tx_usdc": 5}}', { mode: 0o600 });
    const answer = (await service.status()) as FailureAnswer;
    expect(answer).toMatchObject({ ok: false, exit: 1, rule: 'internal' });
    expect(answer.why).toContain(policyPath(home));
  });
});

describe('status says where the RPC and the backup are', () => {
  const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

  it('one AGENTPAY_SOLANA_RPC_URL serves every chain: read once, under the chain it serves', async () => {
    const url = 'https://rpc.example/secret-path?api-key=abc';
    const rpc = fakeRpc((_url, request) => {
      if (request.method === 'getGenesisHash') return { result: DEVNET_GENESIS };
      if (request.method === 'getBalance') return { result: { context: { slot: 9 }, value: 42 } };
      return { error: { code: -32602, message: 'Invalid param: could not find account' } };
    });
    const { service, home } = open(
      { AGENTPAY_UNLOCK: 'file', AGENTPAY_SOLANA_RPC_URL: url },
      { fetch: rpc.fetch },
    );
    ok(await service.walletNew({ chain: 'solana' }));
    const policy = defaultPolicy();
    policy.solana.rpc = { [SOLANA_MAINNET]: 'https://unused.example' };
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });

    const answer = ok(await service.status());
    const lines = { rpc: 'https://rpc.example', rpc_from: 'AGENTPAY_SOLANA_RPC_URL' };
    expect(family(answer, 'solana').balances).toEqual([
      { chain: SOLANA_DEVNET, asset: 'SOL', amount: '42', ...lines },
      { chain: SOLANA_DEVNET, asset: 'USDC', amount: '0', ...lines },
    ]);
    expect(family(answer, 'solana').balances_error).toBeUndefined();
    expect(answer.rpc_note).toContain('AGENTPAY_SOLANA_RPC_URL is set');
    expect(answer.rpc_note).toContain('serves every Solana chain');
    expect(answer.rpc_note).toContain(`it serves ${SOLANA_DEVNET}`);
    expect(JSON.stringify(answer)).not.toContain('api-key');
    expect(JSON.stringify(answer)).not.toContain('secret-path');
    expect(rpc.asked.every((a) => a.url === url)).toBe(true);
  }, 60_000);

  it('an AGENTPAY_SOLANA_RPC_URL that does not say its chain: no balances, and why', async () => {
    const rpc = fakeRpc(() => ({ error: { code: -32601, message: 'Method not found' } }));
    const { service } = open(
      { AGENTPAY_UNLOCK: 'file', AGENTPAY_SOLANA_RPC_URL: 'https://rpc.example' },
      { fetch: rpc.fetch },
    );
    ok(await service.walletNew({ chain: 'solana' }));
    const answer = ok(await service.status());
    const solana = family(answer, 'solana');
    expect(solana.balances).toEqual([]);
    expect(solana.balances_error).toContain('did not say which chain it serves');
    expect(answer.rpc_note).toContain('did not say which chain it serves');
  }, 60_000);

  it("names the RPC each kind of read uses, and says once when the owner's is public", async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await service.walletNew({ chain: 'solana' }));
    const answer = ok(await service.status());
    expect(answer.rpc_reads).toEqual([
      {
        chain: SOLANA_MAINNET,
        pre_sign: 'https://api.mainnet.solana.com',
        pre_sign_from: 'public',
        owner_reads: 'https://api.mainnet.solana.com',
        owner_reads_from: 'public',
      },
    ]);
    expect(answer.owner_rpc_note).toContain(
      `the public endpoint https://api.mainnet.solana.com on ${SOLANA_MAINNET}`,
    );
    expect(answer.owner_rpc_note).toContain(
      "this wallet's address is sent there when a cap is checked",
    );
    expect(answer.owner_rpc_note).toContain("the policy's rpc field");
    expect(answer.owner_rpc_note).toContain(policyPath(home));
    expect(answer.owner_rpc_note).not.toMatch(/\{|agentpay |AGENTPAY_/);
  }, 60_000);

  it('as the caller, the pre-sign checks may take a listed override, the owner-only reads never', async () => {
    const caller = 'https://caller.example/key-path?api-key=abc';
    const { service, home } = open(
      { AGENTPAY_UNLOCK: 'file', AGENTPAY_SOLANA_RPC_URL: caller },
      { envOwner: 'caller' },
    );
    ok(await service.walletNew({ chain: 'solana' }));
    const policy = defaultPolicy();
    policy.rpc = {
      [SOLANA_MAINNET]: ['https://owner.example/v1?key=own', caller],
      [SOLANA_DEVNET]: ['https://devnet-owner.example'],
    };
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });
    const answer = ok(await service.status());
    expect(answer.rpc_reads).toEqual([
      {
        chain: SOLANA_MAINNET,
        pre_sign: 'https://caller.example',
        pre_sign_from: 'AGENTPAY_SOLANA_RPC_URL',
        owner_reads: 'https://owner.example',
        owner_reads_from: 'policy',
      },
      {
        chain: SOLANA_DEVNET,
        pre_sign: 'https://caller.example',
        pre_sign_from: 'AGENTPAY_SOLANA_RPC_URL',
        owner_reads: 'https://devnet-owner.example',
        owner_reads_from: 'policy',
      },
    ]);
    expect(answer.owner_rpc_note).toBeNull();
    expect(JSON.stringify(answer.rpc_reads)).not.toMatch(/key|abc/);
  }, 60_000);

  it('names the home, and that a new wallet has no other copy until it is exported', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const made = ok(await service.walletNew({ chain: 'solana' }));
    const before = ok(await service.status());
    expect(before.home).toBe(home);
    expect(family(before, 'solana').backup).toContain('no other copy of this key exists');
    expect(family(before, 'solana').backup).toContain(
      'agentpay wallet export --name solana --out <file>',
    );

    const out = join(root, 'solana-backup.json');
    const exported = ok(
      await service.walletExport({
        name: 'solana',
        out,
        confirm: { interactive: true, ask: async () => made.address },
      }),
    );
    expect(exported).toEqual({ ok: true, address: made.address, path: out });
    const after = family(ok(await service.status()), 'solana');
    expect(after.backup).toContain(`exported to ${out}`);
  }, 60_000);

  it('export through the service with no terminal is the usage failure line', async () => {
    const { service } = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await service.walletNew({ chain: 'solana' }));
    const answer = (await service.walletExport({
      name: 'solana',
      out: join(root, 'k.json'),
      confirm: { interactive: false, ask: async () => '' },
    })) as FailureAnswer;
    expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
    expect(answer.why).toContain('interactive terminal');
  }, 60_000);
});

describe('status shows a stand-in', () => {
  it('names the built-in publisher a listed loopback pin stands in for, and nothing for others', async () => {
    const local = 'http://127.0.0.1:43602';
    const payload = JSON.parse(
      readFileSync(
        new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
        'utf8',
      ),
    ) as RailsPayload;
    // A local Make.fun server's file: its own id and origin, Make.fun's texts as they are.
    payload.id = '127.0.0.1';
    payload.origins = [local];
    const signer = throwawaySigner();
    const railsFile = serializeRailsEnvelope(
      await sealRails(encodeRailsPayload(payload), [signer]),
    );
    const served: typeof fetch = async (input, init) =>
      new URL(String(input)).origin === local ? new Response(railsFile) : offline(input, init);
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' }, { fetch: served });
    ok(await service.walletNew({ chain: 'solana' }));
    const policy = defaultPolicy();
    policy.rails.publishers = [{ id: '127.0.0.1', origin: local, stands_in_for: 'make.fun' }];
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });

    expect(ok(await service.railsAdd({ source: local }))).toMatchObject({
      applied: 'pinned',
      id: '127.0.0.1',
      stands_in_for: 'make.fun',
    });
    const answer = ok(await service.status());
    expect(answer.rails).toEqual([
      {
        id: '127.0.0.1',
        stands_in_for: 'make.fun',
        cluster: SOLANA_MAINNET,
        version: 1,
        issued_at: payload.issued_at,
        signers: [signer.address],
        origins: [local],
        path: join(home, 'rails', `127.0.0.1.${SOLANA_MAINNET}.json`),
      },
    ]);
    expect(ok(await service.railsList()).rails).toEqual(answer.rails);

    // The owner drops the field: the pin stays, and no longer stands in for anyone.
    policy.rails.publishers = [{ id: '127.0.0.1', origin: local }];
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });
    const after = ok(await service.status()).rails;
    expect(after).toHaveLength(1);
    expect(after[0]).not.toHaveProperty('stands_in_for');
  }, 60_000);
});

describe('status shows the daily SOL cap and the caps on other mints', () => {
  it('names sol_per_day_lamports with what is left of it today, and the mint caps as the policy has them', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await service.walletNew({ chain: 'solana' }));
    const mint = 'So11111111111111111111111111111111111111112';
    const policy = defaultPolicy();
    policy.solana.sol_per_day_lamports = 5_000_000;
    policy.solana.mint_caps = { [SOLANA_DEVNET]: { [mint]: { per_tx: '10', per_day: '20' } } };
    writeFileSync(policyPath(home), formatPolicy(policy), { mode: 0o600 });
    const window = new SpendWindow({
      perCall: 25_000_000n,
      perDay: 100_000_000n,
      selfFeeLamportsPerDay: 100_000n,
      solPerDayLamports: 5_000_000n,
      file: join(home, 'wallets', 'mcp-spend.json'),
    });
    window.reserveTransaction('sol_rent', {
      amount: 0n,
      lamports: 5_000n,
      solLamports: 1_488_440n,
    });

    const answer = ok(await service.status());
    expect(answer.caps).toMatchObject({
      sol_cap_lamports: '10000000',
      sol_per_day_lamports: '5000000',
      sol_left_lamports: '3511560',
      // No allowance and no USDC limit written, so none is left of either: null.
      self_fee_lamports_per_day: null,
      self_fee_left_lamports: null,
      per_tx_usdc: null,
      per_day_usdc: null,
      left_today_usdc: null,
      caps_from: 'none',
      mint_caps: { [SOLANA_DEVNET]: { [mint]: { per_tx: '10', per_day: '20' } } },
    });
    // policy show prints the file, the new fields with it.
    const shown = ok(await service.policyShow());
    expect(shown.policy.solana).toMatchObject({
      sol_per_day_lamports: 5_000_000,
      mint_caps: { [SOLANA_DEVNET]: { [mint]: { per_tx: '10', per_day: '20' } } },
    });
  }, 60_000);
});
