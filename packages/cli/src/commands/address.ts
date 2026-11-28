import { VERB_SPECS } from '@agentpay/solana/contract';
import { type Command, stringFlag } from '../frame.ts';

/**
 * `address [--wallet W] [--chain C]`: the wallet's address on a chain, from its vault file,
 * never unlocking. `--chain` defaults to `solana` (mainnet); `eip155:<id>` answers the EVM wallet.
 * It takes no `--origin`: the signer contract gives that flag only to the two signing verbs.
 */
export const addressCommand: Command = {
  name: 'address',
  spec: VERB_SPECS.address,
  run: (call) => {
    const wallet = stringFlag(call, 'wallet');
    const chain = stringFlag(call, 'chain');
    return call.service.address({
      ...(chain === undefined ? {} : { chain }),
      ...(wallet === undefined ? {} : { wallet }),
    });
  },
};
