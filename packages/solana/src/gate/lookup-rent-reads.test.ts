import { type Address, getAddressDecoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { type LookupTableOp, lookupTableRent } from './rules.ts';
import type { AccountOwnerInfo, ChainReader } from './types.ts';

/**
 * The rent of the wallet's own lookup-table instructions is read once per table size, at most eight
 * sizes at a time: the reads, each up to the RPC's deadline, cost a round trip per eight sizes
 * rather than per instruction, and never open more than eight connections to the owner's RPC. The
 * work is counted as the reader's rent reads and how many of them were in flight together; every
 * address is made here, fresh.
 */

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

const LAMPORTS_PER_BYTE = 5_080n;
const rentAt = (bytes: number) => (128n + BigInt(bytes)) * LAMPORTS_PER_BYTE;
/** A table's size at `count` addresses: the 56-byte header and 32 bytes an address. */
const tableBytes = (count: number) => 56 + 32 * count;

/** A reader of existing, empty tables whose rent reads each take a moment, all counted. */
function slowReader(tables: readonly Address[]) {
  const reads: number[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const reader: Pick<ChainReader, 'accountOwners' | 'lookupTables' | 'rentExemptLamports'> = {
    async accountOwners(addresses) {
      return new Map<Address, AccountOwnerInfo | null>(
        addresses.map((a) => [a, { programOwner: randomAddress(), lamports: rentAt(56) }]),
      );
    },
    async lookupTables(asked) {
      return Object.fromEntries(asked.filter((t) => tables.includes(t)).map((t) => [t, []]));
    },
    async rentExemptLamports(bytes) {
      reads.push(bytes);
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return rentAt(bytes);
    },
  };
  return { reader, reads, mostInFlight: () => mostInFlight };
}

/** A reader whose rent read of `failing` bytes fails, every read counted. */
function failingReader(failing: number) {
  const { reader, reads } = slowReader([]);
  return {
    reads,
    reader: {
      ...reader,
      async rentExemptLamports(bytes: number) {
        if (bytes === failing) {
          reads.push(bytes);
          throw new Error('getMinimumBalanceForRentExemption: no answer');
        }
        return reader.rentExemptLamports(bytes);
      },
    },
  };
}

describe("the rent of the wallet's lookup tables", () => {
  it('21 extends of one table, each a new size, cost 21 reads, never more than 8 in flight', async () => {
    const table = randomAddress();
    const ops: LookupTableOp[] = Array.from({ length: 21 }, (_, index) => ({
      index,
      action: 'extend',
      table,
      added: 1,
    }));
    const { reader, reads, mostInFlight } = slowReader([table]);
    // The table holds its empty size's rent: the extends pay for the 21 addresses they add.
    expect(await lookupTableRent(ops, reader)).toBe(rentAt(tableBytes(21)) - rentAt(56));
    expect(reads).toEqual(Array.from({ length: 21 }, (_, i) => tableBytes(i + 1)));
    // Read one after another, each waited on the last: 21 round trips, up to 3 s each. Read all
    // at once, 21 connections to the owner's RPC. In eight lanes: three round trips.
    expect(mostInFlight()).toBe(8);
  });

  it('21 extends that leave their tables at one size cost one rent read', async () => {
    const tables = Array.from({ length: 21 }, randomAddress);
    const ops: LookupTableOp[] = tables.map((table, index) => ({
      index,
      action: 'extend',
      table,
      added: 1,
    }));
    const { reader, reads } = slowReader(tables);
    expect(await lookupTableRent(ops, reader)).toBe(
      21n * (rentAt(tableBytes(1)) - rentAt(tableBytes(0))),
    );
    // Before, one read for each instruction: 21.
    expect(reads).toEqual([tableBytes(1)]);
  });

  it('a create, an extend, a close and a create again read each size once and charge as before', async () => {
    const table = randomAddress();
    const ops: LookupTableOp[] = [
      { index: 0, action: 'create', table, added: 0 },
      { index: 1, action: 'extend', table, added: 3 },
      { index: 2, action: 'close', table, added: 0 },
      { index: 3, action: 'create', table, added: 0 },
      { index: 4, action: 'extend', table, added: 3 },
    ];
    const { reader, reads } = slowReader([]);
    // A table not yet on chain: the first create and extend pay its rent at 3 addresses; the
    // close returns it all; the second create and extend pay it again.
    expect(
      await lookupTableRent(ops, {
        ...reader,
        accountOwners: async (a) => new Map(a.map((t) => [t, null])),
      }),
    ).toBe(2n * rentAt(tableBytes(3)));
    expect(reads).toEqual([tableBytes(0), tableBytes(3)]);
  });

  it('a failed read fails the rent, and starts no read after it', async () => {
    const table = randomAddress();
    const ops: LookupTableOp[] = Array.from({ length: 21 }, (_, index) => ({
      index,
      action: 'extend',
      table,
      added: 1,
    }));
    const { reader, reads } = failingReader(tableBytes(1));
    await expect(lookupTableRent(ops, reader)).rejects.toThrow('no answer');
    // The first eight were started together; the failure stops the lanes before the ninth.
    expect(reads).toEqual(Array.from({ length: 8 }, (_, i) => tableBytes(i + 1)));
  });
});
