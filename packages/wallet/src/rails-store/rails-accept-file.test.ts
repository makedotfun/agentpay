import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_DEVNET, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  encodeRailsPayload,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { policyPath } from '../policy.ts';
import { RailsStore, type RefreshRailsAnswer } from '../rails-store.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';

/**
 * `rails.accept` accepts the file the owner saw. An entry names the file by its digest,
 * `<id>@<version>#<digest>` (the whole sha256 of the signed file as it came, 64 hex characters),
 * exactly as `status` prints it, and applies a file only when id, version and digest all match:
 * another file under that version (the same version on another cluster too) is held under an entry
 * of its own, whatever was listed before it came. An entry with no digest is refused by the
 * policy's schema, which names the form. Each home is a temp dir; the
 * only network is a stub site; the rails key is fresh, and each store is given a publisher list
 * that ships it for make.fun, so what agentpay itself ships for Make.fun never decides a case here.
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

const EXAMPLE: RailsPayload = JSON.parse(
  readFileSync(
    new URL('../../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
    'utf8',
  ),
);

const ID = 'make.fun';
const ORIGIN = 'https://make.fun';
/** Two mints that are not the chain's USDC: each a widening only the owner may accept. */
const MINT_A = throwawaySigner().address;
const MINT_B = throwawaySigner().address;
const heldMint = (mint: string) => `mints widened (${mint} is not the chain's USDC)`;

let root: string;
let home: string;
let signer: Signer;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rails-accept-'));
  home = join(root, 'home');
  mkdirSync(home);
  signer = throwawaySigner();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes `accept` as `rails.accept` in the policy file under `home`, as the owner would. */
function writeAccept(accept: string[]): void {
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, rails: { accept } }), { mode: 0o600 });
}

/** A stub make.fun serving one file, which a test changes as the publisher (or a thief) would. */
function site() {
  let served: string | undefined;
  return {
    serve(file: string) {
      served = file;
    },
    fetch: (async (url: string | URL | Request) => {
      const asked = new URL(String(url));
      if (asked.origin !== ORIGIN || asked.pathname !== RAILS_WELL_KNOWN_PATH || !served) {
        return new Response('', { status: 404 });
      }
      return new Response(served);
    }) as typeof fetch,
  };
}

/** Make.fun's example at `version` on `cluster`, changed by `edit`, signed by its rails key. */
async function railsFile(
  version: number,
  edit: (p: RailsPayload) => void = () => {},
  cluster: string = SOLANA_MAINNET,
): Promise<string> {
  const payload = structuredClone(EXAMPLE);
  payload.version = version;
  payload.cluster = cluster as RailsPayload['cluster'];
  edit(payload);
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), [signer]));
}

/**
 * A store over `home` as a fresh process holds one (one refetch per origin per process), under a
 * release that ships this test's rails key for make.fun.
 */
function store(web: ReturnType<typeof site>): RailsStore {
  return new RailsStore({ home, fetch: web.fetch, builtins: shippedWith(signer.address) });
}

function pendingPath(cluster: string = SOLANA_MAINNET): string {
  return join(home, 'rails', `${ID}.${cluster}.pending.json`);
}

/** The signed file kept as pending for `cluster`, as it came. */
function pendingFile(cluster: string = SOLANA_MAINNET): string {
  return JSON.parse(readFileSync(pendingPath(cluster), 'utf8')).file;
}

function heldWhy(answer: RefreshRailsAnswer): string {
  expect(answer.applied).toBe('held');
  return answer.applied === 'held' ? answer.why : '';
}

/** What a hold's words must be: the owner's field, no JSON, no command. */
function ownersWords(why: string): void {
  expect(why).toContain(`rails.accept in ${policyPath(home)}`);
  expect(why).toContain("the wallet owner's to change");
  for (const banned of ['{', '`', 'agentpay ']) expect(why, banned).not.toContain(banned);
}

