import {
  ADDR,
  AgentpayError,
  type Authorization7702,
  appDataOf,
  assertChainId,
  assertDelegateAllowed,
  assertExecutorChosen,
  assertPayerUsable,
  CALIBUR_ABI,
  CALIBUR_DELEGATES,
  type CaliburCall,
  type CaliburDelegate,
  caliburDigest,
  caliburNonce,
  DEFAULT_DELEGATE,
  ErrorCode,
  type FeeSchedule,
  feeFor,
  intentHash,
  MAX_VALID_TO_SECONDS,
  MIN_HEADROOM_SECS,
  ROOT_KEY_HASH,
  type SignedPayment,
  SignedPaymentSchema,
  unwrapSignature,
} from '@agentpay/core';
import { compileCalls } from '@agentpay/sdk/compile';
import { type Address, type Client, type Hex, isAddressEqual, recoverAddress } from 'viem';
import { getBlock, getCode, getTransactionCount, readContract } from 'viem/actions';
import { recoverAuthorizationAddress } from 'viem/utils';
import { z } from 'zod';

// The relayer's verify order, steps 1-8. Everything here runs before the ledger reservation and
// before any gas is spent: a payment that fails a step is refused with its AgentpayError and
// nothing is broadcast. The payee never trusts payer-supplied calls; it recompiles them from
// (intent, route) and demands byte-equality.
// The steps run in two passes: every purely off-chain check first (2, 3, 5's binding and fee
// structure, 6, 8's nonce, keyHash and signature), so a forged or malformed payment costs no RPC
// call; then the chain reads (4's payer code, and with it the Calibur domain the signature must
// be under; 5's fee amount at today's gas, 7's chain clock, 8's on-chain seq).

// The validTo window lives in core, so the SDK signs inside the same numbers serve enforces.
export { MAX_VALID_TO_SECONDS, MIN_HEADROOM_SECS };

/**
 * A body that is not a SignedPayment: core's INVALID_PAYMENT, crossing the wire as
 * `{ code: 'INVALID_PAYMENT', detail }` with a 400.
 */
export class InvalidPaymentError extends AgentpayError {
  constructor(detail: string) {
    super(ErrorCode.INVALID_PAYMENT, detail);
    this.name = 'InvalidPaymentError';
  }
}

/** Relay mode: the payee relays a payer's batch to any receiver, for its fee. */
export interface RelayMode {
  fee: FeeSchedule;
  /** The relayer's gas for one settlement right now, in USDC units (the GasPricer's). */
  gasUsdc: () => Promise<bigint>;
}

export interface VerifyContext {
  client: Client;
  /** The payee's receiver: the intent must pay it (rule 5), unless `relay` is set. */
  receiver: Address;
  /** The payee's executor: the batch must name it (rule 5). */
  executor: Address;
  /**
   * Set when the payee relays to third parties: an intent paying another receiver must then
   * carry the fee, to `relay.fee.to`, of at least feeFor(buyAmount, relay.fee, gasUsdc now).
   */
  relay?: RelayMode;
  /** When set, `intent.buyAmount` must equal it (the 402 amount the facilitator verifies against). */
  amount?: bigint;
  /** Default MIN_HEADROOM_SECS. */
  minHeadroomSecs?: number;
  /** Default MAX_VALID_TO_SECONDS. */
  maxValidToSeconds?: number;
  /** Unix seconds. Default: max(wall clock, latest block timestamp), so a warped fork is honoured. */
  now?: () => number | Promise<number>;
}

export interface VerifiedPayment {
  payment: SignedPayment;
  intentHash: Hex;
  /** The 7702 authorization to broadcast with: set only while the payer has no code yet. */
  authorization: Authorization7702 | undefined;
}

function refuse(code: ErrorCode, detail: string): never {
  throw new AgentpayError(code, detail);
}

/** The intent and authorization chainIds in a raw body, where they parse as integers at all. */
function rawChainIds(body: unknown): bigint[] {
  const ids: bigint[] = [];
  if (typeof body !== 'object' || body === null) return ids;
  const { intent, authorization } = body as { intent?: unknown; authorization?: unknown };
  for (const part of [intent, authorization]) {
    if (typeof part !== 'object' || part === null || !('chainId' in part)) continue;
    const chainId = part.chainId;
    if (typeof chainId === 'number' && Number.isInteger(chainId)) ids.push(BigInt(chainId));
    else if (typeof chainId === 'string' && /^\d+$/.test(chainId)) ids.push(BigInt(chainId));
  }
  return ids;
}

