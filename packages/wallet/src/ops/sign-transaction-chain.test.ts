import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  SignTransactionAnswerSchema,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  type FakeChainState,
  type FakeReader,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeLapseReader,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  freshAddress,
  proxyEntryFee,
  proxyRails,
} from '@agentpay/solana/fixtures';
import type { PinnedRails } from '@agentpay/solana/gate';
import { encodeRailsPayload, sealRails, serializeRailsEnvelope } from '@agentpay/solana/rails';
import { DEVNET_RPC_URL, MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSignerd } from '../daemon.ts';
import type { LapseSweep } from '../lapse.ts';
import { loadPolicy } from '../policy.ts';
import { openLocalWalletService, SPEND_FILE } from '../service.ts';
import { socketWalletService } from '../socket.ts';
import { unlockSources } from '../unlock.ts';
import { Vault, type VaultUnlock } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { type SignTransactionContext, signTransaction } from './sign-transaction.ts';

/**
 * A transaction is signed for the chain named only when that chain's node knows its blockhash.
 * Bytes that judge the same on two clusters (a mint the policy caps on both, rails pinned on both)
 * and carry one cluster's blockhash are refused under the other with the expired answer (exit 8),
 * nothing signed, nothing unlocked, nothing counted; under their own cluster they sign as before.
 * The check is the gate's last step, on the named chain's reader (the one read `isBlockhashValid`,
 * which costs no further round trip). Nothing reaches a network.
 */

/** A mint the policy caps on both clusters, so the bytes judge the same on each. */
const MINT = freshAddress();

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-sign-chain-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  opens: { count: number };
  keys: FixtureKeys;
  spendFile: string;
}

/** The spends the window's file holds; none when there is no file. */
function spendsIn(file: string): unknown[] {
  if (!existsSync(file)) return [];
  return (JSON.parse(readFileSync(file, 'utf8')) as { spends: unknown[] }).spends;
}

/** The policy that caps `MINT` on both clusters. */
function writeMintCaps(home: string): void {
  const cap = { [MINT]: { per_tx: '100000000', per_day: '1000000000' } };
  writeFileSync(
    join(home, 'policy.json'),
    JSON.stringify({
      v: 1,
      solana: { mint_caps: { [SOLANA_MAINNET]: cap, [SOLANA_DEVNET]: cap } },
    }),
    { mode: 0o600 },
  );
}

/** A fresh `AGENTPAY_HOME` on the file tier with a Solana wallet, and a policy capping `MINT`. */
async function freshHome(): Promise<Home> {
  const home = join(root, 'home');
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
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  writeMintCaps(home);
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
    mint: MINT,
  });
  return { home, vault, opens, keys, spendFile: join(home, 'wallets', 'mcp-spend.json') };
}

/** The fixture's rails, pinned for `chain`. */
function railsOn(keys: FixtureKeys, chain: string): PinnedRails {
  const rails = proxyRails(keys);
  return { ...rails, payload: { ...rails.payload, cluster: chain } };
}

/**
 * The context with one reader per chain: `chains[chain]` is what that chain's node holds. Each call
 * of a chain's gate reader is kept in `readers`.
 */
