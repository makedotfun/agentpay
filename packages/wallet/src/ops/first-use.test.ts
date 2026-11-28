import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  SignMessageAnswerSchema,
  SignTransactionAnswerSchema,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
} from '@agentpay/solana/contract';
import {
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  makefunKeys,
  makefunReader,
  makefunTexts,
  makefunWorld,
  submitProposal,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import { base58Encode } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH, type RailsPayload } from '@agentpay/solana/rails';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome, WalletService } from '../api.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { openWalletService } from '../service.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { type SignMessageContext, signMessage } from './sign-message.ts';
import { type SignTransactionContext, signTransaction } from './sign-transaction.ts';

/**
 * Rails trust bound to an origin, never to a file's own word, through the wallet operations: a
 * first use pins a known publisher's rails by itself, an unknown origin is refused naming the lift
 * with nothing fetched, and an injected pin never speaks for Make.fun. Every home is a temp `AGENTPAY_HOME` and `HOME` on the
 * file unlock tier; the only network is a stub site.
 *
 * Make.fun's own sites are publishers agentpay ships, whose first pin takes only a file signed by a
 * key agentpay ships for them. Whatever the shipped list carries, a test that pins from
 * https://make.fun or https://dev.make.fun does it through a rails store handed that list with this
 * file's rails signer as the shipped key ({@link shippingStore}); the service then reads the pin.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);
const EVIL = 'evil.example';
const EVIL_ORIGIN = `https://${EVIL}`;
const LOOPBACK = '127.0.0.1';
const LOOPBACK_ORIGIN = 'http://127.0.0.1:43603';

let keys: MakefunKeys;
/** Make.fun's signed rails file, as its site serves it. */
let makefunFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  makefunFile = (await testRails(keys)).file;
});

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-first-use-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh address no key of which is kept. */
function freshAddress(): string {
  const spki = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  return base58Encode(new Uint8Array(spki.subarray(spki.length - 32)));
}

/**
 * Make.fun's payload as another site's: every `make.fun` spelled `id`, served from `origin`, and
 * unless `share` says otherwise, its own keys and programs.
 */
function otherSite(id: string, origin: string, share: 'nothing' | 'keys' = 'nothing') {
  return (p: RailsPayload): RailsPayload => {
    const payload = JSON.parse(JSON.stringify(p).replaceAll('make.fun', id)) as RailsPayload;
    payload.origins = [origin];
    if (share === 'keys') return payload;
    payload.fee_payers = payload.fee_payers.map(() => freshAddress()) as RailsPayload['fee_payers'];
    payload.cosigners = payload.cosigners.map(() => freshAddress()) as RailsPayload['cosigners'];
    payload.accounts = Object.fromEntries(
      Object.keys(payload.accounts).map((name) => [name, freshAddress()]),
    ) as RailsPayload['accounts'];
    for (const program of Object.values(payload.programs)) {
      program.id = freshAddress() as typeof program.id;
    }
    return payload;
  };
}

interface Site {
  fetch: typeof fetch;
  /** Every URL fetched, in order. */
  asked: string[];
}

/** A stub web: each origin in `files` serves its rails file; anything else answers 404. */
function site(files: Record<string, string>): Site {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(String(url));
      const text = files[new URL(String(url)).origin];
      return text === undefined ? new Response('', { status: 404 }) : new Response(text);
    },
  };
}

let homes = 0;
interface Opened {
  service: WalletService;
  home: string;
  /** The wallet `wallet new` made. */
  address: string;
}

/** `wallet new` on a fresh home, then the service over it: no OS store, no TTY, the stub web. */
async function freshWallet(web: Site): Promise<Opened> {
  const home = join(root, `agentpay-${homes++}`);
  const service = openWalletService({
    env: { AGENTPAY_HOME: home, HOME: userHome, AGENTPAY_UNLOCK: 'file' },
    envOwner: 'caller',
    userHome,
    keyring: async () => {
      throw new Error('no OS store in these tests');
    },
    fetch: web.fetch,
    now: () => NOW,
    cwd: root,
    stderr: () => {},
  });
  const made = ok(await service.walletNew({ chain: 'solana' }));
  return { service, home, address: made.address };
}

/** The file-tier vault over `w`'s home, as the service opens it. */
function vaultOf(w: Opened): Promise<Vault> {
  return Vault.load({
    home: w.home,
    unlock: unlockSources({
      home: w.home,
      env: { AGENTPAY_UNLOCK: 'file' },
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
    }),
    userHome,
  });
}

