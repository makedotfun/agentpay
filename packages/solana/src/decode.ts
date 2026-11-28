/**
 * `@agentpay/solana/decode`: the wire and message decoder and the decoded types.
 *
 * Who fills what: `decodeWire` fills every field; a version 0 message with lookups comes back
 * `unresolved` with static accounts only and no instructions, and `resolveLookups` fills the loaded
 * accounts and the instructions. `decodeWireToSign`, the gate's decoder, answers as `decodeWire`
 * does but also refuses a legacy or version 0 wire past the chain's 1232-byte limit, which can
 * never land; a verifier or a sponsor keeps `decodeWire`. Both classify with no pinned programs; `classifyInstructions`
 * re-reads a resolved transaction's instructions with the pinned rails' programs.
 */
export { resolveLookups } from './decode/lookups.ts';
export type * from './decode/types.ts';
export {
  classifyInstructions,
  DecodeError,
  type DecodeRule,
  decodeWire,
  decodeWireBytes,
  decodeWireToSign,
  fillSignature,
  looksLikeTransaction,
} from './decode/wire.ts';
