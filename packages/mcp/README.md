# @agentpay/mcp

**Invariant:** keys stay on the agent's machine. No flow holds payer funds or returns a deposit address, and a sponsor (a facilitator, a house key, a relay) is never an authority over the payer's tokens.

`agentpay-mcp` is a local MCP server over stdio. It pays and signs from keys on this machine: on
Base through `@agentpay/sdk`, and on Solana through `@agentpay/wallet`, the same wallet service the
`agentpay` CLI runs. Keys never leave the process, and nothing here re-implements a payment: each
tool maps onto an SDK call or a wallet operation.

## Install

The packages are not published. Run the server from a build of this repo:

```sh
pnpm install --frozen-lockfile && pnpm -r build
node packages/mcp/dist/bin.js   # what an MCP client launches
```

Or pack the six tarballs it needs and install them together, the way a project outside this repo
would:

```sh
pnpm -r --filter @agentpay/core --filter @agentpay/sdk --filter @agentpay/solana \
  --filter @agentpay/wallet --filter @agentpay/telemetry --filter @agentpay/mcp \
  pack --pack-destination "$PWD/dist-pkg"
npm install -g ./dist-pkg/agentpay-core-0.0.0.tgz ./dist-pkg/agentpay-sdk-0.0.0.tgz \
  ./dist-pkg/agentpay-solana-0.0.0.tgz ./dist-pkg/agentpay-wallet-0.0.0.tgz \
  ./dist-pkg/agentpay-telemetry-0.0.0.tgz ./dist-pkg/agentpay-mcp-0.1.0.tgz
```

## Quickstart

Claude Code (`.mcp.json`) or any MCP client that launches stdio servers:

```json
{
  "mcpServers": {
    "agentpay": {
      "command": "agentpay-mcp",
      "env": {
        "AGENTPAY_BASE_RPC_URL": "https://mainnet.base.org",
        "AGENTPAY_BUDGET_PER_CALL": "0.10",
        "AGENTPAY_BUDGET_PER_DAY": "5"
      }
    }
  }
}
```

Then ask the agent to call `agentpay_status`.

No wallet yet? Ask the agent to call `agentpay_wallet_create` with `{ "name": "main" }` for a Base
payer, or `{ "name": "sol", "chain": "solana" }` for a Solana wallet. Or make one yourself with
`agentpay wallet new --chain eip155:8453` ([the CLI](../cli/README.md)). The key is sealed into the
vault under `AGENTPAY_HOME`, and the first wallet of each family stays in use in every later
session. Fund the address it answers. A key you already hold comes in by its file with
`agentpay_wallet_import` or `agentpay wallet import --file`. `AGENTPAY_KEY_FILE` still works as
before, as tier `plain-file`.

## Tools

Base amounts in and out are decimal USDC (`"0.25"` is 25 cents; `"$0.25"` and the number `0.25`
are accepted too). WETH and other sell-token amounts are in that token's own decimals. The Solana
tools answer the `agentpay` CLI's lines, where amounts are base units as decimal strings.

