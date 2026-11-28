import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  encodeRailsPayload,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  type RailsPublisher,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { policyPath } from '../policy.ts';
import { RailsStore, type RefreshRailsAnswer } from '../rails-store.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';

/**
 * A fetched update signed by the pinned key adds a program, an
 * instruction of a program or a fee payer by itself only when that key is one agentpay ships for
 * the publisher or the owner lists for it under `rails.publishers[].keys`. Under keys the wallet
 * learned from the publisher's own file (at its first fetch) the addition is kept beside the pin
 * for the owner, as a control text's change is; a new text that is no control text applies under
 * every key. Each home is a temp dir; the only network is a stub site; the keys are fresh. Every
 * store judging Make.fun's file is given the publisher list its case needs, so what agentpay itself
 * ships for Make.fun never decides a case here.
 */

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

function freshAddress(): string {
  return throwawaySigner().address;
}

const EXAMPLE: RailsPayload = JSON.parse(
  readFileSync(
    new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
    'utf8',
  ),
);

const MAKEFUN = 'make.fun';
const MAKEFUN_ORIGIN = 'https://make.fun';
const LISTED = 'pub.example';
const LISTED_ORIGIN = `https://${LISTED}`;

/** The example payload as `pub.example`'s: its own name, origin, keys and programs. */
function listedPayload(): RailsPayload {
  const payload = JSON.parse(
    JSON.stringify(EXAMPLE).replaceAll('make.fun', LISTED),
  ) as RailsPayload;
  payload.origins = [LISTED_ORIGIN];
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

let root: string;
let home: string;
let signer: Signer;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rails-keys-'));
  home = join(root, 'home');
  mkdirSync(home);
  signer = throwawaySigner();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes `rails` into the policy file under `home`, as the owner would. */
function writeTrust(rails: unknown): void {
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, rails }), { mode: 0o600 });
}

/** A stub site serving one publisher's file, which a test changes as the publisher would. */
function site(origin: string) {
  let served: string | undefined;
  return {
    serve(file: string) {
      served = file;
    },
    fetch: (async (url: string | URL | Request) => {
      const asked = new URL(String(url));
      if (
        asked.origin !== origin ||
        asked.pathname !== RAILS_WELL_KNOWN_PATH ||
        served === undefined
      ) {
        return new Response('', { status: 404 });
      }
      return new Response(served);
    }) as typeof fetch,
  };
}

/** `base` at `version`, changed by `edit`, signed by the publisher's key. */
async function railsFile(
  base: RailsPayload,
  version: number,
  edit: (p: RailsPayload) => void = () => {},
): Promise<string> {
  const payload = structuredClone(base);
  payload.version = version;
  edit(payload);
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), [signer]));
}

/** How the wallet came by the publisher's key: the three origins the wallet tells apart. */
interface KeyOrigin {
  name: string;
  id: string;
  origin: string;
  base: () => RailsPayload;
  /** The publishers agentpay ships, as this test's release would. */
  builtins?: () => readonly RailsPublisher[];
  /** The policy's `rails.publishers`. */
  publishers: () => unknown[];
  /**
   * True when version 1 is in the home as a first fetch under an earlier release left it, rather
   * than fetched here: a built-in publisher's first pin is checked against the keys agentpay itself
   * ships, which a test does not set, so a key learned at its first fetch is an earlier release's.
   */
  pinnedEarlier?: boolean;
  /** True when an addition the wallet signs for applies by itself. */
  vouched: boolean;
}

/** Make.fun's sites as a release that ships no key for them lists them. */
const SHIPS_NO_KEY = (): readonly RailsPublisher[] => shippedWith();

