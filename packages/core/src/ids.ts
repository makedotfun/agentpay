import {
  type Address,
  encodeAbiParameters,
  type Hex,
  hashTypedData,
  keccak256,
  toBytes,
} from 'viem';
import { ADDR, BASE } from './chain.ts';
import { type ChannelConfig, type PayIntent, ZERO_ADDRESS } from './types.ts';

const UINT64_MAX = (1n << 64n) - 1n;
const UINT192_MAX = (1n << 192n) - 1n;

/**
 * The Calibur nonce key (uint192) a payer uses toward one receiver: the top 192 bits of
 * keccak256(abi.encode(receiver, uint64 laneIndex)). Lanes toward different payees never share a
 * sequence, so one payee's stuck batch cannot block another's.
 */
export function laneOf(receiver: Address, laneIndex = 0n): bigint {
  if (laneIndex < 0n || laneIndex > UINT64_MAX)
    throw new RangeError(`laneIndex ${laneIndex} is not a uint64`);
  return (
    BigInt(
      keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint64' }], [receiver, laneIndex]),
      ),
    ) >> 64n
  );
}

/** Calibur's uint256 nonce: lane (key, uint192) << 64 | seq (uint64). */
export function caliburNonce(lane: bigint, seq: bigint): bigint {
  if (lane < 0n || lane > UINT192_MAX) throw new RangeError(`lane ${lane} is not a uint192`);
  if (seq < 0n || seq > UINT64_MAX) throw new RangeError(`seq ${seq} is not a uint64`);
  return (lane << 64n) | seq;
}

/** PayIntent's bytes32 appData: keccak256(utf8(paymentId)). */
export function appDataOf(paymentId: string): Hex {
  return keccak256(toBytes(paymentId));
}

// The fixed field order intentHash encodes. An absent fee or gasLeg encodes as (address(0), 0).
const INTENT_TUPLE = [
  {
    type: 'tuple',
    components: [
      { name: 'v', type: 'uint8' },
      { name: 'chainId', type: 'uint256' },
      { name: 'payer', type: 'address' },
      { name: 'receiver', type: 'address' },
      { name: 'buyToken', type: 'address' },
      { name: 'buyAmount', type: 'uint256' },
      { name: 'sellToken', type: 'address' },
      { name: 'sellAmountMax', type: 'uint256' },
      { name: 'validTo', type: 'uint64' },
      { name: 'lane', type: 'uint192' },
      { name: 'seq', type: 'uint64' },
      {
        name: 'fee',
        type: 'tuple',
        components: [
          { name: 'to', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ],
      },
      {
        name: 'gasLeg',
        type: 'tuple',
        components: [
          { name: 'to', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ],
      },
      { name: 'appData', type: 'bytes32' },
    ],
  },
] as const;

/** keccak256(abi.encode(PayIntent)) in INTENT_TUPLE's order: the ledger's idempotency fingerprint. */
export function intentHash(i: PayIntent): Hex {
  const none = { to: ZERO_ADDRESS, amount: 0n } as const;
  return keccak256(
    encodeAbiParameters(INTENT_TUPLE, [
      {
        v: i.v,
        chainId: BigInt(i.chainId),
        payer: i.payer,
        receiver: i.receiver,
        buyToken: i.buyToken,
        buyAmount: i.buyAmount,
        sellToken: i.sellToken,
        sellAmountMax: i.sellAmountMax,
        validTo: BigInt(i.validTo),
        lane: i.lane,
        seq: i.seq,
        fee: i.fee ?? none,
        gasLeg: i.gasLeg ?? none,
        appData: i.appData,
      },
    ]),
  );
}

/** x402BatchSettlement's EIP-712 domain (its `_hashTypedDataV4`). */
export function batchSettlementDomain(chainId: number = BASE.id): {
  name: 'x402 Batch Settlement';
  version: '1';
  chainId: number;
  verifyingContract: Address;
} {
  return {
    name: 'x402 Batch Settlement',
    version: '1',
    chainId,
    verifyingContract: ADDR.X402_BATCH_SETTLEMENT,
  };
}

export const CHANNEL_CONFIG_TYPES = {
  ChannelConfig: [
    { name: 'payer', type: 'address' },
    { name: 'payerAuthorizer', type: 'address' },
    { name: 'receiver', type: 'address' },
    { name: 'receiverAuthorizer', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'withdrawDelay', type: 'uint40' },
    { name: 'salt', type: 'bytes32' },
  ],
} as const;

/**
 * The channel id x402BatchSettlement keys a channel by: `getChannelId(config)`, the EIP-712
 * `_hashTypedDataV4(hashStruct(ChannelConfig))` (contract L442-446). Not
 * keccak256(abi.encode(config)), which the contract's NatSpec L17-18 wrongly states (Cantina 3.3.2).
 * Takes any payerAuthorizer so a receiver can key a channel before refusing it.
 */
export function channelIdOf(
  config: Omit<ChannelConfig, 'payerAuthorizer'> & { payerAuthorizer: Address },
  chainId: number = BASE.id,
): Hex {
  return hashTypedData({
    domain: batchSettlementDomain(chainId),
    types: CHANNEL_CONFIG_TYPES,
    primaryType: 'ChannelConfig',
    message: {
      payer: config.payer,
      payerAuthorizer: config.payerAuthorizer,
      receiver: config.receiver,
      receiverAuthorizer: config.receiverAuthorizer,
      token: config.token,
      withdrawDelay: config.withdrawDelay,
      salt: config.salt,
    },
  });
}
