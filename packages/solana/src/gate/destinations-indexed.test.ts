import { type Address, getAddressDecoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import type { AtaCreateIdempotentView } from '../decode/types.ts';
import { fakeReader } from '../fixtures/reader.ts';
import { makefunPolicy } from '../fixtures-makefun/rails.ts';
import { judgeDestinations } from './destinations.ts';
import { associatedTokenAccount } from './rules.ts';
import type { TokenOut } from './types.ts';

/**
 * A payment's legs are told their owners from the transaction's own creates by one lookup a leg:
 * the creates are indexed once. The work is counted as the reads of a create's account, which this
 * file's creates count; every address is made here, fresh.
 */

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

/** `count` legs, each to the token account of its own owner, and the creates of those accounts. */
async function legsAndCreates(count: number) {
  const mint = randomAddress();
  const owners = Array.from({ length: count }, randomAddress);
  const accounts = await Promise.all(owners.map((owner) => associatedTokenAccount(owner, mint)));
  const reads = { ata: 0 };
  const creates = owners.map((owner, i) => {
    const ata = accounts[i] as Address;
    return {
      kind: 'ata-create-idempotent',
      index: i,
      programAddress: randomAddress(),
      accounts: [],
      data: new Uint8Array(),
      payer: randomAddress(),
      owner,
      mint,
      get ata() {
        reads.ata++;
        return ata;
      },
    } as AtaCreateIdempotentView;
  });
  const legs: TokenOut[] = accounts.map((to) => ({ mint, amount: 1n, to }));
  return { legs, creates, reads, owners };
}

describe('legs told their owners by the creates beside them', () => {
  it('N legs and N creates cost one lookup a leg, and every leg is told its owner', async () => {
    const count = 300;
    const { legs, creates, reads } = await legsAndCreates(count);
    const reader = fakeReader();
    const result = await judgeDestinations({
      legs,
      creates,
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      rails: [],
      policy: makefunPolicy(),
      reader,
      rail: 'test',
    });
    // Scanned per leg, the creates were read about count * count / 2 times (45,150 here); indexed,
    // once each.
    expect(reads.ata).toBe(count);
    // Every owner came from a create: the chain was never asked for one.
    expect(reader.calls).toEqual([]);
    // No owner here is pinned, so the payment is held, as it was.
    expect(result).toMatchObject({ kind: 'hold', rule: 'destination_needs_owner' });
  });

  it('of two creates of one account and mint, the first is the one read, as before', async () => {
    const { legs, creates } = await legsAndCreates(1);
    const [create] = creates as [AtaCreateIdempotentView];
    // A first create naming another owner: its derivation does not give the leg's account.
    const wrong = { ...create, ata: create.ata, owner: randomAddress() } as AtaCreateIdempotentView;
    const asked: Address[][] = [];
    const reader = {
      ...fakeReader(),
      async accountOwners(addresses: readonly Address[]) {
        asked.push([...addresses]);
        return new Map();
      },
    };
    await judgeDestinations({
      legs,
      creates: [wrong, create],
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      rails: [],
      policy: makefunPolicy(),
      reader,
      rail: 'test',
    });
    // The first create did not tell the owner, so the leg's account was read from the chain.
    expect(asked).toEqual([[legs[0]?.to]]);
  });
});
