import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_DEVNET, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  BUILTIN_PUBLISHERS,
  encodeRailsPayload,
  type RailsPayload,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { policyPath } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';

type Signer = Parameters<typeof sealRails>[1][number];

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

/** A throwaway Ed25519 signer, made fresh by node: never a real rails key. */
function throwawaySigner(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const address = base58(spki.subarray(spki.length - 32));
  const key: KeyObject = privateKey;
  const signer = {
    address,
    signMessages: async (messages: readonly { content: Uint8Array }[]) =>
      messages.map((m) => ({ [address]: Uint8Array.from(sign(null, m.content, key)) })),
  };
  // kit brands its address and signature types; these are the same strings and bytes.
  return signer as unknown as Signer;
}

/** A fresh address nobody holds a key of here (an Ed25519 public key, dropped). */
function freshAddress(): string {
  return throwawaySigner().address;
}

const EXAMPLE: RailsPayload = JSON.parse(
  readFileSync(
    new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
    'utf8',
  ),
);

const MAKEFUN = 'https://make.fun';
const DEV = 'dev.make.fun';
const DEV_ORIGIN = `https://${DEV}`;
const STRANGER = 'pub.example';
const STRANGER_ORIGIN = `https://${STRANGER}`;
const LOCAL = '127.0.0.1';
const LOOPBACK_ORIGIN = `http://${LOCAL}:43601`;

/** The keys agentpay itself ships for the built-in publisher `id`. */
function shippedNow(id: string): readonly string[] {
  return BUILTIN_PUBLISHERS.find((p) => p.id === id)?.keys ?? [];
}

/**
 * The example payload as another publisher's: every `make.fun` in it spelled `id`, and its own
 * keys and programs, so it shares nothing with Make.fun's.
 */
function strangerPayload(id = STRANGER, origin = `https://${id}`): RailsPayload {
  const payload = JSON.parse(JSON.stringify(EXAMPLE).replaceAll('make.fun', id)) as RailsPayload;
  payload.origins = [origin];
  payload.fee_payers = payload.fee_payers.map(() => freshAddress()) as RailsPayload['fee_payers'];
  payload.cosigners = payload.cosigners.map(() => freshAddress()) as RailsPayload['cosigners'];
  payload.accounts = Object.fromEntries(
    Object.keys(payload.accounts).map((name) => [name, freshAddress()]),
  ) as RailsPayload['accounts'];
  for (const program of Object.values(payload.programs)) {
    program.id = freshAddress() as typeof program.id;
  }
  return payload;
}

/** `base`, changed by `edit`, signed by `signers` into an envelope file's text. */
async function railsFile(
  signers: Signer[],
  edit: (p: RailsPayload) => void = () => {},
  base: RailsPayload = EXAMPLE,
): Promise<string> {
  const payload = structuredClone(base);
  edit(payload);
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), signers));
}

async function caught(task: () => unknown): Promise<WalletError> {
  try {
    await task();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('expected a WalletError');
}

let root: string;
let home: string;
let owner: Signer;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rails-'));
  home = join(root, 'home');
  owner = throwawaySigner();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeSource(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

/** Writes `rails` into the policy file under `home`. */
function writeTrust(rails: unknown): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, rails }), { mode: 0o600 });
}

/** A fetch that serves `files` by origin and counts what it was asked. */
function site(files: Record<string, string>): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(String(url));
      const text = files[new URL(String(url)).origin];
      return text === undefined
        ? new Response('not here', { status: 404 })
        : new Response(text, { status: 200 });
    },
  };
}

/**
 * A store over `home` whose release ships `owner`'s key for Make.fun's sites. Every store here that
 * pins a file of Make.fun's is one, so what agentpay itself ships for Make.fun decides only the
 * cases that say they read it.
 */
function shippedStore(fetchFn?: typeof fetch): RailsStore {
  return new RailsStore({
    home,
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
    builtins: shippedWith(owner.address),
  });
}

/**
 * A store over `home` with Make.fun's file pinned from its origin, signed by `owner`: the key the
 * store's release ships for it.
 */
async function makefunPinned(
  extra: Record<string, string> = {},
): Promise<{ store: RailsStore; v1: string; asked: string[] }> {
  const v1 = await railsFile([owner]);
  const served = site({ [MAKEFUN]: v1, ...extra });
  const store = shippedStore(served.fetch);
  expect((await store.addRails(MAKEFUN)).applied).toBe('pinned');
  return { store, v1, asked: served.asked };
}

/**
 * `rails.publishers` with the loopback site listed, standing in for make.fun or not, beside
 * `accept` as `rails.accept` when given.
 */
function listLocal(standsIn: boolean, accept?: string[]): void {
  writeTrust({
    publishers: [
      {
        id: LOCAL,
        origin: LOOPBACK_ORIGIN,
        ...(standsIn ? { stands_in_for: 'make.fun' } : {}),
      },
    ],
    ...(accept === undefined ? {} : { accept }),
  });
}

/**
 * Make.fun's example as a local Make.fun server serves it: its own id, origin, keys and programs,
 * and Make.fun's texts as they are, every first line and statement spelling make.fun.
 */
function localPayload(): RailsPayload {
  const base = strangerPayload(LOCAL, LOOPBACK_ORIGIN);
  base.texts = structuredClone(EXAMPLE.texts);
  return base;
}

/** {@link localPayload}, changed by `edit`, signed by `owner`. */
const localFile = (edit: (p: RailsPayload) => void = () => {}) =>
  railsFile([owner], edit, localPayload());

/**
 * A store over `home` with a local Make.fun server's file (`base`, signed by `owner`) pinned from
 * its loopback origin, which the policy lists as standing in for make.fun with no keys: its first
 * fetch set its keys, as for any publisher with none on record.
 */
async function localPinned(): Promise<{ store: RailsStore; base: RailsPayload; v1: string }> {
  listLocal(true);
  const base = localPayload();
  const v1 = await railsFile([owner], () => {}, base);
  const store = new RailsStore({ home, fetch: site({ [LOOPBACK_ORIGIN]: v1 }).fetch });
  expect((await store.addRails(LOOPBACK_ORIGIN)).applied).toBe('pinned');
  return { store, base, v1 };
}

