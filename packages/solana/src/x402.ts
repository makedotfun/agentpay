/**
 * `@agentpay/solana/x402`: x402 `exact` on Solana, the payer's side. The builder every `exact`
 * payment is made with (`buildExactPayment`), the client rail of the SDK's `PaymentRail` shape that
 * signs it behind the gate (`solanaExact`), and the layout of the x402 SVM spec's section 5.7 both
 * are read back with.
 */
export {
  allowanceProblem,
  type BuildExactPaymentInput,
  buildExactPayment,
  EXACT_COMPUTE_UNIT_LIMIT,
  EXACT_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  EXACT_COMPUTE_UNITS_PER_CREATE,
  EXACT_COMPUTE_UNITS_PER_SPLIT,
  EXACT_MAX_MEMO_BYTES,
  EXACT_MAX_SPLITS,
  EXACT_MEMO_PROGRAM,
  type ExactPayment,
  ExactPaymentError,
  type ExactPaymentReader,
  type ExactPaymentReason,
  type ExactRequirementsInput,
  type ExactSource,
  type ExactTerms,
  type ExactTermsResult,
  exactComputeUnitLimit,
  exactDecimals,
  exactSourceAccount,
  readExactTerms,
} from './x402/builder.ts';
export {
  readX402Layout,
  type X402ExpectedLeg,
  type X402Layout,
  type X402LayoutReason,
  type X402LayoutResult,
  type X402LegPlan,
  x402ExpectedLegs,
  x402LegPlan,
} from './x402/layout.ts';
export {
  EXACT_SETTLES_WITHIN_SECS,
  SOLANA_EXACT_RAIL_ID,
  SOLANA_EXACT_REFUSED_OUTRIGHT,
  type SolanaExactOffer,
  type SolanaExactOptions,
  type SolanaExactRail,
  type SolanaExactReader,
  solanaExact,
} from './x402/rail.ts';
