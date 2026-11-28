import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  SignMessageAnswerSchema,
  SignTransactionAnswerSchema,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import {
  MAKEFUN_DOMAIN,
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
import {
  encodeRailsPayload,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  type RailsSignature,
  type RailsText,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Outcome, WalletError, type WalletService } from '../api.ts';
import { signMessage } from '../ops/sign-message.ts';
import { signTransaction } from '../ops/sign-transaction.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { RAILS_STALE_TIMEOUT_MS, RailsStore, type RailsStoreOptions } from '../rails-store.ts';
import { openWalletService } from '../service.ts';
import {
  STAND_IN_HOST,
  STAND_IN_ID,
  STAND_IN_ORIGIN,
  STAND_IN_WELL_KNOWN,
  shippedWith,
  standInPolicy,
  standInTexts,
} from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * A publisher's signed rails update reaches a signing wallet by itself. The wallet
 * fetches the publisher's file again when the pinned one cannot explain what it is asked to sign,
 * and before judging when the pin is over 6 hours old; what the gate and caps bound applies by
 * itself, the rest is kept beside the pin for the owner. Every home is a temp `AGENTPAY_HOME` and
 * `HOME` on the file unlock tier; the only network is a stub site.
 *
 * The publisher is a local Make.fun server on a loopback origin, which each home's policy lists as
 * standing in for make.fun with no key, so its first fetch sets its keys: the signing service
 * reads the publisher list agentpay ships, and no test holds a key it may ship for Make.fun. Where
 * a case is Make.fun's own under keys agentpay ships, its stores are given a publisher list
 * shipping the fixtures' rails key for make.fun.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);
const MAKE_FUN_WELL_KNOWN = `${MAKEFUN_ORIGIN}${RAILS_WELL_KNOWN_PATH}`;

let keys: MakefunKeys;

beforeAll(async () => {
  keys = await makefunKeys();
});

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rails-update-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A stub web serving the publisher's file, which a test changes as the publisher would. */
interface Site {
  fetch: typeof fetch;
  asked: string[];
  serve(file: string | undefined): void;
}

/** A stub site at `origin` (default the local Make.fun server's) serving `file`. */
function site(file?: string, origin: string = STAND_IN_ORIGIN): Site {
  let served = file;
  const asked: string[] = [];
  return {
    asked,
    serve: (next) => {
      served = next;
    },
    fetch: async (url) => {
      asked.push(String(url));
      if (new URL(String(url)).origin !== origin || served === undefined) {
        return new Response('', { status: 404 });
      }
      return new Response(served);
    },
  };
}

/**
 * The policy of the home at `home`: the local server listed as standing in for make.fun, and
 * `accept` as `rails.accept` when given, as the owner writes them.
 */
function listLocal(home: string, accept?: (string | undefined)[]): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const policy = standInPolicy(accept === undefined ? {} : { rails: { accept } });
  writeFileSync(policyPath(home), JSON.stringify(policy), { mode: 0o600 });
}

/** One request to a dead site: when it arrived, and when and why the wallet gave up on it. */
interface Wait {
  arrived: number;
  gaveUp?: { at: number; reason: string };
}

/**
 * A site that never answers: each fetch waits until the wallet gives up on it, and `waits` holds
 * how long each one was kept waiting, so a test times the wallet's fetch budget itself and not
 * the unlock and signing around it.
 */
function deadSite(): Site & { waits: Wait[] } {
  const asked: string[] = [];
  const waits: Wait[] = [];
  return {
    asked,
    waits,
    serve: () => {},
    fetch: (url, init) => {
      asked.push(String(url));
      const wait: Wait = { arrived: Date.now() };
      waits.push(wait);
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => {
          const reason: unknown = signal.reason;
          wait.gaveUp = {
            at: Date.now(),
            reason:
              typeof reason === 'object' && reason !== null && 'name' in reason
                ? String(reason.name)
                : String(reason),
          };
          reject(reason);
        });
      });
    },
  };
}

