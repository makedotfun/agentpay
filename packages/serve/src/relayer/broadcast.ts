import {
  ADDR,
  AgentpayError,
  BASE,
  ErrorCode,
  encodeCaliburExecute,
  type RelayReceipt,
} from '@agentpay/core';
import {
  type Address,
  BaseError,
  type Client,
  ExecutionRevertedError,
  erc20Abi,
  type Hex,
  HttpRequestError,
  isAddressEqual,
  keccak256,
  type LocalAccount,
  parseEventLogs,
  TimeoutError,
  type TransactionReceipt,
} from 'viem';
import {
  estimateFeesPerGas,
  estimateGas,
  getBlock,
  sendRawTransaction,
  waitForTransactionReceipt,
} from 'viem/actions';
import type { NonceManager } from './nonce.ts';
import type { VerifiedPayment } from './verify.ts';

// What the relayer does once a payment is verified and reserved: simulate, broadcast the type-4
// tx from the executor key, wait for the receipt and check what the receiver actually got.

/** Gas limit used when the RPC cannot estimate a type-4 tx (no authorizationList support). */
export const FALLBACK_GAS = 400_000n;

/** Headroom on an estimate, in percent: the estimate is exact for the state it ran against. */
const GAS_HEADROOM_PCT = 20n;

/**
 * A failure at or after simulation. `txHash` is set once a tx was signed and handed to the node;
 * `final` is false while that tx may still land, so the payment id must stay reserved rather
 * than be marked failed (a re-signed retry would otherwise race the first tx).
 */
export class SettlementError extends AgentpayError {
  readonly txHash: Hex | undefined;
  readonly final: boolean;

  constructor(
    code: ErrorCode,
    detail: string,
    settlement: { txHash?: Hex; final: boolean },
    options?: ErrorOptions,
  ) {
    super(code, detail, options);
    this.name = 'SettlementError';
    this.txHash = settlement.txHash;
    this.final = settlement.final;
  }
}

export interface BroadcastContext {
  client: Client;
  /** The executor key: it signs and pays for every relayed tx. */
  account: LocalAccount;
  nonces: NonceManager;
  /** The payee's receiver: the USDC Transfer(to = receiver) sum must be buyAmount. */
  receiver: Address;
  /** Default FALLBACK_GAS. */
  fallbackGas?: bigint;
  /** Confirmations to wait for. Default 1. */
  confirmations?: number;
  /** How long to wait for the receipt. Default 120 s. */
  receiptTimeoutMs?: number;
  /** Receipt and block polling. Default 1 s (Base makes a block every 2 s). */
  pollingIntervalMs?: number;
}

export interface BroadcastHooks {
  /** Runs after the simulation, before the tx is signed (the hold-until-expiry fault). */
  beforeSend?: () => Promise<void>;
  /** The node accepted the tx. */
  onSent?: (sent: { hash: Hex; nonce: number }) => void;
  /** The tx was mined (successfully or not) with the required confirmations. */
  onMined?: (receipt: TransactionReceipt) => void;
}

function messageOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage;
  return error instanceof Error ? error.message : String(error);
}

/** The calldata the executor sends to the payer: `execute(batch, signature)`. */
export function executeData(verified: VerifiedPayment): Hex {
  return encodeCaliburExecute(verified.payment.batch, verified.payment.signature);
}

/**
 * Simulate: eth_estimateGas of `payer.execute` from the executor, with the authorization applied.
 * A revert refuses the payment (SIMULATION_REVERTED, nothing broadcast); an RPC that cannot
 * estimate a type-4 tx at all falls back to `fallbackGas`.
 */
export async function simulateExecute(
  verified: VerifiedPayment,
  ctx: BroadcastContext,
): Promise<bigint> {
  const { payment, authorization } = verified;
  try {
    const estimate = await estimateGas(ctx.client, {
      account: ctx.account.address,
      to: payment.intent.payer,
      data: executeData(verified),
      ...(authorization === undefined ? {} : { authorizationList: [authorization] }),
    });
    return estimate + (estimate * GAS_HEADROOM_PCT) / 100n;
  } catch (error) {
    if (error instanceof BaseError && error.walk((e) => e instanceof ExecutionRevertedError)) {
      throw new SettlementError(
        ErrorCode.SIMULATION_REVERTED,
        `execute() reverts in simulation: ${messageOf(error)}`,
        { final: true },
        { cause: error },
      );
    }
    return ctx.fallbackGas ?? FALLBACK_GAS;
  }
}

