import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeRailsPayload } from '../rails/envelope.ts';
import { prefixRule, RailsPayloadSchema } from '../rails/schema.ts';
import { makefunKeys, makefunRailsPayload } from './rails.ts';
import {
  loadRealPayload,
  MAKEFUN_TEST_KEY_ROLES,
  makefunTestKeySigner,
  REAL_PAYLOAD_FILE,
  realMakefunKeys,
  realPayloadBytes,
  realRails,
} from './real-payload.ts';

/**
 * The pin on `./makefun-payload.real.json`, Make.fun's real rails payload.
 *
 * Where it comes from: Make.fun's server builds it with its own code, the bytes it serves as its
 * rails file, for a fixed, production-shaped test configuration (https://make.fun, mainnet,
 * Circle's USDC, both programs, every text, Make.fun's published test keys for the house
 * addresses).
 *
 * How to refresh it, when Make.fun's payload changes (a text, a rule, a program, an instruction, a
 * fee payer, a co-signer or a memo prefix changed): replace the file with the bytes Make.fun's
 * server builds for the same configuration, byte for byte; move {@link REAL_PAYLOAD_SHA256} and
 * {@link REAL_PAYLOAD_LENGTH} to the new file's sha256 and length in bytes; then rerun the two
 * real-payload matrices (`../texts/real-payload-matrix.test.ts`, `../gate/real-payload-matrix.test.ts`)
 * and move each row that changed, with its `// DIFFERS` mark. Never edit the copy by hand.
 */
const REAL_PAYLOAD_SHA256 = 'd3ba88fb49e2f82ab703d7937f1fd3f71fe0a21bd2098e385b268725a0e492e9';
const REAL_PAYLOAD_LENGTH = 7593;

