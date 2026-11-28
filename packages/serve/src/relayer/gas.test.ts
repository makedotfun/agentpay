import {
  ADDR,
  AgentpayError,
  ANVIL_OPTIMISM_FLAT_L1_FEE,
  ErrorCode,
  fromWire,
} from '@agentpay/core';
import { decodeFunctionData, type Hex, isAddressEqual, parseTransaction, size } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseServeConfig } from '../config.ts';
import { FALLBACK_GAS } from './broadcast.ts';
import {
  GAS_PRICE_ORACLE_ABI,
  GAS_QUOTE_TTL_MS,
  GasPricer,
  L1FeeFixtureSchema,
  l1FeeTemplateTx,
} from './gas.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER, rpcParams } from './test-chain.ts';

const FIXTURE = { l1Fee: 2_770_489_333n };

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof AgentpayError) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('GasPricer on a fork (rule 8)', () => {
  it('throws FORK_L1_PRICING at construction without a recorded L1 fee fixture', () => {
    const { client } = fakeChain();
    expect(codeOf(() => new GasPricer({ client, network: 'base-fork' }))).toBe(
      ErrorCode.FORK_L1_PRICING,
    );
  });

  it("refuses a fixture that carries a fork's signature (0, or anvil's flat fee)", () => {
    const { client } = fakeChain();
    for (const l1Fee of [0n, ANVIL_OPTIMISM_FLAT_L1_FEE]) {
      expect(
        codeOf(() => new GasPricer({ client, network: 'base-fork', l1FeeFixture: { l1Fee } })),
      ).toBe(ErrorCode.FORK_L1_PRICING);
    }
  });

  it('prices L1 from the fixture and never asks the fork', async () => {
    const { client, state } = fakeChain();
    const pricer = new GasPricer({ client, network: 'base-fork', l1FeeFixture: FIXTURE });
    expect(await pricer.l1Fee()).toBe(FIXTURE.l1Fee);
    expect(state.calls.some((c) => c.method === 'eth_call')).toBe(false);
  });

  it('quotes one settlement in USDC: (gasPrice x gas + l1Fee) through the quoter', async () => {
    const { client, state } = fakeChain();
    const pricer = new GasPricer({ client, network: 'base-fork', l1FeeFixture: FIXTURE });
    const wei = state.gasPrice * FALLBACK_GAS + FIXTURE.l1Fee;
    const cost = await pricer.gasCost();
    expect(cost).toEqual({
      l2Fee: state.gasPrice * FALLBACK_GAS,
      l1Fee: FIXTURE.l1Fee,
      wei,
      usdc: state.usdcForWei(wei),
    });
    expect(await pricer.gasUsdc()).toBe(state.usdcForWei(wei));
  });

  it('parses the e2e fixture file shape', () => {
    expect(fromWire(L1FeeFixtureSchema, { l1Fee: '2770489333', block: 53746400 })).toEqual(FIXTURE);
    expect(() => fromWire(L1FeeFixtureSchema, { l1Fee: '-1' })).toThrow();
  });

  it('parses an already-parsed fixture (a bigint) to itself', () => {
    expect(L1FeeFixtureSchema.parse(FIXTURE)).toEqual(FIXTURE);
    expect(() => L1FeeFixtureSchema.parse({ l1Fee: -1n })).toThrow();
  });

  it('lets a parsed base-fork ServeConfig parse again, unchanged', () => {
    const once = parseServeConfig({
      network: 'base-fork',
      rpcUrl: 'http://127.0.0.1:8545',
      receiver: RECEIVER,
      executorKey: EXECUTOR_KEY,
      routes: { 'GET /v1/echo': { price: '$0.001', description: 'echo' } },
      dataDir: '/tmp/agentpay-serve',
      l1FeeFixture: { l1Fee: '2770489333' },
    });
    expect(once.l1FeeFixture).toEqual(FIXTURE);
    expect(parseServeConfig(once)).toEqual(once);
  });
});

