import { readFileSync } from 'node:fs';
import { isAddress } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import {
  ADDRESS_LINE,
  BUILTIN_PROGRAM_IDS,
  discriminatorHex,
  type FieldRule,
  firstLineExpansions,
  firstLinesOverlap,
  HOST_PLACEHOLDER,
  isBuiltinProgram,
  isRailsOrigin,
  oneOfValues,
  prefixRule,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  RailsPayloadSchema,
  type RailsText,
  RailsTextSchema,
  railsUrl,
  ruleSeconds,
  STATEMENT_LINE,
} from './schema.ts';

const payloadText = readFileSync(
  new URL('./fixtures/makefun.example.payload.json', import.meta.url),
  'utf8',
);
const example: RailsPayload = RailsPayloadSchema.parse(JSON.parse(payloadText));

function clone(): RailsPayload {
  return structuredClone(example);
}

function text(id: string): RailsText {
  const found = example.texts.find((t) => t.id === id);
  if (found === undefined) throw new Error(`no text ${id}`);
  return found;
}

// The literal texts a wallet signs for Make.fun, as Make.fun's builders write them.
const W = '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj';
const P = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const LITERALS: Record<string, string> = {
  siws: `make.fun wants you to sign in with your Solana account:\n${W}\n\nCreate an API key for your make.fun account. No transaction, no fee.\n\nURI: https://make.fun\nVersion: 1\nChain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp\nNonce: 9f2c41a7b3e05d68\nIssued At: 2026-11-23T04:15:00.000Z\nExpiration Time: 2026-11-23T04:25:00.000Z`,
  connect: `make.fun wants you to connect your Solana account:\n${W}\n\nConnect this wallet to the make.fun account that approves the code below. Your agent will enter competitions as that account. No transaction, no fee.\n\nURI: https://make.fun/connect\nChain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp\nCode: BCDF-GHJK\nIssued At: 2026-11-23T04:15:00.000Z\nExpiration Time: 2026-11-23T04:30:00.000Z`,
  merge: `make.fun wants you to merge your Solana account's make.fun account:\n${W}\n\nMerge the make.fun account @old (0190f5c0-0000-7000-8000-0000000000d7) into @new (0190f5c0-0000-7000-8000-0000000000e1). Its entries, rewards and history move there and @old will point to it. This cannot be undone. No transaction, no fee.\n\nURI: https://make.fun/profile?tab=keys\nChain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp\nNonce: 5f2c41a7b3e05d689f2c41a7b3e05d68\nIssued At: 2026-11-23T04:15:00.000Z\nExpiration Time: 2026-11-23T04:30:00.000Z`,
  'entry-v1': `make.fun entry v1\nDomain: make.fun\nCompetition: paid-bounty\nRepo: https://github.com/alice/bot\nCommit: 3f786850e387550fdab836ed7e6dc881de23001b\nTranscripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\nWallet: ${W}\nNonce: 0a1b2c3d4e5f6071\nIssued At: 2026-11-23T04:15:00.000Z`,
  'entry-v2': `make.fun entry v2\nDomain: make.fun\nCompetition: paid-bounty\nSource: bundle sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\nCommit: 3f786850e387550fdab836ed7e6dc881de23001b\nTranscripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\nWallet: ${W}\nPayout: ${P}\nDelegation: 5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68\nNonce: 1a2b3c4d5e6f7081\nIssued At: 2026-11-23T04:15:00.000Z`,
  'entry-v3': `make.fun entry v3\nDomain: make.fun\nCompetition: rehosted-patch-01\nSource: bundle sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\nCommit: 3f786850e387550fdab836ed7e6dc881de23001b\nTranscripts: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08\nWallet: ${W}\nNonce: 2a3b4c5d6e7f8091\nIssued At: 2026-11-23T04:15:00.000Z\nTerms: 0d7c2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d6`,
  wallet: `make.fun wallet v1\nDomain: make.fun\nAccount: 0190f5c0-0000-7000-8000-0000000000d7\nWallet: ${W}\nIssued At: 2026-11-23T04:15:00.000Z`,
  'account-change': `make.fun account change v1; Change: create the API key "ci", good for 30 days; Domain: make.fun; Account: @swift-ibis-88; Wallet: ${W}; Chain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp; Nonce: 5f2c41a7b3e05d689f2c41a7b3e05d68; Issued At: 2026-11-23T04:15:00.000Z; Expiration Time: 2026-11-23T04:20:00.000Z`,
  delegation: `make.fun delegation v1; Domain: make.fun; Payout: ${P}; Agent: ${W}; Competitions: *; Nonce: 0a1b2c3d4e5f6071; Issued At: 2026-11-23T04:15:00.000Z; Expiration Time: 2026-12-23T04:15:00.000Z`,
  revocation: `make.fun revocation v1; Domain: make.fun; Payout: ${P}; Delegation: 5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68; Then: release; Issued At: 2026-11-23T04:15:00.000Z`,
};

