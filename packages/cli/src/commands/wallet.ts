import { resolve } from 'node:path';
import { rpcFlag, VERB_SPECS } from '@agentpay/solana/contract';
import {
  booleanFlag,
  type Command,
  type CommandCall,
  type CommandSpec,
  requiredFlag,
  stringFlag,
} from '../frame.ts';
import { repeatedFlag } from './pay.ts';

/**
 * The verbs that make a wallet: `wallet new` and `wallet import`. Neither prompts, and neither
 * takes or prints key material.
 *
 * Both take `--rpc <url>` (repeatable), RPC URLs for the chain being set
 * up, written into the home's first policy (`rpc[chain]`, and the first as `solana.rpc[chain]` for
 * a Solana chain) only when no policy file exists yet, since whoever makes the wallet is its first
 * owner. With a policy file there, `--rpc` is exit 2 `usage` naming the policy's `rpc` field as
 * the wallet owner's to change, and nothing is made. No refusal repeats a URL given.
 */

/** Every `--rpc` given, in order; none for a call without it. */
function rpcOf(call: CommandCall): { rpc: readonly string[] } | Record<string, never> {
  const rpc = repeatedFlag(call, 'rpc');
  return rpc.length === 0 ? {} : { rpc };
}

/**
 * `wallet new --chain C [--name N] [--rpc URL]...`: a fresh key sealed under the unlock order,
 * answered as the `address` line. It never prompts and never prints key material; the first wallet
 * of its family is put in use, and the default policy (or, with `--rpc`, the first policy it
 * names) is written when there is none.
 */
export const walletNewCommand: Command = {
  name: 'wallet new',
  spec: VERB_SPECS['wallet new'],
  run: (call) => {
    const name = stringFlag(call, 'name');
    return call.service.walletNew({
      chain: requiredFlag(call, 'chain'),
      ...(name === undefined ? {} : { name }),
      ...rpcOf(call),
    });
  },
};

/**
 * `wallet import --file P [--name N] [--chain C] [--retire-source | --keep-source] [--rpc URL]...`:
 * seals the key a file holds. The key is only ever read from the file: no flag takes key material
 * and the answer prints none, only the address, the tier and what became of the source file. The
 * source is retired only with `--retire-source`; without it the file is kept,
 * whatever its name or place, and the answer says a plaintext copy is still there. `--rpc` needs
 * `--chain`, the chain it is an RPC of.
 */
export const WALLET_IMPORT_SPEC: CommandSpec = {
  flags: {
    file: { type: 'string', required: true, meaning: 'the key file to seal (a path, never a key)' },
    name: { type: 'string', meaning: 'the wallet name (default the family, then -2, -3)' },
    chain: {
      type: 'string',
      meaning:
        "the family, when the file's form could be either: solana, solana:<id> or eip155:<id>; " +
        'the chain --rpc is for',
    },
    'retire-source': {
      type: 'boolean',
      meaning: 'overwrite and unlink the file once the sealed key has signed a test',
    },
    'keep-source': { type: 'boolean', meaning: 'leave the file where it is (the default)' },
    rpc: rpcFlag,
  },
  exclusive: [['retire-source', 'keep-source']],
  stdin: 'none',
  positionals: 'none',
};

export const walletImportCommand: Command = {
  name: 'wallet import',
  spec: WALLET_IMPORT_SPEC,
  run: (call) => {
    const name = stringFlag(call, 'name');
    const chain = stringFlag(call, 'chain');
    const retire = booleanFlag(call, 'retire-source')
      ? { retireSource: true }
      : booleanFlag(call, 'keep-source')
        ? { retireSource: false }
        : {};
    return call.service.walletImport({
      file: resolve(call.cwd, requiredFlag(call, 'file')),
      ...(name === undefined ? {} : { name }),
      ...(chain === undefined ? {} : { chain }),
      ...retire,
      ...rpcOf(call),
    });
  },
};
