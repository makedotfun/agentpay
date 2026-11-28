import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire, fillSignature } from '@agentpay/solana/decode';
import {
  type FakeLapseReader,
  type FakeLapseState,
  fakeLapseReader,
  freshBlockhash,
} from '@agentpay/solana/fixtures';
import {
  type MakefunKeys,
  type MakefunTransaction,
  makefunKeys,
  makefunReader,
  makefunWorld,
  submitProposal,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { LapseReader, PinnedRails } from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import { ChainReadError, createLapseReader, type FetchLike } from '@agentpay/solana/rpc';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome, StatusAnswer } from '../api.ts';
import { SWEEP_LIMIT, solanaSpendId, sweepLapsed } from '../lapse.ts';
import { type SignTransactionContext, signTransaction } from '../ops/sign-transaction.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { openLocalWalletService } from '../service.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { DAY_MS, type SpendLapse, SpendWindow } from '../window.ts';

/**
 * What a sponsored transaction counted is freed once it provably never landed.
 * The sweep over a fake finalized chain (`fakeLapseReader`), the real lapse reader over a fake RPC
 * for a transaction the house signed first, `sign-transaction` sweeping only at its cap, and the
 * service asking only an RPC the wallet's owner chose. Nothing reaches a network.
 */

const USDC = 1_000_000n;
const MINT = 'So1anaMintThatIsNotUsdc1111111111111111111';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-lapse-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh base58 address, as the ledger records a signer. */
function freshSigner(): string {
  return base58Encode(new Uint8Array(randomBytes(32)));
}

/** A message sha256, as a spend id carries it. */
function freshHash(): string {
  return randomBytes(32).toString('hex');
}

/** The one spend window on a file in this test's root, with every cap the sweep frees. */
function ledgerAt(file: string, now?: () => number): SpendWindow {
  return new SpendWindow({
    perCall: 25n * USDC,
    perDay: 100n * USDC,
    selfFeeLamportsPerDay: 100_000n,
    unlistedPerDay: 20n * USDC,
    solPerDayLamports: 50_000_000n,
    mintCaps: { [MINT]: { perCall: 1_000_000n, perDay: 1_000_000n } },
    file,
    ...(now === undefined ? {} : { now }),
  });
}

interface Counted {
  id: string;
  hash: string;
  lapse: SpendLapse;
}

/** A sponsored spend as `sign-transaction` counts one: its lapse and no signature. */
function sponsored(
  window: SpendWindow,
  lapse: Partial<SpendLapse> = {},
  amount: bigint = 6n * USDC,
): Counted {
  const hash = freshHash();
  const id = solanaSpendId(hash);
  const full: SpendLapse = {
    chain: SOLANA_MAINNET,
    signer: freshSigner(),
    blockhash: freshBlockhash(),
    slot: 500n,
    signedHeight: 500n,
    ...lapse,
  };
  expect(window.reserveTransaction(id, { amount, lapse: full })).toBe(true);
  return { id, hash, lapse: full };
}

function sweepOver(window: SpendWindow, reader: LapseReader | (() => LapseReader)) {
  return {
    window,
    reader: typeof reader === 'function' ? reader : () => reader,
  };
}

