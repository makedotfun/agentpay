import {
  ADDR,
  AgentpayError,
  type Authorization7702,
  CALIBUR_ABI,
  type CaliburCall,
  type ChannelConfig,
  caliburNonce,
  caliburTypedData,
  ErrorCode,
  encodeCaliburExecute,
  ROOT_KEY_HASH,
  type SignedBatchedCall,
  wrapSignature,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { batchSettlementABI } from '@x402/evm/batch-settlement';
import {
  type Address,
  type Client,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
} from 'viem';
import { readContract } from 'viem/actions';
import { payerDelegation } from '../delegate.ts';
import type { AgentSigner } from '../signers/types.ts';

/** Calibur key 0: exits never share a sequence with pay()'s per-payee lanes (`laneOf`). */
export const EXIT_LANE = 0n;

/** Seconds a signed exit batch stays executable (from chain time, or from `notBefore`). */
export const EXIT_VALID_FOR_SECONDS = 3_600;

/**
 * A payer-signed Calibur batch that a broadcaster of the payer's choosing sends: a transaction to
 * the payer (`to`) with `data`, as a type-4 carrying `authorization` when the payer has no code.
 * Only `batch.executor` can execute it, so the payer names the broadcaster when signing.
 */
export interface SignedExit {
  phase: 'initiate' | 'finalize';
  channelId: Hex;
  to: Address;
  /** Calibur `execute(SignedBatchedCall, bytes)` calldata. */
  data: Hex;
  batch: SignedBatchedCall;
  /** abi.encode(bytes sig, bytes hookData = 0x) */
  signature: Hex;
  authorization?: Authorization7702;
  /** initiate: the withdrawal requested; finalize: what finalizeWithdraw pays out as of signing. */
  amount: bigint;
  /** finalize only: USDC to the executor after the payout, for the gas it spent. */
  gasLeg?: bigint;
  /** finalize only: the first block timestamp at which finalizeWithdraw stops reverting. */
  notBefore?: bigint;
}

export interface SignExitParams {
  client: Client;
  signer: AgentSigner;
  channelId: Hex;
  config: ChannelConfig;
  relayer: Address;
  phase: SignedExit['phase'];
  amount: bigint;
  gasLeg?: bigint;
  deadline: bigint;
  notBefore?: bigint;
}

/** Phase 1 `initiateWithdraw(config, amount)`, or phase 2 `finalizeWithdraw(config)` + gasLeg. */
export function exitCalls(
  phase: SignedExit['phase'],
  config: ChannelConfig,
  amount: bigint,
  relayer: Address,
  gasLeg?: bigint,
): CaliburCall[] {
  if (phase === 'initiate') {
    return [
      {
        to: ADDR.X402_BATCH_SETTLEMENT,
        value: 0n,
        data: encodeFunctionData({
          abi: batchSettlementABI,
          functionName: 'initiateWithdraw',
          args: [config, amount],
        }),
      },
    ];
  }
  const calls: CaliburCall[] = [
    {
      to: ADDR.X402_BATCH_SETTLEMENT,
      value: 0n,
      data: encodeFunctionData({
        abi: batchSettlementABI,
        functionName: 'finalizeWithdraw',
        args: [config],
      }),
    },
  ];
  if (gasLeg !== undefined && gasLeg > 0n) {
    calls.push({
      to: config.token,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [relayer, gasLeg],
      }),
    });
  }
  return calls;
}

/**
 * Signs one exit batch with executor = relayer, under the domain of the Calibur the payer runs on.
 * A relayer of address(0) is refused (EXECUTOR_NOT_PAYEE) before anything is read or signed; then
 * the payer's code is classified (a foreign delegation throws); a payer with no code also signs
 * the 7702 authorization and starts at seq 0.
 */
export async function signExit(params: SignExitParams): Promise<SignedExit> {
  const payer = getAddress(params.signer.address);
  const executor = getAddress(params.relayer);
  // Rule 5 from one source: the relayer the payer chose is the batch's executor, so all there is
  // to refuse is address(0), whose batch (and phase 2's gas leg) anyone may take.
  if (isAddressEqual(executor, ZERO_ADDRESS)) {
    throw new AgentpayError(
      ErrorCode.EXECUTOR_NOT_PAYEE,
      'exit relayer is address(0): anyone could submit the batch',
    );
  }
  const { authorization, delegate } = await payerDelegation(params.client, params.signer);
  const seq =
    authorization !== undefined
      ? 0n
      : await readContract(params.client, {
          address: payer,
          abi: CALIBUR_ABI,
          functionName: 'getSeq',
          args: [EXIT_LANE],
        });
  const batch: SignedBatchedCall = {
    batchedCall: {
      calls: exitCalls(params.phase, params.config, params.amount, executor, params.gasLeg),
      revertOnFailure: true,
    },
    nonce: caliburNonce(EXIT_LANE, seq),
    keyHash: ROOT_KEY_HASH,
    executor,
    deadline: params.deadline,
  };
  const signature = wrapSignature(
    await params.signer.signTypedData(caliburTypedData(payer, batch, delegate)),
  );
  return {
    phase: params.phase,
    channelId: params.channelId,
    to: payer,
    data: encodeCaliburExecute(batch, signature),
    batch,
    signature,
    ...(authorization === undefined ? {} : { authorization }),
    amount: params.amount,
    ...(params.gasLeg !== undefined && params.gasLeg > 0n ? { gasLeg: params.gasLeg } : {}),
    ...(params.notBefore === undefined ? {} : { notBefore: params.notBefore }),
  };
}
