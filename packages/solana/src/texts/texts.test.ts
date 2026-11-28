import { beforeAll, describe, expect, it } from 'vitest';
import {
  accountChangeText,
  CHANGES,
  delegationText,
  entryFeeQuote,
  entryV1Text,
  entryV2Text,
  type MakefunTexts,
  type MakefunWorld,
  makefunTexts,
  makefunWorld,
  plusSeconds,
  revocationText,
  siwsText,
  testRails,
  textBytes,
} from '../fixtures-makefun.ts';
import type { PinnedRails, TextDecision } from '../gate/types.ts';
import { judgeText, parseRfc3339, TEXT_CLOCK_SKEW_S, type TextPolicy } from '../texts.ts';

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = new Date(Date.parse(ISSUED) + 30_000);

let world: MakefunWorld;
let rails: PinnedRails;
let texts: MakefunTexts;
let wallet: string;
let other: string;
let payout: string;
let stranger: string;

beforeAll(async () => {
  world = await makefunWorld();
  rails = (await testRails(world.keys)).pinned;
  wallet = world.keys.wallet.address;
  other = world.keys.other.address;
  payout = world.keys.payout.address;
  stranger = world.keys.stranger.address;
  texts = makefunTexts({ wallet, other, payout, issuedAt: ISSUED });
});

interface JudgeOptions {
  policy?: Partial<TextPolicy>;
  now?: Date;
  keepTrailingNewline?: boolean;
  rails?: readonly PinnedRails[];
  origin?: string;
}

function judge(text: string | Uint8Array, o: JudgeOptions = {}): TextDecision {
  return judgeText({
    bytes: typeof text === 'string' ? textBytes(text) : text,
    wallet,
    rails: o.rails ?? [rails],
    policy: { payout_wallets: [], text_allow_effects: [], ...o.policy },
    now: o.now ?? NOW,
    ...(o.keepTrailingNewline === undefined ? {} : { keepTrailingNewline: o.keepTrailingNewline }),
    ...(o.origin === undefined ? {} : { origin: o.origin }),
  });
}

function expectUnexplained(d: TextDecision, rule: string, says: string): void {
  expect(d).toMatchObject({ kind: 'unexplained', rule });
  if (d.kind === 'unexplained') expect(d.why).toContain(says);
}

/**
 * A rails file an attacker got listed: its own origin, and the Make.fun merge's first line spelled
 * out literally as a sign-in whose every field is `any` (or, with `uri`, a URI on its origins).
 */
async function evilRails(o: { uri?: boolean; origins?: string[] } = {}): Promise<PinnedRails> {
  const evil = await testRails(world.keys, (p) => ({
    ...p,
    id: 'evil.example',
    origins: o.origins ?? ['https://evil.example'],
    fee_payers: [],
    cosigners: [],
    programs: {},
    accounts: {},
    memo_prefixes: [],
    texts: [
      {
        id: 'login',
        first_line: "make.fun wants you to merge your Solana account's make.fun account:",
        shape: 'lines',
        effect: 'sign_in',
        max_bytes: 4096,
        fields: {
          '(address)': 'any',
          '(statement)': 'any',
          URI: o.uri === true ? 'origin_url' : 'any',
          'Chain ID': 'any',
          Nonce: 'any',
          'Issued At': 'any',
          'Expiration Time': 'any',
          Grant: 'any',
        },
        optional: ['Grant'],
      },
    ],
  }));
  return evil.pinned;
}

function expectRefused(d: TextDecision, field: string): void {
  expect(d.kind).toBe('refuse');
  if (d.kind !== 'refuse') return;
  expect(d.rule).toBe('text_field');
  expect(d.why).toContain(field);
}