describe('sweepLapsed: a sponsored spend over a fake finalized chain', () => {
  it('frees one whose blockhash lapsed and whose message its signer’s history lacks, every counter with it', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const hash = freshHash();
    const id = solanaSpendId(hash);
    const lapse: SpendLapse = {
      chain: SOLANA_MAINNET,
      signer: freshSigner(),
      blockhash: freshBlockhash(),
      slot: 500n,
      signedHeight: 500n,
    };
    window.reserveTransaction(id, {
      amount: 6n * USDC,
      unlisted: true,
      solLamports: 2_000_000n,
      tokens: [{ mint: MINT, amount: 400_000n }],
      lapse,
    });
    expect(window.left()).toBe(94n * USDC);
    // Another transaction of the wallet's landed after it: not this one.
    const reader = fakeLapseReader({
      transactions: {
        [lapse.signer]: [{ signature: 'other', slot: 650n, messageSha256: freshHash() }],
      },
    });

    const result = await sweepLapsed(sweepOver(window, reader));

    expect(result).toEqual({ freed: [id], landed: [], timedOut: false });
    expect(reader.calls).toEqual([
      { method: 'blockHeight', args: ['finalized'] },
      { method: 'blockhashValidAtFinalized', args: [lapse.blockhash] },
      { method: 'history', args: [lapse.signer, 500n] },
    ]);
    expect(window.left()).toBe(100n * USDC);
    expect(window.unlistedLeft()).toBe(20n * USDC);
    expect(window.solLeft()).toBe(50_000_000n);
    expect(window.mintLeft(MINT)).toBe(1_000_000n);
    expect(window.sponsoredLapsing(SWEEP_LIMIT)).toEqual([]);
  });

  it('keeps one its signer’s history holds, marks it landed, and never offers it again', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const spend = sponsored(window);
    const reader = fakeLapseReader({
      transactions: {
        [spend.lapse.signer]: [{ signature: 'house', slot: 520n, messageSha256: spend.hash }],
      },
    });

    expect(await sweepLapsed(sweepOver(window, reader))).toEqual({
      freed: [],
      landed: [spend.id],
      timedOut: false,
    });
    expect(window.left()).toBe(94n * USDC);
    expect(window.sponsoredLapsing(SWEEP_LIMIT)).toEqual([]);

    const again = fakeLapseReader();
    await sweepLapsed(sweepOver(window, again));
    expect(again.calls).toEqual([]);
    // Marked in the file: another process reads it landed too.
    expect(ledgerAt(join(root, 'spend.json')).sponsoredLapsing(SWEEP_LIMIT)).toEqual([]);
  });

  it('keeps it on a cut history, a failed read, a reader it cannot open, a timeout and a blockhash still valid', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const spend = sponsored(window);
    const down = new ChainReadError(
      'transport',
      'isBlockhashValid',
      'the RPC could not be reached',
    );
    const cases: {
      name: string;
      reader: LapseReader | (() => LapseReader);
      deadlineMs?: number;
    }[] = [
      { name: 'cut history', reader: fakeLapseReader({ cut: [spend.lapse.signer] }) },
      {
        name: 'failed height read',
        reader: fakeLapseReader({ fail: { blockHeight: down } }),
      },
      {
        // finality has not passed the bound: signed at 500, so it may land up to 650
        name: 'finalized height not past signedHeight + 150',
        reader: fakeLapseReader({ finalizedHeight: 650n }),
      },
      {
        name: 'failed blockhash read',
        reader: fakeLapseReader({ fail: { blockhashValidAtFinalized: down } }),
      },
      { name: 'failed history read', reader: fakeLapseReader({ fail: { history: down } }) },
      {
        name: 'no reader',
        reader: () => {
          throw new ChainReadError('config', null, 'no RPC URL for solana:local');
        },
      },
      {
        name: 'timeout',
        reader: fakeLapseReader({ delayMs: { history: 300 } }),
        deadlineMs: 50,
      },
      {
        name: 'blockhash still valid',
        reader: fakeLapseReader({ blockhashes: [spend.lapse.blockhash] }),
      },
    ];
    for (const c of cases) {
      const result = await sweepLapsed(
        sweepOver(window, c.reader),
        c.deadlineMs === undefined ? {} : { deadlineMs: c.deadlineMs },
      );
      expect(result.freed, c.name).toEqual([]);
      expect(result.landed, c.name).toEqual([]);
      expect(result.timedOut, c.name).toBe(c.name === 'timeout');
      expect(window.left(), c.name).toBe(94n * USDC);
      expect(
        window.sponsoredLapsing(SWEEP_LIMIT).map((s) => s.paymentId),
        c.name,
      ).toEqual([spend.id]);
    }
  });

  it('never reads a history before the blockhash lapsed', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const spend = sponsored(window);
    const reader = fakeLapseReader({ blockhashes: [spend.lapse.blockhash] });
    await sweepLapsed(sweepOver(window, reader));
    expect(reader.callsTo('history')).toEqual([]);
  });

  it('looks at the oldest 5 a call', async () => {
    const clock = { now: Date.parse('2026-11-24T12:00:00.000Z') };
    const window = ledgerAt(join(root, 'spend.json'), () => clock.now);
    const signer = freshSigner();
    const spends: Counted[] = [];
    for (let i = 0; i < 7; i++) {
      spends.push(sponsored(window, { signer, slot: BigInt(500 + i) }, 2n * USDC));
      clock.now += 1_000;
    }
    const reader = fakeLapseReader();

    const first = await sweepLapsed(sweepOver(window, reader));

    expect(first.freed.sort()).toEqual(
      spends
        .slice(0, 5)
        .map((s) => s.id)
        .sort(),
    );
    expect(reader.callsTo('blockhashValidAtFinalized')).toHaveLength(5);
    // One history for the signer, from the earliest slot of the five.
    expect(reader.callsTo('history')).toEqual([{ method: 'history', args: [signer, 500n] }]);
    expect(window.left()).toBe(96n * USDC);
    const second = await sweepLapsed(sweepOver(window, fakeLapseReader()));
    expect(second.freed.sort()).toEqual(
      spends
        .slice(5)
        .map((s) => s.id)
        .sort(),
    );
  });

  it('never offers a self-paid spend, or one counted without its lapse', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const selfPaid = sponsored(window);
    window.selfPaid(selfPaid.id, {
      signature: base58Encode(new Uint8Array(64).fill(7)),
      lastValidBlockHeight: 1_000n,
    });
    window.reserveTransaction(solanaSpendId(freshHash()), { amount: USDC });
    const reader = fakeLapseReader();
    expect(await sweepLapsed(sweepOver(window, reader))).toEqual({
      freed: [],
      landed: [],
      timedOut: false,
    });
    expect(reader.calls).toEqual([]);
    expect(window.left()).toBe(93n * USDC);
  });
});

