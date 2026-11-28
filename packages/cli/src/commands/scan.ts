import { VERB_SPECS } from '@agentpay/solana/contract';
import type { Command } from '../frame.ts';

/**
 * `scan <path>...`: one JSON line `{ok, clean, hits[]}`, each hit a file and the
 * address of the wallet whose key it holds, with the encoding it is in; never the key or where it
 * is. Exit 0 clean or not (the answer is `clean`); no path, a path where nothing is, or a file it
 * cannot read is exit 2, naming the path by its place in the list, never its text. It never
 * unlocks: the vault's fingerprints are enough, and a vault with no wallet scans clean.
 */
export const scanCommand: Command = {
  name: 'scan',
  spec: VERB_SPECS.scan,
  run: (call) => call.service.scan({ paths: [...call.positionals] }),
};
