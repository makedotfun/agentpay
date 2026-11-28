# @agentpay/wallet

**Invariant:** keys stay on the agent's machine. No flow holds payer funds or returns a deposit address, and a sponsor (a facilitator, a house key, a relay) is never an authority over the payer's tokens.

The wallet the `agentpay` CLI and the MCP server share: the sealed vault, where its unlock secret
comes from, the owner's policy file, the pinned rails, the one spend window and every operation on
them. `openWalletService({ env })` (`@agentpay/wallet/service`) opens it over `AGENTPAY_HOME`
(default `~/.agentpay`). The CLI and the MCP server reach keys, policy and the window only through
it. No method throws: every failure is the signer contract's failure line
(`@agentpay/solana/contract`), and no answer or error holds a key byte.

Node 22 or later. Not published: build it in this repo (`pnpm -r build`) or pack it with the other
packages ([examples/README.md](../../examples/README.md)). `@napi-rs/keyring` 2.1.2 is an optional
dependency. Without it, the OS keychain does not answer and the vault seals with the file tier.

## Files under `AGENTPAY_HOME`

| Path | What it is |
|---|---|
| `wallets/<name>.vault.json` | One sealed key per wallet (file 0600, directory 0700). The name, family, address, unlock kind and the key's fingerprints are readable without unlocking. Only `ct` holds the key: AES-256-GCM under an scrypt-stretched secret. |
| `wallets/active`, `wallets/active.solana` | The EVM wallet in use and the Solana wallet in use. |
| `wallets/mcp-spend.json` | The one spend window, for Base and Solana and for every wallet in the vault (format v1). |
| `wallets/env-key.<id>.json` | The fingerprints of the operator's env key (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`, file 0600). An `agentpay` run on that key with telemetry on writes it (`keepEnvKeyFingerprints`, `@agentpay/wallet/service`), once per key and never over one that is there; with telemetry off or `log` none is made, and none is ever removed. It holds the variable's name, the key's address, a random `fingerprint_key` and the HMAC-SHA256s under it of the whole key's encodings, the one-way form a vault file keeps, never the key: telemetry's background sender, which is never given the key, searches its events for it by these before it posts, and `loadMatcher` and `scan` read them too. |
| `key-copies.json` | Where each wallet's other copies are: a plaintext `.key` kept, an import's source, an export. |
| `policy.json` | The owner's policy (below). `wallet new` writes the default when there is none. |
| `rails/<id>.<cluster>.json` | A pinned rails file, by publisher id and cluster. |
| `unlock`, `keychain-id` | The file tier's secret, and the id that names this home's OS keychain entry. |
| `approvals/` | What was held for the owner, one `<id>.json` per held intent, with the owner's approval or deny and one `<id>.<grant>.<n>.use` file per use spent (below). |

A home inside a git worktree is refused: no vault is ever sealed there.

## Where the unlock secret comes from

The first source that applies is used to seal a wallet, and nothing ever prompts, so `wallet new`
works with no terminal:

1. `AGENTPAY_PASSPHRASE_FD`: a file descriptor (3 or above) holding the passphrase;
2. `AGENTPAY_PASSPHRASE_FILE`: a 0600 file outside any git worktree;
3. the OS keychain (`@napi-rs/keyring`), when it answers within 2 s;
4. else `<AGENTPAY_HOME>/unlock`.

`AGENTPAY_UNLOCK=os-store` or `AGENTPAY_UNLOCK=file` forces one source. The vault file records the
source it was sealed with, and an open asks that source only. A missing secret is exit 3 `locked`,
naming the source; it never makes a new one. The keychain entry is named by the id in
`keychain-id`, not by the home's path, so a home moved or restored on the same machine still opens.

Every test and e2e surface that makes or opens a wallet sets `AGENTPAY_UNLOCK=file`, a temp
`AGENTPAY_HOME` and a temp `HOME`, so no test reaches the developer's keychain, `~/.makefun` or
`~/.config/solana`.

| Tier | `hijack_bound` | Comes from |
|---|---|---|
| `os-store` | `balance` | a vault sealed under the OS keychain |
| `encrypted-file` | `balance` | a vault sealed under `unlock` or a passphrase |
| `plain-file` | `balance` | `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`: the operator's own EVM key, read as before and never sealed |
| `separate-principal` | `policy` | `AGENTPAY_SIGNER_SOCKET` set, or no `AGENTPAY_HOME` set and `/run/agentpay/signer.sock` owned by another user: the service answers over that signer daemon's socket and opens no vault of its own (see The signer daemon) |

On the three same-user tiers the policy, the ledger and the unlock secret are all within the
agent's reach, so what bounds a hijacked agent is the balance. `status` says so in its `note`: keep
the wallet near empty and pin payouts to the owner.

## Keys in and out

- `walletNew({ chain, name? })`: a fresh key, sealed and read back from disk before it answers.
  The first wallet of a family is put in use. Until it is exported, `status` records that it has
  no other copy.
- `walletImport({ file, name?, chain?, retireSource? })`: seals the key a file holds, read by path,
  never taken as an argument. A Solana key can be solana-keygen JSON, a 32-integer seed, or base58
  or hex of the keypair or the seed; an EVM key is 32 bytes of hex. 64 hex characters could be
  either, so they need `chain`. The source is retired (overwritten, then unlinked, after the
  re-opened seal has signed a test) only with `retireSource: true`. Otherwise it is kept, and the
  answer says the plaintext copy is still at `source_path`. `copies` says where the key is now.
