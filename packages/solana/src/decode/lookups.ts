import type { Address } from '@solana/kit';
import type { ChainReader } from '../gate/types.ts';
import type { DecodedTransaction } from './types.ts';
import { describe, type LoadedAccount, readMessage } from './wire.ts';

/**
 * Resolve a version 0 message's lookup tables through `ChainReader.lookupTables`.
 *
 * - A message with no lookups comes back as it is.
 * - No reader, or a table absent from the reader's answer, or an index past a table's end, leaves
 *   it `unresolved: true` with no instructions: the gate answers exit 6 `lookups_unresolved`.
 * - A reader's throw propagates as it is (the gate answers `chain_read_failed`); it is never turned
 *   into `unresolved`.
 * - Resolved, the loaded accounts join `accounts` (writable, then read-only, each with its table and
 *   index), the instructions are classified over them (no pinned programs: `classifyInstructions`
 *   re-reads with the rails' programs) and the lifetime is read again. A loaded account that
 *   repeats another is a `DecodeError` (`undecodable`), as the runtime refuses it.
 *
 * The message is read again from its bytes as they came; nothing is re-serialised.
 */
export async function resolveLookups(
  decoded: DecodedTransaction,
  reader?: ChainReader | null,
): Promise<DecodedTransaction> {
  const lookups = decoded.addressTableLookups;
  if (lookups.length === 0) return decoded;
  const unresolved: DecodedTransaction = { ...decoded, unresolved: true, instructions: [] };
  if (!reader) return unresolved;

  const tables = [...new Set(lookups.map((lookup) => lookup.table))];
  const answer = await reader.lookupTables(tables);

  const writable: LoadedAccount[] = [];
  const readonly: LoadedAccount[] = [];
  for (const lookup of lookups) {
    const addresses: readonly Address[] | undefined = Object.hasOwn(answer, lookup.table)
      ? answer[lookup.table]
      : undefined;
    if (!addresses) return unresolved;
    for (const [indexes, into] of [
      [lookup.writableIndexes, writable],
      [lookup.readonlyIndexes, readonly],
    ] as const) {
      for (const index of indexes) {
        const address = addresses[index];
        if (address === undefined) return unresolved;
        into.push({ address, table: lookup.table, index });
      }
    }
  }

  const compiled = readMessage(decoded.messageBytes);
  return describe(decoded.messageBytes, compiled, decoded.signers, lookups, { writable, readonly });
}