function contextOf(
  h: Home,
  chains: Record<string, FakeChainState>,
  readers: Map<string, FakeReader>,
): SignTransactionContext {
  const readerOf = (chain: string): FakeReader => {
    const state = chains[chain];
    if (state === undefined) throw new Error(`no ${chain} in this case`);
    let reader = readers.get(chain);
    if (reader === undefined) {
      reader = fakeReader(state);
      readers.set(chain, reader);
    }
    return reader;
  };
  const lapse = (): LapseSweep => ({
    window: new SpendWindow({ perCall: 0n, perDay: 0n, file: h.spendFile }),
    reader: () => fakeLapseReader(),
  });
  return {
    vault: h.vault,
    rails: {
      pinnedRails: (chain) => [railsOn(h.keys, chain)],
      ensureRails: async (origin) => {
        throw new Error(`no first use in these cases: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(h.home, {}),
    reader: (chain) => readerOf(chain),
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
    lapse,
  };
}

describe('sign-transaction signs for the chain named only when its node knows the blockhash', () => {
  it("refuses bytes carrying mainnet's blockhash under devnet: exit 8, nothing signed or counted", async () => {
    const h = await freshHome();
    const fee = await proxyEntryFee(h.keys, h.keys.escrow);
    const mainnet = await fixtureChain(h.keys, [fee]);
    // Devnet's node holds the same accounts but never saw mainnet's blockhash.
    const chains = { [SOLANA_MAINNET]: mainnet, [SOLANA_DEVNET]: { ...mainnet, blockhashes: [] } };
    const readers = new Map<string, FakeReader>();

    const answer = FailureAnswerSchema.parse(
      await signTransaction(contextOf(h, chains, readers), {
        transaction: fee.wire,
        chain: SOLANA_DEVNET,
      }),
    );
    expect(answer).toMatchObject({ ok: false, exit: 8, code: 'expired', rule: 'expired' });
    expect(answer.why).toBe(
      `${SOLANA_DEVNET} does not know this transaction's blockhash: it expired, or the ` +
        'transaction was made for another chain. Nothing was signed or counted; ask for a ' +
        `fresh transaction made for ${SOLANA_DEVNET}`,
    );
    expect(answer.why).not.toContain(fee.lifetime);
    expect(readers.get(SOLANA_DEVNET)?.calls.map((c) => c.method)).toContain('isBlockhashValid');
    expect(readers.has(SOLANA_MAINNET)).toBe(false);
    expect(h.opens.count).toBe(0);
    expect(spendsIn(h.spendFile)).toEqual([]);
  });

  it('signs the same bytes under mainnet, whose node knows the blockhash, and counts them there', async () => {
    const h = await freshHome();
    const fee = await proxyEntryFee(h.keys, h.keys.escrow);
    const mainnet = await fixtureChain(h.keys, [fee]);
    const chains = { [SOLANA_MAINNET]: mainnet, [SOLANA_DEVNET]: { ...mainnet, blockhashes: [] } };
    const readers = new Map<string, FakeReader>();

    const answer = SignTransactionAnswerSchema.parse(
      await signTransaction(contextOf(h, chains, readers), {
        transaction: fee.wire,
        chain: SOLANA_MAINNET,
      }),
    );
    expect(answer.ok).toBe(true);
    expect(h.opens.count).toBe(1);
    expect(readers.has(SOLANA_DEVNET)).toBe(false);
    const ledger = JSON.parse(readFileSync(h.spendFile, 'utf8')) as {
      spends: { paymentId: string; lapse?: { chain: string } }[];
    };
    expect(ledger.spends).toEqual([
      expect.objectContaining({
        paymentId: `sol_${answer.message_sha256}`,
        lapse: expect.objectContaining({ chain: SOLANA_MAINNET }),
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Through the signer daemon's socket: the daemon's own reader for each cluster, over a fake RPC at
// each cluster's public endpoint (the URL a chain with no RPC listed reads)

/**
 * A fetch answering each cluster's endpoint: `isBlockhashValid` true only for the blockhashes that
 * cluster's node knows, and the heights, slot and statuses the release and the signing point read.
 */
function rpcStub(known: Record<string, readonly string[]>, methods: string[]): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const origin = new URL(url).origin;
    const { id, method, params } = JSON.parse(String(init?.body ?? '{}')) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    methods.push(`${origin} ${method}`);
    const json = (payload: object) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id, ...payload }), {
        headers: { 'content-type': 'application/json' },
      });
    const cluster = Object.entries(known).find(([at]) => new URL(at).origin === origin)?.[1];
    if (cluster !== undefined) {
      switch (method) {
        case 'isBlockhashValid':
          return json({
            result: { context: { slot: 1 }, value: cluster.includes(String(params?.[0])) },
          });
        case 'getBlockHeight':
          return json({ result: 1_000 });
        case 'getSlot':
          return json({ result: 1_400 });
        case 'getSignatureStatuses':
          return json({
            result: {
              context: { slot: 1 },
              value: ((params?.[0] ?? []) as unknown[]).map(() => null),
            },
          });
      }
    }
    return json({ error: { code: -32601, message: `${method} is not in this test` } });
  }) as typeof fetch;
}

/**
 * A signer daemon whose wallet the fixture's entry fee pays from, with `MINT` capped and the
 * fixture's rails pinned on both clusters (signed envelopes, as the store keeps them), and a
 * client on its socket. The fee carries mainnet's blockhash: only mainnet's node knows it.
 */
async function daemonCase() {
  const signerHome = join(root, 'signer');
  const methods: string[] = [];
  let fetchFn: typeof fetch = async () => new Response('', { status: 404 });
  const fetch = ((input: Request | string | URL, init?: RequestInit) =>
    fetchFn(input, init)) as typeof globalThis.fetch;
  const signerEnv = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
  const noStore = async (): Promise<never> => {
    throw new Error('the OS store is never asked in these tests');
  };
  const owner = openLocalWalletService({
    env: { ...signerEnv, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    cwd: root,
    fetch,
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  const made = await owner.walletNew({ chain: 'solana' });
  if (!made.ok) throw new Error(made.why);
  writeMintCaps(signerHome);
  const keys = await fixtureKeys({
    wallet: made.address as NonNullable<FixtureKeyOptions['wallet']>,
    mint: MINT,
  });
  const railsSigner = keys.signers.get(keys.sponsor);
  if (railsSigner === undefined) throw new Error('the fixture made no sponsor signer');
  const railsDir = join(signerHome, 'rails');
  mkdirSync(railsDir, { recursive: true, mode: 0o700 });
  for (const chain of [SOLANA_MAINNET, SOLANA_DEVNET]) {
    const { payload } = railsOn(keys, chain);
    const envelope = await sealRails(encodeRailsPayload(payload), [railsSigner]);
    writeFileSync(join(railsDir, `${payload.id}.${chain}.json`), serializeRailsEnvelope(envelope), {
      mode: 0o600,
    });
  }
  const fee = await proxyEntryFee(keys, keys.escrow);
  fetchFn = rpcStub({ [MAINNET_RPC_URL]: [fee.lifetime], [DEVNET_RPC_URL]: [] }, methods);
  const socketPath = join(root, 's.sock');
  const daemon = await runSignerd({
    home: signerHome,
    socketPath,
    env: signerEnv,
    fetch,
    userHome,
    keyring: noStore,
    stderr: () => {},
  });
  return {
    fee,
    methods,
    spendFile: join(signerHome, 'wallets', SPEND_FILE),
    client: socketWalletService({ socketPath, cwd: root }),
    close: () => daemon.close(),
  };
}

describe('the signer socket signs for the chain the client named only when its node knows the blockhash', () => {
  it("refuses bytes carrying mainnet's blockhash under devnet: exit 8, nothing signed or counted", async () => {
    const d = await daemonCase();
    try {
      const answer = FailureAnswerSchema.parse(
        await d.client.signTransaction({ transaction: d.fee.wire, chain: SOLANA_DEVNET }),
      );
      expect(answer).toMatchObject({ ok: false, exit: 8, code: 'expired', rule: 'expired' });
      expect(answer.why).toContain(`${SOLANA_DEVNET} does not know this transaction's blockhash`);
      expect(answer.why).not.toContain(d.fee.lifetime);
      expect(answer.why).not.toContain('https://');
      // Devnet's own node was asked; mainnet's never was.
      expect(d.methods).toContain(`${new URL(DEVNET_RPC_URL).origin} isBlockhashValid`);
      expect(d.methods.some((m) => m.startsWith(new URL(MAINNET_RPC_URL).origin))).toBe(false);
      // A release may record the finalized height it read; no spend is recorded.
      expect(spendsIn(d.spendFile)).toEqual([]);
    } finally {
      await d.close();
    }
  }, 60_000);

  it('signs the same bytes under mainnet and counts them there', async () => {
    const d = await daemonCase();
    try {
      const answer = SignTransactionAnswerSchema.parse(
        await d.client.signTransaction({ transaction: d.fee.wire, chain: SOLANA_MAINNET }),
      );
      expect(answer.ok).toBe(true);
      const ledger = JSON.parse(readFileSync(d.spendFile, 'utf8')) as {
        spends: { paymentId: string; lapse?: { chain: string } }[];
      };
      expect(ledger.spends).toEqual([
        expect.objectContaining({
          paymentId: `sol_${answer.message_sha256}`,
          lapse: expect.objectContaining({ chain: SOLANA_MAINNET }),
        }),
      ]);
    } finally {
      await d.close();
    }
  }, 60_000);
});
