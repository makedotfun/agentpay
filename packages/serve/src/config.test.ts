import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR, CHANNEL_DEFAULTS } from '@agentpay/core';
import { x402ResourceServer } from '@x402/core/server';
import { InMemoryChannelStorage } from '@x402/evm/batch-settlement/server';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import type { ChannelChain } from './channels/chain.ts';
import { ChannelManager } from './channels/manager.ts';
import {
  MAX_CLAIM_INTERVAL_SECS,
  parseServeConfig,
  RELAY_MAX_COMPUTE_UNITS,
  RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS,
  type ServeConfigInput,
} from './config.ts';
import { Relayer } from './relayer/relayer.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER } from './relayer/test-chain.ts';
import { MAX_VALID_TO_SECONDS } from './relayer/verify.ts';
import { inProcessFacilitator, MIN_DEPOSIT, NETWORK } from './server/facilitator.ts';
import { openLedger } from './store/ledger.ts';

const BASE_CONFIG: ServeConfigInput = {
  network: 'base',
  rpcUrl: 'http://127.0.0.1:8545',
  receiver: '0x00000000000000000000000000000000000000bb',
  executorKey: `0x${'01'.repeat(32)}`,
  routes: { 'GET /v1/echo': { price: 1000, description: 'echo' } },
  dataDir: '/tmp/agentpay',
};

let dataDir: string | undefined;

afterEach(() => {
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
  vi.restoreAllMocks();
});

const FEE_TO = '0x00000000000000000000000000000000000000cc';

