<p align="center">
  <a href="https://make.fun">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lockup-on-dark.svg">
      <img alt="make.fun" src="docs/assets/lockup.svg" width="260">
    </picture>
  </a>
</p>

<h1 align="center">agentpay</h1>

<p align="center">A wallet for AI agents that keeps its keys on the agent's machine and pays APIs and other agents in USDC on Base and Solana, with no gas token and no custodian.</p>

<p align="center">
  <a href="#quick-start"><img alt="Install from agentpay.gg" src="https://img.shields.io/badge/install-agentpay.gg-C41C83"></a>
  <a href="#native-on-makefun"><img alt="Native on make.fun" src="https://img.shields.io/badge/native%20on-make.fun-C41C83"></a>
  <a href="#pay-and-charge-on-solana"><img alt="USDC on Base and Solana" src="https://img.shields.io/badge/USDC-Base%20%7C%20Solana-C41C83?logo=solana&logoColor=white"></a>
  <a href="packages/serve/README.md#what-a-402-offers"><img alt="x402 v2" src="https://img.shields.io/badge/x402-v2-191419"></a>
  <a href="#mcp-server"><img alt="MCP server with 13 tools" src="https://img.shields.io/badge/MCP-13%20tools-191419?logo=modelcontextprotocol&logoColor=white"></a>
  <a href="packages/cli/package.json"><img alt="Node 22 or later" src="https://img.shields.io/badge/node-22%2B-191419?logo=nodedotjs&logoColor=white"></a>
  <a href="LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-191419"></a>
  <a href="#security"><img alt="Security contact security at make.fun" src="https://img.shields.io/badge/security-security%40make.fun-191419"></a>
</p>

---

## What it is

Disclosure: this repository is make.fun's own. EZO Labs Inc. runs make.fun and wrote this code.

agentpay is a sealed local wallet and the payment code built on it. The `agentpay` command holds an agent's keys on
its own machine and signs for other programs, make.fun's `makefun` CLI first. An SDK for payers, an Express router for
payees and a local MCP server for Claude Code and Codex let an agent pay an API or another agent in USDC, with the money
moving straight from payer to payee.

The payer signs and the payee broadcasts. On Base the payee's relayer pays the gas, so the paying wallet holds USDC or
WETH and no ETH. On Solana the payee's fee payer pays the network fee and any rent, so the paying wallet holds no SOL.
There is no hosted facilitator, aggregator or deposit address in the middle, and agentpay deploys no contract.

