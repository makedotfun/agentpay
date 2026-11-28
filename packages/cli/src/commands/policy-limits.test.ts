import { describe, expect, it } from 'vitest';
import { widens } from './policy.ts';

/**
 * A USDC limit (`caps.per_tx_usdc`, `caps.per_day_usdc`) and the self-fee
 * allowance (`solana.self_fee_lamports_per_day`) have no default, so their absence is no limit.
 * Taking one away widens what the wallet signs (the owner's act, at a terminal); writing one where
 * there was none narrows. Every other field keeps its rule: taken away, it narrows.
 */
describe('policy set: a limit taken away widens, a limit given narrows', () => {
  it('judges caps field by field, absence the widest', () => {
    expect(widens({ caps: { per_tx_usdc: '25' } }, { caps: {} })).toBe(true);
    expect(widens({ caps: {} }, { caps: { per_tx_usdc: '25' } })).toBe(false);
    expect(widens({ caps: { per_day_usdc: '100' } }, { caps: { per_day_usdc: '50' } })).toBe(false);
    expect(widens({ caps: { per_day_usdc: '100' } }, { caps: { per_day_usdc: '150' } })).toBe(true);
    // One taken away while the other is lowered still widens.
    expect(
      widens({ caps: { per_tx_usdc: '25', per_day_usdc: '100' } }, { caps: { per_tx_usdc: '10' } }),
    ).toBe(true);
  });

  it('judges the self-fee allowance the same way', () => {
    const solana = (fields: Record<string, unknown>) => ({
      solana: { sol_cap_lamports: 1, ...fields },
    });
    expect(widens(solana({ self_fee_lamports_per_day: 0 }), solana({}))).toBe(true);
    expect(widens(solana({}), solana({ self_fee_lamports_per_day: 100_000 }))).toBe(false);
    expect(
      widens(
        solana({ self_fee_lamports_per_day: 5_000 }),
        solana({ self_fee_lamports_per_day: 9_000 }),
      ),
    ).toBe(true);
  });

  it('keeps the rule for every other field: one taken away narrows, one given widens', () => {
    const budget = { per_tx_usdc: '5', per_day_usdc: '20' };
    expect(widens({ budget }, {})).toBe(false);
    expect(widens({}, { budget })).toBe(true);
    // Inside a budget both numbers are always written, so they compare as numbers.
    expect(widens({ budget }, { budget: { per_tx_usdc: '6', per_day_usdc: '20' } })).toBe(true);
  });
});
