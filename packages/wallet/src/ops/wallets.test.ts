import { randomBytes } from 'node:crypto';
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
import {
  AddressAnswerSchema,
  type FailureAnswer,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  WalletNewAnswerSchema,
} from '@agentpay/solana/contract';
import { base58Decode, encodingsOf } from '@agentpay/solana/keys';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome, WalletService } from '../api.ts';
import { DEFAULT_POLICY_TEXT, defaultPolicy, formatPolicy, policyPath } from '../policy.ts';
import { openWalletService, type WalletServiceOptions } from '../service.ts';
import type { Env } from '../unlock.ts';
import { addressOf } from '../vault.ts';

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-wallets-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** An OS store that never answers, as on a machine with no keychain: the unlock file is used. */
async function silentStore(): Promise<never> {
  throw new Error('no OS store in these tests');
}

/** No network in these tests: every RPC call fails as an unreachable one. */
const offline: typeof fetch = async () => {
  throw new Error('no network in these tests');
};

let homes = 0;
interface Opened {
  service: WalletService;
  home: string;
  /** What the service wrote for the owner on standard error. */
  notes: string[];
}

/** A service over a fresh `AGENTPAY_HOME` in the temp root: no OS store, no network, no TTY. */
function open(env: Env = {}, extra: Partial<WalletServiceOptions> = {}): Opened {
  const home = join(root, `agentpay-${homes++}`);
  const notes: string[] = [];
  const service = openWalletService({
    env: { AGENTPAY_HOME: home, HOME: userHome, ...env },
    envOwner: 'operator',
    userHome,
    keyring: silentStore,
    fetch: offline,
    cwd: root,
    stderr: (line) => notes.push(line),
    ...extra,
  });
  return { service, home, notes };
}

function ok<T>(outcome: Outcome<T>): T {
  if ((outcome as { ok: boolean }).ok !== true) {
    throw new Error(`expected an ok answer, got ${JSON.stringify(outcome)}`);
  }
  return outcome as T;
}

function failed<T>(outcome: Outcome<T>): FailureAnswer {
  expect((outcome as { ok: boolean }).ok).toBe(false);
  return outcome as FailureAnswer;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

/** A fresh Solana key file in the form the Make.fun kit writes, and the key's ten encodings. */
function solanaKeyFile(
  dir: string,
  name: string,
): { file: string; address: string; secrets: string[] } {
  const seed = new Uint8Array(randomBytes(32));
  const address = addressOf('solana', seed);
  const secrets = encodingsOf(seed, base58Decode(address)).map((e) => e.text);
  const keypair = encodingsOf(seed, base58Decode(address)).find((e) => e.name === 'json-keypair');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, keypair?.text ?? '', { mode: 0o600 });
  return { file, address, secrets };
}

