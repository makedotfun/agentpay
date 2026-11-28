import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  verify as nodeVerify,
  randomBytes,
} from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AddressAnswerSchema,
  type FailureAnswer,
  FailureAnswerSchema,
  type SignMessageAnswer,
  SignMessageAnswerSchema,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunTexts,
  makefunKeys,
  makefunTexts,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import { encodingsOf, verify } from '@agentpay/solana/keys';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SignMessageInput } from '../api.ts';
import { formatEnvelope, vaultPath } from '../envelope.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { addressOf, Vault, type VaultUnlock } from '../vault.ts';
import { address, findAddress } from './address.ts';
import { type SignMessageContext, signMessage } from './sign-message.ts';

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);
const WWW_ORIGIN = 'https://www.make.fun';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 to bytes, written here so the test does not trust the code under test. */
function fromBase58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) {
    const digit = ALPHABET.indexOf(c);
    if (digit < 0) throw new Error(`not base58: ${c}`);
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  while (text[zeros] === '1') zeros++;
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...bytes]);
}

/** A fresh Ed25519 seed, its public key object and its ten encodings, through node only. */
function freshSolanaKey(): { seed: Uint8Array; publicKey: KeyObject; secrets: string[] } {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const raw = new Uint8Array(spki.subarray(spki.length - 32));
  return { seed, publicKey, secrets: encodingsOf(seed, raw).map((e) => e.text) };
}

let keys: MakefunKeys;
/** The signed rails file, and one whose origins add `WWW_ORIGIN`. */
let railsFile: string;
let twoOriginRailsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await testRails(keys)).file;
  twoOriginRailsFile = (
    await testRails(keys, (p) => ({ ...p, origins: [MAKEFUN_ORIGIN, WWW_ORIGIN] }))
  ).file;
});

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-sign-message-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  /** How many times an unlock source was asked to open a wallet. */
  opens: { count: number };
  /** Every URL the rails store fetched. */
  fetched: string[];
  ctx: SignMessageContext;
}

let homes = 0;
/**
 * A fresh `AGENTPAY_HOME` on the file tier (never the OS store). With `rails`, a stub site serves
 * them at Make.fun's origin and they are pinned from it, as `agentpay rails add https://make.fun`.
 * The store ships this file's rails signer as Make.fun's key, so the pin holds whatever key
 * agentpay itself ships for Make.fun.
 */
async function freshHome(rails?: string): Promise<Home> {
  const home = join(root, `agentpay-${homes++}`);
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
  const fetched: string[] = [];
  const store = new RailsStore({
    home,
    fetch: async (url) => {
      fetched.push(String(url));
      return rails !== undefined && new URL(String(url)).origin === MAKEFUN_ORIGIN
        ? new Response(rails)
        : new Response('not here', { status: 404 });
    },
    builtins: shippedWith(keys.railsSigner.address),
  });
  if (rails !== undefined) await store.addRails(MAKEFUN_ORIGIN);
  fetched.length = 0;
  return {
    home,
    vault,
    opens,
    fetched,
    ctx: { vault, rails: store, policy: () => loadPolicy(home, {}), now: () => NOW },
  };
}

interface SolanaWallet {
  name: string;
  address: string;
  publicKey: KeyObject;
  secrets: string[];
  texts: MakefunTexts;
}

/** Seals a fresh Solana wallet and, unless `use` is false, puts it in use. */
async function sealSolana(vault: Vault, name = 'solana', use = true): Promise<SolanaWallet> {
  const key = freshSolanaKey();
  const envelope = await vault.seal({ name, family: 'solana', key: key.seed });
  if (use) vault.use(name);
  return {
    name,
    address: envelope.address,
    publicKey: key.publicKey,
    secrets: key.secrets,
    texts: makefunTexts({
      wallet: envelope.address,
      other: keys.other.address,
      payout: keys.payout.address,
      issuedAt: ISSUED,
    }),
  };
}