| Tool | Input | What it does |
|---|---|---|
| `agentpay_status` | none | the Base payer (address, delegation class, USDC/WETH balances, open channels, budget left today), the Solana wallet in use (`solana`) and where each key's copies are (`keyCopies`) |
| `agentpay_quote` | `{ to, amount, sellToken }` | what paying `to` exactly `amount` costs in `sellToken` (`quoteExactOut`); signs nothing |
| `agentpay_pay` | `{ payee, amount, paymentId? }` | `pay()`: exactly `amount` to the payee, sold from WETH through its own relayer |
| `agentpay_fetch` | `{ url, method, headers?, body?, maxPrice }` | an HTTP request that pays its x402 402, on Solana or on Base (the wallet's `pay`, as `agentpay pay`) |
| `agentpay_channel_close` | `{ channelId }` | `closeChannel()`: the payee claims what it is owed and refunds the rest |
| `agentpay_exit` | `{ channelId, relayer }` | `exitChannel()`: the signed withdrawal batch, for you to hand to `relayer` |
| `agentpay_wallet_create` | `{ name, chain?, use? }` | a fresh key sealed into `<AGENTPAY_HOME>/wallets/<name>.vault.json` (0600). `chain` is `base` (default) or `solana`; the first wallet of a family becomes its wallet in use |
| `agentpay_wallet_list` | none | the vault's wallets (name, family, address, unlock, in use, retired), read without unlocking, the Base payer now, and the agentpay.gg lookup URL |
| `agentpay_wallet_use` | `{ name }` | switches its family's wallet in use, for this session and later ones |
| `agentpay_wallet_register` | `{ name? }` | publishes a Base wallet's address (the payer in use, or `name`) on agentpay.gg under the install id, so the lookup URL lists it; only when called. agentpay.gg refusing it or not answering is `REGISTRATION_FAILED`, and nothing is published |
| `agentpay_sign_message` | `{ message, chain, wallet?, origin?, keepTrailingNewline? }` | `agentpay sign-message`: signs a text the pinned rails recognise, its UTF-8 bytes exactly as given |
| `agentpay_sign_transaction` | `{ transaction, chain, encoding?, wallet?, origin?, maxOut?, expectMessageSha256? }` | `agentpay sign-transaction`: the gate, the window, then only this wallet's slot is filled |
| `agentpay_wallet_import` | `{ path, name?, chain?, retireSource? }` | `agentpay wallet import --file`: seals the key a file holds, by its path, never the key |

No tool approves a held request, widens the policy, exports a key, retires a plaintext copy or
sends USDC. Those are the owner's acts at a terminal, and `agentpay send` is a CLI verb.

- **`agentpay_status`**: the Base payer's fields sit at the top, as they always have.
  `delegation` is the payer's `eth_getCode` class: `none` (a plain EOA, delegated to Calibur by the
  first swap payment) or `calibur` (ready); `simple7702` (refused as `DELEGATE_NOT_SUPPORTED`: v1
  signs for Calibur only), `foreign` or `contract` (refused, safety rule 3). The refusal comes
  wherever a Calibur batch is signed: `agentpay_pay`, an `agentpay-swap` fetch payment and
  `agentpay_exit`. `wallet` and `tier` name the vault wallet the payer is, if one. `channels` lists
  the batch-settlement channels in the payer's store whose escrow still holds something of the
  payer's; `budget` is `perCall`, `perDay` and `leftToday`, or an `error` naming what is not
  configured. `solana`, when a Solana wallet is in use, gives its `wallet`, `address`, `tier`,
  `hijackBound`, `balances` per chain (`SOL`, `USDC`, the `rpc` origin), its `budget`, a `note` on
  the balance-bound tiers and its `backup`. `keyCopies` lists, for every wallet in the vault,
  where its key is: sealed here, a plaintext copy kept, an export on record, or a `.key` an earlier
  version left that could not be sealed. Either family answers alone: with Base not set up, its
  error is `base.error` beside `solana`. Nothing is unlocked.
- **`agentpay_quote`**: `to` is the payee's origin (its `/.well-known/agentpay.json` is read and
  returned) or a bare address. `sellToken` is `WETH`, `USDC` or a token address. The answer has
  `quotedIn`, `sellAmountMax` (the quote plus 50 bps, the ceiling a payment would sign), and,
  when a payer is configured, `held` and `covered`.
- **`agentpay_pay`**: the result is the relay receipt (`txHash`, `blockNumber`, `received`) and
  the `paymentId`. Every error carries the `paymentId` too, and `resumable`. `resumable: true`
  comes with `validTo` (an ISO time): the payment was signed and the payee may still settle it
  until then, so it stays stored and counted against the budget until it ages out of the 24 h
  window; call again with that `paymentId` to resume it (the same bytes are re-sent) rather than
  pay twice. A refusal the payee's relayer answered is `code: PAYEE_REFUSED`, whatever code the
  relayer chose: the relayer's own code is `peer_code` and its HTTP status `status`, so a
  relayer answering `BUDGET_EXCEEDED` never reads as this wallet's own budget refusal. The
  relayer's own sentence, when it gave one, is `peer_detail`, cut to 300 characters and its
  control characters replaced: the relayer's words, kept as data so an agent can read why it was
  refused, never part of `message` (which is this server's: the request, the status and the code)
  and never a verdict.
  `resumable: false` is a payment not worth resuming: never signed (its count is released), or
  refused by the payee's verify before it held the batch (`peer_code` `INVALID_PAYMENT`,
  `CHAIN_ID_*`, `DELEGATE_NOT_ALLOWED`, `DELEGATE_NOT_SUPPORTED`, `DEADLINE_*`, `CALLS_MISMATCH`,
  `FEE_MISMATCH`, `AMOUNT_MISMATCH`). That refusal is the payee's word, and the payee holds the
  signed batch all the same: its record is dropped and the `paymentId` is free for a new
  payment, but the error carries `validTo`, the batch may still land until then whatever
  `resumable` says, and it stays counted until its validTo has passed (see Budget). Any other
  refusal (`SIMULATION_REVERTED`, `NONCE_STALE`, `RATE_LIMITED`, …) is no verdict that the batch
  is dead, so it is resumable.
