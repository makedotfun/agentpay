import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
} from '@agentpay/solana/contract';
import {
  compileWire,
  type FixtureKeyOptions,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  legsTo,
  transferCheckedInstruction,
} from '@agentpay/solana/fixtures';
import {
  type EntryFeeFixture,
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  type MakefunTexts,
  makefunKeys,
  makefunWorld,
  mergeChainStates,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WalletService } from '../api.ts';
import { runSignerd, type Signerd } from '../daemon.ts';
import { type SpendCaps, signTransaction } from '../ops/sign-transaction.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { openLocalWalletService, openWalletService, signerSocketOf } from '../service.ts';
import { ownerOnlyWhy, request, SIGNER_REQUEST_MAX_BYTES } from '../socket.ts';
import {
  STAND_IN_ORIGIN,
  STAND_IN_WELL_KNOWN,
  standInPolicy,
  standInRails,
  standInTexts,
} from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * The signer daemon on a temp socket, as the same user: the signer's home holds the
 * wallet, the policy and the window; the client's home is empty and stays so. Make.fun's signed
 * test rails are served by a local Make.fun server the signer's policy lists as standing in for
 * make.fun, and the chain from a JSON-RPC stub.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
const RPC_URL = 'http://127.0.0.1:43211';
const USDC = 1_000_000n;
const TIER = { tier: 'separate-principal', hijack_bound: 'policy' } as const;

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await standInRails(keys)).file;
});

