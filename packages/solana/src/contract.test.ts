import { describe, expect, it } from 'vitest';
import {
  type AddressAnswer,
  AddressAnswerSchema,
  ANSWER_SCHEMAS,
  type Answer,
  boundedWhy,
  EXIT,
  EXIT_MEANING,
  EXIT_NAMES,
  ExpectSchema,
  FailureAnswerSchema,
  failure,
  formatLine,
  hijackBoundOf,
  parseLine,
  parseUsdcAmount,
  RULES,
  resolveChain,
  type ScanAnswer,
  ScanAnswerSchema,
  type SignMessageAnswer,
  SignMessageAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  TIER_NAMES,
  TIERS,
  VERB_SPECS,
  VERBS,
  type Verb,
  WalletNewAnswerSchema,
  WHY_MAX_CHARS,
  walletRetired,
} from './contract.ts';

// Public addresses only (programs, the USDC mint, made-up wallets); no key appears in this file.
const WALLET = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV';
const HOUSE = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const VAULT = 'sHC7T46CaBxEdRZjZCVX5D1o9cyomsr4oUA1bHH2MDd';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG =
  '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM95UeGJnS5V8JZR6mWtxvRDRJRxNmJYJqNY6dmStKbpdEV';
const SHA = 'a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

const addressLine: AddressAnswer = {
  ok: true,
  address: WALLET,
  wallet: 'solana',
  chain: SOLANA_MAINNET,
  tier: 'os-store',
};

const signTransactionLine: SignTransactionAnswer = {
  ok: true,
  wire: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAB',
  signature: SIG,
  signer: WALLET,
  message_sha256: SHA,
  rail: 'make.fun',
  effects: {
    token_out: [{ mint: USDC, amount: '1500000', to: VAULT }],
    lamports_out: '0',
    fee_payer: HOUSE,
  },
  tier: 'encrypted-file',
  hijack_bound: 'balance',
};

const signMessageLine: SignMessageAnswer = {
  ok: true,
  signature: SIG,
  signer: WALLET,
  recognised: { rail: 'make.fun', text: 'entry-v3', effect: 'entry' },
  tier: 'separate-principal',
  hijack_bound: 'policy',
};

const scanLine: ScanAnswer = {
  ok: true,
  clean: false,
  hits: [{ file: '/tmp/bundle/notes.txt', wallet: WALLET, encoding: 'base58-keypair' }],
};

const examples: { verb: Verb; line: Answer }[] = [
  { verb: 'address', line: addressLine },
  {
    verb: 'address',
    line: {
      ok: true,
      address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      wallet: 'evm',
      chain: 'eip155:8453',
      tier: 'plain-file',
    },
  },
  { verb: 'wallet new', line: { ...addressLine, wallet: 'solana-2', chain: SOLANA_DEVNET } },
  { verb: 'sign-transaction', line: signTransactionLine },
  { verb: 'sign-message', line: signMessageLine },
  { verb: 'scan', line: scanLine },
  { verb: 'scan', line: { ok: true, clean: true, hits: [] } },
  {
    verb: 'sign-transaction',
    line: {
      ok: false,
      code: 'held',
      exit: 5,
      rule: 'destination_needs_owner',
      why: 'a leg goes to an account no pin names; `agentpay policy set send_to` or approve it',
      approval_id: 'ap_0f3c9a',
    },
  },
  {
    verb: 'sign-message',
    line: { ok: false, code: 'usage', exit: 2, rule: 'trailing_newline', why: 'text ends in \\n' },
  },
  {
    verb: 'address',
    line: { ok: false, code: 'no_wallet_or_locked', exit: 3, rule: 'no_wallet', why: 'none' },
  },
];

