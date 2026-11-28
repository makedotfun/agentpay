// The recorded L1 fee fixture (L1 cost is never read off the fork). A gas pricer is handed this
// instead of an RPC; it holds the fork proof's GasPriceOracle readings verbatim from
// l1fee-estimate-53746400.txt beside it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BASE, FORK_BLOCK } from '@agentpay/core';
import type { Address, Hash } from 'viem';

export const L1FEE_FIXTURE_FILE: string = fileURLToPath(
  new URL('./l1fee-53746400.json', import.meta.url),
);

export interface L1FeeTx {
  run: string;
  kind: string;
  hash: Hash;
  rawBytes: number;
  l1FeeWei: bigint;
  l1FeeUpperBoundWei: bigint;
}

export interface L1FeeFixture {
  source: string;
  method: string;
  caveat: string;
  chainId: number;
  forkBlock: bigint;
  gasPriceOracle: Address;
  l2BaseFeeWei: bigint;
  txs: L1FeeTx[];
}

/** The fixture with its wei amounts as bigints; throws if it is not for Base at FORK_BLOCK. */
export function loadL1FeeFixture(file: string = L1FEE_FIXTURE_FILE): L1FeeFixture {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
    txs: Array<Record<string, unknown>>;
  };
  const fixture: L1FeeFixture = {
    source: String(raw.source),
    method: String(raw.method),
    caveat: String(raw.caveat),
    chainId: Number(raw.chainId),
    forkBlock: BigInt(String(raw.forkBlock)),
    gasPriceOracle: raw.gasPriceOracle as Address,
    l2BaseFeeWei: BigInt(String(raw.l2BaseFeeWei)),
    txs: raw.txs.map((t) => ({
      run: String(t.run),
      kind: String(t.kind),
      hash: t.hash as Hash,
      rawBytes: Number(t.rawBytes),
      l1FeeWei: BigInt(String(t.l1FeeWei)),
      l1FeeUpperBoundWei: BigInt(String(t.l1FeeUpperBoundWei)),
    })),
  };
  if (fixture.chainId !== BASE.id || fixture.forkBlock !== FORK_BLOCK) {
    throw new Error(
      `${file} is for chain ${fixture.chainId} block ${fixture.forkBlock}, not ${BASE.id} at ${FORK_BLOCK}`,
    );
  }
  return fixture;
}
