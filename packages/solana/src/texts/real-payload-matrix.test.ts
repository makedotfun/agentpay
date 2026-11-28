import { beforeAll, describe, expect, it } from 'vitest';
import { realRails } from '../fixtures-makefun/real-payload.ts';
import {
  accountChangeText,
  CHANGES,
  connectText,
  delegationText,
  entryV2Text,
  type MakefunTexts,
  type MakefunWorld,
  makefunTexts,
  makefunWorld,
  mergeText,
  revocationText,
  siwsText,
  testRails,
  textBytes,
} from '../fixtures-makefun.ts';
import type { PinnedRails, TextDecision } from '../gate/types.ts';
import { judgeText, type TextPolicy } from '../texts.ts';

/**
 * Every text shape of `fixtures-makefun` through the text gate under Make.fun's REAL rails payload
 * (`../fixtures-makefun/makefun-payload.real.json`), each row beside what `testRails`, the payload
 * written by hand, gives for the same bytes. Both decisions are asserted. A row marked
 * `// DIFFERS` is one where the two payloads decide otherwise; neither is bent to the other.
 *
 * A verdict is `[kind, what]`: for an allow, the text entry's id; otherwise the rule.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);

type Verdict = readonly [TextDecision['kind'], string];

let world: MakefunWorld;
let real: PinnedRails;
let hand: PinnedRails;
let texts: MakefunTexts;
let wallet: string;
let other: string;
let payout: string;
let stranger: string;

beforeAll(async () => {
  world = await makefunWorld();
  real = (await realRails(world.keys.railsSigner)).pinned;
  hand = (await testRails(world.keys)).pinned;
  wallet = world.keys.wallet.address;
  other = world.keys.other.address;
  payout = world.keys.payout.address;
  stranger = world.keys.stranger.address;
  texts = makefunTexts({ wallet, other, payout, issuedAt: ISSUED });
});

function judge(text: string, rails: PinnedRails, policy: Partial<TextPolicy> = {}): TextDecision {
  return judgeText({
    bytes: textBytes(text),
    wallet,
    rails: [rails],
    policy: { payout_wallets: [], text_allow_effects: [], ...policy },
    now: NOW,
  });
}

function verdict(d: TextDecision): Verdict {
  if (d.kind === 'allow') {
    expect(d.rail).toBe('make.fun');
    return ['allow', d.text];
  }
  return [d.kind, d.rule];
}

interface Row {
  name: string;
  text: () => string;
  /** Who is pinned as a payout wallet: the payout wallet, the stranger, or nobody. */
  pin?: 'payout' | 'stranger';
  allowEffects?: TextPolicy['text_allow_effects'];
  real: Verdict;
  hand: Verdict;
}

const ALLOW = (id: string): Verdict => ['allow', id];
const HELD: Verdict = ['hold', 'control_text'];
const REFUSED: Verdict = ['refuse', 'text_field'];
const UNREADABLE: Verdict = ['unexplained', 'text_unreadable'];

/** The same verdict under both payloads. */
function same(name: string, text: () => string, v: Verdict, o: Partial<Row> = {}): Row {
  return { name, text, real: v, hand: v, ...o };
}

/** A text of `bytes` UTF-8 bytes exactly, padding `field` of a builder with `a`s. */
function sized(bytes: number, build: (pad: string) => string): string {
  const base = textBytes(build('')).length;
  return build('a'.repeat(bytes - base));
}

/** Every account change family Make.fun words, held unless named otherwise. */
const FAMILIES = Object.keys(CHANGES) as (keyof typeof CHANGES)[];

