import { resolve } from 'node:path';
import type { FailureAnswer } from '@agentpay/solana/contract';
import type { ExportConfirm } from '@agentpay/wallet/api';
import { rotateWallet } from '@agentpay/wallet/rotate';
import { serviceSocketOf, type WalletServiceOptions, walletHomeOf } from '@agentpay/wallet/service';
import { ownerOnlyWhy } from '@agentpay/wallet/socket';
import {
  booleanFlag,
  type Command,
  type CommandCall,
  refuse,
  requiredFlag,
  stringFlag,
} from '../frame.ts';

/**
 * The owner's wallet verbs beside `wallet new` and `wallet import`, each one JSON line:
 *
 * - `wallet discover`: the Solana key files Make.fun and the Solana CLI leave on this machine
 *   (`~/.makefun/keypairs/*.json`, `$MAKEFUN_KEYPAIR`, `./makefun-keypair.json` and the one above
 *   it, `~/.config/solana/id.json`), by path and address only, each with the vault's wallet that
 *   holds it. Nothing is sealed, moved or printed of a key.
 * - `wallet list`: every wallet in the vault, without unlocking.
 * - `wallet use <name or address>`: the family's wallet in use; the other family's is left.
 * - `wallet export --name N --out P`: the one deliberate way a key leaves the
 *   vault. It needs a person at a terminal on standard input who types the wallet's address back;
 *   with no terminal it is exit 2 `usage` before the vault is read. The prompt goes to standard
 *   error, and the line names the file and the address, nothing of the key.
 * - `wallet retire-source --name N`: the owner's removal of the plaintext copy of a
 *   wallet's key the vault keeps on record (a `<name>.key` an earlier agentpay wrote, sealed and
 *   kept, or an import's source). Like `wallet export` it needs a terminal on standard input and the
 *   address typed back, else exit 2 `usage` before the vault is read; it is never an MCP tool.
 */

export const walletDiscoverCommand: Command = {
  name: 'wallet discover',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => call.service.walletDiscover({ cwd: call.cwd }),
};

export const walletListCommand: Command = {
  name: 'wallet list',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => call.service.walletList(),
};

export const walletUseCommand: Command = {
  name: 'wallet use',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'one' },
  run: (call) => call.service.walletUse({ name: call.positionals[0] ?? '' }),
};

// ---------------------------------------------------------------------------------------------
// The owner's verbs on this machine's own home

/**
 * Where an owner's verb acts: the wallet home this process opens itself, never a signer's socket.
 * `run` builds it beside the service, from the same options.
 */
export interface OwnerHome {
  /**
   * The signer daemon's socket the service answers over, or undefined when the home is this
   * process's own. With a socket in use the owner's verbs are refused here, before anything is read.
   */
  socket: string | undefined;
  /** `AGENTPAY_HOME`, absolute. */
  home: string;
  /** What the service is opened with, for the verbs that open the home themselves. */
  options: WalletServiceOptions;
}

/** A call that carries the owner's home (`run` passes it). */
export interface OwnerCall extends TerminalCall {
  readonly owner: OwnerHome;
}

/**
 * The home an owner's verb changes, or its refusal: on the separate-principal tier (a signer's
 * socket in use) the vault, the policy, the rails and the approvals are the signer's own user's,
 * so `agentpay <verb>` is refused on this side, naming no argument.
 */
export function ownerHomeOf(call: CommandCall, verb: string): OwnerHome | FailureAnswer {
  const given = (call as Partial<OwnerCall>).owner;
  const owner: OwnerHome = given ?? {
    socket: serviceSocketOf({ env: call.env }),
    home: walletHomeOf(call.env),
    options: { env: call.env, envOwner: 'caller', cwd: call.cwd },
  };
  if (owner.socket !== undefined) {
    return refuse('usage', ownerOnlyWhy(`agentpay ${verb}`, owner.socket));
  }
  return owner;
}

/** True for the contract's failure line, as a helper's answer may be one. */
export function isRefusal(value: object): value is FailureAnswer {
  return (value as { ok?: unknown }).ok === false;
}

/**
 * The refusal of an owner's act with no terminal on standard input: it says
 * whose step it is and what was left unchanged, and tells nobody to run anything.
 */
export function needsTerminal(act: string, typed: string, unchanged: string): FailureAnswer {
  return refuse(
    'usage',
    `${act} is the wallet owner's step: it needs an interactive terminal on standard input, ` +
      `where the owner types ${typed} back, and none is attached: ${unchanged}`,
  );
}

