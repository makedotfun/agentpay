import type { Command } from '../frame.ts';

/**
 * `status`: one JSON line with `AGENTPAY_HOME`, each family's wallet in use with its tier, what
 * bounds a hijacked agent (`hijack_bound`), where its unlock secret comes from (`unlock_source`)
 * and where else its key is (`backup`: a `wallet new` key has no other copy until it is exported),
 * the balances the RPC answers (an RPC that does not answer never fails it), the caps in force and
 * what is left today, the pinned rails with their origins, and the policy file's path.
 */
export const statusCommand: Command = {
  name: 'status',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => call.service.status(),
};
