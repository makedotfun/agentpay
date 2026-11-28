# @agentpay/serve

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

The payee side of agentpay: an Express router that prices your routes with x402 on Base
(chainId 8453), settles every payment on chain before your handler runs, and relays the payer's
signed batch itself. The x402 facilitator runs in-process and USDC goes straight to your
`receiver`. No hosted facilitator, aggregator or custodian sits in between. With a `solana` block
the same routes also take x402 `exact` on Solana, your own fee payer paying the network fee
([Solana](#solana-the-solana-block)).

## Install

The package is not published. Build and pack it in this repo with its workspace dependencies
(`@agentpay/core`, `@agentpay/sdk` and `@agentpay/solana`), then install all four tarballs
together next to Express 5 in your own project (`../my-app` here), never in this repo's root,
which pnpm manages. Leave one out and npm looks for it on the public registry, where the
`@agentpay` name belongs to someone else:

```sh
pnpm install && pnpm build
pnpm -r --filter @agentpay/core --filter @agentpay/sdk --filter @agentpay/solana \
  --filter @agentpay/serve pack --pack-destination "$PWD/tarballs"
TARBALLS="$PWD/tarballs"
cd ../my-app   # your own project
npm install "$TARBALLS"/agentpay-{core,sdk,solana,serve}-0.0.0.tgz express@5.3.0
```

Node 24 or later, ESM only. The ledger is SQLite (`better-sqlite3`).

## Quickstart

```ts
import { serve } from '@agentpay/serve';
import express from 'express';
const agentpay = serve({
  network: 'base', rpcUrl: process.env.AGENTPAY_BASE_RPC_URL!, dataDir: './agentpay-data',
  receiver: '0xYourTreasuryAddress', executorKey: process.env.AGENTPAY_EXECUTOR_KEY!,
  routes: { 'GET /v1/fortune': { price: '$0.001', description: 'One fortune' } },
});
const app = express().use(agentpay.router);
app.get('/v1/fortune', (_req, res) => res.json({ fortune: 'Settled before served.' }));
agentpay.ready.then(() => app.listen(8080));
```

A full version with shutdown is [examples/paid-api](../../examples/paid-api/main.ts).
`curl -i localhost:8080/v1/fortune` answers 402 with the price in three schemes.

## Config

`serve(config, options?)` validates `config` with zod and throws before anything boots.

| Field | Meaning |
| --- | --- |
| `network` | `'base'`, or `'base-fork'` for a local fork with chainId 8453. |
| `rpcUrl` | A Base RPC, http(s) or ws(s). |
| `receiver` | The address USDC lands on. Keep its key cold and off this server. |
| `executorKey` | The hot key (0x + 32 bytes). It submits relays, settles `exact` payments and claims `batch-settlement` vouchers (as `receiverAuthorizer`). Fund it with ETH for gas only. |
| `routes` | `{ 'GET /v1/x': { price, description, schemes? } }`, at least one. `price` is USDC units (`1000n`, `1000`, `'1000'`) or dollars (`'$0.001'`). `schemes` defaults to all three. `/.well-known/agentpay.json` and `/agentpay/*` are reserved. |
| `dataDir` | The payment ledger and channel state. Keep it across restarts. |
| `maxValidToSeconds` | The furthest ahead a signed intent may expire. Default 300. |
| `receiptTimeoutMs` | How long a relay waits for its receipt. Default 120 s. |
| `reconcileIntervalMs` | How often relays left unconfirmed are resolved. Default 60 s; 0 runs it at boot only. |
| `claimIntervalSecs` | How often the channel manager claims every batch-settlement voucher owed. Default 900; must stay below the 24 h withdraw delay, so a payer's exit never finalizes past an unclaimed voucher. |
| `settleIntervalSecs` | How often claimed channel funds are settled to `receiver`. Default 3600. |
| `l1FeeFixture` | `{ l1Fee }`, required on `'base-fork'` and refused on `'base'`. |
| `relayThirdParty` | Relay mode: the executor also relays batches that pay any receiver, for `fee`, and `GET /agentpay/v1/quote` is mounted and advertised (a payer reads the fee's gas part there). Default `false`. Needs `fee`. |
| `fee` | `{ to, bps?, minAmount? }`, required with `relayThirdParty` and refused without it. `bps` is 0..10000 (default 25); `minAmount` is USDC units or dollars (default 0). `to` must not be the executor. |
| `rateLimit` | `{ perMinute, burst }`, positive whole numbers: a per-client-IP limit on `GET /agentpay/v1/quote` and `POST /agentpay/v1/pay` (and the two Solana relay routes). Off when absent. Below. |
| `solana` | x402 `exact` on Solana beside Base: `{ network, rpcUrl, payTo, feePayerKeyFile, mint?, transactionVersions?, ataCreationSponsored?, relayFeeTo?, relayRentUsdc?, relayMaxComputeUnits?, relayMaxPriorityFeeMicroLamports? }`. Off when absent. [Below](#solana-the-solana-block). |

`options.onError` receives failures with no request to answer (a reconcile pass, a 500) and each
orphan settlement (below). Default stderr. `options.onChannelEvent` receives each channel manager event (default: failures and blocks
go to `onError`). `options.solana` (`{ settlementCache?, rentLedger?, pendingSettlementStore? }`)
gives the Solana facilitator state shared by every process of one payee (below). The return value:

| Field | Meaning |
| --- | --- |
| `router` | Mount at `/`, before your priced handlers. |
| `ready` | Resolves once x402 has read the facilitator's supported kinds. Paid routes wait on it. |
| `reconcile()` | Resolves relays left unconfirmed. It runs at boot and on the interval. |
| `channels` | The channel manager: claims vouchers, settles, and serves refunds on one lane. It starts ticking once `ready` settles; `tick()` runs one pass by hand. |
| `close()` | Stops reconciling and the channel manager (an operation in flight finishes first), then closes the ledger. |
| `ledger`, `relayer`, `facilitator` | The parts, for tests and operators. |
| `solanaRelay` | With relay mode and a `solana` block: the relay behind the two Solana routes. Undefined otherwise. |

## HTTP surface

| Route | Answer |
| --- | --- |
| `GET /.well-known/agentpay.json` | `{ v: 1, chainId: 8453, receiver, executor, schemes, payEndpoint: '/agentpay/v1/pay', delegate, relayThirdParty }`, plus `fee` and `quoteEndpoint` in relay mode: what `pay()` reads. With a `solana` block it also carries `solana: { network, schemes: ['exact'], asset, payTo, feePayer, relay? }` ([below](#solana-the-solana-block)). |
| `GET /agentpay/v1/quote?receiver&buyAmount&sellToken` | Only in relay mode. `{ route, sellAmountMax, fee?, executor, delegate, lane, validToWindow }` for paying `receiver` exactly `buyAmount` USDC; below. |
| `GET /agentpay/v1/health` | `{ chainId, block, receiver, executor, schemes, version }`. With a `solana` block, `schemes` also lists `exact@<CAIP-2>`. |
| `POST /agentpay/v1/pay` | A `SignedPayment` (JSON, 256 kB max). Answers 200 with the `RelayReceipt` only after the transaction is mined and the USDC transfer equals the intent's amount. |
| `GET /agentpay/v1/pay/:paymentId` | The receipt for a settled payment (or for its orphan settlement, below, read-only: it never claims it), or 404. |
| `POST /agentpay/v1/channels/:channelId/refund` | A payer's cooperative close (the SDK's `closeChannel`): the latest stored voucher is claimed and the rest of the escrow refunded. Answers 200 `{ txHash, refunded }`. |
| `GET /agentpay/v1/solana/quote?to&amount` | Relay mode with a `solana` block only (404 otherwise). What a 0-SOL wallet's USDC send of `amount` base units to `to` costs, and the terms to sign it under. [Below](#the-solana-send-relay). |
| `POST /agentpay/v1/solana/pay` | Relay mode with a `solana` block only (404 otherwise). `{ transaction, paymentId }`, the payer-signed wire (16 kB max); the relay co-signs as fee payer, lands it, and answers its receipt once per payment id. |
| each priced route | 402 with `PAYMENT-REQUIRED` until a payment settles, then your handler. |

Refusals answer `{ code, detail }` with: `INVALID_PAYMENT` and `DEADLINE_TOO_FAR` 400,
`DUPLICATE_PENDING` 409 with `Retry-After`, `PAYMENT_ID_CONFLICT` 409, `SIMULATION_REVERTED` 422,
`SETTLEMENT_FAILED` 502, `FORK_L1_PRICING` 503, `RATE_LIMITED` 429 with `Retry-After` (only with
`rateLimit`), and any other code 400. On the refund route,
`NONCE_STALE` (the request was signed at an old `refundNonce`) and `HUMAN_TOUCH_REQUIRED` (a
channel blocked for good, e.g. USDC blacklisted the refund) are 409.

## What a 402 offers

`accepts` lists the route's schemes in this order:

| Scheme | Amount | Notes |
| --- | --- | --- |
| `exact` | `price` | ERC-3009 USDC authorization, settled up front. `maxTimeoutSeconds` 60. |
| `batch-settlement` | `price` | A voucher on a prepaid x402 channel. `extra.minDeposit` is `100000` (0.1 USDC), and the withdraw delay is 24 h. |
| `agentpay-swap` | `price` + gas | One Calibur batch from the payer: an exact-out swap from a sell token (WETH) and the payment, relayed by this server's executor. `maxTimeoutSeconds` is `maxValidToSeconds`. |
| `exact` on Solana | `price` | Only with a `solana` block, on routes that accept `exact`, listed after Base's entries: `network` your `solana.network`, `payTo` your `solana.payTo`, the asset your `solana.mint`, the same base units as Base's price. `maxTimeoutSeconds` 60. `extra` carries `feePayer` (your fee payer), `transactionVersions` and a recent blockhash, and `ataCreationRequired: true` when `ataCreationSponsored` is on. |

Every 402 requires the x402 payment-identifier extension: `[A-Za-z0-9_-]{16,128}`.

## Settle before serve

A paid request runs, in order: route match, replay check, payment-identifier required, verify,
ledger reserve, settle on chain, ledger mark settled, then `Cache-Control: no-store` plus
`PAYMENT-RESPONSE`, and only then your handler. If the handler throws or the response never
completes, the payment is marked unserved. A request carrying a payment id the ledger already
settled is served again and never charged twice. Your handler therefore never runs for money that
has not landed, and a payer's retry is safe.

One race can still charge a payer for nothing: a settle runs past the 120 s receipt timeout,
reconcile fails its payment id, the payer retries under the same id, and only then does the first
settle land. The id now belongs to the retry, so the first charge is recorded as an orphan
settlement (ledger table `orphan_settlements`: payment id, attempt, tx, scheme, amount, route,
payer, unclaimed), `onError` is told once, and the request answers `PAYMENT_ID_CONFLICT` 409
whose `detail` and `txHash` name the transaction. serve never refunds it by transfer; it serves
what was paid for. The payer redeems it by sending the same payment again: on a priced route the
same `PAYMENT-SIGNATURE` (same payer, payload and route) runs your handler once with no new
charge, and a second redemption is refused 409; on `POST /agentpay/v1/pay` the same
`SignedPayment` (its signature proves the payer) answers the orphan's `RelayReceipt` and claims
it, and another payer's payment under that id is refused `PAYMENT_ID_CONFLICT` 409.
`GET /agentpay/v1/pay/:paymentId` is read-only: it answers the orphan's receipt to whoever asks
(the receipt is on chain anyway) but never claims it. A redemption whose handler throws or never
completes is owed again.

## Rules and refusals

serve re-checks what the payer's SDK checked: chainId 8453, the delegate allow-list, no foreign
7702 code, executor = this payee's executor (also for a relayed payment), `payerAuthorizer` =
`address(0)`, no ERC-6492 wrap. It also owns two rules itself:

- Settle before serve, with payment-id idempotency and `Cache-Control: no-store` (above).
- L1 data cost is never read off a fork. On `'base-fork'`, gas is priced from `l1FeeFixture`, and
  without one `serve()` throws `FORK_L1_PRICING`.

Verify runs every check it can make off-chain before it reads the chain: the chain and app data,
the authorization, the executor, amounts and fee structure, the recompiled calls, the batch nonce,
the root keyHash and the batch signature. A forged or malformed payment is refused without a
single RPC call. Only then does it read the payer's code, the gas a relayed fee must cover, the
chain clock for the deadline and the lane's on-chain seq. One settlement's gas (gas price, L1 fee
and the QuoterV2 call) is quoted at most once per ~2 s Base block and shared by every 402, quote
and verify inside it; a failed read is not kept.

## Relay mode and the fee

Off by default. With `relayThirdParty` on, `POST /agentpay/v1/pay` also relays a payer's batch
that pays a receiver other than `receiver`. The payer's own account does the swap and pays out
both legs; the executor only broadcasts and never holds the value. A relayed intent carries the
fee:

```
fee = max(minAmount, ceil(buyAmount * bps / 10_000)) + gasUsdc
```

`gasUsdc` is one settlement's gas in USDC (the same quote the `agentpay-swap` 402 adds), so the
executor is reimbursed. The batch swaps `buyAmount + fee` into the payer, then transfers exactly
`buyAmount` to the receiver and the fee to `fee.to`. There is no gas leg. Verify recompiles the
calls (so both transfers are checked structurally), requires `fee.to` to be this payee's and the
amount to be at least the fee at today's gas (a gas drop since the quote still passes), and
refuses anything else as `FEE_MISMATCH`. It also refuses a receiver that is the payer or the fee
wallet, and a gas leg on a relayed payment. The receipt check sums USDC `Transfer`s to the
receiver (`buyAmount`) and to `fee.to` (the fee). A payment to `receiver` itself carries no fee,
exactly as without relay mode. A 402 always pays `receiver`; only `/pay` relays.

Relay mode also mounts `GET /agentpay/v1/quote`, advertised as the well-known `quoteEndpoint`:
the SDK reads the fee's gas part there before it signs. It answers the route and `sellAmountMax`
for `buyAmount + fee`, the fee (`{ to, amount, gasUsdc }`, absent for `receiver` itself), the
executor and delegate to sign for, the lane (`laneOf(receiver)`), and the `validTo` window
(`{ minHeadroomSeconds, maxSeconds }`). A malformed query is `INVALID_PAYMENT` 400.

## Solana: the `solana` block

Off by default. With it, every route that accepts `exact` also offers `exact` on Solana, settled by
an in-process facilitator like Base's: the payer signs a transaction whose fee payer is yours, and
serve co-signs as fee payer, lands it, and only then runs your handler (settle before serve, the
same ledger and payment ids). The payer needs no SOL. Paying it: the SDK's
[`solanaExact` rail](../sdk/README.md#paying-on-solana-rails), `agentpay pay` or `agentpay_fetch`.

```ts
const agentpay = serve({
  network: 'base', rpcUrl, dataDir, receiver, executorKey, routes,
  solana: {
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // mainnet; devnet and testnet ids too
    rpcUrl: process.env.SOLANA_RPC_URL!,
    payTo: 'YourSolanaTreasuryAddress',                 // owner of the token account paid into
    feePayerKeyFile: './solana-fee-payer.json',         // solana-keygen file, mode 0600
  },
});
```

| Field | Meaning |
| --- | --- |
| `network` | A CAIP-2 id `@x402/svm` 2.32.0 accepts: mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` or testnet. Any other id is refused at boot; a local validator stands in under devnet's id with its own `rpcUrl`. |
| `rpcUrl` | The facilitator's http(s) JSON-RPC: its reads, simulations and sends, and the 402's blockhash. |
| `payTo` | The payee (base58): the owner of the token account the payment lands in. It may not be the fee payer. |
| `feePayerKeyFile` | The fee payer's `solana-keygen` file (64 integers), mode 0600: refused at boot when unreadable, readable by group or other, or not keygen JSON. The fee payer pays network fees (and sponsored rent) in SOL; it is never a token authority, and `ready` settles only once its public half is proved to be its seed's. Fund it with SOL only. |
| `mint` | The token paid. Default the network's USDC. A route's price is the same base units on both chains, so another mint must be a 6-decimal dollar token too. |
| `transactionVersions` | Message versions accepted. Default `[0]`. |
| `ataCreationSponsored` | Default `false`. When on, the 402 marks `payTo` `ataCreationRequired` and the fee payer funds `payTo`'s token account the first time it does not exist: one rent, read from the chain (a token account is 1 488 440 lamports on mainnet and devnet as of 2026-11-24; 2 039 280 on a local `solana-test-validator` 3.1.10). A 24 h ledger keeps it from funding one owner twice. |
| `relayFeeTo` | Relay mode only: the wallet a relayed send's fee leg pays. Default `payTo`. Never the fee payer (boot refuses it). |
| `relayRentUsdc` | Relay mode only: USDC (units or `'$0.40'`) a relayed send pays on top of the fee when it creates the recipient's token account. Unset: a send to a wallet with no token account is refused, because rent is never a gift. |
| `relayMaxComputeUnits` | Relay mode only: the highest compute-unit limit a relayed send may set. Default 120 000. |
| `relayMaxPriorityFeeMicroLamports` | Relay mode only: the highest compute-unit price, micro-lamports a unit. Default 10 000. |

The four `relay*` fields are refused at boot without `relayThirdParty`. A paid route's Solana
payment is held to the same two compute caps (the defaults when relay mode is off): the payer
picks its priority fee, and your fee payer pays it.

**The facilitator.** A payment with one `TransferChecked` and no account creation or split goes to
`@x402/svm` 2.32.0's stock `ExactSvmScheme` unchanged. The stock scheme refuses a fee-payer-funded
`CreateIdempotent` and splits, so agentpay's own verifier (`@agentpay/solana/x402-facilitator`,
`ExtendedExactSvmScheme`) verifies and settles those shapes by the public x402 specification of
`exact` on Solana (the x402 SVM spec's sections 5.4, 5.5 and 5.7): the fee payer signs as fee payer
only, moves no token, and loses only the fee and, when sponsored, the rent read from the chain; the
compute caps hold; the simulation is clean.

**What serve records.** A Solana settle's base58 signature and payer go on the ledger row, and on
an orphan settlement record (above) too; a Solana signature is compared exactly, since base58 is
case-sensitive. A settle that was sent but whose landing was not seen keeps its reservation, on
the paid route as on the relay route: reconcile resolves it from the chain, by the signature serve
itself made at co-signing or by its blockhash lapsing, and never marks it failed while it can
still land.

**State in process memory.** The duplicate-settle cache, the broadcasts a settle is still
confirming and the 24 h ledger of sponsored account creations live in this process's memory, one
of each per `serve()`: a restart forgets them, and several replicas do not share them. A payee
running more than one process injects shared ones through `serve(config, { solana: {
settlementCache, rentLedger, pendingSettlementStore } })`. The payment ledger itself is the SQLite
file in `dataDir`, as on Base.

**The discovery document's `solana` object**: `{ network, schemes: ['exact'], asset, payTo,
feePayer }`, and in relay mode `relay: { quoteEndpoint: '/agentpay/v1/solana/quote', payEndpoint:
'/agentpay/v1/solana/pay', feeTo, fee: { bps, minAmount }, rentUsdc?, maxComputeUnits,
maxPriorityFeeMicroLamports }` (amounts as decimal strings). Without a `solana` block neither the
document nor health mentions Solana.

### The Solana send relay

Relay mode with a `solana` block (`relayThirdParty`, `fee`, `solana`) also lets your fee payer
relay a 0-SOL wallet's USDC send to anyone, for the same fee schedule. Both routes answer 404
without it. `agentpay send --relay <your origin>` is the client.

1. `GET /agentpay/v1/solana/quote?to=<address>&amount=<base units>` answers `{ network, asset, to,
   toTokenAccount, amount, fee, rent, createAccount, feeTo, feeToTokenAccount, feePayer,
   blockhash, lastValidBlockHeight, maxComputeUnits, maxPriorityFeeMicroLamports, payEndpoint }`
   (amounts and heights as decimal strings). `fee` is `max(minAmount, ceil(amount × bps /
   10 000))` plus `rent`, which is `relayRentUsdc` when the recipient's token account does not
   exist yet (`createAccount`) and 0 otherwise; there is no gas part, since the fee covers your
   SOL. A recipient that is your fee payer or fee wallet is refused, and so is one with no token
   account while `relayRentUsdc` is unset.
2. The payer signs one transaction, your fee payer its fee payer: the compute budget within the
   caps, at most one `CreateIdempotent` of the recipient's token account, its `TransferChecked` of
   `amount` to the recipient, its `TransferChecked` of `fee` to `feeTo`, and a memo that is the
   payment id. The fee leaves in the payer's own transaction: the relay never holds the amount and
   is never a token authority.
3. `POST /agentpay/v1/solana/pay` `{ transaction, paymentId }` verifies it (signatures, fee payer
   isolation, the caps, a clean simulation), reserves the payment id with the transaction, its
   signature and its last valid block height, co-signs as fee payer, lands it, and answers
   `{ paymentId, status: 'settled', network, signature, payer, to, amount, fee, feeTo }`. The same
   payment id again is answered from the ledger and sends nothing.

What the relay refuses, each with a test: a create for an account that already
exists (a create is charged and its rent reserved whenever the transaction carries one, since the
recipient could close the account before the send lands); a fee leg below the schedule
(`FEE_MISMATCH`); a compute-unit limit or price above the caps, before any simulation
(`BUDGET_EXCEEDED`); a simulation that fails (`SIMULATION_REVERTED`); an id in flight
(`DUPLICATE_PENDING`) or taken by other bytes (`PAYMENT_ID_CONFLICT`). A send that may still land is
never marked failed: it stays reserved until reconcile reads it landed, or its blockhash lapsed.

**Sizing `fee.minAmount`.** Boot refuses `fee.minAmount` 0 with a `solana` block in relay mode: a
small send's fee is the floor, and a zero floor leaves your fee payer paying SOL for nothing. At
the caps a relayed send costs it at most two signatures (2 × 5 000 lamports) plus
`ceil(relayMaxComputeUnits × relayMaxPriorityFeeMicroLamports / 10^6)` lamports of priority fee:
11 200 lamports at the defaults (`relayWorstCaseLamports`), plus the rent of an account it creates,
which `relayRentUsdc` repays. serve knows no SOL price, so it cannot check the fee against that:
set `fee.minAmount` to at least that many lamports' worth of USDC at the SOL price you plan for,
and `relayRentUsdc` to the rent likewise. Read the rent for your cluster with
`getMinimumBalanceForRentExemption(165)` (1 488 440 lamports on mainnet and devnet on 2026-11-24);
serve's verifier reads the same figure from the chain when it checks what the fee payer loses.

## Rate limit

Off by default. With `rateLimit: { perMinute, burst }`, each client IP holds up to `burst` tokens
and regains `perMinute` a minute; `GET /agentpay/v1/quote` and `POST /agentpay/v1/pay` (the two
public routes that spend RPC) each take one from the same bucket, so a quote and its payment take
two. An empty bucket answers 429 `{ code: 'RATE_LIMITED', detail }` with `Retry-After` in seconds,
before the body is parsed or the chain is read. Every other route is unlimited. An IPv6 client is
keyed by its /64. The buckets live in memory and a restart refills them.

The client is express's `req.ip`. Behind a reverse proxy, tell the app to trust it, or every
request shares the proxy's bucket. Trust exactly one hop, and only from a loopback or private peer:
nginx on the same host arrives from loopback, and behind a Docker-published port from the compose
network's bridge gateway (a 172.16/12 address). `trustOneProxyHop` is that rule:

```ts
import { serve, trustOneProxyHop } from '@agentpay/serve';

app.set('trust proxy', trustOneProxyHop);
app.use(served.router);
```

`req.ip` is then the address the proxy put rightmost in `X-Forwarded-For` (nginx appends the peer
with `$proxy_add_x_forwarded_for`, or sets it alone with `proxy_set_header X-Forwarded-For
$remote_addr;`), never one a client wrote left of it, and the header from a public peer is ignored.
Do not use `'loopback, uniquelocal'`: it trusts every private hop, so a client nginx saw at a
private address is keyed on whatever it wrote in the header and gets a fresh bucket each time.
Without `trust proxy` the header is ignored.