- `walletDiscover()`: the key files Make.fun and the Solana CLI leave
  (`~/.makefun/keypairs/*.json`, `$MAKEFUN_KEYPAIR`, `./makefun-keypair.json` and the one above it,
  `~/.config/solana/id.json`), by path and address only.
- `walletExport` and `walletRetireSource`: the owner's acts. Each needs an interactive terminal
  where the owner types the wallet's address back, and is never an MCP tool. Export writes a new
  file outside any git worktree. Retire-source overwrites and removes the plaintext copy on record.
- A `wallets/<name>.key` an earlier agentpay wrote is sealed in place on first load, and its
  plaintext is kept. `status` lists it under `key_copies` with the verb that
  retires it. A `.key` that cannot be read is reported for that wallet, and the rest of the vault
  loads.

## The policy file

`<AGENTPAY_HOME>/policy.json`, version 1. A file names only what it changes: every field has a
default, except the USDC limits and the self-fee allowance, which have none. Left
out, each is no limit; written, it limits exactly what it names. USDC amounts are decimal strings
(`"25"`), lamports are integers. `policy show` prints the policy in force.

| Field | Default | What it does |
|---|---|---|
| `caps.per_tx_usdc`, `caps.per_day_usdc` | absent: no limit | what every payment counts against, in the chain's USDC; each stands alone (below) |
| `budget` | absent | the operator's budget, the file's twin of `AGENTPAY_BUDGET_*` |
| `payout_wallets` | `[]` | the owner's Solana payout wallets: a control text or a leg toward one is allowed |
| `solana.self_fee_lamports_per_day` | absent: no limit | lamports a rolling 24 h the wallet may pay as its own network fee, when the owner writes it. What an allowance of 100 000 buys, measured 2026-11-24 through `sign-transaction` (`ops/self-fee-allowance.test.ts`): 20 wallet-paid transactions a day at the base fee alone (5 000 lamports), 19 with a priority fee at the floor or at `auto`'s cap over 20 000 units, 17 with a create (80 000 units). Absent, the wallet pays its own fees with no daily limit, and nothing bounds one transaction's fee but what the wallet holds (see below) |
| `solana.sol_cap_lamports` | `10000000` | the most one transaction may take from the wallet in SOL, rent included (0.01 SOL) |
| `solana.sol_per_day_lamports` | `50000000` | lamports a rolling 24 h the wallet may pay beyond network fees: rent it funds, a System transfer a pinned program takes (0.05 SOL) |
| `solana.mint_caps` | `{}` | `{ "<CAIP-2>": { "<mint>": { "per_tx", "per_day" } } }` in the mint's base units. A transfer of a mint that is not the chain's USDC is held for the owner unless it is named here, and it never counts against `caps` |
| `solana.unlisted_leg_bps` | `2500` | the share of a transaction unlisted legs beside a pinned one may take |
| `solana.mints` | `{}` | mints allowed beyond the pinned rails' and the chain's USDC, by chain |
| `solana.rpc` | `{}` | the wallet's own RPC URL by CAIP-2 chain; `AGENTPAY_SOLANA_RPC_URL` wins over it. The owner's RPC (which the owner-only reads, the finalized slot before each signature and the history at a cap, always take) is this, else the first URL `rpc` lists for the chain, else the public endpoint. `status` and `policy show` name each kind of read's RPC by origin (`rpc_reads`) |
| `solana.priority_fee` | `"auto"` | how a payment or send the wallet builds prices its compute units: `auto` takes the 75th percentile of the non-zero fees recent slots saw for the accounts it writes (floor 1 micro-lamport a unit), clamped to the payee's or relay's stated cap (10 000 when none is stated), the verifier's 5 000 000, and the price at which the whole priority fee is 1% of the amount, counting lamports against the amount's base units one for one (no price is read; stricter than 1% in value while SOL is under 1 000 USDC); a self-paid send also stays inside what is left of `self_fee_lamports_per_day`, where the owner wrote one. A failed fee read builds at 1. `fixed` always builds at 1, which may not land under load. `policy set` to `auto` widens, to `fixed` narrows |
| `rpc` | absent | RPC URLs by CAIP-2 chain (`solana:<genesis>`, `eip155:<id>`) a CLI caller's override may name. `wallet new --rpc <url>` and `wallet import --chain C --rpc <url>` (repeatable) write them, and the first as `solana.rpc` for a Solana chain, into a home's FIRST policy only: with a policy file there `--rpc` is exit 2 and nothing is made |
| `x402.origins` | `[]` | x402 payees pinned by origin, network, `pay_to` and `fee_payer` |
| `x402.unlisted_per_day_usdc` | `"0"` | USDC a day x402 origins the policy does not list may take before they are held |
| `relays` | `[]` | relays a 0-SOL `send` may use |
| `send_to` | `[]` | owner addresses a `send` pays without a hold |
| `texts.allow_effects` | `[]` | held text effects the owner allows |
| `rails.publishers` | `[]` | sites, beside the built-in `make.fun` and `dev.make.fun`, whose rails pin on first use |
| `rails.accept` | `[]` | widening rails updates the owner accepts, each as `<id>@<version>#<digest>`, exactly as `status` prints it beside the held update (the digest is the sha256 of the file as it came, 64 lowercase hex characters, and names the one file the entry accepts) |
| `allowance` | absent | `{ owner, mint, token_account }`: an owner's USDC account this wallet may pay x402 `exact` from as its SPL delegate, once the owner approved it in its own wallet (below). How much is left is the chain's, never a figure kept here. Naming one widens |