describe('wallet new', () => {
  it('on an empty home makes the vault, the policy and the unlock source, with no TTY and no key out', async () => {
    const { service, home } = open();
    expect(existsSync(home)).toBe(false);

    const answer = ok(await service.walletNew({ chain: 'solana' }));
    expect(WalletNewAnswerSchema.parse(answer)).toEqual(answer);
    expect(answer).toMatchObject({
      wallet: 'solana',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
    });

    // The vault file and its directory are owner-only; the wallet is in use for its family.
    const wallets = join(home, 'wallets');
    expect(mode(wallets)).toBe(0o700);
    expect(mode(join(wallets, 'solana.vault.json'))).toBe(0o600);
    expect(readFileSync(join(wallets, 'active.solana'), 'utf8').trim()).toBe('solana');
    // The OS store did not answer, so the unlock secret is the file tier's, made with no prompt.
    expect(mode(join(home, 'unlock'))).toBe(0o600);
    // The policy is the defaults, written as a file that names no caps.
    expect(readFileSync(policyPath(home), 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).not.toHaveProperty('caps');
    expect(mode(policyPath(home))).toBe(0o600);

    // The sealed key is the address's, and none of its encodings is in the answer.
    const envelope = JSON.parse(readFileSync(join(wallets, 'solana.vault.json'), 'utf8')) as {
      address: string;
      unlock: string;
      fingerprints: string[];
    };
    expect(envelope.address).toBe(answer.address);
    expect(envelope.unlock).toBe('file');
    expect(envelope.fingerprints).toHaveLength(10);

    const listed = ok(await service.walletList());
    expect(listed.wallets).toEqual([
      expect.objectContaining({ name: 'solana', family: 'solana', in_use: true, retired: null }),
    ]);
    const address = ok(await service.address({}));
    expect(address).toEqual({
      ok: true,
      address: answer.address,
      wallet: 'solana',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
    });
  }, 60_000);

  it('a second new does not replace the wallet in use, nor the policy the owner wrote', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const first = ok(await service.walletNew({ chain: 'solana' }));
    const owners = { ...defaultPolicy(), caps: { per_tx_usdc: '1', per_day_usdc: '2' } };
    writeFileSync(policyPath(home), formatPolicy(owners), { mode: 0o600 });

    const second = ok(await service.walletNew({ chain: SOLANA_MAINNET }));
    expect(second.wallet).toBe('solana-2');
    expect(second.address).not.toBe(first.address);
    const evm = ok(await service.walletNew({ chain: 'eip155:8453' }));
    expect(evm).toMatchObject({ wallet: 'evm', chain: 'eip155:8453', tier: 'encrypted-file' });
    expect(AddressAnswerSchema.parse(evm)).toEqual(evm);
    const named = ok(await service.walletNew({ chain: 'solana', name: 'trading' }));
    expect(named.wallet).toBe('trading');

    const inUse = ok(await service.walletList()).wallets.filter((w) => w.in_use);
    expect(inUse.map((w) => w.name).sort()).toEqual(['evm', 'solana']);
    expect(ok(await service.address({})).address).toBe(first.address);
    expect(ok(await service.address({ chain: 'eip155:8453' })).address).toBe(evm.address);
    expect(readFileSync(policyPath(home), 'utf8')).toBe(formatPolicy(owners));

    // `wallet use` moves it, and only for its family.
    expect(ok(await service.walletUse({ name: 'solana-2' }))).toEqual({
      ok: true,
      wallet: 'solana-2',
      family: 'solana',
      address: second.address,
    });
    expect(ok(await service.address({})).address).toBe(second.address);
    expect(ok(await service.address({ chain: 'eip155:1' })).address).toBe(evm.address);
  }, 60_000);

  it('refuses a name taken or malformed and a chain it does not serve, making nothing', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await service.walletNew({ chain: 'solana' }));
    const taken = failed(await service.walletNew({ chain: 'eip155:8453', name: 'solana' }));
    expect(taken).toMatchObject({ exit: 2, rule: 'usage' });
    expect(taken.why).toContain('already');
    const malformed = failed(await service.walletNew({ chain: 'solana', name: '../escape' }));
    expect(malformed).toMatchObject({ exit: 2, rule: 'usage' });
    const chain = failed(await service.walletNew({ chain: 'bitcoin' }));
    expect(chain.exit).toBe(2);
    expect(ok(await service.walletList()).wallets.map((w) => w.name)).toEqual(['solana']);
    expect(existsSync(join(home, 'wallets', 'evm.vault.json'))).toBe(false);
  }, 60_000);
});