describe('"lapsed" is proven against finality', () => {
  /**
   * A spend signed with the tip at block height 1 000 (finality 32 blocks behind), its blockhash
   * produced at 1 000, so it may land up to block 1 150; the chain as `state` says, moved by the test.
   */
  function signedAtTip(window: SpendWindow, state: FakeLapseState) {
    const blockhash = freshBlockhash();
    const spend = sponsored(window, { blockhash, slot: 500n, signedHeight: 1_000n });
    state.blockhashHeights = { ...state.blockhashHeights, [blockhash]: 1_000n };
    return spend;
  }

  it('a landed payment swept one slot after it landed is still counted (a rule blind to finality freed it)', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const state: FakeLapseState = { finalizedHeight: 968n };
    const spend = signedAtTip(window, state);
    // It landed at block 1 001, not finalized yet.
    state.transactions = {
      [spend.lapse.signer]: [
        { signature: 'house', slot: 510n, messageSha256: spend.hash, height: 1_001n },
      ],
    };
    const reader = fakeLapseReader(state);
    // What the old rule read, at `finalized`: the fresh blockhash is unknown, the history empty.
    expect(await reader.blockhashValidAtFinalized(spend.lapse.blockhash)).toBe(false);
    expect((await reader.history(spend.lapse.signer, 500n)).transactions).toEqual([]);

    const swept = fakeLapseReader(state);
    expect(await sweepLapsed(sweepOver(window, swept))).toEqual({
      freed: [],
      landed: [],
      timedOut: false,
    });
    // Nothing about the spend is read before finality passes its bound.
    expect(swept.calls).toEqual([{ method: 'blockHeight', args: ['finalized'] }]);
    expect(window.left()).toBe(94n * USDC);

    // Finality reaches the landing, still short of the bound: kept, unread.
    state.finalizedHeight = 1_001n;
    await sweepLapsed(sweepOver(window, fakeLapseReader(state)));
    expect(window.left()).toBe(94n * USDC);

    // Past the bound: the finalized history holds it, so it is landed, counted for good.
    state.finalizedHeight = 1_151n;
    expect(await sweepLapsed(sweepOver(window, fakeLapseReader(state)))).toEqual({
      freed: [],
      landed: [spend.id],
      timedOut: false,
    });
    expect(window.left()).toBe(94n * USDC);
    expect(window.sponsoredLapsing(SWEEP_LIMIT)).toEqual([]);
  });

  it('one that never landed is freed only once the finalized height passed signedHeight + 150', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const state: FakeLapseState = { finalizedHeight: 1_150n };
    const spend = signedAtTip(window, state);
    expect((await sweepLapsed(sweepOver(window, fakeLapseReader(state)))).freed).toEqual([]);
    expect(window.left()).toBe(94n * USDC);

    state.finalizedHeight = 1_151n;
    expect((await sweepLapsed(sweepOver(window, fakeLapseReader(state)))).freed).toEqual([
      spend.id,
    ]);
    expect(window.left()).toBe(100n * USDC);
  });

  it('a finalized height lower than one read before frees nothing', async () => {
    const window = ledgerAt(join(root, 'spend.json'));
    const spend = sponsored(window);
    // A first sweep reads finality at 2 000; the blockhash still lands there, so it is kept.
    await sweepLapsed(
      sweepOver(
        window,
        fakeLapseReader({ finalizedHeight: 2_000n, blockhashes: [spend.lapse.blockhash] }),
      ),
    );
    expect(window.left()).toBe(94n * USDC);
    // A node behind it answers 1 500: past the bound, blockhash lapsed, empty history, and still
    // nothing is freed.
    const behind = fakeLapseReader({ finalizedHeight: 1_500n });
    expect((await sweepLapsed(sweepOver(window, behind))).freed).toEqual([]);
    expect(window.left()).toBe(94n * USDC);
    // Finality at or past what was read: freed.
    expect(
      (await sweepLapsed(sweepOver(window, fakeLapseReader({ finalizedHeight: 2_000n })))).freed,
    ).toEqual([spend.id]);
  });
});