const KEY_ORIGINS: KeyOrigin[] = [
  {
    name: 'shipped with agentpay',
    id: MAKEFUN,
    origin: MAKEFUN_ORIGIN,
    base: () => EXAMPLE,
    builtins: () => [{ id: MAKEFUN, origin: MAKEFUN_ORIGIN, keys: [signer.address] }],
    publishers: () => [],
    vouched: true,
  },
  {
    name: 'listed by the owner',
    id: LISTED,
    origin: LISTED_ORIGIN,
    base: listedPayload,
    publishers: () => [{ id: LISTED, origin: LISTED_ORIGIN, keys: [signer.address] }],
    vouched: true,
  },
  {
    name: "learned at a built-in publisher's first fetch, with no key shipped for it",
    id: MAKEFUN,
    origin: MAKEFUN_ORIGIN,
    base: () => EXAMPLE,
    builtins: SHIPS_NO_KEY,
    publishers: () => [],
    pinnedEarlier: true,
    vouched: false,
  },
  {
    name: "learned at a listed publisher's first fetch",
    id: LISTED,
    origin: LISTED_ORIGIN,
    base: listedPayload,
    publishers: () => [{ id: LISTED, origin: LISTED_ORIGIN }],
    vouched: false,
  },
];

/** What an update adds, and the line a hold names it by. */
interface Addition {
  name: string;
  edit: (p: RailsPayload) => void;
  /** Null for a text: it applies under every key. */
  line: ((p: RailsPayload, id: string) => string) | null;
}

const NEW_PROGRAM = freshAddress();
const NEW_PAYER = freshAddress();
const learned = (id: string) => `(signed by keys learned from ${id}'s own file)`;

const ADDITIONS: Addition[] = [
  {
    name: 'a text that is no control text',
    edit: (p) => {
      const entry = p.texts.find((t) => t.id === 'entry-v1');
      if (entry === undefined) throw new Error('the example has entry-v1');
      p.texts.push({ ...entry, id: 'entry-v9', first_line: `${p.id} entry v9` });
    },
    line: null,
  },
  {
    name: 'a program',
    edit: (p) => {
      p.programs.payout_vault = {
        id: NEW_PROGRAM as never,
        instructions: [{ name: 'sweep', discriminator: '0102030405060708' }],
      } as RailsPayload['programs'][string];
    },
    line: (_p, id) => `programs.payout_vault added or changed ${learned(id)}`,
  },
  {
    name: 'an instruction of a pinned program',
    edit: (p) => {
      p.programs.side_market?.instructions.push({
        name: 'settle_all',
        discriminator: '1112131415161718',
      } as RailsPayload['programs'][string]['instructions'][number]);
    },
    line: (_p, id) => `programs.side_market.settle_all added or changed ${learned(id)}`,
  },
  {
    name: 'a fee payer',
    edit: (p) => {
      p.fee_payers.push(NEW_PAYER as never);
    },
    line: (_p, id) => `fee_payers widened by ${NEW_PAYER} ${learned(id)}`,
  },
];

/** A store over `home` as a fresh process holds one: one refetch per origin per process. */
function storeFor(keyOrigin: KeyOrigin, fetch: typeof globalThis.fetch): RailsStore {
  const builtins = keyOrigin.builtins?.();
  return new RailsStore({ home, fetch, ...(builtins === undefined ? {} : { builtins }) });
}

/**
 * `file` as the pin of `id` on mainnet, exactly as an earlier agentpay's first fetch left it: the
 * signed file as it came, owner-only.
 */
function pinnedAsEarlier(id: string, file: string): string {
  mkdirSync(join(home, 'rails'), { recursive: true, mode: 0o700 });
  const path = join(home, 'rails', `${id}.${SOLANA_MAINNET}.json`);
  writeFileSync(path, file, { mode: 0o600 });
  return path;
}

/** Pins version 1 from the publisher's origin, then serves `v2` and fetches it again. */
async function updateUnder(keyOrigin: KeyOrigin, v2: (base: RailsPayload) => Promise<string>) {
  writeTrust({ publishers: keyOrigin.publishers() });
  const base = keyOrigin.base();
  const web = site(keyOrigin.origin);
  const v1 = await railsFile(base, 1);
  let path: string;
  if (keyOrigin.pinnedEarlier === true) {
    path = pinnedAsEarlier(keyOrigin.id, v1);
  } else {
    web.serve(v1);
    const pinned = await storeFor(keyOrigin, web.fetch).addRails(keyOrigin.origin);
    expect(pinned.applied).toBe('pinned');
    path = pinned.path;
  }
  web.serve(await v2(base));
  const answer = await storeFor(keyOrigin, web.fetch).refreshRails(keyOrigin.origin, 'solana');
  return { answer, path, v1, base, web };
}

