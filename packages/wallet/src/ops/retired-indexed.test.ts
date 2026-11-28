import { ownerAllowance } from '@agentpay/solana/allowance';
import type {
  AtaCreateIdempotentView,
  DecodedTransaction,
  TokenTransferCheckedView,
} from '@agentpay/solana/decode';
import { base58Encode } from '@agentpay/solana/keys';
import { describe, expect, it } from 'vitest';
import { ownLegs } from './retired.ts';

/**
 * A retired wallet's legs are told their owners from the transaction's own creates by one lookup a
 * leg: the creates are indexed once. The work is counted as the reads of each create's kind, which
 * this file's creates count; every address is made here, fresh.
 */

type KitAddress = Parameters<typeof ownerAllowance>[0];

function randomAddress(): KitAddress {
  return base58Encode(crypto.getRandomValues(new Uint8Array(32))) as KitAddress;
}

/** A transaction of `count` transfers out of `wallet`, each to an account a create beside it makes. */
async function transfersAndCreates(wallet: KitAddress, count: number) {
  const mint = randomAddress();
  const reads = { kind: 0 };
  const instructions: (TokenTransferCheckedView | AtaCreateIdempotentView)[] = [];
  for (let i = 0; i < count; i++) {
    const owner = randomAddress();
    const destination = (await ownerAllowance(owner, mint)).token_account as KitAddress;
    const base = { programAddress: randomAddress(), accounts: [], data: new Uint8Array() };
    instructions.push({
      ...base,
      index: 2 * i,
      get kind() {
        reads.kind++;
        return 'ata-create-idempotent' as const;
      },
      payer: wallet,
      ata: destination,
      owner,
      mint,
    });
    instructions.push({
      ...base,
      index: 2 * i + 1,
      kind: 'token-transfer-checked',
      source: randomAddress(),
      mint,
      destination,
      authority: wallet,
      amount: 1n,
      decimals: 6,
      extraAccounts: [],
    });
  }
  return { decoded: { instructions } as unknown as DecodedTransaction, reads };
}

describe("a retired wallet's legs told their owners by the creates beside them", () => {
  it('N transfers and N creates cost one pass over the creates, and every leg is told its owner', async () => {
    const wallet = randomAddress();
    const count = 200;
    const { decoded, reads } = await transfersAndCreates(wallet, count);
    const asked: unknown[] = [];
    const legs = await ownLegs({
      decoded,
      wallet,
      successors: [],
      payoutWallets: [],
      sendTo: [],
      reader: {
        async accountOwners(addresses) {
          asked.push(addresses);
          return new Map();
        },
      },
    });
    expect(legs).toHaveLength(count);
    // Every owner came from its create; none was read from the chain.
    expect(legs.every((leg) => leg.owner !== null)).toBe(true);
    expect(asked).toEqual([]);
    // Scanned per transfer up to its own create, the creates' kinds were read 20,300 times here
    // (count + count * (count + 1) / 2); indexed, once to pick the transfers and once to index.
    expect(reads.kind).toBeLessThanOrEqual(2 * count);
  });
});
