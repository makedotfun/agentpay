import { type FailureAnswer, parseUsdcAmount, resolveChain } from '@agentpay/solana/contract';
import type { ApprovalsApproveInput } from '@agentpay/wallet/api';
import { type Command, type CommandCall, type Line, refuse, stringFlag } from '../frame.ts';
import { withPolicyLock } from './policy.ts';
import { isRefusal, needsTerminal, ownerHomeOf, terminalOf } from './wallet-admin.ts';

/**
 * The owner's approvals of held intents, each one JSON line:
 *
 * - `approvals list`: every intent held for the owner, with what it is now (`held`, `approved`,
 *   `denied`, `expired`, `spent`) and the uses left. It reads; over a signer's socket the daemon
 *   answers it.
 * - `approvals approve <id> [--ceiling N] [--ttl 15m] [--uses N]`: the owner lets that intent
 *   through: `--uses` signatures (default 1), for `--ttl` (default 15 minutes: `30s`, `15m`, `2h`,
 *   `1d`), each asking at most `--ceiling` USDC (default what the hold asked; a USDC amount, as
 *   `2.5`, for a hold of the chain's USDC). It widens what the wallet signs, so it needs an
 *   interactive terminal on standard input where the owner is shown the hold and types its id
 *   back; with none it is exit 2 `usage` and nothing is approved.
 * - `approvals deny <id>`: the intent never passes, and the same intent held again answers it. It
 *   narrows, so it needs no terminal.
 *
 * `approve` and `deny` are the owner's: refused on this side when a signer's socket is in use (the
 * approvals are the signer's own user's there), and never an MCP tool. No refusal repeats an
 * argument's value.
 */

export const approvalsListCommand: Command = {
  name: 'approvals list',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => call.service.approvalsList(),
};

/** `15m` as milliseconds: a whole number of `ms`, `s`, `m`, `h` or `d`. */
const DURATION = /^([1-9]\d{0,9})(ms|s|m|h|d)$/;
const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const USES = /^[1-9]\d{0,5}$/;

/** `--ttl`'s milliseconds, or undefined when the value is no duration this reads. */
export function durationMs(text: string): number | undefined {
  const match = DURATION.exec(text);
  if (match === null) return undefined;
  const ms = Number(match[1]) * (UNIT_MS[match[2] ?? ''] ?? Number.NaN);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export const approvalsApproveCommand: Command = {
  name: 'approvals approve',
  spec: {
    flags: {
      ceiling: {
        type: 'string',
        meaning:
          'the most one signature may ask, in USDC (2.5) for a USDC hold; default what it asked',
      },
      ttl: { type: 'string', meaning: 'how long it lasts, as 30s, 15m, 2h or 1d (default 15m)' },
      uses: { type: 'string', meaning: 'how many signatures it lets through (default 1)' },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'one',
  },
  run: (call) => approve(call),
};

async function approve(call: CommandCall): Promise<Line> {
  const owner = ownerHomeOf(call, 'approvals approve');
  if (isRefusal(owner)) return owner;
  const terminal = terminalOf(call);
  if (terminal === undefined || !terminal.interactive) {
    // An owner's act needs the owner's hands: no pipe, no agent, no tool.
    return needsTerminal('approving a held intent', 'the approval id', 'nothing was approved');
  }
  const id = call.positionals[0] ?? '';
  const input: ApprovalsApproveInput = { id, confirm: terminal };

  const ttl = stringFlag(call, 'ttl');
  if (ttl !== undefined) {
    const ms = durationMs(ttl);
    if (ms === undefined) {
      return refuse(
        'usage',
        '--ttl takes how long the approval lasts, as a whole number and a unit: 30s, 15m, 2h or 1d',
      );
    }
    input.ttlMs = ms;
  }
  const uses = stringFlag(call, 'uses');
  if (uses !== undefined) {
    if (!USES.test(uses)) {
      return refuse('usage', '--uses takes a whole number of signatures, 1 or more');
    }
    input.uses = Number(uses);
  }
  const ceiling = stringFlag(call, 'ceiling');
  if (ceiling !== undefined) {
    const units = await ceilingUnits(call, id, ceiling);
    if (typeof units !== 'string') return units;
    input.ceiling = units;
  }
  // Approving an x402 origin pins it in the policy: the same lock as every policy write.
  return withPolicyLock(owner.home, () => call.service.approvalsApprove(input));
}

/**
 * `--ceiling` in base units of the hold's mint: a USDC amount for a hold of its chain's USDC. A
 * hold that asks no amount takes no ceiling, and one of another mint is approved for what it
 * asked. An id that is no record is left to the service, which says so.
 */
async function ceilingUnits(
  call: CommandCall,
  id: string,
  ceiling: string,
): Promise<string | FailureAnswer> {
  const listed = await call.service.approvalsList();
  if (!listed.ok) return listed;
  const entry = listed.approvals.find((each) => each.id === id);
  if (entry === undefined) {
    return refuse(
      'usage',
      'that id is no approval held for this wallet: agentpay approvals list names the ids',
    );
  }
  if (entry.ceiling === null || entry.mint === null) {
    return refuse('usage', 'this approval asks no amount, so it takes no --ceiling');
  }
  if (resolveChain(entry.chain)?.usdcMint !== entry.mint) {
    return refuse(
      'usage',
      `this approval asks ${entry.ceiling} base units of ${entry.mint}, not USDC: --ceiling ` +
        'takes a USDC amount, so approve it without one for what it asked',
    );
  }
  const units = parseUsdcAmount(ceiling);
  if (units === null) {
    return refuse('usage', '--ceiling takes a USDC amount, as 2.5 (at most 6 decimals)');
  }
  return units.toString();
}

export const approvalsDenyCommand: Command = {
  name: 'approvals deny',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => {
    const owner = ownerHomeOf(call, 'approvals deny');
    if (isRefusal(owner)) return Promise.resolve(owner);
    return call.service.approvalsDeny({ id: call.positionals[0] ?? '' });
  },
};