describe('wallet import', () => {
  it('a Solana wallet gets the self-paid fee allowance in force (none unless the owner writes one), written as the default policy', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const key = solanaKeyFile(join(root, 'keys'), 'id.json');
    const answer = ok(await service.walletImport({ file: key.file }));
    expect(answer).toEqual({
      ok: true,
      wallet: 'solana',
      address: key.address,
      family: 'solana',
      tier: 'encrypted-file',
      source: 'kept',
      source_path: key.file,
      source_why: expect.stringContaining('retired only when asked'),
      self_fee: {
        // No daily limit on the fees it pays for itself.
        self_fee_lamports_per_day: null,
        sol_cap_lamports: '10000000',
        sol_per_day_lamports: '50000000',
        policy_path: policyPath(home),
      },
      copies: expect.stringContaining('the leak this wallet was made to stop'),
    });
    for (const secret of key.secrets) expect(JSON.stringify(answer)).not.toContain(secret);
    expect(readFileSync(policyPath(home), 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    expect(ok(await service.address({})).address).toBe(key.address);
  }, 60_000);

  it("keeps an owner's strict mode, and says so", async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    mkdirSync(home, { recursive: true });
    const strict = defaultPolicy();
    strict.solana.self_fee_lamports_per_day = 0;
    strict.solana.sol_cap_lamports = 0;
    writeFileSync(policyPath(home), formatPolicy(strict), { mode: 0o600 });
    const key = solanaKeyFile(join(root, 'keys'), 'strict.json');
    const answer = ok(await service.walletImport({ file: key.file }));
    expect(answer.self_fee).toEqual({
      self_fee_lamports_per_day: '0',
      sol_cap_lamports: '0',
      sol_per_day_lamports: '50000000',
      policy_path: policyPath(home),
    });
    expect(readFileSync(policyPath(home), 'utf8')).toBe(formatPolicy(strict));
  }, 60_000);

  it('retires a kit key file when asked, answers an EVM wallet with no self-fee line, and refuses a second copy', async () => {
    const { service } = open({ AGENTPAY_UNLOCK: 'file' });
    const kit = solanaKeyFile(join(root, 'kit'), 'makefun-keypair.json');
    const retired = ok(
      await service.walletImport({ file: 'kit/makefun-keypair.json', retireSource: true }),
    );
    expect(retired).toMatchObject({ source: 'retired', source_path: kit.file, source_why: null });
    expect(existsSync(kit.file)).toBe(false);

    const evmKey = randomBytes(32);
    const evmFile = join(root, 'keys', 'evm.key');
    mkdirSync(join(root, 'keys'), { recursive: true });
    writeFileSync(evmFile, `0x${evmKey.toString('hex')}\n`, { mode: 0o600 });
    const evm = ok(await service.walletImport({ file: evmFile, chain: 'eip155:8453' }));
    expect(evm).toMatchObject({
      wallet: 'evm',
      family: 'evm',
      address: privateKeyToAccount(bytesToHex(evmKey)).address,
      self_fee: null,
    });

    const again = solanaKeyFile(join(root, 'keys'), 'other.json');
    ok(await service.walletImport({ file: again.file, name: 'other' }));
    const twice = failed(await service.walletImport({ file: again.file }));
    expect(twice).toMatchObject({ exit: 2, rule: 'usage' });
    expect(twice.why).toContain(again.address);
  }, 60_000);
});