/**
 * `wallet rotate [--wallet W] [--name N] [--sweep] [--relay ORIGIN] [--chain C]`:
 * seals a fresh key as the wallet's successor, retires the old one in its favour and puts the
 * successor in use (`@agentpay/wallet/rotate`, on this machine's own home); with `--sweep`, the old
 * wallet's USDC follows it. The line is the rotation's answer as it is: both addresses, the sweep
 * (`sol_left_lamports` included) and `next.act`, Make.fun's own `makefun wallet add`. The owner's
 * verb: refused over a signer's socket, never an MCP tool.
 */
export const walletRotateCommand: Command = {
  name: 'wallet rotate',
  spec: {
    flags: {
      wallet: {
        type: 'string',
        meaning: 'the wallet to rotate out: its name or address (default the Solana wallet in use)',
      },
      name: {
        type: 'string',
        meaning: "the successor's name (default the old name's stem with the next free -<n>)",
      },
      sweep: { type: 'boolean', meaning: "send the old wallet's USDC to its successor (Solana)" },
      relay: {
        type: 'string',
        meaning: "a relay origin the policy pins, to pay the sweep's fee (only with --sweep)",
      },
      chain: {
        type: 'string',
        meaning: "the sweep's chain: a Solana CAIP-2 id or solana (only with --sweep)",
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: async (call) => {
    const owner = ownerHomeOf(call, 'wallet rotate');
    if (isRefusal(owner)) return owner;
    const sweep = booleanFlag(call, 'sweep');
    const chain = stringFlag(call, 'chain');
    if (chain !== undefined && !sweep) {
      return refuse('usage', "--chain names the sweep's chain and is given only with --sweep");
    }
    const wallet = stringFlag(call, 'wallet');
    const name = stringFlag(call, 'name');
    const relay = stringFlag(call, 'relay');
    const { options } = owner;
    return rotateWallet(
      {
        env: options.env,
        // On the command line the environment is the caller's, so it only narrows.
        envOwner: 'caller',
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.userHome === undefined ? {} : { userHome: options.userHome }),
        ...(options.keyring === undefined ? {} : { keyring: options.keyring }),
        ...(options.keyringModule === undefined ? {} : { keyringModule: options.keyringModule }),
      },
      {
        ...(wallet === undefined ? {} : { wallet }),
        ...(name === undefined ? {} : { name }),
        ...(sweep ? { sweep } : {}),
        ...(relay === undefined ? {} : { relay }),
        ...(chain === undefined ? {} : { chain }),
      },
    );
  },
};

/**
 * What `run` hands a verb beyond the frame's call: the terminal on standard input, for the one
 * verb that asks the owner something.
 */
export interface TerminalCall extends CommandCall {
  readonly terminal: ExportConfirm;
}

/** The call's terminal; a call without one has none that is interactive. */
export function terminalOf(call: CommandCall): ExportConfirm | undefined {
  return 'terminal' in call ? (call as TerminalCall).terminal : undefined;
}

export const walletExportCommand: Command = {
  name: 'wallet export',
  spec: {
    flags: {
      name: {
        type: 'string',
        required: true,
        meaning: 'the wallet to export: its name or address',
      },
      out: {
        type: 'string',
        required: true,
        meaning: 'the new file to write the key to, outside any git worktree',
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: (call) => {
    const terminal = terminalOf(call);
    if (terminal === undefined || !terminal.interactive) {
      // An owner's act needs the owner's hands: no pipe, no agent, no tool.
      return Promise.resolve(
        refuse(
          'usage',
          'wallet export needs an interactive terminal on standard input, where the owner types ' +
            "the wallet's address back: nothing was read or written",
        ),
      );
    }
    return call.service.walletExport({
      name: requiredFlag(call, 'name'),
      out: resolve(call.cwd, requiredFlag(call, 'out')),
      confirm: terminal,
    });
  },
};

export const walletRetireSourceCommand: Command = {
  name: 'wallet retire-source',
  spec: {
    flags: {
      name: {
        type: 'string',
        required: true,
        meaning: 'the wallet whose plaintext copy to remove: its name or address',
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: (call) => {
    const terminal = terminalOf(call);
    if (terminal === undefined || !terminal.interactive) {
      // An owner's act needs the owner's hands.
      return Promise.resolve(
        refuse(
          'usage',
          'wallet retire-source needs an interactive terminal on standard input, where the ' +
            "wallet's owner types the wallet's address back: nothing was read or removed",
        ),
      );
    }
    return call.service.walletRetireSource({
      name: requiredFlag(call, 'name'),
      confirm: terminal,
    });
  },
};