/** Version 1 pinned from make.fun's origin, signed by the key the store's release ships for it. */
async function pinnedV1(web: ReturnType<typeof site>, cluster: string = SOLANA_MAINNET) {
  const v1 = await railsFile(1, () => {}, cluster);
  web.serve(v1);
  const pinned = await store(web).addRails(ORIGIN);
  expect(pinned).toMatchObject({ applied: 'pinned', cluster });
  return { v1, path: pinned.path };
}

/** The pending file `status` and `rails list` show beside the mainnet pin. */
function pendingNow(web: ReturnType<typeof site>) {
  return store(web).listRails('solana')[0]?.pending;
}

/** The entry that accepts `file`, computed here from the file as served: `<id>@2#<digest>`. */
function entryOf(file: string, version = 2): string {
  const digest = createHash('sha256').update(file, 'utf8').digest('hex');
  return `${ID}@${version}#${digest}`;
}

/** The pending file's own entry, as `status` and `rails list` print it. */
function shownEntry(web: ReturnType<typeof site>): string {
  const entry = pendingNow(web)?.entry;
  expect(entry).toMatch(/^make\.fun@2#[0-9a-f]{64}$/);
  return entry ?? '';
}

function versionPinned(web: ReturnType<typeof site>, chain = 'solana'): number | undefined {
  return store(web).pinnedRails(chain)[0]?.payload.version;
}

describe('an entry names the file it accepts by its digest', () => {
  it('a file swapped in under the same version before the entry is listed is never applied on the entry written for the file the owner read: status shows it with its own entry, and the entry still applies only the file it names', async () => {
    const web = site();
    const { v1, path } = await pinnedV1(web);
    const a = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    const b = await railsFile(2, (p) => p.mints.push(MINT_B as never));

    // A is held, and the owner reads A in status, with the entry that accepts it.
    web.serve(a);
    const heldA = heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(pendingNow(web)).toMatchObject({ held: [heldMint(MINT_A)], accept: 'none' });
    const forA = shownEntry(web);
    expect(forA).toBe(entryOf(a));
    expect(heldA).toContain(`listing ${forA} under rails.accept`);

    // Before the owner lists it, B arrives from the origin under the same version, unmarked.
    web.serve(b);
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(pendingFile()).toBe(b);

    // The owner lists the entry for A, the file read; B is what the wallet holds and fetches.
    writeAccept([forA]);
    const why = heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(readFileSync(path, 'utf8')).toBe(v1);
    expect(versionPinned(web)).toBe(1);
    expect(pendingFile()).toBe(b);
    const shown = pendingNow(web);
    const forB = entryOf(b);
    expect(forB).not.toBe(forA);
    expect(shown).toMatchObject({
      version: 2,
      held: [heldMint(MINT_B)],
      path: pendingPath(),
      entry: forB,
      accept: 'not_this_file',
    });
    expect(why).toContain(heldMint(MINT_B));
    expect(why).toContain(`listing ${forB} under rails.accept in ${policyPath(home)}`);
    expect(why).toContain(
      `${forA} is listed there, naming another version 2 file than this one, so the wallet holds ` +
        'this one in its place',
    );
    // One function words the hold's step and status's line, the owner's step first, and the
    // lines it holds after it.
    expect(why).toContain(shown?.accept_why ?? '?');
    expect(why.endsWith(`. The changes version 2 of ${ID} holds: ${heldMint(MINT_B)}`)).toBe(true);
    expect(why.indexOf(`listing ${forB}`)).toBeLessThan(why.indexOf(`${forA} is listed there`));
    ownersWords(why);

    // The entry for A still names A: served again, A is the file applied, and B never was.
    web.serve(a);
    expect(await store(web).refreshRails(ORIGIN, 'solana')).toMatchObject({ applied: 'updated' });
    const [now] = store(web).pinnedRails('solana');
    expect(now?.payload.version).toBe(2);
    expect(now?.payload.mints).toContain(MINT_A);
    expect(now?.payload.mints).not.toContain(MINT_B);
    expect(readFileSync(path, 'utf8')).toBe(a);
    expect(existsSync(pendingPath())).toBe(false);
  });

  it('the file held, read in status and listed by the entry status prints, applies at its next fetch', async () => {
    const web = site();
    const { path } = await pinnedV1(web);
    const a = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    web.serve(a);

    const why = heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    const entry = shownEntry(web);
    expect(entry).toBe(entryOf(pendingFile()));
    expect(why).toContain(
      `The wallet owner accepts it by listing ${entry} under rails.accept in ${policyPath(home)}, ` +
        "exactly as written here and in the wallet's status",
    );
    expect(why).toContain('the digest after its #');
    expect(why).toContain(pendingNow(web)?.accept_why ?? '?');
    expect(why.indexOf(pendingNow(web)?.accept_why ?? '?')).toBeLessThan(
      why.indexOf(heldMint(MINT_A)),
    );
    ownersWords(why);

    writeAccept([entry]);
    expect(pendingNow(web)?.accept).toBe('listed');
    expect(pendingNow(web)?.accept_why).toContain(
      'the wallet applies it the next time it fetches this file',
    );
    ownersWords(pendingNow(web)?.accept_why ?? '');
    expect(await store(web).refreshRails(ORIGIN, 'solana')).toMatchObject({ applied: 'updated' });
    expect(readFileSync(path, 'utf8')).toBe(a);
    expect(existsSync(pendingPath())).toBe(false);
    expect(store(web).listRails()[0]).not.toHaveProperty('pending');
  });

  it('an entry with no digest applies nothing: the policy is refused, naming the form status prints, and the pin stays', async () => {
    const web = site();
    const { v1, path } = await pinnedV1(web);
    web.serve(await railsFile(2, (p) => p.mints.push(MINT_A as never)));
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));

    writeAccept([`${ID}@2`]);
    const answer = await store(web).refreshRails(ORIGIN, 'solana');
    expect(answer.applied).toBe('no_rails');
    const why = answer.applied === 'no_rails' ? answer.why : '';
    expect(why).toContain('rails.accept.0: expected <rails id>@<version>#<digest>');
    expect(why).toContain("exactly as the wallet's status prints it beside a held rails update");
    expect(why).toContain('an entry without it accepts nothing');
    expect(why).not.toContain(`${ID}@2`);
    expect(readFileSync(path, 'utf8')).toBe(v1);
    let listed: unknown;
    try {
      store(web).listRails();
    } catch (error) {
      listed = error;
    }
    expect(listed).toMatchObject({ code: 'POLICY_INVALID' });
    expect(versionPinned(web)).toBe(1);
  });

  it('an entry with a wrong digest applies nothing, and the hold and status name the right one', async () => {
    const web = site();
    const { v1, path } = await pinnedV1(web);
    const a = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    const wrong = `${ID}@2#${'0'.repeat(64)}`;
    expect(entryOf(a)).not.toBe(wrong);
    writeAccept([wrong]);
    web.serve(a);

    const why = heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(readFileSync(path, 'utf8')).toBe(v1);
    expect(pendingNow(web)).toMatchObject({ entry: entryOf(a), accept: 'not_this_file' });
    expect(why).toContain(`listing ${entryOf(a)} under rails.accept`);
    expect(why).toContain(`${wrong} is listed there, naming another version 2 file`);
    expect(why).toContain(pendingNow(web)?.accept_why ?? '?');
    expect(why.indexOf(`${wrong} is listed there`)).toBeLessThan(why.indexOf(heldMint(MINT_A)));
    // Fetched again, still nothing: the digest is the file's, whatever the entry says.
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(versionPinned(web)).toBe(1);
  });

  it("two entries that agree in their first 16 digest characters and differ after are different entries: the second applies nothing to the first's file", async () => {
    const web = site();
    const { v1, path } = await pinnedV1(web);
    const a = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    web.serve(a);
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    const forA = shownEntry(web);
    // Whoever holds a pinned rails key chooses both files: 16 characters (64 bits) of agreement
    // costs about 2^32 hashes to find, so the whole sha256 is the entry, and a near miss is no match.
    const last = forA.at(-1) === '0' ? '1' : '0';
    const nearMiss = `${forA.slice(0, -1)}${last}`;
    expect(nearMiss.slice(0, nearMiss.indexOf('#') + 17)).toBe(
      forA.slice(0, forA.indexOf('#') + 17),
    );
    expect(nearMiss).not.toBe(forA);
    writeAccept([nearMiss]);

    const why = heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(readFileSync(path, 'utf8')).toBe(v1);
    expect(pendingNow(web)).toMatchObject({ entry: forA, accept: 'not_this_file' });
    expect(why).toContain(`${nearMiss} is listed there, naming another version 2 file`);
    writeAccept([forA]);
    expect(await store(web).refreshRails(ORIGIN, 'solana')).toMatchObject({ applied: 'updated' });
    expect(readFileSync(path, 'utf8')).toBe(a);
  });

  it('an entry naming a file before the wallet held it (its digest copied from the publisher) applies that file when it arrives, and no other', async () => {
    const web = site();
    const { path } = await pinnedV1(web);
    const a = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    const b = await railsFile(2, (p) => p.mints.push(MINT_B as never));
    writeAccept([entryOf(a)]);

    web.serve(b);
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    expect(versionPinned(web)).toBe(1);
    expect(pendingNow(web)).toMatchObject({ entry: entryOf(b), accept: 'not_this_file' });

    web.serve(a);
    expect(await store(web).refreshRails(ORIGIN, 'solana')).toMatchObject({ applied: 'updated' });
    expect(readFileSync(path, 'utf8')).toBe(a);
  });

  it('the same version on another cluster is another file with another entry: the mainnet entry applies nothing on devnet', async () => {
    const web = site();
    const mainnet = await pinnedV1(web, SOLANA_MAINNET);
    const devnet = await pinnedV1(web, SOLANA_DEVNET);
    const onMainnet = await railsFile(2, (p) => p.mints.push(MINT_A as never));
    const onDevnet = await railsFile(2, (p) => p.mints.push(MINT_A as never), SOLANA_DEVNET);

    web.serve(onMainnet);
    heldWhy(await store(web).refreshRails(ORIGIN, 'solana'));
    const forMainnet = shownEntry(web);
    writeAccept([forMainnet]);

    web.serve(onDevnet);
    const why = heldWhy(await store(web).refreshRails(ORIGIN, SOLANA_DEVNET));
    expect(why).toContain(`version 2 of ${ID} on ${SOLANA_DEVNET}`);
    expect(why).toContain(`${forMainnet} is listed there, naming another version 2 file`);
    expect(readFileSync(devnet.path, 'utf8')).toBe(devnet.v1);
    expect(pendingFile(SOLANA_DEVNET)).toBe(onDevnet);
    const onDev = store(web).listRails(SOLANA_DEVNET)[0]?.pending;
    expect(onDev).toMatchObject({ entry: entryOf(onDevnet), accept: 'not_this_file' });
    expect(onDev?.entry).not.toBe(forMainnet);
    expect(pendingFile(SOLANA_MAINNET)).toBe(onMainnet);
    expect(pendingNow(web)?.accept).toBe('listed');

    web.serve(onMainnet);
    expect(await store(web).refreshRails(ORIGIN, 'solana')).toMatchObject({ applied: 'updated' });
    expect(readFileSync(mainnet.path, 'utf8')).toBe(onMainnet);
    expect(existsSync(pendingPath(SOLANA_MAINNET))).toBe(false);
    expect(versionPinned(web, SOLANA_DEVNET)).toBe(1);
    expect(existsSync(pendingPath(SOLANA_DEVNET))).toBe(true);
  });
});