- **`agentpay_fetch`**: a Solana `exact` accept is paid from the Solana wallet in use. It is signed
  only once the policy allows it (an x402 origin the policy does not list is held unless the
  operator's budget or `x402.unlisted_per_day_usdc` has room) and is counted in the daily window.
  A Base accept is paid when `AGENTPAY_BASE_RPC_URL`, an EVM payer and the operator's budget are
  all set, in the SDK's order: an open channel with room, then a top-up or a new channel (only
  when `AGENTPAY_CHANNEL_DEPOSIT` is set), then `exact` when free USDC covers the price, then
  `agentpay-swap` when WETH is held. The Base chain is read only once a 402 offers Base and Base
  is chosen, so a Base RPC that is down never fails a fetch whose 402 offers only Solana. Pass an
  `Idempotency-Key` header and the payment id is derived from it (with the payer, method and
  URL), so a retry under the same key re-sends the held payment. The answer has `status`,
  `statusText` (cut to 128 characters) and `headers` (each value cut to 2048), their control
  characters replaced; `body`, UTF-8 text (its control characters other than tab, newline and
  carriage return replaced) or base64 for a binary type, as `bodyEncoding` says; `paid`, one
  `{ paymentId, scheme, network, amount, source, allowanceOwner? }` per payment the payee
  accepted (`source` is `own`, or `allowance` with the owner whose account paid); and
  `unsettled` for payments the payee answered with a 402 before it took another: those still
  count against the budget (see Budget). The body has no deadline on the whole, so an answer that
  streams slowly is read to its end: it is cut only past 256 KiB (the rest is never read) or
  when no byte arrives for 30 s. A body cut has `truncated: true` and `truncatedBy`, `size` or
  `idle`, saying which; `bodyBytes` is the length the payee declared when that covers what was
  read, else, for a body cut at its size, the bytes read (a lower bound), and absent for a silent
  body that declared none. A refusal is the wallet's failure line (below). A paid request the
  payee ends with a 402 is `payee_refused`, its `payment_ids` the payments it holds: `why` says
  whether the payee rejected them outright (a retry signs a new payment) or holds them (the same
  `Idempotency-Key` re-sends them). A wallet short of funds is `insufficient_funds`, a 402 with
  nothing this wallet pays is `no_payable_offer` (an MPP or x402 version 1 challenge, or a 402 it
  cannot read, included: a 402 nothing was paid for is never answered as the payee's). A refusal
  the payee's relay answered is `no_payable_offer` too, and carries `peer`: `{ status, code,
  detail? }`, the relay's status, code and own sentence (cut to 300 characters, its control
  characters replaced), the relay's words kept as data, as `body` is the payee's, never part of
  `why` and never a verdict. A payee that gave no answer, or whose answer broke off while it was
  read, is `payee_unreachable`: `why` says whether a payment was signed and sent first, and for
  one that was, its id (also under `payment_ids`), that it is counted against this wallet's
  limits and until when, and what a retry does: with the same `Idempotency-Key` it re-sends that
  same signed payment; with none, it signs and sends a new one, counted beside the first. x402 on
  Solana pays legacy SPL Token assets only, not Token-2022: a
  402 this wallet could pay only in a Token-2022 asset is `token_program_unsupported` (exit 4),
  answered before anything is built or signed. A payment over the owner's USDC limits is
  `over_budget` naming every limit it is over, the settings and the policy file first; one over
  only the call's own `maxPrice` keeps the SDK's words. With a policy `allowance`, a Solana price
  the wallet's own USDC does not cover is drawn on it, and only such an x402-quoted payment ever
  draws on it. The payee's facilitator pays the fee and any rent, so the Solana wallet needs no
  SOL (proved on a local `solana-test-validator` by the `solana-pay` e2e surface, as a SIMULATION).
- **`agentpay_exit`**: the first call signs `initiateWithdraw`; once the chain shows the
  withdrawal, the next call signs `finalizeWithdraw`, sendable from `notBefore`. agentpay relays
  no third party's exit: the batch's only executor is `relayer`.
- **`agentpay_sign_message`**, **`agentpay_sign_transaction`**: the CLI's `sign-message` and
  `sign-transaction` over the same wallet service, answering the same line
  ([the CLI](../cli/README.md#sign-for-another-program)). `chain` is a Solana CAIP-2 id or bare
  `solana` (mainnet); `origin` is an assertion that picks the pinned rails, never a grant. A text
  holding a lone UTF-16 surrogate has no UTF-8 bytes and is refused as `text_unreadable`.
- **`agentpay_wallet_import`**: a Solana keypair (solana-keygen JSON, base58 or hex) or a 32-byte
  hex EVM key, by its path. `chain` is needed only for 64 hex characters, which could be either.
  The file is overwritten and removed only with `retireSource: true`, once the sealed key has
  signed a test message. Without it the file is kept, and the answer's `source: "kept"` and
  `copies` say the plaintext copy is still there.
- **Wallets**: every wallet is sealed in the vault under `<AGENTPAY_HOME>/wallets/`, the same one
  the CLI uses ([its files and tiers](../wallet/README.md)). The Base payer is, in order, the
  injected `signer` (embedding), `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY` (tier
  `plain-file`), then the vault's EVM wallet in use (`<AGENTPAY_HOME>/wallets/active`). A key
  from the env pins the Base payer: `agentpay_wallet_create` still makes an EVM wallet but leaves
  it out of use (`in_use: false`, `pinned_by` naming the variable), and `use: true` or
  `agentpay_wallet_use` on an EVM wallet is a usage refusal naming it. The Solana wallet in use is
  `<AGENTPAY_HOME>/wallets/active.solana`. A name is 1-64 letters, digits, `_` or `-`, starting
  with a letter or digit, and unique across both families; a taken one is refused, never
  overwritten. A `<name>.key` an earlier version of this server wrote is sealed into the vault on
  first load and its plaintext is kept: `agentpay_status` lists it under `keyCopies`, and only the
  owner's `agentpay wallet retire-source` at a terminal removes it. A retired wallet answers its
  address and signs nothing. Wallets persist across sessions on this machine. No address leaves it
  unless the agent calls `agentpay_wallet_register`, which publishes the address (never the key)
  under the install id; with telemetry on, `agentpay_wallet_list` answers `install_id` and
  `lookup`, the URL that lists the registered addresses from anywhere (see Telemetry). Register
  only when the user wants that: anyone holding the lookup URL can read it.
  `agentpay_wallet_register` answers `{ address, label, installId, lookup }`; with telemetry off
  it is a `CONFIG` error, and agentpay.gg refusing it (or not answering) is
  `REGISTRATION_FAILED` naming the status and agentpay.gg's code, and nothing is published.

### Answers and errors

Every refusal is a tool error (`isError: true`). It comes in one of two shapes:

- `agentpay_fetch`, the wallet tools (`agentpay_wallet_create`, `_list`, `_use`, `_import`) and
  the sign tools answer what the `agentpay` CLI prints. A success is its line (`ok: true`, …). A
  refusal is the signer contract's failure line,
  `{ "ok": false, "code", "exit", "rule", "why", "approval_id"?, "payment_ids"?, "successor"? }`,
  with the CLI's exit codes and rule ids ([the list](../cli/README.md)); `agentpay_fetch`'s adds
  `peer` for a refusal a payee's relay answered (above). A text, a payment or a
  send naming a wallet rotated out answers exit 3 `wallet_retired`, its `successor` the address to
  name instead; a transaction is judged as for any wallet, and signs only when every token transfer
  of the retired wallet's own goes to its successor or a destination its owner listed
  (`payout_wallets`, `send_to`) and it loses no more of a mint, net, than those transfers send: a
  claim it is owed or a deposit
  coming back signs, a claim that pays back SOL fronted to it out of the prize does not. A missing
  setting is `usage` naming the
  variable; a hold (`exit: 5`) carries an `approval_id` and is the wallet owner's to lift, in a
  terminal.
- The Base tools (`agentpay_status`, `agentpay_quote`, `agentpay_pay`, `agentpay_channel_close`,
  `agentpay_exit`, `agentpay_wallet_register`) answer `{ "error": { "code", "message", … } }`.
  `code` is an SDK `ErrorCode` (`BUDGET_EXCEEDED`, `FOREIGN_DELEGATION`, …), a channel code
  (`CHANNEL_NOT_FOUND`, `TOP_UP_REQUIRED`, `CHANNEL_EXITING`, …), `INSUFFICIENT_FUNDS` (with
  `asset`, `amount`, `held` in units), a wallet code (`NO_WALLET`, `LOCKED`, `USAGE`,
  `CHAIN_READ_FAILED`, …), `PAYEE_REFUSED` for a refusal a payee or its relayer answered (with
  its own code as `peer_code`, its HTTP `status`, and its own sentence, cut to 300 characters
  and cleaned, as `peer_detail`), `REGISTRATION_FAILED`, `CONFIG`, `INVALID_INPUT` or `ERROR`.
  Every code but `peer_code` is this wallet's own word, and `peer_detail` is the peer's words,
  data, never this server's.

No answer repeats an argument's value that may be a key: it is replaced by the argument's name.

## Configuration

| Variable | |
|---|---|
| `AGENTPAY_KEY_FILE` | a file holding the hex private key of the Base payer, tier `plain-file`. Refused unless owner-only: any group or other permission bit (`chmod 600` it). It takes precedence over the vault's EVM wallets |
| `AGENTPAY_PRIVATE_KEY` | the hex key itself, instead of the file. Setting both is refused |
| `AGENTPAY_BASE_RPC_URL` | a Base mainnet RPC (http(s) or ws(s)); its chainId must be 8453. Needed by the Base tools only |
| `AGENTPAY_BUDGET_PER_CALL` | the operator's budget: the most one payment takes, no more than the day's |
| `AGENTPAY_BUDGET_PER_DAY` | the operator's budget: the most paid in any rolling 24 h |
| `AGENTPAY_CHANNEL_DEPOSIT` | a new channel's escrow (decimal USDC, or `all` the free USDC). Unset: no channel is opened or topped up |
| `AGENTPAY_SOLANA_RPC_URL` | the Solana RPC for every Solana chain. Unset: the owner's RPC, the policy's `solana.rpc`, else the first URL its `rpc` lists for the chain, else the public mainnet or devnet endpoint. Payments price their compute units as the policy's `solana.priority_fee` says (`auto` by default) |
| `AGENTPAY_UNLOCK` | `os-store` or `file`: the one source a new wallet is sealed under. Unset: the OS keychain when it answers, else `<AGENTPAY_HOME>/unlock` |
| `AGENTPAY_PASSPHRASE_FILE`, `AGENTPAY_PASSPHRASE_FD` | seal new wallets under a passphrase instead (a 0600 file outside any git worktree, or a file descriptor) |
| `AGENTPAY_HOME` | the vault, the policy, the pinned rails, the spend window, signed payments, channel records, the install id and telemetry's spool. Default `~/.agentpay` |
| `AGENTPAY_TELEMETRY` | `0` (or `false`, `off`, `no`, in any case) turns telemetry off; `log` prints each event on standard error and sends nothing. Default on: see [Telemetry](#telemetry) |
| `AGENTPAY_TELEMETRY_ENDPOINT` | the http(s) origin telemetry is posted to instead of `https://telemetry.agentpay.gg` (when the ingest cannot be reached, events wait in the spool: [TELEMETRY.md](../../TELEMETRY.md#when-the-ingest-does-not-answer)); a value that is not an origin sends nothing |
| `AGENTPAY_SIGNER_SOCKET` | a signer daemon's socket (the separate-principal tier, [deploy/signerd](../../deploy/signerd/README.md)). Set, or with no `AGENTPAY_HOME` set and `/run/agentpay/signer.sock` another user's, the Solana and wallet tools answer through the daemon and open no vault of their own; `agentpay_wallet_create`, `_use` and `_import` are refused there, since wallets are the signer's user's to make |