describe('GasPricer quotes gas once per Base block', () => {
  /** A pricer on a clock the test moves, and the RPC reads of its gas so far. */
  function clocked(init: Parameters<typeof fakeChain>[0] = {}) {
    const chain = fakeChain(init);
    const clock = { ms: 1_000_000 };
    const pricer = new GasPricer({ client: chain.client, network: 'base', now: () => clock.ms });
    const reads = (method: string) => chain.state.calls.filter((c) => c.method === method).length;
    return { ...chain, clock, pricer, reads };
  }

  it('serves N calls inside the window (concurrent ones too) off one gas-price read and one quoter call', async () => {
    const { pricer, reads, clock } = clocked();
    const first = await Promise.all([pricer.gasUsdc(), pricer.gasCost(), pricer.gasUsdc()]);
    clock.ms += GAS_QUOTE_TTL_MS - 1;
    const later = await Promise.all([pricer.gasUsdc(), pricer.gasCost(), pricer.gasUsdc()]);
    expect(later).toEqual(first);
    expect(reads('eth_gasPrice')).toBe(1);
    // One GasPriceOracle.getL1Fee and one QuoterV2 call.
    expect(reads('eth_call')).toBe(2);
  });

  it('reads afresh once the window has passed', async () => {
    const { pricer, reads, clock, state } = clocked();
    const before = await pricer.gasUsdc();
    clock.ms += GAS_QUOTE_TTL_MS;
    state.gasPrice *= 2n;
    const after = await pricer.gasUsdc();
    expect(after).toBeGreaterThan(before);
    expect(reads('eth_gasPrice')).toBe(2);
    expect(reads('eth_call')).toBe(4);
  });

  it('does not keep a failed read: the next call inside the window reads again', async () => {
    let quoterDown = true;
    const { pricer, reads } = clocked({
      usdcForWei: (wei) => {
        if (quoterDown) throw new Error('quoter down');
        return (wei * 2_231n) / 10n ** 12n + 1n;
      },
    });
    await expect(pricer.gasUsdc()).rejects.toThrow();
    quoterDown = false;
    await expect(pricer.gasUsdc()).resolves.toBeGreaterThan(0n);
    expect(reads('eth_gasPrice')).toBe(2);
  });

  it('quotes afresh on every call with quoteTtlMs 0', async () => {
    const { client, state } = fakeChain();
    const pricer = new GasPricer({
      client,
      network: 'base-fork',
      l1FeeFixture: FIXTURE,
      quoteTtlMs: 0,
    });
    await pricer.gasUsdc();
    await pricer.gasUsdc();
    expect(state.calls.filter((c) => c.method === 'eth_gasPrice')).toHaveLength(2);
  });
});

describe('GasPricer on Base mainnet', () => {
  it('prices L1 with GasPriceOracle.getL1Fee of the template type-4 tx', async () => {
    const { client, state } = fakeChain({ l1Fee: 3_048_803_406n });
    const pricer = new GasPricer({ client, network: 'base' });
    expect(await pricer.l1Fee()).toBe(3_048_803_406n);
    const tx = rpcParams(state, 'eth_call')[0] as { to: Hex; data: Hex };
    expect(isAddressEqual(tx.to, ADDR.GAS_PRICE_ORACLE)).toBe(true);
    const { functionName, args } = decodeFunctionData({ abi: GAS_PRICE_ORACLE_ABI, data: tx.data });
    expect(functionName).toBe('getL1Fee');
    expect(args[0]).toBe(l1FeeTemplateTx(FALLBACK_GAS));
  });

  it('refuses an L1 fixture: mainnet prices from the oracle only', () => {
    const { client } = fakeChain();
    expect(codeOf(() => new GasPricer({ client, network: 'base', l1FeeFixture: FIXTURE }))).toBe(
      ErrorCode.FORK_L1_PRICING,
    );
  });

  it('refuses to read L1 cost when the "mainnet" RPC is really anvil', async () => {
    const { client } = fakeChain({ clientVersion: 'anvil/v1.7.1' });
    const pricer = new GasPricer({ client, network: 'base' });
    await expect(pricer.l1Fee()).rejects.toMatchObject({ code: ErrorCode.FORK_L1_PRICING });
  });

  it('builds a representative ~2 KB first-payment type-4 tx as the template', () => {
    const template = l1FeeTemplateTx();
    const tx = parseTransaction(template);
    expect(tx.type).toBe('eip7702');
    expect(tx.authorizationList).toHaveLength(1);
    expect(size(template)).toBeGreaterThan(1_500);
    expect(size(template)).toBeLessThan(3_000);
  });
});
