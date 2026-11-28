import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '@agentpay/sdk';
import {
  type AddressAnswer,
  FailureAnswerSchema,
  failure,
  type SignTransactionAnswer,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type FakeReader,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  freshBlockhash,
  tokenAccountOf,
} from '@agentpay/solana/fixtures';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import type { SolanaExactReader } from '@agentpay/solana/x402';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  allowanceChainOf,
  allowanceOf,
  allowanceRequest,
  allowanceShow,
  readAllowanceLine,
} from '../allowance.ts';
import type {
  AllowanceLine,
  Outcome,
  PayAnswer,
  PayInput,
  SignTransactionInput,
  StatusAnswer,
} from '../api.ts';
import { type SignTransactionContext, signTransaction } from '../ops/sign-transaction.ts';
import { type PayContext, pay } from '../pay.ts';
import { loadPolicy, parsePolicy, toGatePolicy } from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * The delegate allowance, wallet side, with fakes: `pay` over the Solana rail and an
 * in-memory chain, the wallet's own `sign-transaction` (the gate, the window, the vault on the file
 * tier) as its signer. Own funds pay first; the allowance pays only when they are short; neither is
 * one `insufficient_funds` naming both; `allowance show` reads what is left after a payment; and
 * `allowance request` makes the owner's approve unsigned. Nothing reaches a network.
 */

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ORIGIN = 'https://pay.example.test';
const URL_ = `${ORIGIN}/v1/report?id=7`;
const PRICE = 1_500_000n;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-allowance-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A USDC token account `owner` holds `amount` of, delegating `delegated` to `delegate`. */
function tokenAccount(
  owner: string,
  amount: bigint,
  delegate: string | null = null,
  delegated = 0n,
): AccountOwnerInfo {
  return {
    programOwner: TOKEN_PROGRAM as AccountOwnerInfo['programOwner'],
    lamports: 2_039_280n,
    token: {
      owner: owner as AccountOwnerInfo['programOwner'],
      mint: USDC_MINT_MAINNET as AccountOwnerInfo['programOwner'],
      delegate: delegate as AccountOwnerInfo['programOwner'] | null,
      delegatedAmount: delegated,
      closeAuthority: null,
      amount,
    },
  };
}

interface Harness {
  keys: FixtureKeys;
  /** The allowance's owner and its USDC token account. */
  owner: string;
  ownerAccount: string;
  /** The wallet's own USDC token account. */
  ownAccount: string;
  /** The in-memory chain's accounts, which a test changes as a landed payment would. */
  accounts: Record<string, AccountOwnerInfo>;
  reader: FakeReader & SolanaExactReader;
  signs: Mock<(request: SignTransactionInput) => Promise<Outcome<SignTransactionAnswer>>>;
  context(payee: typeof globalThis.fetch): PayContext;
}

interface Funds {
  /** USDC units the wallet's own token account holds. */
  own: bigint;
  /** USDC units the owner delegated to the wallet, and what its account holds. */
  delegated: bigint;
  held?: bigint;
  /** False: the policy names no allowance. */
  named?: boolean;
}

/**
 * A home on the file tier with a Solana wallet in use, an x402 origin pinned with the fixture's
 * sponsor, and (unless `named` is false) the policy's allowance on a fresh owner's USDC account.
 */