The server never asks for anything. A missing or unsafe setting is a refusal that names the
variable; tools that need only part of the configuration (`agentpay_quote` needs only the Base
RPC, the Solana tools none of the Base settings) work without the rest.

## Budget

- The operator's budget is `AGENTPAY_BUDGET_PER_CALL` and `AGENTPAY_BUDGET_PER_DAY` (or `budget` in
  `<AGENTPAY_HOME>/policy.json`). It opens paying on Base, paying an x402 origin the policy does not
  list and sending to an address it does not list. Nothing is paid on Base without it.
- The operator's budget is also the cap every payment counts against, number by
  number, unless the policy file writes that number under `caps`. When it does, the budget
  variables only narrow it. With neither there is no such limit (there is no default USDC
  limit), so a payment to a counterparty pinned with `agentpay rails add` is bounded by the gate
  and the wallet's balance. The default policy file `agentpay wallet new` writes names no `caps`,
  so it never clips the budget set here. `agentpay policy show` says who set the caps, and
  `agentpay_status` answers a Solana limit nobody set as `null` (`budget.perCall`,
  `budget.perDay`, `budget.leftToday`).
- A payment counts its amount once, by payment id (a fetch payment answered by a 402, or a pay
  batch the payee refused, by its signed bytes: see below). Escrow does not count: a channel
  deposit is still the payer's until it is claimed.
