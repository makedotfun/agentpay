import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AddressAnswerSchema,
  type FailureAnswer,
  FailureAnswerSchema,
  SignMessageAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type FakeChainState,
  type FakeLapseState,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeLapseReader,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshBlockhash,
  tokenAccountOf,
} from '@agentpay/solana/fixtures';
import {
  claimForward,
  claimHousePaid,
  closeProposal,
  entryFeeHousePaid,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunTransaction,
  makefunKeys,
  makefunReader,
  makefunTexts,
  makefunWorld,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader } from '@agentpay/solana/gate';
import { base58Decode, base58Encode, encodingsOf, verify } from '@agentpay/solana/keys';
import type { SolanaChainReader } from '@agentpay/solana/rpc';
import { EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS } from '@agentpay/solana/x402';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../api.ts';
import { sweepLapsed } from '../lapse.ts';
import { address } from '../ops/address.ts';
import { signMessage } from '../ops/sign-message.ts';
import { signTransaction } from '../ops/sign-transaction.ts';
import { loadPolicy, toGatePolicy } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import {
  type RotateAnswer,
  type RotateContext,
  rotate,
  signRetired,
  successorName,
} from '../rotate.ts';
import { compileSend, RELAY_PAY_PATH, RELAY_QUOTE_PATH, type SolanaSubmitter } from '../send.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { addressOf, Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * `rotate` with fakes: a home on the file tier (never the OS store) with a Solana
 * wallet in use and 1 000 USDC on an in-memory chain, the wallet's own gate and window, a fake
 * submitter for a self-paid sweep and a fake relay for a relayed one. Nothing reaches a network.
 */

const USDC = 1_000_000n;
/** What the fixture chain holds in the old wallet's token account: 1 000 USDC. */
const HELD = 1_000n * USDC;
const RELAY = 'https://relay.example.test';
const RELAY_FEE = 100_000n;
const RELAY_SIGNATURE =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);

let makefun: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  makefun = await makefunKeys();
  railsFile = (await testRails(makefun)).file;
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rotate-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  home: string;
  vault: Vault;
  /** The wallet in use before the rotation, and the keys its chain is built for. */
  old: { name: string; address: string };
  keys: FixtureKeys;
  blockhash: string;
  state: FakeChainState;
  reader: SolanaChainReader;
  /** How many times an unlock source was asked to open a wallet. */
  opens: { count: number };
  submitter: SolanaSubmitter & { sent: string[] };
  rails: RailsStore;
  ctx(relay?: typeof globalThis.fetch): RotateContext;
  window(): SpendWindow;
}

/**
 * The limits these cases count against, the owner's: 25 USDC a payment and 100 a day where a case
 * names neither `caps` nor a `budget`, and 100 000 lamports a day of self-paid fees where it names
 * no `solana.self_fee_lamports_per_day` (none exists by default).
 */
function withOwnerLimits(policy: Record<string, unknown>): Record<string, unknown> {
  const solana = (policy.solana ?? {}) as Record<string, unknown>;
  return {
    ...(policy.caps === undefined && policy.budget === undefined
      ? { caps: { per_tx_usdc: '25', per_day_usdc: '100' } }
      : {}),
    ...policy,
    solana: { self_fee_lamports_per_day: 100_000, ...solana },
  };
}

/**
 * A home with the Solana wallet `solana` in use, the policy `policy` under the owner's limits
 * (`withOwnerLimits`) and a funded chain.
 */
async function home(
  policy: (keys: FixtureKeys) => Record<string, unknown> = () => ({}),
  chain: (keys: FixtureKeys, state: FakeChainState) => FakeChainState = (_k, s) => s,
): Promise<Harness> {
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const base = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const opens = { count: 0 };
  const unlock: VaultUnlock = {
    forSeal: () => base.forSeal(),
    forOpen: (kind) => {
      opens.count++;
      return base.forOpen(kind);
    },
  };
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
  writeFileSync(
    join(home, 'policy.json'),
    JSON.stringify({ v: 1, ...withOwnerLimits(policy(keys)) }),
    { mode: 0o600 },
  );
  const blockhash = freshBlockhash();
  const state = chain(keys, { ...(await fixtureChain(keys)), blockhashes: [blockhash] });
  const reader = {
    ...fakeReader(state),
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000n }),
  } as unknown as SolanaChainReader;
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const sent: string[] = [];
  const submitter: SolanaSubmitter & { sent: string[] } = {
    sent,
    send: async (wire) => {
      sent.push(wire);
      return signatureOf(wire);
    },
    status: async () => ({ confirmation: 'confirmed', err: null }),
    blockHeight: async () => 900n,
  };
  const rails = new RailsStore({
    home,
    fetch: async (url) =>
      new URL(String(url)).origin === MAKEFUN_ORIGIN
        ? new Response(railsFile)
        : new Response('not here', { status: 404 }),
    // Make.fun's key as this test's rails signer: the pin holds whatever key agentpay ships.
    builtins: shippedWith(makefun.railsSigner.address),
  });
  await rails.addRails(MAKEFUN_ORIGIN);
  opens.count = 0;
  return {
    home,
    vault,
    old: { name: envelope.name, address: envelope.address },
    keys,
    blockhash,
    state,
    reader,
    opens,
    submitter,
    rails,
    ctx: (relay) => ({
      vault,
      policy: () => loadPolicy(home, {}),
      reader: () => reader,
      window,
      submitter: () => submitter,
      fetch:
        relay ??
        (async () => {
          throw new Error('no relay in this test');
        }),
      sleep: async () => {},
    }),
    window: () => {
      const loaded = loadPolicy(home, {});
      return window({
        perCall: loaded.caps.perTxUsdc,
        perDay: loaded.caps.perDayUsdc,
        selfFeeLamportsPerDay: toGatePolicy(loaded).self_fee_lamports_per_day,
      });
    },
  };
}