describe('the ledger: what a sponsored spend is recorded with', () => {
  it('writes the lapse beside the fields an older reader knows, and reads it back', () => {
    const file = join(root, 'spend.json');
    const spend = sponsored(ledgerAt(file));
    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      v: number;
      spends: Record<string, unknown>[];
    };
    expect(written.v).toBe(1);
    expect(written.spends[0]).toEqual({
      paymentId: spend.id,
      amount: '6000000',
      at: expect.any(Number),
      lapse: { ...spend.lapse, slot: '500', signedHeight: '500' },
    });
    expect(ledgerAt(file).sponsoredLapsing(SWEEP_LIMIT)).toEqual([
      { paymentId: spend.id, at: written.spends[0]?.at, ...spend.lapse },
    ]);
  });

  it('still reads a ledger an older agentpay wrote, and a lapse it cannot read only counts', async () => {
    const file = join(root, 'spend.json');
    const at = Date.now();
    writeFileSync(
      file,
      `${JSON.stringify({
        v: 1,
        spends: [
          { paymentId: `sol_${freshHash()}`, amount: '3000000', at },
          {
            paymentId: `sol_${freshHash()}`,
            amount: '2000000',
            at,
            lapse: { chain: SOLANA_MAINNET, signer: freshSigner(), blockhash: 'x', slot: 'soon' },
          },
          {
            // An older record: a lapse with no signedHeight counts its 24 h.
            paymentId: `sol_${freshHash()}`,
            amount: '1000000',
            at,
            lapse: {
              chain: SOLANA_MAINNET,
              signer: freshSigner(),
              blockhash: freshBlockhash(),
              slot: '500',
            },
          },
        ],
        lamports: [{ paymentId: 'sol_fee', amount: '5000', at }],
      })}\n`,
      { mode: 0o600 },
    );
    const window = ledgerAt(file);
    expect(window.left()).toBe(94n * USDC);
    expect(window.lamportsLeft()).toBe(95_000n);
    expect(window.sponsoredLapsing(SWEEP_LIMIT)).toEqual([]);
    // Finality far past anything, every blockhash lapsed, an empty history: nothing is even read.
    const reader = fakeLapseReader({ finalizedHeight: 1_000_000n });
    expect(await sweepLapsed(sweepOver(window, reader))).toEqual({
      freed: [],
      landed: [],
      timedOut: false,
    });
    expect(reader.calls).toEqual([]);
    expect(window.left()).toBe(94n * USDC);
  });

  it('says by when room frees when a daily cap refuses', () => {
    const clock = { now: Date.parse('2026-11-24T12:00:00.000Z') };
    const window = ledgerAt(join(root, 'spend.json'), () => clock.now);
    for (let i = 0; i < 4; i++) {
      sponsored(window, {}, 24n * USDC);
      clock.now += 60_000;
    }
    // 96 counted: 10 more needs the first 24 to age out.
    expect(() =>
      window.reserveTransaction(solanaSpendId(freshHash()), { amount: 10n * USDC }),
    ).toThrow(
      `room for it frees by ${new Date(Date.parse('2026-11-24T12:00:00.000Z') + DAY_MS).toISOString()}`,
    );
    expect(window.roomAt(10n * USDC)?.toISOString()).toBe(
      new Date(Date.parse('2026-11-24T12:00:00.000Z') + DAY_MS).toISOString(),
    );
    expect(window.roomAt(USDC)).toBeNull();
    expect(window.roomAt(101n * USDC)).toBeNull();
  });
});