const STORED = (cluster = SOLANA_MAINNET, id = 'make.fun') => `${id}.${cluster}.json`;

describe('addRails: a first pin', () => {
  it("pins a built-in publisher's file fetched from its own origin, signed by its shipped key, stored as it came, 0600", async () => {
    const text = await railsFile([owner]);
    const asked: string[] = [];
    const store = shippedStore(async (url, init) => {
      asked.push(String(url));
      expect(init?.redirect).toBe('error');
      return new Response(text, { status: 200 });
    });
    const answer = await store.addRails(MAKEFUN);
    expect(asked).toEqual(['https://make.fun/.well-known/agentpay-rails.json']);
    const path = join(home, 'rails', STORED());
    expect(answer).toEqual({
      ok: true,
      id: 'make.fun',
      cluster: SOLANA_MAINNET,
      version: 1,
      issued_at: EXAMPLE.issued_at,
      signers: [owner.address],
      origins: EXAMPLE.origins,
      path,
      applied: 'pinned',
    });
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, 'rails')).mode & 0o777).toBe(0o700);

    expect((await store.addRails('https://make.fun/')).applied).toBe('unchanged');
    expect(asked).toHaveLength(2);
    const { ok: _ok, applied: _applied, ...entry } = answer;
    expect(store.listRails()).toEqual([entry]);
  });

  it('holds an origin of a publisher nobody listed before fetching it, naming rails.publishers, until the owner lists it', async () => {
    const text = await railsFile([owner], () => {}, strangerPayload());
    const served = site({ [STRANGER_ORIGIN]: text });
    const store = new RailsStore({ home, fetch: served.fetch });
    const held = await caught(() => store.addRails(STRANGER_ORIGIN));
    expect(held.code).toBe('RAILS_NEEDS_OWNER');
    expect(held.rule).toBe('rails_needs_owner');
    expect(held.message).toContain(`rails.publishers in ${policyPath(home)}`);
    expect(held.message).toContain(`by its id ${STRANGER} and its origin ${STRANGER_ORIGIN}`);
    expect(held.message).toContain("the wallet owner's to change");
    expect(held.message).toContain('nothing was fetched');
    expect(served.asked).toEqual([]);
    expect(existsSync(join(home, 'rails'))).toBe(false);

    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN }] });
    expect((await store.addRails(STRANGER_ORIGIN)).applied).toBe('pinned');
    expect(served.asked).toHaveLength(1);

    // Pinned once, its file is fetched again for an update though the owner lists it no more.
    writeTrust({});
    expect((await store.addRails(STRANGER_ORIGIN)).applied).toBe('unchanged');
    expect(served.asked).toHaveLength(2);
  });

  it('takes http on a listed loopback origin, and refuses it elsewhere and a path', async () => {
    writeTrust({ publishers: [{ id: '127.0.0.1', origin: LOOPBACK_ORIGIN }] });
    const text = await railsFile([owner], () => {}, strangerPayload('127.0.0.1', LOOPBACK_ORIGIN));
    const store = new RailsStore({ home, fetch: async () => new Response(text) });
    expect((await store.addRails(LOOPBACK_ORIGIN)).applied).toBe('pinned');
    expect((await caught(() => store.addRails('http://make.fun'))).code).toBe('USAGE');
    expect((await caught(() => store.addRails('https://make.fun/other'))).code).toBe('USAGE');
  });

  it("answers no_rails for a known publisher's origin that serves no file that opens", async () => {
    const answers: [string, typeof fetch, string][] = [
      ['404', async () => new Response('not here', { status: 404 }), '404'],
      [
        'down',
        async () => {
          throw new Error('connect ECONNREFUSED');
        },
        'could not be fetched',
      ],
      ['not rails', async () => new Response('{"v": 1}'), 'serves no rails file that opens'],
    ];
    for (const [what, fetchFn, says] of answers) {
      const store = new RailsStore({ home, fetch: fetchFn });
      const error = await caught(() => store.addRails(MAKEFUN));
      expect(error.code, what).toBe('NO_RAILS');
      expect(error.rule, what).toBe('no_rails');
      expect(error.message, what).toContain(says);
    }
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });

  it("pins a built-in publisher's local file signed by a key shipped for it, and refuses one signed by any other key", async () => {
    const store = shippedStore();
    const forger = throwawaySigner();
    const forged = writeSource('forged.json', await railsFile([forger]));
    const refused = await caught(() => store.addRails(forged));
    expect(refused.code).toBe('RAILS_REFUSED');
    expect(refused.message).toContain(
      `${forger.address}, which is no key agentpay ships for make.fun (${owner.address})`,
    );
    expect(existsSync(join(home, 'rails'))).toBe(false);
    const path = writeSource('rails.json', await railsFile([owner]));
    expect(await store.addRails(path)).toMatchObject({
      applied: 'pinned',
      signers: [owner.address],
    });
  });

  it('holds a local file naming a publisher nobody listed, or a listed one with no keys', async () => {
    const store = new RailsStore({ home });
    const path = writeSource('evil.json', await railsFile([owner], () => {}, strangerPayload()));
    const unknown = await caught(() => store.addRails(path));
    expect(unknown.code).toBe('RAILS_NEEDS_OWNER');
    expect(unknown.message).toContain('rails.publishers');

    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN }] });
    const keyless = await caught(() => store.addRails(path));
    expect(keyless.code).toBe('RAILS_NEEDS_OWNER');
    expect(keyless.message).toContain('lists its keys under rails.publishers');
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });

  it("pins a local file signed by a listed publisher's key, and refuses one its keys did not sign", async () => {
    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN, keys: [owner.address] }] });
    const store = new RailsStore({ home });
    const payload = strangerPayload();
    const forger = throwawaySigner();
    const forged = writeSource('forged.json', await railsFile([forger], () => {}, payload));
    const refused = await caught(() => store.addRails(forged));
    expect(refused.code).toBe('RAILS_REFUSED');
    expect(refused.message).toContain(owner.address);

    const path = writeSource('rails.json', await railsFile([owner], () => {}, payload));
    expect((await store.addRails(path)).applied).toBe('pinned');
    expect((await store.addRails(path)).applied).toBe('unchanged');
    expect(readdirSync(join(home, 'rails'))).toEqual([STORED(SOLANA_MAINNET, STRANGER)]);
  });

  it('refuses a file that does not verify, or is not there', async () => {
    const store = new RailsStore({ home });
    const envelope = JSON.parse(await railsFile([owner]));
    const other = JSON.parse(await railsFile([owner], (p) => p.mints.pop()));
    const forged = writeSource(
      'forged.json',
      JSON.stringify({ ...envelope, payload: other.payload }),
    );
    const error = await caught(() => store.addRails(forged));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain('does not verify');
    const missing = await caught(() => store.addRails(join(root, 'none.json')));
    expect(missing.code).toBe('RAILS_REFUSED');
    // The argument may be anything an agent typed: a path with no file at it is not repeated.
    expect(missing.message).not.toContain('none.json');
  });
});