describe('--rpc at wallet new and wallet import: the first policy', () => {
  const STUB = 'http://127.0.0.1:43401/rpc?api-key=sekret';
  const STUB_ORIGIN = 'http://127.0.0.1:43401';

  /** An RPC that refuses every request with HTTP 403, recording the URL each was sent to. */
  function refusingRpc() {
    const asked: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      asked.push(input instanceof Request ? input.url : String(input));
      return new Response('Forbidden', { status: 403, statusText: 'Forbidden' });
    }) as typeof globalThis.fetch;
    return { fetch, asked };
  }

  it('wallet new with no policy writes the URL under rpc and as solana.rpc, and a later payment reads only it', async () => {
    const rpc = refusingRpc();
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' }, { fetch: rpc.fetch });
    const made = ok(await service.walletNew({ chain: 'solana', rpc: [STUB] }));
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).toEqual({
      v: 1,
      rpc: { [SOLANA_MAINNET]: [STUB] },
      solana: { rpc: { [SOLANA_MAINNET]: STUB } },
    });
    expect(mode(policyPath(home))).toBe(0o600);
    // The answer is the contract's line: nothing of the URL in it.
    expect(JSON.stringify(made)).not.toContain('sekret');
    const shown = ok(await service.policyShow());
    expect(shown.rpc_reads).toEqual([
      {
        chain: SOLANA_MAINNET,
        pre_sign: STUB_ORIGIN,
        pre_sign_from: 'policy',
        owner_reads: STUB_ORIGIN,
        owner_reads_from: 'policy',
      },
    ]);

    // A payment's reads go to the owner's RPC alone, which refuses: the refusal says so by its
    // origin, names the policy's rpc field as the owner's step, and nothing is signed.
    const to = addressOf('solana', new Uint8Array(randomBytes(32)));
    const refused = failed(await service.send({ to, amount: '1', chain: 'solana' }));
    expect(refused).toMatchObject({ exit: 6, rule: 'chain_read_failed' });
    expect(refused.why.startsWith(`the RPC at ${STUB_ORIGIN} refused this machine's address`)).toBe(
      true,
    );
    expect(refused.why).toContain("the policy's rpc field");
    expect(refused.why).toContain("the policy file is the wallet owner's to change");
    expect(refused.why).not.toContain('sekret');
    expect(rpc.asked.length).toBeGreaterThan(0);
    expect(rpc.asked.every((url) => url === STUB)).toBe(true);
  }, 60_000);

  it('is refused as usage once a policy file exists, naming the field, and makes nothing', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    mkdirSync(home, { recursive: true });
    writeFileSync(policyPath(home), DEFAULT_POLICY_TEXT, { mode: 0o600 });
    const refused = failed(await service.walletNew({ chain: 'solana', rpc: [STUB] }));
    expect(refused).toMatchObject({ exit: 2, rule: 'usage' });
    expect(refused.why).toContain('--rpc is refused');
    expect(refused.why).toContain('rpc field');
    expect(refused.why).toContain("the policy file is the wallet owner's to change");
    expect(refused.why).toContain(policyPath(home));
    expect(refused.why).not.toContain('127.0.0.1');
    expect(refused.why).not.toMatch(/\{|agentpay /);
    expect(readFileSync(policyPath(home), 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    expect(existsSync(join(home, 'wallets', 'solana.vault.json'))).toBe(false);

    const key = solanaKeyFile(join(root, 'keys'), 'id.json');
    const imported = failed(
      await service.walletImport({ file: key.file, chain: 'solana', rpc: [STUB] }),
    );
    expect(imported).toMatchObject({ exit: 2, rule: 'usage' });
    expect(existsSync(join(home, 'wallets', 'solana.vault.json'))).toBe(false);
    expect(existsSync(key.file)).toBe(true);
  }, 60_000);

  it('a first policy that loses the race to its file refuses with nothing made or retired', async () => {
    // The reservation is one exclusive create, made before any key: a file that got there first
    // (here, before the call) wins, and the import neither seals nor retires anything.
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    mkdirSync(home, { recursive: true });
    writeFileSync(policyPath(home), '{"v": 1}\n', { mode: 0o600 });
    const key = solanaKeyFile(join(root, 'keys'), 'id.json');
    const refused = failed(
      await service.walletImport({
        file: key.file,
        chain: 'solana',
        rpc: [STUB],
        retireSource: true,
      }),
    );
    expect(refused).toMatchObject({ exit: 2, rule: 'usage' });
    expect(refused.why).toContain('Nothing was made');
    expect(existsSync(key.file)).toBe(true);
    expect(existsSync(join(home, 'wallets', 'solana.vault.json'))).toBe(false);
    expect(readFileSync(policyPath(home), 'utf8')).toBe('{"v": 1}\n');
  }, 60_000);

  it('a key that is not made takes its reserved first policy back', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const notes = join(root, 'notes.txt');
    writeFileSync(notes, 'not a key', { mode: 0o600 });
    failed(await service.walletImport({ file: notes, chain: 'solana', rpc: [STUB] }));
    expect(existsSync(policyPath(home))).toBe(false);
    const bad = failed(await service.walletNew({ chain: 'solana', name: '../up', rpc: [STUB] }));
    expect(bad).toMatchObject({ exit: 2, rule: 'usage' });
    expect(existsSync(policyPath(home))).toBe(false);
    // With nothing reserved, the same --rpc then works.
    ok(await service.walletNew({ chain: 'solana', rpc: [STUB] }));
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8')).rpc).toEqual({
      [SOLANA_MAINNET]: [STUB],
    });
  }, 60_000);

  it("a caller override the policy does not list is refused with the owner's step first", async () => {
    const { service } = open(
      { AGENTPAY_UNLOCK: 'file', AGENTPAY_SOLANA_RPC_URL: 'https://unlisted.example/k?x=1' },
      { envOwner: 'caller' },
    );
    const refused = failed(await service.status());
    expect(refused).toMatchObject({ exit: 2, rule: 'usage' });
    expect(
      refused.why.startsWith(
        'AGENTPAY_SOLANA_RPC_URL names an RPC the policy does not list for any chain, so it is ' +
          "refused: listing it under the policy's rpc field for the chain, in ",
      ),
    ).toBe(true);
    expect(refused.why).toContain("is the wallet owner's step, and the policy file is the wallet");
    expect(refused.why).not.toContain('unlisted.example');
  }, 60_000);

  it('wallet import takes it with --chain, and asks for --chain without one', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const key = solanaKeyFile(join(root, 'keys'), 'id.json');
    const bare = failed(await service.walletImport({ file: key.file, rpc: [STUB] }));
    expect(bare).toMatchObject({ exit: 2, rule: 'usage' });
    expect(bare.why).toContain('give --chain with it');
    expect(existsSync(policyPath(home))).toBe(false);

    const second = 'https://rpc.example/two';
    const answer = ok(
      await service.walletImport({ file: key.file, chain: SOLANA_DEVNET, rpc: [STUB, second] }),
    );
    expect(answer.address).toBe(key.address);
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).toEqual({
      v: 1,
      rpc: { [SOLANA_DEVNET]: [STUB, second] },
      solana: { rpc: { [SOLANA_DEVNET]: STUB } },
    });
  }, 60_000);

  it('an EVM chain is written under rpc only; a URL that is not http(s) is usage, never repeated', async () => {
    const { service, home } = open({ AGENTPAY_UNLOCK: 'file' });
    const bad = failed(await service.walletNew({ chain: 'solana', rpc: ['ftp://sekret.example'] }));
    expect(bad).toMatchObject({ exit: 2, rule: 'usage' });
    expect(bad.why).not.toContain('sekret');
    expect(existsSync(policyPath(home))).toBe(false);

    ok(await service.walletNew({ chain: 'eip155:8453', rpc: ['https://base.example'] }));
    expect(JSON.parse(readFileSync(policyPath(home), 'utf8'))).toEqual({
      v: 1,
      rpc: { 'eip155:8453': ['https://base.example'] },
    });
  }, 60_000);
});

