import { VERB_SPECS } from '@agentpay/solana/contract';
import { booleanFlag, type Command, requiredFlag, stringFlag } from '../frame.ts';

/**
 * `sign-message --chain C [--wallet W] [--origin U] [--keep-trailing-newline]`: stdin is the exact
 * UTF-8 bytes to sign, read whole and passed on unchanged. A text that ends in a newline is signed
 * only with `--keep-trailing-newline` (Make.fun's provider passes it exactly when its bytes end in
 * one, and never adds or strips a byte). With `--origin`, a known publisher's rails are pinned on
 * first use.
 */
export const signMessageCommand: Command = {
  name: 'sign-message',
  spec: VERB_SPECS['sign-message'],
  run: (call) => {
    const wallet = stringFlag(call, 'wallet');
    const origin = stringFlag(call, 'origin');
    return call.service.signMessage({
      bytes: call.stdin,
      chain: requiredFlag(call, 'chain'),
      ...(wallet === undefined ? {} : { wallet }),
      ...(origin === undefined ? {} : { origin }),
      ...(booleanFlag(call, 'keep-trailing-newline') ? { keepTrailingNewline: true } : {}),
    });
  },
};