describe("Make.fun's sites under the publisher list this release ships", () => {
  // These cases read the list agentpay ships, whatever it holds: no key yet, or Make.fun's own.
  // No test holds Make.fun's key, so a file signed here is Make.fun's only while none is shipped.
  const sites: [id: string, origin: string, cluster: RailsPayload['cluster']][] = [
    ['make.fun', MAKEFUN, SOLANA_MAINNET],
    [DEV, DEV_ORIGIN, SOLANA_DEVNET],
  ];

  it('a first fetch from its own origin trusts the keys its file names while none is shipped, and takes no other key once one is', async () => {
    for (const [id, origin, cluster] of sites) {
      const file = await railsFile([owner], (p) => {
        p.id = id;
        p.origins = [origin];
        p.cluster = cluster;
      });
      const store = new RailsStore({ home, fetch: site({ [origin]: file }).fetch });
      if (shippedNow(id).length === 0) {
        expect(await store.addRails(origin), id).toMatchObject({
          applied: 'pinned',
          id,
          signers: [owner.address],
        });
        continue;
      }
      const refused = await caught(() => store.addRails(origin));
      expect(refused.code, id).toBe('RAILS_REFUSED');
      expect(refused.message, id).toContain(
        `is refused for its signing key: it is signed by a key agentpay does not ship for ${id}`,
      );
      expect(store.pinnedRails(cluster), id).toEqual([]);
    }
  });

  it("a local file never sets a built-in publisher's keys: held while none is shipped, refused when no shipped key signed it", async () => {
    const store = new RailsStore({ home });
    const path = writeSource('rails.json', await railsFile([owner]));
    const said = await caught(() => store.addRails(path));
    if (shippedNow('make.fun').length === 0) {
      expect(said.code).toBe('RAILS_NEEDS_OWNER');
      expect(said.message).toContain("never sets a publisher's keys");
      expect(said.message).toContain(
        'it is pinned from its site, https://make.fun, not from a file',
      );
    } else {
      expect(said.code).toBe('RAILS_REFUSED');
      expect(said.message).toContain(
        `${owner.address}, which is no key agentpay ships for make.fun`,
      );
    }
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });
});

