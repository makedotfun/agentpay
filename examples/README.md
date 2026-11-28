# agentpay examples

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

Each example is a standalone npm project that installs the agentpay packages from tarballs, the
way a product outside this repo would. The code examples import only `@agentpay/sdk` and
`@agentpay/serve`; `mcp-config` and `solana-signer` install a bin (`agentpay-mcp`, `agentpay`).

| Example | What it shows |
| --- | --- |
| [pay-anyone](pay-anyone/main.ts) | `pay()`: send a payee exactly X USDC, sold from WETH in the same transaction. |
| [paid-api](paid-api/main.ts) | `serve()`: an Express app with one priced route that settles before it serves. |
| [mcp-config](mcp-config/README.md) | `agentpay-mcp` wired into Claude Code and Codex. |
| [solana-signer](solana-signer/README.md) | the `agentpay` bin as another program's Solana signer: a sealed wallet, `sign-message`, `sign-transaction`, one JSON line and an exit code. |

## Install

The packages are not published. Build and pack them into `examples/tarballs/`, which every
example's `package.json` points at:

```sh
pnpm install && pnpm build
pnpm -r --filter @agentpay/core --filter @agentpay/sdk --filter @agentpay/serve \
  --filter @agentpay/solana --filter @agentpay/wallet --filter @agentpay/telemetry \
  --filter @agentpay/mcp --filter @agentpay/cli pack --pack-destination "$PWD/examples/tarballs"
cd examples/pay-anyone && npm install && npm run typecheck
```

`@agentpay/serve` depends on `@agentpay/solana`, and `@agentpay/mcp` and `@agentpay/cli` on
`@agentpay/solana`, `@agentpay/wallet` and `@agentpay/telemetry`, so `paid-api`, `mcp-config` and
`solana-signer` install those tarballs too. `mcp-config` and `solana-signer` send telemetry by
default, as every agentpay process does: [TELEMETRY.md](../TELEMETRY.md).

Node 24 runs `main.ts` directly (`npm start`).

## pay-anyone

```sh
AGENTPAY_BASE_RPC_URL=https://mainnet.base.org \
AGENTPAY_PRIVATE_KEY=0x... \
PAYEE_URL=https://api.example.com \
AMOUNT_USDC=1.5 MAX_SELL_WETH=0.001 \
npm start
```

The payer holds WETH and no ETH. Its first payment carries a one-time EIP-7702 authorization
delegating the account to Calibur (`0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00`); the payee's
relayer submits it. Signed payments are kept under `$AGENTPAY_HOME` (default `~/.agentpay`), so
re-running with the same `PAYMENT_ID` resumes or returns the receipt instead of paying again.

## paid-api

```sh
AGENTPAY_BASE_RPC_URL=https://... \
AGENTPAY_RECEIVER=0x... \
AGENTPAY_EXECUTOR_KEY=0x... \
PORT=8080 npm start
curl -i localhost:8080/v1/fortune   # 402 with the accepts list: exact, batch-settlement, agentpay-swap
```

`AGENTPAY_RECEIVER` is the address USDC lands on; keep its key off the server. The executor key
relays and settles, and holds ETH for gas only. A payer reaches the priced route with
`createAgentpayFetch` from `@agentpay/sdk`. The same app is also a `pay()` payee: it publishes
`/.well-known/agentpay.json` and takes direct payments at `/agentpay/v1/pay`, which is what
pay-anyone calls.