async function home(funds: Funds): Promise<Harness> {
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: crypto.getRandomValues(new Uint8Array(32)),
  });
  vault.use('solana');
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const owner = freshAddress();
  const ownerAccount = await tokenAccountOf(owner, keys.mint);
  const ownAccount = await tokenAccountOf(keys.wallet, keys.mint);
  writeFileSync(
    join(home, 'policy.json'),
    JSON.stringify({
      v: 1,
      x402: {
        origins: [
          { origin: ORIGIN, network: SOLANA_MAINNET, pay_to: keys.payee, fee_payer: keys.sponsor },
        ],
      },
      ...(funds.named === false
        ? {}
        : { allowance: { owner, mint: keys.mint, token_account: ownerAccount } }),
    }),
    { mode: 0o600 },
  );
  const blockhash = freshBlockhash();
  const state = await fixtureChain(keys);
  const accounts: Record<string, AccountOwnerInfo> = { ...state.accounts };
  accounts[ownAccount] = tokenAccount(keys.wallet, funds.own);
  accounts[ownerAccount] = tokenAccount(
    owner,
    funds.held ?? 10n * PRICE,
    keys.wallet,
    funds.delegated,
  );
  const reader: FakeReader & SolanaExactReader = {
    ...fakeReader({ ...state, accounts, blockhashes: [blockhash] }),
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000n }),
  };
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const signing: SignTransactionContext = {
    vault,
    rails: {
      pinnedRails: () => [],
      ensureRails: async () => {
        throw new Error('pay never pins rails');
      },
    },
    policy: () => loadPolicy(home, {}),
    reader: () => reader,
    window,
  };
  const signs = vi.fn((request: SignTransactionInput) => signTransaction(signing, request));
  return {
    keys,
    owner,
    ownerAccount,
    ownAccount,
    accounts,
    reader,
    signs,
    context: (payee) => ({
      vault,
      policy: () => loadPolicy(home, {}),
      fetch: payee,
      now: () => Date.now(),
      signTransaction: signs,
      reader: () => reader,
      window,
      base: async () => null,
      store: () => new MemoryStore(),
    }),
  };
}

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64');