describe('addRails: a file speaks only for its own origin', () => {
  it("refuses a fetched file whose id is not the origin's hostname, or whose origins do not list it", async () => {
    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN }] });
    const claimsMakefun = await railsFile([owner]);
    const store = shippedStore(
      site({
        [STRANGER_ORIGIN]: claimsMakefun,
        [MAKEFUN]: await railsFile([owner], (p) => (p.origins = ['https://www.make.fun'])),
      }).fetch,
    );
    const wrongId = await caught(() => store.addRails(STRANGER_ORIGIN));
    expect(wrongId.code).toBe('RAILS_REFUSED');
    expect(wrongId.message).toContain(`speaks only for ${STRANGER}`);
    const unlisted = await caught(() => store.addRails(MAKEFUN));
    expect(unlisted.code).toBe('RAILS_REFUSED');
    expect(unlisted.message).toContain('do not list');
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });

  it("refuses an origin that is another site's: nobody squats https://make.fun", async () => {
    writeTrust({
      publishers: [
        { id: STRANGER, origin: STRANGER_ORIGIN, keys: [owner.address] },
        { id: 'fun', origin: 'https://fun', keys: [owner.address] },
      ],
    });
    const store = new RailsStore({ home });
    const squat = writeSource(
      'squat.json',
      await railsFile([owner], (p) => p.origins.push(MAKEFUN), strangerPayload()),
    );
    const error = await caught(() => store.addRails(squat));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain(`${MAKEFUN}, which is not ${STRANGER}'s own`);

    // A parent name's file cannot list a known publisher's host under it either.
    const parent = writeSource(
      'parent.json',
      await railsFile([owner], (p) => p.origins.push(MAKEFUN), strangerPayload('fun')),
    );
    const byParent = await caught(() => store.addRails(parent));
    expect(byParent.code).toBe('RAILS_REFUSED');
    expect(byParent.message).toContain("the publisher make.fun's");
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });

  it("refuses a listed stranger's text that spells make.fun in its first line or its statement", async () => {
    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN, keys: [owner.address] }] });
    const store = new RailsStore({ home });
    const firstLine = writeSource(
      'first-line.json',
      await railsFile(
        [owner],
        (p) => {
          const entry = p.texts.find((t) => t.first_line === `${STRANGER} entry v1`);
          if (entry === undefined) throw new Error('the example has an entry text');
          entry.first_line = 'make.fun entry v1';
        },
        strangerPayload(),
      ),
    );
    const named = await caught(() => store.addRails(firstLine));
    expect(named.code).toBe('RAILS_REFUSED');
    expect(named.message).toContain('spells the publisher make.fun in its first_line');

    const statement = writeSource(
      'statement.json',
      await railsFile(
        [owner],
        (p) => {
          const siws = p.texts.find((t) => t.statements !== undefined);
          if (siws?.statements === undefined) throw new Error('the example has statements');
          siws.statements[0] = 'Sign in to WWW.Make.Fun. No transaction, no fee.';
        },
        strangerPayload(),
      ),
    );
    const inStatement = await caught(() => store.addRails(statement));
    expect(inStatement.code).toBe('RAILS_REFUSED');
    expect(inStatement.message).toContain('in its statements');

    // A longer name that only holds the letters is not Make.fun's.
    const lookalike = writeSource(
      'lookalike.json',
      await railsFile(
        [owner],
        (p) => {
          const siws = p.texts.find((t) => t.statements !== undefined);
          if (siws?.statements === undefined) throw new Error('the example has statements');
          siws.statements[0] = `Sign in to ${STRANGER}, not notmake.fun nor make.fun.example.`;
        },
        strangerPayload(),
      ),
    );
    expect((await store.addRails(lookalike)).applied).toBe('pinned');
  });

  it('refuses a newcomer sharing a fee payer, a cosigner or a program with a pinned id on its cluster', async () => {
    const { store } = await makefunPinned();
    // Refused, not held: no owner's listing lifts a claim on what another id holds.
    const unlisted = writeSource(
      'unlisted.json',
      await railsFile(
        [owner],
        (p) => p.fee_payers.push(EXAMPLE.fee_payers[0] as never),
        strangerPayload(),
      ),
    );
    expect((await caught(() => store.addRails(unlisted))).code).toBe('RAILS_REFUSED');
    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN, keys: [owner.address] }] });
    const shares: [string, (p: RailsPayload) => void, string][] = [
      [
        'fee payer',
        (p) => p.fee_payers.push(EXAMPLE.fee_payers[0] as never),
        EXAMPLE.fee_payers[0] ?? '',
      ],
      [
        'cosigner as fee payer',
        (p) => p.fee_payers.push(EXAMPLE.cosigners[0] as never),
        EXAMPLE.cosigners[0] ?? '',
      ],
      [
        'program',
        (p) => {
          const escrow = p.programs.prize_escrow;
          if (escrow !== undefined)
            escrow.id = EXAMPLE.programs.prize_escrow?.id as typeof escrow.id;
        },
        EXAMPLE.programs.prize_escrow?.id ?? '',
      ],
    ];
    for (const [what, edit, clash] of shares) {
      const path = writeSource(`${what}.json`, await railsFile([owner], edit, strangerPayload()));
      const error = await caught(() => store.addRails(path));
      expect(error.code, what).toBe('RAILS_REFUSED');
      expect(error.message, what).toContain(`${clash} is pinned for make.fun`);
    }
    expect(store.pinnedRails('solana').map((r) => r.payload.id)).toEqual(['make.fun']);

    // On another cluster nothing is shared.
    const devnet = writeSource(
      'devnet.json',
      await railsFile(
        [owner],
        (p) => {
          p.cluster = SOLANA_DEVNET;
          p.fee_payers.push(EXAMPLE.fee_payers[0] as never);
        },
        strangerPayload(),
      ),
    );
    expect((await store.addRails(devnet)).applied).toBe('pinned');
  });
});

describe("addRails: Make.fun's dev site, a second built-in of the same party", () => {
  /** Make.fun's example as its dev site serves it on devnet: Make.fun's own headers kept. */
  const devFile = (edit: (p: RailsPayload) => void = () => {}) =>
    railsFile([owner], (p) => {
      p.id = DEV;
      p.cluster = SOLANA_DEVNET;
      p.origins = [DEV_ORIGIN];
      edit(p);
    });

  it("pins by itself from its own origin on devnet, carrying Make.fun's shared headers", async () => {
    const { store } = await makefunPinned();
    const dev = shippedStore(site({ [DEV_ORIGIN]: await devFile() }).fetch);
    expect(await dev.addRails(DEV_ORIGIN)).toMatchObject({
      applied: 'pinned',
      id: DEV,
      cluster: SOLANA_DEVNET,
    });
    const [pinned] = store.pinnedRails(SOLANA_DEVNET);
    expect(pinned?.payload.texts.map((t) => t.first_line)).toContain('make.fun entry v1');
    // Its own subdomain is its own, though it is under make.fun too.
    const www = shippedStore(
      site({
        [DEV_ORIGIN]: await devFile((p) => {
          p.version = 2;
          p.origins.push(`https://www.${DEV}`);
        }),
      }).fetch,
    );
    // Adding an origin of its own widens the pinned file within what the gate bounds: it applies by
    // itself as its own origin serves it, and nothing refuses it. An entry naming another file of
    // that version changes nothing.
    writeTrust({ accept: [`${DEV}@2#${'0'.repeat(64)}`] });
    expect((await www.addRails(DEV_ORIGIN)).applied).toBe('updated');
  });

  it("never speaks for make.fun's mainnet rails, nor make.fun for it", async () => {
    const { store } = await makefunPinned();
    // On mainnet it would share make.fun's keys and programs: refused.
    const onMainnet = shippedStore(
      site({ [DEV_ORIGIN]: await devFile((p) => (p.cluster = SOLANA_MAINNET)) }).fetch,
    );
    const shared = await caught(() => onMainnet.addRails(DEV_ORIGIN));
    expect(shared.code).toBe('RAILS_REFUSED');
    expect(shared.message).toContain('is pinned for make.fun');
    // Pinned on devnet, it is not asked for a mainnet origin: its file pins nothing there.
    const devnet = shippedStore(site({ [DEV_ORIGIN]: await devFile() }).fetch);
    expect(await devnet.ensureRails(DEV_ORIGIN, 'solana')).toMatchObject({
      ok: false,
      rule: 'no_rails',
    });
    expect(store.pinnedRails('solana').map((r) => r.payload.id)).toEqual(['make.fun']);
    // And make.fun's file cannot list the dev site's origin, which is the dev site's own.
    const listsDev = writeSource(
      'lists-dev.json',
      await railsFile([owner], (p) => {
        p.version = 2;
        p.origins.push(DEV_ORIGIN);
      }),
    );
    const error = await caught(() => store.addRails(listsDev));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain(`which is the publisher ${DEV}'s, not make.fun's`);
  });

  it('an owner-listed publisher under make.fun may never spell its headers', async () => {
    const sub = 'shop.make.fun';
    writeTrust({ publishers: [{ id: sub, origin: `https://${sub}`, keys: [owner.address] }] });
    const store = new RailsStore({ home });
    const path = writeSource(
      'sub.json',
      await railsFile(
        [owner],
        (p) => {
          const entry = p.texts.find((t) => t.first_line === `${sub} entry v1`);
          if (entry === undefined) throw new Error('the example has an entry text');
          entry.first_line = 'make.fun entry v1';
        },
        strangerPayload(sub),
      ),
    );
    const error = await caught(() => store.addRails(path));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain('spells the publisher make.fun');
  });
});