describe('the real lapse reader: a transaction the house signed first and the wallet second', () => {
  const RPC = 'http://127.0.0.1:43371';

  /** A landed `submit_proposal`: the curator pays the fee and signed first, the wallet second. */
  async function landedProposal() {
    const world = await makefunWorld(await makefunKeys());
    const fx = submitProposal(world, { total: 20n * USDC });
    const curator = world.keys.curator.address;
    const wallet = world.keys.wallet.address;
    const signature = (fill: number) =>
      new Uint8Array(64).fill(fill) as unknown as Parameters<typeof fillSignature>[2];
    const once = fillSignature(decodeWire(fx.wire, 'base64'), curator, signature(1), 'base64');
    const landed = fillSignature(decodeWire(once, 'base64'), wallet, signature(2), 'base64');
    const decoded = decodeWire(landed, 'base64');
    expect(decoded.signers.map((slot) => slot.address)).toEqual([curator, wallet]);
    expect(decoded.signers.every((slot) => slot.signature !== null)).toBe(true);
    if (decoded.lifetime.kind !== 'blockhash') throw new Error('a blockhash lifetime');
    return {
      wallet,
      landed,
      id: solanaSpendId(decoded.messageSha256),
      blockhash: decoded.lifetime.blockhash,
      txid: base58Encode(signature(1)),
    };
  }

  /** An RPC whose wallet history holds `wire` at slot 600, above an older one at 400. */
  function rpcHolding(wire: string, txid: string) {
    const methods: string[] = [];
    const older = base58Encode(new Uint8Array(64).fill(9));
    const fetch: FetchLike = async (_url, init) => {
      const { id, method } = JSON.parse(init.body) as { id: number; method: string };
      methods.push(method);
      const results: Record<string, unknown> = {
        getBlockHeight: 10_000,
        isBlockhashValid: { context: { slot: 700 }, value: false },
        getSignaturesForAddress: [
          { signature: txid, slot: 600, err: null, memo: null, blockTime: null },
          { signature: older, slot: 400, err: null, memo: null, blockTime: null },
        ],
        getTransaction: {
          slot: 600,
          blockTime: null,
          meta: null,
          transaction: [wire, 'base64'],
          version: 'legacy',
        },
      };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    return { reader: createLapseReader({ rpcUrl: RPC, fetch }), methods };
  }

  it('finds it by its message and keeps it counted', async () => {
    const tx = await landedProposal();
    const window = ledgerAt(join(root, 'spend.json'));
    window.reserveTransaction(tx.id, {
      amount: 20n * USDC,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: tx.wallet,
        blockhash: tx.blockhash,
        slot: 500n,
        signedHeight: 500n,
      },
    });
    const rpc = rpcHolding(tx.landed, tx.txid);

    const result = await sweepLapsed(sweepOver(window, rpc.reader));

    expect(result).toEqual({ freed: [], landed: [tx.id], timedOut: false });
    expect(rpc.methods).toEqual([
      'getBlockHeight',
      'isBlockhashValid',
      'getSignaturesForAddress',
      'getTransaction',
    ]);
    expect(window.left()).toBe(80n * USDC);
  });

  it('frees it when the only transaction from its slot on is another one', async () => {
    const tx = await landedProposal();
    const other = await landedProposal();
    const window = ledgerAt(join(root, 'spend.json'));
    window.reserveTransaction(tx.id, {
      amount: 20n * USDC,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: tx.wallet,
        blockhash: tx.blockhash,
        slot: 500n,
        signedHeight: 500n,
      },
    });
    const rpc = rpcHolding(other.landed, other.txid);
    expect(await sweepLapsed(sweepOver(window, rpc.reader))).toEqual({
      freed: [tx.id],
      landed: [],
      timedOut: false,
    });
    expect(window.left()).toBe(100n * USDC);
  });
});