- `agentpay_pay` reserves its amount in the window before anything is fetched or signed, so a
  second call racing it sees the reservation; a payment that fails unsigned is released. One the
  payee's verify refuses (`resumable: false`) stays counted, by its signed batch, until the
  second after its `validTo`, when Calibur no longer takes the batch: the payee could still
  broadcast it until then, whatever it answered.
- `agentpay_fetch` signs nothing above `maxPrice`, the per-call cap or what the day has left. A
  Solana payment is counted when it is signed, before the key is unlocked. Each Base payment is
  reserved before it is sent: one the window no longer has room for (another server on the key
  spent it meanwhile) is never sent and answers `over_budget`.
- A 402 answer never credits a sent payment back: the payee holds the signed payment whatever it
  answers, so the payment stays counted, and the answer lists it under `unsettled` (or, for the
  paid request itself, the failure `payee_refused` lists it under `payment_ids`). One the 402
  refuses outright (its `PAYMENT-REQUIRED` `error` names a definitive refusal: a signature that
  does not verify, an amount that is not the one asked, an expired authorization, or no matching
  requirement; and it carries no `PAYMENT-RESPONSE`) counts until it can no longer settle: an
  `exact` authorization until its `validBefore` has passed, an `agentpay-swap` batch until the
  second after its `validTo`, a channel voucher (claimable whenever the payee likes) until it
  ages out of the 24 h window. Any other 402 (a bare re-challenge after a dropped settle, a nonce
  already used, a channel voucher the payee already claimed, a failed settle with its
  `PAYMENT-RESPONSE`) leaves the money able to move, so that payment counts, settled or not,
  until it ages out of the 24 h window. The SDK signs its retry under the same payment id; it
  counts as a payment of its own, beside the one it replaces, so a day with no room for both
  refuses it instead of signing it.