describe('answer lines', () => {
  it.each(examples)('$verb round-trips its example line ($line.ok)', ({ verb, line }) => {
    const text = formatLine(line);
    expect(parseLine(verb, text)).toEqual(line);
    const schema = line.ok ? ANSWER_SCHEMAS[verb] : FailureAnswerSchema;
    expect(schema.parse(JSON.parse(text))).toEqual(line);
  });

  it('each verb has its success schema', () => {
    expect(ANSWER_SCHEMAS).toEqual({
      address: AddressAnswerSchema,
      'sign-message': SignMessageAnswerSchema,
      'sign-transaction': SignTransactionAnswerSchema,
      'wallet new': WalletNewAnswerSchema,
      scan: ScanAnswerSchema,
    });
    expect(Object.keys(VERB_SPECS)).toEqual([...VERBS]);
  });

  it('a line is one line: no newline inside, one at the end', () => {
    const why = 'line one\nline two\r\n';
    // Built past the guard: what formatLine is given, it escapes.
    const text = formatLine({ ...failure('internal', 'x'), why });
    expect(text.endsWith('\n')).toBe(true);
    expect(text.slice(0, -1)).not.toMatch(/[\n\r]/);
    expect(text.split('\n')).toHaveLength(2);
    expect(parseLine('address', text)).toMatchObject({ why });
    for (const { line } of examples) {
      const text = formatLine(line);
      expect(text.indexOf('\n')).toBe(text.length - 1);
    }
  });

  it("a failure's why leaves cut at WHY_MAX_CHARS and with no control character", () => {
    expect(failure('internal', 'line one\nline two\r\n').why).toBe('line one line two  ');
    expect(boundedWhy('a\u0000b\u001bc\u007fd\u009be\tf')).toBe('a b c d e f');
    const short = 'the RPC answered HTTP 502';
    expect(boundedWhy(short)).toBe(short);
    const exact = 'w'.repeat(WHY_MAX_CHARS);
    expect(boundedWhy(exact)).toBe(exact);
    const long = 'w'.repeat(WHY_MAX_CHARS + 1);
    expect(boundedWhy(long)).toBe(`${'w'.repeat(WHY_MAX_CHARS - 1)}…`);
    expect(failure('internal', long).why).toHaveLength(WHY_MAX_CHARS);
    // The cut never leaves half of a surrogate pair.
    const pairs = `${'w'.repeat(WHY_MAX_CHARS - 2)}😀😀`;
    expect(boundedWhy(pairs)).toBe(`${'w'.repeat(WHY_MAX_CHARS - 2)}…`);
    const whole = `${'w'.repeat(WHY_MAX_CHARS - 3)}😀😀`;
    expect(boundedWhy(whole)).toBe(`${'w'.repeat(WHY_MAX_CHARS - 3)}😀…`);
  });

  it('two lines, or a line of neither shape, do not parse', () => {
    const one = formatLine(addressLine);
    expect(() => parseLine('address', one + one)).toThrow(/one line/);
    expect(() => parseLine('address', formatLine(scanLine))).toThrow();
    expect(() => parseLine('scan', '{"ok":true}')).toThrow();
  });

  it('refuses a field the contract does not name', () => {
    expect(AddressAnswerSchema.safeParse({ ...addressLine, key: 'x' }).success).toBe(false);
    expect(
      SignTransactionAnswerSchema.safeParse({ ...signTransactionLine, chain: SOLANA_MAINNET })
        .success,
    ).toBe(false);
  });

  it("refuses a hijack_bound that is not the tier's", () => {
    const bad = { ...signTransactionLine, tier: 'separate-principal', hijack_bound: 'balance' };
    expect(SignTransactionAnswerSchema.safeParse(bad).success).toBe(false);
    const alsoBad = { ...signMessageLine, tier: 'os-store' };
    expect(SignMessageAnswerSchema.safeParse(alsoBad).success).toBe(false);
  });

  it('refuses an address of the other family, amounts as numbers, a clean scan with hits', () => {
    expect(AddressAnswerSchema.safeParse({ ...addressLine, chain: 'eip155:8453' }).success).toBe(
      false,
    );
    const numeric = {
      ...signTransactionLine,
      effects: { ...signTransactionLine.effects, lamports_out: 5000 },
    };
    expect(SignTransactionAnswerSchema.safeParse(numeric).success).toBe(false);
    expect(ScanAnswerSchema.safeParse({ ...scanLine, clean: true }).success).toBe(false);
  });

  it('a failure names a rule of its own exit and the code of that exit', () => {
    const held = failure('x402_origin_unlisted', 'pin it with `agentpay policy set`', 'ap_1');
    expect(held).toEqual({
      ok: false,
      code: 'held',
      exit: 5,
      rule: 'x402_origin_unlisted',
      why: 'pin it with `agentpay policy set`',
      approval_id: 'ap_1',
    });
    expect(failure('internal', 'unexpected')).not.toHaveProperty('approval_id');
    // A failed pay names the payments it sent, which the same Idempotency-Key re-sends.
    const refusedPay = { ...failure('payee_refused', 'refused'), payment_ids: ['pay_1', 'pay_2'] };
    expect(FailureAnswerSchema.parse(refusedPay)).toEqual(refusedPay);
    expect(FailureAnswerSchema.safeParse({ ...refusedPay, payment_ids: [] }).success).toBe(false);
    for (const rule of Object.keys(RULES) as (keyof typeof RULES)[]) {
      if (rule === 'wallet_retired') continue;
      expect(FailureAnswerSchema.parse(failure(rule, 'why'))).toEqual(failure(rule, 'why'));
    }
    const wrongExit = { ...held, exit: 4 };
    expect(FailureAnswerSchema.safeParse(wrongExit).success).toBe(false);
    const wrongCode = { ...held, code: 'refused' };
    expect(FailureAnswerSchema.safeParse(wrongCode).success).toBe(false);
    const unknownRule = { ...held, rule: 'held_somehow' };
    expect(FailureAnswerSchema.safeParse(unknownRule).success).toBe(false);
  });

  it("a rotated-out wallet answers exit 3 wallet_retired, carrying its successor's address", () => {
    const retired = walletRetired('wallet solana was retired', HOUSE);
    expect(retired).toEqual({
      ok: false,
      code: 'no_wallet_or_locked',
      exit: 3,
      rule: 'wallet_retired',
      why: 'wallet solana was retired',
      successor: HOUSE,
    });
    expect(parseLine('sign-message', formatLine(retired))).toEqual(retired);
    expect(parseLine('sign-transaction', formatLine(retired))).toEqual(retired);
    // The rule always carries the successor, and no other rule carries one.
    expect(FailureAnswerSchema.safeParse(failure('wallet_retired', 'why')).success).toBe(false);
    const elsewhere = { ...failure('no_wallet', 'why'), successor: HOUSE };
    expect(FailureAnswerSchema.safeParse(elsewhere).success).toBe(false);
    // A successor is a Solana address.
    const evm = { ...retired, successor: `0x${'ab'.repeat(20)}` };
    expect(FailureAnswerSchema.safeParse(evm).success).toBe(false);
  });
});