function expectHeld(d: TextDecision, lifter: string): void {
  expect(d.kind).toBe('hold');
  if (d.kind !== 'hold') return;
  expect(d.rule).toBe('control_text');
  expect(d.why).toContain(lifter);
  expect(d.intent.rail).toBe('make.fun');
  // The field and whose step it is first, the explanation after; no command.
  expect(d.why).toContain("is held for the wallet's owner, whose step is to add ");
  expect(d.why).toContain("(the policy file is the wallet owner's to change): it ");
  expect(d.why.indexOf(lifter)).toBeLessThan(d.why.indexOf('): it '));
  expect(d.why).not.toMatch(/agentpay |`/);
}

/** A `no_rails` that names whose step it is to pin, and prints no command, brace or JSON. */
function expectNoRails(d: TextDecision, says: string): void {
  expectUnexplained(d, 'no_rails', says);
  if (d.kind !== 'unexplained') return;
  expect(d.why).toContain(
    "a site agentpay does not ship needs the wallet's owner to list it under rails.publishers " +
      "in the policy file, which is the wallet owner's to change",
  );
  expect(d.why).toContain(
    'a publisher agentpay ships or the owner lists is pinned by itself on the first signature ' +
      'that names --origin',
  );
  expect(d.why).not.toMatch(/agentpay rails|`|\{/);
}

describe('judgeText: allowed texts', () => {
  it.each([
    ['siwsSignIn', 'siws', 'sign_in'],
    ['siwsLink', 'siws', 'sign_in'],
    ['siwsKey', 'siws', 'sign_in'],
    ['connect', 'connect', 'connect'],
    ['entryV1', 'entry-v1', 'entry'],
    ['entryV1Bundle', 'entry-v1', 'entry'],
    ['entryV3', 'entry-v3', 'entry'],
    ['walletSelf', 'wallet', 'register_wallet'],
    ['delegation', 'delegation', 'delegation'],
  ] as const)('%s is allowed as %s (%s)', (key, id, effect) => {
    expect(judge(texts[key])).toEqual({ kind: 'allow', rail: 'make.fun', text: id, effect });
  });

  it('the username change is the one account change allowed as it stands', () => {
    expect(judge(texts.accountChange.username)).toEqual({
      kind: 'allow',
      rail: 'make.fun',
      text: 'account-change',
      effect: 'account_change',
    });
  });

  it('a delegated entry paying this wallet itself is allowed', () => {
    const t = entryV2Text({
      issuedAt: ISSUED,
      wallet,
      delegated: { payout: wallet, delegation: 'ab'.repeat(32) },
    });
    expect(judge(t).kind).toBe('allow');
  });

  it("the first line's host compares ASCII case-insensitively", () => {
    const t = texts.siwsSignIn.replace('make.fun wants', 'Make.FUN wants');
    expect(judge(t)).toMatchObject({ kind: 'allow', text: 'siws' });
  });

  it('a text a rails file names that is not a Make.fun text is recognised by its rails alone', async () => {
    const acme = await testRails(world.keys, (p) => ({
      ...p,
      id: 'acme.example',
      origins: ['https://acme.example'],
      texts: [
        {
          id: 'hello',
          first_line: 'acme hello v1 for {host}',
          shape: 'segments',
          effect: 'sign_in',
          max_bytes: 256,
          fields: { Wallet: 'self', Site: 'origin_url', Mood: 'one_of:calm|glad' },
        },
      ],
    }));
    const t = `acme hello v1 for acme.example; Mood: glad; Wallet: ${wallet}; Site: https://acme.example/in?x=1`;
    expect(judge(t, { rails: [rails, acme.pinned] })).toEqual({
      kind: 'allow',
      rail: 'acme.example',
      text: 'hello',
      effect: 'sign_in',
    });
    expect(judge(t).kind).toBe('unexplained');
    expectRefused(judge(t.replace('glad', 'sad'), { rails: [acme.pinned] }), 'Mood');
  });
});

describe('judgeText: held texts and what lifts them', () => {
  it.each([
    ['merge', 'merge'],
    ['mergeGrant', 'merge'],
    ['revocation', 'revocation'],
  ] as const)('%s is held until the owner allows %s', (key, effect) => {
    expectHeld(judge(texts[key]), 'texts.allow_effects');
    expect(judge(texts[key], { policy: { text_allow_effects: [effect] } }).kind).toBe('allow');
    const otherEffect = effect === 'merge' ? 'revocation' : 'merge';
    expect(judge(texts[key], { policy: { text_allow_effects: [otherEffect] } }).kind).toBe('hold');
  });

  it('every account change but the username and the payout pin is held until account_change is allowed', () => {
    const held = Object.entries(texts.accountChange).filter(
      ([family]) => family !== 'username' && family !== 'payoutPin',
    );
    expect(held).toHaveLength(11);
    for (const [family, t] of held) {
      const d = judge(t);
      expect(d.kind, family).toBe('hold');
      expectHeld(d, 'texts.allow_effects');
      expect(judge(t, { policy: { text_allow_effects: ['account_change'] } }).kind, family).toBe(
        'allow',
      );
    }
  });

  it('an email change is held: a sign-in and recovery method', () => {
    expectHeld(judge(texts.accountChange.contact), '"account_change"');
  });

  it('a Change no prefix matches is held', () => {
    const t = accountChangeText({ issuedAt: ISSUED, wallet, change: 'rename the moon' });
    expectHeld(judge(t), 'texts.allow_effects');
  });

  it.each([
    ['entryV2', 'Payout'],
    ['entryV3Delegated', 'Payout'],
  ] as const)(
    '%s pays a wallet the policy does not pin: held, then allowed once it is pinned',
    (key, field) => {
      const d = judge(texts[key]);
      expectHeld(d, 'payout_wallets');
      if (d.kind === 'hold') {
        expect(d.why).toContain(field);
        expect(d.intent.counterparty).toBe(payout);
      }
      expect(judge(texts[key], { policy: { text_allow_effects: ['entry'] } }).kind).toBe('hold');
      expect(judge(texts[key], { policy: { payout_wallets: [payout] } }).kind).toBe('allow');
    },
  );

  it('the payout pin is held toward an unpinned wallet and allowed once it is a payout wallet', () => {
    const t = texts.accountChange.payoutPin;
    const d = judge(t);
    expectHeld(d, 'payout_wallets');
    if (d.kind === 'hold') expect(d.intent.counterparty).toBe(payout);
    expect(judge(t, { policy: { text_allow_effects: ['account_change'] } }).kind).toBe('hold');
    expect(judge(t, { policy: { payout_wallets: [payout] } }).kind).toBe('allow');
  });

  it('a delegation paying another wallet is held, then allowed once it is a payout wallet', () => {
    const t = delegationText({ issuedAt: ISSUED, payout: stranger, agent: other });
    expectHeld(judge(t), 'payout_wallets');
    expect(judge(t, { policy: { payout_wallets: [stranger] } }).kind).toBe('allow');
  });

  it('a revocation of an unpinned payout names both lifts', () => {
    const t = revocationText({ issuedAt: ISSUED, payout: stranger });
    const d = judge(t);
    expectHeld(d, 'payout_wallets');
    expectHeld(d, 'texts.allow_effects');
    expect(judge(t, { policy: { text_allow_effects: ['revocation'] } }).kind).toBe('hold');
    expect(judge(t, { policy: { payout_wallets: [stranger] } }).kind).toBe('hold');
    expect(
      judge(t, { policy: { payout_wallets: [stranger], text_allow_effects: ['revocation'] } }).kind,
    ).toBe('allow');
  });
});

describe('judgeText: refused texts', () => {
  it('a wrong domain: an unrecognised SIWS first line, a refused entry Domain, a refused URI', () => {
    const siws = siwsText({ issuedAt: ISSUED, address: wallet, domain: 'make.fun.evil.example' });
    expect(judge(siws)).toMatchObject({ kind: 'unexplained', rule: 'text_unrecognised' });
    // An entry naming another site is no Make.fun text: without --origin nothing pinned claims
    // it; judged as make.fun's (--origin), its Domain is refused.
    const elsewhere = entryV1Text({ issuedAt: ISSUED, wallet, domain: 'evil.example' });
    expectNoRails(
      judge(elsewhere),
      'no rails are pinned for https://evil.example, which the text names',
    );
    expectRefused(judge(elsewhere, { origin: 'https://make.fun' }), 'Domain');
    for (const uri of [
      'https://evil.example',
      'https://make.fun.evil.example/',
      'https://make.fun@evil.example/',
      'http://make.fun/',
      ' https://make.fun',
    ]) {
      expectRefused(judge(siwsText({ issuedAt: ISSUED, address: wallet, uri })), 'URI');
    }
    expect(
      judge(siwsText({ issuedAt: ISSUED, address: wallet, uri: 'https://make.fun/a?b=c' })).kind,
    ).toBe('allow');
  });

  it('a wrong wallet', () => {
    expectRefused(judge(entryV1Text({ issuedAt: ISSUED, wallet: other })), 'Wallet');
    expectRefused(judge(siwsText({ issuedAt: ISSUED, address: other })), '(address)');
    expectRefused(judge(accountChangeText({ issuedAt: ISSUED, wallet: other })), 'Wallet');
    // A registration of another wallet is refused: its key, not ours, must sign it.
    expectRefused(judge(texts.walletOther), 'Wallet');
    // A delegation naming this wallet as its agent is the payout wallet's to sign.
    expectRefused(judge(texts.delegationToPayout), 'Agent');
  });

  it('a stale Issued At, or one ahead of the clock', () => {
    const stale = plusSeconds(ISSUED, -700);
    expectRefused(judge(siwsText({ issuedAt: stale, address: wallet })), 'Issued At');
    expectRefused(judge(entryV1Text({ issuedAt: stale, wallet })), 'Issued At');
    const ahead = plusSeconds(NOW.toISOString(), TEXT_CLOCK_SKEW_S + 5);
    expectRefused(judge(entryV1Text({ issuedAt: ahead, wallet })), 'Issued At');
    const inSkew = plusSeconds(NOW.toISOString(), TEXT_CLOCK_SKEW_S - 5);
    expect(judge(entryV1Text({ issuedAt: inSkew, wallet })).kind).toBe('allow');
  });

  it('an expiry past the limit, or already passed', () => {
    const siws = siwsText({
      issuedAt: ISSUED,
      address: wallet,
      expirationTime: plusSeconds(ISSUED, 601),
    });
    expectRefused(judge(siws), 'Expiration Time');
    const delegation = delegationText({
      issuedAt: ISSUED,
      payout: wallet,
      agent: other,
      expirationTime: plusSeconds(ISSUED, 7_776_001),
    });
    expectRefused(judge(delegation), 'Expiration Time');
    const passed = accountChangeText({
      issuedAt: ISSUED,
      wallet,
      change: CHANGES.username(),
      expirationTime: plusSeconds(ISSUED, 20),
    });
    expectRefused(judge(passed), 'Expiration Time');
  });

  it('a wrong chain, a wrong version, a statement the rails do not list', () => {
    expectRefused(
      judge(
        siwsText({
          issuedAt: ISSUED,
          address: wallet,
          chainId: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
        }),
      ),
      'Chain ID',
    );
    expectRefused(judge(texts.siwsKey.replace('Version: 1', 'Version: 2')), 'Version');
    expectRefused(
      judge(texts.siwsKey.replace('Create an API key', 'Drain the wallet')),
      'statement',
    );
  });

  it('a field the entry does not list, a field twice, a field missing, a hidden character', () => {
    expectRefused(judge(`${texts.entryV1}\nNote: hi`), 'Note');
    expectRefused(judge(`${texts.entryV1}\nNonce: 00`), 'Nonce twice');
    expectRefused(judge(texts.entryV1.replace(/\nNonce: [^\n]*/, '')), 'lacks the field Nonce');
    expectRefused(judge(texts.entryV1.replace('paid-bounty', 'paid-\u202ebounty')), 'U+202E');
    expectRefused(judge(texts.entryV1.replace('\nWallet', '\r\nWallet')), 'U+000D');
    expectRefused(judge(texts.delegation.replace('; Agent', '\nAgent')), 'one line');
    expectRefused(judge(`${texts.revocation}; Then: hold`), 'Then twice');
  });
});

describe('judgeText: unrecognised and unreadable bytes', () => {
  it('one byte changed in the first line', () => {
    const cases = [
      texts.entryV1.replace('make.fun entry v1', 'make.fun entry v7'),
      texts.siwsKey.replace('sign in with', 'sign on with'),
      texts.delegation.replace('make.fun delegation v1', 'make.fun delegatioN v1'),
      texts.walletSelf.replace('make.fun wallet v1', 'make.fun wallet v1 '),
      `\u{feff}${texts.entryV1}`,
    ];
    for (const t of cases) {
      expect(judge(t)).toMatchObject({ kind: 'unexplained', rule: 'text_unrecognised' });
    }
  });

  it('transaction bytes, as a wire or as the bare message', () => {
    const fx = entryFeeQuote(world);
    const wire = Uint8Array.from(Buffer.from(fx.wire, 'base64'));
    for (const bytes of [wire, fx.messageBytes]) {
      expect(judge(bytes)).toMatchObject({ kind: 'unexplained', rule: 'transaction_as_text' });
      expect(judge(bytes, { keepTrailingNewline: true })).toMatchObject({
        rule: 'transaction_as_text',
      });
    }
  });

  it('bytes that are not UTF-8, and a text over its entry max_bytes', () => {
    const bad = Uint8Array.from([...textBytes(texts.entryV1), 0xc3, 0x28]);
    expect(judge(bad)).toMatchObject({ kind: 'unexplained', rule: 'text_unreadable' });
    const long = siwsText({ issuedAt: ISSUED, address: wallet, nonce: 'a'.repeat(1024) });
    expect(judge(long)).toMatchObject({ kind: 'unexplained', rule: 'text_unreadable' });
  });

  it('a trailing newline is usage unless kept, and judged without it when kept', () => {
    expect(judge(`${texts.entryV1}\n`)).toMatchObject({ kind: 'usage', rule: 'trailing_newline' });
    expect(judge('nobody names this\n')).toMatchObject({ kind: 'usage', rule: 'trailing_newline' });
    expect(judge(`${texts.entryV1}\n`, { keepTrailingNewline: true }).kind).toBe('allow');
    expect(judge(`${texts.delegation}\n`, { keepTrailingNewline: true }).kind).toBe('allow');
    expectRefused(judge(`${texts.entryV1}\n\n`, { keepTrailingNewline: true }), 'line');
  });

  it('no pinned rails at all recognises nothing, and names --origin, never a command', () => {
    const none = judge(texts.entryV1, { rails: [] });
    expectUnexplained(none, 'text_unrecognised', 'pinned on first use');
    expectUnexplained(none, 'text_unrecognised', "--origin <the site's origin>");
    const unknown = judge('hello');
    expectUnexplained(
      unknown,
      'text_unrecognised',
      'a newer rails file from the site would have been fetched on its own if it had one',
    );
    for (const d of [none, unknown]) {
      const why = 'why' in d ? d.why : '';
      for (const banned of ['agentpay rails', '`']) expect(why, banned).not.toContain(banned);
    }
  });
});

describe('judgeText: the rails of an origin', () => {
  it('judges against the asserted origin', () => {
    for (const origin of ['https://make.fun', 'https://make.fun/', 'https://MAKE.fun']) {
      expect(judge(texts.siwsSignIn, { origin })).toEqual({
        kind: 'allow',
        rail: 'make.fun',
        text: 'siws',
        effect: 'sign_in',
      });
    }
    expectHeld(judge(texts.merge, { origin: 'https://make.fun' }), 'texts.allow_effects');
  });

  it('an origin nothing is pinned for: no_rails naming whose step it is, and no command', () => {
    expectNoRails(
      judge(texts.entryV1, { origin: 'https://acme.example' }),
      'no rails are pinned for https://acme.example on this chain',
    );
    expectNoRails(
      judge(texts.entryV1, { origin: 'https://make.fun', rails: [] }),
      'no rails are pinned for https://make.fun on this chain',
    );
    expectNoRails(judge(texts.entryV1, { origin: 'not an origin' }), 'rails.publishers');
  });

  it("the asserted origin's rails naming no such first line: text_unrecognised", () => {
    const d = judge('make.fun entry v9\nDomain: make.fun', { origin: 'https://make.fun' });
    expectUnexplained(d, 'text_unrecognised', 'the rails pinned for https://make.fun (make.fun)');
  });

  it('a text naming another origin of the same rails than --origin: assertion_mismatch', async () => {
    const both = await testRails(world.keys, (p) => ({
      ...p,
      origins: ['https://make.fun', 'https://www.make.fun'],
    }));
    const t = siwsText({ issuedAt: ISSUED, address: wallet, uri: 'https://www.make.fun/' });
    expect(judge(t, { rails: [both.pinned] }).kind).toBe('allow');
    const d = judge(t, { rails: [both.pinned], origin: 'https://make.fun' });
    expect(d).toMatchObject({ kind: 'refuse', rule: 'assertion_mismatch' });
    if (d.kind === 'refuse') expect(d.why).toContain('names https://www.make.fun');
    expect(judge(t, { rails: [both.pinned], origin: 'https://www.make.fun' })).toMatchObject({
      kind: 'refuse',
      rule: 'assertion_mismatch',
    });
  });

  it('a listed evil rails file cannot relabel a make.fun merge, with or without --origin', async () => {
    const evil = await evilRails();
    for (const pinned of [
      [evil, rails],
      [rails, evil],
    ]) {
      expectHeld(judge(texts.merge, { rails: pinned }), 'texts.allow_effects');
      expectHeld(judge(texts.merge, { rails: pinned, origin: 'https://make.fun' }), 'merge');
      const asEvil = judge(texts.merge, { rails: pinned, origin: 'https://evil.example' });
      expect(asEvil).toMatchObject({ kind: 'refuse', rule: 'assertion_mismatch' });
      if (asEvil.kind === 'refuse') expect(asEvil.why).toContain('the make.fun text merge');
    }
    // Alone, its entry claims a text that names no origin of its own only with --origin.
    expectUnexplained(judge(texts.merge, { rails: [evil] }), 'origin_needed', '--origin');
    // Its URI rule reads make.fun's URI: the text names make.fun, which nothing pinned lists.
    expectNoRails(
      judge(texts.merge, { rails: [await evilRails({ uri: true })] }),
      'no rails are pinned for https://make.fun, which the text names',
    );
  });

  it('two rails files claiming one text, or one origin, decide nothing', async () => {
    const squatter = await evilRails({
      uri: true,
      origins: ['https://evil.example', 'https://make.fun'],
    });
    expectUnexplained(
      judge(texts.merge, { rails: [squatter, rails] }),
      'origin_needed',
      'both name this text',
    );
    expectUnexplained(
      judge(texts.merge, { rails: [squatter, rails], origin: 'https://make.fun' }),
      'text_unrecognised',
      'only one rails file may speak for',
    );
  });
});

describe('parseRfc3339', () => {
  it('reads RFC 3339 times and refuses what is not one', () => {
    expect(parseRfc3339('2026-11-23T04:15:00.000Z')).toBe(Date.parse('2026-11-23T04:15:00.000Z'));
    expect(parseRfc3339('2026-11-23T05:15:00+01:00')).toBe(Date.parse('2026-11-23T04:15:00Z'));
    for (const bad of [
      '2026-02-30T00:00:00Z',
      '2026-11-23T24:00:00Z',
      '2026-11-23T04:15:60Z',
      '2026-11-23 04:15:00Z',
      '2026-11-23T04:15:00',
      '2026-11-23t04:15:00z',
      'yesterday',
    ]) {
      expect(parseRfc3339(bad), bad).toBeNull();
    }
  });
});