describe('parseServeConfig', () => {
  it('keeps relay mode, and with it the quote route and the fee, off by default', () => {
    const config = parseServeConfig(BASE_CONFIG);
    expect(config.relayThirdParty).toBe(false);
    expect(config.fee).toBeUndefined();
  });

  it('keeps the per-IP rate limit off by default, and takes perMinute and burst', () => {
    expect(parseServeConfig(BASE_CONFIG).rateLimit).toBeUndefined();
    const rateLimit = { perMinute: 30, burst: 10 };
    expect(parseServeConfig({ ...BASE_CONFIG, rateLimit }).rateLimit).toEqual(rateLimit);
  });

  it('refuses a rate limit that is not two positive whole numbers', () => {
    for (const rateLimit of [
      { perMinute: 0, burst: 10 },
      { perMinute: 30, burst: 0 },
      { perMinute: 1.5, burst: 10 },
      { perMinute: 30 },
      { perMinute: 30, burst: 10, windowMs: 1 },
    ]) {
      expect(() =>
        parseServeConfig({ ...BASE_CONFIG, rateLimit: rateLimit as ServeConfigInput['rateLimit'] }),
      ).toThrow(ZodError);
    }
  });

  it('turns relay mode on with a fee, defaulting bps to 25 and minAmount to 0', () => {
    const config = parseServeConfig({
      ...BASE_CONFIG,
      relayThirdParty: true,
      fee: { to: FEE_TO },
    });
    expect(config.relayThirdParty).toBe(true);
    expect(config.fee).toEqual({ bps: 25, minAmount: 0n, to: getAddress(FEE_TO) });
  });

  it('reads the fee floor as USDC units or dollars', () => {
    const relay = { ...BASE_CONFIG, relayThirdParty: true };
    const units = parseServeConfig({ ...relay, fee: { to: FEE_TO, bps: 0, minAmount: '2500' } });
    expect(units.fee).toMatchObject({ bps: 0, minAmount: 2_500n });
    const dollars = parseServeConfig({ ...relay, fee: { to: FEE_TO, minAmount: '$0.01' } });
    expect(dollars.fee).toMatchObject({ bps: 25, minAmount: 10_000n });
  });

  it.each([
    ['relayThirdParty without a fee', { relayThirdParty: true }, 'fee'],
    ['a fee without relayThirdParty', { fee: { to: FEE_TO } }, 'fee'],
    [
      'a fee paid to the executor itself',
      {
        relayThirdParty: true,
        fee: { to: privateKeyToAccount(BASE_CONFIG.executorKey as `0x${string}`).address },
      },
      'fee',
    ],
    ['a fee above 100%', { relayThirdParty: true, fee: { to: FEE_TO, bps: 10_001 } }, 'fee'],
    ['a fractional bps', { relayThirdParty: true, fee: { to: FEE_TO, bps: 2.5 } }, 'fee'],
    ['a negative fee floor', { relayThirdParty: true, fee: { to: FEE_TO, minAmount: -1 } }, 'fee'],
    ['a fee to no address', { relayThirdParty: true, fee: { to: '0x1234' } }, 'fee'],
  ])('refuses %s at boot', (_name, patch, path) => {
    try {
      parseServeConfig({ ...BASE_CONFIG, ...patch });
    } catch (error) {
      expect(error).toBeInstanceOf(ZodError);
      expect((error as ZodError).issues.map((i) => i.path[0])).toContain(path);
      return;
    }
    throw new Error('expected a ZodError');
  });

  it('fills the defaults', () => {
    const config = parseServeConfig(BASE_CONFIG);
    expect(config.maxValidToSeconds).toBe(MAX_VALID_TO_SECONDS);
    expect(config.faults).toEqual([]);
    expect(config.routes['GET /v1/echo']).toEqual({
      price: 1000n,
      description: 'echo',
      schemes: ['exact', 'batch-settlement', 'agentpay-swap'],
    });
    expect(config.receiver).toBe(getAddress(BASE_CONFIG.receiver));
    expect(config.claimIntervalSecs).toBe(900);
    expect(config.settleIntervalSecs).toBe(3_600);
  });

  it('takes a claim interval up to the withdrawDelay less a manager tick and a confirmation margin', () => {
    expect(MAX_CLAIM_INTERVAL_SECS).toBe(CHANNEL_DEFAULTS.withdrawDelay - 60 - 600);
    const config = parseServeConfig({
      ...BASE_CONFIG,
      claimIntervalSecs: MAX_CLAIM_INTERVAL_SECS,
      settleIntervalSecs: 60,
    });
    expect(config).toMatchObject({ claimIntervalSecs: 85_740, settleIntervalSecs: 60 });
    expect(() =>
      parseServeConfig({ ...BASE_CONFIG, claimIntervalSecs: MAX_CLAIM_INTERVAL_SECS + 1 }),
    ).toThrow(/at most 85740s: the channels' withdrawDelay \(86400s\)/);
  });

  it("bounds the claim interval by the channel manager's own tick, as serve() builds it", async () => {
    const timer = vi.spyOn(globalThis, 'setInterval');
    const chain: ChannelChain = {
      channel: () => Promise.reject(new Error('no channels')),
      pendingSettle: async () => 0n,
      isBlacklisted: async () => false,
      watchWithdrawals: () => () => {},
    };
    // No tickSecs, as index.ts passes none.
    const manager = new ChannelManager({
      facilitator: { settle: () => Promise.reject(new Error('nothing to settle')) },
      storage: new InMemoryChannelStorage(),
      chain,
      receiver: RECEIVER,
    });
    manager.start();
    await manager.stop();
    const tickSecs = CHANNEL_DEFAULTS.withdrawDelay - 600 - MAX_CLAIM_INTERVAL_SECS;
    expect(timer).toHaveBeenCalledWith(expect.any(Function), tickSecs * 1000);
  });

  it('bounds the claim interval by the withdrawDelay the batch-settlement 402 advertises', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'agentpay-config-'));
    const chain = fakeChain();
    const ledger = openLedger({ dataDir });
    const facilitator = inProcessFacilitator({
      client: chain.client,
      account: privateKeyToAccount(EXECUTOR_KEY),
      relayer: new Relayer({
        client: chain.client,
        executorKey: EXECUTOR_KEY,
        receiver: RECEIVER,
        ledger,
      }),
      receiver: RECEIVER,
      channelsDir: join(dataDir, 'channels'),
    });
    const server = new x402ResourceServer(facilitator.client).register(
      NETWORK,
      facilitator.batchSettlement,
    );
    await server.initialize();
    const [batch] = await server.buildPaymentRequirements({
      scheme: 'batch-settlement',
      network: NETWORK,
      payTo: RECEIVER,
      price: { asset: ADDR.USDC, amount: '1000', extra: { name: 'USD Coin', version: '2' } },
      extra: { minDeposit: MIN_DEPOSIT },
    });
    ledger.close();
    expect(batch?.extra).toMatchObject({ withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay });
  });

  it('reads prices as USDC units or dollars, and keeps schemes in the 402 order', () => {
    const config = parseServeConfig({
      ...BASE_CONFIG,
      routes: {
        'GET /a': { price: '$0.001', description: 'a', schemes: ['agentpay-swap', 'exact'] },
        'POST /b': { price: '2500', description: 'b' },
        'GET /c': { price: 7n, description: 'c' },
      },
    });
    expect(config.routes['GET /a']).toMatchObject({
      price: 1000n,
      schemes: ['exact', 'agentpay-swap'],
    });
    expect(config.routes['POST /b']?.price).toBe(2500n);
    expect(config.routes['GET /c']?.price).toBe(7n);
  });

  it.each([
    ['a zero price', { routes: { 'GET /a': { price: 0, description: 'a' } } }],
    ['a route without a method', { routes: { '/a': { price: 1, description: 'a' } } }],
    [
      'a route over serve’s own paths',
      { routes: { 'POST /agentpay/v1/pay': { price: 1, description: 'a' } } },
    ],
    ['no routes', { routes: {} }],
    ['an unknown fault', { faults: ['crash-everything'] }],
    ['a short executor key', { executorKey: '0x01' }],
    ['an unknown key', { relay: 'ezo' }],
    ['a claim interval past the withdrawDelay less tick and margin', { claimIntervalSecs: 85_741 }],
    [
      'a claim interval as long as the withdrawDelay',
      { claimIntervalSecs: CHANNEL_DEFAULTS.withdrawDelay },
    ],
    ['a claim interval past the withdrawDelay', { claimIntervalSecs: 172_800 }],
    ['a zero claim interval', { claimIntervalSecs: 0 }],
    ['a fractional claim interval', { claimIntervalSecs: 1.5 }],
    ['a zero settle interval', { settleIntervalSecs: 0 }],
    ['a negative settle interval', { settleIntervalSecs: -1 }],
  ])('refuses %s', (_name, patch) => {
    expect(() => parseServeConfig({ ...BASE_CONFIG, ...patch })).toThrow(ZodError);
  });
});

