import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failure } from '@agentpay/solana/contract';
import {
  encodeRailsPayload,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  sealRails,
  serializeRailsEnvelope,
} from '@agentpay/solana/rails';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VaultEnvelope } from './envelope.ts';
import { retiredSignedNote } from './ops/retired.ts';
import { heldTransactionWhy } from './ops/sign-transaction.ts';
import { budgetField, type LoadedPolicy, OWNER_CHANGES, policyPath } from './policy.ts';
import {
  heldRailsWhy,
  RAILS_FETCHED_CAPS,
  RailsStore,
  type RefreshRailsAnswer,
  refusedRailsWhy,
} from './rails-store.ts';
import { shownNotes } from './socket.ts';
import { STAND_IN_ID, STAND_IN_ORIGIN, standInPolicy } from './test-support/makefun-stand-in.ts';
import type { Successor } from './vault.ts';

/**
 * The step leads. Every refusal, hold or note the signing side writes names its reader's step (the
 * policy file and its field, the `rails.accept` entry, whose file it is, the approval, the sweep
 * command) before any list whose size a peer, a fetched file or a transaction sets. Whatever cuts
 * such a message downstream keeps its start: a failure's `why` is cut at 8000 characters, a note
 * the signer daemon sends at 2048, a calling program at its own length. So each message here is
 * built at its limits (a rails update at every cap a fetched file may reach, a retired wallet's
 * note with 200 transfers of its own), and each step it names must start within the first 1,500
 * characters and survive both cuts whole.
 *
 * A new message is one row of `ROWS`: its name and a builder answering the message and its steps.
 * The rails key is fresh, the home a temp dir, and the only network a stub site: a local Make.fun
 * server the owner lists as standing in for make.fun, so its keys are learned from its own file
 * whatever key agentpay ships for Make.fun.
 */

/** Where every step must start. */
const STEP_WITHIN = 1_500;

interface Built {
  message: string;
  steps: string[];
}

interface Row {
  name: string;
  build: () => Promise<Built>;
}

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