describe(`${REAL_PAYLOAD_FILE}: Make.fun's real rails payload`, () => {
  it('is the pinned bytes: its sha256 and length', () => {
    const bytes = realPayloadBytes();
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(REAL_PAYLOAD_SHA256);
    expect(bytes.length).toBe(REAL_PAYLOAD_LENGTH);
  });

  it('the rails schema takes it, and it is laid out as encodeRailsPayload lays it out', () => {
    const bytes = realPayloadBytes();
    const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const parsed = RailsPayloadSchema.safeParse(json);
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true);
    const payload = loadRealPayload(bytes);
    expect(Buffer.from(encodeRailsPayload(payload)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("is outside Biome's files, so no formatter rewrites it", () => {
    // A formatter must never touch a byte-pinned copy: Biome would lay the JSON out its own way
    // (short arrays on one line), the bytes would no longer be Make.fun's, and the pin above would
    // break. The repository's biome.json lists the copy as an exclusion under `files.includes`.
    const config = JSON.parse(
      readFileSync(new URL('../../../../biome.json', import.meta.url), 'utf8'),
    ) as { files?: { includes?: string[] } };
    expect(config.files?.includes).toContain(
      `!packages/solana/src/fixtures-makefun/${REAL_PAYLOAD_FILE}`,
    );
  });

  it('a payload the schema refuses is refused by name', () => {
    const bad = new TextEncoder().encode(
      new TextDecoder().decode(realPayloadBytes()).replace('"v": 1', '"v": 2'),
    );
    expect(() => loadRealPayload(bad)).toThrow(/does not match the rails schema: v:/);
  });

  it('is make.fun on mainnet in USDC, version 1, with ten texts and two programs', () => {
    const p = loadRealPayload();
    expect(p).toMatchObject({
      v: 1,
      id: 'make.fun',
      version: 1,
      issued_at: '2026-11-24T00:00:00.000Z',
      cluster: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      origins: ['https://make.fun'],
      mints: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
      memo_prefixes: ['make.fun entry fee '],
    });
    expect(p.texts.map((t) => t.id)).toEqual([
      'siws',
      'connect',
      'merge',
      'entry-v1',
      'entry-v2',
      'entry-v3',
      'wallet',
      'account-change',
      'delegation',
      'revocation',
    ]);
    expect(p.programs.prize_escrow?.instructions.map((i) => i.name)).toEqual([
      'claim',
      'request_claim',
      'challenge_commit',
      'challenge_reveal',
      'attest',
      'submit_proposal',
      'submit_proposal_early_close',
      'close_proposal',
    ]);
    expect(p.programs.side_market?.instructions.map((i) => i.name)).toEqual([
      'trade',
      'open_ticket',
    ]);
  });

  it("names Make.fun's test keys as its house addresses, each the key of its published seed", async () => {
    const p = loadRealPayload();
    const [prize, fund, curator, compliance, operator] = await Promise.all(
      MAKEFUN_TEST_KEY_ROLES.map(async (role) => (await makefunTestKeySigner(role)).address),
    );
    expect(p.fee_payers).toEqual([prize, curator, operator]);
    expect(p.cosigners).toEqual([compliance, curator, operator]);
    expect(p.accounts).toEqual({ fund, prize_wallet: prize });
  });
});

describe('realMakefunKeys and realRails', () => {
  it('puts the test keys in the house roles, the prize wallet also the house fee payer', async () => {
    const k = await realMakefunKeys();
    const p = loadRealPayload();
    expect(k.houseFeePayer).toBe(k.prizeWallet);
    expect([k.prizeWallet.address, k.curator.address, k.operator.address]).toEqual(p.fee_payers);
    expect([k.compliance.address, k.curator.address, k.operator.address]).toEqual(p.cosigners);
    expect(k.fund.address).toBe(p.accounts.fund);
    const houses = new Set(p.fee_payers.concat(p.cosigners, Object.values(p.accounts)));
    for (const fresh of [k.wallet, k.other, k.payout, k.stranger, k.creator, k.sponsor]) {
      expect(houses.has(fresh.address)).toBe(false);
    }
  });

  it('seals the exact bytes; the envelope opens to the real payload under its signer', async () => {
    const k = await realMakefunKeys();
    const rails = await realRails(k.railsSigner);
    expect(Buffer.from(rails.payloadBytes).equals(Buffer.from(realPayloadBytes()))).toBe(true);
    expect(rails.pinned).toEqual({ payload: loadRealPayload(), signers: [k.railsSigner.address] });
  });

  it('a derived variant is re-encoded from the real payload', async () => {
    const rails = await realRails(undefined, (p) => ({ ...p, fee_payers: [] }));
    expect(rails.payload.fee_payers).toEqual([]);
    expect(rails.payload.texts).toEqual(loadRealPayload().texts);
  });
});

describe("where the real payload and testRails' hand-written payload part", () => {
  // Every field the two payloads hold differently, beside the house addresses (fresh keys there).
  it('lists the differences', async () => {
    const real = loadRealPayload();
    const hand = makefunRailsPayload(await makefunKeys());
    // The memo prefixes are the same: the entry fee quote's alone (Make.fun lists no `entry-fee:`,
    // the memo of a house send no wallet signs).
    expect(real.memo_prefixes).toEqual(hand.memo_prefixes);
    const names = (p: typeof real) => p.programs.prize_escrow?.instructions.map((i) => i.name);
    expect(names(real)?.filter((n) => !names(hand)?.includes(n))).toEqual([
      'challenge_commit',
      'challenge_reveal',
      'attest',
      'submit_proposal_early_close',
    ]);
    expect(real.programs.side_market).toEqual(hand.programs.side_market);
    expect(real.programs.prize_escrow?.id).toBe(hand.programs.prize_escrow?.id);
    // The hand payload lists a house fee payer apart from the prize wallet; Make.fun's is the
    // prize wallet itself.
    expect(hand.fee_payers).toHaveLength(4);
    expect(real.fee_payers).toHaveLength(3);
    const caps = (p: typeof real) => Object.fromEntries(p.texts.map((t) => [t.id, t.max_bytes]));
    expect(caps(real)).toMatchObject({ siws: 4096, connect: 4096, merge: 4096 });
    expect(caps(hand)).toMatchObject({ siws: 1024, connect: 1024, merge: 2048 });
    const rest = (p: typeof real) =>
      Object.fromEntries(
        p.texts
          .filter((t) => !['siws', 'connect', 'merge'].includes(t.id))
          .map((t) => [t.id, t.max_bytes]),
      );
    expect(rest(real)).toEqual(rest(hand));
    const change = (p: typeof real) =>
      p.texts.find((t) => t.id === 'account-change')?.fields.Change;
    expect(change(real)).toEqual({
      by_prefix: [
        prefixRule('change the username from @', 'allow'),
        prefixRule("pin this account's rewards to the wallet ", 'payout_after_prefix'),
        prefixRule("clear this account's payout pin to the wallet ", 'hold'),
      ],
    });
    const handChange = change(hand);
    expect(typeof handChange === 'object' && handChange.by_prefix.length).toBe(18);
    // Every text but the account change's rule and the three caps is the same entry.
    const strip = (p: typeof real) =>
      p.texts.map(({ max_bytes: _m, ...t }) =>
        t.id === 'account-change' ? { ...t, fields: { ...t.fields, Change: null } } : t,
      );
    expect(strip(real)).toEqual(strip(hand));
  });
});