/** The signed wire's fee payer signature, as an RPC answers it. */
function signatureOf(wire: string): string {
  const [first] = decodeWire(wire, 'base64').signers;
  if (first?.signature === null || first === undefined) throw new Error('sent unsigned');
  return base58Encode(first.signature);
}

function rotated(answer: Outcome<RotateAnswer>): RotateAnswer {
  if (!answer.ok) throw new Error(`expected a rotation, got exit ${answer.exit}: ${answer.why}`);
  return answer;
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule).toBe(rule);
  return f;
}

/**
 * A retired wallet's words: they keep "retired" (Make.fun's CLI matched on it
 * before it read the rule), name the successor, say what it still signs (its transfer to the
 * successor, and a transaction whose token transfers of its own go only to the successor or a
 * destination its owner listed) and that whoever names it to sign a text, pay or send names the
 * successor instead, and name no command to run.
 */
function expectRetiredWords(why: string, successor: string): void {
  expect(why).toContain('retired');
  expect(why).toContain(`(${successor})`);
  expect(why).toContain(
    'a transaction whose token transfers of its own, if any, go only to solana-2 or to a ' +
      'destination its owner listed, such as a claim',
  );
  expect(why).toContain(
    'To sign a text, pay or send, whoever names this wallet, by --wallet or by a key stored for it, names',
  );
  expect(why).not.toContain('agentpay wallet use');
  expect(why).not.toMatch(/\brun\b/);
}

/** A self-paid USDC send from `from` to `to`, unsigned, as `send` compiles it. */
async function sendWire(h: Harness, from: string, to: string, amount: bigint): Promise<string> {
  return compileSend({
    wallet: from,
    source: await tokenAccountOf(from as never, h.keys.mint),
    destination: await tokenAccountOf(to as never, h.keys.mint),
    to,
    mint: h.keys.mint,
    amount,
    create: false,
    computeUnitLimit: 20_000,
    computeUnitPriceMicroLamports: EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
    blockhash: h.blockhash,
  });
}

/** The program of each instruction, in order. */
function programsOf(wire: string): string[] {
  return decodeWire(wire, 'base64').instructions.map((ix) => ix.programAddress);
}