let root: string;
const daemons: Signerd[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-signerd-'));
  mkdirSync(join(root, 'user'));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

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

/** The web the signer sees: the stand-in's rails, the RPC stub over `chain`, nothing else. */
function webOf(chain: { state: MakefunChainState | undefined }): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === STAND_IN_WELL_KNOWN) return new Response(railsFile);
    if (!url.startsWith(RPC_URL)) return new Response('', { status: 404 });
    const call = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    const context = { slot: 1 };
    const list = (call.params?.[0] ?? []) as string[];
    const accounts = (chain.state?.accounts ?? new Map()) as ReadonlyMap<string, AccountOwnerInfo>;
    let answer: Record<string, unknown>;
    switch (call.method) {
      case 'isBlockhashValid':
        answer = {
          result: { context, value: (chain.state?.blockhashes ?? []).includes(String(list)) },
        };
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
        answer = { error: { code: -32601, message: `${call.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: call.id, ...answer });
  }) as typeof fetch;
}

const noStore = async (): Promise<never> => {
  throw new Error('the OS store is never asked in these tests');
};

interface Setup {
  signerHome: string;
  clientHome: string;
  socketPath: string;
  chain: { state: MakefunChainState | undefined };
  /** The signer's own user, in its own process. */
  owner: WalletService;
  /** The agent's side: only the socket. */
  client: WalletService;
  address: string;
  texts: MakefunTexts;
}

async function setup(): Promise<Setup> {
  const signerHome = join(root, 'signer');
  const clientHome = join(root, 'client');
  const socketPath = join(root, 's.sock');
  const userHome = join(root, 'user');
  const chain: { state: MakefunChainState | undefined } = { state: undefined };
  const fetch = webOf(chain);
  const signerEnv = {
    HOME: userHome,
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_SOLANA_RPC_URL: RPC_URL,
  };
  const owner = openLocalWalletService({
    env: { ...signerEnv, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
  });
  const made = await owner.walletNew({ chain: 'solana' });
  if (!made.ok) throw new Error(made.why);
  writeFileSync(policyPath(signerHome), JSON.stringify(standInPolicy()), { mode: 0o600 });
  const daemon = await runSignerd({
    home: signerHome,
    socketPath,
    env: signerEnv,
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
  });
  daemons.push(daemon);
  const client = openWalletService({
    env: { AGENTPAY_HOME: clientHome, HOME: userHome, AGENTPAY_SIGNER_SOCKET: socketPath },
    envOwner: 'caller',
  });
  return {
    signerHome,
    clientHome,
    socketPath,
    chain,
    owner,
    client,
    address: made.address,
    texts: standInTexts({
      wallet: made.address,
      other: keys.other.address,
      payout: keys.payout.address,
      issuedAt: ISSUED,
    }),
  };
}

/** Make.fun's house-paid entry fee for the wallet (a fresh reference, so fresh bytes). */
async function houseFee(s: Setup, amount?: bigint): Promise<EntryFeeFixture> {
  const world = await makefunWorld({
    ...keys,
    wallet: { address: s.address } as unknown as MakefunKeys['wallet'],
  });
  return entryFeeHousePaid(world, amount === undefined ? {} : { amount });
}

function failed(answer: unknown): FailureAnswer {
  return FailureAnswerSchema.parse(answer);
}

describe('the signer daemon, same user', () => {
  it('listens on a socket of mode 0660, and signs as in process but for the tier', async () => {
    const s = await setup();
    expect(statSync(s.socketPath).mode & 0o777).toBe(0o660);
    const fee = await houseFee(s);
    s.chain.state = fee.chain;
    const input = { transaction: fee.wire, chain: 'solana', origin: STAND_IN_ORIGIN };
    const local = await s.owner.signTransaction(input);
    expect(local.ok, JSON.stringify(local)).toBe(true);
    const remote = await s.client.signTransaction(input);
    expect(remote).toEqual({ ...local, ...TIER });
    SignTransactionAnswerSchema.parse(remote);

    const text = { bytes: textBytes(s.texts.entryV1), chain: 'solana', origin: STAND_IN_ORIGIN };
    const localText = await s.owner.signMessage(text);
    expect(localText.ok, JSON.stringify(localText)).toBe(true);
    expect(await s.client.signMessage(text)).toEqual({ ...localText, ...TIER });

    // The contract's address line names the tier and nothing more: no `hijack_bound` is added.
    const address = await s.owner.address({});
    expect(await s.client.address({})).toEqual({ ...address, tier: TIER.tier });
  }, 60_000);

  it('signs for a client whose home is empty, and leaves that home untouched', async () => {
    const s = await setup();
    const fee = await houseFee(s);
    s.chain.state = fee.chain;
    const signed = await s.client.signTransaction({
      transaction: fee.wire,
      chain: 'solana',
      origin: STAND_IN_ORIGIN,
    });
    expect(signed.ok, JSON.stringify(signed)).toBe(true);
    expect((signed as SignTransactionAnswer).signer).toBe(s.address);
    const listed = await s.client.walletList();
    expect(listed.ok && listed.wallets.map((w) => w.address)).toEqual([s.address]);
    const status = await s.client.status();
    if (!status.ok) throw new Error(status.why);
    expect(status.home).toBe(s.signerHome);
    expect(status.note).toBeNull();
    for (const wallet of status.wallets) {
      if (wallet.tier !== null) expect(wallet).toMatchObject(TIER);
    }
    expect(existsSync(s.clientHome)).toBe(false);
  }, 60_000);

  it('serves no policy change, import, new wallet, rails pin or approval', async () => {
    const s = await setup();
    for (const method of [
      'policySet',
      'walletImport',
      'walletNew',
      'walletUse',
      'walletExport',
      'railsAdd',
      'approvalsApprove',
      'approvalsDeny',
    ]) {
      const f = failed(await request(s.socketPath, method, {}));
      expect(f.exit, method).toBe(2);
      expect(f.rule, method).toBe('usage');
    }
    writeFileSync(join(root, 'key.json'), '[]');
    expect(failed(await s.client.walletImport({ file: join(root, 'key.json') })).exit).toBe(2);
    expect(failed(await s.client.walletNew({ chain: 'solana' })).exit).toBe(2);

    // A held text answers its approval id through the socket; the client cannot approve it.
    const merge = { bytes: textBytes(s.texts.merge), chain: 'solana', origin: STAND_IN_ORIGIN };
    const held = failed(await s.client.signMessage(merge));
    expect(held.exit, held.why).toBe(5);
    expect(held.rule).toBe('control_text');
    const id = held.approval_id ?? '';
    expect(id).toMatch(/^ap_[0-9a-f]{16}$/);
    expect(held.why).toContain(`approval ${id}: the wallet's owner alone can grant it`);
    expect(held.why).not.toContain('agentpay approvals approve');
    const typed = { interactive: true, ask: async () => id };
    expect(failed(await s.client.approvalsApprove({ id, confirm: typed })).exit).toBe(2);
    const listed = await s.client.approvalsList();
    expect(listed.ok && listed.approvals.map((a) => [a.id, a.state])).toEqual([[id, 'held']]);

    // The owner approves it in its own process, at a terminal; then the client's sign passes once.
    const approved = await s.owner.approvalsApprove({ id, confirm: typed });
    expect(approved.ok && approved.approval.state).toBe('approved');
    const signed = await s.client.signMessage(merge);
    expect(signed.ok, JSON.stringify(signed)).toBe(true);
    expect(signed).toMatchObject(TIER);
    expect(failed(await s.client.signMessage(merge)).exit).toBe(5);
  }, 60_000);

  it('refuses a request over 1 MiB, on the wire and before it is sent', async () => {
    const s = await setup();
    const answer = await new Promise<string>((done, fail) => {
      const conn = connect(s.socketPath);
      let text = '';
      conn.on('data', (chunk) => {
        text += chunk.toString('utf8');
      });
      conn.on('close', () => done(text));
      conn.on('error', fail);
      conn.write('x'.repeat(SIGNER_REQUEST_MAX_BYTES + 1));
    });
    const f = failed(JSON.parse(answer.trim()));
    expect(f.exit).toBe(2);
    expect(f.why).toContain('limit');

    const big = await s.client.signTransaction({
      transaction: 'A'.repeat(SIGNER_REQUEST_MAX_BYTES),
      chain: 'solana',
    });
    expect(failed(big).exit).toBe(2);
    expect(failed(big).why).toContain('limit');
    // The daemon still serves.
    expect((await s.client.address({})).ok).toBe(true);
  }, 60_000);

  it('signs exactly one of two concurrent signs that together pass the day cap', async () => {
    const s = await setup();
    writeFileSync(
      policyPath(s.signerHome),
      JSON.stringify(standInPolicy({ caps: { per_tx_usdc: '5', per_day_usdc: '8' } })),
      { mode: 0o600 },
    );
    const [a, b] = [await houseFee(s, 5n * USDC), await houseFee(s, 5n * USDC)];
    s.chain.state = mergeChainStates(a.chain, b.chain);
    const sign = (fee: EntryFeeFixture) =>
      s.client.signTransaction({ transaction: fee.wire, chain: 'solana', origin: STAND_IN_ORIGIN });
    const answers = await Promise.all([sign(a), sign(b)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    const refused = failed(answers.find((answer) => !answer.ok));
    expect(refused.exit, refused.why).toBe(7);
    expect(refused.rule).toBe('over_budget');
  }, 60_000);
});

describe("the operator's budget a send is opened by", () => {
  it('is checked and counted in one locked step: two sends at once cannot both pass it', async () => {
    const home = join(root, 'agentpay');
    const unlock = unlockSources({ home, env: { AGENTPAY_UNLOCK: 'file' }, keyring: noStore });
    const vault = await Vault.load({ home, unlock, userHome: join(root, 'user') });
    const envelope = await vault.seal({
      name: 'solana',
      family: 'solana',
      key: new Uint8Array(randomBytes(32)),
    });
    vault.use('solana');
    const fx = await fixtureKeys({
      wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
    });
    // The policy the gate is handed: the recipient opened for this call, the caps far above.
    writeFileSync(
      policyPath(home),
      JSON.stringify({
        v: 1,
        caps: { per_tx_usdc: '25', per_day_usdc: '100' },
        send_to: [fx.stranger],
      }),
      { mode: 0o600 },
    );
    const wireOf = async () =>
      compileWire({
        version: 'legacy',
        feePayer: fx.wallet,
        instructions: (await legsTo(fx, [{ owner: fx.stranger, amount: 3n * USDC }])).map(
          transferCheckedInstruction,
        ),
      });
    const wires = [await wireOf(), await wireOf()];
    const reader = fakeReader(await fixtureChain(fx, wires));
    const spendFile = join(home, 'wallets', 'mcp-spend.json');
    const ctx = {
      vault,
      rails: {
        pinnedRails: () => [],
        ensureRails: async () => {
          throw new Error('no rails in this case');
        },
      },
      policy: () => loadPolicy(home, {}),
      reader: () => reader,
      window: (caps: SpendCaps) => new SpendWindow({ ...caps, file: spendFile }),
      operatorBudget: {
        perTxUsdc: 5n * USDC,
        perDayUsdc: 5n * USDC,
        from: ['AGENTPAY_BUDGET_PER_DAY'],
      },
    };
    const answers = await Promise.all(
      wires.map((wire) =>
        signTransaction(ctx, {
          transaction: wire.wire,
          chain: fx.chain,
          quote: { kind: 'send', to: fx.stranger, mint: fx.mint, amount: 3n * USDC },
        }),
      ),
    );
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    const refused = failed(answers.find((answer) => !answer.ok));
    expect(refused.exit, refused.why).toBe(7);
    // A cap's refusal reads the same whichever asset it counts: the setting first (the variable
    // by what it is, never by its name), whose it is and where it changes, then the amount, what
    // is left of the day and the daily limit. Its tail, when room frees, carries the time.
    const told =
      "the per-day budget in the operator's environment sets the operator's budget, which a " +
      "send to a recipient the policy does not list must fit, and it is the operator's to " +
      'change, in the environment the signer runs in; a recipient the policy file lists needs ' +
      "no such budget, and the policy file is the wallet owner's to change: this wallet would " +
      'send $3, above the $2 left of the daily limit $5; room for it frees by ';
    expect(refused.why.startsWith(told), refused.why).toBe(true);
    expect(refused.why).not.toContain('AGENTPAY_BUDGET');
  }, 60_000);
});

describe('which service a home opens', () => {
  it('never dials an installed socket when a wallet home is named; dials it when none is', async () => {
    const path = join(root, 'installed.sock');
    let dialled = 0;
    const server = createServer((conn) => {
      dialled++;
      conn.on('data', () => {
        conn.end(
          `${JSON.stringify({ ok: true, address: 'x', wallet: 'solana', chain: 'solana', tier: TIER.tier })}\n`,
        );
      });
    });
    await new Promise<void>((done) => server.listen(path, done));
    try {
      // Another user's socket at the installed path.
      const installedSocket = { path, ownUid: (process.getuid?.() ?? 0) + 1 };
      const userHome = join(root, 'user');
      const named = openWalletService({
        env: { AGENTPAY_HOME: join(root, 'named'), HOME: userHome, AGENTPAY_UNLOCK: 'file' },
        envOwner: 'caller',
        userHome,
        keyring: noStore,
        installedSocket,
      });
      const local = failed(await named.address({}));
      expect(local.rule).toBe('no_wallet');
      expect(dialled).toBe(0);

      const unnamed = openWalletService({
        env: { HOME: userHome },
        envOwner: 'caller',
        installedSocket,
      });
      expect(await unnamed.address({})).toMatchObject({ ok: true, tier: TIER.tier });
      expect(dialled).toBe(1);

      // The installed socket this process's own user owns is its own daemon's: served locally.
      expect(signerSocketOf({ HOME: userHome }, { path })).toBeUndefined();
      expect(signerSocketOf({ HOME: userHome }, installedSocket)).toBe(path);
      expect(
        signerSocketOf({ AGENTPAY_HOME: join(root, 'named') }, installedSocket),
      ).toBeUndefined();
      expect(dialled).toBe(1);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe('the CLI’s own owner acts on the local home', () => {
  it('names each as not served on the signer’s socket, never as an unknown method', async () => {
    const s = await setup();
    for (const method of [
      'policySet',
      'policyPayoutAdd',
      'policyPayoutRemove',
      'railsRemove',
      'walletRotate',
    ]) {
      const f = failed(await request(s.socketPath, method, {}));
      expect(f.exit, method).toBe(2);
      expect(f.rule, method).toBe('usage');
      expect(f.why, method).toBe(ownerOnlyWhy(method, s.socketPath));
      expect(f.why, method).not.toContain('serves no such method');
    }
  }, 60_000);
});

describe('retiring a plaintext source is the owner’s', () => {
  it('is refused on the client without asking the daemon, and the daemon never serves it', async () => {
    const s = await setup();
    const typed = { interactive: true, ask: async () => s.address };
    const fromClient = failed(await s.client.walletRetireSource({ name: 'w', confirm: typed }));
    expect(fromClient.exit).toBe(2);
    expect(fromClient.why).toContain('walletRetireSource is not served');
    const onWire = failed(await request(s.socketPath, 'walletRetireSource', { name: 'w' }));
    expect(onWire.exit).toBe(2);
    expect(onWire.rule).toBe('usage');
  }, 60_000);
});

describe("over the socket the caller's environment changes nothing", () => {
  it('forwards no budget variable and no RPC override: the daemon judges under its own', async () => {
    const s = await setup();
    // The wallet has no default USDC limit: the signer's owner writes one, 25 a
    // payment, in the signer's own policy file.
    writeFileSync(
      policyPath(s.signerHome),
      JSON.stringify(standInPolicy({ caps: { per_tx_usdc: '25' } })),
      { mode: 0o600 },
    );
    const callerEnv = {
      AGENTPAY_HOME: s.clientHome,
      HOME: join(root, 'user'),
      AGENTPAY_SIGNER_SOCKET: s.socketPath,
      // An RPC no policy lists: refused if it were read, never forwarded.
      AGENTPAY_SOLANA_RPC_URL: 'http://127.0.0.1:9',
    };
    const high = openWalletService({
      env: { ...callerEnv, AGENTPAY_BUDGET_PER_CALL: '10000', AGENTPAY_BUDGET_PER_DAY: '10000' },
      envOwner: 'caller',
    });
    const big = await houseFee(s, 50n * USDC);
    s.chain.state = big.chain;
    const over = failed(
      await high.signTransaction({
        transaction: big.wire,
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
    );
    // The limit the signer's owner wrote (25 a payment), not the caller's 10000 and not exit 2.
    expect(over.rule, over.why).toBe('over_budget');
    expect(over.why).toContain(
      `caps.per_tx_usdc in ${policyPath(s.signerHome)} sets the USDC one payment may send`,
    );
    expect(over.why).not.toContain('AGENTPAY_BUDGET');

    const low = openWalletService({
      env: { ...callerEnv, AGENTPAY_BUDGET_PER_CALL: '1', AGENTPAY_BUDGET_PER_DAY: '1' },
      envOwner: 'caller',
    });
    const small = await houseFee(s, 3n * USDC);
    s.chain.state = small.chain;
    const signed = await low.signTransaction({
      transaction: small.wire,
      chain: 'solana',
      origin: STAND_IN_ORIGIN,
    });
    // Nor do they narrow: the signer's own policy alone decides.
    expect(signed.ok, JSON.stringify(signed)).toBe(true);
    expect(existsSync(policyPath(s.clientHome))).toBe(false);
  }, 60_000);
});