describe('addRails: a loopback site standing in for make.fun', () => {
  it('pins a file whose texts spell make.fun on first use, and shows the stand-in on the pin', async () => {
    listLocal(true);
    const served = site({ [LOOPBACK_ORIGIN]: await localFile() });
    const store = new RailsStore({ home, fetch: served.fetch });
    expect(await store.ensureRails(LOOPBACK_ORIGIN, SOLANA_MAINNET)).toEqual({
      ok: true,
      applied: 'pinned',
      id: LOCAL,
      origin: LOOPBACK_ORIGIN,
    });
    expect(served.asked).toEqual([`${LOOPBACK_ORIGIN}/.well-known/agentpay-rails.json`]);
    const [pinned] = store.pinnedRails(SOLANA_MAINNET);
    expect(pinned?.payload.texts.map((t) => t.first_line)).toContain('make.fun entry v1');
    expect(store.listRails()).toEqual([
      expect.objectContaining({ id: LOCAL, stands_in_for: 'make.fun', origins: [LOOPBACK_ORIGIN] }),
    ]);
    expect(await store.addRails(LOOPBACK_ORIGIN)).toMatchObject({
      applied: 'unchanged',
      id: LOCAL,
      stands_in_for: 'make.fun',
    });
    // Its own keys: a later file signed by another key is refused, as for anyone.
    const stranger = throwawaySigner();
    const other = await railsFile([stranger], (p) => (p.version = 2), pinned?.payload);
    const rekeyed = new RailsStore({ home, fetch: site({ [LOOPBACK_ORIGIN]: other }).fetch });
    expect((await caught(() => rekeyed.addRails(LOOPBACK_ORIGIN))).code).toBe('RAILS_REFUSED');
  });

  it('refuses the same file from the same origin when the entry does not stand in for make.fun', async () => {
    listLocal(false);
    const store = new RailsStore({
      home,
      fetch: site({ [LOOPBACK_ORIGIN]: await localFile() }).fetch,
    });
    const error = await caught(() => store.addRails(LOOPBACK_ORIGIN));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain('spells the publisher make.fun');
    expect(error.message).toContain(`${LOCAL} speaks only for itself`);
    expect(await store.ensureRails(LOOPBACK_ORIGIN, SOLANA_MAINNET)).toMatchObject({
      ok: false,
      rule: 'no_rails',
    });
    expect(store.listRails()).toEqual([]);
    // Once pinned as a stand-in, a pin the owner no longer lists as one shows no stand-in.
    listLocal(true);
    expect((await store.addRails(LOOPBACK_ORIGIN)).applied).toBe('pinned');
    listLocal(false);
    expect(store.listRails()[0]).not.toHaveProperty('stands_in_for');
  });

  it("still cannot list make.fun's origin, share its keys or programs, or claim a builtin program", async () => {
    const { store } = await makefunPinned();
    listLocal(true);
    const refusedWith = async (edit: (p: RailsPayload) => void) => {
      const local = new RailsStore({
        home,
        fetch: site({ [LOOPBACK_ORIGIN]: await localFile(edit) }).fetch,
      });
      return caught(() => local.addRails(LOOPBACK_ORIGIN));
    };
    const origin = await refusedWith((p) => p.origins.push(MAKEFUN));
    expect(origin.code).toBe('RAILS_REFUSED');
    // Fetched, the refusal names its class and the id, never the origin the file listed.
    expect(origin.message).toContain(
      `is refused for the origins it speaks for: an origin it lists is not ${LOCAL}'s own`,
    );
    expect(origin.message).not.toContain(MAKEFUN);
    const feePayer = EXAMPLE.fee_payers[0] as string;
    const key = await refusedWith((p) => p.fee_payers.push(feePayer as never));
    expect(key.code).toBe('RAILS_REFUSED');
    expect(key.message).toContain('is refused for what another rails id holds');
    expect(key.message).toContain('a key or a program it lists is pinned for make.fun');
    expect(key.message).not.toContain(feePayer);
    const escrow = EXAMPLE.programs.prize_escrow?.id as string;
    const program = await refusedWith((p) => {
      const own = p.programs.prize_escrow;
      if (own !== undefined) own.id = escrow as typeof own.id;
    });
    expect(program.code).toBe('RAILS_REFUSED');
    expect(program.message).toContain('is refused for what another rails id holds');
    expect(program.message).toContain('is pinned for make.fun');
    expect(program.message).not.toContain(escrow);
    // sealRails refuses to sign such a payload, so it is signed here by hand, as a hostile site would.
    const system = '11111111111111111111111111111111';
    const claimed = strangerPayload(LOCAL, LOOPBACK_ORIGIN);
    claimed.texts = structuredClone(EXAMPLE.texts);
    const escrowOwn = claimed.programs.prize_escrow;
    if (escrowOwn !== undefined) escrowOwn.id = system as typeof escrowOwn.id;
    const bytes = encodeRailsPayload(claimed);
    const [signed] = await owner.signMessages([{ content: bytes, signatures: {} }]);
    const sig = signed?.[owner.address];
    if (sig === undefined) throw new Error('the owner signs');
    const handSealed = `${JSON.stringify(
      {
        payload: Buffer.from(bytes).toString('base64'),
        signatures: [{ key: owner.address, sig: base58(sig) }],
      },
      null,
      2,
    )}\n`;
    const builtinStore = new RailsStore({
      home,
      fetch: site({ [LOOPBACK_ORIGIN]: handSealed }).fetch,
    });
    const builtin = await caught(() => builtinStore.addRails(LOOPBACK_ORIGIN));
    expect(builtin.code).toBe('NO_RAILS');
    // The schema's words quote the file's program id, so a fetched file is said by its class.
    expect(builtin.message).toMatch(/is refused for its format \(\d+ problems?\)/);
    expect(builtin.message).not.toContain('is a builtin program');
    expect(builtin.message).not.toContain(system);
    expect(store.pinnedRails(SOLANA_MAINNET).map((r) => r.payload.id)).toEqual(['make.fun']);
    // On another cluster it shares nothing pinned there, so the same keys are its own to use.
    const devnet = new RailsStore({
      home,
      fetch: site({
        [LOOPBACK_ORIGIN]: await localFile((p) => {
          p.cluster = SOLANA_DEVNET;
          p.fee_payers.push(feePayer as never);
        }),
      }).fetch,
    });
    expect(await devnet.addRails(LOOPBACK_ORIGIN)).toMatchObject({
      applied: 'pinned',
      cluster: SOLANA_DEVNET,
      stands_in_for: 'make.fun',
    });
  });

  it('a local file still never sets its keys, and a remote listed site never spells make.fun', async () => {
    listLocal(true);
    const store = new RailsStore({ home });
    const path = writeSource('local.json', await localFile());
    const held = await caught(() => store.addRails(path));
    expect(held.code).toBe('RAILS_NEEDS_OWNER');
    expect(held.message).toContain("a local file never sets a publisher's keys");
    // A stand-in listed beside it lends nothing to a remote publisher spelling make.fun.
    writeTrust({
      publishers: [
        { id: LOCAL, origin: LOOPBACK_ORIGIN, stands_in_for: 'make.fun' },
        { id: STRANGER, origin: STRANGER_ORIGIN, keys: [owner.address] },
      ],
    });
    const remote = writeSource(
      'remote.json',
      await railsFile(
        [owner],
        (p) => {
          p.texts = structuredClone(EXAMPLE.texts);
        },
        strangerPayload(),
      ),
    );
    const error = await caught(() => store.addRails(remote));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain('spells the publisher make.fun');
  });
});