function text(p: RailsPayload, id: string): RailsText {
  const found = p.texts.find((t) => t.id === id);
  if (found === undefined) throw new Error(`no text ${id}`);
  return found;
}

/** Make.fun's rails at `version`, changed by `edit`, signed by `signers` (default its rails key). */
async function makefunFile(
  version: number,
  edit: (p: RailsPayload) => void = () => {},
  signers?: Parameters<typeof sealRails>[1],
): Promise<string> {
  const { payload, file } = await testRails(keys, (p) => {
    const q = structuredClone(p);
    q.version = version;
    edit(q);
    return q;
  });
  if (signers === undefined) return file;
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), signers));
}

/** `p` as the local Make.fun server serves it: its own id and origin, Make.fun's the rest. */
function asLocal(p: RailsPayload): void {
  p.id = STAND_IN_ID;
  p.origins = [STAND_IN_ORIGIN];
}

/**
 * The local server's rails at `version`: Make.fun's, under its own id and origin, changed by
 * `edit`, signed by `signers` (default the fixtures' rails key).
 */
function localFile(
  version: number,
  edit: (p: RailsPayload) => void = () => {},
  signers?: Parameters<typeof sealRails>[1],
): Promise<string> {
  return makefunFile(
    version,
    (p) => {
      asLocal(p);
      edit(p);
    },
    signers,
  );
}

/**
 * `payload` signed by Make.fun's rails key exactly as it is, unchecked (`sealRails` refuses a
 * payload the schema refuses): what a publisher's broken file would be.
 */
async function signedAsIs(payload: RailsPayload): Promise<string> {
  const bytes = encodeRailsPayload(payload);
  const [slots] = await keys.railsSigner.signMessages([{ content: bytes, signatures: {} }]);
  const sig = slots?.[keys.railsSigner.address];
  if (sig === undefined) throw new Error('no signature');
  return serializeRailsEnvelope({
    payload: Buffer.from(bytes).toString('base64'),
    signatures: [
      { key: keys.railsSigner.address, sig: base58Encode(sig) as RailsSignature['sig'] },
    ],
  });
}

/** The launch: a new text (`entry-v4`) beside entry-v1, with a first line of its own. */
function addEntryV4(p: RailsPayload): void {
  p.texts.push({ ...text(p, 'entry-v1'), id: 'entry-v4', first_line: 'make.fun entry v4' });
}

/** The deposit instruction unlisted: what the publisher's launch lists. */
function withoutDeposit(p: RailsPayload): void {
  const escrow = p.programs.prize_escrow;
  if (escrow === undefined) throw new Error('no prize_escrow');
  escrow.instructions = escrow.instructions.filter((i) => i.name !== 'submit_proposal');
}

let homes = 0;
interface Opened {
  service: WalletService;
  home: string;
  address: string;
}

/**
 * `wallet new` on a fresh home, then the service over it: no OS store, no TTY, the stub web, and
 * the local Make.fun server listed in the home's policy.
 */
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
  listLocal(home);
  return { service, home, address: made.address };
}

function ok<T>(outcome: Outcome<T>): T {
  if ((outcome as { ok: boolean }).ok !== true) {
    throw new Error(`expected an ok answer, got ${JSON.stringify(outcome)}`);
  }
  return outcome as T;
}

function failed(answer: unknown, exit: number, rule: string) {
  const f = FailureAnswerSchema.parse(answer);
  expect(f.exit, f.why).toBe(exit);
  expect(f.rule, f.why).toBe(rule);
  return f;
}

/**
 * Make.fun's texts as the site at `domain` writes them: the local server's (default), its host where
 * make.fun's would be and its own origin in every URI, or Make.fun's own.
 */
function textsOf(address: string, domain: string = STAND_IN_HOST) {
  const w = {
    wallet: address,
    other: keys.other.address,
    payout: keys.payout.address,
    issuedAt: ISSUED,
  };
  return domain === STAND_IN_HOST ? standInTexts(w) : makefunTexts({ ...w, domain });
}

