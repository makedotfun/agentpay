import { resolve } from 'node:path';
import { failureOf } from '@agentpay/wallet/api';
import { RailsStore } from '@agentpay/wallet/rails-store';
import { type Command, type CommandCall, type Line, refuse, stringFlag } from '../frame.ts';
import { isRefusal, needsTerminal, ownerHomeOf, terminalOf } from './wallet-admin.ts';

/**
 * `rails add <origin or file>`: pins a counterparty's signed rails file, fetched from an `https:`
 * origin's well-known path (`http:` on loopback) or read from a file. There is no `--accept`:
 * a first pin for a publisher agentpay does not ship and the policy does not
 * list, or an update that widens what is pinned, is exit 5 `rails_needs_owner` naming the policy
 * field that lifts it (`rails.publishers`, `rails.accept`). An origin nobody vouched for is held
 * before anything is fetched from it; a known one that serves no file is exit 6 `no_rails`.
 *
 * `rails list [--chain C]`: each pin with its publisher (`id`), its pinned keys (`signers`) and
 * the origins it speaks for (`origins`), as the wallet service answers them.
 *
 * `rails remove <id>`: drops the pin of that publisher on every cluster,
 * and any file kept beside it for the id (a pending update). With first use pinning a known
 * publisher by itself, dropping a pin resets trust in it, so this is the owner's at a terminal:
 * what is pinned is shown and the id typed back; with no terminal it is exit 2 `usage` and nothing
 * is removed. On this machine's own home only: over a signer's socket it is refused, and it is
 * never an MCP tool.
 */

const ORIGIN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

export const railsAddCommand: Command = {
  name: 'rails add',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => {
    const source = call.positionals[0] ?? '';
    return call.service.railsAdd({
      source: ORIGIN.test(source) ? source : resolve(call.cwd, source),
    });
  },
};

export const railsListCommand: Command = {
  name: 'rails list',
  spec: {
    flags: { chain: { type: 'string', meaning: 'only the rails of this Solana chain (CAIP-2)' } },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: (call) => {
    const chain = stringFlag(call, 'chain');
    return call.service.railsList(chain === undefined ? {} : { chain });
  },
};

export const railsRemoveCommand: Command = {
  name: 'rails remove',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => railsRemove(call),
};

/** `rails remove`'s answer: the rails id whose pins were dropped, and the files removed. */
interface RailsRemovedLine extends Line {
  readonly ok: true;
  readonly id: string;
  readonly removed: readonly string[];
}

async function railsRemove(call: CommandCall): Promise<RailsRemovedLine | Line> {
  const owner = ownerHomeOf(call, 'rails remove');
  if (isRefusal(owner)) return owner;
  const terminal = terminalOf(call);
  if (terminal === undefined || !terminal.interactive) {
    return needsTerminal(
      'rails remove, which resets the trust a pin holds,',
      'the rails id',
      'nothing was removed',
    );
  }
  const id = call.positionals[0] ?? '';
  try {
    const store = new RailsStore({ home: owner.home });
    const pinned = store.keptFor(id);
    if (pinned.length === 0) {
      return refuse(
        'usage',
        'no rails are pinned under the id given: agentpay rails list names the pinned ids',
      );
    }
    const typed = await terminal.ask(
      `Pinned for ${id}: ${pinned.join(', ')}.\nIts next pin is a first pin again. ` +
        `Type the rails id (${id}) to remove it: `,
    );
    if (typed.trim() !== id) {
      return refuse('usage', 'the rails id typed back does not match: nothing was removed');
    }
    const removed = store.removeRails(id);
    return { ok: true, id, removed };
  } catch (error) {
    return failureOf(error);
  }
}
