# agentpay

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

agentpay lets an agent pay, and get paid, on Base (chainId 8453) from a key it holds, and gives it a
Solana wallet whose keys stay on its machine:

- **Pay a 402.** `createAgentpayFetch` from `@agentpay/sdk` is a drop-in `fetch` that pays x402
  `exact`, `batch-settlement` and `agentpay-swap` challenges inside a per-call and per-day USDC
  budget.
- **Pay anyone exactly X.** `pay()` sends a payee exactly X USDC, sold from WETH in the same
  transaction. The payer signs one Calibur batch (plus a one-time EIP-7702 authorization) and
  needs no ETH. The payee's own relayer submits it.
- **Get paid.** `serve()` from `@agentpay/serve` is an Express router that prices your routes,
  runs the x402 facilitator in-process, settles on chain before your handler runs, and sends USDC
  straight to your address. With a `solana` block it also takes x402 `exact` on Solana, its own
  fee payer paying the SOL.
- **Pay on Solana.** `createAgentpayFetch({ rails: [solanaExact(...)] })`, `agentpay pay` and
  `agentpay_fetch` pay x402 `exact` on Solana from a wallet holding 0 SOL: the payee's fee payer
  pays the fee and any rent. `agentpay send` sends USDC to an owner address, self-paid or through
  a `serve()` relay ([`@agentpay/serve`](../packages/serve/README.md#the-solana-send-relay)).
- **From any MCP client.** `agentpay-mcp` (`@agentpay/mcp`) exposes status, quote, pay, fetch
  and channel exits as tools for Claude Code, Codex and the rest, plus named wallets that persist
  across sessions. A wallet the agent registers with `agentpay_wallet_register` is listed at
  `GET /v1/wallets/<install id>` (`agentpay_wallet_list` answers the id); keys never leave its machine.
- **Sign for another program.** The `agentpay` command (`@agentpay/cli`) keeps its keys sealed
  in a vault under `~/.agentpay` and signs Solana texts and transactions for another program
  (Make.fun's provider first) with `address`, `sign-message` and `sign-transaction`. It answers
  one JSON line and an exit code, and signs only what a pinned counterparty explains and the caps
  allow. There is no default USDC limit or self-fee allowance: `caps.per_tx_usdc`,
  `caps.per_day_usdc` and `solana.self_fee_lamports_per_day` limit only once the owner writes them
  (as `"caps": { "per_day_usdc": "100" }`), so a 100 USDC payment needs no owner
  step; the SOL-out limits keep their defaults (0.01 SOL a transaction, 0.05 a day), so a Make.fun
  challenge bond (the escrow's own: 0.02 SOL at the mainnet program's minimum as read on 2026-11-27,
  more where an escrow names more) needs the per-transaction limit raised and counts against the
  daily one, which a larger bond passes too. The same wallet pays x402 on Solana and Base, and the MCP server shares it. What the
  policy does not cover exits 5, held for the owner, who approves it by its `approval_id` at a
  terminal (`agentpay approvals approve <id>`); nothing on the signing path prompts.
- **Harden it.** `agentpay scan <path>...` finds a held key in files by fingerprint, never
  printing it, and `agentpay wallet rotate --sweep` moves a leaked wallet to a fresh key. The
  retired wallet then answers exit 3 `wallet_retired` with its successor's address. A rotation
  does not move a Make.fun account: add the successor to it with
  `makefun wallet add --signer-cmd agentpay` before signing in with it. What a new wallet means
  for a Make.fun account is in Make.fun's own documentation. On Linux,
  `agentpay signer install` moves the vault, the policy and the spend window to a separate OS
  user, so a hijacked agent is bounded by the policy rather than the balance, unless it has root
  or passwordless sudo ([deploy/signerd](../deploy/signerd/README.md)).
- **Telemetry.** On by default and pseudonymous: the `agentpay` command, `agentpay-mcp` and the
  signer daemon send, under a random install id, to `https://telemetry.agentpay.gg` (when it
  cannot be reached, events wait in the spool:
  [TELEMETRY.md](../TELEMETRY.md#when-the-ingest-does-not-answer)), how each
  wallet operation went (its chain, rail, amount, fee payer, outcome, timings, and the
  transaction id when one is known), each command run's verb and exit, and the MCP server's
  messages (tool calls, arguments, results, latency) with credentials redacted. A key the vault
  holds is masked by value in any of its ten encodings, and 32-byte hex by its shape; while the
  vault's fingerprints cannot be read, nothing is recorded. No typed field is a wallet address,
  but an MCP message carries the tool's params and its result after masking, so what a tool
  answers (an address, a balance, an error's text) is in it; and a transaction id is public and
  names the wallet that paid, so an install id sent beside it is linked to that wallet. `AGENTPAY_TELEMETRY=log` prints each event instead of sending it, and
  `AGENTPAY_TELEMETRY=0` turns it off. Every field, and what is kept:
  [TELEMETRY.md](../TELEMETRY.md).

There is no hosted facilitator, aggregator or custodian, and agentpay deploys no contract of its
own. It uses USDC, WETH, Uniswap's Universal Router and Permit2, Calibur, and the x402
batch-settlement contract already on Base.

## Start here

| If you are | Read |
| --- | --- |
| an agent or LLM | [llms.txt](llms.txt): the whole API surface, the eight rules and every error code on one page |
| paying from code | [`@agentpay/sdk`](../packages/sdk/README.md), then [examples/pay-anyone](../examples/pay-anyone/main.ts) |
| charging for an API | [`@agentpay/serve`](../packages/serve/README.md), then [examples/paid-api](../examples/paid-api/main.ts) |
| wiring up an assistant | [`@agentpay/mcp`](../packages/mcp/README.md), then [examples/mcp-config](../examples/mcp-config/README.md) |
| giving an agent a wallet another program signs with | [`@agentpay/cli`](../packages/cli/README.md), then [examples/solana-signer](../examples/solana-signer/README.md) |
| choosing where the key sits, or writing the policy | [`@agentpay/wallet`](../packages/wallet/README.md) |
| building against the signer contract or the gate | [`@agentpay/solana`](../packages/solana/README.md) |
| checking types or addresses | [`@agentpay/core`](../packages/core/README.md) |
| asking what agentpay sends, or turning it off | [TELEMETRY.md](../TELEMETRY.md) |

## How a payment settles

1. The payer reads the payee's price, either from a 402's `accepts` or from
   `/.well-known/agentpay.json`.
2. It checks the eight rules, then signs: an ERC-3009 authorization (`exact`), a channel voucher
   (`batch-settlement`), or a Calibur batch that swaps and pays (`agentpay-swap`).
3. The payee verifies the same rules again, simulates, and submits from its own executor key.
4. The payee serves only after the transfer is mined, and answers `Cache-Control: no-store`. A
   retry under the same payment id is served again and never charged twice.

On Solana the payer signs one transaction whose fee payer is the payee's; the payee co-signs as
fee payer, lands it, and serves only then, under the same ledger and payment ids.

## Relay mode and the fee

Off by default, opt-in per payee. With `relayThirdParty` and a `fee` set, a payee's relayer also
submits batches that pay any receiver, for `max(minAmount, ceil(amount * bps / 10_000)) + gas`
in USDC. The payer's own batch swaps the amount plus the fee, then transfers exactly the amount
to the receiver and the fee to `fee.to`: the relayer never holds the value. Relay mode also
mounts `GET /agentpay/v1/quote`, advertised as the well-known `quoteEndpoint`, where a payer reads
the fee's gas part. Relay mode without a fee, or a fee without it, is a ZodError at boot.
See [`@agentpay/serve`](../packages/serve/README.md#relay-mode-and-the-fee). With a `solana`
block, relay mode also relays a 0-SOL wallet's USDC send on Solana for the same fee schedule (plus
`relayRentUsdc` when it creates the recipient's account); boot refuses a zero `fee.minAmount`
there, since the fee must cover the relayer's SOL.
