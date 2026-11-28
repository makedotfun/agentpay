import {
  BATCH_SETTLEMENT_ADDRESS,
  ERC3009_DEPOSIT_COLLECTOR_ADDRESS,
  PERMIT2_ADDRESS,
} from '@x402/evm';
import { getAddress, isHex, keccak256, size, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ADDR,
  BASE,
  CALIBUR_DELEGATES,
  CHANNEL_DEFAULTS,
  CODEHASH,
  DEFAULT_DELEGATE,
  DELEGATE_ALLOWLIST,
  FORK_BLOCK,
  PROXY_IMPL,
  PROXY_SLOT,
} from './chain.ts';

const EMPTY_CODEHASH = keccak256('0x');
const proxyPins = Object.values(PROXY_IMPL).filter((pin) => pin !== undefined);

describe('chain constants', () => {
  it('pins Base mainnet and the fork block', () => {
    expect(BASE).toEqual({ id: 8453, caip2: `eip155:${BASE.id}` });
    expect(FORK_BLOCK).toBe(53_746_400n);
  });

  it('writes every address checksummed', () => {
    const addresses = [...Object.values(ADDR), ...proxyPins.map((pin) => pin.implementation)];
    for (const address of addresses) expect(address).toBe(getAddress(address));
  });

  it('allows exactly the three 7702 delegates: both Calibur deployments and Simple7702Account', () => {
    expect(DELEGATE_ALLOWLIST).toHaveLength(3);
    expect(DELEGATE_ALLOWLIST).toEqual([ADDR.CALIBUR, ADDR.CALIBUR_V1_1, ADDR.SIMPLE_7702]);
    expect(ADDR.CALIBUR).toBe('0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00');
    expect(ADDR.CALIBUR_V1_1).toBe('0x000000005c84F8Fd50b21CAC312528A64437030e');
  });

  it('signs for both Calibur deployments and first-delegates to v1.0.0 only', () => {
    expect(CALIBUR_DELEGATES).toEqual([ADDR.CALIBUR, ADDR.CALIBUR_V1_1]);
    expect(DEFAULT_DELEGATE).toBe(ADDR.CALIBUR);
    expect(CODEHASH.CALIBUR_V1_1).toBe(
      '0xba697585ba58ba66ebd095ab4c7f980ed42ad115b2e3bb9b5b9bdf167bf08b1b',
    );
  });

  it('agrees with the addresses @x402/evm 2.32.0 settles through', () => {
    expect(ADDR.X402_BATCH_SETTLEMENT).toBe(BATCH_SETTLEMENT_ADDRESS);
    expect(ADDR.ERC3009_DEPOSIT_COLLECTOR).toBe(ERC3009_DEPOSIT_COLLECTOR_ADDRESS);
    expect(ADDR.PERMIT2).toBe(PERMIT2_ADDRESS);
  });

  it('keeps the channel withdraw delay inside the contract bounds', () => {
    expect(CHANNEL_DEFAULTS.withdrawDelay).toBeGreaterThanOrEqual(900);
    expect(CHANNEL_DEFAULTS.withdrawDelay).toBeLessThanOrEqual(2_592_000);
  });
});

describe('code-hash pins', () => {
  it('pins every ADDR entry and nothing else', () => {
    expect(Object.keys(CODEHASH).sort()).toEqual(Object.keys(ADDR).sort());
  });

  it('pins real code: a 32-byte hash, never keccak256(0x)', () => {
    const hashes = [...Object.values(CODEHASH), ...proxyPins.map((pin) => pin.codehash)];
    for (const hash of hashes) {
      expect(isHex(hash) && size(hash) === 32).toBe(true);
      expect(hash).not.toBe(EMPTY_CODEHASH);
    }
  });

  it('derives the proxy slots from their definitions', () => {
    expect(PROXY_SLOT.EIP1967).toBe(
      toHex(BigInt(keccak256(toHex('eip1967.proxy.implementation'))) - 1n, { size: 32 }),
    );
    expect(PROXY_SLOT.ZEPPELINOS).toBe(keccak256(toHex('org.zeppelinos.proxy.implementation')));
  });

  it('pins the implementation behind USDC and the gas price oracle', () => {
    expect(Object.keys(PROXY_IMPL).sort()).toEqual(['GAS_PRICE_ORACLE', 'USDC']);
    for (const pin of proxyPins) {
      expect(Object.values(PROXY_SLOT)).toContain(pin.slot);
      expect(Object.values(ADDR)).not.toContain(pin.implementation);
    }
  });
});
