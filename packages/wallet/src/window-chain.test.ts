import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_DEVNET, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  type FakeLapseReader,
  type FakeLapseState,
  type FixtureKeyOptions,
  fakeLapseReader,
  fakeReader,
  fixtureKeys,
  freshBlockhash,
  proxyEntryFee,
} from '@agentpay/solana/fixtures';
import { base58Encode } from '@agentpay/solana/keys';
import { DEVNET_RPC_URL, type LandingReader, MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSignerd } from './daemon.ts';
import { type LapseSweep, solanaSpendId, sweepLapsed } from './lapse.ts';
import { type SignTransactionContext, signTransaction } from './ops/sign-transaction.ts';
import { loadPolicy } from './policy.ts';
import { openLocalWalletService, SPEND_FILE } from './service.ts';
import { socketWalletService } from './socket.ts';
import { unlockSources } from './unlock.ts';
import { Vault } from './vault.ts';
import { SpendWindow } from './window.ts';

/**
 * A release reads only spends of the chain it was asked on. A self-paid mainnet
 * spend past its bound is never freed by a signing call naming another cluster (devnet's block
 * height is far above mainnet's, and its node does not find a mainnet signature); one recorded
 * with no chain counts its 24 h; and a missing signature status alone frees nothing unless the
 * owner's node's finalized history reaches back past the spend and does not hold it. Through the
 * operation with fake readers, and through a real signer daemon's socket over a fake RPC (each
 * cluster's public endpoint, the URL a chain with no RPC listed reads). Nothing reaches a network.
 */

const USDC = 1_000_000n;
const NOW = Date.parse('2026-11-24T12:00:00.000Z');
/** The mainnet spend was signed with the tip at 1 000: it may land up to block height 1 150. */
const SIGNED_HEIGHT = 1_000n;
const LAST_VALID = SIGNED_HEIGHT + 150n;
/** The finalized slot read before it was signed. */
const SIGNED_SLOT = 500n;
/** Devnet's finalized height, far above the mainnet spend's bound (as on the real clusters). */
const DEVNET_HEIGHT = 600_000n;

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-wchain-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function randomSignature(): string {
  return base58Encode(new Uint8Array(randomBytes(64)));
}

function randomSpendId(): string {
  return solanaSpendId(createHash('sha256').update(randomBytes(32)).digest('hex'));
}

interface Counted {
  id: string;
  signature: string;
}

/**
 * A self-paid spend of 30 USDC and a 5 000-lamport fee, signed on `chain` (or with no chain
 * recorded, as a spend counted without its lapse is) and marked with its signature and bound.
 */
function selfPaidSpend(window: SpendWindow, signer: string, chain: string | null): Counted {
  const id = randomSpendId();
  const signature = randomSignature();
  window.reserveTransaction(id, {
    amount: 30n * USDC,
    lamports: 5_000n,
    ...(chain === null
      ? {}
      : {
          lapse: {
            chain,
            signer,
            blockhash: freshBlockhash(),
            slot: SIGNED_SLOT,
            signedHeight: SIGNED_HEIGHT,
          },
        }),
  });
  expect(window.selfPaid(id, { signature, lastValidBlockHeight: LAST_VALID })).toBe(true);
  return { id, signature };
}

function windowOn(file: string): SpendWindow {
  return new SpendWindow({
    perCall: 100n * USDC,
    perDay: 100n * USDC,
    selfFeeLamportsPerDay: 100_000n,
    file,
    now: () => NOW,
  });
}