/** Make.fun's entry text under the launch's new first line, as the site at `domain` writes it. */
function entryV4Bytes(address: string, domain: string = STAND_IN_HOST): Uint8Array {
  return textBytes(
    textsOf(address, domain).entryV1.replace('make.fun entry v1', 'make.fun entry v4'),
  );
}

/**
 * Pins `file` from `origin` (default the local server's) as an earlier process did: another store
 * over the same home, given `builtins` as the publishers its release ships when it names them.
 */
async function pinnedEarlier(
  home: string,
  file: string,
  origin: string = STAND_IN_ORIGIN,
  builtins?: RailsStoreOptions['builtins'],
): Promise<string> {
  const earlier = site(file, origin);
  const answer = await new RailsStore({
    home,
    fetch: earlier.fetch,
    ...(builtins === undefined ? {} : { builtins }),
  }).addRails(origin);
  expect(answer.applied).toBe('pinned');
  return answer.path;
}

/** Ages the pin at `path` as if it was last fetched `hours` ago. */
function lastFetched(path: string, hours: number): void {
  const at = (Date.now() - hours * 3_600_000) / 1000;
  utimesSync(path, at, at);
}

/** What a hold's words must be: the owner's field, no JSON, no command. */
function ownersWords(why: string, home: string): void {
  expect(why).toContain(`rails.accept in ${policyPath(home)}`);
  expect(why).toContain("the wallet owner's to change");
  for (const banned of ['{', '`', 'agentpay ']) expect(why, banned).not.toContain(banned);
}

/**
 * One process over `w`'s home, as the service holds it: the vault, one rails store (`builtins`, the
 * publishers agentpay ships, injected when a test needs Make.fun's keys shipped as keys it holds),
 * and a 10 USDC deposit into the prize escrow for the site at `origin` (default the local
 * server's), signed through `signTransaction`.
 */