function sign(
  h: Home,
  text: string | Uint8Array,
  extra: Partial<SignMessageInput> = {},
): ReturnType<typeof signMessage> {
  return signMessage(h.ctx, {
    bytes: typeof text === 'string' ? textBytes(text) : text,
    chain: 'solana',
    ...extra,
  });
}

function signed(answer: SignMessageAnswer | FailureAnswer): SignMessageAnswer {
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return SignMessageAnswerSchema.parse(answer);
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule).toBe(rule);
  return f;
}

/** The signature verifies over `bytes` by kit (through `@agentpay/solana/keys`) and by node. */
async function expectSignatureOver(
  answer: SignMessageAnswer,
  wallet: SolanaWallet,
  bytes: Uint8Array,
): Promise<void> {
  const signature = fromBase58(answer.signature);
  expect(signature).toHaveLength(64);
  expect(answer.signer).toBe(wallet.address);
  expect(await verify(wallet.address, signature, bytes)).toBe(true);
  expect(nodeVerify(null, bytes, wallet.publicKey, signature)).toBe(true);
}

function expectNoKey(value: unknown, wallet: SolanaWallet): void {
  const text = JSON.stringify(value);
  for (const secret of wallet.secrets) expect(text).not.toContain(secret);
}

describe('signMessage', () => {
  it('signs an entry text, and kit verifies the signature over the same bytes', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    const bytes = textBytes(wallet.texts.entryV1);
    const before = Uint8Array.from(bytes);
    const answer = signed(await sign(h, bytes));
    expect(answer.recognised).toEqual({ rail: 'make.fun', text: 'entry-v1', effect: 'entry' });
    expect(answer.tier).toBe('encrypted-file');
    expect(answer.hijack_bound).toBe('balance');
    expect(bytes).toEqual(before);
    await expectSignatureOver(answer, wallet, before);
    expect(h.opens.count).toBe(1);
    expectNoKey(answer, wallet);
  });

  it('signs as a wallet named by name or by address, and on any Solana cluster id', async () => {
    const h = await freshHome(railsFile);
    const inUse = await sealSolana(h.vault);
    const other = await sealSolana(h.vault, 'second', false);
    const byName = signed(await sign(h, other.texts.entryV1, { wallet: 'second' }));
    await expectSignatureOver(byName, other, textBytes(other.texts.entryV1));
    const byAddress = signed(await sign(h, other.texts.entryV1, { wallet: other.address }));
    expect(byAddress.signer).toBe(other.address);
    const caip = signed(await sign(h, inUse.texts.entryV1, { chain: SOLANA_MAINNET }));
    expect(caip.signer).toBe(inUse.address);
  });

  it('holds a merge for the owner with exit 5, naming the policy field, and signs nothing', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    const f = failed(await sign(h, wallet.texts.merge), 5, 'control_text');
    expect(f.code).toBe('held');
    expect(f.why).toContain('texts.allow_effects');
    expect(h.opens.count).toBe(0);
    expectNoKey(f, wallet);
  });

  it('holds an entry paying an unpinned payout until the policy pins it', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    const f = failed(await sign(h, wallet.texts.entryV2), 5, 'control_text');
    expect(f.why).toContain('payout_wallets');
    expect(h.opens.count).toBe(0);
    writeFileSync(
      join(h.home, 'policy.json'),
      JSON.stringify({ v: 1, payout_wallets: [keys.payout.address] }),
      { mode: 0o600 },
    );
    const answer = signed(await sign(h, wallet.texts.entryV2));
    expect(answer.recognised).toEqual({ rail: 'make.fun', text: 'entry-v2', effect: 'entry' });
    await expectSignatureOver(answer, wallet, textBytes(wallet.texts.entryV2));
  });

  it('answers exit 2 for the same text with a newline appended, and signs it only when kept', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    const text = `${wallet.texts.entryV1}\n`;
    const f = failed(await sign(h, text), 2, 'trailing_newline');
    expect(f.why).toContain('--keep-trailing-newline');
    expect(h.opens.count).toBe(0);
    const kept = signed(await sign(h, text, { keepTrailingNewline: true }));
    await expectSignatureOver(kept, wallet, textBytes(text));
    expect(
      await verify(wallet.address, fromBase58(kept.signature), textBytes(wallet.texts.entryV1)),
    ).toBe(false);
  });

  it('answers exit 6 for text no pinned rails names, or with no rails pinned', async () => {
    const h = await freshHome(railsFile);
    await sealSolana(h.vault);
    failed(await sign(h, 'hello'), 6, 'text_unrecognised');
    const bare = await freshHome();
    const other = await sealSolana(bare.vault);
    failed(await sign(bare, other.texts.entryV1), 6, 'text_unrecognised');
    expect(h.opens.count + bare.opens.count).toBe(0);
  });

  it('answers exit 4 for a field out of place, before any unlock', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    failed(await sign(h, wallet.texts.walletOther), 4, 'text_field');
    expect(h.opens.count).toBe(0);
  });

  describe('--origin', () => {
    it("signs when it is the rails' origin the text names", async () => {
      const h = await freshHome(twoOriginRailsFile);
      const wallet = await sealSolana(h.vault);
      signed(await sign(h, wallet.texts.entryV1, { origin: MAKEFUN_ORIGIN }));
      signed(await sign(h, wallet.texts.siwsSignIn, { origin: `${MAKEFUN_ORIGIN}/` }));
      expect(h.opens.count).toBe(2);
    });

    it('is exit 6 no_rails naming the lift for an origin nothing is pinned for, fetching nothing', async () => {
      const h = await freshHome(railsFile);
      const wallet = await sealSolana(h.vault);
      const f = failed(
        await sign(h, wallet.texts.entryV1, { origin: 'https://evil.example' }),
        6,
        'no_rails',
      );
      expect(f.why).toContain(`rails.publishers in ${policyPath(h.home)}`);
      expect(f.why).toContain('by its id evil.example and its origin https://evil.example');
      expect(h.fetched).toEqual([]);
      expect(h.opens.count).toBe(0);
    });

    it('is exit 2 usage for an --origin that is no origin', async () => {
      const h = await freshHome(railsFile);
      const wallet = await sealSolana(h.vault);
      for (const origin of ['make.fun', `${MAKEFUN_ORIGIN}/path`, 'http://make.fun']) {
        const f = failed(await sign(h, wallet.texts.entryV1, { origin }), 2, 'usage');
        // Named by its flag, never repeated (it may be anything).
        expect(f.why).toContain('--origin');
        expect(f.why).not.toContain(origin);
      }
      expect(h.fetched).toEqual([]);
      expect(h.opens.count).toBe(0);
    });

    it('is exit 4 when it is a rails origin but not the one the text names', async () => {
      const h = await freshHome(twoOriginRailsFile);
      const wallet = await sealSolana(h.vault);
      for (const text of [wallet.texts.entryV1, wallet.texts.siwsSignIn, wallet.texts.connect]) {
        const f = failed(await sign(h, text, { origin: WWW_ORIGIN }), 4, 'assertion_mismatch');
        expect(f.why).toContain(`names ${MAKEFUN_ORIGIN}`);
      }
      expect(h.opens.count).toBe(0);
    });

    it('refuses a held text under an origin nothing is pinned for, and grants nothing to one that agrees', async () => {
      const h = await freshHome(railsFile);
      const wallet = await sealSolana(h.vault);
      failed(await sign(h, wallet.texts.merge, { origin: 'https://evil.example' }), 6, 'no_rails');
      failed(await sign(h, wallet.texts.merge, { origin: MAKEFUN_ORIGIN }), 5, 'control_text');
      expect(h.fetched).toEqual([]);
      expect(h.opens.count).toBe(0);
    });
  });

  it('refuses a retired wallet with exit 3 naming when it was retired, before any unlock', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    const retired = '2026-11-20T09:30:00.000Z';
    writeFileSync(
      vaultPath(h.home, wallet.name),
      formatEnvelope({ ...h.vault.get(wallet.name), retired }),
    );
    const f = failed(await sign(h, wallet.texts.entryV1), 3, 'no_wallet');
    expect(f.why).toContain(retired);
    expect(h.opens.count).toBe(0);
    const found = findAddress(h.ctx, {});
    expect(found).toMatchObject({ retired, answer: { address: wallet.address } });
    expect(AddressAnswerSchema.parse(await address(h.ctx, {})).address).toBe(wallet.address);
  });

  it('answers exit 3 with no wallet, an unknown one, or a locked one', async () => {
    const empty = await freshHome(railsFile);
    const f = failed(await sign(empty, 'make.fun entry v1'), 3, 'no_wallet');
    expect(f.why).toContain('agentpay wallet new');
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    failed(await sign(h, wallet.texts.entryV1, { wallet: 'nobody' }), 3, 'no_wallet');
    rmSync(join(h.home, 'unlock'));
    const locked = failed(await sign(h, wallet.texts.entryV1), 3, 'locked');
    expect(locked.why).toContain(join(h.home, 'unlock'));
    expect(h.opens.count).toBe(1);
  });

  it('answers exit 2 for a chain that is not Solana, or not one this build serves', async () => {
    const h = await freshHome(railsFile);
    const wallet = await sealSolana(h.vault);
    failed(await sign(h, wallet.texts.entryV1, { chain: 'eip155:8453' }), 2, 'chain_unsupported');
    failed(await sign(h, wallet.texts.entryV1, { chain: 'bitcoin' }), 2, 'chain_unsupported');
    expect(h.opens.count).toBe(0);
  });
});

