import { beforeAll, describe, expect, it } from 'vitest';
import {
  type CaseContext,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  type GateCase,
  PROXY_RAILS_ID,
  proxyCases,
  X402_FIXTURE_ORIGIN,
} from '../fixtures.ts';
import {
  type MakefunTexts,
  type MakefunWorld,
  makefunTexts,
  makefunWorld,
  testRails,
  textBytes,
} from '../fixtures-makefun.ts';
import { type GateDecision, judgeText, judgeTransaction } from '../gate.ts';
import type { PinnedRails, Placed, TextDecision } from './types.ts';

/**
 * Where the gate placed a transaction, told to whoever listens (`onPlaced`), so a record of the
 * attempt can name its rail whatever the answer: once the fee payer names the rail, before that
 * rail's rules run, and again with the effects once they are decoded. It is told for a
 * transaction that ends allowed, refused inside its rail, held or expired, and never for one the
 * gate could not place. A listener changes no answer: each decision here is compared whole with
 * the same judging done without one.
 */

let keys: FixtureKeys;
let proxy: GateCase[];

beforeAll(async () => {
  keys = await fixtureKeys();
  proxy = await proxyCases({ keys });
});

function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`no case ${i}`);
  return v;
}

/** A case judged twice, once with a listener and once without, and what the listener was told. */
async function judgedWith(
  c: GateCase,
  change: Partial<CaseContext> = {},
): Promise<{ decision: GateDecision; plain: GateDecision; told: Placed[] }> {
  const told: Placed[] = [];
  const decision = await judgeTransaction({
    wire: c.wire,
    encoding: c.encoding,
    ...c.context,
    ...change,
    onPlaced: (placed) => void told.push(placed),
  });
  const plain = await judgeTransaction({
    wire: c.wire,
    encoding: c.encoding,
    ...c.context,
    ...change,
  });
  expect(decision).toEqual(plain);
  return { decision, plain, told };
}

describe('judgeTransaction tells where it placed a transaction', () => {
  it('an allowed x402 payment: its rail, then its effects, both the allow’s own', async () => {
    const { decision, told } = await judgedWith(at(proxy, 0));
    if (decision.kind !== 'allow') throw new Error(`got ${decision.kind}`);
    expect(told).toEqual([
      { rail: X402_FIXTURE_ORIGIN, railKind: 'x402' },
      { rail: X402_FIXTURE_ORIGIN, railKind: 'x402', effects: decision.effects },
    ]);
    expect(told.map(({ rail, railKind }) => ({ rail, railKind }))).toEqual([
      { rail: decision.rail, railKind: decision.railKind },
      { rail: decision.rail, railKind: decision.railKind },
    ]);
  });

  it('an allowed entry fee on a rails file: the rails id, rail kind rails', async () => {
    const { decision, told } = await judgedWith(at(proxy, 9));
    if (decision.kind !== 'allow') throw new Error(`got ${decision.kind}`);
    expect(told).toEqual([
      { rail: PROXY_RAILS_ID, railKind: 'rails' },
      { rail: PROXY_RAILS_ID, railKind: 'rails', effects: decision.effects },
    ]);
  });

  it('a refusal by a rule inside the rail, before any effect is read: the rail alone', async () => {
    const { decision, told } = await judgedWith(at(proxy, 2));
    expect(decision).toMatchObject({ kind: 'refuse', rule: 'wallet_role' });
    expect(told).toEqual([{ rail: X402_FIXTURE_ORIGIN, railKind: 'x402' }]);
  });

  it('a refusal after the effects were read: the rail and the effects', async () => {
    const c = at(proxy, 0);
    const { decision, told } = await judgedWith(c, { narrowing: { maxOut: 1n } });
    expect(decision).toMatchObject({ kind: 'refuse', rule: 'assertion_mismatch' });
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ rail: X402_FIXTURE_ORIGIN, railKind: 'x402' });
    expect(told[1]?.effects?.token_out).toEqual([
      expect.objectContaining({ mint: keys.mint, amount: 1_500_000n }),
    ]);
  });

  it('an unknown signer: refused inside the rail, the rail told', async () => {
    const { decision, told } = await judgedWith(at(proxy, 8));
    expect(decision).toMatchObject({ kind: 'refuse', rule: 'unknown_signer' });
    expect(told).toEqual([{ rail: X402_FIXTURE_ORIGIN, railKind: 'x402' }]);
  });

  it('a hold: its rail and the effects it was held with', async () => {
    const { decision, told } = await judgedWith(at(proxy, 10));
    expect(decision).toMatchObject({ kind: 'hold', rule: 'destination_needs_owner' });
    expect(told.map(({ rail, railKind }) => ({ rail, railKind }))).toEqual([
      { rail: PROXY_RAILS_ID, railKind: 'rails' },
      { rail: PROXY_RAILS_ID, railKind: 'rails' },
    ]);
    expect(told[1]?.effects?.fee_payer).toBe(keys.wallet);
  });

  it('an expired blockhash: its rail', async () => {
    const c = at(proxy, 0);
    const stale = fakeReader(await fixtureChain(keys));
    const { decision, told } = await judgedWith(c, { reader: stale });
    expect(decision).toMatchObject({ kind: 'expired', rule: 'expired' });
    expect(told[0]).toEqual({ rail: X402_FIXTURE_ORIGIN, railKind: 'x402' });
    expect(told.at(-1)?.effects).toBeDefined();
  });

  it('a transaction it could not place tells nothing', async () => {
    const undecodable = await judgedWith(at(proxy, 11));
    expect(undecodable.decision).toMatchObject({ kind: 'unexplained', rule: 'undecodable' });
    expect(undecodable.told).toEqual([]);

    const unresolved = await judgedWith(at(proxy, 7));
    expect(unresolved.decision).toMatchObject({ kind: 'unexplained', rule: 'lookups_unresolved' });
    expect(unresolved.told).toEqual([]);

    // The quote's origin unlisted: held for the owner before any rail is named.
    const c = at(proxy, 0);
    const policy = { ...c.context.policy, x402: { ...c.context.policy.x402, origins: [] } };
    const unlisted = await judgedWith(c, { policy });
    expect(unlisted.decision).toMatchObject({ kind: 'hold', rule: 'x402_origin_unlisted' });
    expect(unlisted.told).toEqual([]);

    // With no quote, a fee payer nothing pins.
    const { quote: _quote, ...unquoted } = c.context;
    const unpinned = await judgedWith({ ...c, context: unquoted }, { policy });
    expect(unpinned.decision).toMatchObject({ kind: 'refuse', rule: 'fee_payer_not_pinned' });
    expect(unpinned.told).toEqual([]);
  });

  it('a listener that throws, or answers a rejected promise, changes no decision', async () => {
    for (const c of [at(proxy, 0), at(proxy, 2), at(proxy, 10)]) {
      const plain = await judgeTransaction({ wire: c.wire, encoding: c.encoding, ...c.context });
      const thrown = await judgeTransaction({
        wire: c.wire,
        encoding: c.encoding,
        ...c.context,
        onPlaced: () => {
          throw new Error('the listener failed');
        },
      });
      expect(thrown).toEqual(plain);
      const rejected = await judgeTransaction({
        wire: c.wire,
        encoding: c.encoding,
        ...c.context,
        onPlaced: (() => Promise.reject(new Error('the listener failed'))) as () => void,
      });
      expect(rejected).toEqual(plain);
    }
  });
});