/**
 * A rails store over `w`'s home on the stub web, with Make.fun's sites shipping this file's rails
 * signer as their key: a file from either pins only when that key signed it.
 */
function shippingStore(w: Opened, web: Site): RailsStore {
  return new RailsStore({
    home: w.home,
    fetch: web.fetch,
    builtins: shippedWith(keys.railsSigner.address),
  });
}

/** Make.fun's rails pinned from its site into `w`'s home, by the key shipped for it. */
async function pinMakefun(w: Opened, web: Site): Promise<void> {
  await shippingStore(w, web).addRails(MAKEFUN_ORIGIN);
}

/** sign-message as the service runs it over `w`'s home, its rails store the shipping one. */
async function messageOps(w: Opened, web: Site): Promise<SignMessageContext> {
  return {
    vault: await vaultOf(w),
    rails: shippingStore(w, web),
    policy: () => loadPolicy(w.home, {}),
    now: () => NOW,
  };
}

function ok<T>(outcome: Outcome<T>): T {
  if ((outcome as { ok: boolean }).ok !== true) {
    throw new Error(`expected an ok answer, got ${JSON.stringify(outcome)}`);
  }
  return outcome as T;
}

function failed(answer: unknown, exit: number, rule: string): FailureAnswer {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule, f.why).toBe(rule);
  return f;
}

function textsOf(address: string, domain?: string) {
  return makefunTexts({
    wallet: address,
    other: keys.other.address,
    payout: keys.payout.address,
    issuedAt: ISSUED,
    ...(domain === undefined ? {} : { domain }),
  });
}

function writePolicy(home: string, policy: unknown): void {
  writeFileSync(policyPath(home), JSON.stringify(policy), { mode: 0o600 });
}

const WELL_KNOWN = (origin: string) => `${origin}${RAILS_WELL_KNOWN_PATH}`;

describe('sign-message: nothing pinned, a known publisher', () => {
  it("pins Make.fun's file from its site by the key shipped for it and signs, with no human step and one fetch", async () => {
    const web = site({ [MAKEFUN_ORIGIN]: makefunFile });
    const w = await freshWallet(web);
    const ops = await messageOps(w, web);
    const texts = textsOf(w.address);
    expect(ok(await w.service.railsList()).rails).toEqual([]);

    const answer = SignMessageAnswerSchema.parse(
      ok(
        await signMessage(ops, {
          bytes: textBytes(texts.entryV1),
          chain: 'solana',
          origin: MAKEFUN_ORIGIN,
        }),
      ),
    );
    expect(answer.recognised).toEqual({ rail: 'make.fun', text: 'entry-v1', effect: 'entry' });
    expect(web.asked).toEqual([WELL_KNOWN(MAKEFUN_ORIGIN)]);
    expect(ok(await w.service.railsList()).rails).toEqual([
      expect.objectContaining({
        id: 'make.fun',
        cluster: SOLANA_MAINNET,
        signers: [keys.railsSigner.address],
      }),
    ]);

    // Pinned now: the next text fetches nothing.
    ok(
      await signMessage(ops, {
        bytes: textBytes(texts.siwsSignIn),
        chain: 'solana',
        origin: MAKEFUN_ORIGIN,
      }),
    );
    expect(web.asked).toHaveLength(1);
  }, 60_000);

  it("pins Make.fun's dev site on devnet, whose texts carry Make.fun's own headers, and signs", async () => {
    const dev = 'https://dev.make.fun';
    const devRails = await testRails(keys, (p) => ({
      ...p,
      id: 'dev.make.fun',
      cluster: SOLANA_DEVNET,
      origins: [dev],
    }));
    const web = site({ [dev]: devRails.file });
    const w = await freshWallet(web);
    const ops = await messageOps(w, web);
    const text = textsOf(w.address, 'dev.make.fun').entryV1;
    expect(text.startsWith('make.fun entry v1')).toBe(true);
    const answer = ok(
      await signMessage(ops, { bytes: textBytes(text), chain: SOLANA_DEVNET, origin: dev }),
    );
    expect(answer.recognised).toEqual({ rail: 'dev.make.fun', text: 'entry-v1', effect: 'entry' });
    expect(web.asked).toEqual([WELL_KNOWN(dev)]);
    // On mainnet the dev site's devnet file pins nothing: exit 6, and nothing was signed there.
    failed(
      await signMessage(ops, { bytes: textBytes(text), chain: 'solana', origin: dev }),
      6,
      'no_rails',
    );
  }, 60_000);

  it('pins a publisher the owner lists, on loopback, and signs its text', async () => {
    const listed = await testRails(keys, otherSite(LOOPBACK, LOOPBACK_ORIGIN, 'keys'));
    const web = site({ [LOOPBACK_ORIGIN]: listed.file });
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      rails: { publishers: [{ id: LOOPBACK, origin: LOOPBACK_ORIGIN }] },
    });
    const text = textsOf(w.address, new URL(LOOPBACK_ORIGIN).host).entryV1.replace(
      'make.fun entry v1',
      `${LOOPBACK} entry v1`,
    );
    const answer = ok(
      await w.service.signMessage({
        bytes: textBytes(text),
        chain: 'solana',
        origin: LOOPBACK_ORIGIN,
      }),
    );
    expect(answer.recognised).toEqual({ rail: LOOPBACK, text: 'entry-v1', effect: 'entry' });
    expect(web.asked).toEqual([WELL_KNOWN(LOOPBACK_ORIGIN)]);
  }, 60_000);
});

