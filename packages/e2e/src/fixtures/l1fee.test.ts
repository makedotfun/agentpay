import { readFileSync } from 'node:fs';
import { ANVIL_OPTIMISM_FLAT_L1_FEE, FORK_BLOCK } from '@agentpay/core';
import { describe, expect, it } from 'vitest';
import { loadL1FeeFixture } from './l1fee.ts';

describe('l1fee-53746400.json', () => {
  const fixture = loadL1FeeFixture();

  it('is for Base at FORK_BLOCK', () => {
    expect(fixture.chainId).toBe(8453);
    expect(fixture.forkBlock).toBe(FORK_BLOCK);
    expect(fixture.gasPriceOracle).toBe('0x420000000000000000000000000000000000000F');
  });

  it('holds every line of the evidence file verbatim', () => {
    // `source` names the evidence file kept beside the fixture, byte for byte as recorded.
    const evidence = readFileSync(new URL(fixture.source, import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => l.trim());
    expect(evidence).toHaveLength(fixture.txs.length);
    evidence.forEach((line, i) => {
      const m =
        /^(0x[0-9a-f]{64}) rawbytes=(\d+) l1Fee\(wei\)=(\d+) .* l1FeeUpperBound=(\d+) /.exec(line);
      expect(m, line).not.toBeNull();
      const tx = fixture.txs[i];
      expect(tx?.hash).toBe(m?.[1]);
      expect(tx?.rawBytes).toBe(Number(m?.[2]));
      expect(tx?.l1FeeWei).toBe(BigInt(m?.[3] ?? ''));
      expect(tx?.l1FeeUpperBoundWei).toBe(BigInt(m?.[4] ?? ''));
    });
  });

  it('carries the real base fee at FORK_BLOCK from the same evidence set', () => {
    const recorded = readFileSync(
      new URL('./base-basefee-53746400.txt', import.meta.url),
      'utf8',
    ).trim();
    expect(fixture.l2BaseFeeWei).toBe(BigInt(recorded));
  });

  it('is never a fork signature: no fee is 0 or anvil -n optimism flat fee', () => {
    for (const tx of fixture.txs) {
      expect(tx.l1FeeWei).not.toBe(0n);
      expect(tx.l1FeeWei).not.toBe(ANVIL_OPTIMISM_FLAT_L1_FEE);
      expect(tx.l1FeeUpperBoundWei).toBeGreaterThan(tx.l1FeeWei);
    }
  });
});