`self_fee_lamports_per_day` 0 with `sol_cap_lamports` 0 is the strict mode: the wallet pays no SOL
at all.

**What bounds one wallet-paid transaction's fee with no allowance written.** Nothing but the wallet's
SOL balance. The gate reads the compute-unit price and limit of a transaction this wallet pays the
fee of (`networkFee`, `packages/solana/src/gate/rules.ts`) and compares the fee with
`self_fee_lamports_per_day` only when the owner wrote one; the SOL caps count SOL paid beyond network
fees, never the fee. A rails publisher's server-built transaction sets its own price. The fees the
wallet builds itself (`pay`, `send`) keep the builder's own ceiling: the 10 000 micro-lamports a
unit a self-paid send states, the verifier's 5 000 000 and 1% of the amount. An owner who wants a
bound writes the allowance, as `{ "v": 1, "solana": { "self_fee_lamports_per_day": 100000 } }`.

A transaction over `sol_cap_lamports`, in SOL it pays out or in rent it funds, answers exit 7
`over_budget` (rule `sol_out` or `rent_not_allowed`), decided before any key is
unsealed. Its words put the owner's step first: which setting, in which policy file, the wallet
owner's to change; then the lamports and every SOL cap they are over, `solana.sol_per_day_lamports`
too when what is left of the day is short, so the owner raises both in one go. Rent the wallet would
fund on a transaction another key pays for is a different fact, which no cap lifts: exit 4
`wallet_role`.

**Before an agent can post a Make.fun challenge bond.** The bond is the escrow's own
(`bond_lamports`, which `challenge_commit` takes from the challenger): 0.02 SOL at the minimum
Make.fun's mainnet program asked when its Config was read on 2026-11-27, and more where an escrow's
terms name more. At that minimum it is above the default per-transaction SOL cap (0.01 SOL) and
under the default daily one (0.05 SOL), which it still counts against; a larger bond, or one posted
on a day that has already spent some, can pass the daily cap too.
Under the defaults the bin answers exit 7 `over_budget` naming `solana.sol_cap_lamports`, and
`solana.sol_per_day_lamports` as well when what is left of the day is short, and nothing is
signed. An owner who wants the agent to challenge raises `solana.sol_cap_lamports` to the bond plus
the commit record's rent, and `solana.sol_per_day_lamports` to that plus the reveal's ask when the
day's limit is short of it, at a terminal (`policy set`, a widening). Both rents are read from the chain, never a constant: they
differ by cluster.

### Caps and the operator's budget

There is no default USDC limit: a limit exists only where someone wrote one. Each of the two
stands alone, and each is set by whoever chose a number:

- The file writes it (`caps.per_tx_usdc`, `caps.per_day_usdc`): that is the limit, and
  `AGENTPAY_BUDGET_PER_CALL` and `AGENTPAY_BUDGET_PER_DAY` only narrow it.
- The file does not write it and the operator's budget sets that number (the budget variables, or
  the file's `budget`): the operator's budget is the limit, as with no file at all.
- Neither: no such limit. A payment to a counterparty pinned with `rails add` is bounded by the
  gate (what the rails explain, the holds) and by what the wallet holds.

So a fresh wallet makes a 100 USDC payment, two in a day if it holds them, with no owner step. An
owner who wants limits writes them, as
`{ "v": 1, "caps": { "per_tx_usdc": "25", "per_day_usdc": "100" } }` (one alone limits only what it
names). The spend window counts every payment whether or not a limit is set, so a limit written
later counts what was already spent that day.

A USDC payment over a limit answers exit 7 `over_budget`, decided before any key is unsealed, and
names every limit it is over: first the settings (`caps.per_tx_usdc`,
`caps.per_day_usdc`, or both), in which policy file, and that the file is the wallet owner's to
change; then the amount and each limit with its number, what is left of the day for the daily one.
Where the file's `caps` do not write the limit it is over, it says who did (the file's `budget`, or
the operator's environment); "budget" is said only of the file's `budget` field and the operator's
budget. No command, JSON or variable is printed. For example, $101.71 under the limits written
above: "caps.per_tx_usdc and caps.per_day_usdc in <file> set the USDC this wallet may send in one
payment and in a day, and the policy file is the wallet owner's to change: this wallet would send
$101.71, above the per-payment limit $25 and above the $100 left of the daily limit $100".
`sign-transaction`, `pay`, `send` and the MCP tools all say it through one function,
`usdcLimitsWhy` (`@agentpay/wallet/policy`).

