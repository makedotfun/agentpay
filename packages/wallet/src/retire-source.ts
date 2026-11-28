import { lstatSync } from 'node:fs';
import type { ChainFamily } from '@agentpay/solana/contract';
import { zero } from '@agentpay/solana/keys';
import { WalletError, type WalletRetireSourceAnswer, type WalletRetireSourceInput } from './api.ts';
import {
  closeSource,
  holdSourceFile,
  onlyCopyLine,
  type ReadKey,
  readKey,
  retireAfterTest,
} from './import.ts';
import { tierOf } from './unlock.ts';
import type { Vault } from './vault.ts';

/**
 * `wallet retire-source`: the owner's way to remove the plaintext copy of a
 * wallet's key that the vault keeps on record, a `<name>.key` an earlier agentpay wrote (sealed on
 * first load and kept) or the source an import was not asked to retire. The CLI's admin verb only:
 * no MCP tool reaches it, it needs a person at a terminal who types the wallet's address back, as
 * `wallet export` does, and no answer anywhere tells its reader to run it.
 *
 * The file is retired only when it still holds this wallet's key and the sealed wallet, opened from
 * the vault file on disk, gives that key and makes a valid test signature: then it is overwritten
 * with zeros and unlinked, and the record says no plaintext copy is left. The answer names the file
 * and where the key's only copy is now, nothing of the key.
 */

export interface RetireSourceInput extends WalletRetireSourceInput {
  vault: Vault;
}

function sameAddress(family: ChainFamily, a: string, b: string): boolean {
  return family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when something (a file, or a link) is at `path`. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Retires the plaintext copy of wallet `name`'s key on record and answers the file and where the
 * key is now. Refused (`USAGE`): no plaintext copy on record or none there now, no terminal, the
 * address not typed, or a file that holds another key. A wallet it does not hold is `NO_WALLET`; a
 * sealed wallet that does not open, or one that does not prove it holds the key, leaves the file
 * as it was and is refused naming why.
 */
export async function retireSource(input: RetireSourceInput): Promise<WalletRetireSourceAnswer> {
  const { vault } = input;
  const envelope = vault.get(input.name);
  const name = envelope.name;
  const copies = vault.copiesOf(name);
  const kept = copies?.kept_source ?? null;
  if (kept === null) {
    throw new WalletError(
      'USAGE',
      `no plaintext copy of wallet ${name}'s key is on record: there is nothing to retire`,
    );
  }
  if (!present(kept)) {
    vault.noteSourceRetired(name);
    throw new WalletError(
      'USAGE',
      `the plaintext copy of wallet ${name}'s key on record, ${kept}, is no longer there: nothing ` +
        'was removed, and the record now says so',
    );
  }
  if (!input.confirm.interactive) {
    throw new WalletError(
      'USAGE',
      "wallet retire-source needs an interactive terminal on standard input, where the wallet's " +
        "owner types the wallet's address back: nothing was read or removed",
    );
  }
  const exported = copies?.exports[copies.exports.length - 1]?.path ?? null;
  const onlyCopy = onlyCopyLine(
    name,
    tierOf(envelope.unlock),
    vault.home,
    exported !== null && present(exported) ? exported : null,
  );
  const typed = (
    await input.confirm.ask(
      `This overwrites and removes ${kept}, a plaintext copy of wallet ${name}'s key. After it, ` +
        `${onlyCopy}. Type its address (${envelope.address}) to go on: `,
    )
  ).trim();
  if (!sameAddress(envelope.family, typed, envelope.address)) {
    throw new WalletError(
      'USAGE',
      `what was typed is not wallet ${name}'s address ${envelope.address}: nothing was removed`,
    );
  }

  // Held open from this read until the retiring is done, so only the file read and checked here
  // is zeroed and removed: a file made at the path meanwhile (a new key) cannot pass for it.
  const source = holdSourceFile(kept, false, true);
  let read: ReadKey | undefined;
  try {
    read = await readKey(source, kept, envelope.family);
    if (!sameAddress(envelope.family, read.address, envelope.address)) {
      throw new WalletError(
        'USAGE',
        `${kept} holds another key than wallet ${name}'s (${envelope.address}): it was not touched`,
      );
    }
    const failed = await retireAfterTest(vault, envelope, read.key, kept, source);
    if (failed !== null) {
      throw new WalletError('VAULT_INVALID', `${kept} was not retired: ${failed}`);
    }
  } finally {
    if (read !== undefined) {
      zero(read.key);
      read.encodings.length = 0;
    }
    source.bytes.fill(0);
    closeSource(source);
  }
  vault.noteSourceRetired(name);
  return { ok: true, wallet: name, address: envelope.address, retired: kept, copies: onlyCopy };
}