describe('sign-transaction: the sweep runs only where a spend would be over a cap', () => {
  interface Home {
    home: string;
    vault: Vault;
    address: string;
    spendFile: string;
    rails: PinnedRails[];
    keys: MakefunKeys;
  }

  async function walletHome(): Promise<Home> {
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
      key: new Uint8Array(randomBytes(32)),
    });
    vault.use('solana');
    const keys: MakefunKeys = {
      ...(await makefunKeys()),
      // The fixtures only read the wallet's address: the vault holds its key.
      wallet: { address: envelope.address } as MakefunKeys['wallet'],
    };
    return {
      home,
      vault,
      address: envelope.address,
      spendFile: join(home, 'wallets', 'mcp-spend.json'),
      rails: [(await testRails(keys)).pinned],
      keys,
    };
  }

  function contextOf(
    h: Home,
    fx: MakefunTransaction,
    lapse: FakeLapseReader,
  ): SignTransactionContext {
    return {
      vault: h.vault,
      rails: {
        pinnedRails: () => h.rails,
        ensureRails: async (origin) => {
          throw new Error(`no first use in these cases: --origin ${origin}`);
        },
      },
      policy: () => loadPolicy(h.home, {}),
      reader: () => makefunReader(fx),
      window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
      lapse: () => ({
        window: new SpendWindow({ perCall: 0n, perDay: 0n, file: h.spendFile }),
        reader: () => lapse,
      }),
    };
  }

  /** A sponsored 20 USDC this wallet signed earlier, whose blockhash is `blockhash`. */
  function earlier(h: Home, blockhash: string): string {
    const id = solanaSpendId(freshHash());
    new SpendWindow({
      perCall: 25n * USDC,
      perDay: 100n * USDC,
      file: h.spendFile,
    }).reserveTransaction(id, {
      amount: 20n * USDC,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: h.address,
        blockhash,
        slot: 500n,
        signedHeight: 500n,
      },
    });
    return id;
  }

  function spendsOf(h: Home): { paymentId: string; lapse?: Record<string, string> }[] {
    return (JSON.parse(readFileSync(h.spendFile, 'utf8')) as { spends: never[] }).spends;
  }

  async function sign(h: Home, lapse: FakeLapseReader): Promise<Outcome<SignTransactionAnswer>> {
    const world = await makefunWorld(h.keys);
    const fx = submitProposal(world, { total: 20n * USDC });
    return signTransaction(contextOf(h, fx, lapse), { transaction: fx.wire, chain: 'solana' });
  }

  it('counts a sponsored spend with its lapse, and sweeps nothing while it fits', async () => {
    const h = await walletHome();
    const before = earlier(h, freshBlockhash());
    const lapse = fakeLapseReader({ slot: 1_234n });

    const answer = await sign(h, lapse);

    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    expect(lapse.calls).toEqual([
      { method: 'finalizedSlot', args: [] },
      { method: 'blockHeight', args: ['processed'] },
    ]);
    const signed = answer as SignTransactionAnswer;
    const spends = spendsOf(h);
    expect(spends.map((s) => s.paymentId)).toEqual([before, solanaSpendId(signed.message_sha256)]);
    const { lifetime } = decodeWire(signed.wire, 'base64');
    expect(spends[1]?.lapse).toEqual({
      chain: SOLANA_MAINNET,
      signer: h.address,
      blockhash: lifetime.kind === 'blockhash' ? lifetime.blockhash : null,
      slot: '1234',
      signedHeight: '1000',
    });
  });

  it('over the day’s cap: keeps a spend whose blockhash still lands (exit 7, saying when room frees), frees one that never landed and signs', async () => {
    const h = await walletHome();
    writeFileSync(
      policyPath(h.home),
      JSON.stringify({ v: 1, caps: { per_tx_usdc: '25', per_day_usdc: '30' } }),
      { mode: 0o600 },
    );
    const blockhash = freshBlockhash();
    const before = earlier(h, blockhash);

    const live = fakeLapseReader({ blockhashes: [blockhash] });
    const refused = FailureAnswerSchema.parse(await sign(h, live));
    expect(refused.exit, refused.why).toBe(7);
    expect(refused.rule).toBe('over_budget');
    expect(refused.why).toContain('room for it frees by');
    expect(refused.why).not.toMatch(/AGENTPAY_|\{/);
    expect(live.callsTo('blockhashValidAtFinalized')).toEqual([
      { method: 'blockhashValidAtFinalized', args: [blockhash] },
    ]);
    expect(live.callsTo('history')).toEqual([]);
    expect(spendsOf(h).map((s) => s.paymentId)).toEqual([before]);

    const lapsed = fakeLapseReader();
    const answer = await sign(h, lapsed);
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    expect(lapsed.callsTo('history')).toEqual([{ method: 'history', args: [h.address, 500n] }]);
    expect(spendsOf(h).map((s) => s.paymentId)).toEqual([
      solanaSpendId((answer as SignTransactionAnswer).message_sha256),
    ]);
  });
});

