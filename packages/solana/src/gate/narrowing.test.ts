import { beforeAll, describe, expect, it } from 'vitest';
import { SOLANA_DEVNET } from '../contract.ts';
import { classifyInstructions, type DecodedTransaction, decodeWire } from '../decode.ts';
import {
  ENTRY_FEE_MEMO,
  entryFeeNarrowing,
  type FixtureKeys,
  fixtureKeys,
  type GateCase,
  proxyCases,
  type X402Payment,
  x402Payment,
  x402Quote,
} from '../fixtures.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { checkNarrowing, type NarrowingInput } from './narrowing.ts';
import { readTokenPayment } from './payments.ts';
import { isFailure, judgeFeePayer, type RailVerdict, usdcOutOf } from './rules.ts';
import type { Narrowing, QuoteContext } from './types.ts';

function byName(cases: readonly GateCase[], part: string): GateCase {
  const found = cases.find((c) => c.name.includes(part));
  if (!found) throw new Error(`no case named like ${part}`);
  return found;
}

let keys: FixtureKeys;
let proxy: GateCase[];

beforeAll(async () => {
  keys = await fixtureKeys();
  proxy = await proxyCases({ keys });
});

/** Everything `checkNarrowing` takes for a case, read from its bytes in its own context. */
async function inputFor(
  c: GateCase,
  o: { narrowing?: Narrowing; quote?: QuoteContext | null } = {},
): Promise<NarrowingInput> {
  const decoded: DecodedTransaction = classifyInstructions(
    decodeWire(c.wire, 'base64'),
    pinnedProgramsOf(c.context.rails),
  );
  const quote = o.quote === null ? undefined : (o.quote ?? c.context.quote);
  const verdict = await judgeFeePayer({
    decoded,
    wallet: keys.wallet,
    chain: keys.chain,
    rails: c.context.rails,
    policy: c.context.policy,
    ...(quote ? { quote } : {}),
  });
  if (isFailure(verdict)) throw new Error(`${verdict.rule}: ${verdict.why}`);
  const payment = readTokenPayment({ decoded, wallet: keys.wallet, selfFeeLamports: 0n });
  if (!payment) throw new Error('not a token payment');
  const narrowing = o.narrowing ?? c.context.narrowing;
  return {
    decoded,
    legs: payment.effects.token_out,
    memos: payment.memos.map((m) => m.text),
    usdcOut: usdcOutOf(payment.effects.token_out, keys.chain),
    chain: keys.chain,
    verdict: verdict as RailVerdict,
    ...(narrowing ? { narrowing } : {}),
    ...(quote ? { quote } : {}),
  };
}

async function narrowed(c: GateCase, o: Parameters<typeof inputFor>[1] = {}) {
  return checkNarrowing(await inputFor(c, o));
}

describe('--max-out', () => {
  it('passes what it covers and refuses more', async () => {
    const c = byName(proxy, 'x402 exact');
    expect(await narrowed(c, { narrowing: { maxOut: 1_500_000n } })).toBeNull();
    expect(await narrowed(c, { narrowing: { maxOut: 1_499_999n } })).toMatchObject({
      kind: 'refuse',
      rule: 'assertion_mismatch',
    });
  });
});

describe('--expect-message-sha256', () => {
  it("passes the message's own sha256, in either case, and refuses another", async () => {
    const c = byName(proxy, 'x402 exact');
    const { decoded } = await inputFor(c);
    expect(
      await narrowed(c, {
        narrowing: { expectMessageSha256: decoded.messageSha256.toUpperCase() },
      }),
    ).toBeNull();
    expect((await narrowed(c, { narrowing: { expectMessageSha256: '0'.repeat(64) } }))?.rule).toBe(
      'assertion_mismatch',
    );
  });
});

describe('--expect', () => {
  it('passes the entry fee as quoted: its legs, in any order, and its memo', async () => {
    const c = byName(proxy, 'as quoted');
    expect(await narrowed(c)).toBeNull();
    const n = await entryFeeNarrowing(keys);
    const reversed = { expect: { ...n.expect, to: [...(n.expect?.to ?? [])].reverse() } };
    expect(await narrowed(c, { narrowing: reversed })).toBeNull();
  });

  it('refuses the entry fee whose pot leg goes elsewhere', async () => {
    const result = await narrowed(byName(proxy, 'pot leg sent elsewhere'));
    expect(result).toMatchObject({
      rule: 'assertion_mismatch',
      why: 'the legs are not the ones expected',
    });
  });

  it('refuses a leg missing, a leg more, or an amount changed', async () => {
    const c = byName(proxy, 'as quoted');
    const to = (await entryFeeNarrowing(keys)).expect?.to ?? [];
    const [pot, fund] = to;
    if (!pot || !fund) throw new Error('no legs');
    for (const legs of [[pot], [pot, fund, fund], [pot, { ...fund, amount: '1' }]]) {
      expect((await narrowed(c, { narrowing: { expect: { to: legs } } }))?.rule).toBe(
        'assertion_mismatch',
      );
    }
  });

  it('refuses another memo, and a memo expected where there is none', async () => {
    const c = byName(proxy, 'as quoted');
    expect(await narrowed(c, { narrowing: { expect: { memo: ENTRY_FEE_MEMO } } })).toBeNull();
    expect(
      (await narrowed(c, { narrowing: { expect: { memo: `${ENTRY_FEE_MEMO}x` } } }))?.rule,
    ).toBe('assertion_mismatch');
    const input = await inputFor(c, { narrowing: { expect: { memo: ENTRY_FEE_MEMO } } });
    expect((await checkNarrowing({ ...input, memos: [] }))?.rule).toBe('assertion_mismatch');
  });

  it('passes the fee payer and refuses another', async () => {
    const c = byName(proxy, 'x402 exact');
    expect(await narrowed(c, { narrowing: { expect: { fee_payer: keys.sponsor } } })).toBeNull();
    expect((await narrowed(c, { narrowing: { expect: { fee_payer: keys.wallet } } }))?.rule).toBe(
      'assertion_mismatch',
    );
  });
});