describe('judgeText tells the rails a text is placed on', () => {
  const ISSUED = '2026-11-23T04:15:00.000Z';
  const NOW = new Date(Date.parse(ISSUED) + 30_000);
  let world: MakefunWorld;
  let rails: PinnedRails;
  let texts: MakefunTexts;

  beforeAll(async () => {
    world = await makefunWorld();
    rails = (await testRails(world.keys)).pinned;
    texts = makefunTexts({
      wallet: world.keys.wallet.address,
      other: world.keys.other.address,
      payout: world.keys.payout.address,
      issuedAt: ISSUED,
    });
  });

  function judged(
    text: string,
    keepTrailingNewline?: boolean,
  ): { decision: TextDecision; told: { rail: string }[] } {
    const input = {
      bytes: textBytes(text),
      wallet: world.keys.wallet.address,
      rails: [rails],
      policy: { payout_wallets: [], text_allow_effects: [] },
      now: NOW,
      ...(keepTrailingNewline === undefined ? {} : { keepTrailingNewline }),
    };
    const told: { rail: string }[] = [];
    const decision = judgeText({ ...input, onPlaced: (placed) => void told.push(placed) });
    expect(decision).toEqual(judgeText(input));
    return { decision, told };
  }

  it('an allowed text, a held one, one refused by a field, one with a trailing newline', () => {
    const id = rails.payload.id;
    const allowed = judged(texts.entryV1);
    expect(allowed.decision).toMatchObject({ kind: 'allow', rail: id });
    expect(allowed.told).toEqual([{ rail: id }]);

    const held = judged(texts.merge);
    expect(held.decision).toMatchObject({ kind: 'hold', rule: 'control_text' });
    expect(held.told).toEqual([{ rail: id }]);

    const refused = judged(texts.walletOther);
    expect(refused.decision).toMatchObject({ kind: 'refuse', rule: 'text_field' });
    expect(refused.told).toEqual([{ rail: id }]);

    const newline = judged(`${texts.entryV1}\n`);
    expect(newline.decision).toMatchObject({ kind: 'usage', rule: 'trailing_newline' });
    expect(newline.told).toEqual([{ rail: id }]);
  });

  it('a text no pinned rails names tells nothing', () => {
    const { decision, told } = judged('hello there');
    expect(decision).toMatchObject({ kind: 'unexplained', rule: 'text_unrecognised' });
    expect(told).toEqual([]);
  });

  it('a listener that throws changes no decision', () => {
    const input = {
      bytes: textBytes(texts.walletOther),
      wallet: world.keys.wallet.address,
      rails: [rails],
      policy: { payout_wallets: [], text_allow_effects: [] },
      now: NOW,
    };
    const thrown = judgeText({
      ...input,
      onPlaced: () => {
        throw new Error('the listener failed');
      },
    });
    expect(thrown).toEqual(judgeText(input));
  });
});
