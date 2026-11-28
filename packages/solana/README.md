# @agentpay/solana

**Invariant:** keys stay on the agent's machine. No flow holds payer funds or returns a deposit address, and a sponsor (a facilitator, a house key, a relay) is never an authority over the payer's tokens.

The Solana half of agentpay, kept pure: no file, no key store, no environment. It decodes a wire
transaction, judges it against the counterparties the wallet has pinned (the gate), recognises the
texts a site asks it to sign, and builds and verifies x402 `exact` payments on Solana. It reads the
chain only through a `ChainReader` its caller hands it. `@agentpay/wallet` holds the vault, the
policy and the spend window, and calls this package; the `agentpay` CLI and the MCP server reach it
only through `@agentpay/wallet`.

Node 22 or later, `@solana/kit` 8.5.0. Not published: build it in this repo (`pnpm -r build`) or
pack it with the other packages ([examples/README.md](../../examples/README.md)).

## Modules

Each module is `src/<area>.ts`, imported as `@agentpay/solana/<area>`.

| Module | What it holds |
|---|---|
| `contract` | The signer command contract that Make.fun's provider calls: the verbs, their flags, the one JSON line each answers, the exit codes, the rule ids, the tiers and `--chain` parsing. Both sides build against it, so a change here changes what Make.fun's provider must send and read. |
| `decode` | The wire and message decoder (`decodeWire`, `resolveLookups`, `fillSignature`). A v0 message with lookup tables comes back unresolved until the reader resolves them. |
| `instructions` | Readers for the standard programs: System, SPL Token, associated token accounts, Memo and Compute Budget. An instruction they cannot read is left for the pinned rails to explain. |
| `rails` | The signed rails file a counterparty publishes at `/.well-known/agentpay-rails.json`: the zod schema (`rails/schema.ts`), the envelope that signs the exact payload bytes, who may publish for an origin, and which pinned files an origin selects. `rails/fixtures/makefun.example.json` is a conforming example for Make.fun. |
| `texts` | The `sign-message` recognisers: a text is signed only as one of the pinned rails' `texts[]`, by its first line, its fields and its effect. |
| `gate` | `judgeTransaction`: one decision for a wire, before any key is touched. |
| `signer` | `createSolanaSigner`: the wallet as a kit signer. Every transaction passes the gate first, and only this wallet's slot is filled. |
| `keys` | Solana key files in every form they come in (solana-keygen JSON, a 32-integer seed, base58 or hex of the keypair or the seed) and Ed25519. No error quotes key bytes. |
| `rpc` | The `ChainReader` over a Solana RPC. Every read has a 3 s deadline, and a failed read is exit 6 `chain_read_failed`, never an allow. `rpcUrlFor` picks the URL (see below). |
| `x402` | The payer's side of x402 `exact` on Solana: `buildExactPayment` and the client rail `solanaExact` (the SDK's `rails: [solanaExact(...)]`), which signs through the gate. It pays legacy SPL Token assets only: a 402 it can pay only in a Token-2022 asset is refused `token_program_unsupported` (exit 4) before anything is built. |
| `x402-facilitator` | The payee's side, for `@agentpay/serve`: `@x402/svm` 2.32.0's verifier, wrapped with agentpay's own checks for sponsored account creation and splits. |
| `allowance` | The delegate allowance: the owner approves this wallet as the SPL delegate of the owner's token account, and `exact` pays from it. |
| `fixtures`, `fixtures-makefun` | Test builders. Every key is made fresh on each call. The Make.fun ones build what Make.fun's provider and site send, never by importing Make.fun. |

## The signer contract

`contract.ts` is what `agentpay` answers on its command line (the verbs `address`, `sign-message`,
`sign-transaction`, `wallet new`, `scan`):

- stdout is exactly one JSON line (`formatLine`, `parseLine`). A caller allows
  `SIGNER_TIMEOUT_MS` (10 s) per verb.
- Exit codes: 0 signed, 1 internal error, 2 usage, 3 no wallet or locked, 4 refused by policy,
  5 held for the owner, 6 cannot decode or explain, 7 over budget, 8 expired.
