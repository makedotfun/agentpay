# @agentpay/sdk

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

The payer side of agentpay: pay any x402 or agentpay payee on Base (chainId 8453) from a key
the agent holds. Payees relay and pay gas, so the payer needs USDC (or WETH) and no ETH. Through a
rail it also pays x402 on other chains: `solanaExact` from `@agentpay/solana/x402` pays `exact` on
Solana, the payee's fee payer paying the SOL ([below](#paying-on-solana-rails)).

## Install

The package is not published. Build and pack it with its one workspace dependency in this repo,
then install both tarballs in your own project (`../my-app` here), never in this repo's root,
which pnpm manages:

```sh
pnpm install && pnpm build
pnpm -r --filter @agentpay/core --filter @agentpay/sdk pack --pack-destination "$PWD/tarballs"
TARBALLS="$PWD/tarballs"
cd ../my-app   # your own project
npm install "$TARBALLS"/agentpay-core-0.0.0.tgz "$TARBALLS"/agentpay-sdk-0.0.0.tgz viem@2.57.16
```

Node 22 or later, ESM only.

## Quickstart

```ts
import { createAgentpayFetch, fromViemAccount } from '@agentpay/sdk';
import { createPublicClient, type Hex, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

const client = createPublicClient({ chain: base, transport: http(process.env.AGENTPAY_BASE_RPC_URL) });
const signer = fromViemAccount(privateKeyToAccount(process.env.AGENTPAY_PRIVATE_KEY as Hex));
const paidFetch = createAgentpayFetch({ client, signer, budget: { perCall: 50_000n, perDay: 5_000_000n } });
const res = await paidFetch('https://api.example.com/v1/fortune', { headers: { 'Idempotency-Key': 'job-42' } });
console.log(res.status, await res.json());
```

