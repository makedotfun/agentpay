import { computeChannelId } from '@x402/evm/batch-settlement';
import { type Address, encodeAbiParameters, getAddress, type Hex, keccak256, toBytes } from 'viem';
import { describe, expect, it } from 'vitest';
import { ADDR, CHANNEL_DEFAULTS } from './chain.ts';
import { appDataOf, caliburNonce, channelIdOf, intentHash, laneOf } from './ids.ts';
import { type ChannelConfig, type PayIntent, ZERO_ADDRESS } from './types.ts';

const B: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TREASURY: Address = '0x70997970C51812Dc3A010c7D01B50E20D17Dc79C';
const PAYER: Address = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';

describe('laneOf', () => {
  it('gives two receivers different lanes', () => {
    expect(laneOf(B)).not.toBe(laneOf(TREASURY));
  });
  it('fits in 192 bits', () => {
    const receivers: Address[] = [B, TREASURY, ZERO_ADDRESS, ADDR.CALIBUR];
    for (const r of receivers) {
      expect(laneOf(r)).toBeGreaterThanOrEqual(0n);
      expect(laneOf(r)).toBeLessThan(1n << 192n);
    }
  });
  it('is the top 192 bits of keccak256(abi.encode(receiver, uint64 laneIndex))', () => {
    const word = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint64' }], [B, 7n]));
    expect(laneOf(B, 7n)).toBe(BigInt(word) >> 64n);
    expect(laneOf(B)).toBe(laneOf(B, 0n));
    expect(laneOf(B, 1n)).not.toBe(laneOf(B, 0n));
  });
  it('does not depend on address case', () => {
    expect(laneOf(B.toLowerCase() as Hex)).toBe(laneOf(getAddress(B)));
  });
  it('refuses a laneIndex outside uint64', () => {
    expect(() => laneOf(B, -1n)).toThrow(RangeError);
    expect(() => laneOf(B, 1n << 64n)).toThrow(RangeError);
  });
});

describe('caliburNonce', () => {
  it('packs lane << 64 | seq and splits back', () => {
    const lane = laneOf(B);
    const nonce = caliburNonce(lane, 5n);
    expect(nonce >> 64n).toBe(lane);
    expect(nonce & ((1n << 64n) - 1n)).toBe(5n);
    expect(nonce).toBeLessThan(1n << 256n);
  });
  it('refuses a lane past uint192 or a seq past uint64', () => {
    expect(() => caliburNonce(1n << 192n, 0n)).toThrow(RangeError);
    expect(() => caliburNonce(0n, 1n << 64n)).toThrow(RangeError);
  });
});

describe('appDataOf', () => {
  it('is keccak256 of the utf8 payment id', () => {
    expect(appDataOf('pay_0123456789abcdef')).toBe(keccak256(toBytes('pay_0123456789abcdef')));
    expect(appDataOf('é')).toBe(keccak256('0xc3a9'));
  });
});

describe('intentHash', () => {
  const intent: PayIntent = {
    v: 2,
    chainId: 8453,
    payer: PAYER,
    receiver: B,
    buyToken: ADDR.USDC,
    buyAmount: 10_000_000n,
    sellToken: ADDR.WETH,
    sellAmountMax: 4_534_354_802_608_122n,
    validTo: 1_793_941_455,
    lane: laneOf(B),
    seq: 0n,
    appData: appDataOf('pay_0123456789abcdef'),
  };

  it('is stable for one intent and a 32-byte hash', () => {
    expect(intentHash(intent)).toBe(intentHash({ ...intent }));
    expect(intentHash(intent)).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it('changes when any field changes', () => {
    const base = intentHash(intent);
    const variants: PayIntent[] = [
      { ...intent, buyAmount: intent.buyAmount + 1n },
      { ...intent, sellAmountMax: intent.sellAmountMax - 1n },
      { ...intent, receiver: TREASURY },
      { ...intent, validTo: intent.validTo + 1 },
      { ...intent, seq: 1n },
      { ...intent, lane: laneOf(B, 1n) },
      { ...intent, appData: appDataOf('pay_other_000000000') },
      { ...intent, gasLeg: { to: B, amount: 1n } },
      { ...intent, fee: { to: B, amount: 1n } },
    ];
    const hashes = new Set(variants.map(intentHash));
    expect(hashes.size).toBe(variants.length);
    expect(hashes.has(base)).toBe(false);
  });
  it('encodes an absent fee as (address(0), 0)', () => {
    expect(intentHash({ ...intent, fee: { to: ZERO_ADDRESS, amount: 0n } })).toBe(
      intentHash(intent),
    );
  });
});

describe('channelIdOf (getChannelId semantics)', () => {
  const config: ChannelConfig = {
    payer: PAYER,
    payerAuthorizer: ZERO_ADDRESS,
    receiver: B,
    receiverAuthorizer: TREASURY,
    token: ADDR.USDC,
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
    salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
  };
  // `cast call 0x4020…0003 'getChannelId((address,address,address,address,address,uint40,bytes32))'`
  // with this config on Base at FORK_BLOCK 53746400 (foundry 1.7.1, 2026-11-05). The e2e
  // fork-ready surface repeats the eth_call live on the fork.
  const ON_CHAIN = '0x8dbbc4cdb9deb6e7f11a03a325cfa4ccffb9edb27173026f79ca57326b1f82ac';

  it('matches the contract and @x402/evm, and is not keccak256(abi.encode(config))', () => {
    const abiEncoded = keccak256(
      encodeAbiParameters(
        [
          {
            type: 'tuple',
            components: [
              { name: 'payer', type: 'address' },
              { name: 'payerAuthorizer', type: 'address' },
              { name: 'receiver', type: 'address' },
              { name: 'receiverAuthorizer', type: 'address' },
              { name: 'token', type: 'address' },
              { name: 'withdrawDelay', type: 'uint40' },
              { name: 'salt', type: 'bytes32' },
            ],
          },
        ],
        [config],
      ),
    );
    expect(channelIdOf(config)).toBe(ON_CHAIN);
    expect(computeChannelId(config, 8453)).toBe(ON_CHAIN);
    expect(abiEncoded).not.toBe(ON_CHAIN);
  });
  it('is bound to the chain', () => {
    expect(channelIdOf(config, 84532)).not.toBe(ON_CHAIN);
  });
});