describe('SpendWindow.lapsed reads only the chain it is asked on', () => {
  const signer = base58Encode(new Uint8Array(randomBytes(32)));

  it('offers a spend recorded for that chain past its bound, with where its history is read', () => {
    const window = windowOn(join(root, 'spend.json'));
    const spend = selfPaidSpend(window, signer, SOLANA_MAINNET);
    expect(window.lapsed(SOLANA_MAINNET, LAST_VALID)).toEqual([]);
    expect(window.lapsed(SOLANA_MAINNET, LAST_VALID + 1n)).toEqual([
      {
        paymentId: spend.id,
        signature: spend.signature,
        lastValidBlockHeight: LAST_VALID,
        signer,
        slot: SIGNED_SLOT,
      },
    ]);
  });

  it('offers nothing recorded for another chain, however high its height', () => {
    const window = windowOn(join(root, 'spend.json'));
    selfPaidSpend(window, signer, SOLANA_MAINNET);
    expect(window.lapsed(SOLANA_DEVNET, DEVNET_HEIGHT)).toEqual([]);
  });

  it('offers nothing recorded with no chain: it counts its 24 h', () => {
    const window = windowOn(join(root, 'spend.json'));
    selfPaidSpend(window, signer, null);
    expect(window.lapsed(SOLANA_MAINNET, DEVNET_HEIGHT)).toEqual([]);
    expect(window.lapsed(SOLANA_DEVNET, DEVNET_HEIGHT)).toEqual([]);
    expect(window.left()).toBe(70n * USDC);
  });

  it("reads a sponsored spend only on its own chain: another chain's reader is never asked", async () => {
    const window = windowOn(join(root, 'spend.json'));
    const id = randomSpendId();
    window.reserveTransaction(id, {
      amount: 30n * USDC,
      lapse: {
        chain: SOLANA_MAINNET,
        signer,
        blockhash: freshBlockhash(),
        slot: SIGNED_SLOT,
        signedHeight: SIGNED_HEIGHT,
      },
    });
    const asked: string[] = [];
    const devnet = fakeLapseReader({ finalizedHeight: DEVNET_HEIGHT });
    const sweep: LapseSweep = {
      window,
      reader: (chain) => {
        asked.push(chain);
        if (chain === SOLANA_DEVNET) return devnet;
        throw new Error('no mainnet RPC in this case');
      },
    };
    expect((await sweepLapsed(sweep)).freed).toEqual([]);
    expect(asked).toEqual([SOLANA_MAINNET]);
    expect(devnet.calls).toEqual([]);
    expect(window.has(id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Through `sign-transaction`, with a fake reader per chain

interface Home {
  home: string;
  vault: Vault;
  wallet: string;
  spendFile: string;
  /** A transaction that decodes; no rails are pinned, so the gate refuses it after the release. */
  wire: string;
  window(): SpendWindow;
}

async function freshHome(): Promise<Home> {
  const home = join(root, 'home');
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
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  return {
    home,
    vault,
    wallet: envelope.address,
    spendFile,
    wire: (await proxyEntryFee(keys, keys.escrow)).wire,
    window: () => windowOn(spendFile),
  };
}

/** One chain as the release reads it: its heights, and the signatures its node finds. */
interface FakeChain {
  processed: bigint;
  finalized: bigint;
  found: Set<string>;
  /** The owner's lapse reads on it (its finalized history among them). */
  lapse: FakeLapseState;
}

function chainAt(finalized: bigint, lapse: FakeLapseState = {}): FakeChain {
  return {
    processed: finalized + 32n,
    finalized,
    found: new Set(),
    lapse: { finalizedHeight: finalized, processedHeight: finalized + 32n, ...lapse },
  };
}

interface Reads {
  /** `<chain> <method>` for every landing read. */
  landing: string[];
  /** Each chain's lapse reader, once asked for. */
  lapse: Map<string, FakeLapseReader>;
}

function contextOf(
  h: Home,
  chains: Record<string, FakeChain>,
  reads: Reads,
  options: { lapse?: boolean } = {},
): SignTransactionContext {
  const chainOf = (chain: string): FakeChain => {
    const found = chains[chain];
    if (found === undefined) throw new Error(`no ${chain} in this case`);
    return found;
  };
  const landingOf = (chain: string): LandingReader => ({
    async blockHeight(commitment = 'finalized') {
      reads.landing.push(`${chain} blockHeight ${commitment}`);
      return chainOf(chain)[commitment];
    },
    async signaturesFound(signatures) {
      reads.landing.push(`${chain} signaturesFound`);
      return signatures.map((s) => chainOf(chain).found.has(s));
    },
  });
  const lapse = (): LapseSweep => ({
    window: h.window(),
    reader: (chain) => {
      let reader = reads.lapse.get(chain);
      if (reader === undefined) {
        reader = fakeLapseReader(chainOf(chain).lapse);
        reads.lapse.set(chain, reader);
      }
      return reader;
    },
  });
  return {
    vault: h.vault,
    rails: {
      pinnedRails: () => [],
      ensureRails: async () => {
        throw new Error('no first use in these cases');
      },
    },
    policy: () => loadPolicy(h.home, {}),
    reader: () => fakeReader({}),
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile, now: () => NOW }),
    landing: (chain) => landingOf(chain),
    ...(options.lapse === false ? {} : { lapse }),
  };
}

function freshReads(): Reads {
  return { landing: [], lapse: new Map() };
}

describe('sign-transaction releases only spends of the chain it was asked on', () => {
  it('a call naming devnet never frees a mainnet spend past its bound (the daily cap stays)', async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, SOLANA_MAINNET);
    const reads = freshReads();
    // Mainnet's finality has not passed the bound; devnet's is far past it, and its node finds no
    // mainnet signature.
    const chains = {
      [SOLANA_MAINNET]: chainAt(LAST_VALID - 50n),
      [SOLANA_DEVNET]: chainAt(DEVNET_HEIGHT),
    };
    await signTransaction(contextOf(h, chains, reads), {
      transaction: h.wire,
      chain: SOLANA_DEVNET,
    });
    expect(h.window().has(spend.id)).toBe(true);
    expect(h.window().left()).toBe(70n * USDC);
    expect(h.window().lamportsLeft()).toBe(95_000n);
    // No status was asked of devnet about a spend it was never signed on.
    expect(reads.landing).not.toContain(`${SOLANA_DEVNET} signaturesFound`);
  });

  it('a call on the chain it was signed on still frees it once proved never landed', async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, SOLANA_MAINNET);
    const reads = freshReads();
    const chains = { [SOLANA_MAINNET]: chainAt(LAST_VALID + 1n) };
    await signTransaction(contextOf(h, chains, reads), {
      transaction: h.wire,
      chain: SOLANA_MAINNET,
    });
    expect(h.window().has(spend.id)).toBe(false);
    expect(h.window().left()).toBe(100n * USDC);
    expect(h.window().lamportsLeft()).toBe(100_000n);
    // The owner's finalized history of the signer, from its signing slot on, was read.
    expect(reads.lapse.get(SOLANA_MAINNET)?.callsTo('history')).toEqual([
      { method: 'history', args: [h.wallet, SIGNED_SLOT] },
    ]);
  });

  it('never frees a spend recorded with no chain: it counts its 24 h', async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, null);
    const reads = freshReads();
    const chains = { [SOLANA_MAINNET]: chainAt(LAST_VALID + 1n) };
    await signTransaction(contextOf(h, chains, reads), {
      transaction: h.wire,
      chain: SOLANA_MAINNET,
    });
    expect(h.window().has(spend.id)).toBe(true);
    expect(h.window().left()).toBe(70n * USDC);
  });

  it("a missing status alone frees nothing when the owner's node's history does not reach back past the spend", async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, SOLANA_MAINNET);
    const reads = freshReads();
    // A pruned node: `getSignatureStatuses` answers null for what it no longer holds, and the
    // history it serves is cut short before the signing slot.
    const chains = { [SOLANA_MAINNET]: chainAt(LAST_VALID + 1n, { cut: [h.wallet] }) };
    await signTransaction(contextOf(h, chains, reads), {
      transaction: h.wire,
      chain: SOLANA_MAINNET,
    });
    expect(reads.landing).toContain(`${SOLANA_MAINNET} signaturesFound`);
    expect(h.window().has(spend.id)).toBe(true);
    expect(h.window().left()).toBe(70n * USDC);
  });

  it("keeps a spend the owner's finalized history holds, whatever the status read answered", async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, SOLANA_MAINNET);
    const reads = freshReads();
    const messageSha256 = spend.id.slice('sol_'.length);
    const chains = {
      [SOLANA_MAINNET]: chainAt(LAST_VALID + 1n, {
        transactions: {
          [h.wallet]: [{ signature: spend.signature, slot: SIGNED_SLOT + 3n, messageSha256 }],
        },
      }),
    };
    await signTransaction(contextOf(h, chains, reads), {
      transaction: h.wire,
      chain: SOLANA_MAINNET,
    });
    expect(h.window().has(spend.id)).toBe(true);
  });

  it("frees nothing without the owner's lapse reads to prove it", async () => {
    const h = await freshHome();
    const spend = selfPaidSpend(h.window(), h.wallet, SOLANA_MAINNET);
    const reads = freshReads();
    const chains = { [SOLANA_MAINNET]: chainAt(LAST_VALID + 1n) };
    await signTransaction(contextOf(h, chains, reads, { lapse: false }), {
      transaction: h.wire,
      chain: SOLANA_MAINNET,
    });
    expect(h.window().has(spend.id)).toBe(true);
    expect(h.window().left()).toBe(70n * USDC);
  });
});