/** What a hold's words must be: the owner's field, no JSON, no command. */
function ownersWords(why: string): void {
  expect(why).toContain(`rails.accept in ${policyPath(home)}`);
  expect(why).toContain("the wallet owner's to change");
  for (const banned of ['{', '`', 'agentpay ']) expect(why, banned).not.toContain(banned);
}

function heldWhy(answer: RefreshRailsAnswer): string {
  expect(answer.applied).toBe('held');
  return answer.applied === 'held' ? answer.why : '';
}

describe('what a fetched update adds, by how the wallet came by the key that signed it', () => {
  for (const keyOrigin of KEY_ORIGINS) {
    for (const addition of ADDITIONS) {
      const applies = addition.line === null || keyOrigin.vouched;
      it(`${addition.name}, under keys ${keyOrigin.name}: ${applies ? 'applies by itself' : 'held for the owner'}`, async () => {
        const { answer, path, v1, base } = await updateUnder(keyOrigin, (b) =>
          railsFile(b, 2, addition.edit),
        );
        const store = storeFor(keyOrigin, site(keyOrigin.origin).fetch);
        if (applies) {
          expect(answer).toMatchObject({ applied: 'updated', id: keyOrigin.id });
          expect(store.pinnedRails('solana')[0]?.payload.version).toBe(2);
          expect(store.listRails()[0]).not.toHaveProperty('pending');
          return;
        }
        const why = heldWhy(answer);
        const line = addition.line?.(base, keyOrigin.id) ?? '';
        expect(why).toContain(`version 2 of ${keyOrigin.id} on ${SOLANA_MAINNET}`);
        expect(why).toContain(`${keyOrigin.id}@2`);
        expect(why).toContain(line);
        ownersWords(why);
        // The pin stays; the update waits beside it, as status and rails list show it.
        expect(readFileSync(path, 'utf8')).toBe(v1);
        expect(store.listRails()[0]).toMatchObject({
          version: 1,
          pending: { version: 2, held: [line] },
        });
      });
    }
  }

  it('the held words name which keys would add it by themselves: a listed publisher may have its keys listed, a built-in only shipped', async () => {
    const program = ADDITIONS[1] as Addition;
    const [, , builtin, listed] = KEY_ORIGINS as [KeyOrigin, KeyOrigin, KeyOrigin, KeyOrigin];
    const asBuiltin = heldWhy(
      (await updateUnder(builtin, (b) => railsFile(b, 2, program.edit))).answer,
    );
    expect(asBuiltin).toContain(
      'signed by a key shipped with this wallet for make.fun, and none is shipped for it yet',
    );
    expect(asBuiltin).not.toContain('rails.publishers');
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home);
    const asListed = heldWhy(
      (await updateUnder(listed, (b) => railsFile(b, 2, program.edit))).answer,
    );
    expect(asListed).toContain(
      'signed by a key shipped with this wallet for pub.example or one the wallet owner lists for ' +
        'it under rails.publishers',
    );
    // The owner's step comes first, the explanation after.
    expect(asListed.indexOf('rails.accept')).toBeLessThan(asListed.indexOf('A program, an'));
  });

  it('a text, a program, an instruction and a fee payer in one version, under first-fetch keys: only the three wait, each named, and the owner accepting the version applies it all', async () => {
    const [, , firstFetch] = KEY_ORIGINS as [KeyOrigin, KeyOrigin, KeyOrigin];
    const { answer, base, web } = await updateUnder(firstFetch, (b) =>
      railsFile(b, 2, (p) => {
        for (const addition of ADDITIONS) addition.edit(p);
      }),
    );
    const lines = ADDITIONS.flatMap((a) => (a.line === null ? [] : [a.line(base, MAKEFUN)]));
    const why = heldWhy(answer);
    for (const line of lines) expect(why).toContain(line);
    expect(why).not.toContain('texts.entry-v9');
    expect(
      [...(storeFor(firstFetch, web.fetch).listRails()[0]?.pending?.held ?? [])].sort(),
    ).toEqual([...lines].sort());

    const entry = storeFor(firstFetch, web.fetch).listRails()[0]?.pending?.entry;
    expect(entry).toMatch(/^make\.fun@2#[0-9a-f]{64}$/);
    writeTrust({ accept: [entry] });
    const accepting = storeFor(firstFetch, web.fetch);
    expect(await accepting.refreshRails(MAKEFUN_ORIGIN, 'solana')).toMatchObject({
      applied: 'updated',
    });
    const [now] = accepting.pinnedRails('solana');
    expect(now?.payload.version).toBe(2);
    expect(now?.payload.programs.payout_vault?.id).toBe(NEW_PROGRAM);
    expect(now?.payload.fee_payers).toContain(NEW_PAYER);
    expect(accepting.listRails()[0]).not.toHaveProperty('pending');
  });
});

