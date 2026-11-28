import { type Command, requiredFlag, stringFlag } from '../frame.ts';

/**
 * `send --to A --amount N [--chain C] [--relay ORIGIN] [--wallet W] [--max-out N]`: USDC from the
 * Solana wallet to an owner address the policy lists, through the wallet service's `send`. A CLI
 * verb only: no MCP tool sends. The line is the service's answer as it is (`SendAnswer`): its
 * `status`, the `signature`, who paid the fee (`relay`, `fee_payer`, `fee`), the `effects` the
 * gate read, and the `tier` with its `hijack_bound`.
 *
 * Without `--relay` the wallet pays its own fee in SOL inside the self-fee allowance; with one (an
 * origin the policy's `relays` pins), the relayer pays it and its fee leg counts in the caps. A
 * recipient the policy does not list is held for the owner (exit 5, with an approval id); too
 * little USDC, or too little SOL for a self-paid fee, is exit 4 `insufficient_funds`. No refusal
 * repeats `--to`, `--amount`, `--max-out` or `--relay` as given.
 */
export const sendCommand: Command = {
  name: 'send',
  spec: {
    flags: {
      to: {
        type: 'string',
        required: true,
        meaning: 'the recipient: an owner address (base58), never a token account',
      },
      amount: { type: 'string', required: true, meaning: 'the USDC to send (1.5)' },
      chain: {
        type: 'string',
        default: 'solana',
        meaning: 'a Solana CAIP-2 id, or solana (mainnet)',
      },
      relay: {
        type: 'string',
        meaning: "a relay origin the policy's relays pins: its relayer pays the fee",
      },
      wallet: {
        type: 'string',
        meaning: 'the Solana wallet to send from (its name or address); default the one in use',
      },
      'max-out': {
        type: 'string',
        meaning: "the most USDC the whole send may take out, a relay's fee included",
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: (call) => {
    const relay = stringFlag(call, 'relay');
    const wallet = stringFlag(call, 'wallet');
    const maxOut = stringFlag(call, 'max-out');
    return call.service.send({
      to: requiredFlag(call, 'to'),
      amount: requiredFlag(call, 'amount'),
      chain: requiredFlag(call, 'chain'),
      ...(relay === undefined ? {} : { relay }),
      ...(wallet === undefined ? {} : { wallet }),
      ...(maxOut === undefined ? {} : { maxOut }),
    });
  },
};
