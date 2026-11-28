/**
 * `@agentpay/solana/texts`: the text recognisers of `sign-message`. `judgeText`
 * recognises bytes as one of the pinned rails' `texts[]` (of the asserted origin's rails, or of
 * the rails whose origins the text names) and answers a `TextDecision`; `namedOrigins` says which
 * origins a text names under an entry; `parseText` lays a text out by its entry, for callers that
 * show one to the owner.
 */
export {
  EFFECT_HELD,
  ISSUED_AT_FIELD,
  type JudgeTextInput,
  judgeText,
  namedOrigins,
  parseRfc3339,
  TEXT_CLOCK_SKEW_S,
  type TextPolicy,
} from './texts/judge.ts';
export {
  hiddenCharacter,
  leadOf,
  matchFirstLine,
  type ParsedText,
  parseText,
  SEGMENT_SEPARATOR,
} from './texts/parse.ts';