describe('addRails: updates', () => {
  // The pinned keys speak for a publisher with none on record (a local Make.fun server standing in
  // for make.fun); once agentpay ships keys for a publisher, only those do.
  it('refuses a later file signed by a key not pinned', async () => {
    const { store, base } = await localPinned();
    const stranger = throwawaySigner();
    const v2 = writeSource('v2.json', await railsFile([stranger], (p) => (p.version = 2), base));
    const error = await caught(() => store.addRails(v2));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain(stranger.address);
    expect(error.message).toContain(`not by the key pinned for ${LOCAL}`);
    expect(store.pinnedRails('solana')[0]?.payload.version).toBe(1);
  });

  it('refuses a file that is not newer', async () => {
    const v3 = await railsFile([owner], (p) => (p.version = 3));
    const store = shippedStore(site({ [MAKEFUN]: v3 }).fetch);
    await store.addRails(MAKEFUN);
    const older = writeSource('v2.json', await railsFile([owner], (p) => (p.version = 2)));
    const same = writeSource(
      'v3b.json',
      await railsFile([owner], (p) => {
        p.version = 3;
        p.mints.pop();
      }),
    );
    for (const path of [older, same]) {
      const error = await caught(() => store.addRails(path));
      expect(error.code).toBe('RAILS_REFUSED');
      expect(error.message).toContain('not newer');
    }
  });

  it('applies a narrowing update by itself, from a local file signed by the pinned key', async () => {
    const { store } = await makefunPinned();
    const v2 = await railsFile([owner], (p) => {
      p.version = 2;
      p.fee_payers.pop();
    });
    const answer = await store.addRails(writeSource('v2.json', v2));
    expect(answer).toMatchObject({ applied: 'updated', version: 2 });
    expect(readFileSync(answer.path, 'utf8')).toBe(v2);
    expect(store.pinnedRails(SOLANA_MAINNET)[0]?.payload.fee_payers).toHaveLength(
      EXAMPLE.fee_payers.length - 1,
    );
  });

  it('applies a key rotation signed by a pinned key by itself, and the new key then speaks alone', async () => {
    const { store, base } = await localPinned();
    const next = throwawaySigner();
    const v2 = writeSource('v2.json', await railsFile([owner, next], (p) => (p.version = 2), base));
    expect(await store.addRails(v2)).toMatchObject({
      applied: 'updated',
      signers: [owner.address, next.address],
    });
    const v3 = writeSource('v3.json', await railsFile([next], (p) => (p.version = 3), base));
    expect(await store.addRails(v3)).toMatchObject({ applied: 'updated', signers: [next.address] });
    const old = writeSource('v4.json', await railsFile([owner], (p) => (p.version = 4), base));
    expect((await caught(() => store.addRails(old))).code).toBe('RAILS_REFUSED');
  });

  it("moves a rotation only among the keys shipped for a built-in publisher, whatever the pin's keys sign", async () => {
    const { store } = await makefunPinned();
    const next = throwawaySigner();
    const v2 = writeSource('v2.json', await railsFile([owner, next], (p) => (p.version = 2)));
    const refused = await caught(() => store.addRails(v2));
    expect(refused.code).toBe('RAILS_REFUSED');
    expect(refused.message).toContain(
      `${next.address}, which is no key agentpay ships for make.fun`,
    );
    expect(store.pinnedRails(SOLANA_MAINNET)[0]?.signers).toEqual([owner.address]);
  });

  it('holds a widening update, naming each widening and rails.accept, until the owner lists the entry that names that file', async () => {
    const { store, v1 } = await makefunPinned();
    const stranger = throwawaySigner();
    const v2path = writeSource(
      'v2.json',
      await railsFile([owner], (p) => {
        p.version = 2;
        p.fee_payers.push(stranger.address as never);
      }),
    );
    const error = await caught(() => store.addRails(v2path));
    expect(error.code).toBe('RAILS_NEEDS_OWNER');
    expect(error.rule).toBe('rails_needs_owner');
    expect(error.message).toContain('fee_payers widened');
    const entry = store.listRails('solana')[0]?.pending?.entry ?? '';
    expect(entry).toMatch(/^make\.fun@2#[0-9a-f]{64}$/);
    expect(error.message).toContain(`${entry} under rails.accept in ${policyPath(home)}`);
    expect(error.message).toContain("the wallet owner's to change");
    expect(error.message).not.toContain('--accept');
    expect(readFileSync(join(home, 'rails', STORED()), 'utf8')).toBe(v1);

    // The same digest under another version names no file the wallet holds.
    writeTrust({ accept: [entry.replace('@2#', '@3#')] });
    expect((await caught(() => store.addRails(v2path))).code).toBe('RAILS_NEEDS_OWNER');
    writeTrust({ accept: [entry] });
    const accepted = await store.addRails(v2path);
    expect(accepted).toMatchObject({ applied: 'updated', version: 2 });
    expect(store.pinnedRails('solana')[0]?.payload.fee_payers).toContain(stranger.address);
  });

  it('holds a rotation that also widens', async () => {
    const { store, base } = await localPinned();
    const next = throwawaySigner();
    const v2 = writeSource(
      'v2.json',
      await railsFile(
        [owner, next],
        (p) => {
          p.version = 2;
          p.memo_prefixes.push('make.fun other ');
        },
        base,
      ),
    );
    const error = await caught(() => store.addRails(v2));
    expect(error.code).toBe('RAILS_NEEDS_OWNER');
    expect(error.message).toContain('signers differ');
    expect(error.message).toContain('memo_prefixes widened');
  });

  it('keeps each cluster apart', async () => {
    const devnet = await railsFile([owner], (p) => (p.cluster = SOLANA_DEVNET));
    const { store } = await makefunPinned();
    const dev = shippedStore(site({ [MAKEFUN]: devnet }).fetch);
    expect((await dev.addRails(MAKEFUN)).applied).toBe('pinned');
    expect(store.pinnedRails('solana').map((r) => r.payload.cluster)).toEqual([SOLANA_MAINNET]);
    expect(store.pinnedRails(SOLANA_DEVNET).map((r) => r.path)).toEqual([
      join(home, 'rails', STORED(SOLANA_DEVNET)),
    ]);
    expect(
      store
        .listRails()
        .map((r) => r.cluster)
        .sort(),
    ).toEqual([SOLANA_DEVNET, SOLANA_MAINNET].sort());
    expect((await caught(() => store.pinnedRails('eip155:8453'))).code).toBe('CHAIN_UNSUPPORTED');
  });
});

describe('ensureRails', () => {
  it('answers already for an origin pinned on the chain, fetching nothing', async () => {
    const { store, asked } = await makefunPinned();
    expect(await store.ensureRails(`${MAKEFUN}/`, 'solana')).toEqual({
      ok: true,
      applied: 'already',
      id: 'make.fun',
      origin: MAKEFUN,
    });
    expect(asked).toHaveLength(1);
  });

  it("pins a built-in or listed publisher's file on first use", async () => {
    writeTrust({ publishers: [{ id: '127.0.0.1', origin: LOOPBACK_ORIGIN }] });
    const served = site({
      [MAKEFUN]: await railsFile([owner]),
      [LOOPBACK_ORIGIN]: await railsFile(
        [owner],
        () => {},
        strangerPayload('127.0.0.1', LOOPBACK_ORIGIN),
      ),
    });
    const store = shippedStore(served.fetch);
    expect(await store.ensureRails(MAKEFUN, 'solana')).toEqual({
      ok: true,
      applied: 'pinned',
      id: 'make.fun',
      origin: MAKEFUN,
    });
    expect(await store.ensureRails(LOOPBACK_ORIGIN, SOLANA_MAINNET)).toMatchObject({
      ok: true,
      applied: 'pinned',
      id: '127.0.0.1',
    });
    expect(store.listRails().map((r) => r.id)).toEqual(['127.0.0.1', 'make.fun']);
  });

  it('answers no_rails naming the lift for an unknown origin, and fetches nothing', async () => {
    const served = site({});
    const store = new RailsStore({ home, fetch: served.fetch });
    const answer = await store.ensureRails(STRANGER_ORIGIN, 'solana');
    expect(answer).toMatchObject({ ok: false, rule: 'no_rails' });
    if (answer.ok) throw new Error('not pinned');
    expect(answer.why).toContain(`no rails are pinned for ${STRANGER_ORIGIN} on ${SOLANA_MAINNET}`);
    expect(answer.why).toContain(`rails.publishers in ${policyPath(home)}`);
    expect(answer.why).toContain(`by its id ${STRANGER} and its origin ${STRANGER_ORIGIN}`);
    expect(served.asked).toEqual([]);
  });

  it('answers no_rails when the site serves no file, a file for another cluster, or one refused', async () => {
    const empty = new RailsStore({ home, fetch: site({}).fetch });
    const none = await empty.ensureRails(MAKEFUN, 'solana');
    expect(none).toMatchObject({ ok: false, rule: 'no_rails' });
    if (!none.ok) expect(none.why).toContain('serves no rails file');

    const devnet = shippedStore(
      site({ [MAKEFUN]: await railsFile([owner], (p) => (p.cluster = SOLANA_DEVNET)) }).fetch,
    );
    const other = await devnet.ensureRails(MAKEFUN, 'solana');
    expect(other).toMatchObject({ ok: false, rule: 'no_rails' });
    if (!other.ok) {
      expect(other.why).toContain(`is refused for its cluster, which is not ${SOLANA_MAINNET}`);
      // The cluster the file names is its own word, and is not repeated.
      expect(other.why).not.toContain(SOLANA_DEVNET);
    }

    const squatting = shippedStore(
      site({
        [MAKEFUN]: await railsFile([owner], (p) => p.origins.push('https://evil.example')),
      }).fetch,
    );
    const refused = await squatting.ensureRails(MAKEFUN, 'solana');
    expect(refused).toMatchObject({ ok: false, rule: 'no_rails' });
    if (!refused.ok) {
      expect(refused.why).toContain(
        "is refused for the origins it speaks for: an origin it lists is not make.fun's own",
      );
      expect(refused.why).not.toContain('evil.example');
    }
    expect(existsSync(join(home, 'rails'))).toBe(false);
  });

  it('answers usage for an --origin that is no origin, and refuses a chain that is not Solana', async () => {
    const store = new RailsStore({ home, fetch: site({}).fetch });
    for (const origin of ['make.fun', `${MAKEFUN}/path`, 'http://make.fun']) {
      const answer = await store.ensureRails(origin, 'solana');
      expect(answer, origin).toMatchObject({ ok: false, rule: 'usage' });
      // Named by its flag, never repeated.
      if (!answer.ok) expect(answer.why, origin).not.toContain(origin);
    }
    expect((await caught(() => store.ensureRails(MAKEFUN, 'eip155:8453'))).code).toBe(
      'CHAIN_UNSUPPORTED',
    );
  });
});

describe('pinnedRails', () => {
  it('answers none before any add', () => {
    expect(new RailsStore({ home }).pinnedRails('solana')).toEqual([]);
  });

  it('names a tampered stored file, never skipping it', async () => {
    const { store } = await makefunPinned();
    const path = join(home, 'rails', STORED());
    const envelope = JSON.parse(readFileSync(path, 'utf8'));
    const widened = JSON.parse(
      await railsFile([owner], (p) => p.fee_payers.push(owner.address as never)),
    );
    writeFileSync(path, JSON.stringify({ ...envelope, payload: widened.payload }));

    for (const read of [() => store.pinnedRails('solana'), () => store.listRails()]) {
      const error = await caught(read);
      expect(error.code).toBe('RAILS_UNREADABLE');
      expect(error.message).toContain(path);
    }
    // And an add cannot pin over it.
    expect((await caught(() => store.addRails(MAKEFUN))).code).toBe('RAILS_UNREADABLE');
  });

  it('refuses a stored file group or other can change', async () => {
    const { store } = await makefunPinned();
    chmodSync(join(home, 'rails', STORED()), 0o664);
    expect((await caught(() => store.pinnedRails('solana'))).code).toBe('RAILS_UNREADABLE');
  });
});

describe("a rails hold names the owner's field, never JSON or a command", () => {
  /** No refusal here prints JSON to paste or a line to run. */
  const expectNoRecipe = (text: string) => {
    for (const banned of ['{', '`', 'agentpay rails', 'export ']) {
      expect(text, banned).not.toContain(banned);
    }
  };
  /** Make.fun's texts as they are, under another site's id, origin, keys and programs. */
  const copyOf = (id: string, origin: string) => {
    const base = strangerPayload(id, origin);
    base.texts = structuredClone(EXAMPLE.texts);
    return railsFile([owner], () => {}, base);
  };

  it('an unlisted loopback origin: rails.publishers, and stands_in_for for a local copy of a built-in', async () => {
    const store = new RailsStore({ home, fetch: site({}).fetch });
    const answer = await store.ensureRails(LOOPBACK_ORIGIN, SOLANA_MAINNET);
    if (answer.ok) throw new Error('not pinned');
    expect(answer.rule).toBe('no_rails');
    expect(answer.why).toContain(`rails.publishers in ${policyPath(home)}`);
    expect(answer.why).toContain(`by its id ${LOCAL} and its origin ${LOOPBACK_ORIGIN}`);
    expect(answer.why).toContain('stands_in_for on that entry');
    expect(answer.why).toContain('make.fun or dev.make.fun');
    expect(answer.why).toContain("the wallet owner's to change");
    expectNoRecipe(answer.why);
    const held = await caught(() => store.addRails(LOOPBACK_ORIGIN));
    expect(held.code).toBe('RAILS_NEEDS_OWNER');
    expect(held.message).toContain('stands_in_for on that entry');
    expectNoRecipe(held.message);
  });

  it('an unlisted https origin: rails.publishers only, and no stand-in', async () => {
    const store = new RailsStore({ home, fetch: site({}).fetch });
    const answer = await store.ensureRails(STRANGER_ORIGIN, SOLANA_MAINNET);
    if (answer.ok) throw new Error('not pinned');
    expect(answer.why).toContain(`rails.publishers in ${policyPath(home)}`);
    expect(answer.why).not.toContain('stands_in_for');
    expectNoRecipe(answer.why);
  });

  it("a listed loopback site without stands_in_for, serving Make.fun's texts: the refusal names the field", async () => {
    writeTrust({ publishers: [{ id: LOCAL, origin: LOOPBACK_ORIGIN }] });
    const store = new RailsStore({
      home,
      fetch: site({ [LOOPBACK_ORIGIN]: await copyOf(LOCAL, LOOPBACK_ORIGIN) }).fetch,
    });
    const error = await caught(() => store.addRails(LOOPBACK_ORIGIN));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain(`${LOCAL} speaks only for itself`);
    expect(error.message).toContain('stands_in_for on that entry');
    expect(error.message).toContain(policyPath(home));
    expect(error.message).toContain("the wallet owner's to change");
    expectNoRecipe(error.message);
  });

  it('any other listed site spelling a built-in publisher has no way on, and says none', async () => {
    writeTrust({ publishers: [{ id: STRANGER, origin: STRANGER_ORIGIN }] });
    const store = new RailsStore({
      home,
      fetch: site({ [STRANGER_ORIGIN]: await copyOf(STRANGER, STRANGER_ORIGIN) }).fetch,
    });
    const error = await caught(() => store.addRails(STRANGER_ORIGIN));
    expect(error.code).toBe('RAILS_REFUSED');
    expect(error.message).toContain(`${STRANGER} speaks only for itself`);
    expect(error.message).not.toContain('stands_in_for');
  });
});