/** Polls the chain until its latest block is past `validTo`: a tx sent then must revert. */
export async function waitPastDeadline(
  client: Client,
  validTo: number,
  pollingIntervalMs = 1_000,
): Promise<void> {
  for (;;) {
    const latest = await getBlock(client, { blockTag: 'latest' });
    if (latest.timestamp > BigInt(validTo)) return;
    await new Promise((resolve) => setTimeout(resolve, pollingIntervalMs));
  }
}

/** A transport failure (timeout, dropped connection): the node may or may not hold the tx. */
function isTransportFailure(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError) !== null
  );
}

/** Broadcast: sign the type-4 (or, for a delegated payer, 1559) tx and hand it to the node. */
export async function sendExecute(
  verified: VerifiedPayment,
  gas: bigint,
  ctx: BroadcastContext,
): Promise<{ hash: Hex; nonce: number }> {
  const { payment, authorization } = verified;
  const fees = await estimateFeesPerGas(ctx.client);
  const last: { signed?: Hex } = {};
  try {
    return await ctx.nonces.withNonce(async (nonce) => {
      const base = {
        chainId: BASE.id,
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        to: payment.intent.payer,
        data: executeData(verified),
      };
      const signed = await ctx.account.signTransaction(
        authorization === undefined
          ? { ...base, type: 'eip1559' }
          : { ...base, type: 'eip7702', authorizationList: [authorization] },
      );
      last.signed = signed;
      try {
        const hash = await sendRawTransaction(ctx.client, { serializedTransaction: signed });
        return { hash, nonce };
      } catch (error) {
        // A node that answered refused this tx; only a transport failure leaves it in doubt.
        if (!isTransportFailure(error)) last.signed = undefined;
        throw error;
      }
    });
  } catch (error) {
    // Set only when the last send failed in transport: the node may hold that tx.
    const maybeSent = last.signed;
    throw new SettlementError(
      ErrorCode.SETTLEMENT_FAILED,
      `broadcast failed: ${messageOf(error)}`,
      maybeSent === undefined ? { final: true } : { txHash: keccak256(maybeSent), final: false },
      { cause: error },
    );
  }
}

/** The USDC the receipt's Transfer(to = receiver) events moved. */
export function receivedBy(receipt: TransactionReceipt, receiver: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
    .filter(
      (log) => isAddressEqual(log.address, ADDR.USDC) && isAddressEqual(log.args.to, receiver),
    )
    .reduce((sum, log) => sum + log.args.value, 0n);
}

/** Wait: wait for the receipt; a revert or a sum != buyAmount is a failed settlement. */
export async function awaitSettlement(
  verified: VerifiedPayment,
  hash: Hex,
  ctx: BroadcastContext,
  onMined?: (receipt: TransactionReceipt) => void,
): Promise<RelayReceipt> {
  const { payment } = verified;
  let receipt: TransactionReceipt;
  try {
    receipt = await waitForTransactionReceipt(ctx.client, {
      hash,
      confirmations: ctx.confirmations ?? 1,
      timeout: ctx.receiptTimeoutMs ?? 120_000,
      pollingInterval: ctx.pollingIntervalMs ?? 1_000,
      checkReplacement: false,
    });
  } catch (error) {
    throw new SettlementError(
      ErrorCode.SETTLEMENT_FAILED,
      `tx ${hash} is not confirmed: ${messageOf(error)}`,
      { txHash: hash, final: false },
      { cause: error },
    );
  }
  onMined?.(receipt);
  if (receipt.status !== 'success') {
    throw new SettlementError(ErrorCode.SETTLEMENT_FAILED, `tx ${hash} reverted`, {
      txHash: hash,
      final: true,
    });
  }
  const received = receivedBy(receipt, ctx.receiver);
  if (received !== payment.intent.buyAmount) {
    throw new SettlementError(
      ErrorCode.AMOUNT_MISMATCH,
      `tx ${hash} moved ${received} USDC to ${ctx.receiver}; the intent buys ${payment.intent.buyAmount}`,
      { txHash: hash, final: true },
    );
  }
  return {
    paymentId: payment.paymentId,
    status: 'settled',
    txHash: receipt.transactionHash,
    blockNumber: receipt.blockNumber,
    received,
    gasUsed: receipt.gasUsed,
  };
}

/** Simulate, broadcast and wait for a verified, reserved payment. Throws SettlementError. */
export async function broadcastPayment(
  verified: VerifiedPayment,
  ctx: BroadcastContext,
  hooks: BroadcastHooks = {},
): Promise<RelayReceipt> {
  const gas = await simulateExecute(verified, ctx);
  await hooks.beforeSend?.();
  const sent = await sendExecute(verified, gas, ctx);
  hooks.onSent?.(sent);
  return awaitSettlement(verified, sent.hash, ctx, hooks.onMined);
}
