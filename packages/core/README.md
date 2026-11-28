# @agentpay/core

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

The shared ground under `@agentpay/sdk` and `@agentpay/serve`: Base constants and pinned
contract addresses, the wire types and their zod schemas, the error codes, the safety guards,
and the Calibur and batch-settlement encodings. Payers and payees import the same checks, so a
payment the SDK signs is one the payee accepts.

## Install

The package is not published. Build and pack it in this repo, then install the tarball in your
own project (`../my-app` here), never in this repo's root, which pnpm manages:

```sh
pnpm install && pnpm build
pnpm --filter @agentpay/core pack --pack-destination "$PWD/tarballs"
TARBALLS="$PWD/tarballs"
cd ../my-app   # your own project
npm install "$TARBALLS"/agentpay-core-0.0.0.tgz viem@2.57.16
```

Node 22 or later, ESM only. Most products want `@agentpay/sdk` or `@agentpay/serve`, which
re-export what a payer or payee needs from here.

## Quickstart

```ts
import { AgentpayWellKnownSchema, assertPayerUsable, fromWire, isAgentpayError } from '@agentpay/core';
import { createPublicClient, http } from 'viem';
import { base } from 'viem/chains';
const client = createPublicClient({ chain: base, transport: http(process.env.AGENTPAY_BASE_RPC_URL) });
const res = await fetch('https://api.example.com/.well-known/agentpay.json');
const payee = fromWire(AgentpayWellKnownSchema, await res.json());
console.log(payee.receiver, payee.executor, payee.schemes);
try { assertPayerUsable(await client.getCode({ address: '0x0000000000000000000000000000000000000001' })); }
catch (error) { if (isAgentpayError(error)) console.log(error.code, error.detail); }
```

`assertPayerUsable` throws the same refusal the SDK and the payee would: `FOREIGN_DELEGATION`,
`DELEGATE_NOT_SUPPORTED` or `PAYER_IS_CONTRACT`.

## Contents

| Module | Exports |
| --- | --- |
| chain | `BASE` (`{ id: 8453, caip2: 'eip155:8453' }`), `ADDR` (USDC, WETH, x402 batch settlement and its deposit collectors, Universal Router, Permit2, QuoterV2, Calibur, Simple7702Account, EntryPoint v0.8, GasPriceOracle), `DELEGATE_ALLOWLIST`, `CODEHASH`, `PROXY_IMPL`, `CHANNEL_DEFAULTS`, `FORK_BLOCK` |
| errors | `ErrorCode`, `AgentpayError` (`code`, `detail`; message `CODE: detail`; `toJSON()` is `{ code, detail }`), `isAgentpayError(error, code?)` |
| guards | `assertChainId`, `assertDelegateAllowed`, `classifyPayerCode`, `assertPayerUsable`, `assertExecutorChosen`, `assertPayerAuthorizerZero`, `assertNot6492`, `assertNotForkL1`, `feeFor` |
| ids | `laneOf(receiver, laneIndex)`, `caliburNonce(lane, seq)`, `appDataOf(paymentId)`, `intentHash`, `batchSettlementDomain`, `channelIdOf` |
| calibur | `caliburTypedData`, `caliburDigest`, `wrapSignature` / `unwrapSignature`, `CALIBUR_ABI`, `encodeCaliburExecute` |
| schemas | zod schemas for every wire type (`SignedPaymentSchema`, `RelayReceiptSchema`, `AgentpayWellKnownSchema`, `HealthDocSchema`, `AgentpayErrorSchema`, ...), `toWire` / `fromWire` (bigints travel as decimal strings), `MAX_VALID_TO_SECONDS` (300), `MIN_HEADROOM_SECS` (20) |
| types | `PayIntent`, `CaliburCall`, `SignedBatchedCall`, `Authorization7702`, `SignedPayment`, `RelayReceipt`, `ChannelConfig`, `AgentpayWellKnown`, `HealthDoc`, `Scheme`, `Wire<T>` |

## Addresses (Base, chainId 8453)

| Name | Address |
| --- | --- |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| WETH | `0x4200000000000000000000000000000000000006` |
| x402 batch settlement | `0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003` |
| ERC-3009 deposit collector | `0x4020806089470a89826cB9fB1f4059150b550004` |
| Permit2 deposit collector | `0x4020425FAf3B746C082C2f942b4E5159887B0005` |
| Universal Router v2.1.2 | `0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40` |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` |
| QuoterV2 | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` |
| Calibur (the v1 7702 delegate) | `0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00` |
| Simple7702Account (allow-listed, not signed for in v1) | `0xe6Cae83BdE06E4c305530e199D7217f42808555B` |

agentpay deploys no contract of its own.

## Lanes and nonces

A payer's Calibur nonce toward one receiver is `caliburNonce(laneOf(receiver, laneIndex), seq)`:
the top 192 bits of `keccak256(abi.encode(receiver, uint64 laneIndex))` as the key, and a 64-bit
sequence. Lanes toward different payees never share a sequence, so one payee's stuck batch
cannot block another's. `appDataOf(paymentId)` (`keccak256(utf8(paymentId))`) binds the
payment id into the signed intent.