/** Lay a literal over its entry the way the schema documents: the field names it carries. */
function layout(entry: RailsText, literal: string): { names: string[]; statement?: string } {
  const host = new URL(example.origins[0] ?? '').host;
  const first = entry.first_line.replaceAll(HOST_PLACEHOLDER, host);
  const parts = entry.shape === 'lines' ? literal.split('\n') : literal.split('; ');
  expect(parts.shift()).toBe(first);
  const names: string[] = [];
  let statement: string | undefined;
  if (ADDRESS_LINE in entry.fields) {
    expect(parts.shift()).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    names.push(ADDRESS_LINE);
  }
  if (STATEMENT_LINE in entry.fields) {
    expect(parts.shift()).toBe('');
    statement = parts.shift();
    expect(parts.shift()).toBe('');
    names.push(STATEMENT_LINE);
  }
  for (const part of parts) {
    const at = part.indexOf(': ');
    expect(at, part).toBeGreaterThan(0);
    names.push(part.slice(0, at));
  }
  return statement === undefined ? { names } : { names, statement };
}

describe('rails schema', () => {
  it('pins the well-known path', () => {
    expect(RAILS_WELL_KNOWN_PATH).toBe('/.well-known/agentpay-rails.json');
    expect(railsUrl('https://make.fun')).toBe('https://make.fun/.well-known/agentpay-rails.json');
  });

  it("reads the Make.fun example as a mainnet payload with Make.fun's own values", () => {
    expect(example.v).toBe(1);
    expect(example.id).toBe('make.fun');
    expect(example.cluster).toBe('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
    expect(example.origins).toEqual(['https://make.fun']);
    expect(example.mints).toEqual(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v']);
    expect(example.memo_prefixes).toEqual(['make.fun entry fee ']);
    expect(example.programs).toEqual({
      prize_escrow: {
        id: 'sHC7T46CaBxEdRZjZCVX5D1o9cyomsr4oUA1bHH2MDd',
        instructions: [
          {
            name: 'claim',
            discriminator: discriminatorHex([62, 198, 214, 193, 213, 159, 108, 210]),
          },
          {
            name: 'request_claim',
            discriminator: discriminatorHex([66, 26, 55, 136, 27, 129, 50, 254]),
          },
          {
            name: 'submit_proposal',
            discriminator: discriminatorHex([224, 38, 210, 52, 167, 150, 221, 150]),
          },
          {
            name: 'close_proposal',
            discriminator: discriminatorHex([213, 178, 139, 19, 50, 191, 82, 245]),
          },
        ],
      },
      side_market: {
        id: 'D5Th7ozaTzvj4v5GMrLkMH6sef3hmZAqmrNAugmLsGiH',
        instructions: [
          {
            name: 'trade',
            discriminator: discriminatorHex([178, 144, 26, 216, 241, 187, 206, 130]),
          },
          {
            name: 'open_ticket',
            discriminator: discriminatorHex([154, 120, 166, 69, 155, 111, 27, 207]),
          },
        ],
      },
    });
    expect(example.programs.prize_escrow?.instructions[0]?.discriminator).toBe('3ec6d6c1d59f6cd2');
  });

  it('names its house keys as examples', () => {
    const house = [...example.fee_payers, ...example.cosigners, ...Object.values(example.accounts)];
    expect(house.length).toBe(6);
    for (const key of house) expect(key).toMatch(/^ExampLeMakefun/);
    expect(Object.keys(example.accounts)).toEqual(['fund', 'prize_wallet']);
    expect(example.fee_payers).toContain(example.accounts.prize_wallet);
  });

  it("lists the sponsor deposit and withdrawal under prize_escrow, as Make.fun's payload does", () => {
    const escrow = example.programs.prize_escrow?.instructions ?? [];
    const discriminatorOf = (name: string) => escrow.find((i) => i.name === name)?.discriminator;
    expect(discriminatorOf('submit_proposal')).toBe('e026d234a796dd96');
    expect(discriminatorOf('close_proposal')).toBe('d5b28b1332bf52f5');
    const elsewhere = Object.entries(example.programs)
      .filter(([name]) => name !== 'prize_escrow')
      .flatMap(([, p]) => p.instructions.map((i) => i.name));
    expect(elsewhere).not.toContain('submit_proposal');
    expect(elsewhere).not.toContain('close_proposal');
  });

  it("carries the ten texts with Make.fun's field rules", () => {
    expect(example.texts.map((t) => [t.id, t.effect, t.shape])).toEqual([
      ['siws', 'sign_in', 'lines'],
      ['connect', 'connect', 'lines'],
      ['merge', 'merge', 'lines'],
      ['entry-v1', 'entry', 'lines'],
      ['entry-v2', 'entry', 'lines'],
      ['entry-v3', 'entry', 'lines'],
      ['wallet', 'register_wallet', 'lines'],
      ['account-change', 'account_change', 'segments'],
      ['delegation', 'delegation', 'segments'],
      ['revocation', 'revocation', 'segments'],
    ]);
    expect(text('siws').statements).toHaveLength(3);
    expect(text('siws').fields['Expiration Time']).toBe('max_ttl_s:600');
    expect(text('account-change').fields['Expiration Time']).toBe('max_ttl_s:300');
    expect(text('connect').fields['Expiration Time']).toBe('max_ttl_s:900');
    expect(text('merge').fields['Expiration Time']).toBe('max_ttl_s:900');
    for (const id of ['entry-v1', 'entry-v2', 'entry-v3']) {
      expect(text(id).fields['Issued At']).toBe('fresh_s:600');
      expect(text(id).fields.Domain).toBe('origin_host');
      expect(text(id).fields.Wallet).toBe('self');
    }
    expect(text('entry-v2').fields.Payout).toBe('pinned_payout');
    expect(text('delegation').fields.Payout).toBe('pinned_payout');
    expect(text('entry-v3').optional).toContain('Payout');
    const change = text('account-change').fields.Change as Exclude<FieldRule, string>;
    expect(change.by_prefix[0]).toEqual(
      prefixRule("pin this account's rewards to the wallet ", 'payout_after_prefix'),
    );
  });

  it('describes each of Make.fun literal texts field for field', () => {
    for (const [id, literal] of Object.entries(LITERALS)) {
      const entry = text(id);
      expect(new TextEncoder().encode(literal).length).toBeLessThanOrEqual(entry.max_bytes);
      const { names, statement } = layout(entry, literal);
      expect(new Set(names).size, id).toBe(names.length);
      for (const name of names) expect(Object.keys(entry.fields), `${id} ${name}`).toContain(name);
      const optional = new Set(entry.optional ?? []);
      for (const name of Object.keys(entry.fields)) {
        if (!optional.has(name)) expect(names, `${id} ${name}`).toContain(name);
      }
      if (entry.statements !== undefined) expect(entry.statements).toContain(statement);
    }
  });

  it('reads the rule vocabulary', () => {
    expect(oneOfValues('one_of:hold|release')).toEqual(['hold', 'release']);
    expect(oneOfValues('any')).toBeNull();
    expect(ruleSeconds('fresh_s:600')).toEqual({ kind: 'fresh_s', seconds: 600 });
    expect(ruleSeconds('max_ttl_s:7776000')).toEqual({ kind: 'max_ttl_s', seconds: 7776000 });
    expect(ruleSeconds('self')).toBeNull();
    expect(isRailsOrigin('https://make.fun')).toBe(true);
    expect(isRailsOrigin('http://127.0.0.1:3000')).toBe(true);
    expect(isRailsOrigin('http://make.fun')).toBe(false);
    expect(isRailsOrigin('https://make.fun/')).toBe(false);
  });

  const refusals: [string, (p: RailsPayload & Record<string, unknown>) => void][] = [
    ['an unknown top-level field', (p) => Object.assign(p, { extra: true })],
    ['another format', (p) => Object.assign(p, { v: 2 })],
    ['a version below 1', (p) => Object.assign(p, { version: 0 })],
    ['a cluster that is not solana CAIP-2', (p) => Object.assign(p, { cluster: 'eip155:8453' })],
    ['a plain http origin', (p) => Object.assign(p, { origins: ['http://make.fun'] })],
    ['a fee payer twice', (p) => p.fee_payers.push(p.fee_payers[0] as never)],
    ['a mint that is not an address', (p) => p.mints.push('not-an-address' as never)],
    [
      'a discriminator that is not 16 hex',
      (p) => {
        const ix = p.programs.side_market?.instructions[0];
        if (ix) ix.discriminator = 'B2901AD8F1BBCE82';
      },
    ],
    [
      'an instruction listed twice',
      (p) => {
        const ixs = p.programs.side_market?.instructions;
        if (ixs?.[0]) ixs.push({ ...ixs[0] });
      },
    ],
    ['a text id twice', (p) => p.texts.push({ ...(p.texts[0] as RailsText) })],
    ['an unknown rule', (p) => Object.assign(p.texts[0]?.fields ?? {}, { Nonce: 'hex' })],
    ['a seconds rule of 0', (p) => Object.assign(p.texts[0]?.fields ?? {}, { Nonce: 'fresh_s:0' })],
    ['an empty one_of', (p) => Object.assign(p.texts[0]?.fields ?? {}, { Nonce: 'one_of:' })],
    [
      'two by_prefix fields',
      (p) => {
        const t = p.texts.find((x) => x.id === 'account-change');
        if (t) t.fields.Account = { by_prefix: [prefixRule('@', 'allow')] };
      },
    ],
    [
      'statements without a statement field',
      (p) => {
        const t = p.texts.find((x) => x.id === 'siws');
        if (t) delete t.fields[STATEMENT_LINE];
      },
    ],
    [
      'an optional name fields does not list',
      (p) => {
        const t = p.texts.find((x) => x.id === 'merge');
        if (t) t.optional = ['Grant'];
      },
    ],
    [
      'an address line in a segments text',
      (p) => {
        const t = p.texts.find((x) => x.id === 'delegation');
        if (t) t.fields[ADDRESS_LINE] = 'self';
      },
    ],
    [
      'a first line with a newline',
      (p) => {
        const t = p.texts[0];
        if (t) t.first_line = 'a\nb';
      },
    ],
  ];

  for (const [what, mutate] of refusals) {
    it(`refuses ${what}`, () => {
      const p = clone() as RailsPayload & Record<string, unknown>;
      mutate(p);
      expect(RailsPayloadSchema.safeParse(p).success).toBe(false);
    });
  }

  it('refuses every builtin program as a rails file program, and keeps Make.fun own', () => {
    expect(BUILTIN_PROGRAM_IDS).toHaveLength(20);
    for (const id of [
      '11111111111111111111111111111111',
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
      'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
      'ComputeBudget111111111111111111111111111111',
      'AddressLookupTab1e1111111111111111111111111',
      'BPFLoaderUpgradeab1e11111111111111111111111',
      'Config1111111111111111111111111111111111111',
      'Stake11111111111111111111111111111111111111',
      'Vote111111111111111111111111111111111111111',
      'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95',
    ]) {
      expect(isBuiltinProgram(id), id).toBe(true);
    }
    for (const id of BUILTIN_PROGRAM_IDS) {
      expect(isAddress(id), id).toBe(true);
      const p = clone();
      if (p.programs.side_market) p.programs.side_market.id = id;
      const parsed = RailsPayloadSchema.safeParse(p);
      expect(parsed.success, id).toBe(false);
      const paths = parsed.error?.issues.map((i) => i.path.join('.'));
      expect(paths).toEqual(['programs.side_market.id']);
      expect(parsed.error?.issues[0]?.message).toContain('builtin program');
    }
    for (const program of Object.values(example.programs)) {
      expect(isBuiltinProgram(program.id)).toBe(false);
    }
  });

  it('accepts a minimal text entry', () => {
    const entry = {
      id: 'ping',
      first_line: 'ping v1',
      shape: 'segments',
      effect: 'sign_in',
      max_bytes: 64,
      fields: { Wallet: 'self' },
    };
    expect(RailsTextSchema.parse(entry)).toEqual(entry);
  });
});

describe('rails schema: first lines', () => {
  it('refuses two texts whose first lines are equal or one the start of the other', () => {
    const entry = text('entry-v1');
    for (const first_line of [entry.first_line, `${entry.first_line} extra`, 'make.fun entry']) {
      const p = clone();
      p.texts.push({ ...entry, id: 'entry-again', first_line });
      const parsed = RailsPayloadSchema.safeParse(p);
      expect(parsed.success, first_line).toBe(false);
      const issue = parsed.error?.issues.find((i) => i.path.join('.').endsWith('first_line'));
      expect(issue?.path, first_line).toEqual(['texts', p.texts.length - 1, 'first_line']);
      expect(issue?.message).toContain('the texts entry-v1 and entry-again');
    }
    const origins = example.origins;
    expect(firstLinesOverlap('make.fun entry v1', 'make.fun entry v2', origins)).toBe(false);
    expect(firstLinesOverlap('make.fun entry v1', 'make.fun entry v10', origins)).toBe(true);
    const p = clone();
    p.texts.push({ ...entry, id: 'entry-v9', first_line: 'make.fun entry v9' });
    expect(RailsPayloadSchema.safeParse(p).success).toBe(true);
  });

  it("reads {host} as each of the file's origins: a templated shadow of a merge or an account change is refused", () => {
    const merge = text('merge');
    const change = text('account-change');
    const shadows: [RailsText, string][] = [
      // The merge's templated first line, spelled out for make.fun, as a harmless sign-in.
      [merge, merge.first_line.replace(HOST_PLACEHOLDER, 'make.fun')],
      // The account change's literal first line, templated, as a harmless sign-in.
      [change, change.first_line.replace('make.fun', HOST_PLACEHOLDER)],
      // The host in another case still names the same text.
      [change, change.first_line.replace('make.fun', 'MAKE.FUN')],
    ];
    for (const [shadowed, first_line] of shadows) {
      const p = clone();
      p.texts.push({ ...text('siws'), id: 'shadow', effect: 'sign_in', first_line });
      const parsed = RailsPayloadSchema.safeParse(p);
      expect(parsed.success, first_line).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message).join(' ')).toContain(
        `the texts ${shadowed.id} and shadow`,
      );
      expect(firstLinesOverlap(shadowed.first_line, first_line, p.origins), first_line).toBe(true);
    }
    // Under another host the template stands for other lines: no shadow.
    expect(
      firstLinesOverlap('make.fun account change v1', '{host} account change v1', [
        'https://acme.example',
      ]),
    ).toBe(false);
    expect(
      firstLineExpansions('{host} hi {host}', ['https://a.example:8443', 'https://B.example']),
    ).toEqual(['a.example:8443 hi a.example:8443', 'b.example hi b.example']);
  });

  it("passes two distinct templated texts, and Make.fun's real payload", () => {
    const p = clone();
    p.texts.push({
      ...text('siws'),
      id: 'link',
      first_line: '{host} wants you to link your Solana account:',
    });
    expect(RailsPayloadSchema.safeParse(p).success).toBe(true);
    const real = JSON.parse(
      readFileSync(
        new URL('../fixtures-makefun/makefun-payload.real.json', import.meta.url),
        'utf8',
      ),
    );
    expect(RailsPayloadSchema.safeParse(real).success).toBe(true);
  });
});