describe('exit and tier tables', () => {
  it('pins the exits by value', () => {
    expect(EXIT).toEqual({
      signed: 0,
      internal: 1,
      usage: 2,
      no_wallet_or_locked: 3,
      refused: 4,
      held: 5,
      unexplained: 6,
      over_budget: 7,
      expired: 8,
    });
    expect(EXIT_NAMES).toEqual([
      'signed',
      'internal',
      'usage',
      'no_wallet_or_locked',
      'refused',
      'held',
      'unexplained',
      'over_budget',
      'expired',
    ]);
    for (const [name, code] of Object.entries(EXIT)) expect(EXIT_NAMES[code]).toBe(name);
    expect(EXIT_MEANING).toEqual({
      0: 'signed',
      1: 'internal error',
      2: 'usage',
      3: 'no wallet or locked',
      4: 'refused by policy',
      5: 'held for the owner',
      6: 'cannot decode or explain',
      7: 'over budget',
      8: 'expired',
    });
  });

  it('pins the tiers and what bounds a hijacked agent on each', () => {
    expect(TIERS).toEqual({
      'plain-file': { hijack_bound: 'balance' },
      'encrypted-file': { hijack_bound: 'balance' },
      'os-store': { hijack_bound: 'balance' },
      'separate-principal': { hijack_bound: 'policy' },
      remote: { hijack_bound: 'policy' },
    });
    expect(TIER_NAMES).toEqual(Object.keys(TIERS));
    expect(TIER_NAMES.map(hijackBoundOf)).toEqual([
      'balance',
      'balance',
      'balance',
      'policy',
      'policy',
    ]);
  });

  it('pins the closed rule list with each exit', () => {
    expect(RULES).toEqual({
      internal: 1,
      payee_unreachable: 1,
      usage: 2,
      unknown_verb: 2,
      unknown_flag: 2,
      chain_unsupported: 2,
      stdin_tty: 2,
      stdin_too_large: 2,
      trailing_newline: 2,
      no_wallet: 3,
      locked: 3,
      wallet_retired: 3,
      not_a_signer: 4,
      durable_nonce: 4,
      wallet_is_fee_payer: 4,
      fee_payer_not_pinned: 4,
      unknown_signer: 4,
      wallet_role: 4,
      mint_not_allowed: 4,
      destination_not_allowed: 4,
      memo_not_allowed: 4,
      assertion_mismatch: 4,
      authority_change: 4,
      text_field: 4,
      relay_required: 4,
      insufficient_funds: 4,
      no_payable_offer: 4,
      token_program_unsupported: 4,
      payee_refused: 4,
      retired_wallet: 4,
      x402_origin_unlisted: 5,
      destination_needs_owner: 5,
      unlisted_program_instruction: 5,
      control_text: 5,
      rails_needs_owner: 5,
      mint_needs_owner: 5,
      undecodable: 6,
      lookups_unresolved: 6,
      unexplained_instruction: 6,
      simulation_failed: 6,
      chain_read_failed: 6,
      transaction_as_text: 6,
      text_unreadable: 6,
      text_unrecognised: 6,
      no_rails: 6,
      origin_needed: 6,
      over_budget: 7,
      self_fee_over_budget: 7,
      sol_out: 7,
      rent_not_allowed: 7,
      expired: 8,
    });
  });
});