The default file `wallet new` writes names no `caps`, so it never clips a budget an operator
already set. Paying on Base, paying an x402 origin the policy does not list, and sending to an
address it does not list all need the operator's budget, and are open only inside it.
`status` and `policy show` answer `caps_from` (`file`, `budget` or `none`) and who set them; a limit
nobody set is `null` there (`per_tx_usdc`, `per_day_usdc`, `left_today_usdc`, and for the fee
allowance `self_fee_lamports_per_day` and `self_fee_left_lamports`), never a number. Taking a limit
away with `policy set` widens (the owner's act, at a terminal); writing one narrows.

### A loopback stand-in for a built-in publisher

An entry under `rails.publishers` may carry `stands_in_for`, the id of a built-in publisher:

```json
{ "rails": { "publishers": [
  { "id": "127.0.0.1", "origin": "http://127.0.0.1:8787", "stands_in_for": "make.fun" }
] } }
```

It is taken only on a loopback origin (`http://127.0.0.1`, `http://[::1]` or `http://localhost`,
any port). On any other origin the policy file is refused when it is read, naming the entry. Its
whole effect is that the stand-in counts as the same party as the publisher it names, so its texts
may spell `make.fun`. Nothing else loosens: its file still speaks only for its own origin, is
signed by its own keys, applies only on its own cluster, and is pinned by the same first-use rule.
Only the owner writes it, in this file. No flag, variable or MCP tool sets it. `rails list`,
`policy show` and `status` show it on the entry and on the pin.

What it risks: whoever serves that loopback port can have this wallet sign a Make.fun text under
the label the stand-in's file gives it. It is for a local server the owner runs, with a wallet made
for testing.

## Rails

`railsAdd(origin or file)` pins a counterparty's signed rails file, fetched from the origin's
`/.well-known/agentpay-rails.json` (`https:`, or `http:` on loopback) or read from a file. A site's
first use with `--origin` pins it on its own when it is a built-in publisher or the policy lists
it. Two cases are held for the owner as exit 5 `rails_needs_owner`, naming the field that lifts
them: a first pin for a publisher the policy does not list (`rails.publishers`), and an update that
widens what is pinned (`rails.accept`). An origin nobody vouched for is held before anything is
fetched from it. A file that does not verify, or speaks for an origin that is not its own, is
refused.

**How an update reaches the wallet.** When the pinned file cannot explain what it
is asked to sign, and when the pin is older than 6 hours, the wallet fetches the publisher's file
once per origin per process and judges the same bytes once more; a failed fetch changes nothing. A
file the publisher serves that the wallet refuses (a format this release does not read, a signature
or key it does not take, another cluster's) changes nothing either, and is said: one note, written
where the service's other notes go (standard error, or the socket's notes on the signer daemon),
names the pinned rails, the class of the refusal, how many problems where that helps, and that the
pinned version stays in use, in at most 160 characters. The classes are a fixed list: its format,
its signature, its signing key, its cluster, a version not newer than the pin, its size, the
origins it speaks for, a text spelling another publisher, and what another rails id holds. A
signing answer the pinned rails gave, with no newer file applied or held, ends its `why` with the
same words, and a hold stores them. Nothing the refused file wrote is repeated anywhere: no key it
names, no value, no path into it, no string from it. Nothing has verified that file, and whoever
answers at the publisher's origin could otherwise put sentences before the agent and the owner in
the wallet's voice. The same holds for a first pin's refusal of a fetched file (`railsAdd` with an
origin, and first use): it names the class and what the wallet already holds (the origin it
fetched, a known publisher, a policy field). A file `railsAdd` reads from a path is refused with
what it holds, as the owner gave it. A newer
version signed by a pinned key applies by itself when the gate bounds it (and the caps, where
the owner wrote them: there are none by default, so with none written what such an update adds is
bounded by the gate and the wallet's balance alone): a new
text that is no control text, a widened text whose effect is not a control one, new accounts,
co-signers, memo prefixes and origins, and the chain's USDC as a mint. Anything else (a pinned
text's effect or first line changed, a control text touched, a mint that is not the chain's USDC,
a signer change bundled with other changes) waits beside the pin as
`rails/<id>.<cluster>.pending.json`, shown in `status` with the entry that accepts it,
`<id>@<version>#<digest>` (the digest is the sha256 of the file as it came), and the hold names
that entry and the held lines until the owner lists it under `rails.accept`. Another file under the
same version has another digest, so an entry applies only the file the owner read; an entry without
the digest is refused with the policy. `rails remove <id>` (the owner's act,
at a terminal) drops a pin and its pending file.

**What a pinned program is trusted with.** A program pinned in a
publisher's rails file is trusted with the wallet's signature: the gate's simulation checks what a
trusted publisher's own programs do, and cannot bound a hostile one, which may act one way when
simulated and another when it lands. So a rails update that adds a program, an instruction or a fee
payer applies by itself only when it is signed by a key agentpay ships for that publisher, or one
the wallet owner lists for it under `rails.publishers[].keys` in the policy file; under keys the
wallet learned from the publisher's own file it waits beside the pin until the owner lists
its `<id>@<version>#<digest>` entry, as `status` prints it (the digest is the file's sha256), under
`rails.accept` (or lists the publisher's key). An owner cannot list keys for
a built-in publisher (`make.fun`, `dev.make.fun`): agentpay ships Make.fun's rails key for both,
address `4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq`. Every rails file for a Make.fun site, the
first pin included, is taken only when that key alone signed it, so a file anyone else serves from
a Make.fun origin is refused rather than setting the keys at first fetch, and a Make.fun update that
adds a program, an instruction or a fee payer applies by itself. A new destination account or
co-signer applies by itself too, bounded by the caps. No stored record says how a pin's keys were learned: the standing is read at each update from
the shipped list and the policy file as they are then.

## The spend window

One rolling 24 h window in `wallets/mcp-spend.json`, for Base and Solana and every wallet in the
vault, so switching wallets never starts a fresh day. Each change re-reads and rewrites the file
under `<file>.lock`, so every process on the same home shares the window. Each payment counts once,
by its payment id; escrow never counts. A Solana signature is counted under its message hash
(`sol_<sha256>`) before the key is unlocked. Beside the USDC caps the window keeps the lamports the
wallet pays itself in fees, and the USDC paid to x402 origins the policy does not list. A payment
that may still land stays counted. A ledger that cannot be read refuses every payment rather than
start a fresh day. So does a ledger a newer agentpay wrote: one holding a member this wallet does
not know (at its top, on a spend, on an entry or in a spend's lapse) or a newer format counts limits
this one cannot. Every use of it, a read included, is `LEDGER_UNREADABLE`, saying a newer agentpay
wrote it and to update this one, and the file is never rewritten. An older binary beside a newer
one on the same home is no way to get budget back.

**The ledger's lock.** `<file>.lock` names its holder's pid and host. A lock naming a pid of this
host is held for as long as that pid runs, however old the lock is (a holder stopped and continued,
or a machine that slept, still holds it), and is broken at once when that pid is gone; age (10 s)
judges only a lock that names no pid yet, another host's, or one whose text names nobody. So the
ledger never has two holders, at one price: a lock whose holder died and whose pid another process
took since stays held until that process ends. A take that has waited 8 s for the lock is
`LEDGER_UNREADABLE` (exit 1), naming the lock file and the pid and host it holds: if that pid is not
an agentpay process, remove the file. The wait stays under 10 s so a caller that gives a signature
10 s reads that refusal rather than its own timeout; a lock judged by its age that was under 2 s
old when the wait began is refused once and broken at the next try.

**What frees a spend early.** A spend counts its 24 hours unless
the chain proves it never landed:

- At signing the wallet records the chain, the blockhash, the slot and `signed_height`, the block
  height at `processed`. The transaction cannot land after `signed_height + 150`.
- A spend is looked at only once the FINALIZED block height is past that bound. Then its blockhash
  must be invalid and the signer's complete finalized history from the signing slot on must hold
  no transaction with its message, read through the owner's RPC. A missing signature status alone
  frees nothing. A read that fails, a history cut short, or a finalized height lower than one read
  before frees nothing.
- A release reads only spends recorded for the chain it is reading: a call naming devnet never
  frees a mainnet spend. A spend recorded with no chain, or without `signed_height`, counts its 24
  hours.
- A transaction is signed for the chain named only when that chain's node knows its blockhash
  (the gate's last step, at `confirmed`). Otherwise the answer is exit 8 `expired`, saying the
  named chain does not know this transaction's blockhash, and nothing is signed or recorded.
- The limit, said plainly: on the same-user tier a caller can point a chain at another node the
  owner listed (`AGENTPAY_SOLANA_RPC_URL`, honoured for a URL the policy's `rpc` names), and the same
  caller can edit the policy file; that tier's bound is the balance. On the separate-user tier the
  daemon's readers are the operator's, one per chain. No genesis-hash check is made.
- The sweep runs when a spend would otherwise be over a cap, and in `status`: at most 5 spends a
  call, oldest first, under one 3 s deadline.

## Pay and send

- `pay({ url, method, maxPrice, ... })` makes one HTTP request and pays its x402 402. A Solana
  `exact` accept is paid from the Solana wallet through `sign-transaction`, with its quote bound.
  A Base accept is paid from the operator's env key or the vault's EVM wallet in use, when
  `AGENTPAY_BASE_RPC_URL` and the operator's budget are set. The CLI's `agentpay pay` and the MCP's
  `agentpay_fetch` both run it. With a policy `allowance`, the Solana half is two rails, the
  wallet's own USDC first. It pays legacy SPL Token assets only: a 402 it could pay only in a
  Token-2022 asset answers exit 4 `token_program_unsupported`, naming the token program, before
  anything is built or signed. A payment over the owner's USDC limits is told in
  `usdcLimitsWhy`'s words (above): `pay` reads the amount from the SDK's refusal text ("the payee
  asks N;") and falls back to the SDK's own words if that text ever changes. A refusal caused only
  by the caller's own `maxPrice` keeps the SDK's words, since that number is the caller's, not an
  owner's limit.
- `send({ to, amount, chain, relay?, maxOut? })` sends USDC from the Solana wallet to an owner
  address. This is a CLI verb only. A recipient the policy does not list is held for the owner.
  Without `relay`, the wallet pays its own fee in SOL, inside the self-fee allowance where the owner
  wrote one. With `relay`
  (an origin the policy pins under `relays`), a 0-SOL wallet sends through a `serve()` relay: it
  reads the relay's quote (`GET /agentpay/v1/solana/quote`), builds one transaction with the relay
  as fee payer, the transfer to the recipient and the relay's fee leg both from its own token
  account and a memo that is the payment id, signs it through the gate, and posts it
  (`POST /agentpay/v1/solana/pay`). The fee leg is counted like the amount. A relayed send the
  relay refuses stays counted until it provably never landed ([packages/serve](../serve/README.md#the-solana-send-relay)).
- A payment that fails says what happened: `insufficient_funds` (exit 4: the
  asset, the chain, what is needed and held, and the address to fund; nothing was signed),
  `no_payable_offer` (exit 4: what the 402 offered and what this wallet pays on),
  `payee_unreachable` (exit 1: whether a payment was signed, and its id) and `payee_refused` (exit
  4: the payee's code; the payment stays counted until it provably never landed). A named wallet
  rotated out is `wallet_retired` (exit 3, its `successor` the address to name instead; nothing
  was signed). `usage` (exit 2) is only for the caller's own arguments. No refusal repeats the URL or an argument's value.

## The delegate allowance (`@agentpay/wallet/allowance`)

An owner who keeps USDC in its own wallet can let this wallet pay with up to N of it, without
sending it any. The owner approves this wallet as the SPL Token delegate of the owner's USDC
account for N. `pay` then draws on that account for x402 `exact` when this wallet's own USDC is
short. Only a transaction bound to an x402 quote draws on it, and the gate holds to that:
a plain token payment or a send handed to `sign-transaction` with no such quote is refused as a
transfer out of an account that is not the wallet's.

1. `allowanceRequest(ctx, { owner, amount, chain?, wallet? })` (the CLI's `agentpay allowance request`)
   answers the owner's `ApproveChecked` of this wallet on the owner's USDC associated token account,
   unsigned and base64, for USDC on mainnet or devnet. The owner is its fee payer and only signer,
   and this wallet is named only as the delegate. The answer also carries the blockhash it lives
   by and the policy entry to record (`allowance: { owner, mint, token_account }`). Nothing here
   signs an approve, and the gate refuses this wallet's signature on one (`not_a_signer`).
2. The owner signs and sends it in the owner's own wallet before the blockhash lapses.
3. The wallet's owner records the entry with `policy set allowance <json>` as the vault's own user,
   at an interactive terminal (a widening).

`readAllowanceLine` reads what the allowance lets the wallet move now from the chain: the
account's delegated amount, its balance, and `spendable`, the smaller of the two. When it cannot be
drawn on, it answers `usable: false` and `why`. `status` carries it as `allowance`, and
`allowanceShow` (the CLI's `allowance show`) answers that line, over a signer's socket too.

With an allowance named, `pay` builds two Solana rails: the wallet's own USDC first and the
allowance second, so the allowance is drawn only when the wallet's own USDC does not cover the
price. Each payment line says `source` (`own` or `allowance`) and, for a draw, `allowance_owner`. A
draw counts against `caps` and the spend window like any payment. The payee's facilitator pays the
fee, so the wallet needs no SOL and no token account of its own. With neither source funded, the
refusal is `insufficient_funds`, naming what the wallet holds and what the allowance lets it move,
or why it cannot.

Before the key is unlocked, the gate reads the account. It allows a draw only when the account
holds the allowance's mint, is owned by the allowance's owner, has this wallet as its delegate, and
has a delegated amount that covers the legs together. It refuses (`wallet_role`) a draw beside a
pinned program's instruction, because a simulated transaction's effects count only the wallet's
own token accounts. It also refuses a draw whose fee payer is the allowance's owner, and one in
another mint. `send` and `wallet rotate --sweep` draw on the wallet's own USDC only.

The owner takes the allowance back with the Token program's `Revoke`, in the owner's own wallet. A
new approve replaces it, and spending the whole delegated amount clears it too. From then on the
gate refuses the next draw ("it has no delegate (the owner revoked it, or the delegated amount was
spent)"), and `pay` signs nothing. The chain cannot tell a spent allowance from a revoked one.

## Approvals (`@agentpay/wallet/approvals`)

Nothing on the signing path prompts. Every exit 5 that holds an intent records it as
`approvals/<id>.json`: its kind (`transaction` or `text`), the rule, the rail, the counterparty (the
fee payer, the x402 origin with its `payTo` and fee payer, the unlisted destination or program, or
the text's effect and target), the mint, the amount asked (the ceiling), the wallet and the chain.
The failure line carries `approval_id`. The same intent held again answers the same id, and so does
one the owner denied. An id is a function of the intent and ceiling, and a record is made by an
exclusive create, so two signs holding the same new intent at once answer the same id.

- `approvalsList()` answers every record with its state (`held`, `approved`, `denied`, `expired`,
  `spent`) and the uses left. The signer daemon serves it.
- `approvalsApprove({ id, confirm, ceiling?, ttlMs?, uses? })` is the owner's act: `confirm` is an
  interactive terminal where the owner is shown the hold and types its id back. The defaults are 15
  minutes, one use and the ceiling the hold asked.
- `approvalsDeny({ id })` narrows, so it needs no terminal.

An approval attaches to the intent, never to the bytes. A later signature whose own held intent
has the same kind, rule, rail, counterparty, mint, wallet and chain, asks at most the ceiling and
comes before the expiry passes that one held rule. Every other rule and the caps still apply, and a
use is spent when the signature is made: each use is a file made by an exclusive create, so two
signs racing for the last use cannot both have it. Approving an x402 origin also pins
`{ origin, network, pay_to, fee_payer }` in the policy's `x402.origins`, and a later quote from that
origin with another payee or fee payer is held again under a new id. `rails_needs_owner` is no
intent: the rails setting its `why` names lifts it. The CLI's `policy set`, `policy payout add` and
`policy payout remove` write the policy through `updatePolicy`, `addPayout` and `removePayout`
(`@agentpay/wallet/policy`), which check the whole file against the schema and replace it in one
rename.

## Fingerprints and scan

Every vault file carries a random `fingerprint_key` and the HMAC-SHA256s under it of its key's
encodings. `loadMatcher(home)` (`@agentpay/wallet/fingerprints`) reads those, never `ct`, and so
never unlocks. `matcher.find(text)` cuts a text into the shapes a key is written in: runs of hex
(64 or 128 characters), base58 (32 to 88) and base64 (43 to 88), and arrays of 32 or 64 byte
values, compact or spaced. It fingerprints each candidate and answers the spans that are a held
key, with the wallet and the encoding. For a Solana key, those are the ten encodings `hex-seed`,
`hex-keypair`, `base58-seed`, `base58-keypair`, `base64-seed`, `base64-keypair`, `json-keypair`,
`json-keypair-spaced`, `json-seed` and `json-seed-spaced`. `matcher.findInValue(value)` does the
same for an array of numbers or a byte array. A match is the wallet, the encoding and the span. The
key's text is never kept, returned or logged. Known gaps: a key glued to more characters of its own
alphabet (`abc<hex key>` reads as a longer run), base64url, and text that was UTF-16 before it
became a string.

`scan({ paths })` (`@agentpay/wallet/scan`, the CLI's `agentpay scan`) walks files and
directories in name order and answers `{ ok: true, clean, hits: [{ file, wallet, encoding }] }`:
files and wallet addresses, never the key or its position. A link is never followed (one inside a
directory is passed over, one given by name is refused). Files are read in overlapping chunks, so a
key across a chunk edge is found, and as Latin-1, so a key's text is found in a binary file too.
`clean` is said only when everything given was read: a missing or unreadable path and a file over
64 MiB are `USAGE` (exit 2), named by its place in the list, never by its text. A vault with no
wallet scans clean. Wherever a process can read the vault (the CLI, the MCP server and the signer
daemon over their own home), telemetry screens every event with the same matcher before it is kept,
and the MCP server masks held keys in its messages with it ([packages/mcp](../mcp/README.md#telemetry), [TELEMETRY.md](../../TELEMETRY.md)).

## Rotate (`@agentpay/wallet/rotate`)

For a key that sat in plaintext or reached a transcript. `rotateWallet(options, { wallet?, name?,
sweep?, relay?, chain? })`, the CLI's `agentpay wallet rotate`, does three things in this order,
so the leaked key stops signing first:

1. It seals a fresh key of the wallet's family as its successor (default name: the old stem with
   the next free `-<n>`).
2. It retires the old wallet (`Vault.retire`): kept sealed for late claims, with its successor
   recorded.
3. It puts the successor in use.

From then on the retired wallet signs two kinds of transaction: what the gate
allows outright in which every token transfer it authorises (a leg of its own) goes to its
successor or to a destination its owner listed (`payout_wallets`, `send_to`), and it loses no more
of a mint than those legs send (a Make.fun prize claim, a claim request, a deposit coming back, a
claim forwarded to the owner's payout wallet), through `sign-transaction` as any wallet, with a note
on stderr saying what came in, where each leg of its own went, and that what stays waits for the
sweep; and its transfer to its successor. A leg of its own (a top-level `TransferChecked` it
authorises, or a Token `Transfer` or `TransferChecked` a program makes inside its call with this
wallet as authority) is judged one by one, never by the net: a claim whose whole amount goes on to
anyone else by such a leg is refused, and so is a claim that pays the house back, out of the prize,
for SOL it fronted (the retired wallet claims with SOL of its own); any other token leaving it (a
delegate's transfer, a Token-2022 `TransferCheckedWithFee`, a `Burn`) is caught only by the net
loss per mint, which what the same transaction pays it masks. `sign-message`, `pay`,
`send`, and any other transaction or one the gate would hold answer exit 3 `wallet_retired`, with
the successor's address as `successor` (the wallet in its place now, if the successor was itself
rotated out since), and words that keep "retired" and say whoever names it to sign a text, pay or
send names the successor instead. The transfer to the successor is judged by the gate under a policy
whose one destination is the successor; anything else on that path is exit 4 `retired_wallet`, which
no approval lifts. With `sweep` (Solana), the old wallet's USDC is sent to
the successor as `send` builds it: self-paid (inside the self-fee allowance, where one is written), or through `relay`, a
relay the policy pins. What moves to the successor is the owner's own and is not counted in the
spend window. A relay's fee and a self-paid fee are counted. A sweep that fails leaves the rotation
done and says why, and the answer gives the SOL left behind. Rotating the retired wallet again with
`sweep` moves a late claim to the same successor and makes no new key.

The answer names both addresses and `next`: for a Solana wallet, `{ act: "makefun wallet add" }`.
A rotation does not move a Make.fun account: the successor is not on it until it is added. Add it
with `makefun wallet add --signer-cmd agentpay` (the wallet in use, the successor, signs) before
signing in with it. agentpay does not register the wallet itself; Make.fun's own documentation says
what a rotation means for the account.

## The signer daemon (`@agentpay/wallet/daemon`, `@agentpay/wallet/socket`)

The separate-principal tier. `runSignerd({ home, socketPath })` runs as its own user over that
user's `AGENTPAY_HOME` and serves, over a Unix socket (mode 0660, the clients' group), the
operations that need the key, the policy or the window: `address`, `signMessage`,
`signTransaction`, `pay`, `send`, `status`, `scan`, `walletList`, `approvalsList`, and the
read-only `policyShow` and `railsList`.

- The wire is one JSON line per request (`{"method", "params"}`, at most 1 MiB) and one per
  answer. An oversized request is a usage failure, and its connection is closed.
- Every signature runs in turn, so the spend window judges one at a time. Two concurrent signs
  that together exceed the day cap leave one signed.
- `scan` takes a chunk of a file's bytes, never a path. The client walks and reads its own user's
  files and sends chunks of 512 KiB. The daemon matches each one against its vault's fingerprints
  and answers the wallets and encodings found: no key byte, no offset, nothing of the chunk. It
  keeps nothing between chunks.
- Telemetry uses the same `scan` on this tier. The agent's side cannot read the daemon's
  fingerprints, so the MCP server sends each event's text, unscrubbed, before it records it, and
  the CLI's flusher and the MCP server's queue send each batch's text before they post it. An
  event the daemon finds a held key in is dropped whole, with one stderr line naming the tool and
  the wallet's address. An event whose scan is refused or not answered within 1 s is recorded
  without its request and response; a batch whose scan fails is not sent and waits in the spool.
  The hardened tier masks no less than the local one
  ([packages/mcp](../mcp/README.md#telemetry)). A scan never takes the signing turn, so telemetry
  cannot slow a signature.
- The daemon reports its own operations: one `wallet.op` for each it answers, under the signer
  home's install id and from the daemon's own environment (`AGENTPAY_TELEMETRY` there turns it off
  or to `log`), posted on a 10-second timer off the signing turn. The agent's side records its
  `cli.verb` and messages under its own install id, so the two events of one act share no id
  ([TELEMETRY.md](../../TELEMETRY.md#where-it-goes)).
- It never serves a wallet made, imported, put in use, exported or discovered, a rails pin, a
  policy change, an approval or a deny, or a plaintext source retired. Those run as the signer's
  own user, in its own process. Node reads no peer credentials off a socket, so the daemon serves
  no one an owner's act.
- Every answer that names a tier names `separate-principal`, `hijack_bound: "policy"`.
- A client older than its daemon still reads it. A `scan` answer's members the client does not
  know are left unread, so a newer daemon never stalls an older client's telemetry. A failure line
  whose `rule` the client does not know keeps the daemon's exit, its code and its words. The rule's
  name leads the words, under the client's own general rule for that exit (`internal`, `usage`,
  `locked`, `not_a_signer`, `x402_origin_unlisted`, `undecodable`, `over_budget`, `expired`), with
  its `approval_id` and `payment_ids` when they read. A `pay` line also keeps its `peer` (a relay's
  status, code and own sentence) when that reads; no other method's line carries one.

`socketWalletService({ socketPath })` is a `WalletService` over that socket, which holds no vault,
policy or unlock source of its own. `openWalletService` returns it when `AGENTPAY_SIGNER_SOCKET` is
set, or when no `AGENTPAY_HOME` is set and `/run/agentpay/signer.sock` is another user's socket. So
the CLI and the MCP server need no change to sign through it.

What it bounds: an agent with a shell as its own user reaches neither the key, nor the policy, nor
the ledger, so the policy is what bounds a hijacked agent. What defeats it: root, and anything that
becomes root or the signer's user without a password (passwordless sudo, membership of `docker`,
`lxd`, `libvirt` or `disk`), or a node or agentpay checkout the agent's user can write. `agentpay
signer install` warns about the first two and refuses the last. Install, operation and the sidecar
layout: [deploy/signerd](../../deploy/signerd/README.md).

## Errors

`WalletError` (`@agentpay/wallet/api`) is the package's one error class. `failureOf` turns it into
the contract's line by its rule: `NO_WALLET` and `LOCKED` are exit 3; `WALLET_NAME_INVALID`,
`WALLET_EXISTS`, `KEY_INVALID`, `USAGE`, `CONFIG`, `NO_BUDGET` and `RAILS_REFUSED` are exit 2;
`CHAIN_UNSUPPORTED` is exit 2 `chain_unsupported`; `RAILS_NEEDS_OWNER` is exit 5; `NO_RAILS` and
`CHAIN_READ_FAILED` are exit 6; `INSUFFICIENT_FUNDS`, `NO_PAYABLE_OFFER` and `PAYEE_REFUSED` are
exit 4; `PAYEE_UNREACHABLE`, `RAILS_UNREADABLE`, `VAULT_INVALID`, `VAULT_UNSAFE`, `POLICY_INVALID`,
`LEDGER_UNREADABLE` and `RELAY_FAILED` are exit 1. The window's `BUDGET_EXCEEDED` is exit 7
`over_budget`. Any other throw is exit 1 `internal` with no detail, since it may come from the key
path.