/** A fresh address: 32 random bytes, no key behind it. */
function freshAddress(): string {
  return base58(randomBytes(32));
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

/** Make.fun's example payload as the stand-in serves it: its own id and origin. */
const EXAMPLE: RailsPayload = {
  ...JSON.parse(
    readFileSync(
      new URL('../../solana/src/rails/fixtures/makefun.example.payload.json', import.meta.url),
      'utf8',
    ),
  ),
  id: STAND_IN_ID,
  origins: [STAND_IN_ORIGIN],
};
const ORIGIN = STAND_IN_ORIGIN;

/** The `i`-th snake_case name of its kind, as long as a rails file's names may be (64). */
function longName(kind: string, i: number): string {
  return `${kind}${i}_`.padEnd(64, 'x');
}

/** `list` grown to `cap` entries with `more()`. */
function grown<T>(list: readonly T[], cap: number, more: () => T): T[] {
  return [...list, ...Array.from({ length: Math.max(0, cap - list.length) }, more)];
}

/**
 * `base` as version 2 with every list at the most a fetched file may hold: fee payers, cosigners,
 * mints and memo prefixes, the programs and every program's instructions, the accounts too; every
 * name at its longest. Each new program, instruction and fee payer
 * waits for the owner under keys learned from the file, and each new mint is not the chain's USDC.
 */
function atEveryCap(base: RailsPayload): RailsPayload {
  const p = structuredClone(base);
  p.version = 2;
  p.fee_payers = grown(p.fee_payers, RAILS_FETCHED_CAPS.feePayers, freshAddress) as never;
  p.cosigners = grown(p.cosigners, RAILS_FETCHED_CAPS.cosigners, freshAddress) as never;
  p.mints = grown(p.mints, RAILS_FETCHED_CAPS.mints, freshAddress) as never;
  let memo = 0;
  p.memo_prefixes = grown(p.memo_prefixes, RAILS_FETCHED_CAPS.memoPrefixes, () =>
    `make.fun memo ${memo++} `.padEnd(200, 'm'),
  );
  let account = 0;
  while (Object.keys(p.accounts).length < RAILS_FETCHED_CAPS.accounts) {
    p.accounts[longName('account', account++)] = freshAddress() as never;
  }
  Object.assign(p, everyProgram(p));
  Object.values(p.programs).forEach((each, i) => {
    let ix = 0;
    while (each.instructions.length < RAILS_FETCHED_CAPS.instructions) {
      each.instructions.push({
        name: longName('instruction', ix),
        discriminator: (i * 0x1000 + ix).toString(16).padStart(16, '0'),
      });
      ix++;
    }
  });
  return p;
}

/**
 * `base` with as many programs as a fetched file may hold, each new one with one instruction: the
 * pin an update grows, so that every instruction it adds is a line of its own.
 */
function everyProgram(base: RailsPayload): RailsPayload {
  const p = structuredClone(base);
  let program = 0;
  while (Object.keys(p.programs).length < RAILS_FETCHED_CAPS.programs) {
    p.programs[longName('program', program++)] = {
      id: freshAddress() as never,
      instructions: [{ name: 'first', discriminator: 'ffffffffffffffff' }],
    };
  }
  return p;
}

let root: string;
let home: string;
let signer: Signer;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-step-leads-'));
  signer = throwawaySigner();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function sealed(payload: RailsPayload): Promise<string> {
  return serializeRailsEnvelope(await sealRails(encodeRailsPayload(payload), [signer]));
}

/** The stand-in serving `file`. */
function siteServing(file: () => string): typeof fetch {
  return (async (url: string | URL | Request) => {
    const asked = new URL(String(url));
    if (asked.origin !== ORIGIN || asked.pathname !== RAILS_WELL_KNOWN_PATH) {
      return new Response('', { status: 404 });
    }
    return new Response(file());
  }) as typeof fetch;
}

/**
 * A fresh home whose policy lists the stand-in, with Make.fun's example pinned from it (its key
 * learned there), then the update at every cap made: answers the store and that update's file.
 */
async function pinnedWithUpdate(): Promise<{ store: () => RailsStore; next: string }> {
  home = mkdtempSync(join(root, 'home-'));
  mkdirSync(join(home, 'rails'), { recursive: true });
  writeFileSync(policyPath(home), JSON.stringify(standInPolicy()), { mode: 0o600 });
  const pinned = everyProgram(EXAMPLE);
  let served = await sealed(pinned);
  const store = () => new RailsStore({ home, fetch: siteServing(() => served), note: () => {} });
  expect(await store().addRails(ORIGIN)).toMatchObject({ applied: 'pinned' });
  const next = await sealed(atEveryCap(pinned));
  served = next;
  return { store, next };
}

/** The `rails.accept` entry the wallet itself names for the update it keeps. */
function entryShown(store: RailsStore): string {
  const entry = store.listRails('solana')[0]?.pending?.entry;
  expect(entry).toMatch(/^127\.0\.0\.1@2#[0-9a-f]{64}$/);
  return entry ?? '';
}

function heldWhy(answer: RefreshRailsAnswer): string {
  expect(answer.applied).toBe('held');
  return answer.applied === 'held' ? answer.why : '';
}

/** The update fetched again from the stand-in's own origin and held: the refetch's `why`. */
async function heldFetched(): Promise<Built & { entry: string; lines: string[] }> {
  const { store } = await pinnedWithUpdate();
  const message = heldWhy(await store().refreshRails(ORIGIN, 'solana'));
  const entry = entryShown(store());
  return {
    message,
    entry,
    lines: store().listRails('solana')[0]?.pending?.held ?? [],
    steps: [`listing ${entry} under rails.accept in ${policyPath(home)}`, OWNER_CHANGES],
  };
}

/** The gate's own words for a send to an address no pin names. */
function destinationHold(why: string) {
  return {
    kind: 'hold',
    rule: 'destination_needs_owner',
    why,
    intent: { counterparty: freshAddress() },
  } as unknown as Parameters<typeof heldTransactionWhy>[0];
}

/** A hold of a send to an address no pin names, with no operator budget, and the steps it names. */
function sendHold(): { hold: ReturnType<typeof destinationHold>; loaded: LoadedPolicy } {
  const hold = destinationHold(
    `every leg goes to a token account no pin names (${freshAddress()}): held for the wallet's ` +
      'owner, who can list its owner in send_to or payout_wallets, or approve it in a terminal',
  );
  const loaded = { path: policyPath(home), operator: null } as unknown as LoadedPolicy;
  return { hold, loaded };
}

const SEND_QUOTE = { kind: 'send' } as unknown as Parameters<typeof heldTransactionWhy>[2];
const APPROVAL = 'apr_0123456789abcdef';

/** The retired wallet and its successor, each name at its longest (64 characters). */
const RETIRED_NAME = 'r'.repeat(64);
const SUCCESSOR: Successor = {
  name: 's'.repeat(64),
  address: freshAddress(),
  at: '2026-11-24T12:00:00.000Z',
};

const ROWS: Row[] = [
  {
    name: 'a rails update fetched from its own origin at every cap, held for the owner',
    build: heldFetched,
  },
  {
    name: 'a rails update at every cap added from a path, held for the owner',
    async build() {
      const { store, next } = await pinnedWithUpdate();
      const file = join(root, `next-${Date.now()}.json`);
      writeFileSync(file, next);
      let message = '';
      try {
        await store().addRails(file);
      } catch (error) {
        message = (error as Error).message;
      }
      const entry = entryShown(store());
      return {
        message,
        steps: [`listing ${entry} under rails.accept in ${policyPath(home)}`, OWNER_CHANGES],
      };
    },
  },
  {
    name: 'a transaction the pinned rails cannot explain, the update at every cap held',
    async build() {
      const held = await heldFetched();
      return {
        message: heldRailsWhy('unexplained_instruction', [held.message]),
        steps: held.steps,
      };
    },
  },
  ...[undefined, APPROVAL].map(
    (approvalId): Row => ({
      name: `a signing hold with the held update's sentence added, ${
        approvalId === undefined ? 'no approval recorded' : 'its approval id said'
      }`,
      async build() {
        const held = await heldFetched();
        const { hold, loaded } = sendHold();
        const rails = heldRailsWhy(hold.rule, [held.message]);
        return {
          message: heldTransactionWhy(hold, loaded, SEND_QUOTE, approvalId, rails),
          steps: [
            `(in ${loaded.path})`,
            `${budgetField(loaded.path)} would open it too`,
            OWNER_CHANGES,
            ...(approvalId === undefined
              ? []
              : [`(approval ${approvalId}: the wallet's owner alone can grant it, in a terminal)`]),
            ...held.steps,
          ],
        };
      },
    }),
  ),
  {
    name: 'a signing hold with the refused rails sentence added, its approval id said',
    async build() {
      home = mkdtempSync(join(root, 'home-'));
      const { hold, loaded } = sendHold();
      const note =
        'the rails file make.fun serves now was refused for its format (3 problems), so version 1 ' +
        'pinned on solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp stays in use';
      return {
        message: heldTransactionWhy(
          hold,
          loaded,
          SEND_QUOTE,
          APPROVAL,
          refusedRailsWhy([note, note, note, note]),
        ),
        steps: [
          `(in ${loaded.path})`,
          OWNER_CHANGES,
          `(approval ${APPROVAL}: the wallet's owner alone can grant it, in a terminal)`,
        ],
      };
    },
  },
  {
    name: "a retired wallet's signed note with 200 transfers of its own and USDC waiting",
    async build() {
      const vault = {
        successorOf: (name: string) => (name === RETIRED_NAME ? SUCCESSOR : undefined),
      };
      const retired = {
        name: RETIRED_NAME,
        address: freshAddress(),
        retired: '2026-11-24T12:00:00.000Z',
      } as unknown as VaultEnvelope;
      const legs = Array.from({ length: 200 }, () => ({
        sends: `18446744073709551615 base units of ${freshAddress()}`,
        to: `${freshAddress()}, an address its owner listed in send_to`,
      }));
      const cameIn = Array.from(
        { length: 30 },
        () => `18446744073709551615 base units of ${freshAddress()}`,
      );
      return {
        message: retiredSignedNote(vault, retired, { cameIn, legs, stays: true }),
        steps: [
          `waits in it until the sweep moves it to its successor ${SUCCESSOR.name}`,
          `agentpay wallet rotate --wallet ${RETIRED_NAME} --sweep`,
        ],
      };
    },
  },
];

describe('the step leads, at every limit', () => {
  it.each(ROWS)(
    '$name',
    async ({ build }) => {
      const { message, steps } = await build();
      const answered = failure('rails_needs_owner', message).why;
      const [noted] = shownNotes([message]);
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) {
        const at = message.indexOf(step);
        expect(at, `${step} is said`).toBeGreaterThanOrEqual(0);
        expect(at, `${step} starts within ${STEP_WITHIN} of ${message.length}`).toBeLessThan(
          STEP_WITHIN,
        );
        expect(answered, `${step} survives the answer's cut`).toContain(step);
        expect(noted, `${step} survives the note's cut`).toContain(step);
      }
    },
    60_000,
  );

  // Two updates held in one answer, each at every cap: every update's step comes before the
  // first line either holds. The order is what is asserted here, not the mark: the second step
  // starts past the first one's, and a long home path moves it.
  it('two updates held in one answer: every step before the first held line', async () => {
    const held = [await heldFetched(), await heldFetched()];
    const message = heldRailsWhy(
      'unexplained_instruction',
      held.map((h) => h.message),
    );
    const lines = held.flatMap((h) => h.lines);
    expect(lines.length).toBeGreaterThan(0);
    const firstLine = Math.min(
      ...lines.map((line) => {
        const at = message.indexOf(line);
        expect(at, `${line} is said`).toBeGreaterThanOrEqual(0);
        return at;
      }),
    );
    for (const step of held.flatMap((h) => h.steps)) {
      // The last time it is said: two updates say the same owner's words.
      const at = message.lastIndexOf(step);
      expect(at, `${step} is said`).toBeGreaterThanOrEqual(0);
      expect(at, `${step} comes before the first held line`).toBeLessThan(firstLine);
    }
    // Each update's own entry, in the order the updates came.
    expect(message.indexOf(held[0]?.entry ?? '?')).toBeLessThan(
      message.indexOf(held[1]?.entry ?? '?'),
    );
  }, 60_000);
});