// ---------------------------------------------------------------------------------------------
// Through the signer daemon's socket, over a fake RPC per cluster's public endpoint

/** What each cluster's RPC answers; anything else is a JSON-RPC error. */
interface FakeRpc {
  height: bigint;
  /** `getFirstAvailableBlock`: the oldest slot the node's ledger holds. */
  firstAvailableBlock: bigint;
}

function rpcStub(clusters: Record<string, FakeRpc>, methods: string[]): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const origin = new URL(url).origin;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    const { id, method } = body;
    methods.push(`${origin} ${method}`);
    const json = (payload: object) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id, ...payload }), {
        headers: { 'content-type': 'application/json' },
      });
    const cluster = Object.entries(clusters).find(([at]) => new URL(at).origin === origin)?.[1];
    const result = (value: unknown) => json({ result: value });
    if (cluster !== undefined) {
      const signatures = (body.params?.[0] ?? []) as unknown[];
      switch (method) {
        case 'getBlockHeight':
          return result(Number(cluster.height));
        case 'getSlot':
          return result(Number(cluster.height) + 400);
        case 'getSignatureStatuses':
          return result({ context: { slot: 1 }, value: signatures.map(() => null) });
        case 'getSignaturesForAddress':
          return result([]);
        case 'getFirstAvailableBlock':
          return result(Number(cluster.firstAvailableBlock));
        case 'isBlockhashValid':
          return result({ context: { slot: 1 }, value: false });
      }
    }
    return json({ error: { code: -32601, message: `${method} is not in this test` } });
  }) as typeof fetch;
}