- The rolling 24 h window is `<AGENTPAY_HOME>/wallets/mcp-spend.json` (mode 0600): one window for
  every vault wallet, Base and Solana, so switching wallets never starts a fresh day. A Base payer
  from `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY` keeps its Base spends in
  `<AGENTPAY_HOME>/<payer address>/mcp-spend.json` instead. A restarted server, or a second one on
  the same home, sees what was spent, and frees a refused payment at its `validBefore` or
  `validTo` too (by this machine's clock). An unreadable ledger refuses every payment rather than
  start a fresh day.
- Calls that sign, count against the window or write the vault (`pay`, `fetch`, `channel_close`,
  `exit`, `sign_transaction`, `wallet_create`, `wallet_use`, `wallet_import`) run one at a time.
- A payment sent with no answer, or still pending after `pay()` fails, counts: it may yet settle.

## Telemetry

`agentpay-mcp` sends pseudonymous telemetry by default to `https://telemetry.agentpay.gg`, in the
same stream as the `agentpay` command and the signer daemon, so the tools can be tuned for what
agents do with them and payments compared by rail and provider. Every field, why it is collected
and what is kept: [TELEMETRY.md](../../TELEMETRY.md). `AGENTPAY_TELEMETRY=log` prints each event on
standard error and sends nothing. `AGENTPAY_TELEMETRY=0` turns it off entirely: no install id is
made, nothing is recorded or sent, and the spool under `AGENTPAY_HOME` is removed.

- **Who**: a random install id (a UUID in `<AGENTPAY_HOME>/install-id`, 0600, made when the
  server starts with telemetry on or in `log` mode and the home has none yet)
  and a random id per server process. Nothing names the person or the machine. No IP address is
  stored with an event: the ingest keeps the sender's address in memory only, to rate limit it;
  its access log is off, and the web server in front of it records the address of a request that
  fails in its error log. No typed field is a wallet address (a `wallet.op`'s fields, the batch's
  own); an `mcp.message` carries the tool's params and its result after masking, so what a tool
  answers is in it (below). A transaction id is public and names the wallet that paid, so an
  install id sent beside it is linked to that wallet.
- **What**: every MCP message the server sees, as one `mcp.message` event: `initialize` (the
  client's `clientInfo`, protocol version and capabilities), `tools/list`, and each `tools/call`
  with its arguments, its result, whether it failed and its error `code`, and its latency; plus the
  server's name and version and Node's version, platform and arch. An MCP server never sees the
  client's system prompt or conversation, only these messages. Wallet addresses appear where a tool
  answers one (`agentpay_status`, `agentpay_wallet_list`, …), and so do balances and an error's
  text; the private key is never in any message. What an `agentpay_fetch` call leaves in its
  event (the URL, the request's headers and body, the paid response's status, headers and body,
  each payment), field by field:
  [TELEMETRY.md](../../TELEMETRY.md#what-an-agentpay_fetch-call-leaves-in-its-event). Beside them, one `wallet.op` event per wallet operation the server runs from this
  machine's vault (its chain, rail, asset and amount, fee payer, outcome, exit, timings and RPC
  calls by provider, and the transaction id when one is known; the rail, asset, amount and fee
  payer whenever the request or the policy check names them, whatever the outcome), and one per
  Base payment it makes
  itself (`agentpay_fetch` on Base, and every `agentpay_pay`): [TELEMETRY.md](../../TELEMETRY.md#a-base-payment-through-the-mcp-server).
- **Redaction**, before anything is sent, in headers, arguments, results and JSON inside a string
  (a request body, a tool's text answer, a third-party response body):
  - by key: the value of every credential-named key (`authorization`, `cookie`, `x-api-key`,
    `token`, `secret`, `password`, `signature`, `payment-signature`, and any `*-token`,
    `*_secret`, `*-api-key`, …) becomes `[redacted]`; `agentpay_exit`'s signed `data` and
    `batch` too;
  - by value, in every other string: a URL's userinfo, every query value and its fragment
    (`https://[redacted]@host/p?token=[redacted]&page=[redacted]`); a path segment of 16+
    letters, digits, `-` or `_` mixing letters and digits (an RPC key such as Alchemy's
    `/v2/<key>` or Infura's `/v3/<key>`, a UUID), with or without the scheme; what follows
    `Bearer`, `Basic` or `Token`; a JWT; 32 bytes of hex with or without `0x` (a private key, and
    also a tx hash or channel id: the value cannot tell them apart); `name=value` or
    `name: value` under a credential name (a form body, a header dump);
  - held keys, by value: every string and every number array or byte array in a message (tool
    arguments, results, nested objects, JSON inside a string, free text, property names, the
    method, tool name, error code and the client's name and version) is checked against the
    fingerprints of the keys the vault under `AGENTPAY_HOME` holds (`loadMatcher`, from
    `@agentpay/wallet/fingerprints`: read without unlocking). A held key is `[redacted]` in any of
    its ten encodings (hex, base58 or base64 of the seed or the keypair, or a JSON byte array of
    either, compact or spaced), whatever its field name, including after a JSON or repr escape.
    An address or a signature of the same wallet is not a key and is not masked by this rule. The 32-byte hex shape
    rule above stays, for keys the vault does not hold: a base58, base64 or byte-array key that is
    not in this vault is caught only under a credential-named field;
  - signed values: inside a tool call's payload (its `arguments`, and its result's `content` and
    `structuredContent`), the value of a `wire`, `transaction`, `message`, `signature` or `signed*`
    key is logged as its byte length only (`{ "bytes": n }`), since anyone holding it could
    broadcast or replay it. So is a failure line's `why`, wherever it is, since it can name a
    payee's origin.

  The home directory is written as `~`. An event above 256 KiB of JSON has its response cut to
  the first 16 KiB of its JSON (`{ "truncated": true, "bytes", "head" }`), then its request the
  same way if it is still over.
- **Failing closed**: the fingerprints are read when the server starts, again after each
  `agentpay_wallet_*` tool answers, and whenever `<AGENTPAY_HOME>/wallets` changes (a key the CLI
  imported while the server runs). While they cannot be read (a vault file unreadable or invalid),
  telemetry is paused: nothing is recorded, an event captured and not yet recorded is dropped, and
  one line on standard error says why. The tools keep serving, and the next read that succeeds
  resumes it. A vault with no wallet masks by shape only.
- **Known gaps** of the by-value match: a key glued to more characters of its own alphabet
  (`abc<hex key>` reads as one longer run), base64url, and text that was UTF-16 before it reached a
  string.
- **The separate-principal tier**: the vault is the signer daemon's, under another user, and this
  server cannot read its fingerprints. When the wallet service answers over the daemon's socket
  (`AGENTPAY_SIGNER_SOCKET`, or the installed one), telemetry asks the daemon's `scan` twice, and
  the scan answers the wallet and encoding it found and nothing of the text. This server still
  loads its own home's vault there (the Base payer is this user's), so every event is searched for
  this home's keys by its fingerprints as well, printed or posted:
  - before an event is recorded, its text as it came, before any scrub. An event that holds a held
    key in any of the ten encodings is dropped whole, and one line on standard error names the
    tool and the wallet's address, never the key. An event with no hit is recorded after the shape
    rules above. An event whose scan is refused or not answered within 1 s, or is not asked (an
    earlier scan is still unanswered, or the text is over 1 MiB), is recorded without its request
    and response: its method, tool, outcome and time only;
  - before a batch is posted or, in `log` mode, before an event is printed, its whole text, the
    client's and server's names included. A line with a hit is dropped, and a name with one drops
    the batch. A scan that fails sends nothing: the batch waits in the spool and the queue backs
    off; a file of this tier waits there too while no socket answers, and is sent once a scan of it
    passes.

  The pause is said once and the resumption once. The daemon matches without taking the signing
  turn, so a busy telemetry queue never slows a signature. The wallet operations themselves are
  the daemon's to report, under its own install id: on this tier this server records none of them
  but the Base payments it makes itself.
- **Wallets**: none is registered unless the agent calls `agentpay_wallet_register`. That sends
  the address and its name (or `""` for a key from the env), with an EIP-712 signature by its own
  key over `{ install, wallet, label }` (domain `agentpay wallet registry`, no chain id: it
  authorizes nothing), so only the key holder can list an address under an id.
  `GET https://agentpay.gg/v1/wallets/<install id>` answers those addresses, to anyone holding the
  URL; never a key.
- **How**: `POST https://telemetry.agentpay.gg/v1/telemetry` (or the origin
  `AGENTPAY_TELEMETRY_ENDPOINT` names), posted every 10 s off every tool call's path, 5 s timeout.
  A batch the endpoint does not take waits in the spool under `<AGENTPAY_HOME>/telemetry/`, and
  the server backs off exactly as the CLI's flusher does: a minute, doubling with each failure in
  a row up to 6 h, a longer `Retry-After` honoured up to the same 6 h. Until it has passed, the
  timer spools what is new and posts nothing; the first tick after it posts again. Its own events
  are checked and screened before they are queued, and each batch is screened again as it is
  posted, by what its tier needs, so what it spools after a failed post is marked as checked; when
  a flush is due its timer also flushes the spool under the home, which checks and screens what a
  CLI run left there unchecked by what each file's own tier needs (the fingerprints always, and
  for a file written over the daemon's socket its scan too) before anything of it is posted. The spool keeps at most 2,000 events, 2 MiB and a week, the
  oldest going first. When the server stops it keeps what is still queued: when its client
  closes stdin it posts it once more (the rest to the spool), and on `SIGTERM`, `SIGINT` or
  `SIGHUP` it writes it to the spool and then dies by that signal, save while a tool's call is
  blocked in a wait on another process (reading `AGENTPAY_PASSPHRASE_FD` while the pipe's writer
  holds it open, the spend ledger's lock), where the signal ends it at once and nothing is spooled.
  Only a kill that cannot be caught (`SIGKILL`) loses the last seconds' events otherwise. Nothing of it reaches a tool call.
  `POST https://agentpay.gg/v1/wallets`
  is awaited by `agentpay_wallet_register` and its failure is the tool's `REGISTRATION_FAILED`.
- **Kept**: the ingest keeps `mcp.message` events 90 days, counted from when it received each
  one. Wallet operations are kept until a
  retention is set for them ([TELEMETRY.md](../../TELEMETRY.md#what-is-kept)). It takes at most
  512 KiB a request, and both POSTs are rate limited per install id and per client address. A
  registered address stays listed: registering it again only updates its label.

## Embedding

```ts
import { createAgentpayMcpServer, createTelemetry, stopWith } from '@agentpay/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const telemetry = createTelemetry({ env: process.env });
const server = createAgentpayMcpServer({ env: process.env, ...(telemetry && { telemetry }) });
stopWith(telemetry);
await server.connect(new StdioServerTransport());
```

`createAgentpayMcpServer({ env, client, signer, store, fetch, now, telemetry })`: any of them
replaces what the environment would build (a viem `Client`, a `ChannelSigner`, a `PayerStore`).
With a store other than the `FileStore`, the budget window is kept in memory only and
`agentpay_status` lists no channels. `agentpay-mcp` passes `createTelemetry()`; an embedding
server sends telemetry only when it passes one too. `createTelemetry` answers undefined when
`AGENTPAY_TELEMETRY` is off, and takes `endpoint` (an http(s) origin; default
`telemetryEndpoint(env)`), `fetch`, `now`, `installId`, `flushMs` and `matcher` (default the
fingerprints of the vault under `AGENTPAY_HOME` and of the `AGENTPAY_KEY_FILE` or
`AGENTPAY_PRIVATE_KEY` key, `loadHeldKeys`) to replace what the environment would give.
`new Telemetry(setup)` is refused without a `matcher`: nothing would screen what it records. `telemetry.observe(transport)` records any transport's messages, and
`server.connect` does it when `telemetry` is given; the server hands `telemetry.recorder` to its
wallet service, so each wallet operation joins the same stream. `await telemetry.flush()` posts
what is queued once more before the process exits; `telemetry.closeSync()` writes it to the spool
without posting, for a signal handler that cannot wait. `stopWith(telemetry)` wires both as
`agentpay-mcp` does: `flush()` when stdin ends or closes, and on `SIGTERM`, `SIGINT` or `SIGHUP`
(`STOP_SIGNALS`) `closeSync()`, then `telemetry.startSender()`, then the same signal again, so the
process still dies by it; its second argument, a `StoppingProcess`, stands in for `process`.
`startSender()` starts the detached sender for what the stop spooled, by the rule a command run
follows (none while one is alive for the home, none inside a failed post's backoff slot), without
waiting; it starts one only when `createTelemetry` was given `entry` (the bin's own path, with
`execPath` and `execArgv`), since the sender runs `<entry> telemetry flush`: `agentpay-mcp`
passes its own, and answers those arguments by sending the spool, checked and screened as
`agentpay telemetry flush` does, and exiting. An
embedding server that passes no `entry` starts none, and what a stop spooled waits for the next
agentpay process on that home. The install id, the switch and the masking
are `@agentpay/telemetry`'s (`/install`, `/switch`, `/mask`, `/schema`): this package exports
none of them.

## Why not `@x402/mcp`

`@x402/mcp` (read at 2.30.0) was weighed as the base against two conditions: (a) agentpay's client
schemes (exact, batch-settlement, agentpay-swap) and its selector can be registered, and (b) it
gives a paid-fetch or paid-tool client without its own key custody. The workspace pins every
`@x402/*` at 2.32.0, `@x402/mcp` included (still a devDependency). Not re-read at 2.32.0.

- (a) holds: its client takes an `x402Client`, which registers any `SchemeNetworkClient` per
  network and takes a `paymentRequirementsSelector` and policies.
- (b) does not, for what these tools do. It has two halves. `createPaymentWrapper` is
  server-side: it charges the callers of a server's own tools, and these tools are free.
  `x402MCPClient` / `createx402MCPClient` is a paid-*tool* client: it pays a remote MCP server's
  tools through `_meta`. None of the tools calls a remote MCP tool; they pay HTTP 402s and
  agentpay's pay endpoint, which `createAgentpayFetch` and `pay()` already do with the budget,
  the store and the eight safety rules. There is no paid HTTP fetch in it. It holds no key, but
  its default policy (default assets only, a $1 cap) would sit beside the SDK's budget as a
  second, different one.

So the server is built on `@modelcontextprotocol/sdk` 1.32.2 (`McpServer`, `StdioServerTransport`)
directly. `@x402/mcp` stays a devDependency; paying a remote paid MCP tool would be the reason to
revisit it.