describe('the standing is read from the shipped list and the policy at each update', () => {
  const [, ownerListed, , listedFirstFetch] = KEY_ORIGINS as [
    KeyOrigin,
    KeyOrigin,
    KeyOrigin,
    KeyOrigin,
  ];
  const addProgram = (ADDITIONS[1] as Addition).edit;

  it('a pin written before this change (the envelope alone, no record beside it) reads as first fetch: a program it adds is held', async () => {
    writeTrust({ publishers: listedFirstFetch.publishers() });
    const base = listedPayload();
    const v1 = await railsFile(base, 1);
    // Exactly what an earlier agentpay left: the signed file as it came, owner-only.
    const path = pinnedAsEarlier(LISTED, v1);
    const web = site(LISTED_ORIGIN);
    web.serve(await railsFile(base, 2, addProgram));

    const why = heldWhy(
      await storeFor(listedFirstFetch, web.fetch).refreshRails(LISTED_ORIGIN, 'solana'),
    );
    expect(why).toContain(`programs.payout_vault added or changed ${learned(LISTED)}`);
    expect(readFileSync(path, 'utf8')).toBe(v1);

    // Once the owner lists that key, the same version applies at the next fetch.
    writeTrust({ publishers: ownerListed.publishers() });
    expect(
      await storeFor(ownerListed, web.fetch).refreshRails(LISTED_ORIGIN, 'solana'),
    ).toMatchObject({ applied: 'updated' });
    expect(storeFor(ownerListed, web.fetch).listRails()[0]).not.toHaveProperty('pending');
  });

  it('a key the owner no longer lists stands for nothing: the program waits again', async () => {
    const { web, base } = await updateUnder(ownerListed, (b) => railsFile(b, 2));
    writeTrust({ publishers: listedFirstFetch.publishers() });
    web.serve(await railsFile(base, 3, addProgram));
    const why = heldWhy(
      await storeFor(listedFirstFetch, web.fetch).refreshRails(LISTED_ORIGIN, 'solana'),
    );
    expect(why).toContain(`${LISTED}@3`);
    expect(why).toContain(`programs.payout_vault added or changed ${learned(LISTED)}`);
  });

  it('a key the owner lists for a built-in publisher is no listing: the policy refuses it, and the store reads none', async () => {
    // An injected trust carrying what the policy file refuses to hold: still no standing. Make.fun's
    // key was learned from its own file, under a release that ships none for it.
    const web = site(MAKEFUN_ORIGIN);
    const trust = () => ({
      publishers: [{ id: MAKEFUN, origin: MAKEFUN_ORIGIN, keys: [signer.address] }],
      accept: [],
      path: policyPath(home),
    });
    pinnedAsEarlier(MAKEFUN, await railsFile(EXAMPLE, 1));
    web.serve(await railsFile(EXAMPLE, 2, addProgram));
    const store = new RailsStore({ home, fetch: web.fetch, trust, builtins: SHIPS_NO_KEY() });
    const why = heldWhy(await store.refreshRails(MAKEFUN_ORIGIN, 'solana'));
    expect(why).toContain(`programs.payout_vault added or changed ${learned(MAKEFUN)}`);
  });
});