describe('discover, policy show, rails', () => {
  it('discover looks in the user home and cwd, by address only, marking what the vault holds', async () => {
    const { service } = open({ AGENTPAY_UNLOCK: 'file' });
    const held = solanaKeyFile(join(userHome, '.makefun', 'keypairs'), 'agent.json');
    const loose = solanaKeyFile(join(userHome, '.config', 'solana'), 'id.json');
    ok(await service.walletImport({ file: held.file, retireSource: false }));
    const found = ok(await service.walletDiscover());
    expect(found.found).toEqual([
      { path: held.file, family: 'solana', address: held.address, wallet: 'solana' },
      { path: loose.file, family: 'solana', address: loose.address, wallet: null },
    ]);
    for (const secret of [...held.secrets, ...loose.secrets]) {
      expect(JSON.stringify(found)).not.toContain(secret);
    }
  }, 60_000);

  it('policy show answers the defaults and the path before a file exists, narrowed by the env', async () => {
    const { service, home } = open({
      AGENTPAY_BUDGET_PER_CALL: '2',
      AGENTPAY_BUDGET_PER_DAY: '10',
    });
    const shown = ok(await service.policyShow());
    expect(shown).toEqual({
      ok: true,
      path: policyPath(home),
      exists: false,
      policy: defaultPolicy(),
      caps: {
        per_tx_usdc: '2000000',
        per_day_usdc: '10000000',
        narrowed_by: [],
        operator_budget: {
          per_tx_usdc: '2000000',
          per_day_usdc: '10000000',
          from: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
        },
        operator_budget_needs: null,
        caps_from: 'budget',
        caps_set_by: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
      },
      rpc_reads: [
        {
          chain: SOLANA_MAINNET,
          pre_sign: 'https://api.mainnet.solana.com',
          pre_sign_from: 'public',
          owner_reads: 'https://api.mainnet.solana.com',
          owner_reads_from: 'public',
        },
      ],
    });
    mkdirSync(home, { recursive: true });
    writeFileSync(policyPath(home), '{"v": 2}', { mode: 0o600 });
    const broken = failed(await service.policyShow());
    expect(broken).toMatchObject({ exit: 1, rule: 'internal' });
    expect(broken.why).toContain(policyPath(home));
  });

  it("policy show says who set the caps: after wallet new the operator's budget, never 25 and 100", async () => {
    const { service, home } = open({
      AGENTPAY_UNLOCK: 'file',
      AGENTPAY_BUDGET_PER_CALL: '250',
      AGENTPAY_BUDGET_PER_DAY: '1000',
    });
    ok(await service.walletNew({ chain: 'solana' }));
    ok(await service.walletNew({ chain: 'solana' }));
    // A second wallet new never adds caps to the file the first wrote.
    expect(readFileSync(policyPath(home), 'utf8')).toBe(DEFAULT_POLICY_TEXT);
    const shown = ok(await service.policyShow());
    expect(shown).toMatchObject({
      exists: true,
      caps: {
        per_tx_usdc: '250000000',
        per_day_usdc: '1000000000',
        narrowed_by: [],
        caps_from: 'budget',
        caps_set_by: ['AGENTPAY_BUDGET_PER_CALL', 'AGENTPAY_BUDGET_PER_DAY'],
      },
    });

    const unset = open({ AGENTPAY_UNLOCK: 'file' });
    ok(await unset.service.walletNew({ chain: 'solana' }));
    // Nobody set a number, so there is no limit.
    expect(ok(await unset.service.policyShow())).toMatchObject({
      caps: {
        per_tx_usdc: null,
        per_day_usdc: null,
        operator_budget: null,
        caps_from: 'none',
        caps_set_by: [],
      },
    });

    writeFileSync(
      policyPath(home),
      JSON.stringify({ v: 1, caps: { per_tx_usdc: '30', per_day_usdc: '300' } }),
      { mode: 0o600 },
    );
    expect(ok(await service.policyShow())).toMatchObject({
      caps: {
        per_tx_usdc: '30000000',
        per_day_usdc: '300000000',
        narrowed_by: [],
        caps_from: 'file',
        caps_set_by: [`caps in ${policyPath(home)}`],
      },
    });
  }, 60_000);

  it('rails list is empty before any add, and a file that is not rails is refused', async () => {
    const { service } = open();
    expect(ok(await service.railsList())).toEqual({ ok: true, rails: [] });
    const missing = failed(await service.railsAdd({ source: join(root, 'nothing.json') }));
    expect(missing).toMatchObject({ exit: 2, rule: 'usage' });
    const evmChain = failed(await service.railsList({ chain: 'eip155:8453' }));
    expect(evmChain.exit).toBe(2);
  });
});