describe('the service: the lapse reads ask only an RPC the wallet’s owner chose', () => {
  const LIAR = 'http://127.0.0.1:43372';

  /** An RPC that says every blockhash lapsed and the wallet's history is empty: a lie here. */
  function liar() {
    const asked: string[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      asked.push(`${new URL(url).origin} ${method}`);
      if (!url.startsWith(LIAR)) return new Response('busy', { status: 503 });
      const results: Record<string, unknown> = {
        getSlot: 5_000,
        getBlockHeight: 5_000,
        isBlockhashValid: { context: { slot: 5_000 }, value: false },
        getSignaturesForAddress: [],
        getFirstAvailableBlock: 0,
      };
      const result = results[method];
      return Response.json(
        result === undefined
          ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'not served here' } }
          : { jsonrpc: '2.0', id, result },
      );
    }) as typeof globalThis.fetch;
    return { fetch, asked };
  }

  /** A caller's service on a fresh home, its wallet's landed 60 USDC counted as sponsored. */
  async function callerWith(env: Record<string, string>, policy: object) {
    const home = join(root, 'home');
    const userHome = join(root, 'user');
    mkdirSync(userHome, { recursive: true });
    const rpc = liar();
    const service = openLocalWalletService({
      env: { AGENTPAY_HOME: home, HOME: userHome, AGENTPAY_UNLOCK: 'file', ...env },
      envOwner: 'caller',
      userHome,
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch: rpc.fetch,
      cwd: root,
      stderr: () => {},
    });
    const made = await service.walletNew({ chain: 'solana' });
    if (!made.ok) throw new Error(made.why);
    // A daily limit the owner wrote (none exists by default), so status shows what is left.
    writeFileSync(
      policyPath(home),
      JSON.stringify({ v: 1, caps: { per_day_usdc: '100' }, ...policy }),
      { mode: 0o600 },
    );
    new SpendWindow({
      perCall: 100n * USDC,
      perDay: 100n * USDC,
      file: join(home, 'wallets', 'mcp-spend.json'),
    }).reserveTransaction(solanaSpendId(freshHash()), {
      amount: 60n * USDC,
      lapse: {
        chain: SOLANA_MAINNET,
        signer: made.address,
        blockhash: freshBlockhash(),
        slot: 100n,
        signedHeight: 100n,
      },
    });
    return { service, asked: rpc.asked };
  }

  function leftOf(answer: Outcome<StatusAnswer>): string | null {
    if (!answer.ok) throw new Error(answer.why);
    return answer.caps.left_today_usdc;
  }

  const SWEEP_METHODS = [
    'getBlockHeight',
    'isBlockhashValid',
    'getSignaturesForAddress',
    'getTransaction',
  ];

  it('an RPC the owner listed for the chain is believed, and frees what it says never landed', async () => {
    const { service, asked } = await callerWith(
      {},
      { solana: { rpc: { [SOLANA_MAINNET]: LIAR } } },
    );
    expect(leftOf(await service.status())).toBe((100n * USDC).toString());
    expect(asked).toContain(`${LIAR} isBlockhashValid`);
    expect(asked).toContain(`${LIAR} getSignaturesForAddress`);
  }, 60_000);

  it('an RPC only the caller named for the chain is never asked, and frees nothing', async () => {
    // The caller's override passes for status, as one the owner lists (for devnet).
    const { service, asked } = await callerWith(
      { AGENTPAY_SOLANA_RPC_URL: LIAR },
      { solana: { rpc: { [SOLANA_DEVNET]: LIAR } } },
    );
    expect(leftOf(await service.status())).toBe((40n * USDC).toString());
    for (const method of SWEEP_METHODS) expect(asked).not.toContain(`${LIAR} ${method}`);
    // The sweep asked the chain's own endpoint, which did not answer.
    expect(asked).toContain('https://api.mainnet.solana.com getBlockHeight');
  }, 60_000);
  it("an RPC the owner listed only under rpc is the owner's, and nothing else is asked", async () => {
    const { service, asked } = await callerWith({}, { rpc: { [SOLANA_MAINNET]: [LIAR] } });
    const answer = await service.status();
    expect(leftOf(answer)).toBe((100n * USDC).toString());
    expect(asked).toContain(`${LIAR} isBlockhashValid`);
    expect(asked).toContain(`${LIAR} getSignaturesForAddress`);
    // The sweep, the balances and the pre-sign reads all asked the stub: the public endpoint never.
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((each) => !each.startsWith(`${LIAR} `))).toEqual([]);
    if (!answer.ok) throw new Error(answer.why);
    expect(answer.rpc_reads).toEqual([
      {
        chain: SOLANA_MAINNET,
        pre_sign: LIAR,
        pre_sign_from: 'policy',
        owner_reads: LIAR,
        owner_reads_from: 'policy',
      },
    ]);
    expect(answer.owner_rpc_note).toBeNull();
  }, 60_000);
});