/** A payee that answers 402 with one `exact` accept on Solana until it is paid, then 200. */
function payee(keys: FixtureKeys, amount: bigint = PRICE) {
  const headers: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const header = new Request(input, init).headers.get('payment-signature');
    if (header === null) {
      return new Response('{}', {
        status: 402,
        headers: {
          'payment-required': base64({
            x402Version: 2,
            resource: { url: URL_, description: 'a report', mimeType: 'application/json' },
            accepts: [
              {
                scheme: 'exact',
                network: SOLANA_MAINNET,
                asset: USDC_MINT_MAINNET,
                amount: amount.toString(),
                payTo: keys.payee,
                maxTimeoutSeconds: 60,
                extra: { feePayer: keys.sponsor },
              },
            ],
          }),
        },
      });
    }
    headers.push(header);
    return new Response(JSON.stringify({ report: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, headers };
}

const request = (maxPrice: string): PayInput => ({ url: URL_, method: 'GET', maxPrice });

function paid(answer: Outcome<PayAnswer>): PayAnswer {
  if (!answer.ok) throw new Error(`expected a paid answer: ${answer.rule}: ${answer.why}`);
  return answer;
}

/** The token accounts the signed transaction's `TransferChecked` legs draw from. */
function sourcesOf(header: string): string[] {
  const payload = JSON.parse(Buffer.from(header, 'base64').toString()) as {
    payload: { transaction: string };
  };
  const decoded = decodeWire(payload.payload.transaction, 'base64');
  return decoded.instructions.flatMap((ix) =>
    ix.kind === 'token-transfer-checked' ? [ix.source as string] : [],
  );
}

describe('pay with an allowance', () => {
  it("pays from the wallet's own USDC first, the allowance untouched", async () => {
    const h = await home({ own: 5n * PRICE, delegated: 5n * PRICE });
    const site = payee(h.keys);

    const answer = paid(await pay(h.context(site.fetch), request('2')));

    expect(answer.paid).toEqual([
      expect.objectContaining({ network: SOLANA_MAINNET, amount: '1500000', source: 'own' }),
    ]);
    expect(answer.paid[0]).not.toHaveProperty('allowance_owner');
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(sourcesOf(site.headers[0] as string)).toEqual([h.ownAccount]);
  });

  it("draws on the allowance when the wallet's own USDC is short, and says so", async () => {
    const h = await home({ own: PRICE - 1n, delegated: 2n * PRICE });
    const site = payee(h.keys);

    const answer = paid(await pay(h.context(site.fetch), request('2')));

    expect(answer.paid).toEqual([
      expect.objectContaining({
        network: SOLANA_MAINNET,
        amount: '1500000',
        source: 'allowance',
        allowance_owner: h.owner,
      }),
    ]);
    // Signed once, through the gate, from the owner's account as its delegate.
    expect(h.signs).toHaveBeenCalledTimes(1);
    expect(sourcesOf(site.headers[0] as string)).toEqual([h.ownerAccount]);
  });

  it('with neither covering the price, answers insufficient_funds naming both, and signs nothing', async () => {
    const h = await home({ own: PRICE - 1n, delegated: PRICE - 2n });
    const site = payee(h.keys);

    const refused = await pay(h.context(site.fetch), request('2'));

    const line = FailureAnswerSchema.parse(refused);
    expect(line).toMatchObject({ exit: 4, rule: 'insufficient_funds' });
    expect(line.why).toContain('needs 1500000 units');
    expect(line.why).toContain(`holds ${PRICE - 1n} at ${h.keys.wallet}`);
    expect(line.why).toContain(`the allowance on ${h.ownerAccount} (owner ${h.owner})`);
    expect(line.why).toContain(`lets it move ${PRICE - 2n}`);
    expect(line.why).toContain(`fund ${h.keys.wallet}`);
    expect(line.why).not.toContain(URL_);
    expect(h.signs).not.toHaveBeenCalled();
    expect(site.headers).toEqual([]);
  });

  it('names an allowance that cannot be drawn on, and why, when own funds are short', async () => {
    const h = await home({ own: 0n, delegated: 5n * PRICE });
    // The owner revoked: the account has no delegate.
    h.accounts[h.ownerAccount] = tokenAccount(h.owner, 10n * PRICE);
    const site = payee(h.keys);

    const line = FailureAnswerSchema.parse(await pay(h.context(site.fetch), request('2')));

    expect(line.rule).toBe('insufficient_funds');
    expect(line.why).toContain('cannot be drawn on');
    expect(line.why).toContain('has no delegate');
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('with no allowance named, a short wallet is the refusal it always was', async () => {
    const h = await home({ own: PRICE - 1n, delegated: 5n * PRICE, named: false });
    const site = payee(h.keys);

    const line = FailureAnswerSchema.parse(await pay(h.context(site.fetch), request('2')));

    expect(line.rule).toBe('insufficient_funds');
    expect(line.why).not.toContain('allowance');
    expect(h.signs).not.toHaveBeenCalled();
  });

  it('shows what the allowance has left after a payment drew on it', async () => {
    const h = await home({ own: 0n, delegated: 4n * PRICE, held: 10n * PRICE });
    const site = payee(h.keys);
    const line = (): Promise<AllowanceLine | null> =>
      readAllowanceLine({
        allowance: { owner: h.owner, mint: h.keys.mint, token_account: h.ownerAccount },
        delegate: h.keys.wallet,
        reader: () => h.reader,
      });

    expect(await line()).toMatchObject({ usable: true, spendable: `${4n * PRICE}` });
    const answer = paid(await pay(h.context(site.fetch), request('2')));
    expect(answer.paid[0]?.source).toBe('allowance');
    // The payment lands: the chain moves the price out and lowers the delegated amount.
    h.accounts[h.ownerAccount] = tokenAccount(h.owner, 9n * PRICE, h.keys.wallet, 3n * PRICE);

    const after = await line();
    expect(after).toEqual({
      owner: h.owner,
      mint: h.keys.mint,
      token_account: h.ownerAccount,
      chain: SOLANA_MAINNET,
      delegate: h.keys.wallet,
      usable: true,
      delegated_amount: `${3n * PRICE}`,
      balance: `${9n * PRICE}`,
      spendable: `${3n * PRICE}`,
      why: null,
    });
    // `allowance show` answers that line as status carries it.
    const status = { ok: true, policy_path: '/home/policy.json', allowance: after } as StatusAnswer;
    expect(await allowanceShow({ status: async () => status })).toEqual({
      ok: true,
      policy_path: '/home/policy.json',
      allowance: after,
    });
  });
});

describe('readAllowanceLine', () => {
  it('is null with no allowance, and names why it is not usable', async () => {
    const reader = fakeReader({});
    expect(
      await readAllowanceLine({ allowance: undefined, delegate: null, reader: () => reader }),
    ).toBeNull();
    const allowance = {
      owner: freshAddress(),
      mint: USDC_MINT_MAINNET,
      token_account: freshAddress(),
    };
    expect(
      await readAllowanceLine({ allowance, delegate: freshAddress(), reader: () => reader }),
    ).toMatchObject({
      usable: false,
      spendable: '0',
      why: expect.stringContaining('does not exist'),
    });
    expect(
      await readAllowanceLine({ allowance, delegate: null, reader: () => reader }),
    ).toMatchObject({ usable: false, why: 'no Solana wallet is in use to be its delegate' });
    const other = { ...allowance, mint: freshAddress() };
    expect(
      await readAllowanceLine({ allowance: other, delegate: freshAddress(), reader: () => reader }),
    ).toMatchObject({ chain: null, usable: false });
    const failing = fakeReader({ fail: { accountOwners: new Error('down') } });
    expect(
      await readAllowanceLine({ allowance, delegate: freshAddress(), reader: () => failing }),
    ).toMatchObject({ usable: false, why: expect.stringContaining('could not be read') });
  });

  it('knows the chain by its USDC mint', () => {
    expect(allowanceChainOf(USDC_MINT_MAINNET)).toBe(SOLANA_MAINNET);
    expect(allowanceChainOf(freshAddress())).toBeNull();
  });
});

describe('the policy names the allowance', () => {
  it('passes it to the gate as it is, and refuses one that names the owner as the token account', () => {
    const owner = freshAddress();
    const token_account = freshAddress();
    const file = parsePolicy(
      { v: 1, allowance: { owner, mint: USDC_MINT_MAINNET, token_account } },
      'policy.json',
    );
    expect(allowanceOf(file)).toEqual({ owner, mint: USDC_MINT_MAINNET, token_account });
    const home = join(root, 'h');
    mkdirSync(home);
    writeFileSync(join(home, 'policy.json'), JSON.stringify(file));
    expect(toGatePolicy(loadPolicy(home, {})).allowance).toEqual({
      owner,
      mint: USDC_MINT_MAINNET,
      token_account,
    });
    expect(toGatePolicy(loadPolicy(join(root, 'none'), {})).allowance).toBeUndefined();
    expect(() =>
      parsePolicy(
        { v: 1, allowance: { owner, mint: USDC_MINT_MAINNET, token_account: owner } },
        'policy.json',
      ),
    ).toThrow(/allowance\.token_account/);
    expect(() =>
      parsePolicy({ v: 1, allowance: { owner, mint: USDC_MINT_MAINNET } }, 'policy.json'),
    ).toThrow(/allowance\.token_account/);
  });
});

describe('allowanceRequest', () => {
  async function made() {
    const wallet = (await fixtureKeys()).wallet;
    const address = vi.fn(
      async (): Promise<AddressAnswer> => ({
        ok: true,
        address: wallet,
        wallet: 'solana',
        chain: SOLANA_MAINNET,
        tier: 'encrypted-file',
      }),
    );
    const blockhash = freshBlockhash();
    const latestBlockhash = vi.fn(async () => ({ blockhash, lastValidBlockHeight: 4_242n }));
    const reader = vi.fn(() => ({ latestBlockhash }));
    return { wallet, address, blockhash, reader, ctx: { service: { address }, reader } };
  }

  it("makes the owner's approve of this wallet, unsigned, with the policy entry it makes", async () => {
    const m = await made();
    const owner = freshAddress();

    const answer = await allowanceRequest(m.ctx, { owner, amount: '2' });

    if (!answer.ok) throw new Error(answer.why);
    const ownerAccount = await tokenAccountOf(owner, USDC_MINT_MAINNET as typeof owner);
    expect(answer).toMatchObject({
      chain: SOLANA_MAINNET,
      wallet: 'solana',
      delegate: m.wallet,
      owner,
      mint: USDC_MINT_MAINNET,
      token_account: ownerAccount,
      amount: '2000000',
      decimals: 6,
      encoding: 'base64',
      blockhash: m.blockhash,
      last_valid_block_height: '4242',
      policy_field: 'allowance',
      allowance: { owner, mint: USDC_MINT_MAINNET, token_account: ownerAccount },
    });
    expect(answer.note).toContain('nothing here signs it');
    expect(answer.note).toContain("pinned program's instruction");
    expect(answer.note).toContain("never with the allowance's owner as the fee payer");
    // The owner is the fee payer and the only signer, its slot empty: nothing was signed.
    const decoded = decodeWire(answer.transaction, 'base64');
    expect(decoded.feePayer).toBe(owner);
    expect(decoded.signers).toEqual([{ address: owner, signature: null }]);
    const [approve] = decoded.instructions;
    expect(approve?.programAddress).toBe(TOKEN_PROGRAM);
    expect(approve?.accounts).toEqual([ownerAccount, USDC_MINT_MAINNET, m.wallet, owner]);
    expect(m.address).toHaveBeenCalledWith({ chain: SOLANA_MAINNET });
    expect(m.reader).toHaveBeenCalledWith(SOLANA_MAINNET);
  });

  it('approves a named wallet on devnet', async () => {
    const m = await made();
    const answer = await allowanceRequest(m.ctx, {
      owner: freshAddress(),
      amount: '0.5',
      chain: SOLANA_DEVNET,
      wallet: 'other',
    });
    if (!answer.ok) throw new Error(answer.why);
    expect(answer).toMatchObject({ chain: SOLANA_DEVNET, amount: '500000' });
    expect(m.address).toHaveBeenCalledWith({ chain: SOLANA_DEVNET, wallet: 'other' });
  });

  it('refuses what makes no approve, naming the field and never the value', async () => {
    const m = await made();
    const owner = freshAddress();
    const cases: [Parameters<typeof allowanceRequest>[1], string, string][] = [
      [{ owner, amount: '0' }, 'usage', 'the amount given is not a USDC amount above 0'],
      [{ owner, amount: '1.0000001' }, 'usage', 'the amount given'],
      [{ owner, amount: '1', chain: 'eip155:8453' }, 'chain_unsupported', 'not a Solana chain'],
      [
        { owner: 'not-an-address', amount: '1' },
        'usage',
        'the owner given is not a Solana address',
      ],
      [{ owner: m.wallet, amount: '1' }, 'usage', 'the owner given is this wallet itself'],
    ];
    for (const [input, rule, says] of cases) {
      const line = FailureAnswerSchema.parse(await allowanceRequest(m.ctx, input));
      expect(line.rule, says).toBe(rule);
      expect(line.why).toContain(says);
      expect(line.why).not.toContain(input.owner);
      if (input.amount.length > 3) expect(line.why).not.toContain(input.amount);
    }
    expect(m.reader.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("answers the address lookup's refusal, and a chain that gives no blockhash", async () => {
    const m = await made();
    const missing = await allowanceRequest(
      {
        ...m.ctx,
        service: {
          address: async () => failure('no_wallet', 'no wallet by the name or address given'),
        },
      },
      { owner: freshAddress(), amount: '1' },
    );
    expect(missing).toMatchObject({ ok: false, rule: 'no_wallet' });

    const dead = await allowanceRequest(
      {
        ...m.ctx,
        reader: () => ({
          latestBlockhash: async () => ({
            blockhash: 'not a blockhash' as never,
            lastValidBlockHeight: 1n,
          }),
        }),
      },
      { owner: freshAddress(), amount: '1' },
    );
    expect(dead).toMatchObject({ ok: false, rule: 'chain_read_failed' });
  });
});