describe('flags', () => {
  it('resolves --chain: bare solana is mainnet, devnet by id, other ids by family', () => {
    expect(resolveChain('solana')).toEqual(resolveChain(SOLANA_MAINNET));
    expect(resolveChain('solana')).toEqual({
      id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      family: 'solana',
      cluster: 'mainnet',
      usdcMint: USDC,
    });
    expect(resolveChain('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')).toEqual({
      id: SOLANA_DEVNET,
      family: 'solana',
      cluster: 'devnet',
      usdcMint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    });
    expect(resolveChain('solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z')).toEqual({
      id: 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z',
      family: 'solana',
      cluster: null,
      usdcMint: null,
    });
    expect(resolveChain('eip155:8453')).toMatchObject({ family: 'evm', id: 'eip155:8453' });
    for (const bad of [
      'Solana',
      'solana:',
      'solana:mainnet',
      'solana:0OIl',
      'eip155:0',
      'base',
      '',
    ])
      expect(resolveChain(bad)).toBeNull();
  });

  it('parses --max-out in USDC to units', () => {
    expect(parseUsdcAmount('1.5')).toBe(1_500_000n);
    expect(parseUsdcAmount('25')).toBe(25_000_000n);
    expect(parseUsdcAmount('0.000001')).toBe(1n);
    expect(parseUsdcAmount('0')).toBe(0n);
    for (const bad of ['', '-1', '1.', '.5', '01', '1.0000001', '1e3', ' 1'])
      expect(parseUsdcAmount(bad)).toBeNull();
  });

  it('states the verbs, their flags and stdin', () => {
    expect(VERBS).toEqual(['address', 'sign-message', 'sign-transaction', 'wallet new', 'scan']);
    expect(Object.keys(VERB_SPECS['sign-transaction'].flags)).toEqual([
      'chain',
      'wallet',
      'origin',
      'encoding',
      'max-out',
      'expect',
      'expect-message-sha256',
      'allow-add',
    ]);
    expect(VERB_SPECS['sign-transaction'].flags.encoding).toMatchObject({
      values: ['base64', 'base58'],
      default: 'base64',
    });
    expect(VERB_SPECS['sign-transaction'].exclusive).toEqual([['expect', 'expect-message-sha256']]);
    expect(VERB_SPECS['sign-message'].flags['keep-trailing-newline']?.type).toBe('boolean');
    expect(VERB_SPECS.address.flags.chain).toMatchObject({ required: false, default: 'solana' });
    expect(VERB_SPECS['wallet new'].flags.chain?.required).toBe(true);
    expect(VERB_SPECS.scan.positionals).toBe('paths');
    expect(VERB_SPECS['sign-message'].stdin).toBe('text');
    expect(VERB_SPECS['sign-transaction'].stdin).toBe('wire');
  });

  it('round-trips an --expect file and refuses an unnamed field', () => {
    const expectFile = {
      to: [{ token_account: VAULT, amount: '1500000' }],
      memo: 'm',
      fee_payer: HOUSE,
    };
    expect(ExpectSchema.parse(JSON.parse(JSON.stringify(expectFile)))).toEqual(expectFile);
    expect(ExpectSchema.parse({})).toEqual({});
    expect(ExpectSchema.safeParse({ ...expectFile, origin: 'x' }).success).toBe(false);
  });
});