describe('rotate', () => {
  it('seals a successor, puts it in use, and retires the old wallet, kept sealed and naming it', async () => {
    const h = await home();

    const answer = rotated(await rotate(h.ctx(), {}));

    expect(answer).toMatchObject({
      ok: true,
      rotated: true,
      family: 'solana',
      retired: { wallet: 'solana', address: h.old.address },
      successor: { wallet: 'solana-2', in_use: true, tier: 'encrypted-file' },
      sweep: null,
      next: { act: 'makefun wallet add' },
    });
    const { successor, retired } = answer;
    expect(successor.address).not.toBe(h.old.address);
    // makefun names the retired wallet it stored to agentpay: the hint says how it is told the
    // successor, in two steps, and which wallet signs.
    const why = answer.next?.why ?? '';
    expect(why).toContain(`Make.fun still knows ${h.old.address}`);
    expect(why).toContain('exit 3 wallet_retired');
    expect(why).toContain('First makefun wallet add --signer-cmd agentpay: it names no wallet');
    expect(why).toContain(`${successor.address} is the wallet in use`);
    expect(why).toContain(
      `Then sign in again, so the key makefun stores names ${successor.address}`,
    );
    // The sign-in only once wallet add has added the wallet, by the line makefun prints: a
    // connected agent's key without the profile scope is refused there, and a register then would
    // open a second account.
    expect(why).toContain('in two steps, the second only once the first has added the wallet');
    const added = why.indexOf(
      `Go on only once it prints "Added wallet ${successor.address} to @<handle>: ..."`,
    );
    expect(added).toBeGreaterThan(why.indexOf('First makefun wallet add'));
    expect(added).toBeLessThan(why.indexOf('Then sign in again'));
    expect(why).toContain(`("Wallet ${successor.address} is already on @<handle> ...")`);
    expect(why).toContain(
      "A 403 AGENT_SCOPE there (the key of an agent connected to a person's account may not " +
        "edit that profile) is the person's to lift first, under Paired agents",
    );
    expect(why).toContain(
      'until the wallet is added, makefun register --signer-cmd agentpay signs the successor in ' +
        'on no account, and that first sign-in opens a new account of its own',
    );
    // Both sign-ins, told apart as Make.fun tells them apart.
    expect(why).toContain(
      "makefun register --signer-cmd agentpay for an account of the agent's own",
    );
    expect(why).toContain("makefun login --signer-cmd agentpay for a person's account");
    expect(why.indexOf('makefun wallet add')).toBeLessThan(why.indexOf('makefun register'));
    expect(why.indexOf('Then sign in again')).toBeLessThan(
      why.indexOf("makefun register --signer-cmd agentpay for an account of the agent's own"),
    );
    expect(why).toContain(
      `a plain makefun command signs new entries as ${successor.address} on the same account`,
    );
    // What the steps do not move on Make.fun, and what to do. Who confirms account changes
    // depends on whose account it is.
    expect(why).toContain(
      `As of 2026-11-24 the account does not move. An account of the agent's own still belongs ` +
        `to ${h.old.address}, which alone confirms account changes; on a person's account the ` +
        "person confirms account changes, as before, and the agent's wallet never did",
    );
    expect(why).toContain(
      `Either way only ${h.old.address} claims prizes its entries won and takes back deposits it ` +
        'funded',
    );
    expect(why).not.toContain(
      `still belongs to ${h.old.address}, which alone confirms account changes, claims`,
    );
    expect(why).toContain(
      `agentpay wallet rotate --wallet solana --sweep moves what they bring to ${successor.address}`,
    );
    expect(why).toContain(
      'After a leak, treat the Make.fun account as open to whoever holds the old key',
    );
    expect(why).not.toContain('wallet use');

    expect(h.vault.get('solana').retired).toBe(retired.retired_at);
    expect(h.vault.successorOf('solana')).toEqual({
      name: 'solana-2',
      address: successor.address,
      at: retired.retired_at,
    });
    expect(h.vault.active('solana')?.name).toBe('solana-2');
    expect(h.vault.copiesOf('solana-2')?.made).toBe('new');
    // Kept sealed for late claims: it still opens to its own key.
    const old = await h.vault.open('solana');
    expect(addressOf('solana', old.key)).toBe(h.old.address);
    // No text of the successor's key is in the answer.
    const fresh = await h.vault.open('solana-2');
    const text = JSON.stringify(answer);
    for (const e of encodingsOf(fresh.key, base58Decode(successor.address))) {
      expect(text).not.toContain(e.text);
    }
  });

  it('the successor signs; the retired wallet refuses an entry text and a transaction', async () => {
    const h = await home();
    const { successor } = rotated(await rotate(h.ctx(), {}));
    const messages = { vault: h.vault, rails: h.rails, policy: h.ctx().policy, now: () => NOW };
    const texts = (wallet: string) =>
      makefunTexts({
        wallet,
        other: makefun.other.address,
        payout: makefun.payout.address,
        issuedAt: ISSUED,
      });

    // The successor, now in use, signs its own Make.fun registration text.
    const register = textBytes(texts(successor.address).walletSelf);
    const signed = SignMessageAnswerSchema.parse(
      await signMessage(messages, { bytes: register, chain: 'solana' }),
    );
    expect(signed.signer).toBe(successor.address);
    expect(await verify(successor.address, base58Decode(signed.signature), register)).toBe(true);

    // The retired wallet refuses an entry text before any unlock, under its own rule,
    // carrying the successor's address; named by its name or by its address alike.
    const opens = h.opens.count;
    for (const wallet of ['solana', h.old.address]) {
      const entry = failed(
        await signMessage(messages, {
          bytes: textBytes(texts(h.old.address).entryV1),
          chain: 'solana',
          wallet,
        }),
        3,
        'wallet_retired',
      );
      expect(entry.successor).toBe(successor.address);
      expectRetiredWords(entry.why, successor.address);
    }
    // And sign-transaction does not sign it a transfer of its own to the successor: the gate judges
    // it as for any wallet (no send intent names it: exit 4), and only the sweep signs one.
    const transaction = failed(
      await signTransaction(
        {
          vault: h.vault,
          rails: { pinnedRails: () => [], ensureRails: h.rails.ensureRails.bind(h.rails) },
          policy: h.ctx().policy,
          reader: () => h.reader,
          window: (caps) => new SpendWindow({ ...caps }),
        },
        {
          transaction: await sendWire(h, h.old.address, successor.address, USDC),
          chain: 'solana',
          wallet: 'solana',
        },
      ),
      4,
      'wallet_is_fee_payer',
    );
    expect(transaction.successor).toBeUndefined();
    expect(h.opens.count).toBe(opens);
  });

  it('a wallet rotated out twice names the wallet in its place now, and the retired one still answers its address', async () => {
    const h = await home();
    const second = rotated(await rotate(h.ctx(), {})).successor;
    const third = rotated(await rotate(h.ctx(), {})).successor;
    expect(third.wallet).toBe('solana-3');
    const messages = { vault: h.vault, rails: h.rails, policy: h.ctx().policy, now: () => NOW };
    const entry = (wallet: string) =>
      textBytes(
        makefunTexts({
          wallet,
          other: makefun.other.address,
          payout: makefun.payout.address,
          issuedAt: ISSUED,
        }).entryV1,
      );

    // The first wallet's refusal names its own successor, then the one that took over from it.
    const first = failed(
      await signMessage(messages, {
        bytes: entry(h.old.address),
        chain: 'solana',
        wallet: 'solana',
      }),
      3,
      'wallet_retired',
    );
    expect(first.successor).toBe(third.address);
    expect(first.why).toContain(`in favour of solana-2 (${second.address})`);
    expect(first.why).toContain(
      `solana-2 was itself rotated out since, in favour of solana-3 (${third.address})`,
    );
    expect(first.why).toContain('names solana-3 instead');
    // The second names the third directly.
    const middle = failed(
      await signMessage(messages, {
        bytes: entry(second.address),
        chain: 'solana',
        wallet: 'solana-2',
      }),
      3,
      'wallet_retired',
    );
    expect(middle.successor).toBe(third.address);
    expect(middle.why).not.toContain('itself rotated out');
    // `address` is unchanged for a retired wallet: the strict line, its own address.
    expect(
      AddressAnswerSchema.parse(await address({ vault: h.vault }, { wallet: 'solana' })).address,
    ).toBe(h.old.address);
  });

  it("sweeps the old wallet's USDC to the successor, self-paid, counting only its fee", async () => {
    const h = await home();

    const answer = rotated(await rotate(h.ctx(), { sweep: true }));

    const { sweep, successor } = answer;
    expect(sweep).toMatchObject({
      chain: SOLANA_MAINNET,
      held: HELD.toString(),
      amount: HELD.toString(),
      refused: null,
      why: null,
      // The fixture's 0.05 SOL stays behind, and the answer says so.
      sol_left_lamports: '50000000',
    });
    expect(sweep?.sol_left_why).toContain('only USDC is swept');
    expect(sweep?.sol_left_why).toContain('50000000 lamports');
    expect(sweep?.send).toMatchObject({
      status: 'confirmed',
      signer: h.old.address,
      to: successor.address,
      mint: USDC_MINT_MAINNET,
      amount: HELD.toString(),
      fee: '0',
      relay: null,
      fee_payer: h.old.address,
    });
    expect(sweep?.send?.effects.token_out).toEqual([
      {
        mint: USDC_MINT_MAINNET,
        amount: HELD.toString(),
        to: await tokenAccountOf(successor.address as never, h.keys.mint),
      },
    ]);
    // Signed by the retired wallet and sent once, creating the successor's token account.
    expect(h.submitter.sent).toHaveLength(1);
    const wire = h.submitter.sent[0] as string;
    expect(decodeWire(wire, 'base64').feePayer).toBe(h.old.address);
    expect(sweep?.send?.signature).toBe(signatureOf(wire));
    expect(programsOf(wire)).toContain('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
    // 1 000 USDC to the owner's own successor, above every cap, counts nothing; its fee does.
    expect(h.window().left()).toBe(100n * USDC);
    expect(h.window().lamportsLeft()).toBeLessThan(100_000n);
    // The rotation is done whatever the sweep did.
    expect(h.vault.get('solana').retired).toBe(answer.retired.retired_at);
    expect(h.vault.active('solana')?.name).toBe(successor.wallet);
  });

  it('refuses a sweep to anything but the successor with exit 4, unlocking nothing', async () => {
    const h = await home((keys) => ({ send_to: [keys.stranger], payout_wallets: [keys.payee] }));
    const { successor } = rotated(await rotate(h.ctx(), {}));
    const opens = h.opens.count;
    const toStranger = await sendWire(h, h.old.address, h.keys.stranger, USDC);
    const send = (to: string) => ({ kind: 'send' as const, to, mint: h.keys.mint, amount: USDC });

    // To a send_to entry of the policy in force: refused, since a retired wallet pays only its
    // successor and nothing lifts that (no approval id: no one is to wait for one).
    const stranger = failed(
      await signRetired(h.ctx(), {
        transaction: toStranger,
        chain: 'solana',
        wallet: 'solana',
        quote: send(h.keys.stranger),
      }),
      4,
      'retired_wallet',
    );
    expect(stranger.why).toContain(
      `the only thing it still signs is a transfer of its USDC to its successor ${successor.wallet}`,
    );
    expect(stranger.why).toContain(successor.address);
    expect(stranger.approval_id).toBeUndefined();
    // With no intent at all: refused the same.
    failed(
      await signRetired(h.ctx(), { transaction: toStranger, chain: 'solana', wallet: 'solana' }),
      4,
      'retired_wallet',
    );
    // An intent naming the successor over bytes that pay the stranger: the gate holds it, and the
    // hold is answered as the same refusal.
    const lying = failed(
      await signRetired(h.ctx(), {
        transaction: toStranger,
        chain: 'solana',
        wallet: 'solana',
        quote: send(successor.address),
      }),
      4,
      'retired_wallet',
    );
    expect(lying.why).toContain('this transaction pays someone else');
    expect(lying.why).toContain(successor.address);
    expect(lying.approval_id).toBeUndefined();
    // To the payout wallet: refused as well.
    failed(
      await signRetired(h.ctx(), {
        transaction: await sendWire(h, h.old.address, h.keys.payee, USDC),
        chain: 'solana',
        wallet: 'solana',
        quote: send(h.keys.payee),
      }),
      4,
      'retired_wallet',
    );
    expect(h.opens.count).toBe(opens);
    expect(h.window().left()).toBe(100n * USDC);

    // A wallet that is not retired does not sign here at all.
    failed(
      await signRetired(h.ctx(), {
        transaction: await sendWire(h, successor.address, h.old.address, USDC),
        chain: 'solana',
        wallet: successor.wallet,
        quote: send(h.old.address),
      }),
      2,
      'usage',
    );
  });

  it("signs a transfer to the successor, the retired wallet's one signature", async () => {
    const h = await home();
    const { successor } = rotated(await rotate(h.ctx(), {}));
    // The successor's token account exists here, so the bytes need no create.
    const empty = h.state.accounts?.[await tokenAccountOf(h.keys.payee, h.keys.mint)];
    if (empty?.token === undefined || empty.token === null) throw new Error('no payee account');
    h.state.accounts = {
      ...h.state.accounts,
      [await tokenAccountOf(successor.address as never, h.keys.mint)]: {
        ...empty,
        token: { ...empty.token, owner: successor.address as never },
      },
    };
    const reader = {
      ...fakeReader(h.state),
      latestBlockhash: async () => ({ blockhash: h.blockhash, lastValidBlockHeight: 1_000n }),
    } as unknown as SolanaChainReader;

    const answer = await signRetired(
      { ...h.ctx(), reader: () => reader },
      {
        transaction: await sendWire(h, h.old.address, successor.address, 30n * USDC),
        chain: 'solana',
        wallet: 'solana',
        quote: { kind: 'send', to: successor.address, mint: h.keys.mint, amount: 30n * USDC },
      },
    );

    if (!answer.ok) throw new Error(`expected a signature: ${answer.why}`);
    const signed = answer as SignTransactionAnswer;
    expect(signed.signer).toBe(h.old.address);
    expect(signed.effects.token_out[0]?.amount).toBe((30n * USDC).toString());
    // 30 USDC is above the 25 a transaction the caps allow, and counts nothing.
    expect(h.window().left()).toBe(100n * USDC);
  });

  it("a relayed sweep takes the relay's fee from what it sweeps, and counts only the fee", async () => {
    const h = await home((keys) => ({
      relays: [{ origin: RELAY, fee_payer: keys.sponsor, fee_to: keys.fund }],
    }));
    const relay = relayOf(h);

    const answer = rotated(await rotate(h.ctx(relay.fetch), { sweep: true, relay: RELAY }));

    const { sweep, successor } = answer;
    expect(sweep).toMatchObject({
      held: HELD.toString(),
      amount: (HELD - RELAY_FEE).toString(),
      refused: null,
    });
    expect(sweep?.send).toMatchObject({
      status: 'settled',
      signature: RELAY_SIGNATURE,
      to: successor.address,
      fee: RELAY_FEE.toString(),
      relay: RELAY,
      fee_payer: h.keys.sponsor,
    });
    expect(relay.posted).toHaveLength(1);
    const decoded = decodeWire(relay.posted[0]?.transaction as string, 'base64');
    expect(decoded.feePayer).toBe(h.keys.sponsor);
    // The relay's fee leg counts in the caps; what reached the successor does not.
    expect(h.window().left()).toBe(100n * USDC - RELAY_FEE);
    expect(h.window().lamportsLeft()).toBe(100_000n);
  });

  it('a late claim: the retired wallet rotated again with --sweep pays the same successor', async () => {
    const h = await home();
    const first = rotated(await rotate(h.ctx(), {}));

    const usage = failed(await rotate(h.ctx(), { wallet: 'solana' }), 2, 'usage');
    expect(usage.why).toContain('--sweep');
    expect(usage.why).toContain(first.successor.wallet);

    const late = rotated(await rotate(h.ctx(), { wallet: h.old.address, sweep: true }));
    expect(late).toMatchObject({
      rotated: false,
      retired: first.retired,
      successor: first.successor,
    });
    expect(late.sweep?.send).toMatchObject({ to: first.successor.address, signer: h.old.address });
    expect(h.vault.list().map((w) => w.name)).toEqual(['solana', 'solana-2']);
  });

  it('a late answer whose successor is no longer in use says to put it in use before makefun signs', async () => {
    const h = await home();
    const first = rotated(await rotate(h.ctx(), {}));
    const other = await h.vault.seal({
      name: 'other',
      family: 'solana',
      key: crypto.getRandomValues(new Uint8Array(32)),
    });
    h.vault.use('other');

    const late = rotated(await rotate(h.ctx(), { wallet: h.old.address, sweep: true }));

    expect(late.successor).toMatchObject({ wallet: first.successor.wallet, in_use: false });
    const why = late.next?.why ?? '';
    expect(why).toContain(
      `${first.successor.address} is not the wallet in use: run agentpay wallet use ${first.successor.wallet} first`,
    );
    expect(why).not.toContain(other.address);
  });

  it('a sweep that fails leaves the rotation done, and says why', async () => {
    const h = await home(
      () => ({}),
      (keys, state) => ({ ...state, balances: { [keys.wallet]: 0n } }),
    );

    const answer = rotated(await rotate(h.ctx(), { sweep: true }));

    expect(answer.sweep).toMatchObject({ held: HELD.toString(), amount: '0', send: null });
    // No SOL for its own fee and no relay: send's `insufficient_funds`.
    expect(answer.sweep?.refused).toMatchObject({ exit: 4, rule: 'insufficient_funds' });
    // No SOL left behind: nothing to say about it.
    expect(answer.sweep).toMatchObject({ sol_left_lamports: '0', sol_left_why: null });
    expect(answer.sweep?.why).toContain('nothing was swept');
    expect(h.vault.get('solana').retired).toBe(answer.retired.retired_at);
    expect(h.vault.active('solana')?.name).toBe('solana-2');
    expect(h.submitter.sent).toEqual([]);
  });

  it('a wallet holding no USDC rotates with nothing to sweep', async () => {
    const h = await home();
    const account = await tokenAccountOf(h.keys.wallet, h.keys.mint);
    const accounts = { ...h.state.accounts };
    delete accounts[account];
    h.state.accounts = accounts;
    const reader = {
      ...fakeReader(h.state),
      latestBlockhash: async () => ({ blockhash: h.blockhash, lastValidBlockHeight: 1_000n }),
    } as unknown as SolanaChainReader;

    const answer = rotated(await rotate({ ...h.ctx(), reader: () => reader }, { sweep: true }));

    expect(answer.sweep).toMatchObject({ held: '0', amount: '0', send: null, refused: null });
    expect(answer.sweep?.why).toContain('holds no USDC');
    expect(h.submitter.sent).toEqual([]);
  });

  it('rotates an EVM wallet with no sweep, and refuses --sweep for one before anything changes', async () => {
    const h = await home();
    const evm = await h.vault.seal({
      name: 'evm',
      family: 'evm',
      key: crypto.getRandomValues(new Uint8Array(32)),
    });
    h.vault.use('evm');

    failed(await rotate(h.ctx(), { wallet: 'evm', sweep: true }), 2, 'usage');
    expect(h.vault.list().map((w) => w.name)).toEqual(['evm', 'solana']);

    const answer = rotated(await rotate(h.ctx(), { wallet: 'evm' }));
    expect(answer).toMatchObject({
      family: 'evm',
      retired: { wallet: 'evm', address: evm.address },
      successor: { wallet: 'evm-2', in_use: true },
      sweep: null,
      next: null,
    });
    expect(answer.successor.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(h.vault.active('evm')?.name).toBe('evm-2');
    // The Solana wallet in use is untouched.
    expect(h.vault.active('solana')?.name).toBe('solana');
  });

  it('refuses --relay without --sweep and a key-shaped --name before a key is made', async () => {
    const h = await home();

    failed(await rotate(h.ctx(), { relay: RELAY }), 2, 'usage');
    const shaped = failed(await rotate(h.ctx(), { name: h.old.address }), 2, 'usage');
    expect(shaped.why).not.toContain(h.old.address);
    failed(await rotate(h.ctx(), { name: 'no spaces' }), 2, 'usage');
    expect(h.vault.list().map((w) => w.name)).toEqual(['solana']);
    expect(h.vault.get('solana').retired).toBeUndefined();
  });

  it('refuses a --relay the policy does not pin before a key is made or the wallet retired', async () => {
    const h = await home();
    const f = failed(
      await rotate(h.ctx(), { sweep: true, relay: RELAY }),
      4,
      'fee_payer_not_pinned',
    );
    expect(f.why).toContain('nothing was rotated');
    expect(h.vault.list().map((w) => w.name)).toEqual(['solana']);
    expect(h.vault.get('solana').retired).toBeUndefined();
    expect(h.vault.active('solana')?.name).toBe('solana');
  });

  it('names the successor after the old wallet', () => {
    const vault = (names: string[]) => ({ list: () => names.map((name) => ({ name })) }) as never;
    expect(successorName(vault(['solana']), 'solana')).toBe('solana-2');
    expect(successorName(vault(['solana', 'solana-2']), 'solana')).toBe('solana-3');
    expect(successorName(vault(['payer-3']), 'payer-3')).toBe('payer-4');
    expect(successorName(vault([]), 'a'.repeat(64))).toBe(`${'a'.repeat(62)}-2`);
  });
});

/**
 * A fake relay: its quote for the send asked (creating the recipient's account when the chain does
 * not hold it), and a pay route that settles.
 */
function relayOf(h: Harness) {
  const posted: { transaction: string; paymentId: string }[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== RELAY) throw new Error(`not the relay: ${url.origin}`);
    if (request.method === 'GET' && url.pathname === RELAY_QUOTE_PATH) {
      const to = url.searchParams.get('to') as string;
      const toTokenAccount = await tokenAccountOf(to as never, h.keys.mint);
      return Response.json({
        network: SOLANA_MAINNET,
        asset: USDC_MINT_MAINNET,
        to,
        toTokenAccount,
        amount: url.searchParams.get('amount'),
        fee: RELAY_FEE.toString(),
        rent: '0',
        createAccount: h.state.accounts?.[toTokenAccount] === undefined,
        feeTo: h.keys.fund,
        feeToTokenAccount: await tokenAccountOf(h.keys.fund, h.keys.mint),
        feePayer: h.keys.sponsor,
        blockhash: h.blockhash,
        lastValidBlockHeight: '1000',
        maxComputeUnits: 200_000,
        maxPriorityFeeMicroLamports: 1_000,
        payEndpoint: RELAY_PAY_PATH,
      });
    }
    if (request.method === 'POST' && url.pathname === RELAY_PAY_PATH) {
      const body = (await request.json()) as { transaction: string; paymentId: string };
      posted.push(body);
      return Response.json({
        paymentId: body.paymentId,
        status: 'settled',
        network: SOLANA_MAINNET,
        signature: RELAY_SIGNATURE,
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, posted };
}

describe('rotate: a relayed sweep is counted with its lapse', () => {
  it("counts the retired wallet's relayed transfer as sponsored, and frees its fee once it provably never landed", async () => {
    const h = await home((keys) => ({
      relays: [{ origin: RELAY, fee_payer: keys.sponsor, fee_to: keys.fund }],
    }));
    const relay = relayOf(h);
    const chain: FakeLapseState = { slot: 4_321n };
    const lapse = fakeLapseReader(chain);
    const spendFile = join(h.home, 'wallets', 'mcp-spend.json');
    const ledger = () => new SpendWindow({ perCall: 0n, perDay: 0n, file: spendFile });

    rotated(
      await rotate(
        { ...h.ctx(relay.fetch), lapse: () => ({ window: ledger(), reader: () => lapse }) },
        { sweep: true, relay: RELAY },
      ),
    );

    // The relayer paid the fee: the transfer is sponsored, recorded with the retired wallet as
    // its signer, the relay's blockhash and the slot read before it was signed.
    const [spend] = ledger().sponsoredLapsing(5);
    expect(spend).toMatchObject({
      chain: SOLANA_MAINNET,
      signer: h.old.address,
      blockhash: h.blockhash,
      slot: 4_321n,
      signedHeight: 1_000n,
    });
    expect(h.window().left()).toBe(100n * USDC - RELAY_FEE);

    // Nothing is freed before finality passes signedHeight + 150.
    expect((await sweepLapsed({ window: ledger(), reader: () => lapse })).freed).toEqual([]);
    expect(h.window().left()).toBe(100n * USDC - RELAY_FEE);

    // Past it, its blockhash lapsed and the retired wallet's history does not hold it: freed.
    chain.finalizedHeight = 1_151n;
    const swept = await sweepLapsed({ window: ledger(), reader: () => lapse });
    expect(swept.freed).toEqual([spend?.paymentId]);
    expect(lapse.callsTo('history')).toEqual([
      { method: 'history', args: [h.old.address, 4_321n] },
    ]);
    expect(h.window().left()).toBe(100n * USDC);
  });
});

describe('a retired wallet still collects what it is owed', () => {
  /**
   * `reader` whose simulation answers the inner instructions it is asked for, as a node does:
   * none of the retired wallet's own inside the fixtures' program calls.
   */
  function answeringInner(reader: ChainReader): ChainReader {
    return new Proxy(reader, {
      get(target, property) {
        if (property === 'simulate') {
          return async (...args: Parameters<ChainReader['simulate']>) => {
            const answer = await target.simulate(...args);
            return answer.ok ? { ...answer, innerTransfers: [] } : answer;
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** A home rotated once, Make.fun's world built for the retired wallet, and its signing. */
  async function retiredHome() {
    const h = await home();
    const { successor } = rotated(await rotate(h.ctx(), {}));
    const world = await makefunWorld({
      ...makefun,
      wallet: { address: h.old.address } as unknown as MakefunKeys['wallet'],
    });
    const sign = (fx: MakefunTransaction, wallet = 'solana') =>
      signTransaction(
        {
          vault: h.vault,
          rails: h.rails,
          policy: h.ctx().policy,
          reader: () => answeringInner(makefunReader(fx)),
          window: h.ctx().window,
        },
        { transaction: fx.wire, chain: 'solana', wallet, origin: MAKEFUN_ORIGIN },
      );
    return { h, successor, world, sign };
  }

  it('signs a rails-explained claim and a deposit coming back, counting nothing in USDC', async () => {
    const { h, world, sign } = await retiredHome();
    const left = h.window().left();

    for (const fx of [await claimHousePaid(world), closeProposal(world)]) {
      const signed = SignTransactionAnswerSchema.parse(await sign(fx));
      expect(signed.signer).toBe(h.old.address);
      expect(signed.effects.token_out).toEqual([]);
    }
    // Named by its address alike.
    SignTransactionAnswerSchema.parse(await sign(await claimHousePaid(world), h.old.address));
    expect(h.window().left()).toBe(left);
  });

  it('refuses a transaction with a leg of its own to anyone else, held or not, as wallet_retired', async () => {
    const { h, successor, world, sign } = await retiredHome();
    const left = h.window().left();
    const opens = h.opens.count;

    // An entry fee the gate allows for any wallet: a leg of its own to the house, so not for a
    // retired one.
    const fee = failed(await sign(entryFeeHousePaid(world)), 3, 'wallet_retired');
    expect(fee.successor).toBe(successor.address);
    expect(fee.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );
    expectRetiredWords(fee.why, successor.address);
    // A claim forwarded to someone the policy does not name: held for anyone else, and for a
    // retired wallet refused for its leg, never held (no approval is recorded).
    const forward = failed(
      await sign(await claimForward(world, makefun.stranger.address, { shape: 'house' })),
      3,
      'wallet_retired',
    );
    expect(forward.why).toContain(`USDC to ${makefun.stranger.address}`);
    expect(forward.approval_id).toBeUndefined();
    expectRetiredWords(forward.why, successor.address);
    expect(h.opens.count).toBe(opens);
    expect(h.window().left()).toBe(left);
  });

  it('what arrives goes on to the successor by the late sweep', async () => {
    const { h, successor, world, sign } = await retiredHome();
    SignTransactionAnswerSchema.parse(await sign(await claimHousePaid(world)));
    // The fixture chain holds the old wallet's USDC: what the claim brought in.
    const late = rotated(await rotate(h.ctx(), { wallet: 'solana', sweep: true }));
    expect(late).toMatchObject({ rotated: false, successor: { address: successor.address } });
    expect(late.sweep).toMatchObject({ held: HELD.toString(), amount: HELD.toString() });
    expect(late.sweep?.send).toMatchObject({ to: successor.address, signer: h.old.address });
  });
});
