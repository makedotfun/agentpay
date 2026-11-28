# mcp-config: agentpay as an MCP server for Claude Code and Codex

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

`agentpay-mcp` is a local stdio MCP server. It holds the keys in its own process, sealed in the
vault under `AGENTPAY_HOME` (the same one the `agentpay` command uses), signs every payment there,
and pays on Base (chainId 8453) and, from a Solana wallet, x402 on Solana. Base amounts on this
surface are decimal USDC (`"0.25"` is 25 cents); the Solana tools answer the `agentpay` command's
lines, in base units.

## Install

```sh
# from the repo root: build the packages and pack them into examples/tarballs (see ../README.md)
cd examples/mcp-config
npm install            # puts the bin at node_modules/.bin/agentpay-mcp
```

The simplest start needs no key file: leave `AGENTPAY_KEY_FILE` out, and make a wallet sealed in
the vault, with the `agentpay` command or the agent's own `agentpay_wallet_create`. This example
installs no `agentpay` command: it is this repo's own build, `node packages/cli/dist/bin.js` from
the repo root, or the `agentpay` wrapper the [front page's quickstart](../../README.md#quickstart)
puts on your PATH.

```sh
agentpay wallet new --chain eip155:8453   # a Base payer, sealed in ~/.agentpay/wallets/
agentpay wallet new --chain solana        # a Solana wallet too, if you want one
```

Or keep the older recipe, a plain payer key file (tier `plain-file`), owner-only (the server
refuses a file that group or other can access); it is the Base payer ahead of the vault's:

```sh
mkdir -p ~/.agentpay
(umask 077 && node --input-type=module \
  -e "import { generatePrivateKey } from 'viem/accounts'; console.log(generatePrivateKey())" \
  > ~/.agentpay/payer.key)
```

Fund that address on Base with USDC (or WETH, which pays through a same-transaction swap). It
needs no ETH: payees relay and pay the gas.

## Claude Code

```sh
claude mcp add agentpay \
  --env AGENTPAY_BASE_RPC_URL="$AGENTPAY_BASE_RPC_URL" \
  --env AGENTPAY_KEY_FILE="$HOME/.agentpay/payer.key" \
  --env AGENTPAY_BUDGET_PER_CALL=0.25 \
  --env AGENTPAY_BUDGET_PER_DAY=5 \
  -- "$PWD/node_modules/.bin/agentpay-mcp"
```

Or copy [claude-code.mcp.json](claude-code.mcp.json) to a project's `.mcp.json`. It reads
`AGENTPAY_BASE_RPC_URL` and `AGENTPAY_MCP_BIN` (the bin's absolute path) from the environment
Claude Code starts in, so no secret is written into the file.

## Codex

```sh
codex mcp add agentpay \
  --env AGENTPAY_KEY_FILE="$HOME/.agentpay/payer.key" \
  --env AGENTPAY_BUDGET_PER_CALL=0.25 \
  --env AGENTPAY_BUDGET_PER_DAY=5 \
  -- "$PWD/node_modules/.bin/agentpay-mcp"
```

Then forward the RPC URL from Codex's own environment with `env_vars = ["AGENTPAY_BASE_RPC_URL"]`
under `[mcp_servers.agentpay]`, or write the whole entry by hand from
[codex.config.toml](codex.config.toml).

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `AGENTPAY_BASE_RPC_URL` | for Base | A Base mainnet (chainId 8453) RPC URL, http(s) or ws(s). The Solana tools do not need it. |
| `AGENTPAY_KEY_FILE` | no | A 0600 file holding a Base payer's 32-byte hex key, tier `plain-file`. It is the Base payer ahead of the vault's EVM wallets. |
| `AGENTPAY_PRIVATE_KEY` | no | The key inline. Setting both is refused. Prefer the file, or the vault. |
| `AGENTPAY_BUDGET_PER_CALL` | for Base | Decimal USDC: the operator's budget, the most one payment takes. Nothing is paid on Base without it; it is also the cap every payment counts against unless the policy file names `caps`. |
| `AGENTPAY_BUDGET_PER_DAY` | for Base | Decimal USDC: the most paid in any rolling 24 h. Not below the per-call budget. |
| `AGENTPAY_HOME` | no | The vault (`wallets/<name>.vault.json`), the policy, the pinned rails, the spend window, signed payments and channel records. Default `~/.agentpay`. |
| `AGENTPAY_SOLANA_RPC_URL` | no | The Solana RPC. Unset: the policy's `solana.rpc`, else the first URL its `rpc` lists, else the public endpoint. |
| `AGENTPAY_SIGNER_SOCKET` | no | Sign through a separate-principal signer daemon ([deploy/signerd](../../deploy/signerd/README.md)); the Solana and wallet tools then open no vault of their own. |
| `AGENTPAY_CHANNEL_DEPOSIT` | no | `all` or decimal USDC: the escrow for a new batch-settlement channel. Unset opens no channel. |
| `AGENTPAY_TELEMETRY` | no | agentpay sends pseudonymous telemetry by default; `0` (or `false`, `off`, `no`) turns it off, and `log` prints each event on standard error instead of sending it. What is sent and where: [TELEMETRY.md](../../TELEMETRY.md). |

No key yet? Leave `AGENTPAY_KEY_FILE` and `AGENTPAY_PRIVATE_KEY` out and the agent can make its own
with `agentpay_wallet_create`; the key is sealed in the vault, never written in plaintext, and the
first wallet of each family stays in use across sessions. A `<name>.key` an earlier version wrote is
sealed into the vault on first load and its plaintext is kept until the owner's `agentpay wallet
retire-source`.

Missing or unsafe configuration comes back as a tool error naming the variable. The server never
prompts.

## Tools

| Tool | Does |
| --- | --- |
| `agentpay_status` | The Base payer's address, 7702 delegation class, USDC and WETH balances, open channels and budget left today; the Solana wallet in use with its tier, balances, caps and any allowance; where each key's copies are. |
| `agentpay_quote` | What paying a payee exactly `amount` USDC costs in a sell token (exact-out quote plus the 50 bps ceiling). Signs nothing. |
| `agentpay_pay` | Pays a payee exactly `amount` USDC sold from WETH (`pay()` in `@agentpay/sdk`). Re-using a `paymentId` resumes instead of paying twice. |
| `agentpay_fetch` | An HTTP request that pays its x402 402 within `maxPrice` and the caps: Solana `exact` from the Solana wallet (the payee's facilitator pays the SOL), or Base from the Base payer (`createAgentpayFetch`). |
| `agentpay_channel_close` | Cooperative close: the payee claims what it is owed and refunds the rest of the escrow. |
| `agentpay_exit` | Unilateral exit when the payee does not close: signs the batch that starts the withdrawal, then (after the 24 h delay) the one that finishes it, for a relayer you name. |
| `agentpay_wallet_create` | A fresh key sealed in `<AGENTPAY_HOME>/wallets/<name>.vault.json` (0600), `chain` `base` (default) or `solana`; the first of a family becomes its wallet in use. |
| `agentpay_wallet_list` | The vault's wallets with their addresses, which one of each family is in use, the Base payer, and the agentpay.gg lookup URL. Nothing is unlocked. |
| `agentpay_wallet_use` | Switches its family's wallet in use, for this session and later ones. An EVM wallet is refused while a key is set in the env. |
| `agentpay_wallet_register` | Publishes a Base wallet's address on agentpay.gg under the install id, so the lookup URL lists it; only when called. agentpay.gg refusing it or not answering is `REGISTRATION_FAILED`, and nothing is published. |
| `agentpay_sign_message` | `agentpay sign-message`: signs a text the pinned rails recognise, its bytes exactly as given. |
| `agentpay_sign_transaction` | `agentpay sign-transaction`: the gate and the spend window, then only this wallet's slot is filled. |
| `agentpay_wallet_import` | `agentpay wallet import --file`: seals a key file into the vault, by its path, never the key. |

Thirteen tools. None approves a held request, widens the policy, exports a key or sends USDC:
those are the owner's acts at a terminal, and `agentpay send` is a CLI verb. Every tool, answer
shape and budget rule: [packages/mcp](../../packages/mcp/README.md).