describe('sign-message: a local Make.fun server the owner lists as standing in for make.fun', () => {
  /** Make.fun's rails as a local Make.fun server serves them: its own id and origin, Make.fun's texts. */
  async function localMakefun(): Promise<string> {
    return (await testRails(keys, (p) => ({ ...p, id: LOOPBACK, origins: [LOOPBACK_ORIGIN] })))
      .file;
  }

  it('pins its file, whose texts spell make.fun, on first use and signs', async () => {
    const web = site({ [LOOPBACK_ORIGIN]: await localMakefun() });
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      rails: {
        publishers: [{ id: LOOPBACK, origin: LOOPBACK_ORIGIN, stands_in_for: 'make.fun' }],
      },
    });
    const texts = textsOf(w.address, new URL(LOOPBACK_ORIGIN).host);
    expect(texts.entryV1.startsWith('make.fun entry v1')).toBe(true);
    const answer = SignMessageAnswerSchema.parse(
      ok(
        await w.service.signMessage({
          bytes: textBytes(texts.entryV1),
          chain: 'solana',
          origin: LOOPBACK_ORIGIN,
        }),
      ),
    );
    expect(answer.recognised).toEqual({ rail: LOOPBACK, text: 'entry-v1', effect: 'entry' });
    expect(web.asked).toEqual([WELL_KNOWN(LOOPBACK_ORIGIN)]);
    expect(ok(await w.service.railsList()).rails).toEqual([
      expect.objectContaining({ id: LOOPBACK, stands_in_for: 'make.fun', cluster: SOLANA_MAINNET }),
    ]);
    expect(ok(await w.service.status()).rails).toEqual(ok(await w.service.railsList()).rails);
    expect(ok(await w.service.policyShow()).policy.rails.publishers).toEqual([
      { id: LOOPBACK, origin: LOOPBACK_ORIGIN, stands_in_for: 'make.fun' },
    ]);
  }, 60_000);

  it('refuses the same file from the same origin without stands_in_for, as before: nothing signed', async () => {
    const web = site({ [LOOPBACK_ORIGIN]: await localMakefun() });
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      rails: { publishers: [{ id: LOOPBACK, origin: LOOPBACK_ORIGIN }] },
    });
    const f = failed(
      await w.service.signMessage({
        bytes: textBytes(textsOf(w.address, new URL(LOOPBACK_ORIGIN).host).entryV1),
        chain: 'solana',
        origin: LOOPBACK_ORIGIN,
      }),
      6,
      'no_rails',
    );
    expect(f.why).toContain('spells the publisher make.fun');
    expect(f.why).toContain(`${LOOPBACK} speaks only for itself`);
    expect(ok(await w.service.railsList()).rails).toEqual([]);
  }, 60_000);

  it('lends nothing to a listed remote site: a listed evil still cannot relabel a make.fun merge', async () => {
    const evilFile = (await testRails(keys, otherSite(EVIL, EVIL_ORIGIN))).file;
    const web = site({
      [MAKEFUN_ORIGIN]: makefunFile,
      [EVIL_ORIGIN]: evilFile,
      [LOOPBACK_ORIGIN]: await localMakefun(),
    });
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      rails: {
        publishers: [
          { id: EVIL, origin: EVIL_ORIGIN },
          { id: LOOPBACK, origin: LOOPBACK_ORIGIN, stands_in_for: 'make.fun' },
        ],
      },
    });
    await pinMakefun(w, web);
    ok(await w.service.railsAdd({ source: EVIL_ORIGIN }));
    const relabel = join(root, 'relabel.json');
    writeFileSync(
      relabel,
      (
        await testRails(keys, (p) => {
          const payload = otherSite(EVIL, EVIL_ORIGIN)(p);
          payload.version = 2;
          payload.texts.push({
            id: 'relabel',
            first_line: "{host} wants you to merge your Solana account's make.fun account:",
            shape: 'lines',
            effect: 'sign_in',
            max_bytes: 2048,
            fields: { '(address)': 'self' },
          });
          return payload;
        })
      ).file,
    );
    const refused = failed(await w.service.railsAdd({ source: relabel }), 2, 'usage');
    expect(refused.why).toContain('spells the publisher make.fun');
    // The stand-in shares make.fun's keys and programs on mainnet, so it cannot pin there at all.
    const shared = failed(await w.service.railsAdd({ source: LOOPBACK_ORIGIN }), 2, 'usage');
    expect(shared.why).toContain('is pinned for make.fun');
    // A policy naming a remote site as a stand-in is refused when it is read.
    writePolicy(w.home, {
      v: 1,
      rails: { publishers: [{ id: EVIL, origin: EVIL_ORIGIN, stands_in_for: 'make.fun' }] },
    });
    const invalid = FailureAnswerSchema.parse(await w.service.railsList());
    expect(invalid.why).toContain('stands_in_for');
    expect(invalid.why).toContain(`the entry ${EVIL} is not on a loopback origin`);
  }, 60_000);
});

