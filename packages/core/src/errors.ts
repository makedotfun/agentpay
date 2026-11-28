export const ErrorCode = {
  INVALID_PAYMENT: 'INVALID_PAYMENT',
  CHAIN_ID_ZERO: 'CHAIN_ID_ZERO',
  CHAIN_ID_MISMATCH: 'CHAIN_ID_MISMATCH',
  DELEGATE_NOT_ALLOWED: 'DELEGATE_NOT_ALLOWED',
  DELEGATE_NOT_SUPPORTED: 'DELEGATE_NOT_SUPPORTED',
  FOREIGN_DELEGATION: 'FOREIGN_DELEGATION',
  PAYER_IS_CONTRACT: 'PAYER_IS_CONTRACT',
  EXECUTOR_NOT_PAYEE: 'EXECUTOR_NOT_PAYEE',
  PAYER_AUTHORIZER_NONZERO: 'PAYER_AUTHORIZER_NONZERO',
  SIG_6492_WRAPPED: 'SIG_6492_WRAPPED',
  FORK_L1_PRICING: 'FORK_L1_PRICING',
  DEADLINE_TOO_SOON: 'DEADLINE_TOO_SOON',
  DEADLINE_TOO_FAR: 'DEADLINE_TOO_FAR',
  DEADLINE_PASSED: 'DEADLINE_PASSED',
  CALLS_MISMATCH: 'CALLS_MISMATCH',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  FEE_MISMATCH: 'FEE_MISMATCH',
  NONCE_STALE: 'NONCE_STALE',
  DUPLICATE_PENDING: 'DUPLICATE_PENDING',
  PAYMENT_ID_CONFLICT: 'PAYMENT_ID_CONFLICT',
  HELD_FEATURE: 'HELD_FEATURE',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  SIMULATION_REVERTED: 'SIMULATION_REVERTED',
  SETTLEMENT_FAILED: 'SETTLEMENT_FAILED',
  HUMAN_TOUCH_REQUIRED: 'HUMAN_TOUCH_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** The JSON body an AgentpayError crosses the wire as (serve's 4xx/409 responses). */
export interface AgentpayErrorBody {
  code: ErrorCode;
  detail: string;
}

export class AgentpayError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;

  constructor(code: ErrorCode, detail: string, options?: ErrorOptions) {
    super(`${code}: ${detail}`, options);
    this.name = 'AgentpayError';
    this.code = code;
    this.detail = detail;
  }

  toJSON(): AgentpayErrorBody {
    return { code: this.code, detail: this.detail };
  }
}

export function isAgentpayError(error: unknown, code?: ErrorCode): error is AgentpayError {
  return error instanceof AgentpayError && (code === undefined || error.code === code);
}