/**
 * Step 1: zod parse. The schema pins both chainIds to 8453, so a body it refuses over a chainId
 * is reported with rule 1's own code (CHAIN_ID_ZERO / CHAIN_ID_MISMATCH), not as malformed.
 */
export function parseSignedPayment(body: unknown): SignedPayment {
  const parsed = SignedPaymentSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  for (const chainId of rawChainIds(body)) assertChainId({ chainId });
  throw new InvalidPaymentError(z.prettifyError(parsed.error));
}

function sameCalls(a: readonly CaliburCall[], b: readonly CaliburCall[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (call, i) =>
        isAddressEqual(call.to, (b[i] as CaliburCall).to) &&
        call.value === (b[i] as CaliburCall).value &&
        call.data.toLowerCase() === (b[i] as CaliburCall).data.toLowerCase(),
    )
  );
}

/** The time a tx sent now is judged against: never earlier than the chain's latest block. */
async function chainNow(client: Client): Promise<number> {
  const latest = await getBlock(client, { blockTag: 'latest' });
  return Math.max(Math.floor(Date.now() / 1000), Number(latest.timestamp));
}

// Each Calibur's runtime code, per client: a payer with no code yet has its seq read with the
// code its authorization delegates to overridden onto it, so the read sees the payer's own
// storage (a re-delegated payer keeps it).
const caliburCode = new WeakMap<Client, Map<CaliburDelegate, Promise<Hex>>>();

function caliburCodeOf(client: Client, delegate: CaliburDelegate): Promise<Hex> {
  const codes = caliburCode.get(client) ?? new Map<CaliburDelegate, Promise<Hex>>();
  caliburCode.set(client, codes);
  let code = codes.get(delegate);
  if (code === undefined) {
    code = getCode(client, { address: delegate }).then((c) => {
      if (c === undefined || c === '0x') throw new Error(`no code at Calibur ${delegate}`);
      return c;
    });
    code.catch(() => codes.delete(delegate));
    codes.set(delegate, code);
  }
  return code;
}

/**
 * Which Calibur's EIP-712 domain the payer's root key signed the batch under: the inner signature
 * of `abi.encode(bytes signature, bytes hookData)` is recovered against each deployment's salt,
 * so a forged batch is refused before any chain read; step 4 holds the answer to the delegate the
 * payer will run. A wrapping or signature that does not decode, or that no domain recovers to the
 * payer, is refused as INVALID_PAYMENT, like a body that does not parse.
 */
async function signedDelegate(payment: SignedPayment): Promise<CaliburDelegate> {
  const { payer } = payment.intent;
  const signers: string[] = [];
  try {
    const { signature } = unwrapSignature(payment.signature);
    for (const delegate of CALIBUR_DELEGATES) {
      const hash = caliburDigest(payer, payment.batch, delegate);
      const signer = await recoverAddress({ hash, signature });
      if (isAddressEqual(signer, payer)) return delegate;
      signers.push(`${signer} under Calibur ${delegate}'s domain`);
    }
  } catch (error) {
    throw new InvalidPaymentError(
      `the Calibur signature does not decode or recover: ${(error as Error).message.split('\n')[0]}`,
    );
  }
  refuse(
    ErrorCode.INVALID_PAYMENT,
    `the batch is signed by ${signers.join(', ')}; none is the payer's root key ${payer}`,
  );
}

/**
 * Calibur's `getSeq(lane)` on the payer, as its next batch would see it. `firstDelegate`: the
 * Calibur a code-less payer's authorization delegates to; undefined once the payer has code.
 */
async function seqOnChain(
  client: Client,
  payer: Address,
  lane: bigint,
  firstDelegate: CaliburDelegate | undefined,
): Promise<bigint> {
  const read = { address: payer, abi: CALIBUR_ABI, functionName: 'getSeq', args: [lane] } as const;
  if (firstDelegate === undefined) return readContract(client, read);
  const code = await caliburCodeOf(client, firstDelegate);
  return readContract(client, { ...read, stateOverride: [{ address: payer, code }] });
}