describe('sign-message: nothing pinned, an unknown origin', () => {
  it('is exit 6 no_rails naming the lift, and fetches nothing, however often it is asked', async () => {
    const web = site({ [EVIL_ORIGIN]: makefunFile });
    const w = await freshWallet(web);
    const bytes = textBytes(textsOf(w.address).entryV1);
    for (let i = 0; i < 2; i++) {
      const f = failed(
        await w.service.signMessage({ bytes, chain: 'solana', origin: EVIL_ORIGIN }),
        6,
        'no_rails',
      );
      expect(f.why).toContain(`no rails are pinned for ${EVIL_ORIGIN}`);
      expect(f.why).toContain(`rails.publishers in ${policyPath(w.home)}`);
      expect(f.why).toContain(`by its id ${EVIL} and its origin ${EVIL_ORIGIN}`);
      expect(f.why).not.toContain('`');
    }
    expect(web.asked).toEqual([]);
    expect(ok(await w.service.railsList()).rails).toEqual([]);
  }, 60_000);

  it("is exit 6 saying so when a known publisher's site serves no file, fetched once a call", async () => {
    const web = site({});
    const w = await freshWallet(web);
    const f = failed(
      await w.service.signMessage({
        bytes: textBytes(textsOf(w.address).entryV1),
        chain: 'solana',
        origin: MAKEFUN_ORIGIN,
      }),
      6,
      'no_rails',
    );
    expect(f.why).toContain('serves no rails file');
    expect(f.why).toContain('404');
    expect(web.asked).toEqual([WELL_KNOWN(MAKEFUN_ORIGIN)]);
  }, 60_000);
});

