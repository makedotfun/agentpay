# Channel client

The payer side of an x402 `batch-settlement` channel on Base, over `@x402/evm` 2.32.0's client
scheme (`BatchSettlementEvmScheme`, `createBatchSettlementEIP3009DepositPayload`, `signVoucher`,
`recoverChannel`, `updateChannelFromSettle`, `updateChannelAfterRefund`).

```ts
const channels = createChannelClient({ client, signer, store });
const open = await channels.openChannel(requirements, { payee, deposit: 1_000_000n });
// send open.header as PAYMENT-SIGNATURE, then:
await channels.confirm(open, res.headers.get('PAYMENT-RESPONSE'));
const next = await channels.nextVoucher(requirements);
```

| Call | What it signs |
|---|---|
| `openChannel` | the ERC-3009 deposit authorization bundled with the first voucher |
| `nextVoucher` | a voucher for `requirements.amount` above the charged cumulative; never a deposit (`TOP_UP_REQUIRED`) |
| `topUp` | a further deposit bundled with the next voucher |
| `confirm` | nothing: moves the stored channel by the payee's `PAYMENT-RESPONSE` |
| `resync` | nothing: rebuilds the stored channel from `channels(id)` after a `RESYNC_ERRORS` 402 |
| `closeChannel` | a zero-charge voucher, POSTed with `refundNonce` to `/agentpay/v1/channels/:id/refund` |
| `exitChannel({ relayer })` | phase 1 a Calibur batch `initiateWithdraw(config, balance - totalClaimed)`; phase 2 `finalizeWithdraw(config)` + optional gasLeg USDC to the relayer. Both have executor = relayer and are returned for the payer to hand to that relayer: agentpay relays no third party's exit |

Fixed choices:

- `payerAuthorizer` is always `0x0`. The scheme defaults it to the payer EOA, and the facilitator
  then only ecrecovers, never taking the ERC-1271 path a Calibur-delegated payer needs.
- No signature is ERC-6492-wrapped: the signer the scheme gets refuses one.
- Records live in the `PayerStore` under the lower-cased `computeChannelId`; the stored channel
  moves only on `confirm`, never when a payload is signed.
- The deposit's `validBefore` is `max(wall clock, chain time) + maxTimeoutSeconds`. The scheme
  reads the wall clock, USDC checks block time, and a fork can be warped ahead of the wall clock.
- After an exit a channel never returns to (0, 0): only `balance - totalClaimed` is the payer's.

## Open findings of the batch-settlement audit

Three findings of Cantina's security review of `x402BatchSettlement` ("Coinbase: x402 Batch
Settlement Security Review", 2026-05-05, published in the x402 repository as
`contracts/evm/audits/cantina_x402_may2026.pdf`) that the x402 authors acknowledged and left open
in the deployed contract, by the review's numbers, and what this client does about each one:

- **Cantina 3.2.1: a USDC blacklist can trap escrow.** FiatToken blocks every transfer to or from a
  blacklisted address, so a claim toward a blacklisted receiver reverts. `openChannel` and `topUp`
  read `isBlacklisted(receiver)` on the token before anything is signed, and refuse with
  `RECEIVER_BLACKLISTED`. Base USDC exposes it. The client lets through a token that does not
  expose it (a call that reverts or returns no data), so for such a token the risk stays open. The
  check is also only as of signing: a receiver blacklisted later still traps what was claimed but
  not yet settled. The payer's own unclaimed part comes back through `closeChannel` or
  `exitChannel`, unless the payer itself is blacklisted.
- **Cantina 3.3.4: vouchers never expire.** A signed voucher can be claimed until the channel's
  withdrawal is finalized. The scheme signs each voucher through a signer that allows exactly one
  voucher at most `charged + requirements.amount`, and that cumulative is checked before signing
  against the channel's `maxClaimable` (set at `openChannel`/`topUp`) and against
  `maxAmountPerRequest`. `exitChannel` marks the channel exiting before it hands phase 1 back, and
  `resync` does the same when the chain shows a pending withdrawal. From then on `nextVoucher`
  and `topUp` refuse with `CHANNEL_EXITING`; to pay that payee again, use another `salt`.
- **Cantina 3.3.6: a direct `refund` bumps `refundNonce`.** `closeChannel` reads `refundNonce(channelId)`
  from chain for every request it signs. The nonce is never stored.
