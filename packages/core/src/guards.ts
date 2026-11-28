import { type Address, getAddress, type Hex, isAddress, isAddressEqual, size, slice } from 'viem';
import {
  ADDR,
  BASE,
  CALIBUR_DELEGATES,
  type CaliburDelegate,
  DELEGATE_ALLOWLIST,
} from './chain.ts';
import { AgentpayError, ErrorCode } from './errors.ts';
import { type FeeSchedule, ZERO_ADDRESS } from './types.ts';

// The eight SDK-enforced safety rules as pure checks. Each throws an AgentpayError and never
// touches the network: the caller reads the chain and hands the bytes in. Rule 4
// (settle-before-serve) lives in serve, rule 7 (the CDP signEvmHash authorization) in the SDK's
// CDP signer.

/** Rule 1: an EIP-7702 authorization names chainId 8453, never 0 (a 0 tuple replays on every chain). */
export function assertChainId(auth: { chainId: number | bigint }): void {
  const chainId = BigInt(auth.chainId);
  if (chainId === 0n) {
    throw new AgentpayError(
      ErrorCode.CHAIN_ID_ZERO,
      'a chainId 0 authorization is valid on every chain; sign for 8453',
    );
  }
  if (chainId !== BigInt(BASE.id)) {
    throw new AgentpayError(
      ErrorCode.CHAIN_ID_MISMATCH,
      `authorization chainId ${chainId} is not Base (${BASE.id})`,
    );
  }
}

/** Rule 2: the 7702 delegate is Calibur (v1.0.0 or v1.1.0) or Simple7702Account, nothing else. */
export function assertDelegateAllowed(addr: Address): void {
  if (
    !isAddress(addr, { strict: false }) ||
    !DELEGATE_ALLOWLIST.some((a) => isAddressEqual(a, addr))
  ) {
    throw new AgentpayError(
      ErrorCode.DELEGATE_NOT_ALLOWED,
      `delegate ${addr} is not on the allow-list (${DELEGATE_ALLOWLIST.join(', ')})`,
    );
  }
}

/** The EIP-7702 delegation designator: 0xef0100 ‖ delegate (23 bytes of account code). */
export const DELEGATION_PREFIX = '0xef0100';

export type PayerCodeClass = 'none' | 'calibur' | 'simple7702' | 'foreign' | 'contract';

/** The CALIBUR_DELEGATES entry `addr` names, in any case; undefined for anything else. */
export function caliburDelegateOf(addr: Address): CaliburDelegate | undefined {
  if (!isAddress(addr, { strict: false })) return undefined;
  return CALIBUR_DELEGATES.find((d) => isAddressEqual(d, addr));
}

type PayerCode =
  | { kind: 'none' }
  | { kind: 'contract' }
  | { kind: 'calibur'; delegate: CaliburDelegate }
  | { kind: 'simple7702' | 'foreign'; delegate: Address };

function readPayerCode(code: Hex | undefined): PayerCode {
  if (code === undefined || code === '0x' || size(code) === 0) return { kind: 'none' };
  if (size(code) !== 23 || !code.toLowerCase().startsWith(DELEGATION_PREFIX)) {
    return { kind: 'contract' };
  }
  const delegate = getAddress(slice(code, 3));
  const calibur = caliburDelegateOf(delegate);
  if (calibur !== undefined) return { kind: 'calibur', delegate: calibur };
  return { kind: isAddressEqual(delegate, ADDR.SIMPLE_7702) ? 'simple7702' : 'foreign', delegate };
}

/** What a payer's `eth_getCode` says about it (rule 3). Either Calibur deployment is 'calibur'. */
export function classifyPayerCode(code: Hex | undefined): PayerCodeClass {
  return readPayerCode(code).kind;
}

/**
 * A payer agentpay can sign for: code-less (its first authorization delegates it to
 * DEFAULT_DELEGATE), or already delegated to `delegate`, the Calibur its domain is salted with.
 */
export type UsablePayer = { kind: 'none' } | { kind: 'calibur'; delegate: CaliburDelegate };

/**
 * Rule 3: a payer that already carries foreign 7702 code (or is a contract) is refused, not
 * re-used. v1 compiles for Calibur only, so a Simple7702Account payer is refused as unsupported.
 * A Calibur payer comes back with the deployment its own code designates, v1.0.0 or v1.1.0.
 */
export function assertPayerUsable(code: Hex | undefined): UsablePayer {
  const payer = readPayerCode(code);
  switch (payer.kind) {
    case 'none':
    case 'calibur':
      return payer;
    case 'simple7702':
      throw new AgentpayError(
        ErrorCode.DELEGATE_NOT_SUPPORTED,
        `payer is delegated to Simple7702Account (${ADDR.SIMPLE_7702}); v1 signs for Calibur only`,
      );
    case 'foreign':
      throw new AgentpayError(
        ErrorCode.FOREIGN_DELEGATION,
        `payer carries a foreign 7702 delegation to ${payer.delegate}; use a fresh key`,
      );
    case 'contract':
      throw new AgentpayError(
        ErrorCode.PAYER_IS_CONTRACT,
        'payer has contract code that is not a 7702 delegation; a payer must be an EOA',
      );
  }
}