/**
 * Step 5 for a relayed payment (receiver is not the payee's own), off-chain: it pays the payee's
 * fee to `fee.to` and no gasLeg, since the fee already pays the relayer's gas. The receipt sums
 * Transfer(to = receiver) and Transfer(to = fee.to) apart, so neither may be the payer (the
 * swap's own output lands there) nor each other.
 */
function assertRelayFeeShape(payment: SignedPayment, schedule: FeeSchedule): void {
  const { intent } = payment;
  if (intent.gasLeg !== undefined && intent.gasLeg.amount > 0n) {
    refuse(
      ErrorCode.FEE_MISMATCH,
      `a relayed payment pays the relayer's gas in its fee, never a gasLeg (${intent.gasLeg.amount} to ${intent.gasLeg.to})`,
    );
  }
  for (const [what, address] of [
    ['receiver', intent.receiver],
    ['fee wallet', schedule.to],
  ] as const) {
    if (isAddressEqual(address, intent.payer)) {
      refuse(
        ErrorCode.AMOUNT_MISMATCH,
        `a relayed payment's ${what} ${address} is the payer itself`,
      );
    }
  }
  if (isAddressEqual(intent.receiver, schedule.to)) {
    refuse(
      ErrorCode.AMOUNT_MISMATCH,
      `a relayed payment to the fee wallet ${schedule.to} would pay it buyAmount + fee in one sum`,
    );
  }
  const fee = intent.fee ?? { to: schedule.to, amount: 0n };
  if (fee.amount > 0n && !isAddressEqual(fee.to, schedule.to)) {
    refuse(
      ErrorCode.FEE_MISMATCH,
      `the intent pays its fee to ${fee.to}, not this payee's fee wallet ${schedule.to}`,
    );
  }
}

/**
 * Step 5 for a relayed payment, against the chain: the fee is at least feeFor(buyAmount,
 * schedule, gas now) (a gas move down between the quote and now still passes; one up refuses).
 */
async function assertRelayFeeAmount(payment: SignedPayment, relay: RelayMode): Promise<void> {
  const { intent } = payment;
  const schedule = relay.fee;
  const owed = feeFor(intent.buyAmount, schedule, await relay.gasUsdc());
  const fee = intent.fee ?? { to: schedule.to, amount: 0n };
  if (fee.amount < owed) {
    refuse(
      ErrorCode.FEE_MISMATCH,
      `the intent's fee ${fee.amount} is below this payee's ${owed} for ${intent.buyAmount} (${schedule.bps} bps, min ${schedule.minAmount}, plus gas)`,
    );
  }
}

/** Steps 1-8 on a raw body. */
export async function verifyPayment(body: unknown, ctx: VerifyContext): Promise<VerifiedPayment> {
  return verifySignedPayment(parseSignedPayment(body), ctx);
}

/**
 * Steps 2-8 on a parsed SignedPayment, the off-chain checks first. Throws the AgentpayError of
 * the first check it fails.
 */