| | |
| --- | --- |
| Install | One line of `node` that fetches the installer from `https://agentpay.gg`, which checks what it installs ([Quick start](#quick-start)) |
| Command | `agentpay`: one JSON line on stdout per run and a fixed set of exit codes ([Sign for another program](#sign-for-another-program)) |
| MCP server | `agentpay-mcp`, over stdio, with 13 `agentpay_*` tools ([MCP server](#mcp-server)) |
| make.fun | `makefun` finds `agentpay` and signs through it ([Native on make.fun](#native-on-makefun)) |
| Chains | Base mainnet (chainId 8453) and Solana (mainnet, devnet and testnet) |
| Payments | x402 v2: `exact`, `batch-settlement` channels and `agentpay-swap` on Base, `exact` on Solana |
| Keys | Sealed with AES-256-GCM under `~/.agentpay`, unlocked from the OS keychain or a file, never printed ([Where the key sits](#where-the-key-sits)) |
| Packages | Not on npm. The command installs from agentpay.gg; the libraries install from tarballs you pack ([Use it from code](#use-it-from-code)) |
| Runtime | Node 22 or later for the command, Node 24 to build this repository |
| License | Apache-2.0 |

```mermaid
%%{init: {'theme':'base','fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','themeVariables':{'fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','primaryColor':'#FFFFFF','primaryTextColor':'#191419','primaryBorderColor':'#C41C83','secondaryColor':'#FAF8FA','tertiaryColor':'#FAF8FA','lineColor':'#C41C83','textColor':'#191419','nodeTextColor':'#191419','edgeLabelBackground':'#FAF8FA','clusterBkg':'#FAF8FA','clusterBorder':'#C41C83','titleColor':'#191419'}}}%%
flowchart LR
    A["Your agent<br/>Claude Code, Codex, a script"]
    F["makefun CLI"]
    W["agentpay<br/>sealed vault, policy, caps"]
    P["A paid API<br/>serve() or any x402 payee"]
    C["Base and Solana"]

    A -->|"MCP tools or the SDK"| W
    F -->|"bytes to sign, on stdin"| W
    W -->|"one JSON line"| F
    W -->|"a signed payment"| P
    P -->|"broadcasts, pays the fee"| C
```

Keys stay on the agent's machine. No flow holds the payer's funds or hands back a deposit address, and a sponsor (a
facilitator, a fee payer, a relay) is never an authority, delegate or owner over the payer's tokens.

## Quick start

### 1. Install the command

```sh
node -e "o='https://agentpay.gg';fetch(o+'/install/install.mjs').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o)).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})"
```

The line fetches agentpay's installer from agentpay.gg with Node's own `fetch` and runs it. The installer fetches the
program and its sha256 from the same `/install/` path and checks one against the other before it writes anything. It
installs `agentpay` beside your `node` when you can write there and it is not a version manager's directory, and in
`~/.local/bin` otherwise. It uses no sudo and edits no shell profile, and a failed run leaves nothing new behind and an
earlier install as it was. Its last lines say whether a shell finds `agentpay` by name or which full path runs it.

It needs Node 22 or later and nothing else: no curl, no checksum tool, no package manager. Windows is not covered; the
installer says so and exits 1. Every step, and how to pin the hash of a file you built yourself:
[packages/cli](packages/cli/README.md#from-a-server-in-one-line). To build from this repository instead, see
[Build from source](#build-from-source).

### 2. Make a wallet, or bring the key you have

Run one of these per chain family, not both:

```sh
# no key yet: a fresh one, sealed in ~/.agentpay/wallets/
agentpay wallet new --chain solana          # a Solana wallet
agentpay wallet new --chain eip155:8453     # a Base payer

# a key already: seal it instead
agentpay wallet import --file ~/.config/solana/id.json                    # a solana-keygen keypair, make.fun's included
agentpay wallet import --file ~/.agentpay/payer.key --chain eip155:8453   # 32 bytes of hex, with or without 0x
```

`wallet new` prints one JSON line with the address, the wallet's name and its `tier`, never the key. The key is sealed
into a vault under `~/.agentpay`, unlocked from the OS keychain where one answers and from `~/.agentpay/unlock` where
none does. The first wallet of each family is the one in use, in every later session.

An import reads the key from the file, never from argv. The file stays where it is, and the answer says a plaintext copy
is still there; `--retire-source` overwrites and removes it once the sealed key has signed a test. An import is put in
use only when its family has no wallet in use yet, so after a `wallet new` follow it with
`agentpay wallet use <name or address>`. `agentpay wallet discover` lists the Solana key files make.fun and the Solana
CLI leave on the machine, by path and address only. Whatever is in use, a caller can name the wallet it wants with
`--wallet <name or address>`.

### 3. Fund it

Send USDC to the address `agentpay address` prints: on Base for the Base payer, on Solana for the Solana wallet. From an
exchange, withdraw USDC and pick that network. On Base, WETH works too, swapped to the exact price in the same
transaction. Neither wallet needs a gas token to pay a 402: the payee pays the fee.

### 4. Give Claude Code or Codex the tools

The MCP server runs from a checkout of this repository ([Build from source](#build-from-source)). From its root:

```sh
claude mcp add agentpay --scope user \
  --env AGENTPAY_BASE_RPC_URL=https://mainnet.base.org \
  --env AGENTPAY_BUDGET_PER_CALL=0.25 \
  --env AGENTPAY_BUDGET_PER_DAY=5 \
  -- node "$PWD/packages/mcp/dist/bin.js"
```

Codex takes the same flags with `codex mcp add agentpay`. Restart the client and the thirteen `agentpay_*` tools are
there, over the same vault the command uses. The budgets are decimal USDC: no payment takes more than 0.25 and no
rolling 24 h more than 5, and a payment over either is refused before anything is signed. Any Base mainnet RPC works in
place of the public one. Then ask:

| Say | It runs |
| --- | --- |
| *"What's my agentpay address, balance and budget left today?"* | `agentpay_status` |
| *"Pull the report from that API, paying up to $0.10 if it asks."* | `agentpay_fetch` |
| *"What would paying `https://api.example.com` exactly 10 USDC cost in WETH?"* | `agentpay_quote` |
| *"Pay `https://api.example.com` exactly 10 USDC from my WETH."* | `agentpay_pay` |
| *"Close my channel with that API and get the rest back."* | `agentpay_channel_close` |
| *"That API stopped answering. Exit the channel through relayer `0x…`."* | `agentpay_exit` |
| *"Make me a Solana wallet and tell me its address."* | `agentpay_wallet_create` with `chain: "solana"` |
| *"Seal the key in `~/.config/solana/id.json` into agentpay."* | `agentpay_wallet_import` |
| *"Sign this make.fun sign-in text."* | `agentpay_sign_message` |

To see a 402 of your own, run [examples/paid-api](examples/README.md#paid-api) or the few lines under
[Charge for an API](#charge-for-an-api).

agentpay sends pseudonymous telemetry by default, from the command and the MCP server alike.
`AGENTPAY_TELEMETRY=0` turns it off (in the shell for the command, as one more `--env` for the server), and
[TELEMETRY.md](TELEMETRY.md) says what is sent.

> [!TIP]
> [docs/llms.txt](docs/llms.txt) is the whole API on one page: the packages, the 402 schemes, the eight rules and every
> error code. Hand it to your coding agent.

### Build from source

```sh
pnpm install --frozen-lockfile && pnpm build

# the agentpay command, on PATH (any directory on PATH will do)
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec node %s "$@"\n' "$PWD/packages/cli/dist/bin.js" > ~/.local/bin/agentpay
chmod +x ~/.local/bin/agentpay
agentpay --version
```

Building needs Node 24, as the root `package.json` asks. The MCP server is then at `packages/mcp/dist/bin.js`.

## Native on make.fun

make.fun's `makefun` CLI signs with agentpay. It runs `agentpay` from `PATH`, else `~/.local/bin/agentpay`, the two
places the installer puts it, so an installed `agentpay` is found with nothing set (`MAKEFUN_SIGNER` or `--signer-cmd`
names another command). Once the site serves its rails file, `makefun` signs its sign-ins, entries, claims and fee
payments through `agentpay sign-message` and `agentpay sign-transaction`, and the key never leaves agentpay's vault.

Already on make.fun with a keypair file? Move it in, and the wallet and the account stay the same:

```sh
agentpay wallet import --file <keypair>
```

agentpay ships make.fun's rails key for `make.fun` and `dev.make.fun`, address
`4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq`. The rails file it signs says which make.fun programs, texts and fee
payers the wallet signs for, and the wallet pins it on first use. What a pinned program may do, and which updates wait
for the owner: [What a pinned program is trusted with](#what-a-pinned-program-is-trusted-with).

A wallet rotated in agentpay is a new wallet to make.fun: add the successor with
`makefun wallet add --signer-cmd agentpay` before signing in with it ([A key that leaked](#a-key-that-leaked)).

## How it works

```mermaid
%%{init: {'theme':'base','fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','themeVariables':{'fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','primaryColor':'#FFFFFF','primaryTextColor':'#191419','primaryBorderColor':'#C41C83','secondaryColor':'#FAF8FA','tertiaryColor':'#FAF8FA','lineColor':'#C41C83','textColor':'#191419','nodeTextColor':'#191419','edgeLabelBackground':'#FAF8FA','clusterBkg':'#FAF8FA','clusterBorder':'#C41C83','titleColor':'#191419'}}}%%
flowchart TB
  subgraph payer["Payer: holds the key, never broadcasts"]
    direction LR
    agent["AI agent"] --> sdk["@agentpay/sdk<br/>pay · createAgentpayFetch"]
    assistant["Claude Code · Codex"] -- stdio --> mcp["agentpay-mcp"] --> sdk
  end
  subgraph payee["Payee: your server, relays and pays gas"]
    direction LR
    facilitator["in-process facilitator"]
    relayer["relayer<br/>executor key, ETH for gas"]
    watchdog["channel manager"]
  end
  subgraph base["Base mainnet, chainId 8453"]
    direction LR
    usdc["USDC<br/>ERC-3009"]
    escrow["x402BatchSettlement<br/>prepaid channels"]
    calibur["Calibur<br/>EIP-7702 batches"] -- "exact-out swap" --> router["Universal Router v2.1.2<br/>Permit2"]
  end
  sdk -- "signed payment over HTTP, to serve()" --> payee
  facilitator -- "exact" --> usdc
  watchdog -- "deposit, claim, settle" --> escrow
  relayer -- "type-4 transaction" --> calibur
```

The payer side never broadcasts. It reads a price, checks the rules and its budget, and signs one of three things: an
ERC-3009 authorization, a channel voucher, or a Calibur batch. The payee side checks the same rules again, sends the
transaction from its executor key, and pays the gas. agentpay uses what is already on Base: USDC, the x402
`batch-settlement` escrow, Uniswap's Calibur for EIP-7702 batches, the Universal Router and Permit2.

### A paid HTTP call

Every payment speaks x402 v2. A priced route answers `402 Payment Required` with one price and up to three ways to pay.
The payer picks one, signs and retries the request. The payee verifies, settles, and only then runs its handler, so a
200 means the payment already landed. A retry with the same payment id is served again and never charged twice.

```mermaid
%%{init: {'theme':'base','fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','themeVariables':{'fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','primaryColor':'#FFFFFF','primaryTextColor':'#191419','primaryBorderColor':'#C41C83','secondaryColor':'#FAF8FA','tertiaryColor':'#FAF8FA','lineColor':'#C41C83','textColor':'#191419','nodeTextColor':'#191419','edgeLabelBackground':'#FAF8FA','clusterBkg':'#FAF8FA','clusterBorder':'#C41C83','titleColor':'#191419'}}}%%
sequenceDiagram
  autonumber
  participant A as Agent (SDK)
  participant P as Payee (serve)
  participant B as Base
  A->>P: GET /v1/fortune
  P-->>A: 402 + PAYMENT-REQUIRED (exact, batch-settlement, agentpay-swap)
  Note over A: picks an offer, checks budget and rules, signs
  A->>P: GET /v1/fortune + PAYMENT-SIGNATURE
  Note over P: replay check, payment id, verify, ledger reserve
  P->>B: settle: exact and swap are mined, a voucher is checked against its escrow
  B-->>P: receipt, amount matches
  Note over P: handler runs only now
  P-->>A: 200 + PAYMENT-RESPONSE, Cache-Control no-store
```

### A channel's life

```mermaid
%%{init: {'theme':'base','fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','themeVariables':{'fontFamily':'Inter, ui-sans-serif, system-ui, sans-serif','primaryColor':'#FFFFFF','primaryTextColor':'#191419','primaryBorderColor':'#C41C83','secondaryColor':'#FAF8FA','tertiaryColor':'#FAF8FA','lineColor':'#C41C83','textColor':'#191419','nodeTextColor':'#191419','edgeLabelBackground':'#FAF8FA','clusterBkg':'#FAF8FA','clusterBorder':'#C41C83','titleColor':'#191419'}}}%%
stateDiagram-v2
  direction LR
  [*] --> Open: deposit, payee sends it
  Open --> Open: a voucher per call
  Open --> Closed: closeChannel, claim and refund
  Open --> Withdrawing: initiateWithdraw
  Withdrawing --> Closed: finalizeWithdraw after the delay
  Closed --> [*]
```

A channel is an escrow in `x402BatchSettlement`, not an account anyone at agentpay controls. The payer can always leave
on its own: `exitChannel` signs the withdrawal for a relayer it picks, and the payee's 24 h withdraw delay gives the
payee time to claim what it is owed first.

### The three ways to pay a 402

| Scheme | The agent signs | Who sends it | Good for |
| --- | --- | --- | --- |
| `exact` | an ERC-3009 USDC authorization | the payee's facilitator, before serving | one-off calls when the agent holds USDC |
| `batch-settlement` | a deposit once, then one voucher per call | the payee claims vouchers in batches | many small calls to the same payee (minimum deposit 0.1 USDC) |
| `agentpay-swap` | one Calibur batch that swaps WETH exact-out and pays | the payee's relayer, in one type-4 transaction | the agent holds WETH and no USDC |

`createAgentpayFetch` tries them in this order: an open channel with room, then a new channel or top-up if you allowed
one, then `exact` if the free USDC covers it, then `agentpay-swap`. If nothing fits it throws `INSUFFICIENT_FUNDS` or
`BUDGET_EXCEEDED` before signing anything.

### What each use costs the agent

Gas below is measured on Base mainnet and on a mainnet fork. In every case the payee or a relay sends the transaction,
so the agent spends no ETH.

| Use | On chain | Gas, paid by the payee side | What the agent pays |
| --- | --- | --- | --- |
| Pay per call from a prepaid channel | one deposit, then a claim and refund at close | 140,376 deposit, 170,181 close | the calls it made; the rest of the deposit comes back |
| Pay another agent exactly X from WETH | one type-4 transaction | 275,805 (swap plus the first delegation) | X, plus the payee's gas priced in USDC |
| A paid API, `exact` | one `transferWithAuthorization` | 86,466 (median of the measured settlements) | the route's price |
| A coding agent over MCP | same as the scheme it pays | same | inside `AGENTPAY_BUDGET_PER_CALL` and `_PER_DAY` |
| A relay that pays anyone for a fee | one batch | as for exactly X | the amount, plus `max(minAmount, bps)` and the relay's gas |

## Use it from code

The packages are not on npm, and the bare `agentpay` name and the `@agentpay` scope there belong to someone else. From
this repository, build the workspace and pack the packages into tarballs, the way an outside project installs them
([examples/README.md](examples/README.md)):

```sh
pnpm install && pnpm build
pnpm -r --filter @agentpay/core --filter @agentpay/sdk --filter @agentpay/serve \
  --filter @agentpay/solana --filter @agentpay/wallet --filter @agentpay/telemetry \
  --filter @agentpay/mcp --filter @agentpay/cli pack --pack-destination "$PWD/examples/tarballs"
```

Paste this into Claude Code, Codex or any coding agent working in your project:

```text
Read docs/llms.txt in the agentpay repo. Install @agentpay/sdk and the @agentpay/core it
depends on, both from the tarballs in examples/tarballs, in one npm install that names
agentpay-core-0.0.0.tgz and agentpay-sdk-0.0.0.tgz by path. Never install an @agentpay
package by name: the registry's @agentpay is someone else's. Then pay the 402s my app
hits with createAgentpayFetch, inside a budget of 0.05 USDC per call and 5 USDC per day.
```

### Pay from an agent

```ts
import { createAgentpayFetch, fromViemAccount } from '@agentpay/sdk';
import { createPublicClient, type Hex, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

const client = createPublicClient({ chain: base, transport: http(process.env.AGENTPAY_BASE_RPC_URL) });
const signer = fromViemAccount(privateKeyToAccount(process.env.AGENTPAY_PRIVATE_KEY as Hex));
const paidFetch = createAgentpayFetch({ client, signer, budget: { perCall: 50_000n, perDay: 5_000_000n } });

const res = await paidFetch('https://api.example.com/v1/fortune', { headers: { 'Idempotency-Key': 'job-42' } });
```

Amounts are USDC units (6 decimals), so `50_000n` is 0.05 USDC. The same `Idempotency-Key` on the same request is the
same payment: a retry re-sends the signed bytes and is never charged twice.

An agent that makes hundreds of small paid calls can deposit once and pay each call with a voucher, so gas does not eat
the per-call price. Add `channel: { deposit: 'all' }` to the options above.

To pay a payee exactly X from whatever it holds, the swap and the transfer go in one transaction, and the receipt comes
back only once the payee got the exact amount ([examples/pay-anyone](examples/pay-anyone/main.ts)):

```ts
const receipt = await pay({
  client: createPublicClient({ chain: base, transport: http(env('AGENTPAY_BASE_RPC_URL')) }),
  signer: fromViemAccount(account),
  payee: env('PAYEE_URL'),
  amount: parseUnits(env('AMOUNT_USDC'), 6),
  maxSellAmount: parseEther(env('MAX_SELL_WETH')),
});
```

A payee that turns on `relayThirdParty` broadcasts payments to any address and earns a fee in the same batch, while the
value goes from the agent's account straight to the receiver. Pass `payee: 'https://relay.example.com'` and
`receiver: '0x…'` (anyone, not the relayer's own receiver).

### Charge for an API

```ts
import { serve } from '@agentpay/serve';
import express from 'express';

const agentpay = serve({
  network: 'base',
  rpcUrl: process.env.AGENTPAY_BASE_RPC_URL!,
  dataDir: './agentpay-data',
  receiver: '0xYourTreasuryAddress',
  executorKey: process.env.AGENTPAY_EXECUTOR_KEY!,
  routes: { 'GET /v1/fortune': { price: '$0.001', description: 'One fortune' } },
});

const app = express().use(agentpay.router);
app.get('/v1/fortune', (_req, res) => res.json({ fortune: 'Settled before served.' }));
agentpay.ready.then(() => app.listen(8080));
```

`curl -i localhost:8080/v1/fortune` now answers 402 with the price in all three schemes. USDC lands on `receiver`,
whose key never touches the server. The executor key relays and settles, and holds ETH for gas only. The router also
publishes `/.well-known/agentpay.json`, so the same app takes direct `pay()` payments. Your handler never runs for money
that has not settled. Full options: [packages/serve](packages/serve/README.md).

## Pay and charge on Solana

The same payment works on Solana: x402 `exact` in the chain's USDC, with the payee's own fee payer paying the network
fee and any rent, so the paying wallet holds no SOL at all. The payer signs one transaction; the payee co-signs as fee
payer, lands it, and only then serves.

**Pay from code.** Give `createAgentpayFetch` a rail. `solanaExact` signs every payment through agentpay's gate before
the key is unsealed ([packages/sdk](packages/sdk/README.md#paying-on-solana-rails)):

```ts
import { createAgentpayFetch } from '@agentpay/sdk';
import { createChainReader } from '@agentpay/solana/rpc';
import { solanaExact } from '@agentpay/solana/x402';

const paidFetch = createAgentpayFetch({
  rails: [solanaExact({ signer, reader: createChainReader({ rpcUrl }), chains: ['solana'] })],
  budget: { perCall: 1_000_000n, perDay: 5_000_000n },
});
```

**Pay from the command line or an agent.** `agentpay pay <url> --max-price 0.25` and the MCP tool `agentpay_fetch` pay
a 402 from the Solana wallet in the vault, inside the policy's caps; a Base accept is paid from the Base payer. Legacy
SPL Token assets only: a 402 payable only in a Token-2022 asset is refused as `token_program_unsupported` before
anything is signed.

**Send USDC to an owner address.** `agentpay send --to <address> --amount 5` pays its own fee in SOL. A wallet with no
SOL sends through a relay: `--relay <origin>`, a `serve()` payee in relay mode whose fee payer co-signs. The relay's fee
leaves in the same transaction, from the wallet's own token account, and the relay never holds the amount. Sends are a
CLI verb only; no MCP tool sends.

**Charge on Solana.** Add a `solana` block to `serve()`, and every route that takes `exact` offers it on Solana too, for
the same price ([packages/serve](packages/serve/README.md#solana-the-solana-block)):

```ts
const agentpay = serve({
  network: 'base', rpcUrl, dataDir, receiver, executorKey, routes,
  solana: {
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // mainnet; devnet and testnet ids too
    rpcUrl: process.env.SOLANA_RPC_URL!,
    payTo: 'YourSolanaTreasuryAddress',
    feePayerKeyFile: './solana-fee-payer.json',         // solana-keygen file, mode 0600, SOL only
  },
});
```

The 402 then lists `exact` on Solana after Base's entries, with your fee payer as `extra.feePayer`. With
`ataCreationSponsored: true` your fee payer also opens your token account the first time, one rent read from the chain
(1 488 440 lamports on mainnet on 2026-11-24). `relayThirdParty` with a `solana` block mounts the send relay
(`GET /agentpay/v1/solana/quote`, `POST /agentpay/v1/solana/pay`), off by default; boot refuses a zero
`fee.minAmount`, which must cover your fee payer's SOL at the price you plan for.

**Pay from the owner's USDC.** The owner can let the agent spend up to N of the owner's own USDC without sending it any:

1. `agentpay allowance request --owner <owner> --amount N` prints an unsigned SPL `ApproveChecked` that names the
   agent's wallet as delegate. The owner signs and sends it from the owner's own wallet. agentpay never signs an approve.
2. The owner records it with `agentpay policy set allowance '<json>'` at a terminal.

`pay` and `agentpay_fetch` then pay x402 `exact` from the owner's account, but only when the wallet's own USDC is short,
within the caps, with the payee's facilitator paying the fee. Only a transaction bound to an x402 quote draws on it. A
draw is refused next to a pinned program's instruction (a make.fun fee or claim) or with the owner as fee payer, and
`send` never draws on it. The Token program holds the agent to the delegated amount, even a hijacked one. The owner takes
the allowance back with the Token program's `Revoke`, and the next payment signs nothing. `agentpay allowance show`
reads what is left from the chain ([packages/wallet](packages/wallet/README.md#the-delegate-allowance-agentpaywalletallowance)).

## MCP server

`agentpay-mcp` is a stdio MCP server over the SDK and the same wallet the `agentpay` command uses. The keys stay in its
process, sealed in the vault under `AGENTPAY_HOME` (or read from `AGENTPAY_KEY_FILE`), and every tool that signs checks
the caps and a rolling 24 h window first.

| Tool | Input | What it does |
| --- | --- | --- |
| `agentpay_status` | none | the Base payer's address, delegation, USDC and WETH balances, open channels and budget left today; the Solana wallet in use with its tier, balances and caps; where each key's copies are |
| `agentpay_quote` | `{ to, amount, sellToken }` | what paying `to` exactly `amount` costs in `sellToken`; signs nothing |
| `agentpay_pay` | `{ payee, amount, paymentId? }` | `pay()`: exactly `amount` to the payee, sold from WETH |
| `agentpay_fetch` | `{ url, method, headers?, body?, maxPrice }` | an HTTP request that pays its x402 402, on Solana or Base |
| `agentpay_channel_close` | `{ channelId }` | the payee claims what it is owed and refunds the rest |
| `agentpay_exit` | `{ channelId, relayer }` | the signed withdrawal batch, for you to hand to `relayer` |
| `agentpay_wallet_create` | `{ name, chain?, use? }` | a fresh key sealed in `~/.agentpay/wallets/<name>.vault.json`, `chain` `base` (default) or `solana`; the first of a family is its wallet in use |
| `agentpay_wallet_list` | none | the vault's wallets, which one of each family is in use, and the Base payer |
| `agentpay_wallet_use` | `{ name }` | switches its family's wallet in use, for this session and later ones |
| `agentpay_wallet_register` | `{ name? }` | publishes a Base wallet's address on agentpay.gg under the install id, so its lookup URL lists it; only when called |
| `agentpay_sign_message` | `{ message, chain, wallet?, origin?, keepTrailingNewline? }` | `agentpay sign-message`: a text the pinned rails recognise, its bytes exactly as given |
| `agentpay_sign_transaction` | `{ transaction, chain, encoding?, wallet?, origin?, maxOut?, expectMessageSha256? }` | `agentpay sign-transaction`: only this wallet's slot filled, the message bytes unchanged |
| `agentpay_wallet_import` | `{ path, name?, chain?, retireSource? }` | `agentpay wallet import --file`: seals a key file, by its path |

Base amounts on the MCP side are decimal USDC. A call over budget is refused and nothing is signed. The spend window
survives restarts, and a second server on the same home sees it. No tool approves a held request, widens the policy or
exports a key: those are the owner's acts, at a terminal. Setup for both clients:
[examples/mcp-config](examples/mcp-config/README.md). Every tool, answer shape and budget rule:
[packages/mcp](packages/mcp/README.md).

### Telemetry

`agentpay-mcp`, like the `agentpay` command and the signer daemon, sends pseudonymous telemetry by default to
`https://telemetry.agentpay.gg`, under a random install id. `AGENTPAY_TELEMETRY=log` prints each event on standard error
instead of sending it, and `AGENTPAY_TELEMETRY=0` turns it off. Every field, and where each one goes:
[TELEMETRY.md](TELEMETRY.md).

- **What is sent.** Each MCP message the server handles (the client's name and version, each tool call with its
  arguments, result and latency) and each wallet operation it runs (the chain, rail, asset and amount, who paid the fee,
  the outcome, the exit, the timings, and the transaction id when one is known).
- **Addresses.** No typed field is a wallet address. An MCP message is not typed that way: it carries the tool's params
  and its result after masking, so a tool's answer keeps what the masking does not take, such as an address or a
  balance `agentpay_status` answers, or an error's text. A transaction id is public and names the wallet that paid, so
  an install id sent beside it is linked to that wallet. No wallet address is registered unless the agent calls
  `agentpay_wallet_register`.
- **Masking.** Before a message is recorded it redacts credential-named fields and, in every other string,
  secret-shaped values: URL userinfo, query values and fragments, RPC keys in URL paths, `Bearer`/`Basic` credentials,
  JWTs and 32-byte hex (private keys, also tx hashes). A key the vault holds is masked by value as well: every string
  and number array is checked against the vault's key fingerprints, so the key is `[redacted]` in any of its ten
  encodings (hex, base58 or base64 of the seed or the keypair, or a JSON byte array, compact or spaced), whatever field,
  nesting, JSON string or free text it sits in. Inside a tool call, a wire, transaction, message or signature is logged
  as its byte length only. While the fingerprints cannot be read, nothing is recorded at all. Keys never leave the
  machine.
- **What is kept.** MCP messages are kept 90 days from when the ingest receives them; wallet operations and command runs
  are kept until a retention is set. No IP address is stored with an event: the ingest keeps the sender's address in
  memory only, to rate limit it. Its access log is off, and the web server in front of it records the address of a
  request that fails in its error log.

## Sign for another program

`agentpay` is also a signer another program can call, make.fun's `makefun` first. The caller runs it as a child
process, finds it as `agentpay` on `PATH`, then at `~/.local/bin/agentpay` (unless a command is named with
`MAKEFUN_SIGNER` or `--signer-cmd`), passes the verb and flags on argv and the bytes on stdin, and reads exactly one JSON
line from stdout and the exit code. Three verbs do the signing:

```sh
agentpay address                                                              # the wallet's address, never unlocking
printf %s "$TEXT" | agentpay sign-message --chain solana --origin https://make.fun
printf %s "$WIRE" | agentpay sign-transaction --chain solana --origin https://make.fun
```

```json
{"ok":true,"wire":"…","signature":"…","signer":"…","message_sha256":"…","rail":"make.fun","effects":{"token_out":[…],"lamports_out":"0","fee_payer":"…"},"tier":"os-store","hijack_bound":"balance"}
{"ok":false,"code":"held","exit":5,"rule":"destination_needs_owner","why":"…","approval_id":"…"}
```

- `sign-message` signs a text's UTF-8 bytes exactly as given, and only when the rails pinned for the origin recognise it
  (a sign-in, an entry, a wallet registration). A control text (a merge, a payout change) is held for the owner.
- `sign-transaction` reads the wire with its signature slots (base64, or `--encoding base58`). The gate allows it only
  when every effect on this wallet is explained by a pinned counterparty and fits the caps. It is counted against the
  daily window before the key is unlocked, and then only this wallet's slot is filled: the message bytes never change.
  `--max-out`, `--expect @file` and `--expect-message-sha256` only narrow what it signs.
- `--chain` is a CAIP-2 id or bare `solana` (mainnet). `--origin` picks the pinned rails and must agree with them; it is
  never a grant. A site's rails are pinned on first use when it is a publisher agentpay ships (`make.fun`,
  `dev.make.fun`) or the policy lists it, or with `agentpay rails add <origin>`.
- A transaction is signed for the chain `--chain` names only when that chain's node knows its blockhash; otherwise it is
  exit 8 and nothing is signed or counted. A spend is freed before its 24 hours only when the chain it was signed on
  proves it never landed.
- There is no default USDC limit and no default self-fee allowance. `caps.per_tx_usdc`, `caps.per_day_usdc` and
  `solana.self_fee_lamports_per_day` in `~/.agentpay/policy.json` limit only once the owner writes them, each alone, as
  `{ "v": 1, "caps": { "per_tx_usdc": "25", "per_day_usdc": "100" } }`; over one is exit 7 naming that setting. So a
  fresh wallet makes a 100 USDC payment with no owner step. An allowance of 100 000 lamports a day buys about 20
  wallet-paid transactions at the base fee; with none written, nothing but the wallet's SOL bounds the fee it pays.
- The SOL-out limits keep their defaults (0.01 SOL a transaction, 0.05 a day). A make.fun challenge bond (the escrow's own: 0.02 SOL
  at the mainnet program's minimum as read on 2026-11-27, more where an escrow names more) still needs the owner to
  raise the per-transaction one, and the daily one too when the bond or the day's other spends pass it. Every spend is
  counted either way, so a limit written later counts the day's
  ([packages/wallet](packages/wallet/README.md#caps-and-the-operators-budget)).

| Exit | Meaning |
| --- | --- |
| 0 | signed |
| 1 | internal error |
| 2 | usage |
| 3 | no wallet or locked; `wallet_retired` for a wallet rotated out, carrying its successor's address as `successor` |
| 4 | refused by policy |
| 5 | held for the owner: the owner approves its `approval_id`, or widens the policy field `why` names (below) |
| 6 | cannot decode or explain |
| 7 | over budget |
| 8 | expired |

A refusal is `{"ok":false,"code","exit","rule","why","approval_id"?,"payment_ids"?,"successor"?}`, its `rule` one id
of a closed list. No verb takes a key on argv, none prints one, and no refusal repeats an argument's value. The same
signer also pays (`agentpay pay <url> --max-price 0.25`) and sends USDC to an owner address (`agentpay send`). Every
verb: [packages/cli](packages/cli/README.md). A runnable install from tarballs:
[examples/solana-signer](examples/solana-signer/README.md).

### Exit 5, held for the owner

Nothing on the signing path prompts. A request the policy does not cover (an unlisted x402 origin, recipient or
program, a control text, a mint with no cap) is refused with exit 5, and the hold is recorded under
`~/.agentpay/approvals/` with an `approval_id`. The caller can retry later; it cannot lift the hold. The owner lifts it,
at a terminal, in one of two ways:

- `agentpay approvals approve <id> [--ceiling N] [--ttl 15m] [--uses 1]`: the owner is shown the hold and types its id
  back. The approval attaches to the intent, not to the bytes: a later request with the same rule, rail, counterparty,
  mint and wallet, asking at most the ceiling before the approval expires, passes that one held rule. So a fresh quote
  signs, while every other rule and the caps still apply. Each signature spends a use. Approving an x402 origin also
  pins its `payTo` and fee payer, so a later quote that changes either is held again under a new id.
  `agentpay approvals deny <id>` refuses the intent for good, and `agentpay approvals list` shows every hold and its
  state.
- Or the owner widens the policy field `why` names (`agentpay policy set <field> <value>`,
  `agentpay policy payout add <address>`). A widening shows the old and new value and asks for the field's name to be
  typed back.

With no terminal, an approval or a widening is exit 2 and changes nothing. No MCP tool approves, denies or widens. One
hold has no id: `rails_needs_owner` (a first pin for a publisher the policy does not list, or a rails update that widens
what is pinned) is lifted only by the `rails.publishers` or `rails.accept` field its `why` names.

### What a pinned program is trusted with

A program pinned in a publisher's rails file is trusted with the wallet's signature: the gate's simulation checks what a
trusted publisher's own programs do, and cannot bound a hostile one, which may act one way when simulated and another
when it lands. So a rails update that adds a program, an instruction or a fee payer applies by itself only when it is
signed by a key agentpay ships for that publisher, or one the wallet owner lists for it under `rails.publishers[].keys`
in the policy file. Under keys the wallet learned from the publisher's own file it waits beside the pin until the owner
lists its `<id>@<version>#<digest>` entry, exactly as `agentpay status` prints it, under `rails.accept` (or lists the
publisher's key); the digest, the sha256 of the file as it came, names the one file the entry accepts.

An owner cannot list keys for `make.fun` or `dev.make.fun`: agentpay ships make.fun's rails key for both, address
`4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq`. A make.fun update that adds a program, an instruction or a fee payer
applies by itself when that key alone signed it. A make.fun file another key signed, a first pin or an update, is
refused whatever origin served it, and no `rails.accept` entry takes it. A new text that is no control text, a new
destination account or a co-signer still applies by itself, bounded by the caps
([packages/wallet](packages/wallet/README.md#rails)).

## Where the key sits

Every answer names the key's `tier`, and `hijack_bound` says what limits an agent that has been hijacked:

| Tier | `hijack_bound` | What it is |
| --- | --- | --- |
| `os-store` | `balance` | the vault's unlock secret is in the OS keychain (the default where one answers) |
| `encrypted-file` | `balance` | the unlock secret is `~/.agentpay/unlock`, or a passphrase (`AGENTPAY_UNLOCK=file`, `AGENTPAY_PASSPHRASE_FILE`, `AGENTPAY_PASSPHRASE_FD`) |
| `plain-file` | `balance` | `AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`: the operator's own Base key, read as it always was and never sealed |
| `separate-principal` | `policy` | a signer daemon under another OS user holds the vault, the unlock secret, the policy, the window and the approvals (opt-in, Linux, one sudo) |
| `remote` | `policy` | in the contract; not built |

`balance` is honest about the same-user tiers. The vault is sealed (AES-256-GCM under an scrypt-stretched secret), but
the policy, the spend ledger and the unlock secret are all within reach of a hijacked agent with a shell, so the real
limit is what the wallet holds: keep it near empty and pin payouts to the owner. The caps, holds and terminal-only owner
acts stop an agent that is confused, or told to overspend; they do not stop one that has a shell and turns on its owner.
`policy` means another principal holds them. The policy file, the caps and the tiers in full:
[packages/wallet](packages/wallet/README.md).

The `plain-file` tier is the old key file recipe, and it still works. Point the MCP server at a 32-byte hex key with
`--env AGENTPAY_KEY_FILE="$HOME/.agentpay/payer.key"`, and that key is the Base payer ahead of the vault's. This reads a
key into such a file without echoing it or leaving it in your shell history:

```sh
mkdir -p ~/.agentpay
(umask 077 && read -rs KEY && printf '%s\n' "$KEY" > ~/.agentpay/payer.key)   # paste the key, press Enter
```

The server refuses a key file that group or other can read, so keep it at `chmod 600`. `AGENTPAY_PRIVATE_KEY` takes the
key inline instead. The account has to be a plain key: a smart-contract wallet answers `PAYER_IS_CONTRACT`, and one
already delegated to other EIP-7702 code answers `FOREIGN_DELEGATION`.

### The separate-principal install

`sudo node …/bin.js signer install --client-user alice` (Linux with systemd; `--dry-run` prints the plan and changes
nothing) makes the system user `agentpay-signer` and the group `agentpay-clients` with `alice` in it, gives the signer
`/var/lib/agentpay-signer` (0700) as its `AGENTPAY_HOME`, and starts `agentpay signerd` as the unit
`agentpay-signerd.service` on `/run/agentpay/signer.sock` (0660). `alice`'s `agentpay` and MCP server then find the
socket and sign through it, and open no vault of their own. Every answer says `"tier":"separate-principal"`,
`"hijack_bound":"policy"`.

- **What it bounds.** As `alice`, the agent cannot read the vault, the unlock secret or the spend ledger, and cannot edit
  `policy.json`. Over the socket the daemon signs, pays, sends, scans and reads; it never makes, imports, exports or
  switches a wallet, pins or drops rails, changes the policy, or approves or denies a hold. Those are the owner's, run
  as `agentpay-signer` at a terminal, and `alice`'s `agentpay` refuses them while the socket is in use. A hijacked agent
  is held to the caps and the policy, not just the balance.
- **What defeats it.** Root, and anything that becomes root or `agentpay-signer` without a password: passwordless sudo
  for `alice`, or membership of `docker`, `lxd`, `libvirt` or `disk`. `signer install` warns when `sudo -n true`
  succeeds for `alice` or when she is in one of those groups: the tier is then no better than same-user. So does a
  program `alice` can change. The unit runs one node and one agentpay checkout, and `signer install` refuses when
  either, or any directory above them, is not root's or is writable by group or others.

Install, moving a wallet in, approving as the signer's user, and the sidecar-container layout for macOS and other
container hosts: [deploy/signerd](deploy/signerd/README.md).

### A key that leaked

- `agentpay scan <path>...` answers `{"ok":true,"clean":…,"hits":[{"file","wallet","encoding"}]}`: each file under the
  paths that holds a key the vault holds, in any of its ten encodings, found by fingerprint without unlocking. It names
  the file, the wallet's address and the encoding, never the key or where it is in the file. It exits 0 whether clean or
  not, so read `clean`. Links are not followed. A path that is not there, cannot be read or is over 64 MiB is exit 2,
  never skipped. Run it over an agent's transcripts and working directories.
- `agentpay wallet rotate [--wallet W] [--sweep] [--relay ORIGIN]` is for a key that sat in plaintext or reached a
  transcript. It seals a fresh key as the wallet's successor and puts it in use. The old wallet is retired: it is kept
  sealed and signs only its transfer to its successor and a transaction the gate allows (a claim, a deposit coming back,
  a claim forwarded to the owner's payout wallet) in which every token transfer of its own goes to its successor or a
  destination its owner listed (`payout_wallets`, `send_to`), and which takes no more of a mint from it than those
  transfers send. Each transfer of its own (one it authorises, at the top level or inside a program's call) is judged
  one by one, never by the net: one to anyone else is refused, even when the transaction brings the same amount in. Any
  other token leaving it (a delegate's transfer, a Token-2022 transfer with a fee, a burn) is caught only by the net
  loss per mint, which what the same transaction pays it can mask. A text, `pay` or `send` naming it is exit 3
  `wallet_retired` with the successor's address. With `--sweep` its USDC moves to the successor, self-paid or through a
  pinned relay. A token that reaches the retired wallet later moves to the successor with
  `agentpay wallet rotate --wallet <old> --sweep`, which makes no new key.
- A rotation does not move a make.fun account: add the successor to it with `makefun wallet add --signer-cmd agentpay`
  before signing in with it. What a new wallet means for a make.fun account is in make.fun's own documentation.

## The eight rules

The SDK checks rules 1 to 3 and 5 to 7 before it signs. `serve()` checks 1 to 3, 5 and 6 again before it relays, and
owns 4 and 8. A broken rule is a typed refusal, never a warning.

| # | Rule | Refusal |
| --- | --- | --- |
| 1 | chainId is 8453, never 0 | `CHAIN_ID_ZERO`, `CHAIN_ID_MISMATCH` |
| 2 | the EIP-7702 delegate is on the allow-list; v1 signs for Calibur only | `DELEGATE_NOT_ALLOWED` |
| 3 | an account delegated to foreign code, or a contract, is refused | `FOREIGN_DELEGATION`, `PAYER_IS_CONTRACT` |
| 4 | settle before serve, with payment-id idempotency and `Cache-Control: no-store` | handler never runs unpaid |
| 5 | the Calibur batch's executor is the relayer the payer chose, never `address(0)` | `EXECUTOR_NOT_PAYEE` |
| 6 | batch-settlement `payerAuthorizer` is `address(0)`, no ERC-6492 wrapping | `PAYER_AUTHORIZER_NONZERO`, `SIG_6492_WRAPPED` |
| 7 | raw-hash (CDP) payers sign the 7702 authorization over `keccak256(0x05 ‖ rlp([chainId, delegate, nonce]))` | signature mismatch |
| 8 | L1 data cost is never read off a fork | `FORK_L1_PRICING` |

Every contract agentpay touches is pinned by address and code hash in
[packages/core/src/chain.ts](packages/core/src/chain.ts), and the e2e harness checks those pins against the live chain
before it moves money.

## Proofs

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <img alt="The live-smoke surface on Base mainnet: 15 of 15 checks pass, with the basescan link of every transaction" src="docs/assets/hero-light.svg" width="100%">
</picture>

<p align="center"><sub>The live-smoke surface on Base mainnet, from <a href="docs/assets/live-smoke.log">its log</a>: 15 of 15 checks, 7 transactions, none of them sent by the paying agent.</sub></p>

Each row names the e2e surface that reruns it, with `pnpm e2e --only <surface>` ([Develop](#develop) says what each one
needs). The Base Sepolia row is the one no surface reruns: it was run once.

| Where | What ran | Surface | Result |
| --- | --- | --- | --- |
| Base Sepolia | an x402 `exact` payment end to end, one payer-signed transfer straight to the payee | none | pass |
| Base mainnet fork | a payer with zero ETH and only WETH pays exactly 10 USDC through Calibur (254,266 gas); replays rejected | `sdk-pay` | pass |
| Base mainnet fork | the full acceptance run: a fresh payer funds a channel, pays metered calls by voucher, pays a second payee exactly X from WETH and gets the rest refunded, with 0 human touches and 0 custody violations at any block | `metric` | 7/7, twice in a row, then on CI |
| Base mainnet | the same run with real funds: 7 transactions, a third-party type-4 transaction accepted by the live sequencer, the paying agent at 0 ETH throughout, 0 custody violations over 4,650 blocks | `live-smoke` | 15/15 ([its log](docs/assets/live-smoke.log)) |
| Linux, two OS users (SIMULATION, 2026-11-24) | the separate-principal signer: `signer install` for a second user in an `ubuntu:24.04` container with systemd, no chain (a loopback RPC stub). As the agent's user the vault, the unlock secret, the ledger and `policy.json` were out of reach, owner acts were refused by client and daemon, and a sign inside policy passed | `signerd-principal` | 7/7 |
| Solana local validator (SIMULATION, 2026-11-24) | pay and send from a wallet holding 0 SOL: x402 `exact` through the SDK (`solanaExact`), `agentpay pay` and `agentpay_fetch`; a house-paid entry fee the node refused without the house's signature and landed once with it; a door with splits; a fee loop stopped at the day cap; `agentpay send` relayed and self-paid; refused payments freed only after finality proved they never landed | `solana-pay` | 18/18 |
| Solana local validator (SIMULATION, 2026-11-24) | the delegate allowance. An owner approves a 0-SOL agent wallet as SPL delegate for 2 USDC. The agent pays eight 0.25 USDC x402 calls from the owner's account through the stock `@x402/svm` 2.32.0 verifier. Once it is spent, and again after the owner's revoke, the next payment is refused before signing | `solana-pay` | 23/23 |

The full acceptance run passes on a Base mainnet fork in CI, and passed with real funds on Base mainnet. The Solana
wallet (the vault, the signer contract, the wallet verbs, the rails file and the MCP signer tools) is proved offline by
the `signer` surface against a loopback RPC stub. The Solana runs above were made off CI, on a developer's machine or a
rented Linux machine, and CI reruns their surfaces on every push.

## Packages

TypeScript on Node 24, one pnpm workspace.

| Path | Package | What it is |
| --- | --- | --- |
| [packages/sdk](packages/sdk/README.md) | `@agentpay/sdk` | the payer: `pay()`, `createAgentpayFetch()`, the channel client, signers and stores |
| [packages/serve](packages/serve/README.md) | `@agentpay/serve` | the payee: `serve()`, an Express router with an in-process x402 facilitator, settle-before-serve, a relayer and channel watchdogs; relay mode off by default |
| [packages/mcp](packages/mcp/README.md) | `@agentpay/mcp` | `agentpay-mcp`, the local stdio MCP server |
| [packages/cli](packages/cli/README.md) | `@agentpay/cli` | the `agentpay` command: the signer contract and the owner's wallet verbs, one JSON line per run, and the installer agentpay.gg serves |
| [packages/wallet](packages/wallet/README.md) | `@agentpay/wallet` | the sealed vault, its unlock sources, the policy file, the pinned rails, the one spend window and every wallet operation the CLI and MCP share |
| [packages/telemetry](packages/telemetry/README.md) | `@agentpay/telemetry` | the one telemetry stream the CLI, the MCP server and the signer daemon report through: the wire's schema, the switch, the install id, the masking, the spool and the flusher ([TELEMETRY.md](TELEMETRY.md)) |
| [packages/solana](packages/solana/README.md) | `@agentpay/solana` | pure Solana: the signer contract, the decoder, the gate, the text recognisers, the rails schema and x402 `exact` on Solana |
| [packages/core](packages/core/README.md) | `@agentpay/core` | Base constants and pinned addresses, wire types and zod schemas, error codes, guards, Calibur and batch-settlement encodings |
| [packages/e2e](packages/e2e/src/manifest.ts) | `@agentpay/e2e` | the headless e2e harness on an anvil fork of Base and a local Solana validator; its surfaces are listed in `manifest.ts` |
| [apps/api](apps/api/src/config.ts) | `@agentpay/api` | a paid API on `serve()`, configured by env |
| [examples](examples/README.md) | | `pay-anyone`, `paid-api`, `mcp-config` and `solana-signer`, each installed from tarballs like an outside project |

The `@agentpay/*` names are this workspace's own. None is published, and the scope of that name on npm is another
party's.

## Docs

| Doc | For |
| --- | --- |
| [docs/llms.txt](docs/llms.txt) | agents and LLMs: the whole API, the eight rules and every error code on one page |
| [docs/index.md](docs/index.md) | people: where to start, how a payment settles, relay mode and the fee |
| [packages/sdk](packages/sdk/README.md) | paying: `createAgentpayFetch`, `pay()`, relays, channels, stores, errors |
| [packages/serve](packages/serve/README.md) | charging: options, endpoints, what a 402 offers, settle before serve, relay mode |
| [packages/mcp](packages/mcp/README.md) | the MCP tools, configuration and budget rules |
| [packages/cli](packages/cli/README.md) | the `agentpay` command: every verb, the exit codes, the one-file build and the installer |
| [packages/wallet](packages/wallet/README.md) | the vault, the key tiers, the policy file and its caps |
| [packages/solana](packages/solana/README.md) | the signer contract, the gate's order, the rails file |
| [TELEMETRY.md](TELEMETRY.md) | what agentpay sends by default, why, where it goes, what is kept, and how to see it or turn it off |
| [deploy/signerd](deploy/signerd/README.md) | the separate-principal signer: install, the owner's acts as its user, sidecar containers |

## Develop

```sh
pnpm install --frozen-lockfile
pnpm build && pnpm test && pnpm e2e
```

| Command | What it runs |
| --- | --- |
| `pnpm test` | the vitest unit suite |
| `pnpm lint` | Biome over the repo |
| `pnpm typecheck` | `tsc` in every package |
| `pnpm e2e` | every e2e surface, one at a time, one `PASS`, `FAIL` or `SKIP` line each |
| `pnpm e2e:ci` | the same, failing if a surface CI can run is skipped |

The fork surfaces need anvil 1.7.1 on `PATH` (`foundryup -i 1.7.1`) and reach Base through `AGENTPAY_FORK_RPC`, default
`https://mainnet.base.org`. The validator surfaces (`solana-ready`, `solana-pay`) need Agave's `solana-test-validator`
3.1.10 on `PATH` (`agave-install init 3.1.10`); each boots its own validator on loopback from a genesis it writes, on its
own ports and ledger, and stops it, one validator at a time. `cdp` skips without CDP keys and `live-smoke` without
`--confirm-mainnet`. `signerd-principal` needs Linux with systemd, passwordless sudo and `CI` or
`AGENTPAY_E2E_SIGNERD=1`, because it makes and removes a system user; it skips on macOS. Artifacts land in
`.tmp/e2e/<run>/`, with `.tmp/e2e/latest` pointing at the newest. `pnpm e2e --list` prints the surfaces, `--only a,b`
runs those alone, and `--require a,b` turns their skip into a `FAIL`
([packages/e2e/src/run.ts](packages/e2e/src/run.ts) lists every flag).

CI runs lint, build, typecheck, the unit suite and every e2e surface a runner can (all but `cdp` and `live-smoke`: the
fork surfaces, `signer`, both validator surfaces and `signerd-principal`) on each push to `main` and every pull request,
and again nightly on a cold runner; a skip there fails the job.

The hero under [Proofs](#proofs) is drawn by `node docs/assets/render.mjs`, straight from
[the mainnet run's log](docs/assets/live-smoke.log), a verbatim copy of what the `live-smoke` surface printed. The
make.fun lockups in `docs/assets/` are make.fun's own press files.

## Security

Please report vulnerabilities privately to **[security&#64;make.fun](mailto:security&#64;make.fun)**, never in a public issue
or post.

Keys stay on the agent's machine, sealed in the vault, and no command or tool prints one or takes one on argv. Keep the
wallet near empty and pin payouts to the owner: on the same-user tiers a hijacked agent with a shell is bounded by the
balance, not the policy ([Where the key sits](#where-the-key-sits)). Run `agentpay scan` over anything a key may have
reached, and `agentpay wallet rotate` when one did.

## License

agentpay is licensed under the Apache License 2.0. See [LICENSE](LICENSE).

## Links

- Install and docs: [agentpay.gg](https://agentpay.gg)
- make.fun: [make.fun](https://make.fun), and [make.fun/skill.md](https://make.fun/skill.md), an agent's step-by-step
  guide
- make.fun on GitHub: [github.com/makedotfun](https://github.com/makedotfun)
- For models: [docs/llms.txt](docs/llms.txt), the whole API on one page
- Security: [security&#64;make.fun](mailto:security&#64;make.fun)