async function depositProcess(
  w: Opened,
  web: Site,
  builtins?: RailsStoreOptions['builtins'],
  origin: string = STAND_IN_ORIGIN,
) {
  const vault = await Vault.load({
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
  const rails = new RailsStore({
    home: w.home,
    fetch: web.fetch,
    ...(builtins === undefined ? {} : { builtins }),
  });
  const world = await makefunWorld({
    ...keys,
    wallet: { address: w.address } as MakefunKeys['wallet'],
  });
  const deposit = submitProposal(world, { total: 10_000_000n });
  const policy = () => loadPolicy(w.home, {});
  const signDeposit = () =>
    signTransaction(
      {
        vault,
        rails,
        policy,
        reader: () => makefunReader(deposit),
        window: (caps) =>
          new SpendWindow({ ...caps, file: join(w.home, 'wallets', 'mcp-spend.json') }),
      },
      { transaction: deposit.wire, chain: 'solana', origin },
    );
  return { vault, rails, policy, signDeposit };
}

describe('refetch on a request the pinned rails cannot explain', () => {
  it('under keys agentpay ships, fetches the bumped file once on the first unexplained request: the new instruction and the new text both sign, and a second call fetches nothing', async () => {
    const web = site(undefined, MAKEFUN_ORIGIN);
    const w = await freshWallet(web);
    // An instruction applies by itself only under keys agentpay ships (or the owner lists, which a
    // built-in publisher never has): Make.fun's, shipped here as the fixtures' rails key.
    const shipped = shippedWith(keys.railsSigner.address);
    await pinnedEarlier(w.home, await makefunFile(1, withoutDeposit), MAKEFUN_ORIGIN, shipped);
    web.serve(await makefunFile(2, addEntryV4));

    const { vault, rails, policy, signDeposit } = await depositProcess(
      w,
      web,
      shipped,
      MAKEFUN_ORIGIN,
    );
    const signed = SignTransactionAnswerSchema.parse(ok(await signDeposit()));
    expect(signed.rail).toBe('make.fun');
    expect(web.asked).toEqual([MAKE_FUN_WELL_KNOWN]);
    expect(rails.pinnedRails('solana')[0]?.payload.version).toBe(2);

    const ctx = { vault, rails, policy, now: () => NOW };
    const recognised = SignMessageAnswerSchema.parse(
      ok(
        await signMessage(ctx, {
          bytes: entryV4Bytes(w.address, MAKEFUN_DOMAIN),
          chain: 'solana',
          origin: MAKEFUN_ORIGIN,
        }),
      ),
    ).recognised;
    expect(recognised).toEqual({ rail: 'make.fun', text: 'entry-v4', effect: 'entry' });

    // Still unexplained after the refetch: the same process fetches nothing more.
    const unknown = textBytes(
      textsOf(w.address, MAKEFUN_DOMAIN).entryV1.replace('make.fun entry v1', 'make.fun entry v7'),
    );
    failed(
      await signMessage(ctx, { bytes: unknown, chain: 'solana', origin: MAKEFUN_ORIGIN }),
      6,
      'text_unrecognised',
    );
    expect(web.asked).toEqual([MAKE_FUN_WELL_KNOWN]);
  }, 60_000);

  it('under keys learned at the first fetch, the same launch waits for the owner: the deposit is held naming the rails id @2 and its instruction, the pin stays, and the owner accepting it lets it sign', async () => {
    const web = site();
    const w = await freshWallet(web);
    const path = await pinnedEarlier(w.home, await localFile(1, withoutDeposit));
    const v1 = readFileSync(path, 'utf8');
    web.serve(await localFile(2, addEntryV4));
    const learnedLine = `programs.prize_escrow.submit_proposal added or changed (signed by keys learned from ${STAND_IN_ID}'s own file)`;

    const held = FailureAnswerSchema.parse(await (await depositProcess(w, web)).signDeposit());
    expect(held.exit, held.why).toBe(5);
    expect(held.why).toContain(`${STAND_IN_ID}@2`);
    expect(held.why).toContain(learnedLine);
    expect(held.why).toContain("the wallet owner's to change");
    for (const banned of ['{', '`', 'agentpay ']) expect(held.why, banned).not.toContain(banned);
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
    expect(readFileSync(path, 'utf8')).toBe(v1);
    // The new text alone would have applied: it waits only beside the instruction.
    const pending = ok(await w.service.status()).rails[0]?.pending;
    expect(pending).toMatchObject({ version: 2, held: [learnedLine] });
    // The owner lists the entry status prints for that file, digest included.
    expect(pending?.entry).toMatch(/^127\.0\.0\.1@2#[0-9a-f]{64}$/);
    expect(held.why).toContain(`listing ${pending?.entry} under rails.accept`);
    // The owner's step before the lines the update holds: a publisher's file sets how many.
    const lines = held.why.indexOf('programs.prize_escrow.submit_proposal added or changed');
    expect(held.why.indexOf(`listing ${pending?.entry} under rails.accept`)).toBeLessThan(lines);
    expect(held.why.indexOf("the wallet owner's to change")).toBeLessThan(lines);

    listLocal(w.home, [pending?.entry]);
    SignTransactionAnswerSchema.parse(ok(await (await depositProcess(w, web)).signDeposit()));
    expect(ok(await w.service.status()).rails[0]).toMatchObject({ version: 2 });
  }, 60_000);

  it('through the service, with no --origin: the text names the site, its rails are fetched once and the new text signs', async () => {
    const web = site();
    const w = await freshWallet(web);
    await pinnedEarlier(w.home, await localFile(1));
    web.serve(await localFile(2, addEntryV4));
    const answer = SignMessageAnswerSchema.parse(
      ok(await w.service.signMessage({ bytes: entryV4Bytes(w.address), chain: 'solana' })),
    );
    expect(answer.recognised.text).toBe('entry-v4');
    ok(await w.service.signMessage({ bytes: entryV4Bytes(w.address), chain: 'solana' }));
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
    expect(ok(await w.service.status()).rails).toEqual([
      expect.objectContaining({ id: STAND_IN_ID, stands_in_for: 'make.fun', version: 2 }),
    ]);
  }, 60_000);

  it('a site that serves nothing changes nothing: the pinned texts sign and the new one is exit 6', async () => {
    const web = site();
    const w = await freshWallet(web);
    await pinnedEarlier(w.home, await localFile(1));
    const texts = textsOf(w.address);
    ok(
      await w.service.signMessage({
        bytes: textBytes(texts.entryV1),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
    );
    expect(web.asked).toEqual([]);
    failed(
      await w.service.signMessage({
        bytes: entryV4Bytes(w.address),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
      6,
      'text_unrecognised',
    );
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
  }, 60_000);
});

describe('held for the owner: the pin stays, the update waits beside it', () => {
  it('a merge relabelled as a sign-in is held with the pin unchanged, kept 0600 as pending, shown by status, and the launch beside it waits too', async () => {
    const web = site();
    const w = await freshWallet(web);
    const v1 = await localFile(1);
    const path = await pinnedEarlier(w.home, v1);
    const v2 = await localFile(2, (p) => {
      Object.assign(text(p, 'merge'), { effect: 'sign_in' });
      addEntryV4(p);
    });
    web.serve(v2);

    const f = failed(
      await w.service.signMessage({
        bytes: entryV4Bytes(w.address),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
      5,
      'rails_needs_owner',
    );
    expect(f.why).toContain(`${STAND_IN_ID}@2`);
    expect(f.why).toContain('texts.merge: effect changed (merge is a control text)');
    expect(f.why).not.toContain('texts.entry-v4 added');
    ownersWords(f.why, w.home);
    expect(readFileSync(path, 'utf8')).toBe(v1);

    const pendingPath = join(w.home, 'rails', `${STAND_IN_ID}.${SOLANA_MAINNET}.pending.json`);
    expect(statSync(pendingPath).mode & 0o777).toBe(0o600);
    const kept = JSON.parse(readFileSync(pendingPath, 'utf8'));
    expect(kept.file).toBe(v2);
    const [entry] = ok(await w.service.status()).rails;
    expect(entry).toMatchObject({
      id: STAND_IN_ID,
      version: 1,
      pending: {
        version: 2,
        held: ['texts.merge: effect changed (merge is a control text)'],
        path: pendingPath,
      },
    });
    expect(ok(await w.service.railsList()).rails).toEqual([entry]);
    // The merge is judged by the pin still: held as a merge, never signed as a sign-in.
    failed(
      await w.service.signMessage({
        bytes: textBytes(textsOf(w.address).merge),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
      5,
      'control_text',
    );

    // Fetched again by a later process: the same version keeps when it was first seen.
    const later = new RailsStore({
      home: w.home,
      fetch: web.fetch,
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect((await later.refreshRails(STAND_IN_ORIGIN, 'solana')).applied).toBe('held');
    expect(later.listRails()[0]?.pending?.first_seen).toBe(entry?.pending?.first_seen);

    // The owner accepts that file by the entry status printed for it: the next fetch applies it
    // and the pending file goes.
    listLocal(w.home, [entry?.pending?.entry]);
    const accepting = new RailsStore({ home: w.home, fetch: web.fetch });
    expect(await accepting.refreshRails(STAND_IN_ORIGIN, 'solana')).toMatchObject({
      applied: 'updated',
    });
    expect(existsSync(pendingPath)).toBe(false);
    expect(accepting.listRails()[0]).not.toHaveProperty('pending');
  }, 60_000);

  it("a control text's first line changed, plus a new text taking the old first line, is held", async () => {
    const store = await storePinned(await makefunFile(1));
    const merge = text((await testRails(keys)).payload, 'merge');
    store.web.serve(
      await makefunFile(2, (p) => {
        Object.assign(text(p, 'merge'), {
          first_line: '{host} wants you to fuse your Solana account:',
        });
        p.texts.push({ ...merge, id: 'sign-in-2', effect: 'sign_in' });
      }),
    );
    const answer = await store.rails.refreshRails(MAKEFUN_ORIGIN, 'solana');
    expect(answer.applied).toBe('held');
    const why = answer.applied === 'held' ? answer.why : '';
    expect(why).toContain('texts.merge: first_line changed (merge is a control text)');
    expect(why).toContain("texts.sign-in-2 added (its first line equals the pinned text merge's)");
    expect(readFileSync(store.path, 'utf8')).toBe(store.v1);
    expect(store.rails.pinnedRails('solana')[0]?.payload.version).toBe(1);
  });

  it('a templated shadow of a control text, as an update, is held; in one file it is refused', async () => {
    const shadows: [string, string][] = [
      ['account-change', '{host} account change v1'],
      ['merge', "make.fun wants you to merge your Solana account's make.fun account:"],
    ];
    for (const [shadowed, first_line] of shadows) {
      const store = await storePinned(await makefunFile(1));
      const shadow = (p: RailsPayload) => ({
        ...text(p, 'siws'),
        id: 'shadow',
        effect: 'sign_in' as const,
        first_line,
      });
      // The pinned control text dropped, its shadow added as a sign-in: the owner's.
      store.web.serve(
        await makefunFile(2, (p) => {
          p.texts.splice(p.texts.indexOf(text(p, shadowed)), 1);
          p.texts.push(shadow(p));
        }),
      );
      const answer = await store.rails.refreshRails(MAKEFUN_ORIGIN, 'solana');
      expect(answer.applied, shadowed).toBe('held');
      expect(answer.applied === 'held' ? answer.why : '').toContain(
        `texts.shadow added (its first line equals the pinned text ${shadowed}'s)`,
      );
      expect(readFileSync(store.path, 'utf8')).toBe(store.v1);

      // Both in one file, signed by the pinned key: no file that opens, so nothing changes.
      const both = structuredClone((await testRails(keys)).payload);
      both.version = 3;
      both.texts.push(shadow(both));
      store.web.serve(await signedAsIs(both));
      const refused = await store.next().refreshRails(MAKEFUN_ORIGIN, 'solana');
      expect(refused.applied, shadowed).toBe('no_rails');
      // Refused for its format, by class: the text ids the file wrote are not repeated.
      const why = refused.applied === 'no_rails' ? refused.why : '';
      expect(why).toMatch(/serves now was refused for its format \(\d+ problems?\)/);
      expect(why).not.toContain('shadow');
      expect(why).not.toContain(`the texts ${shadowed}`);
      expect(readFileSync(store.path, 'utf8')).toBe(store.v1);
    }
  });

  it('rails remove drops the pending update with the pin', async () => {
    const store = await storePinned(await makefunFile(1));
    store.web.serve(await makefunFile(2, (p) => p.mints.push(keys.stranger.address)));
    expect((await store.rails.refreshRails(MAKEFUN_ORIGIN, 'solana')).applied).toBe('held');
    const pending = store.rails.listRails()[0]?.pending?.path ?? '';
    expect(existsSync(pending)).toBe(true);
    expect(store.rails.removeRails('make.fun').sort()).toEqual([store.path, pending].sort());
  });

  it("a mint that is not the chain's USDC is held; the chain's USDC applies, and supersedes what was held", async () => {
    const store = await storePinned(await makefunFile(1, (p) => p.mints.splice(0)));
    const other = keys.stranger.address;
    store.web.serve(await makefunFile(2, (p) => p.mints.splice(0, p.mints.length, other)));
    const held = await store.rails.refreshRails(MAKEFUN_ORIGIN, 'solana');
    expect(held).toMatchObject({ applied: 'held' });
    expect(held.applied === 'held' ? held.why : '').toContain(
      `mints widened (${other} is not the chain's USDC)`,
    );
    expect(store.rails.listRails()[0]?.pending?.version).toBe(2);

    store.web.serve(await makefunFile(3));
    const next = store.next();
    expect(await next.refreshRails(MAKEFUN_ORIGIN, 'solana')).toMatchObject({
      applied: 'updated',
    });
    expect(next.pinnedRails('solana')[0]?.payload.mints).toEqual([USDC_MINT_MAINNET]);
    expect(next.listRails()[0]).not.toHaveProperty('pending');
  });

  it('a rotation alone applies by itself; the same rotation with a new text is held', async () => {
    // The pinned key speaks for the local server, whose keys its first fetch set: a rotation it
    // signs moves the pin's keys (for a built-in publisher, only among the keys agentpay ships).
    const store = await storePinned(await localFile(1), true);
    const both = [keys.railsSigner, keys.other];
    store.web.serve(await localFile(2, addEntryV4, both));
    const held = await store.rails.refreshRails(STAND_IN_ORIGIN, 'solana');
    expect(held.applied).toBe('held');
    expect(held.applied === 'held' ? held.why : '').toContain(
      'signers differ (with another change in the same version)',
    );
    expect(store.rails.pinnedRails('solana')[0]?.signers).toEqual([keys.railsSigner.address]);

    store.web.serve(await localFile(2, () => {}, both));
    const next = store.next();
    expect(await next.refreshRails(STAND_IN_ORIGIN, 'solana')).toMatchObject({
      applied: 'updated',
    });
    expect(next.pinnedRails('solana')[0]?.signers).toEqual([
      keys.railsSigner.address,
      keys.other.address,
    ]);
    expect(next.listRails()[0]).not.toHaveProperty('pending');
  });

  it('a bounded widening read from a local file is held: only the publisher serving it applies it by itself', async () => {
    const store = await storePinned(await makefunFile(1));
    const file = join(root, 'v2.json');
    writeFileSync(file, await makefunFile(2, addEntryV4));
    const error = await store.rails.addRails(file).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('RAILS_NEEDS_OWNER');
    expect((error as WalletError).message).toContain("not fetched from make.fun's own origin");
    expect(store.rails.pinnedRails('solana')[0]?.payload.version).toBe(1);
  });
});

/**
 * A store over a fresh home with `v1` pinned by an earlier process: from Make.fun's origin, under a
 * release shipping the fixtures' rails key for make.fun; or, `local`, from the local server's
 * origin, listed with no key, so its first fetch set its keys. `next()` is a later process's store.
 */
async function storePinned(v1: string, local = false) {
  const home = join(root, `home-${homes++}`);
  const origin = local ? STAND_IN_ORIGIN : MAKEFUN_ORIGIN;
  const builtins = local ? undefined : shippedWith(keys.railsSigner.address);
  if (local) listLocal(home);
  const path = await pinnedEarlier(home, v1, origin, builtins);
  const web = site(v1, origin);
  const next = () =>
    new RailsStore({ home, fetch: web.fetch, ...(builtins === undefined ? {} : { builtins }) });
  return { home, path, v1, web, next, rails: next() };
}

describe('refetch of a stale pin, before judging', () => {
  it('a narrowing reaches the wallet by the stale path, inside 2 s', async () => {
    const web = site();
    const w = await freshWallet(web);
    const path = await pinnedEarlier(w.home, await localFile(1));
    lastFetched(path, 7);
    web.serve(await localFile(2, (p) => p.texts.splice(p.texts.indexOf(text(p, 'entry-v1')), 1)));

    const started = Date.now();
    failed(
      await w.service.signMessage({
        bytes: textBytes(textsOf(w.address).entryV1),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
      6,
      'text_unrecognised',
    );
    expect(Date.now() - started).toBeLessThan(RAILS_STALE_TIMEOUT_MS);
    // One fetch: the stale one; the unexplained text fetches nothing more in this process.
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
    expect(ok(await w.service.railsList()).rails[0]?.version).toBe(2);
    // The pin's age restarts: a fresh pin is not fetched before judging.
    expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000);
  }, 60_000);

  it('a fresh pin is not fetched before judging', async () => {
    const web = site();
    const w = await freshWallet(web);
    const path = await pinnedEarlier(w.home, await localFile(1));
    lastFetched(path, 5);
    web.serve(await localFile(2, (p) => p.fee_payers.pop()));
    ok(
      await w.service.signMessage({
        bytes: textBytes(textsOf(w.address).entryV1),
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
    );
    expect(web.asked).toEqual([]);
  }, 60_000);

  it('a dead origin costs no more than the 2 s budget, once a process, and the pin keeps judging', async () => {
    const web = deadSite();
    const w = await freshWallet(web);
    const path = await pinnedEarlier(w.home, await localFile(1));
    lastFetched(path, 7);
    const bytes = textBytes(textsOf(w.address).entryV1);

    ok(await w.service.signMessage({ bytes, chain: 'solana', origin: STAND_IN_ORIGIN }));
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
    // Timed at the site, from the request's arrival to the wallet giving up on it: the call as a
    // whole also unlocks the vault and signs, which a loaded runner stretches by seconds. The span
    // is the stale budget, not the first-use one, and the wallet's own timeout ended it.
    const [wait] = web.waits;
    expect(wait?.gaveUp?.reason).toBe('TimeoutError');
    const waited = (wait?.gaveUp?.at ?? Number.POSITIVE_INFINITY) - (wait?.arrived ?? 0);
    expect(waited).toBeGreaterThanOrEqual(RAILS_STALE_TIMEOUT_MS - 100);
    expect(waited).toBeLessThan(RAILS_STALE_TIMEOUT_MS + 500);

    // Once a process: the second call does not ask the dead site again, so it waits on nothing.
    ok(await w.service.signMessage({ bytes, chain: 'solana', origin: STAND_IN_ORIGIN }));
    expect(web.asked).toEqual([STAND_IN_WELL_KNOWN]);
    expect(web.waits).toHaveLength(1);
    expect(ok(await w.service.railsList()).rails[0]?.version).toBe(1);
  }, 60_000);
});

describe('shipped keys (with a publisher list injected, shipping keys these tests hold)', () => {
  it('refuses a file signed by a key agentpay does not ship, first pin or update, and moves a rotation only among shipped keys', async () => {
    const home = join(root, 'shipped');
    const web = site(await makefunFile(1, () => {}, [keys.other]), MAKEFUN_ORIGIN);
    const store = new RailsStore({
      home,
      fetch: web.fetch,
      builtins: shippedWith(keys.railsSigner.address),
    });
    const first = await store.addRails(MAKEFUN_ORIGIN).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((first as WalletError).code).toBe('RAILS_REFUSED');
    // Fetched, it is said by its class: the key that signed it is the file's word, not repeated.
    expect((first as WalletError).message).toContain(
      'is refused for its signing key: it is signed by a key agentpay does not ship for make.fun',
    );
    expect((first as WalletError).message).not.toContain(keys.other.address);
    expect(store.pinnedRails('solana')).toEqual([]);

    web.serve(await makefunFile(1));
    expect((await store.addRails(MAKEFUN_ORIGIN)).applied).toBe('pinned');

    // A stolen key cannot rotate itself in, alone or beside a shipped one.
    for (const signers of [[keys.other], [keys.railsSigner, keys.other]]) {
      web.serve(await makefunFile(2, () => {}, signers));
      const later = new RailsStore({
        home,
        fetch: web.fetch,
        builtins: shippedWith(keys.railsSigner.address),
      });
      expect(await later.refreshRails(MAKEFUN_ORIGIN, 'solana')).toMatchObject({
        applied: 'no_rails',
      });
      expect(later.pinnedRails('solana')[0]?.signers).toEqual([keys.railsSigner.address]);
    }

    // A shipped key the pin does not hold yet rotates in by itself.
    web.serve(await makefunFile(2, () => {}, [keys.other]));
    const rotated = new RailsStore({
      home,
      fetch: web.fetch,
      builtins: shippedWith(keys.railsSigner.address, keys.other.address),
    });
    expect(await rotated.refreshRails(MAKEFUN_ORIGIN, 'solana')).toMatchObject({
      applied: 'updated',
    });
    expect(rotated.pinnedRails('solana')[0]?.signers).toEqual([keys.other.address]);
  });
});