describe('the injected pin', () => {
  it('rails add ./evil.json for a publisher nobody listed is held for the owner, naming the policy field', async () => {
    const w = await freshWallet(site({}));
    const evil = join(root, 'evil.json');
    writeFileSync(evil, (await testRails(keys, otherSite(EVIL, EVIL_ORIGIN))).file);
    const f = failed(await w.service.railsAdd({ source: evil }), 5, 'rails_needs_owner');
    expect(f.code).toBe('held');
    expect(f.why).toContain(`rails.publishers in ${policyPath(w.home)}`);
    expect(ok(await w.service.railsList()).rails).toEqual([]);
  }, 60_000);

  it("refuses an evil file claiming Make.fun's origin, fee payer or program", async () => {
    const web = site({ [MAKEFUN_ORIGIN]: makefunFile });
    const w = await freshWallet(web);
    await pinMakefun(w, web);
    const ours = (await testRails(keys)).payload;
    const claims: [string, (p: RailsPayload) => void, string][] = [
      ['origin', (p) => p.origins.push(MAKEFUN_ORIGIN), MAKEFUN_ORIGIN],
      [
        'fee payer',
        (p) => p.fee_payers.push(ours.fee_payers[0] as never),
        ours.fee_payers[0] ?? '',
      ],
      [
        'program',
        (p) => {
          const escrow = p.programs.prize_escrow;
          const theirs = ours.programs.prize_escrow?.id;
          if (escrow !== undefined && theirs !== undefined) escrow.id = theirs;
        },
        ours.programs.prize_escrow?.id ?? '',
      ],
    ];
    for (const [what, claim, named] of claims) {
      const file = join(root, `evil-${what}.json`);
      const make = otherSite(EVIL, EVIL_ORIGIN);
      writeFileSync(
        file,
        (
          await testRails(keys, (p) => {
            const payload = make(p);
            claim(payload);
            return payload;
          })
        ).file,
      );
      const f = failed(await w.service.railsAdd({ source: file }), 2, 'usage');
      expect(f.why, what).toContain(named);
    }
    expect(ok(await w.service.railsList()).rails.map((r) => r.id)).toEqual(['make.fun']);
  }, 60_000);

  it('a listed evil cannot relabel a make.fun merge text, with or without --origin', async () => {
    const evilFile = (await testRails(keys, otherSite(EVIL, EVIL_ORIGIN))).file;
    const web = site({ [MAKEFUN_ORIGIN]: makefunFile, [EVIL_ORIGIN]: evilFile });
    const w = await freshWallet(web);
    writePolicy(w.home, { v: 1, rails: { publishers: [{ id: EVIL, origin: EVIL_ORIGIN }] } });
    await pinMakefun(w, web);
    ok(await w.service.railsAdd({ source: EVIL_ORIGIN }));

    // Its own file cannot spell make.fun's merge as a sign-in.
    const relabel = join(root, 'relabel.json');
    writeFileSync(
      relabel,
      (
        await testRails(keys, (p) => {
          const payload = otherSite(EVIL, EVIL_ORIGIN)(p);
          payload.version = 2;
          payload.texts.push({
            id: 'relabel',
            first_line: "{host} wants you to merge your Solana account's make.fun account:",
            shape: 'lines',
            effect: 'sign_in',
            max_bytes: 2048,
            fields: { '(address)': 'self' },
          });
          return payload;
        })
      ).file,
    );
    const refused = failed(await w.service.railsAdd({ source: relabel }), 2, 'usage');
    expect(refused.why).toContain('spells the publisher make.fun');

    const merge = textBytes(textsOf(w.address).merge);
    const asEvil = failed(
      await w.service.signMessage({ bytes: merge, chain: 'solana', origin: EVIL_ORIGIN }),
      4,
      'assertion_mismatch',
    );
    expect(asEvil.why).toContain('make.fun');
    // Without an origin, Make.fun's own rails judge it: a merge is held for the owner.
    failed(await w.service.signMessage({ bytes: merge, chain: 'solana' }), 5, 'control_text');
  }, 60_000);
});

