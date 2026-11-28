import { BASE, CHANNEL_DEFAULTS } from '@agentpay/core';
import { x402Facilitator } from '@x402/core/facilitator';
import type { FacilitatorClient } from '@x402/core/server';
import type { Network, SupportedResponse } from '@x402/core/types';
import { type FacilitatorEvmSigner, toFacilitatorEvmSigner } from '@x402/evm';
import { BatchSettlementEvmScheme as BatchSettlementFacilitatorScheme } from '@x402/evm/batch-settlement/facilitator';
import {
  type BatchSettlementChannelManager,
  BatchSettlementEvmScheme as BatchSettlementServerScheme,
} from '@x402/evm/batch-settlement/server';
import { FileChannelStorage } from '@x402/evm/batch-settlement/server/file-storage';
import { ExactEvmScheme as ExactFacilitatorScheme } from '@x402/evm/exact/facilitator';
import {
  type Address,
  type Client,
  concat,
  encodeFunctionData,
  type Hex,
  type LocalAccount,
} from 'viem';
import {
  estimateFeesPerGas,
  estimateGas,
  getCode,
  readContract,
  sendRawTransaction,
  verifyTypedData,
  waitForTransactionReceipt,
} from 'viem/actions';
import type { Relayer } from '../relayer/relayer.ts';
import { AgentpaySwapFacilitatorScheme } from '../schemes/agentpay-swap.ts';
import type { SolanaFacilitator } from '../svm/facilitator.ts';

// The x402 facilitator runs in serve's own process: no hosted facilitator sees a payment. It
// settles exact (EIP-3009) and batch-settlement (claims, deposits) from the executor key, the
// same key the relayer sends from, so every send goes through the relayer's nonce manager.
// With a `solana` config it also settles exact on Solana, from the Solana fee payer's own key.

export const NETWORK: Network = BASE.caip2;
/** batch-settlement policy: a channel opens with >= $0.10. */
export const MIN_DEPOSIT = '100000';
/** Directory under dataDir the payee's batch-settlement channel state (its vouchers) lives in. */
export const CHANNELS_DIR = 'channels';

const GAS_HEADROOM_PCT = 20n;

export interface InProcessFacilitatorOptions {
  client: Client;
  /** The executor: sends exact/batch settlements, signs as receiverAuthorizer. */
  account: LocalAccount;
  relayer: Relayer;
  receiver: Address;
  /** Where FileChannelStorage keeps channel state. */
  channelsDir: string;
  /** exact on Solana, registered on the same facilitator at its network. */
  solana?: SolanaFacilitator;
}

export interface InProcessFacilitator {
  /** exact, batch-settlement and agentpay-swap on Base. */
  readonly facilitator: x402Facilitator;
  /** The same, as the FacilitatorClient x402ResourceServer and a channel manager take. */
  readonly client: FacilitatorClient;
  /** What the exact and batch-settlement facilitators read, verify and send through. */
  readonly signer: FacilitatorEvmSigner;
  /** batch-settlement's server half; its storage holds every voucher the payee can claim. */
  readonly batchSettlement: BatchSettlementServerScheme;
  /** A channel manager (claim, settle, refund) over this facilitator, for the watchdogs. */
  channelManager(): BatchSettlementChannelManager;
  /** exact on Solana, when configured. */
  readonly solana?: SolanaFacilitator;
}

/** A FacilitatorEvmSigner over `client` whose sends take the relayer's next executor nonce. */
export function executorSigner(
  client: Client,
  account: LocalAccount,
  relayer: Relayer,
): FacilitatorEvmSigner {
  const send = async (tx: { to: Address; data: Hex; gas?: bigint }): Promise<Hex> => {
    const gas =
      tx.gas ??
      ((await estimateGas(client, { account: account.address, to: tx.to, data: tx.data })) *
        (100n + GAS_HEADROOM_PCT)) /
        100n;
    const fees = await estimateFeesPerGas(client);
    return relayer.withNonce(async (nonce) => {
      const signed = await account.signTransaction({
        type: 'eip1559',
        chainId: BASE.id,
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        to: tx.to,
        data: tx.data,
      });
      return sendRawTransaction(client, { serializedTransaction: signed });
    });
  };
  return toFacilitatorEvmSigner({
    address: account.address,
    readContract: (args) => readContract(client, args as Parameters<typeof readContract>[1]),
    verifyTypedData: (args) =>
      verifyTypedData(client, args as Parameters<typeof verifyTypedData>[1]),
    writeContract: (args) => {
      const data = encodeFunctionData({
        abi: args.abi,
        functionName: args.functionName,
        args: args.args,
      } as Parameters<typeof encodeFunctionData>[0]);
      return send({
        to: args.address,
        data: args.dataSuffix === undefined ? data : concat([data, args.dataSuffix]),
        gas: args.gas,
      });
    },
    sendTransaction: (args) => send(args),
    waitForTransactionReceipt: (args) => waitForTransactionReceipt(client, args),
    getCode: (args) => getCode(client, args),
  });
}

/** x402Facilitator.getSupported answers synchronously; FacilitatorClient wants a promise. */
export function facilitatorClient(facilitator: x402Facilitator): FacilitatorClient {
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
}

export function inProcessFacilitator(options: InProcessFacilitatorOptions): InProcessFacilitator {
  const { client, account, relayer, receiver } = options;
  const signer = executorSigner(client, account, relayer);
  const facilitator = new x402Facilitator()
    .register(NETWORK, new ExactFacilitatorScheme(signer))
    .register(NETWORK, new BatchSettlementFacilitatorScheme(signer, account))
    .register(NETWORK, new AgentpaySwapFacilitatorScheme(relayer));
  const { solana } = options;
  if (solana !== undefined) facilitator.register(solana.network, solana.facilitatorScheme);
  const storage = new FileChannelStorage({ directory: options.channelsDir });
  const batchSettlement = new BatchSettlementServerScheme(receiver, {
    storage,
    lockStorage: storage,
    receiverAuthorizerSigner: account,
    // A payer's withdrawal waits a day: the delay config.ts bounds claimIntervalSecs by.
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
    enforceMinDeposit: true,
  });
  const asClient = facilitatorClient(facilitator);
  return {
    facilitator,
    client: asClient,
    signer,
    batchSettlement,
    channelManager: () => batchSettlement.createChannelManager(asClient, NETWORK),
    ...(solana === undefined ? {} : { solana }),
  };
}