export async function verifySignedPayment(
  payment: SignedPayment,
  ctx: VerifyContext,
): Promise<VerifiedPayment> {
  const { client } = ctx;
  const { intent, route, batch, authorization } = payment;

  // 2. Rule 1: chainId 8453 on the intent and the authorization.
  assertChainId(intent);
  if (authorization !== undefined) assertChainId(authorization);
  // The paymentId binding is payload-only: refuse it before any chain read.
  if (intent.appData.toLowerCase() !== appDataOf(payment.paymentId).toLowerCase()) {
    refuse(
      ErrorCode.PAYMENT_ID_CONFLICT,
      `intent.appData ${intent.appData} is not keccak256 of paymentId ${payment.paymentId}`,
    );
  }

  // 3. Rule 2: the authorization delegates to Calibur, and is the payer's own. A first
  // delegation goes to DEFAULT_DELEGATE (v1.0.0, the audited deployment) only; a payer already on
  // v1.1.0 is accepted at step 4, but this relayer never moves a fresh payer onto it.
  if (authorization !== undefined) {
    assertDelegateAllowed(authorization.address);
    if (!isAddressEqual(authorization.address, DEFAULT_DELEGATE)) {
      refuse(
        ErrorCode.DELEGATE_NOT_SUPPORTED,
        `authorization delegates to ${authorization.address}; v1 relays a first delegation to Calibur ${DEFAULT_DELEGATE} only`,
      );
    }
    const signer = await recoverAuthorizationAddress({ authorization });
    if (!isAddressEqual(signer, intent.payer)) {
      refuse(
        ErrorCode.DELEGATE_NOT_ALLOWED,
        `authorization is signed by ${signer}, not the payer ${intent.payer}: it would delegate another account`,
      );
    }
  }

  // 5. Rule 5: the batch is bound to this payee's relayer, and pays its receiver in USDC (or, in
  // relay mode, any receiver plus the payee's fee). The fee's amount waits for the chain reads:
  // it is judged against today's gas.
  assertExecutorChosen(batch.executor, ctx.executor);
  const relayed = !isAddressEqual(intent.receiver, ctx.receiver);
  if (relayed && ctx.relay === undefined) {
    refuse(
      ErrorCode.EXECUTOR_NOT_PAYEE,
      `intent pays ${intent.receiver}, not this payee's receiver ${ctx.receiver}; this payee relays to no third party`,
    );
  }
  if (!isAddressEqual(intent.buyToken, ADDR.USDC)) {
    refuse(
      ErrorCode.CALLS_MISMATCH,
      `intent buys ${intent.buyToken}; this payee settles in USDC (${ADDR.USDC})`,
    );
  }
  if (ctx.amount !== undefined && intent.buyAmount !== ctx.amount) {
    refuse(
      ErrorCode.AMOUNT_MISMATCH,
      `intent buys ${intent.buyAmount}, the payment requires exactly ${ctx.amount}`,
    );
  }
  const fee = intent.fee !== undefined && intent.fee.amount > 0n ? intent.fee : undefined;
  if (!relayed && fee !== undefined) {
    refuse(
      ErrorCode.FEE_MISMATCH,
      `a payment to this payee's own receiver carries no fee; the intent pays ${fee.amount} to ${fee.to}`,
    );
  }
  if (relayed) assertRelayFeeShape(payment, (ctx.relay as RelayMode).fee);
  const gasLeg = intent.gasLeg;
  if (gasLeg !== undefined && gasLeg.amount > 0n) {
    if (!isAddressEqual(gasLeg.to, ctx.executor)) {
      refuse(
        ErrorCode.EXECUTOR_NOT_PAYEE,
        `gasLeg pays ${gasLeg.to}, not this payee's executor ${ctx.executor}`,
      );
    }
    // On a direct route the gasLeg is USDC too: paid to the receiver it would land in the
    // receipt's Transfer(to = receiver) sum, which must be exactly buyAmount.
    if (
      isAddressEqual(intent.sellToken, intent.buyToken) &&
      isAddressEqual(gasLeg.to, ctx.receiver)
    ) {
      refuse(
        ErrorCode.AMOUNT_MISMATCH,
        `a direct-route gasLeg to the receiver ${ctx.receiver} would pay it buyAmount + ${gasLeg.amount}`,
      );
    }
  }

  // 6. Recompile the calls and demand byte-equality (compileCalls throws CALLS_MISMATCH itself
  // on a route that does not fit the intent).
  const expected = compileCalls(intent, route);
  if (!sameCalls(expected, batch.batchedCall.calls)) {
    refuse(
      ErrorCode.CALLS_MISMATCH,
      `batch carries ${batch.batchedCall.calls.length} calls that are not the ${expected.length} compiled from (intent, route)`,
    );
  }
  if (batch.deadline !== BigInt(intent.validTo)) {
    refuse(
      ErrorCode.CALLS_MISMATCH,
      `batch deadline ${batch.deadline} is not intent.validTo ${intent.validTo}`,
    );
  }

  // 8, off-chain: the batch nonce is (lane, seq) and the payer's root key signed the batch. The
  // key and the signature are checked before any chain read and long before broadcast's
  // estimateGas: a forged or mis-keyed batch costs no RPC call and is refused as itself, not as
  // a vague SIMULATION_REVERTED.
  if (batch.nonce !== caliburNonce(intent.lane, intent.seq)) {
    refuse(
      ErrorCode.CALLS_MISMATCH,
      `batch nonce ${batch.nonce} is not caliburNonce(lane, seq ${intent.seq})`,
    );
  }
  if (batch.keyHash.toLowerCase() !== ROOT_KEY_HASH) {
    refuse(
      ErrorCode.INVALID_PAYMENT,
      `batch keyHash ${batch.keyHash} is not the root key's (${ROOT_KEY_HASH}); v1 relays root-key batches only`,
    );
  }
  const signedFor = await signedDelegate(payment);

  // Every check from here on reads the chain.

  // 4. Rule 3: the payer is code-less with an authorization, or already delegated to Calibur.
  const code = await getCode(client, { address: intent.payer });
  const usable = assertPayerUsable(code);
  if (usable.kind === 'none') {
    if (authorization === undefined) {
      refuse(
        ErrorCode.DELEGATE_NOT_ALLOWED,
        `payer ${intent.payer} has no code and the payment carries no Calibur authorization`,
      );
    }
    // An authorization at a stale nonce is skipped on-chain, leaving execute() a no-op call to
    // a code-less EOA: the relayer would pay gas for a payment that moves nothing.
    const txCount = await getTransactionCount(client, {
      address: intent.payer,
      blockTag: 'latest',
    });
    if (authorization.nonce !== txCount) {
      refuse(
        ErrorCode.NONCE_STALE,
        `authorization nonce ${authorization.nonce} is not the payer's account nonce ${txCount}`,
      );
    }
  }
  // The batch runs on the Calibur the payer's own code designates, or (code-less) the one step 3
  // held its authorization to; signed under another deployment's domain it would revert on-chain.
  const runsOn = usable.kind === 'calibur' ? usable.delegate : DEFAULT_DELEGATE;
  if (signedFor !== runsOn) {
    refuse(
      ErrorCode.INVALID_PAYMENT,
      `the batch is signed under Calibur ${signedFor}'s domain, but payer ${intent.payer} ${usable.kind === 'calibur' ? 'is delegated' : 'delegates'} to Calibur ${runsOn}, which would revert it`,
    );
  }

  // 5, on-chain: a relayed payment's fee covers feeFor(buyAmount, schedule, gas now).
  if (relayed) await assertRelayFeeAmount(payment, ctx.relay as RelayMode);

  // 7. Deadline headroom, and a deadline no further out than this payee's window.
  const now = await (ctx.now ?? (() => chainNow(client)))();
  const headroom = ctx.minHeadroomSecs ?? MIN_HEADROOM_SECS;
  const maxWindow = ctx.maxValidToSeconds ?? MAX_VALID_TO_SECONDS;
  if (intent.validTo <= now) {
    refuse(ErrorCode.DEADLINE_PASSED, `validTo ${intent.validTo} has passed (now ${now})`);
  }
  if (intent.validTo - now < headroom) {
    refuse(
      ErrorCode.DEADLINE_TOO_SOON,
      `validTo ${intent.validTo} leaves ${intent.validTo - now} s; this payee needs >= ${headroom} s`,
    );
  }
  if (intent.validTo > now + maxWindow) {
    refuse(
      ErrorCode.DEADLINE_TOO_FAR,
      `validTo ${intent.validTo} is ${intent.validTo - now} s out; this payee allows <= ${maxWindow} s`,
    );
  }

  // 8, on-chain: seq is the lane's next.
  const seq = await seqOnChain(
    client,
    intent.payer,
    intent.lane,
    usable.kind === 'none' ? runsOn : undefined,
  );
  if (seq !== intent.seq) {
    refuse(ErrorCode.NONCE_STALE, `intent seq ${intent.seq} is not the lane's on-chain seq ${seq}`);
  }

  return {
    payment,
    intentHash: intentHash(intent),
    // Once the payer is delegated the authorization is spent (its nonce is behind): leave it off.
    authorization: usable.kind === 'none' ? authorization : undefined,
  };
}