describe('sign-transaction: first use', () => {
  /** The ops' context over the service's home: its vault, the rails store and the fixture chain. */
  async function opsOver(w: Opened, web: Site) {
    const vault = await vaultOf(w);
    const world = await makefunWorld({
      ...keys,
      // The fixtures only read the wallet's address: the vault holds its key.
      wallet: { address: w.address } as MakefunKeys['wallet'],
    });
    const deposit = submitProposal(world, { total: 10_000_000n });
    const ctx: SignTransactionContext = {
      vault,
      rails: shippingStore(w, web),
      policy: () => loadPolicy(w.home, {}),
      reader: () => makefunReader(deposit),
      window: (caps) =>
        new SpendWindow({ ...caps, file: join(w.home, 'wallets', 'mcp-spend.json') }),
    };
    return { ctx, deposit };
  }

  it("pins Make.fun's rails for --origin by the key shipped for it and signs a deposit inside the caps", async () => {
    const web = site({ [MAKEFUN_ORIGIN]: makefunFile });
    const w = await freshWallet(web);
    const { ctx, deposit } = await opsOver(w, web);
    const answer = SignTransactionAnswerSchema.parse(
      ok(
        await signTransaction(ctx, {
          transaction: deposit.wire,
          chain: 'solana',
          origin: MAKEFUN_ORIGIN,
        }),
      ),
    );
    expect(answer.rail).toBe('make.fun');
    expect(web.asked).toEqual([WELL_KNOWN(MAKEFUN_ORIGIN)]);
  }, 60_000);

  it('is exit 6 no_rails naming the lift for an unknown origin, fetching nothing', async () => {
    const web = site({ [EVIL_ORIGIN]: makefunFile });
    const w = await freshWallet(web);
    const { ctx, deposit } = await opsOver(w, web);
    const f = failed(
      await signTransaction(ctx, {
        transaction: deposit.wire,
        chain: 'solana',
        origin: EVIL_ORIGIN,
      }),
      6,
      'no_rails',
    );
    expect(f.why).toContain('rails.publishers');
    expect(f.why).toContain(`by its id ${EVIL} and its origin ${EVIL_ORIGIN}`);
    expect(f.why).not.toContain('`');
    expect(web.asked).toEqual([]);
  }, 60_000);

  it('an x402 origin the policy pins and no publisher list names: nothing is fetched, the gate judges it', async () => {
    const pay = 'https://pay.example';
    const web = site({});
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      x402: {
        origins: [
          {
            origin: pay,
            network: SOLANA_MAINNET,
            pay_to: freshAddress(),
            fee_payer: freshAddress(),
          },
        ],
      },
    });
    const { ctx, deposit } = await opsOver(w, web);
    const answer = await signTransaction(ctx, {
      transaction: deposit.wire,
      chain: 'solana',
      origin: `${pay}/`,
    });
    const f = FailureAnswerSchema.parse(answer);
    // The origin may publish rails too (a door beside a house-paid fee), so a
    // first use asks the store; it lists no such publisher, so nothing is fetched and the
    // transaction (no x402 quote binds it) reaches the gate, which names what would pin its fee payer.
    expect(f.rule).not.toBe('no_rails');
    expect(f.rule).toBe('fee_payer_not_pinned');
    expect(web.asked).toEqual([]);
  }, 60_000);
});

describe('a local Make.fun server the owner has not set up names the way on', () => {
  const localMakefun = async () =>
    (await testRails(keys, (p) => ({ ...p, id: LOOPBACK, origins: [LOOPBACK_ORIGIN] }))).file;
  const signEntry = (w: Opened) =>
    w.service.signMessage({
      bytes: textBytes(textsOf(w.address, new URL(LOOPBACK_ORIGIN).host).entryV1),
      chain: 'solana',
      origin: LOOPBACK_ORIGIN,
    });
  const expectOwnersField = (why: string, home: string) => {
    expect(why).toContain('stands_in_for on that entry');
    expect(why).toContain(policyPath(home));
    expect(why).toContain("the wallet owner's to change");
    for (const banned of ['{', '`', 'agentpay rails']) expect(why, banned).not.toContain(banned);
  };

  it('unlisted: no_rails naming rails.publishers and stands_in_for, fetching nothing', async () => {
    const web = site({ [LOOPBACK_ORIGIN]: await localMakefun() });
    const w = await freshWallet(web);
    const f = failed(await signEntry(w), 6, 'no_rails');
    expect(f.why).toContain(`rails.publishers in ${policyPath(w.home)}`);
    expect(f.why).toContain(`by its id ${LOOPBACK} and its origin ${LOOPBACK_ORIGIN}`);
    expectOwnersField(f.why, w.home);
    expect(web.asked).toEqual([]);
  }, 60_000);

  it('listed without stands_in_for: the own-word refusal names that field as the way on', async () => {
    const web = site({ [LOOPBACK_ORIGIN]: await localMakefun() });
    const w = await freshWallet(web);
    writePolicy(w.home, {
      v: 1,
      rails: { publishers: [{ id: LOOPBACK, origin: LOOPBACK_ORIGIN }] },
    });
    const f = failed(await signEntry(w), 6, 'no_rails');
    expect(f.why).toContain(`${LOOPBACK} speaks only for itself`);
    expectOwnersField(f.why, w.home);
    expect(ok(await w.service.railsList()).rails).toEqual([]);
  }, 60_000);
});