/**
 * Rule 5: the Calibur batch is bound to the relayer the payer chose as executor (the payee when
 * it self-relays, the payee's advertised relayer otherwise), so only it can submit: no caller
 * can preempt settlement with the payer's signed batch.
 * The open (zero) executor is never allowed.
 */
export function assertExecutorChosen(executor: Address, allowed: Address): void {
  if (isAddressEqual(executor, ZERO_ADDRESS) || !isAddressEqual(executor, allowed)) {
    throw new AgentpayError(
      ErrorCode.EXECUTOR_NOT_PAYEE,
      `batch executor ${executor} is not the chosen relayer ${allowed}`,
    );
  }
}

/** Rule 6: batch-settlement `payerAuthorizer` stays address(0), so vouchers survive a delegation. */
export function assertPayerAuthorizerZero(cfg: { payerAuthorizer: Address }): void {
  if (!isAddressEqual(cfg.payerAuthorizer, ZERO_ADDRESS)) {
    throw new AgentpayError(
      ErrorCode.PAYER_AUTHORIZER_NONZERO,
      `channel payerAuthorizer is ${cfg.payerAuthorizer}; it must be ${ZERO_ADDRESS}`,
    );
  }
}

/** The ERC-6492 magic suffix: a wrapped (counterfactual) signature ends with these 32 bytes. */
export const ERC6492_MAGIC: Hex =
  '0x6492649264926492649264926492649264926492649264926492649264926492';

/** Rule 6: a voucher signature is never ERC-6492-wrapped. */
export function assertNot6492(sig: Hex): void {
  if (size(sig) >= 32 && sig.toLowerCase().endsWith(ERC6492_MAGIC.slice(2))) {
    throw new AgentpayError(
      ErrorCode.SIG_6492_WRAPPED,
      'signature carries the ERC-6492 suffix; vouchers must be plain or 1271 signatures',
    );
  }
}

/** The flat L1 fee `anvil -n optimism` 1.7.1 charges every tx regardless of size. */
export const ANVIL_OPTIMISM_FLAT_L1_FEE = 609_525_923n;

export interface L1PricingContext {
  /** `web3_clientVersion` of the RPC the L1 cost would be read from. */
  clientVersion: string;
  /** The receipt's `l1Fee`, when the cost comes from a receipt. */
  l1Fee?: bigint;
}

/** Rule 8: L1 cost is never read off a local fork (a plain fork charges 0, `-n optimism` a flat fee). */
export function assertNotForkL1(ctx: L1PricingContext): void {
  if (/anvil|hardhat|ganache/i.test(ctx.clientVersion)) {
    throw new AgentpayError(
      ErrorCode.FORK_L1_PRICING,
      `L1 cost read from a local fork (${ctx.clientVersion}); price L1 from Base's GasPriceOracle or real receipts`,
    );
  }
  if (ctx.l1Fee !== undefined && (ctx.l1Fee === 0n || ctx.l1Fee === ANVIL_OPTIMISM_FLAT_L1_FEE)) {
    throw new AgentpayError(
      ErrorCode.FORK_L1_PRICING,
      `receipt l1Fee ${ctx.l1Fee} is a fork signature (0 or anvil's flat ${ANVIL_OPTIMISM_FLAT_L1_FEE})`,
    );
  }
}

/**
 * A relayed payment's fee in buyToken units: max(minAmount, ceil(buyAmount * bps / 10_000)) plus
 * the relayer's gas in the same units, so the relayer is reimbursed and never out of pocket.
 */
export function feeFor(
  buyAmount: bigint,
  schedule: Pick<FeeSchedule, 'bps' | 'minAmount'>,
  gasUsdc: bigint,
): bigint {
  if (buyAmount < 0n || gasUsdc < 0n || schedule.minAmount < 0n) {
    throw new RangeError('feeFor takes non-negative amounts');
  }
  if (!Number.isInteger(schedule.bps) || schedule.bps < 0 || schedule.bps > 10_000) {
    throw new RangeError(`fee bps ${schedule.bps} is not an integer 0..10000`);
  }
  const pct = (buyAmount * BigInt(schedule.bps) + 9_999n) / 10_000n;
  // bigints have no Math.max: the minAmount floor, then gas on top.
  if (pct < schedule.minAmount) return schedule.minAmount + gasUsdc;
  return pct + gasUsdc;
}