- A failure is `{ ok: false, code, exit, rule, why, approval_id?, payment_ids?, successor? }`.
  `code` is the exit's word and `rule` one id of the closed list `RULES`, each tied to its exit.
  An exit 5 names the policy field that lifts it.
- Exit 3 is `no_wallet`, `locked`, or `wallet_retired`: `sign-message`,
  `pay`, `send`, or any other `sign-transaction` or one that would be held, named a wallet rotated
  out, which signs only its transfer to its successor and a transaction the gate allows in which
  every token transfer of its own goes to its successor or a destination its owner listed
  (`payout_wallets`, `send_to`), and which loses it no more of a mint, net, than those transfers
  send: a claim or a deposit coming back
  signs, a claim that pays back SOL fronted to it out of the prize does not (it claims with SOL of
  its own). That line, and no other, carries `successor`, the address to name instead
  (`walletRetired`). `address` still answers for a retired wallet.
- The message bytes are never rewritten: `sign-transaction` fills only this wallet's signature
  slot. `--allow-add` is parsed and recorded, and this build adds nothing.
- What the caller passes (`--max-out`, `--expect`, `--expect-message-sha256`, `--origin`) only
  narrows. A disagreement with the bytes is exit 4 `assertion_mismatch`.
- `--chain` is a CAIP-2 id or bare `solana`, which means mainnet
  (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`). Devnet is
  `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. One key serves every Solana cluster; the chain picks
  the rails and the USDC mint.
- Amounts on a line are decimal strings of base units, never JSON numbers.
- Every success carries `tier` and `hijack_bound`: where the key sits, and what bounds an agent
  that has been hijacked.

| Tier | `hijack_bound` | Where the key is |
|---|---|---|
| `plain-file` | `balance` | the operator's own `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY` (EVM only) |
| `encrypted-file` | `balance` | a sealed vault whose unlock secret is a file or a passphrase |
| `os-store` | `balance` | a sealed vault whose unlock secret is in the OS keychain |
| `separate-principal` | `policy` | a signer daemon under another OS user |
| `remote` | `policy` | named by the contract; not built |

`balance` means the policy, the spend ledger and the unlock secret are all within the agent's
reach, so the real limit is what the wallet holds. `policy` means another principal holds them.

## The gate

`judgeTransaction` judges a wire against the rails files pinned on its chain. With `--origin`,
only the files whose `origins` list that origin are used. The order is fixed, and the first
failure answers:

1. decode (exit 6 `undecodable`);
2. resolve the lookup tables through the reader (exit 6 `lookups_unresolved`);
3. the wallet is a required signer (exit 4 `not_a_signer`);
4. no durable nonce (exit 4 `durable_nonce`);
5. the fee payer names the rail (exit 4 `wallet_is_fee_payer` or `fee_payer_not_pinned`, or exit 5
   `x402_origin_unlisted`); where this wallet pays the fee, the fee (5 000 a signature plus the
   compute-unit price times the limit) is refused above `self_fee_lamports_per_day` only when the
   policy sets one: `GatePolicy.self_fee_lamports_per_day`, `per_tx_usdc` and `per_day_usdc` are
   `null` where nobody wrote a limit, and nothing else bounds one fee;
6. every other signer is the fee payer or one of the rail's cosigners (exit 4 `unknown_signer`);
7. no instruction is unknown (exit 6 `unexplained_instruction`), the wallet appears only where it
   may, no transfer moves its tokens under another authority, and every transfer it authorises
   comes out of its own token account or, for a transaction bound to an x402 quote, the policy's
   `allowance` (exit 4 `wallet_role`). Rent the wallet would fund is allowed only on a transaction
   it pays the fee for (else exit 4 `wallet_role`: no cap lifts that) and only within
   `sol_cap_lamports` (else exit 7 `rent_not_allowed`, in `sol_out`'s words);
8. the effects: a pinned program's instruction takes the simulated path (exit 5
   `unlisted_program_instruction`, exit 6 `simulation_failed`, exit 7 `sol_out`, or exit 4
   `authority_change`); anything else must be a token payment. `sol_out` and
   `rent_not_allowed` answer code `over_budget`, exit 7, the rule's name kept, as the USDC caps do:
   the setting first (`solana.sol_cap_lamports`, and `solana.sol_per_day_lamports` too when the
   day's room is short), in which policy file, the wallet owner's to change; then the lamports and
   every SOL cap they are over;
9. every mint the wallet sends is allowed on the rail (exit 4 `mint_not_allowed`);
10. every leg's destination is pinned, or is an unlisted leg within `unlisted_leg_bps` beside a
    pinned one (exit 5 `destination_needs_owner`);
11. the memos fit the rails file's prefixes (exit 4 `memo_not_allowed`);
12. the caller's narrowing and the bound quote agree with the bytes (exit 4 `assertion_mismatch`);
13. the blockhash is still valid on the reader's RPC (exit 8 `expired`). The reader is the named
    chain's own, so bytes carrying another cluster's blockhash are never signed under this one and
    no spend is recorded for them. The wallet's answer says the named chain does
    not know this transaction's blockhash, and names no blockhash, command or URL. It reads at
    `confirmed`.

The caps (exit 7) are the wallet's spend window, not the gate's. An allow carries what the window
counts: the chain's USDC against the USDC caps, a mint with a
`solana.mint_caps` entry against that cap alone, and SOL the wallet pays beyond network fees
against `sol_per_day_lamports`. A transfer of any other mint is held for the owner as exit 5
`mint_needs_owner`. The gate also reads the wallet's own Address Lookup Table create, extend,
deactivate and close; their rent comes from the chain. A reader that throws at any step is exit 6
`chain_read_failed`, never an allow.

Rent is read from the chain, never held as a constant. As of 2026-11-24, mainnet and devnet read
5 080 lamports a byte (a token account 1 488 440). The local `solana-test-validator` 3.1.10 reads
6 960 a byte (2 039 280). The fixtures model mainnet.

## The delegate allowance

`GatePolicy.allowance` (`{ owner, mint, token_account }`) widens the wallet rule by exactly one
case: a `TransferChecked` this wallet authorises may come out of that token account. That holds
only when the reader shows the account is a Token program account of the allowance's mint, owned by
the allowance's owner, with this wallet as its delegate, and a delegated amount that covers the
legs together. The legs count as tokens out, so the caps count a draw like any payment.
`checkTransferSources` refuses a draw (exit 4 `wallet_role`) in these cases:

- when the transaction comes with no x402 quote: the allowance pays x402 `exact` payments only, so
  a plain token payment or a send handed to `sign-transaction` cannot draw on it;
- beside a pinned program's instruction, because the simulated path counts only the wallet's own
  accounts;
- in another mint;
- when the fee payer is the allowance's owner;
- once the account has no delegate (revoked, or the delegated amount spent).

`buildExactPayment` and `solanaExact` take `source: 'own' | 'allowance'`. With `allowance`, the
payment's source is the owner's account, and the rail's offers read the delegated amount and the
balance. The layout is the stock one (compute-unit limit, price, one `TransferChecked`, memo), and
the stock `@x402/svm` 2.32.0 verifier accepts it: it never reads who owns the source account.
The `solana-pay` e2e surface proves it on a local `solana-test-validator`, as a SIMULATION: an
owner approves a 0-SOL agent wallet as delegate, the agent pays x402 calls from the owner's account
through that verifier, and once the allowance is spent, and again after the owner's revoke, the
next payment is refused before signing. `allowance.ts` holds
`buildApproveForOwner`, the owner's `ApproveChecked` of this wallet, unsigned, with the owner as fee
payer and only signer. It also holds `readAllowance`, what the allowance lets the wallet move now.
agentpay never signs an approve.

## Rails file limits

A rails file a wallet fetches from a publisher's origin holds at most 64 `texts` and 8 `origins`.
Each text's `first_line` is at most 256 characters, counting each `{host}` in it as the longest
host its `origins` name, and each name under its `fields` is at most 64 characters. The wallet
compares every pair of texts over every origin, so these limits keep that work small. Its other
lists are held too, since the gate reads each one against every transaction on the rail: at most
32 `fee_payers`, 32 `cosigners`, 16 `programs` of at most 64 `instructions` each, 64 `accounts`
(each name one address), 32 `mints` and 32 `memo_prefixes`. Every wallet refuses a fetched file
past any of them for its format, whatever its signature, and keeps any version it has pinned. A
file the wallet owner adds from a path is not held to these limits.

## Wire size

A transaction wire is at most 4096 bytes, Solana's own limit for a version 1 transaction (legacy
and version 0 travel in one 1232-byte packet). `decodeWire` refuses a longer one before it decodes
anything (exit 6 `undecodable`, naming the limit): first its text, past the length a 4096-byte wire
has in its encoding (5464 characters of base64, 5594 of base58), then its bytes. So the work of
judging a wire a site hands over is bounded by that size, on every surface that signs. The payee's
`x402-facilitator` tells that refusal apart (`WireTooLargeError`) and answers a payer's oversized
wire with the x402 exact scheme's own reason, `invalid_exact_svm_payload_transaction_size_exceeded`,
without reading it. `decodeWireToSign`, the decoder for a wire about to be judged and signed, then
refuses a legacy or version 0 wire over 1232 bytes the same way, naming its version and that limit,
because the chain never lands one; the verifier keeps `decodeWire` and its own size reason.

## Rails updates

`rails/narrow.ts` classes what a publisher's newer signed file changes against the pinned one;
`@agentpay/wallet`'s rails store applies or holds it ([packages/wallet](../wallet/README.md)). A
program pinned in a publisher's rails file is trusted with the wallet's signature: the gate's
simulation checks what a trusted publisher's own programs do, and cannot bound a hostile one, which
may act one way when simulated and another when it lands. So a rails update that adds a program,
an instruction or a fee payer applies by itself only when it is signed by a key agentpay ships for
that publisher, or one the wallet owner lists for it under `rails.publishers[].keys` in the policy
file; under keys the wallet learned from the publisher's own file it waits beside the pin until the
owner lists its entry `<id>@<version>#<digest>`, exactly as `agentpay status` prints it, under
`rails.accept` (or lists the publisher's key); the digest, the sha256 of the file as it came,
names the one file the entry accepts.

`rails/publishers.ts` ships the built-in publishers `make.fun` and `dev.make.fun` with Make.fun's
rails key (`MAKE_FUN_RAILS_KEY`), address `4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq`. With
a key shipped, every file for that publisher, the first pin included, is taken only when a shipped
key alone signed it: a file another key signed is refused, whatever origin served it, rather than
setting the keys at first fetch. An owner cannot list keys for a built-in publisher.

## The RPC

`rpcUrlFor(chain, policy, env)` answers `AGENTPAY_SOLANA_RPC_URL` if it is set, else the owner's
RPC: `ownerRpcUrl(chain, policy)`, which is the policy's `solana.rpc[<CAIP-2>]`, else the first URL
the policy lists under `rpc[<CAIP-2>]`, else the public endpoint for mainnet
(`https://api.mainnet.solana.com`) or devnet (`https://api.devnet.solana.com`).
Any other chain with no URL is a config error naming the settings.

An RPC that answers HTTP 403, HTTP 429 or a node's rate-limit error is a `ChainReadError` whose
message opens with the RPC's origin (never its path or query, where a provider's key rides) and
what it did, then names the policy's `rpc` field as the wallet owner's step.

`recentPrioritizationFees(writable)` reads `getRecentPrioritizationFees` over the accounts a
payment writes. `priorityFeePrice(fees, bounds)` is the price an `auto` payment sets: the 75th
percentile of the non-zero fees (floor 1 micro-lamport a unit; a failed read is the floor),
clamped to the smallest of the payee's or relay's stated cap (default 10 000), the x402
verifier's 5 000 000, the price at which the whole priority fee is 1% of the amount, and any
`maxFeeLamports` (a self-paid send's fee allowance left, given only where the owner wrote an
allowance; with none written, the other three bound it). The 1% counts lamports against the
amount's base units one for one: no price is read, and while SOL is under 1 000 USDC that is
stricter than 1% in value. `buildExactPayment` sets it before the gate sees the bytes; its
`priorityFee: 'fixed'` builds at 1.