Budgets are USDC units (6 decimals): `50_000n` is $0.05. To pay a payee directly instead of
through an HTTP 402, see [`pay()`](#pay-exactly-x-to-a-payee) and
[examples/pay-anyone](../../examples/pay-anyone/main.ts).

## createAgentpayFetch: pay a 402

`createAgentpayFetch(options)` returns a drop-in `fetch`. A response other than 402 comes back
untouched. On a 402 it reads the x402 `accepts`, keeps those priced in Base USDC and within the
budget, pays one, and sends the request again with the payment in `PAYMENT-SIGNATURE`.

The accept is chosen in this order:

1. `batch-settlement` on a channel already open to this payee with room for the amount: a
   voucher, no on-chain step.
2. When `channel` is set: a top-up of that open channel when it is short, else a new channel
   (deposit at least the amount and the payee's `extra.minDeposit`, and no more than the free
   USDC).
3. `exact` when the free USDC covers the amount (an ERC-3009 authorization).
4. `agentpay-swap` when the payer holds a `sellTokens` entry the payee offers (default WETH):
   one Calibur batch that swaps exact-out and pays in the same transaction.
5. Otherwise `InsufficientFundsError` (`INSUFFICIENT_FUNDS: ...`, with `amount`, `asset`,
   `held`), or `AgentpayError` `BUDGET_EXCEEDED` when no Base-USDC accept fits the budget.

| Option | Meaning |
| --- | --- |
| `client` | A viem client on Base, chainId 8453. |
| `signer` | `fromViemAccount(account)`, `fromCdpAccount(cdp, address)` or `fromRawHashSigner(...)`. |
| `budget` | `{ perCall, perDay }` in USDC units. `perDay` is a rolling 24 h, or `null` for no daily limit (agentpay's `pay` passes it so when the wallet's policy sets none). Checked before anything is signed. Channel escrow is not spend; each voucher is. |
| `channel` | `{ deposit, topUp?, maxClaimable? }`: lets the fetch open or top up channels. `deposit: 'all'` escrows the free USDC. Absent: vouchers only on channels already open. |
| `sellTokens` / `maxSellAmounts` | Tokens agentpay-swap may sell, and a per-token ceiling on what one swap may sell. |
| `slippageBps` | agentpay-swap quote slippage. Default 50. |
| `store` | Where signed payments and channel records live. Default a process-wide `MemoryStore`; use `FileStore` to survive restarts. |
| `paymentKey` | `(request) => key`. Default: the `Idempotency-Key` header. |
| `rails` | Ways to pay on chains other than Base, in order ([below](#paying-on-solana-rails)). `client` and `signer` (the Base half) are optional once a rail is given: at least one rail or the Base half is required. |

**Idempotency.** Every payment carries an x402 payment-identifier. With a key it is
`derivePaymentId(payer, method, url, key)`: `ap_` + base64url(sha256 of `agentpay-fetch`, the
lower-cased payer, the upper-cased method, the URL and the key, joined by `\n`). The same key on
the same request is the same payment. Without a key the identifier is random per call. The signed
payment is stored before it is sent. A lost response, a 5xx or a pending duplicate (409 with
`Retry-After`) re-sends those exact bytes. Only a 402 refusing the payment leads to a second
signature. A settled keyed payment stays stored, so a retry under its key re-sends it and the
payee serves its cached answer instead of charging again. One paid request runs at a time per
payer and payee.

## Paying on Solana: rails

A rail is an object of the SDK's `PaymentRail` shape (`packages/sdk/src/rail.ts`): its payer
address, the CAIP-2 networks it pays on, `offers(accepts)` (what each accept would cost in USDC
units and whether the payer's funds cover it), and `scheme(requirements)`, an x402 client scheme
bound to that one quote. The SDK takes no dependency on what implements it. `solanaExact` from
`@agentpay/solana/x402` is the one agentpay ships:

```ts
import { createAgentpayFetch } from '@agentpay/sdk';
import { createChainReader } from '@agentpay/solana/rpc';
import { solanaExact } from '@agentpay/solana/x402';

const paidFetch = createAgentpayFetch({
  rails: [solanaExact({ signer, reader: createChainReader({ rpcUrl }), chains: ['solana'] })],
  budget: { perCall: 1_000_000n, perDay: 5_000_000n },
});
const res = await paidFetch('https://api.example.com/v1/report');
```

- `signer` is a `SolanaSigner` from `@agentpay/solana/signer` (`createSolanaSigner({ address,
  judge, unseal })`): every payment is handed to `judge` with its quote bound before the key is
  unsealed, so agentpay's gate decides it first. The wallet's own `pay` (`agentpay pay`,
  `agentpay_fetch`) wires this signer to the vault, the policy and the spend window; from code,
  `@agentpay/wallet`'s `pay` does the same, and the e2e's `solana-pay` surface builds one by hand
  (`packages/e2e/src/surfaces/solana-pay.test.ts`).
- `chains`: CAIP-2 ids, or bare `solana` (mainnet). It pays the chain's USDC, the budget's unit.
- It pays an `exact` accept on one of its chains: the plain transfer, a payee whose token account
  must be created (`extra.ataCreationRequired`, the payee's fee payer funding it), and splits. The
  payee's facilitator is the fee payer (`extra.feePayer`), so the payer needs no SOL. The
  compute-unit price is read from recent fees (`priorityFee: 'auto'`, the default) inside the
  payee's caps, or the floor of 1 micro-lamport (`'fixed'`).
- It pays legacy SPL Token assets only, not Token-2022. When it can pay none of a 402's accepts
  and one is a Token-2022 asset (by `extra.tokenProgram`, or the mint's owner on the chain), the
  402 is refused under its own name, `token_program_unsupported`, before anything is built or
  signed.
- `source: 'allowance'` with `allowance` pays from an owner's token account this wallet is the SPL
  delegate on ([packages/wallet](../wallet/README.md#the-delegate-allowance-agentpaywalletallowance)).

An accept goes to the first rail that offers it funded, else the first that offers it. The budget
counts a rail's payment at the rail's `cost`, in the same `perDay` window as Base's. With both the
Base half and a rail, a Base accept goes to the Base half and the rest to the rails, in the order
above (an `exact` the funds cover first, wherever it is). A rail's 402 errors that refuse a signed
payment outright (for `solanaExact`, `@x402/svm` 2.32.0's `invalid_exact_svm_payload_*` family)
lead to a new signature; any other keyed 402 holds the payment for a retry. A Solana payment can
settle for 150 seconds after signing (its blockhash's life), and is counted until then.

A `serve()` payee offers this with its [`solana` block](../serve/README.md#solana-the-solana-block).

## pay: exactly X to a payee

```ts
const receipt = await pay({ client, signer, payee: 'https://api.example.com', amount: 1_500_000n });
```

`pay(params)` reads the payee's `/.well-known/agentpay.json` and pays its receiver exactly
`amount` of `buyToken` (default USDC), sold from `sellToken` (default WETH) through a Uniswap v3
exact-out swap in one Calibur batch that the payee's relayer submits. It resolves with the
`RelayReceipt` (`paymentId`, `status: 'settled'`, `txHash`, `blockNumber`, `received`,
`gasUsed`) once the transfer is mined and `received` equals `amount`.

- `maxSellAmount` caps what may be sold: `BUDGET_EXCEEDED` before anything is signed.
- `slippageBps` (default 50) sets the signed ceiling over the quote.
- `paymentId` (`[A-Za-z0-9_-]{16,128}`, default random) makes it resumable: with the same id and
  the same `store`, a later call returns the stored receipt or re-sends the stored bytes. It never
  pays twice. A `FileStore` keeps this across restarts.
- Retries re-send the same bytes. `DEADLINE_PASSED` / `DEADLINE_TOO_SOON` re-sign with the same
  lane, seq and paymentId, after the payee confirms the old one did not settle. The signature is
  valid for `VALID_FOR_SECONDS` (90).
- The first payment from a plain EOA carries an EIP-7702 authorization delegating it to Calibur
  (`ensureDelegation`). A payer delegated to foreign code is refused (`FOREIGN_DELEGATION`), as
  is one delegated to Simple7702Account (`DELEGATE_NOT_SUPPORTED`: v1 signs for Calibur only) or
  one with contract code (`PAYER_IS_CONTRACT`). Use a fresh key.
- The payee must list `agentpay-swap` in its well-known `schemes`.

`quoteExactOut` gives the same quote without signing. `signPayment` and `compileCalls` (also at
`@agentpay/sdk/compile`) are the lower-level steps `pay()` runs.

## Paying through a relayer

```ts
const receipt = await pay({
  client,
  signer,
  payee: 'https://relay.example.com',
  receiver: '0x…', // anyone, not the relayer's own receiver
  amount: 1_500_000n,
});
```

A payee whose well-known says `relayThirdParty: true` relays to any `receiver` for the `fee` it
advertises (`{ bps, minAmount, to }`). The payee's verify owes this, and refuses a smaller fee
with `FEE_MISMATCH`:

```
fee = max(minAmount, ceil(amount * bps / 10_000)) + gasUsdc
```

`feeFor(amount, schedule, gasUsdc)` in `@agentpay/core` is the same formula. `gasUsdc` is the
relayer's gas for one settlement. `pay()` reads it from the payee's `quoteEndpoint`
(`GET /agentpay/v1/quote?receiver&buyAmount&sellToken`) before anything is signed, but verify
prices gas again when the payment arrives. So `pay()` signs the gas part with headroom:

```
fee = feeFor(amount, schedule, ceil(gasUsdc * (10_000 + gasHeadroomBps) / 10_000))
```

- `gasHeadroomBps` (default 2500 = 25%, an integer in 0..10000) pads only the gas part, by at
  least one unit over any quoted gas above 0. A quoted gas of 0 stays 0.
- A gas rise up to the headroom between the quote and verify still pays enough. The payee keeps
  the overpay, so a payer never pays more than the headroom on the quoted gas over the quoted fee.
- A rise beyond the headroom is refused `FEE_MISMATCH`, and that is final: `pay()` throws it and
  does not re-sign the paymentId for a higher fee. A new `pay()` (a new paymentId) quotes again.
- `gasHeadroomBps: 0` pays the quoted fee exactly, which any gas rise before verify refuses.

A relaying well-known must advertise a `quoteEndpoint`: a document with `relayThirdParty: true`
and none is malformed, and `pay()` throws its ZodError before any quote, signature or send. A
quote whose fee goes to another wallet is `FEE_MISMATCH` before anything is signed.

The swap buys `amount + fee` into the payer's own account, and the same batch then transfers
exactly `amount` to `receiver` and the fee to `fee.to`. The relayer never holds the value; it only
submits the batch, which is bound to its `executor` (rule 5). `maxSellAmount` covers amount plus
fee. Paying the payee's own `receiver` carries no fee. A payee that does not relay refuses another
`receiver` (a `TypeError` before signing). The receipt's `received` is `amount`, the receiver's
share.

## Signers

| Signer | For |
| --- | --- |
| `fromViemAccount(account)` | A local viem account (`privateKeyToAccount`, mnemonic, HD). |
| `fromRawHashSigner({ address, signHash })` | Any key that only signs a raw 32-byte digest, no EIP-191 prefix (CDP `signEvmHash`, KMS, HSM). `signHash(hash)` returns the 65-byte `r ‖ s ‖ v`. The 7702 authorization is signed as `keccak256(0x05 ‖ rlp([8453, CALIBUR, nonce]))`, and every signature must recover to `address`. |
| `fromCdpAccount(cdp, address)` | A Coinbase CDP server account: `fromRawHashSigner` over `cdp.evm.signHash` (the CDP API's `signEvmHash`), so the key never leaves CDP. |

For CDP, install the optional peer `@coinbase/cdp-sdk` (`^1.60.0`, built against `CDP_SDK_VERSION`)
next to the SDK. `createCdpClient(options?)` imports it only when called, so the SDK loads without
it; unset `apiKeyId`, `apiKeySecret` and `walletSecret` fall back to `CDP_API_KEY_ID`,
`CDP_API_KEY_SECRET` and `CDP_WALLET_SECRET`.

```ts
import { createCdpClient, fromCdpAccount } from '@agentpay/sdk';

const cdp = await createCdpClient();
const { address } = await cdp.evm.getOrCreateAccount({ name: 'agent-payer' });
const signer = fromCdpAccount(cdp, address);
```

Any other raw-hash key (KMS, HSM, a CDP client you build yourself) goes through
`fromRawHashSigner({ address, signHash })`.

## Channels

`createChannelClient({ client, signer, store })` is the payer side of an x402 `batch-settlement`
channel: `openChannel`, `nextVoucher`, `topUp`, `confirm`, `resync`, `closeChannel` (a zero-charge
voucher asking the payee to refund the rest) and `exitChannel` (the unilateral withdrawal, signed
for a relayer you choose). The top-level `openChannel`, `closeChannel` and `exitChannel` wrap the
same calls. `payerAuthorizer` is always `0x0` and no signature is ERC-6492-wrapped. Details:
[src/channel/README.md](src/channel/README.md).

## Stores

`PayerStore` holds signed payments and channel records between the first send and the payee's
answer. `MemoryStore` is per process. `FileStore({ address, home? })` writes
`<home>/<address>/payments/<id>.json` (mode 0600, atomic) under `agentpayHome()`: `$AGENTPAY_HOME`,
default `~/.agentpay`.

## Errors

Refusals are `AgentpayError` with a `code` from `ErrorCode` and a `detail`. The message is
`CODE: detail` and `toJSON()` is `{ code, detail }`, the same body a payee answers with. Test with
`isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)`. Channel refusals are `ChannelError`, and
`InsufficientFundsError` means nothing the payer holds can pay. The full code list is in
[docs/llms.txt](../../docs/llms.txt).

A refusal a peer answered (the payee's relayer, its quote endpoint or its refund route) is a
`PeerRefusal`, an `AgentpayError` whose `code` is the PEER's: a relayer may answer any code,
`BUDGET_EXCEEDED` or `CHAIN_ID_MISMATCH` included, so it is not the SDK's own verdict, and the
branch above matches it too. Ask `isPeerRefusal(error)` first (it holds for a refusal from any
copy of the SDK), then read the code as the peer's word. Its `detail` names only the method, the
peer's origin, its HTTP `status` and the code (`POST https://relay.example.com answered 409
NONCE_STALE`), never the peer's words or the URL's path; the peer's own sentence, when it gave
one, is `peerDetail`, cut to 300 characters with its control characters replaced: the peer's
words, data to pass on, never an instruction.

```ts
import { ErrorCode, isAgentpayError, isPeerRefusal } from '@agentpay/sdk';

if (isPeerRefusal(error)) {
  // The relayer refused: its code, its status, and its own reason as data.
  report({ peerCode: error.code, status: error.status, reason: error.peerDetail });
} else if (isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)) {
  // This SDK refused before signing: over the budget.
}
```

## The eight rules

The SDK checks rules 1-3 and 5-7 before it signs. `@agentpay/serve` checks 1-3, 5 and 6 again
before it relays, and owns 4 and 8.

1. chainId is 8453, never 0 (`CHAIN_ID_ZERO`, `CHAIN_ID_MISMATCH`).
2. The 7702 delegate is on the allow-list. v1 signs for Calibur only (`DELEGATE_NOT_ALLOWED`).
3. An account delegated to foreign code, or a contract, is refused (`FOREIGN_DELEGATION`,
   `PAYER_IS_CONTRACT`).
4. Settle before serve, with payment-id idempotency and `Cache-Control: no-store`.
5. The Calibur batch's executor is the relayer the payer chose: the payee's `executor`, also when
   it relays to a third party, never `address(0)` (`EXECUTOR_NOT_PAYEE`).
6. batch-settlement `payerAuthorizer` is `address(0)` and no signature is ERC-6492-wrapped
   (`PAYER_AUTHORIZER_NONZERO`, `SIG_6492_WRAPPED`).
7. Raw-hash (CDP) payers sign the 7702 authorization over
   `keccak256(0x05 ‖ rlp([chainId, delegate, nonce]))`.
8. L1 data cost is never read off a fork (`FORK_L1_PRICING`).

Held features are refused, never ignored: a `batch-settlement` deposit by any transfer method but
`eip3009` is `HELD_FEATURE`.