describe('address', () => {
  it('answers for a name, an address and the wallet in use, without unlocking', async () => {
    const h = await freshHome();
    const inUse = await sealSolana(h.vault);
    const other = await sealSolana(h.vault, 'second', false);
    const line = (input: Parameters<typeof address>[1]) =>
      address(h.ctx, input).then((a) => AddressAnswerSchema.parse(a));

    expect(await line({})).toEqual({
      ok: true,
      address: inUse.address,
      wallet: 'solana',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
    });
    expect(await line({ chain: SOLANA_DEVNET })).toMatchObject({
      address: inUse.address,
      chain: SOLANA_DEVNET,
    });
    expect(await line({ wallet: 'second' })).toMatchObject({
      address: other.address,
      wallet: 'second',
    });
    expect(await line({ wallet: other.address, chain: 'solana' })).toMatchObject({
      address: other.address,
      wallet: 'second',
    });
    expect(findAddress(h.ctx, {})).toMatchObject({ retired: null });
    expect(h.opens.count).toBe(0);
    expectNoKey(await line({}), inUse);
  });

  it('answers the EVM wallet in use for eip155:8453', async () => {
    const h = await freshHome();
    await sealSolana(h.vault);
    const key = new Uint8Array(randomBytes(32));
    await h.vault.seal({ name: 'base', family: 'evm', key });
    h.vault.use('base');
    const answer = AddressAnswerSchema.parse(await address(h.ctx, { chain: 'eip155:8453' }));
    expect(answer).toEqual({
      ok: true,
      address: addressOf('evm', key),
      wallet: 'base',
      chain: 'eip155:8453',
      tier: 'encrypted-file',
    });
    expect(h.opens.count).toBe(0);
  });

  it('answers exit 3 with no wallet, and exit 2 for a chain or family that does not fit', async () => {
    const h = await freshHome();
    const f = failed(await address(h.ctx, {}), 3, 'no_wallet');
    expect(f.why).toContain(`agentpay wallet new --chain ${SOLANA_MAINNET}`);
    failed(await address(h.ctx, { wallet: 'nobody' }), 3, 'no_wallet');
    await sealSolana(h.vault);
    failed(await address(h.ctx, { chain: 'eip155:8453' }), 3, 'no_wallet');
    failed(
      await address(h.ctx, { chain: 'eip155:8453', wallet: 'solana' }),
      2,
      'chain_unsupported',
    );
    failed(await address(h.ctx, { chain: 'bitcoin' }), 2, 'chain_unsupported');
  });
});