describe('parseServeConfig: the solana block', () => {
  const SOLANA = {
    network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    rpcUrl: 'http://127.0.0.1:8899',
    payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    feePayerKeyFile: '/etc/agentpay/fee-payer.json',
  };

  it('keeps Solana off when absent', () => {
    expect(parseServeConfig(BASE_CONFIG).solana).toBeUndefined();
  });

  it("defaults the mint to the network's USDC, message versions to [0] and sponsorship off", () => {
    expect(parseServeConfig({ ...BASE_CONFIG, solana: SOLANA }).solana).toEqual({
      ...SOLANA,
      mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      transactionVersions: [0],
      ataCreationSponsored: false,
    });
    const mainnet = parseServeConfig({
      ...BASE_CONFIG,
      solana: { ...SOLANA, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
    }).solana;
    expect(mainnet?.mint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  });

  it('takes a mint, the message versions in order and sponsored account creation', () => {
    const mint = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
    const solana = parseServeConfig({
      ...BASE_CONFIG,
      solana: { ...SOLANA, mint, transactionVersions: [1, 0, 1], ataCreationSponsored: true },
    }).solana;
    expect(solana).toMatchObject({ mint, transactionVersions: [0, 1], ataCreationSponsored: true });
  });

  it('reads a parsed config again unchanged, as serve() does', () => {
    const once = parseServeConfig({ ...BASE_CONFIG, solana: SOLANA });
    expect(parseServeConfig(once).solana).toEqual(once.solana);
  });

  it.each([
    ["a local validator's own CAIP-2 id", { network: 'solana:localnet' }],
    ['an EVM network', { network: 'eip155:8453' }],
    ['an EVM payTo', { payTo: '0x00000000000000000000000000000000000000bb' }],
    ['a mint that is not base58', { mint: 'not-a-mint' }],
    ['a websocket RPC', { rpcUrl: 'wss://api.devnet.solana.com' }],
    ['no key file', { feePayerKeyFile: '' }],
    ['no message version', { transactionVersions: [] }],
    ['an unknown message version', { transactionVersions: [2] }],
    ['an unknown key', { maxSplits: 2 }],
  ])('refuses %s', (_name, patch) => {
    expect(() => parseServeConfig({ ...BASE_CONFIG, solana: { ...SOLANA, ...patch } })).toThrow(
      ZodError,
    );
  });
});

describe('parseServeConfig: the Solana send relay', () => {
  const SOLANA = {
    network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    rpcUrl: 'http://127.0.0.1:8899',
    payTo: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    feePayerKeyFile: '/etc/agentpay/fee-payer.json',
  };
  const FEE_WALLET = '3Kz9dGQZ6hrFpyN2iXmLJbVq8zm3eMDRjkvhQ8U6xhpX';
  const RELAY = { relayThirdParty: true, fee: { bps: 25, minAmount: 1000, to: FEE_TO } };

  it('takes a fee wallet and the rent of a created account, in relay mode', () => {
    const solana = parseServeConfig({
      ...BASE_CONFIG,
      ...RELAY,
      solana: { ...SOLANA, relayFeeTo: FEE_WALLET, relayRentUsdc: '$0.40' },
    }).solana;
    expect(solana).toMatchObject({ relayFeeTo: FEE_WALLET, relayRentUsdc: 400_000n });
  });

  it("takes the relay's compute budget caps, unset by default (the relay's defaults apply)", () => {
    const solana = parseServeConfig({
      ...BASE_CONFIG,
      ...RELAY,
      solana: { ...SOLANA, relayMaxComputeUnits: 60_000, relayMaxPriorityFeeMicroLamports: 0 },
    }).solana;
    expect(solana).toMatchObject({
      relayMaxComputeUnits: 60_000,
      relayMaxPriorityFeeMicroLamports: 0,
    });
    const plain = parseServeConfig({ ...BASE_CONFIG, ...RELAY, solana: SOLANA }).solana;
    expect(plain?.relayMaxComputeUnits).toBeUndefined();
    expect(plain?.relayMaxPriorityFeeMicroLamports).toBeUndefined();
    expect([RELAY_MAX_COMPUTE_UNITS, RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS]).toEqual([
      120_000, 10_000,
    ]);
  });

  it('leaves both unset by default: the fee goes to payTo and no account is funded', () => {
    const solana = parseServeConfig({ ...BASE_CONFIG, ...RELAY, solana: SOLANA }).solana;
    expect(solana?.relayFeeTo).toBeUndefined();
    expect(solana?.relayRentUsdc).toBeUndefined();
  });

  it('reads a parsed relay config again unchanged', () => {
    const once = parseServeConfig({
      ...BASE_CONFIG,
      ...RELAY,
      solana: { ...SOLANA, relayFeeTo: FEE_WALLET, relayRentUsdc: 400_000 },
    });
    expect(parseServeConfig(once).solana).toEqual(once.solana);
  });

  it.each([
    ['a fee wallet without relay mode', {}, { relayFeeTo: FEE_WALLET }],
    ['a relay rent without relay mode', {}, { relayRentUsdc: 400_000 }],
    ['an EVM fee wallet', RELAY, { relayFeeTo: '0x00000000000000000000000000000000000000cc' }],
    ['a zero rent', RELAY, { relayRentUsdc: 0 }],
    ['a compute unit cap without relay mode', {}, { relayMaxComputeUnits: 60_000 }],
    ['a price cap without relay mode', {}, { relayMaxPriorityFeeMicroLamports: 100 }],
    ['a zero compute unit cap', RELAY, { relayMaxComputeUnits: 0 }],
    ['a compute unit cap above 1 400 000', RELAY, { relayMaxComputeUnits: 1_400_001 }],
    ['a negative price cap', RELAY, { relayMaxPriorityFeeMicroLamports: -1 }],
    ['a fractional price cap', RELAY, { relayMaxPriorityFeeMicroLamports: 1.5 }],
    ['a rent that is not USDC', RELAY, { relayRentUsdc: '0.4 USDC' }],
    [
      'a fee schedule that charges nothing',
      { relayThirdParty: true, fee: { bps: 0, minAmount: 0, to: FEE_TO } },
      {},
    ],
  ])('refuses %s', (_name, top, patch) => {
    expect(() =>
      parseServeConfig({ ...BASE_CONFIG, ...top, solana: { ...SOLANA, ...patch } }),
    ).toThrow(ZodError);
  });

  it.each([
    ['left at its default', { bps: 25 }, '11200'],
    ['set to 0 beside a positive bps', { bps: 25, minAmount: 0 }, '11200'],
  ])(
    'refuses a fee.minAmount %s in Solana relay mode, naming the worst case at the caps',
    (_name, fee, lamports) => {
      let issues: string[] = [];
      try {
        parseServeConfig({
          ...BASE_CONFIG,
          relayThirdParty: true,
          fee: { ...fee, to: FEE_TO },
          solana: SOLANA,
        });
      } catch (error) {
        if (!(error instanceof ZodError)) throw error;
        issues = error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      }
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatch(/^fee\.minAmount: /);
      expect(issues[0]).toContain(`${lamports} lamports`);
      expect(issues[0]).toContain('relayMaxComputeUnits');
    },
  );

  it('sizes the refusal of a zero fee.minAmount to the configured caps', () => {
    let message = '';
    try {
      parseServeConfig({
        ...BASE_CONFIG,
        relayThirdParty: true,
        fee: { bps: 25, to: FEE_TO },
        solana: { ...SOLANA, relayMaxComputeUnits: 200_000, relayMaxPriorityFeeMicroLamports: 1 },
      });
    } catch (error) {
      if (!(error instanceof ZodError)) throw error;
      message = error.issues.map((i) => i.message).join('; ');
    }
    // 2 signatures × 5 000 + ceil(200 000 × 1 / 10^6) = 10 001 lamports.
    expect(message).toContain('10001 lamports');
    expect(
      parseServeConfig({
        ...BASE_CONFIG,
        relayThirdParty: true,
        fee: { bps: 25, minAmount: 1, to: FEE_TO },
        solana: SOLANA,
      }).fee,
    ).toMatchObject({ minAmount: 1n });
  });

  it('keeps a zero fee schedule for Base relay mode without a solana block', () => {
    const config = parseServeConfig({
      ...BASE_CONFIG,
      relayThirdParty: true,
      fee: { bps: 0, minAmount: 0, to: FEE_TO },
    });
    expect(config.fee).toMatchObject({ bps: 0, minAmount: 0n });
  });
});