describe('--origin', () => {
  it("passes the x402 quote's origin and refuses another", async () => {
    const c = byName(proxy, 'x402 exact');
    expect(await narrowed(c, { narrowing: { origin: 'https://pay.agentpay.test' } })).toBeNull();
    expect((await narrowed(c, { narrowing: { origin: 'https://evil.test' } }))?.rule).toBe(
      'assertion_mismatch',
    );
  });

  it("passes one of a rails rail's origins and refuses another", async () => {
    const c = byName(proxy, 'as quoted');
    const n = c.context.narrowing ?? {};
    expect(await narrowed(c, { narrowing: { ...n, origin: 'https://make.fun' } })).toBeNull();
    expect(
      (await narrowed(c, { narrowing: { ...n, origin: 'https://make.fun.evil' } }))?.rule,
    ).toBe('assertion_mismatch');
  });

  it('passes the origin of a rail named by its fee payer, with no quote, and refuses another', async () => {
    const c = byName(proxy, 'x402 exact');
    expect(
      await narrowed(c, { quote: null, narrowing: { origin: 'https://pay.agentpay.test' } }),
    ).toBeNull();
    expect(
      (await narrowed(c, { quote: null, narrowing: { origin: 'https://other.test' } }))?.rule,
    ).toBe('assertion_mismatch');
  });
});

describe('a bound x402 quote', () => {
  async function paymentCase(payment: X402Payment, quote: QuoteContext): Promise<GateCase> {
    const c = byName(proxy, 'x402 exact');
    return { ...c, wire: payment.wire, context: { ...c.context, quote } };
  }

  it('passes legs equal to its primary and splits', async () => {
    const splits = await x402Payment(keys, {
      splits: [
        { payTo: keys.splitPayees[0], amount: 250_000n },
        { payTo: keys.splitPayees[1], amount: 100_000n },
      ],
    });
    expect(await narrowed(await paymentCase(splits, x402Quote(splits)))).toBeNull();
    expect(await narrowed(byName(proxy, 'x402 exact'))).toBeNull();
  });

  it('refuses legs that differ: another amount, no splits, the splits reordered', async () => {
    const splits = await x402Payment(keys, {
      splits: [
        { payTo: keys.splitPayees[0], amount: 250_000n },
        { payTo: keys.splitPayees[1], amount: 100_000n },
      ],
    });
    const plain = await x402Payment(keys);
    const bigger = await x402Payment(keys, { amount: 1_500_001n });
    const quote = x402Quote(splits);
    if (quote.kind !== 'x402') throw new Error('not x402');
    const reordered: QuoteContext = {
      ...quote,
      requirement: {
        ...quote.requirement,
        extra: {
          ...quote.requirement.extra,
          splits: [...(quote.requirement.extra.splits ?? [])].reverse(),
        },
      },
    };
    for (const [payment, q] of [
      [plain, x402Quote(bigger)],
      [plain, quote],
      [splits, x402Quote(plain)],
      [splits, reordered],
    ] as const) {
      expect((await narrowed(await paymentCase(payment, q)))?.rule).toBe('assertion_mismatch');
    }
  });

  it('refuses a memo other than extra.memo, a fee payer other than extra.feePayer, another network', async () => {
    const memo = await x402Payment(keys, { memo: 'order-1' });
    const quote = x402Quote(memo);
    if (quote.kind !== 'x402') throw new Error('not x402');
    expect(await narrowed(await paymentCase(memo, quote))).toBeNull();
    const variants: QuoteContext[] = [
      {
        ...quote,
        requirement: {
          ...quote.requirement,
          extra: { ...quote.requirement.extra, memo: 'order-2' },
        },
      },
      {
        ...quote,
        requirement: {
          ...quote.requirement,
          extra: { ...quote.requirement.extra, feePayer: keys.stranger },
        },
      },
      { ...quote, requirement: { ...quote.requirement, network: SOLANA_DEVNET } },
      { ...quote, requirement: { ...quote.requirement, amount: '1.5' } },
    ];
    for (const q of variants) {
      expect((await narrowed(await paymentCase(memo, q)))?.rule).toBe('assertion_mismatch');
    }
  });

  it('takes any memo when extra.memo is not set', async () => {
    const c = byName(proxy, 'x402 exact');
    const input = await inputFor(c);
    expect(await checkNarrowing({ ...input, memos: ['one', 'two'] })).toBeNull();
  });
});