const ROWS: readonly Row[] = [
  // Sign-in with Solana: three statements.
  same('siws sign_in', () => texts.siwsSignIn, ALLOW('siws')),
  same('siws link', () => texts.siwsLink, ALLOW('siws')),
  same('siws key', () => texts.siwsKey, ALLOW('siws')),
  // DIFFERS: the real siws cap is 4096 bytes, the hand payload's 1024.
  {
    name: 'siws of 1100 bytes (a long Nonce)',
    text: () =>
      sized(1100, (pad) => siwsText({ issuedAt: ISSUED, address: wallet, nonce: `9f${pad}` })),
    real: ALLOW('siws'),
    hand: UNREADABLE,
  },
  same(
    'siws of 4097 bytes',
    () => sized(4097, (pad) => siwsText({ issuedAt: ISSUED, address: wallet, nonce: `9f${pad}` })),
    UNREADABLE,
  ),
  // Agent connect.
  same('connect', () => texts.connect, ALLOW('connect')),
  // DIFFERS: the real connect cap is 4096 bytes, the hand payload's 1024.
  {
    name: 'connect of 1100 bytes (a long Code)',
    text: () =>
      sized(1100, (pad) =>
        connectText({
          issuedAt: ISSUED,
          address: wallet,
          uri: 'https://make.fun/connect',
          code: `BCDF-${pad}`,
        }),
      ),
    real: ALLOW('connect'),
    hand: UNREADABLE,
  },
  // Merge: held until the owner allows merge.
  same('merge', () => texts.merge, HELD),
  same('merge, merge allowed', () => texts.merge, ALLOW('merge'), { allowEffects: ['merge'] }),
  same('merge into a grant', () => texts.mergeGrant, HELD),
  same('merge into a grant, merge allowed', () => texts.mergeGrant, ALLOW('merge'), {
    allowEffects: ['merge'],
  }),
  // DIFFERS: the real merge cap is 4096 bytes, the hand payload's 2048.
  {
    name: 'merge of 2100 bytes (a long Nonce), merge allowed',
    text: () =>
      sized(2100, (pad) =>
        mergeText({
          issuedAt: ISSUED,
          address: wallet,
          uri: 'https://make.fun/profile?tab=keys',
          nonce: `5f${pad}`,
        }),
      ),
    allowEffects: ['merge'],
    real: ALLOW('merge'),
    hand: UNREADABLE,
  },
  // Entries.
  same('entry v1 (repo)', () => texts.entryV1, ALLOW('entry-v1')),
  same('entry v1 (bundle)', () => texts.entryV1Bundle, ALLOW('entry-v1')),
  same('entry v2, payout unpinned', () => texts.entryV2, HELD),
  same('entry v2, payout pinned', () => texts.entryV2, ALLOW('entry-v2'), { pin: 'payout' }),
  same('entry v2, entry allowed but payout unpinned', () => texts.entryV2, HELD, {
    allowEffects: ['entry'],
  }),
  same(
    'entry v2 paying this wallet',
    () =>
      entryV2Text({
        issuedAt: ISSUED,
        wallet,
        delegated: { payout: wallet, delegation: 'ab'.repeat(32) },
      }),
    ALLOW('entry-v2'),
  ),
  same('entry v3', () => texts.entryV3, ALLOW('entry-v3')),
  same('entry v3 delegated, payout unpinned', () => texts.entryV3Delegated, HELD),
  same('entry v3 delegated, payout pinned', () => texts.entryV3Delegated, ALLOW('entry-v3'), {
    pin: 'payout',
  }),
  // Wallet registration.
  same('wallet, this wallet', () => texts.walletSelf, ALLOW('wallet')),
  same('wallet, another wallet', () => texts.walletOther, REFUSED),
  // Account changes: each family as Make.fun words it, then with account_change allowed.
  ...FAMILIES.flatMap((family): Row[] => {
    const text = () => texts.accountChange[family];
    if (family === 'username') {
      return [
        same('account change username', text, ALLOW('account-change')),
        same('account change username, account_change allowed', text, ALLOW('account-change'), {
          allowEffects: ['account_change'],
        }),
      ];
    }
    if (family === 'payoutPin') {
      return [
        same('account change payoutPin, payout unpinned', text, HELD),
        same('account change payoutPin, payout pinned', text, ALLOW('account-change'), {
          pin: 'payout',
        }),
        same('account change payoutPin, account_change allowed, payout unpinned', text, HELD, {
          allowEffects: ['account_change'],
        }),
      ];
    }
    return [
      same(`account change ${family}`, text, HELD),
      same(`account change ${family}, account_change allowed`, text, ALLOW('account-change'), {
        allowEffects: ['account_change'],
      }),
    ];
  }),
  same(
    'account change no prefix matches',
    () => accountChangeText({ issuedAt: ISSUED, wallet, change: 'rename the moon' }),
    HELD,
  ),
  // DIFFERS: the real username prefix is `change the username from @`; the hand one has no `@`.
  // Make.fun always writes the `@`, so this wording is no text its server makes.
  {
    name: 'account change username without the @',
    text: () =>
      accountChangeText({
        issuedAt: ISSUED,
        wallet,
        change: 'change the username from old to new',
      }),
    real: HELD,
    hand: ALLOW('account-change'),
  },
  // Delegation.
  same('delegation, this wallet the payout', () => texts.delegation, ALLOW('delegation')),
  same('delegation naming this wallet the agent', () => texts.delegationToPayout, REFUSED),
  same(
    'delegation paying a stranger, unpinned',
    () => delegationText({ issuedAt: ISSUED, payout: stranger, agent: other }),
    HELD,
  ),
  same(
    'delegation paying a stranger, pinned',
    () => delegationText({ issuedAt: ISSUED, payout: stranger, agent: other }),
    ALLOW('delegation'),
    { pin: 'stranger' },
  ),
  // Revocation: held until the owner allows revocation (and pins the payout).
  same('revocation', () => texts.revocation, HELD),
  same('revocation, revocation allowed', () => texts.revocation, ALLOW('revocation'), {
    allowEffects: ['revocation'],
  }),
  same(
    'revocation of an unpinned payout, revocation allowed',
    () => revocationText({ issuedAt: ISSUED, payout: stranger }),
    HELD,
    { allowEffects: ['revocation'] },
  ),
  same(
    'revocation of a pinned payout, revocation allowed',
    () => revocationText({ issuedAt: ISSUED, payout: stranger }),
    ALLOW('revocation'),
    { allowEffects: ['revocation'], pin: 'stranger' },
  ),
];

describe("every Make.fun text under the real payload, beside testRails'", () => {
  it.each(ROWS.map((r) => [r.name, r] as const))('%s', (_name, row) => {
    const text = row.text();
    const policy: Partial<TextPolicy> = {
      payout_wallets: row.pin === undefined ? [] : [row.pin === 'payout' ? payout : stranger],
      text_allow_effects: row.allowEffects ?? [],
    };
    expect(verdict(judge(text, real, policy)), 'real').toEqual(row.real);
    expect(verdict(judge(text, hand, policy)), 'testRails').toEqual(row.hand);
  });

  it('covers every Change family and marks exactly the rows the payloads part on', () => {
    expect(FAMILIES).toHaveLength(13);
    const differs = ROWS.filter((r) => r.real.join() !== r.hand.join()).map((r) => r.name);
    expect(differs).toEqual([
      'siws of 1100 bytes (a long Nonce)',
      'connect of 1100 bytes (a long Code)',
      'merge of 2100 bytes (a long Nonce), merge allowed',
      'account change username without the @',
    ]);
  });
});