describe('address through the service', () => {
  it('answers the operator env key for an EVM chain with tier plain-file, never the vault', async () => {
    const key = randomBytes(32);
    const file = join(root, 'operator.key');
    writeFileSync(file, `0x${key.toString('hex')}\n`, { mode: 0o600 });
    const { service } = open({ AGENTPAY_UNLOCK: 'file', AGENTPAY_KEY_FILE: file });
    const vaultEvm = ok(await service.walletNew({ chain: 'eip155:8453' }));

    const answer = ok(await service.address({ chain: 'eip155:8453' }));
    expect(answer).toEqual({
      ok: true,
      address: privateKeyToAccount(bytesToHex(key)).address,
      wallet: 'AGENTPAY_KEY_FILE',
      chain: 'eip155:8453',
      tier: 'plain-file',
    });
    expect(AddressAnswerSchema.parse(answer)).toEqual(answer);
    expect(JSON.stringify(answer)).not.toContain(key.toString('hex'));
    // Named, the vault's wallet still answers.
    expect(ok(await service.address({ chain: 'eip155:8453', wallet: 'evm' })).address).toBe(
      vaultEvm.address,
    );

    const inline = open({ AGENTPAY_PRIVATE_KEY: `0x${key.toString('hex')}` });
    expect(ok(await inline.service.address({ chain: 'eip155:1' }))).toMatchObject({
      wallet: 'AGENTPAY_PRIVATE_KEY',
      tier: 'plain-file',
    });
    const both = open({ AGENTPAY_PRIVATE_KEY: '0x01', AGENTPAY_KEY_FILE: file });
    const refused = failed(await both.service.address({ chain: 'eip155:1' }));
    expect(refused).toMatchObject({ exit: 2, rule: 'usage' });
    expect(refused.why).not.toContain(key.toString('hex'));
  }, 60_000);

  it('a retired wallet answers the contract line, and its note goes to stderr only', async () => {
    const { service, home, notes } = open({ AGENTPAY_UNLOCK: 'file' });
    const made = ok(await service.walletNew({ chain: 'solana' }));
    const path = join(home, 'wallets', 'solana.vault.json');
    const envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    envelope.retired = '2026-11-20T00:00:00.000Z';
    writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });

    const answer = ok(await service.address({ wallet: 'solana' }));
    expect(AddressAnswerSchema.parse(answer)).toEqual(answer);
    expect(answer.address).toBe(made.address);
    expect(JSON.stringify(answer)).not.toContain('retired');
    expect(notes).toEqual([expect.stringContaining('was retired at 2026-11-20T00:00:00.000Z')]);
  }, 60_000);
});