async function daemonWith(clusters: Record<string, FakeRpc>) {
  const signerHome = join(root, 'signer');
  const socketPath = join(root, 's.sock');
  const methods: string[] = [];
  const fetch = rpcStub(clusters, methods);
  const signerEnv = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
  const noStore = async (): Promise<never> => {
    throw new Error('the OS store is never asked in these tests');
  };
  const owner = openLocalWalletService({
    env: { ...signerEnv, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    cwd: root,
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  const made = await owner.walletNew({ chain: 'solana' });
  if (!made.ok) throw new Error(made.why);
  const daemon = await runSignerd({
    home: signerHome,
    socketPath,
    env: signerEnv,
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  const keys = await fixtureKeys({
    wallet: made.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  return {
    wallet: made.address,
    window: () => windowOn(join(signerHome, 'wallets', SPEND_FILE)),
    client: socketWalletService({ socketPath, cwd: root }),
    wire: (await proxyEntryFee(keys, keys.escrow)).wire,
    methods,
    close: () => daemon.close(),
  };
}

describe('the signer socket releases only spends of the chain the client named', () => {
  it('a client naming devnet never frees a mainnet spend past its bound', async () => {
    const d = await daemonWith({
      [MAINNET_RPC_URL]: { height: LAST_VALID - 50n, firstAvailableBlock: 0n },
      [DEVNET_RPC_URL]: { height: DEVNET_HEIGHT, firstAvailableBlock: 0n },
    });
    try {
      const spend = selfPaidSpend(d.window(), d.wallet, SOLANA_MAINNET);
      await d.client.signTransaction({ transaction: d.wire, chain: SOLANA_DEVNET });
      // The release read devnet's heights, and asked devnet nothing about the mainnet spend.
      expect(d.methods).toContain(`${new URL(DEVNET_RPC_URL).origin} getBlockHeight`);
      expect(d.methods).not.toContain(`${new URL(DEVNET_RPC_URL).origin} getSignatureStatuses`);
      expect(d.window().has(spend.id)).toBe(true);
      expect(d.window().left()).toBe(70n * USDC);
    } finally {
      await d.close();
    }
  }, 60_000);

  it('a client naming mainnet frees it once the finalized history proves it never landed', async () => {
    const d = await daemonWith({
      [MAINNET_RPC_URL]: { height: LAST_VALID + 1n, firstAvailableBlock: 0n },
    });
    try {
      const spend = selfPaidSpend(d.window(), d.wallet, SOLANA_MAINNET);
      await d.client.signTransaction({ transaction: d.wire, chain: SOLANA_MAINNET });
      expect(d.window().has(spend.id)).toBe(false);
      expect(d.window().left()).toBe(100n * USDC);
    } finally {
      await d.close();
    }
  }, 60_000);

  it("a node whose ledger starts after the spend's slot frees nothing on a missing status", async () => {
    const d = await daemonWith({
      [MAINNET_RPC_URL]: { height: LAST_VALID + 1n, firstAvailableBlock: SIGNED_SLOT + 1n },
    });
    try {
      const spend = selfPaidSpend(d.window(), d.wallet, SOLANA_MAINNET);
      await d.client.signTransaction({ transaction: d.wire, chain: SOLANA_MAINNET });
      const mainnet = new URL(MAINNET_RPC_URL).origin;
      expect(d.methods).toContain(`${mainnet} getSignatureStatuses`);
      expect(d.window().has(spend.id)).toBe(true);
      expect(d.window().left()).toBe(70n * USDC);
    } finally {
      await d.close();
    }
  }, 60_000);
});
