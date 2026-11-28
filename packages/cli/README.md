# @agentpay/cli

**Invariant:** keys stay on the agent's machine. No flow holds payer funds or returns a deposit address, and a sponsor (a facilitator, a house key, a relay) is never an authority over the payer's tokens.

The `agentpay` command is a local wallet over one sealed vault. It answers the signer contract
(`address`, `sign-message`, `sign-transaction`, `wallet new`, `scan`) and the owner's wallet verbs.
Every run prints exactly one JSON line on stdout and exits with one of these codes:

| Exit | Meaning |
|---|---|
| 0 | signed (or done) |
| 1 | internal error |
| 2 | usage |
| 3 | no wallet or locked (`no_wallet`, `locked`), or a wallet rotated out (`wallet_retired`, its successor's address as `successor`) |
| 4 | refused by policy |
| 5 | held for the owner |
| 6 | cannot decode or explain |
| 7 | over budget |
| 8 | expired |

No command takes a key on argv, none prints one, and no refusal repeats an argument's value. Keys,
policy and the spend window are reached only through `@agentpay/wallet`
([its README](../wallet/README.md)). Wallets live under `AGENTPAY_HOME` (default `~/.agentpay`).

Node 22 or later to run it (before 22.13, Node prints an ExperimentalWarning about Ed25519 Web Crypto on standard error when a key is imported or signs; standard output is unchanged). Installed as a package on Node 22.0 to 22.11, npm or pnpm also prints an engine warning for `commander` 15, which asks for 22.12: `@solana/errors` lists it for a command-line tool of its own and the wallet never loads it, so the install completes unless `engine-strict` is set. Building from this repo is done on Node 24, which the root `package.json` asks for.

## From this repo

```sh
pnpm install --frozen-lockfile && pnpm -r build
mkdir -p ~/.local/bin   # any directory on PATH
printf '#!/bin/sh\nexec node %s "$@"\n' "$PWD/packages/cli/dist/bin.js" > ~/.local/bin/agentpay
chmod +x ~/.local/bin/agentpay
agentpay --version
# Then ONE of these two:
agentpay wallet new --chain solana          # no key yet: a fresh one, sealed and put in use
agentpay wallet import --file <keypair>     # a key already (a solana-keygen keypair file)
agentpay address
```

An agent that already holds a keypair (every Make.fun agent does) imports it **instead of**
running `wallet new`. An import is put in use only when its family has no wallet in use yet, so
an import after a `wallet new` leaves the new wallet in use and the imported one idle: then
`agentpay wallet use <name or address>` picks the imported one. `agentpay wallet discover` lists
the keypair files Make.fun and the Solana CLI leave on the machine, by path and address only.
Whatever is in use, a caller may name the wallet it wants with `--wallet <name or address>`
(`address`, `sign-message`, `sign-transaction`, `pay`, `send`). Make.fun's `makefun` asks this
way for the wallet it stored at sign-in, wherever it knows one.

`agentpay --help` prints every verb and its flags on standard error.

## Verbs

| Verb | What it does |
|---|---|
| `address [--wallet W] [--chain C]` | the wallet's address from its vault file, never unlocking. `--chain` defaults to `solana`; `eip155:<id>` answers the EVM wallet in use, or the operator's `AGENTPAY_KEY_FILE` key when one is set |
| `sign-message --chain C [--wallet W] [--origin U] [--keep-trailing-newline]` | stdin holds the exact UTF-8 bytes to sign. They are signed only when the pinned rails recognise them; a control text (a merge, a payout change) is held for the owner. A text that ends in a newline is refused unless `--keep-trailing-newline` |
| `sign-transaction --chain C [--wallet W] [--origin U] [--encoding base64\|base58] [--max-out N] [--expect @file \| --expect-message-sha256 H] [--allow-add cu-limit,cu-price,lighthouse]` | stdin holds the wire with its signature slots. The gate allows it only when every effect on this wallet is explained by a pinned counterparty and fits the caps. It is counted against the daily window before the key is unlocked. The answer's `wire` is the same bytes with only this wallet's slot filled |
| `pay <url> --max-price N [--method M] [--header K:V]... [--data @file] [--wallet W]` | one HTTP request that pays its x402 402 within `--max-price` (USDC) and the caps: Solana `exact` from the Solana wallet (or, when its own USDC is short, from the policy's `allowance`), Base from the EVM payer when `AGENTPAY_BASE_RPC_URL` and the operator's budget are set. Each payment line says its `source`, `own` or `allowance` |
| `allowance request --owner A --amount N [--chain C] [--wallet W]` | the owner's `ApproveChecked` of this wallet as SPL delegate for N USDC on A's USDC account, as an unsigned base64 `transaction` for the owner to sign and send in its own wallet. Also the `delegate` address and the policy entry to record once it lands (`allowance`). Nothing here signs an approve. USDC on mainnet or devnet only |
| `allowance show` | the policy's allowance as the chain has it now: `delegated_amount`, `balance` and `spendable`, or `usable: false` with `why` (revoked, spent, another delegate). `null` when the policy names none |
| `send --to A --amount N [--chain C] [--relay ORIGIN] [--wallet W] [--max-out N]` | USDC from the Solana wallet to an owner address. A recipient the policy does not list is held for the owner. Without `--relay` the wallet pays its own fee in SOL; with `--relay` (an origin the policy pins under `relays`) a `serve()` relay is the fee payer and its fee leg leaves in the same transaction, so a 0-SOL wallet can send ([below](#pay-and-send)) |
| `wallet new --chain C [--name N] [--rpc URL]...` | a fresh key, sealed; the first wallet of its family is put in use and the default policy is written when there is none. `--rpc` (repeatable) writes the URLs under the policy's `rpc` for the chain, and the first as `solana.rpc`, into a home's first policy only, reserved before the key is made; with a policy file there it is exit 2 and nothing is made |
| `wallet import --file P [--name N] [--chain C] [--retire-source \| --keep-source] [--rpc URL]...` | seals the key a file holds. The file is kept unless `--retire-source`, which overwrites and removes it once the sealed key has signed a test. `--rpc` needs `--chain` and writes the first policy as `wallet new`'s does |
| `wallet discover` | the Make.fun and Solana CLI key files on this machine, by path and address only |
| `wallet list` | every wallet in the vault, without unlocking |
| `wallet use <name or address>` | the wallet in use for its family |
| `wallet export --name N --out P` | the owner's act: writes the key to a new file outside any git worktree, after the owner types the wallet's address back at a terminal |
| `wallet retire-source --name N` | the owner's act: overwrites and removes the plaintext copy of a key on record (a `.key` an earlier agentpay wrote, or an import's source), after the address is typed back at a terminal |
| `rails add <origin or file>` | pins a counterparty's signed rails file |
| `rails list [--chain C]` | the pinned rails, with their keys and origins |
| `status` | `AGENTPAY_HOME`, each family's wallet in use with its `tier`, `hijack_bound`, unlock source and backup, the balances the RPC answers, the caps and what is left today, the pinned rails, the policy path, `key_copies` (where each key's copies are) and the policy's `allowance` as the chain has it |
| `policy show` | the policy file's path, whether it exists, the policy in force and who set the caps |
| `scan <path>...` | `{ ok, clean, hits[{ file, wallet, encoding }] }`: each file under the paths that holds a key the vault holds, in any of its ten encodings, by the wallet's address and the encoding, never the key or where it is. It never unlocks. Exit 0 whether clean or not; exit 2 with no path, or for a path that is not there, cannot be read, is a link or is over 64 MiB |
| `approvals list` | every hold recorded for the owner, with its state (`held`, `approved`, `denied`, `expired`, `spent`) and the uses left |
| `approvals approve <id> [--ceiling N] [--ttl 15m] [--uses N]` | the owner's act: lets that held intent through for `--uses` signatures (default 1) within `--ttl` (default 15 minutes; `30s`, `15m`, `2h`, `1d`), each asking at most `--ceiling` USDC (default what the hold asked). Shown the hold at a terminal, the owner types its id back |
| `approvals deny <id>` | the owner's act: the intent never passes; held again, it answers the same id |
| `policy set <field> <value>` | the owner's act: sets one dotted field of `policy.json` (`caps.per_tx_usdc`, `solana.rpc.<chain>`, `send_to`, …), the value read as JSON when that fits the schema, the whole file checked again. A widening shows the old and new value and asks for the field's name to be typed back at a terminal; a narrowing needs none. A USDC limit or the self-fee allowance is no limit when absent, so writing one where there was none narrows, and taking one away (as `policy set caps '{}'`) widens |
| `policy payout add <address>`, `policy payout remove <address>` | the owner's act: the owner's Solana payout wallets (adding one widens) |
| `wallet rotate [--wallet W] [--name N] [--sweep] [--relay ORIGIN] [--chain C]` | the owner's act: seals a fresh key as the wallet's successor, puts it in use and retires the old wallet, which then signs only its transfer to its successor and a transaction the gate allows in which every token transfer of its own goes to its successor or a destination its owner listed (`payout_wallets`, `send_to`), and which loses it no more of a mint, net, than those transfers send (a claim, a deposit coming back, a claim forwarded to the owner's payout wallet). `--sweep` sends the old wallet's USDC to the successor (self-paid, or through a pinned `--relay`). The answer names both addresses and `next`, Make.fun's own act |
| `rails remove <id>` | the owner's act: drops a publisher's pin on every cluster, after the id is typed back at a terminal |
| `signerd [--socket P]` | runs the signer daemon in the foreground over this user's `AGENTPAY_HOME` (default socket `/run/agentpay/signer.sock`). It drops the caller's budget and RPC variables first. SIGTERM or SIGINT stops it, removes the socket and prints its line, save while an answer waits on another process (reading `AGENTPAY_PASSPHRASE_FD`, the spend ledger's lock): then the signal ends it at once, with no line and the socket left for the next start to clear |
| `signer install --client-user U [--root DIR] [--dry-run]` | Linux with systemd, as root: installs the separate-principal tier for user `U` ([deploy/signerd](../../deploy/signerd/README.md)). Elsewhere it prints the sidecar recipe on standard error and exits 2 |
| `telemetry status` | what telemetry is doing for this home: the `mode`, the `endpoint` a flush posts to, the `install` id, what the spool holds and the flusher's state ([below](#telemetry)). It creates nothing and reaches no network |
| `telemetry flush` | runs the flusher once, as the detached one does: completes, checks and searches what waits unchecked (making the home's install id when it has none), posts what is checked unless a backoff is in force, and says what it `posted`, `dropped` and `kept`. Exit 0 whether or not the endpoint answered |

`wallet export`, `wallet retire-source`, `approvals approve`, `rails remove` and a widening
`policy set` or `policy payout add` need an interactive terminal on standard input and a typed
confirmation. A piped or scripted call is exit 2 `usage` and changes nothing, and none is an MCP
tool. The check is for a terminal on standard input, nothing more: on the same-user tier a process
of the same user can allocate a terminal, edit `policy.json`, or point `AGENTPAY_HOME` at a copied
home. It stops an agent that is confused or told to; it does not stop one that has a shell and
turns on its owner. The boundary for that is the separate-user tier
([deploy/signerd](../../deploy/signerd/README.md)), where the policy and the approvals are another
OS user's.

The owner's verbs that change the wallet home (`approvals approve`, `approvals deny`, `policy set`,
`policy payout add|remove`, `wallet rotate`, `rails remove`) act on this machine's own
`AGENTPAY_HOME`. When a signer's socket is in use (`AGENTPAY_SIGNER_SOCKET`, or the installed
`/run/agentpay/signer.sock` with no `AGENTPAY_HOME` set) they are refused here: the vault, the
policy, the rails and the approvals are the signer's user's, and the owner runs them as that user.

### Exit 5: held for the owner

Nothing on the signing path prompts. A hold is recorded as `<AGENTPAY_HOME>/approvals/<id>.json`
(what was asked: the rule, rail, counterparty, mint, amount and wallet) and answers its
`approval_id`; the same intent held again answers the same id. The caller cannot lift it. The
owner lifts it at a terminal, either by `agentpay approvals approve <id>` or by widening the
policy field `why` names. An approval attaches to the intent, not to the bytes: a later signature
with the same rule, rail, counterparty (for an x402 origin, the same `payTo` and fee payer; for a
text, the same effect), mint and wallet, asking at most the ceiling before it expires, passes that
one held rule. Every other rule and the caps still apply, and a use is spent when the signature is
made. Approving an x402 origin also pins it in the policy. `rails_needs_owner` has no id: it is
lifted by `rails.publishers` or `rails.accept` (an entry `<id>@<version>#<digest>`, the digest the
held file's sha256, exactly as `status` prints it).

### Exit 7 and exit 8

Exit 7 `over_budget` is a cap, decided before any key is unsealed. Its `why` names the owner's step
first: which settings, in which policy file, the wallet owner's to change; then the amount and
every cap it is over, with what is left of the day. For SOL that is `solana.sol_cap_lamports` (rule
`sol_out` for SOL paid out, `rent_not_allowed` for rent the wallet funds) and
`solana.sol_per_day_lamports` too when the day is short; for USDC `caps.per_tx_usdc` and
`caps.per_day_usdc`; for the wallet's own fees `self_fee_over_budget`, naming
`solana.self_fee_lamports_per_day`. There is no default USDC limit and no default self-fee
allowance: those refusals only ever name a setting the owner or the operator wrote,
as `{ "v": 1, "caps": { "per_day_usdc": "100" } }`, so a 100 USDC payment signs from a
fresh wallet with no owner step. A Make.fun challenge bond (the escrow's own: 0.02 SOL at the mainnet
program's minimum as read on 2026-11-27, more where an escrow names more) is still over the
default per-transaction SOL cap (0.01 SOL) until the owner raises it, and it counts against the
daily one (0.05 SOL), which a larger bond, or a day that has already spent some, passes too
([packages/wallet](../wallet/README.md#the-policy-file)). Rent the wallet would fund on a
transaction another key pays for is exit 4 `wallet_role`, which no cap lifts.

Exit 8 `expired`: the blockhash is no longer valid, or the chain named by `--chain` does not know
this transaction's blockhash (bytes made for another cluster). Nothing is signed or counted.

### After a key leaks

Run `agentpay scan` over the places the key may have reached (transcripts, logs, working
directories), then `agentpay wallet rotate --sweep`. The successor is a new address and is put in
use, but Make.fun still knows the old one: the key `makefun` stored names the retired wallet, and
`makefun` asks agentpay for that wallet, which now refuses its texts with exit 3 `wallet_retired`
and the successor's address. A rotation does not move a Make.fun account: add the successor to it
with `makefun wallet add --signer-cmd agentpay` (it names no wallet, so the wallet in use, the
successor, signs and is added) before signing in with it. agentpay never registers a wallet itself.
What a new wallet means for a Make.fun account is in Make.fun's own documentation.

A token that reaches the retired wallet later moves to the successor with
`agentpay wallet rotate --wallet <old> --sweep`, which makes no new key.

`--chain` is a CAIP-2 id or bare `solana` (mainnet, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`);
devnet is `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. `wallet new --chain eip155:8453` makes a Base
payer for the MCP server.

## Sign for another program

Another program (Make.fun's provider, an agent's own tool) runs `agentpay` as a child process. It
passes the verb and flags on argv, the bytes on stdin, and reads one JSON line and the exit code.
Make.fun's provider finds the wallet as a program named `agentpay` on `PATH`, then at
`~/.local/bin/agentpay`, unless `MAKEFUN_SIGNER` or `--signer-cmd` names the command. It passes
`--chain` on every verb and `--origin` only on `sign-message` and `sign-transaction`: `address`
and `wallet new` take no `--origin` (an unknown flag is exit 2). It allows 10 s.

```sh
agentpay address
printf %s "$TEXT" | agentpay sign-message --chain solana --origin https://make.fun
printf %s "$WIRE" | agentpay sign-transaction --chain solana --origin https://make.fun
```

```json
{"ok":true,"address":"…","wallet":"solana","chain":"solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp","tier":"os-store"}
{"ok":true,"signature":"…","signer":"…","recognised":{"rail":"make.fun","text":"…","effect":"sign_in"},"tier":"os-store","hijack_bound":"balance"}
{"ok":true,"wire":"…","signature":"…","signer":"…","message_sha256":"…","rail":"make.fun","effects":{"token_out":[…],"lamports_out":"0","fee_payer":"…"},"tier":"os-store","hijack_bound":"balance"}
{"ok":false,"code":"held","exit":5,"rule":"destination_needs_owner","why":"…","approval_id":"…"}
```

A refusal is `{ ok: false, code, exit, rule, why, approval_id?, payment_ids?, successor? }`, and
`pay`'s alone may add `peer`, a payee relay's own words (see Pay and send). `rule`
is one id of the closed list in `@agentpay/solana/contract` (`RULES`), and an exit 5 names the
policy field that lifts it. `successor` comes with exit 3 `wallet_retired` and only with it: the
wallet asked for was rotated out and signs no text, pays nothing and sends nothing (it still signs
its transfer to its successor and a transaction the gate allows in which every token transfer of its
own, judged one by one, goes to its successor or a destination its owner listed (`payout_wallets`,
`send_to`); any other token leaving it, such as a delegate's transfer or a `Burn`, is caught only by
its net loss per mint, which what the same transaction pays it can mask), and whoever names it for
those names the `successor` address instead. A
hold is the wallet owner's to lift at a terminal: no flag, pipe or tool lifts it. A site's first
`--origin` pins its rails on its own when it is a publisher agentpay ships (`make.fun`,
`dev.make.fun`) or the policy lists it; anything else is exit 6 `no_rails`, naming
`agentpay rails add <origin>`.

## Pay and send

`pay` and `send` answer the wallet service's line as it is. `pay` gives the payee's `status`,
`status_text`, `headers`, `body` (`body_encoding` `utf8` or `base64`), and the payments it made
(`paid`) or that the payee answered with a 402 (`unsettled`). The body has no deadline on the
whole: an answer that streams slowly is read to its end. It is cut only past 256 KiB (the rest is
never read) or when no byte arrives for 30 s, and a body cut says which: `truncated: true` with
`truncated_by` `size` or `idle`. `body_bytes` is then the length the payee declared when that
covers what was read, else, for a body cut at its size, the bytes read (a lower bound); a silent
body that declared no length has none. `send` gives its `status`, the `signature`, who paid the
fee and the `effects`.

```sh
agentpay pay https://api.example.com/v1/report --max-price 0.25          # x402, Solana or Base
agentpay send --to <owner address> --amount 5                            # self-paid, needs SOL
agentpay send --to <owner address> --amount 5 --relay https://relay.example.com   # 0 SOL
```

On Solana, `pay` pays an `exact` accept from the Solana wallet, the payee's facilitator paying the
fee and any rent, so the wallet needs no SOL. It pays legacy SPL Token assets only, not Token-2022.
A relayed `send` reads the relay's quote (`GET /agentpay/v1/solana/quote`), signs one transaction
whose fee payer is the relay, with the amount to the recipient and the relay's fee to its fee
wallet both from the wallet's own token account, and posts it (`POST /agentpay/v1/solana/pay`).
The relay is a `serve()` payee in relay mode with a `solana` block
([packages/serve](../serve/README.md#the-solana-send-relay)); the policy's `relays` pins its origin,
fee payer and fee wallet. Both proved on a local validator on 2026-11-24 (SIMULATION) by the e2e
surface `solana-pay` (`pnpm e2e --only solana-pay`).

A payment that fails says what happened:

| Rule | Exit | When |
|---|---|---|
| `insufficient_funds` | 4 | the wallet holds too little. `why` names the asset, the chain, what is needed and held, and the address to fund, and, when the policy names an allowance, what it lets the wallet move or why it cannot be drawn on. Nothing was signed |
| `no_payable_offer` | 4 | nothing the 402 offers is on a chain, asset or scheme this wallet pays (a 402 that asks for MPP only says so; an x402 version 1 challenge or a 402 it cannot read is this too, never an ok answer). A refusal the payee's relay answered is this too, and carries `peer`, `{ status, code, detail? }`: the relay's status, code and own sentence (cut to 300 characters, control characters replaced), the relay's words kept as data, as `body` is the payee's, never part of `why` and never a verdict |
| `token_program_unsupported` | 4 | `pay` only: what the 402 offers on Solana is an asset of Token-2022. x402 on Solana pays legacy SPL Token assets, not Token-2022. Answered before anything is built or signed |
| `payee_refused` | 4 | the payee refused the paid request. `why` carries its code, and `payment_ids` the payments the same `Idempotency-Key` re-sends; they stay counted until they provably never landed |
| `payee_unreachable` | 1 | the request or its paid retry got no answer, or its answer broke off while it was read. `why` says whether a payment was signed and sent first, and for one that was: its id (also under `payment_ids`), that it is counted against this wallet's limits and until when, and what a retry does. With the same `Idempotency-Key` a retry re-sends that same signed payment, not a new one (a new one is signed only if the payee refuses it outright); with none, a retry signs and sends a new payment, counted beside the first |
| `x402_origin_unlisted`, `destination_needs_owner` | 5 | an origin or recipient the policy does not list, outside what the operator's budget opens |
| `over_budget` | 7 | above the caps, or above `--max-price`. Over the USDC limits, `why` names every limit the payment is over, the settings and the policy file first (and who set a limit the file's `caps` do not write: the file's `budget` or the operator's environment), then the amount and each limit with what is left of the day. With no limit written there is none to be over. Over only the caller's own `--max-price`, it keeps the SDK's words |
| `assertion_mismatch` | 4 | a `send` whose amount and fee are above `--max-out` |
| `wallet_retired` | 3 | `--wallet` names a wallet rotated out, which pays nothing and sends nothing, and signs no token transfer of its own to anyone but its successor or a destination its owner listed. `successor` is the address to name instead. Nothing was signed |
| `usage` | 2 | the caller's own arguments, and only those |

### Paying from an owner's allowance

An owner who keeps USDC in its own wallet can let this wallet pay with up to N of it without
sending it any:

```sh
agentpay allowance request --owner <owner address> --amount 2   # prints the unsigned approve
# the owner signs and sends `transaction` in its own wallet, then, as the vault's user, at a terminal:
agentpay policy set allowance '{"owner":"…","mint":"…","token_account":"…"}'   # the answer's `allowance`
agentpay allowance show                                          # what it lets the wallet move now
```

`pay` draws on it only when the wallet's own USDC is short, for x402 `exact`, within the caps.
Only a transaction bound to an x402 quote draws on it: the same transfer handed to
`sign-transaction` without one is refused. The
payee's facilitator pays the fee, so the wallet needs no SOL. A draw beside a pinned program's
instruction, one whose fee payer is the allowance's owner, or one in another mint is refused.
`send` never draws on it. The owner takes it back with the Token program's `Revoke`, in its own
wallet. The next payment then signs nothing, and `pay` answers `insufficient_funds` naming the
allowance. The whole mode: [packages/wallet](../wallet/README.md#the-delegate-allowance-agentpaywalletallowance).

## Telemetry

Every run sends pseudonymous telemetry by default: one `cli.verb` event (the verb's name, never a
word of its arguments; its exit, the rule its answer named, and its time) and the `wallet.op` of
the wallet operation it ran (the chain, the rail, the asset and amount, who paid the fee, the
outcome, the timings and RPC calls by provider name, and the transaction id when one is known),
whatever the outcome: a refused, held, over-budget or expired operation carries what the request
or the policy check named (a `send` that did not go out, the asset, amount and fee payer it asked
for; a `pay`, the payment it chose before it reserved or signed). Both events are typed, and no typed field is a wallet
address; but a transaction id is public and names the wallet that paid, so an install id sent
beside it is linked to that wallet. Every field, why it is collected and what is
kept: [TELEMETRY.md](../../TELEMETRY.md).

- **The spool.** A run never touches the network, draws no id, reads no install id, and checks
  and searches nothing itself. After its stdout line it writes its events to one file under
  `<AGENTPAY_HOME>/telemetry/spool/` (0600, the directory 0700, beside the sealed vault) in a raw
  form: on the first line what only the run knows (the surface, the release, the runtime, the
  harness, the tier), then one event a line, its type, the time it was recorded in milliseconds
  and its fields as recorded. There they wait unchecked and unsearched until a flusher reads them
  and gives them their ids: the one this run starts, or the one already running for the home,
  which reads the spool four times a second until 2 s of reads find nothing new; inside a backoff,
  the one a run starts in a later 30 s slot. With no later command they wait, within the bounds
  below; nothing is sent unchecked or unsearched. The spool keeps at
  most 2,000 events, 2 MiB and a week of files; past any of these the oldest files go first. The
  flusher trims it on every run (a run that cannot start one trims it in its own 30 s slot), so
  between two trims it may pass these bounds by what the runs of those 30 s wrote, never by more.
- **The flusher.** Then, unless a flusher is already running for the home, and never from a
  flusher's own run, the run starts `agentpay telemetry flush` detached, hands it the home's
  flush lock and does not wait for it; the runs that come while it runs start none, and it sends
  their events as it finds them. After a failed post, until the backoff ends, a run starts one at
  most once in 30 s, which checks, searches and trims the spool and posts nothing. That is all a
  run does for telemetry, after its answer line: no network I/O, nothing waited on. The one
  exception: a run that `SIGTERM`, `SIGINT` or `SIGHUP` ends before its line writes its file then,
  its `cli.verb` naming the signal and no exit (an operation still in flight is not recorded),
  starts no flusher, and dies by that same signal; `SIGKILL`, which no process can
  catch, leaves nothing. A run that one of those three signals reaches while it is blocked in a
  wait on another process (reading `AGENTPAY_PASSPHRASE_FD` while the pipe's writer holds it open,
  waiting for the spend ledger's lock another process holds, or, in `signer install`, waiting on a
  system command) is ended at once and leaves nothing, telemetry on or off: nothing in the process
  can run while the wait blocks it, so for its length the run hands those signals back their
  default effect. With telemetry on, a signal that lands while the run is still busy with the work
  that leads straight into such a wait (from the last moment the run was free to handle a signal
  until the wait begins, which lasts as long as that work does, and for the spend ledger's lock
  includes the run's first try at the lock) is lost as the wait begins, and the run goes on. Writing its file typically costs it a few milliseconds, and the run that starts the flusher
  also pays for one process start. Before any post, and whatever the backoff says, the flusher completes each raw file: it
  reads the home's install id (the first flusher run of a home makes it), builds the envelope,
  gives the file one `invocation` and each event its `id` and time, and removes an optional field
  the table of fields refuses. It holds every event that waits unchecked to the table and searches
  it for the vault's keys (over a signer's socket, by the daemon's `scan`), removes from its file
  on disk each event that fails (the whole file when its envelope does), and writes the file
  marked (`….screened.ndjson`), in the form it is posted in. The operator's own key
  (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`), which the flusher is never given, it searches
  for by the fingerprints a run on that key leaves beside the vault before it spools:
  `<AGENTPAY_HOME>/wallets/env-key.<id>.json` (0600), written once per key, never over one that is
  there, and only with telemetry on (off or `log`, none is made). It holds the key's address and
  the HMAC-SHA256s of the whole key under a random key stored with them, the one-way form a vault
  file keeps its key's fingerprints in: never the key, nor anything it can be turned back into.
  Only a marked file is ever posted, and
  its ids are made once, so a post tried again carries the same ones. When the keys cannot be had (the vault cannot be read, the scan is refused or late),
  nothing is marked or sent: the files wait for a later run, and the flusher backs off. Outside a
  backoff it posts to `https://telemetry.agentpay.gg/v1/telemetry` (or the origin
  `AGENTPAY_TELEMETRY_ENDPOINT` names) under a lock, 5 s a post (when the ingest cannot be reached,
  events wait in the spool: [TELEMETRY.md](../../TELEMETRY.md#when-the-ingest-does-not-answer)). After a failure it waits a minute,
  doubling with each failure in a row up to 6 h; a longer `Retry-After` is honoured up to the same
  6 h. What it could not send stays.
  It is started with only the variables it needs (the home, the telemetry switch and endpoint, the
  signer's socket, `PATH` and, on Windows, `SystemRoot`, the proxy and certificate settings Node
  reads, and agentpay's own end-to-end test markers) and only the Node flags that decide how its
  entry loads: never an unlock variable, a key, a passphrase, a budget, an RPC setting,
  `NODE_OPTIONS` or a debugger flag.
- **The two verbs.** `telemetry status` answers
  `{ ok, mode, endpoint, install, spool: { files, events, bytes, oldest_at, other_release: { files,
  events } }, last_flush_at, next_attempt_at, failures }`, every time an ISO 8601 UTC string or
  null; `endpoint` is null when `AGENTPAY_TELEMETRY_ENDPOINT` is not an http(s) origin, and
  `install` is null when none was made (a home's first flush makes it; reading it makes none).
  `other_release` counts the spool files another agentpay release wrote on this home, which this
  one leaves untouched for that release's own sender. `telemetry flush` answers
  `{ ok, mode, posted, dropped, kept, batches, next_attempt_at, other_release }`, `other_release`
  the events in such files, never counted in `kept`; after a failed post it posts
  nothing until `next_attempt_at`, which `telemetry status` shows, typed by hand or not, and it
  still completes, checks and searches what is in the spool. Neither takes a flag, and
  neither records anything itself; nor does `signerd`, which reports for itself. `wallet rotate`,
  `policy set`, `policy payout add|remove`, `rails remove`, `allowance request|show` and
  `signer install` do not run a wallet operation, so they record only their `cli.verb`.
- **See it, or turn it off.** `AGENTPAY_TELEMETRY=log` prints each event on standard error after
  the answer line, checked and searched in the run first (a vault that cannot be read prints
  nothing), and spools nothing. `AGENTPAY_TELEMETRY=0` (or `false`, `off`, `no`) records
  nothing, makes no install id, and removes `telemetry/` under the home. In every mode, and with
  the endpoint down, a run's stdout line and exit code are the same.
- **Over a signer's socket.** The vault is the signer's user's, so this side cannot read its key
  fingerprints: the `cli.verb` is spooled with the tier `separate-principal`, and the flusher sends
  each waiting file's text through the daemon's `scan` before it marks it. An event holding a key
  the daemon finds is removed from the file; a scan that does not answer marks and sends nothing,
  keeps the spool and backs off. The `wallet.op` is the daemon's to report, under its own install
  id.

## One file: `agentpay.mjs`

The same CLI as one ESM file with every dependency inlined, for an agent that has `node` and
nothing else: no `npm install`, no `node_modules`.

```sh
node scripts/build-cli-single.mjs
# packages/cli/dist-single/agentpay.mjs, and agentpay.mjs.sha256 beside it
node packages/cli/dist-single/agentpay.mjs address
```

The script bundles `packages/cli/src/bin.ts` from the workspace sources (no package build first).
The file starts `#!/usr/bin/env node` and imports only node builtins. Two optional modules are left
out:

- `@napi-rs/keyring`, the native OS keychain. Without it the wallet seals with the file tier
  (`<AGENTPAY_HOME>/unlock`) and says `"tier":"encrypted-file"`.
- `@coinbase/cdp-sdk`, the SDK's optional peer, which no CLI verb reaches.

The `.sha256` file is one `sha256sum` line (`<hex>  agentpay.mjs`). The build is reproducible: the
same tree gives the same bytes, so anyone can rebuild the file from the same commit and compare
hashes. The script also copies the installer an api serves beside the file
([below](#from-a-server-in-one-line)), `packages/cli/installer/install.mjs`, as `install.mjs`
with its own `install.mjs.sha256`. `--out-dir DIR` writes the four files elsewhere. None is
committed (`dist-single/` is ignored).

### Fetch, verify, install

There is no published package. agentpay.gg has served the built file and its installer under
`/install/` since 2026-11-28, so the one line [below](#from-a-server-in-one-line) with
`https://agentpay.gg` as the origin installs it. Or build the file from this repository, as the
section above shows, or serve it from an `apps/api` you run ([below](#serving-it-appsapi)).
Make.fun's provider finds the wallet as a program named `agentpay` on `PATH`, or at
`~/.local/bin/agentpay` (or the command `MAKEFUN_SIGNER` names, below). So the file is installed
as `agentpay.mjs` with a link `agentpay` to it, in the directory `node` runs from:

```sh
d="$(dirname "$(command -v node)")"   # not writable by you, or a version manager's: ~/.local/bin
install -m 755 packages/cli/dist-single/agentpay.mjs "$d/agentpay.mjs" && ln -sf agentpay.mjs "$d/agentpay"
agentpay --version
# Then ONE of these two:
agentpay wallet new --chain solana          # no key yet
agentpay wallet import --file <keypair>     # a key already: import it instead of wallet new
```

The two paths are apart for the reason [above](#from-this-repo): an import is put in use only when
no Solana wallet is in use yet. With one already in use, `agentpay wallet use <name or address>`
picks the imported wallet, or a caller names it with `--wallet`.

Why a link: Node reads the link's target, and its `.mjs` ending makes the file an ES module on
every Node 22. A file named `agentpay` with no ending is read as CommonJS by Node 22.0 to 22.6,
which stop at `SyntaxError: Cannot use import statement outside a module`.

#### From a server, in one line

An api that serves the file also serves an installer beside it, `/install/install.mjs`. The one
line fetches the installer with Node's own `fetch` and runs it, handing it the origin it came from:

```sh
node -e "o='https://api.example.com';fetch(o+'/install/install.mjs').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o)).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})"
```

Put the origin of the api you use in place of `https://api.example.com` (`https://agentpay.gg`
for agentpay's own). The line is 320
characters as shown, so an origin of up to 103 characters keeps it within 400. It has no backtick,
`$` or `!`, so dash, busybox ash, bash and zsh hand it to `node` as it is. When it fails it prints
one line beginning `agentpay install failed:` that says why. Node's `fetch` says only `fetch
failed` and keeps the reason (a refused connection, a name that does not resolve, a certificate
it does not trust) in the error's `cause`, so the line prints the cause's message, else its code
(a name whose every address refused has only a code, such as `ECONNREFUSED`), else the error. It needs Node 22 and nothing else: no
curl or wget (a clean `node:22-slim` image has neither), no `sha256sum` or `shasum`, no package
manager and no sudo.
What the install does is in the installer, which has its own tests, so it can change without the
line changing.

The installer:

1. **Fetches and checks.** It fetches `/install/agentpay.mjs` and `/install/agentpay.mjs.sha256`
   from that origin as bytes and checks the file's sha256 against the checksum. On a mismatch, an
   answer other than 200 or a network error it stops before anything is written.
2. **Chooses the directory.** The first `PATH` directory holding `node` (where the calling shell
   finds it), when this user can write there and it is not a version manager's own directory.
   That directory is on the `PATH` of every shell that can run the file, a non-login one included,
   since the file's `#!/usr/bin/env node` needs `node` found there. A version manager's own
   directory is a `shims` directory (mise, asdf, nodenv), whose reshim removes files it did not
   make; or the Node install a shim or a per-shell link runs (mise's and asdf's `installs/`,
   nodenv's `versions/`, Volta's `tools/`, fnm's `fnm_multishells/`), which the calling shell
   never has on its `PATH`. Otherwise it chooses `~/.local/bin`, made if missing: for a user who
   is not root and whose `node` is the system's, or whose `node` is a shim. An `agentpay` already
   beside `node` that is not an earlier install of its own (a link `agentpay` to the
   `agentpay.mjs` beside it) is another program's, such as the command of another npm package of
   that name: the installer never replaces or removes it, installs in `~/.local/bin` instead, and
   names that file and the full path of its own install in its last lines. When `node` itself
   runs from `~/.local/bin` there is no other place, and it stops there, changing nothing. In
   `~/.local/bin` it stops the same way at a link `agentpay` to anything but the `agentpay.mjs`
   beside it (another program's, such as an npm package's command under a prefix of `~/.local`),
   or a directory of that name. A plain file there is replaced.
3. **Installs.** It writes the file under a temporary name and checks the bytes on disk. It checks
   that the file answers `--version` with this `node`. Then it puts `agentpay.mjs` and the link
   `agentpay` in place, replacing an earlier install. In `~/.local/bin` that includes a plain file
   named `agentpay`, as the from-repo steps above leave; beside `node` it is only its own earlier
   link and file.
4. **Checks the installed program, and says what a shell will find.** It runs the installed
   `agentpay --version`, then looks `agentpay` up along `PATH` as a shell does: the first runnable
   file of that name. If that is this install (the same file once links are followed), it says a
   shell finds it by name. If it is another program (an older install elsewhere, or someone
   else's program of that name), it names that file, says it is not this install, and gives the
   full path to run this one by; Make.fun's `makefun`, which looks on `PATH` first, would find the
   other one too. If none is found, it gives the full path (`~/.local/bin/agentpay` after the
   fallback, where Make.fun's `makefun` finds it by itself). It edits no shell profile and
   removes no other program.
5. **Exits.** It exits 0 only when the program is installed, checked and has answered, whatever a
   shell finds by name. Otherwise it prints one line beginning `agentpay install failed:` on
   standard error and exits 1. It leaves no new file behind, and an earlier install as it was.

Windows is not covered yet: the installer says so, names the file to fetch and check and how to run
it with `node`, and exits 1.

A checksum fetched from the same host proves the download is whole, not that the host is honest.
For that, hand the installer the hash of the file you built (its `agentpay.mjs.sha256`) as
`main`'s second argument. It then fetches the copy stored under that hash and checks it against
that hash alone:

```sh
node -e "o='https://api.example.com';fetch(o+'/install/install.mjs').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o,'<sha256 of the file you built>')).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})"
```

The pin guards the program file and nothing else: the hash is that file's, not the installer's.
The installer itself comes from that host either way, as the host serves it that day, and it is
the installer that checks the file against the pin: a host that changed the installer could skip
that check. To trust no host, fetch the file pinned by
hand, check it, and install it as the first block above shows.

A pinned line works only while the host serves that release. The api holds one build, the one it
serves now: once it serves a newer release, `/install/<the old hash>/agentpay.mjs` answers 404
(`this server holds agentpay.mjs <its hash> only`), and the installer stops with `agentpay install
failed: <that url> answered 404. Nothing was installed.` Pin the new release's hash, or use the
line without a pin.

The other way, with the file neither on `PATH` nor at `~/.local/bin/agentpay`: point Make.fun's
provider at the file with `MAKEFUN_SIGNER='["node","/path/agentpay.mjs"]'`.

### Serving it (`apps/api`)

With `AGENTPAY_INSTALL_SERVE=on` (default off; the words of `envSwitch`) and the built file present
in `AGENTPAY_INSTALL_DIR` (default the repo's `packages/cli/dist-single/`; the api's image builds
the files into `/app/install` and sets the variable to it), the api answers:

| path | body | `cache-control` |
|---|---|---|
| `GET /install/agentpay.mjs` | the file, `text/javascript` | `public, no-cache` (ETag is the hash; unchanged answers 304) |
| `GET /install/agentpay.mjs.sha256` | `<hex>  agentpay.mjs` | `public, no-cache` (same ETag) |
| `GET /install/<hex>/agentpay.mjs` | the file, for its own hash only (any other is 404) | `public, max-age=31536000, immutable` |
| `GET /install/install.mjs` | the installer, `text/javascript` | `public, no-cache` (ETag its hash) |
| `GET /install/install.mjs.sha256` | `<hex>  install.mjs` | `public, no-cache` |
| `GET /install/<hex>/install.mjs` | the installer, for its own hash only | `public, max-age=31536000, immutable` |

The installer's paths exist when the build put `install.mjs` beside the file. Both files are read
once at boot. If a `.sha256` the build wrote beside either names a different hash, the api refuses
to boot rather than hand out a checksum the file does not match. With the switch off or no file,
none of these paths exists.
