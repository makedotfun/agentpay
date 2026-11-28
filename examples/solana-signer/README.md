# solana-signer: the `agentpay` bin as another program's Solana signer

**Invariant:** EZO never holds or accepts payer funds and never returns a deposit address (`payinAddress`); every flow returns calldata/typed data the agent signs itself.

`@agentpay/cli` installs the `agentpay` bin: a wallet that keeps its keys on this machine, sealed
in a vault under `AGENTPAY_HOME` (default `~/.agentpay`). Another program (Make.fun's provider,
an agent's own tool) runs it as a child process: the request goes in on argv and stdin, and the
answer comes back as exactly one JSON line on stdout and the exit code. No verb takes a key on
argv and no answer prints one.

## Install

```sh
# from the repo root: build the packages and pack them into examples/tarballs (see ../README.md)
pnpm -r --filter @agentpay/cli --filter @agentpay/core --filter @agentpay/sdk \
  --filter @agentpay/solana --filter @agentpay/wallet --filter @agentpay/telemetry \
  pack --pack-destination "$PWD/examples/tarballs"
cd examples/solana-signer
npm install            # puts the bin at node_modules/.bin/agentpay
```

## A wallet

Every command below runs in `examples/solana-signer`, and `./node_modules/.bin/agentpay` is the
program the install step above put there. Call it by that path, not through `npx`: if the install
is missing, `npx agentpay` looks for a package of that name on the public registry, which is
someone else's.

```sh
./node_modules/.bin/agentpay address                      # exit 3 no_wallet on an empty home
./node_modules/.bin/agentpay wallet new --chain solana    # a fresh key, sealed; the first one is put in use
./node_modules/.bin/agentpay wallet import --file ./id.json --retire-source   # or seal a key file you have
./node_modules/.bin/agentpay address                      # {"ok":true,"address":"…","wallet":"solana",…}
```

`wallet import --file` reads solana-keygen JSON, a 32-integer seed, or base58 or hex of the
64-byte keypair or the 32-byte seed (`--chain solana` for 64 hex characters, which an EVM key
also is). `--retire-source` overwrites and removes the file once the sealed key has signed a test.

The vault is unlocked from the OS keychain where there is one; `AGENTPAY_UNLOCK=file` keeps the
unlock secret in `AGENTPAY_HOME/unlock` instead (a server, a CI runner, a test). Every answer says
which `tier` holds the key and what bounds a hijacked agent (`hijack_bound`).

## Sign for another program

```sh
printf %s "$TEXT" | ./node_modules/.bin/agentpay sign-message --chain solana --origin https://make.fun
printf %s "$WIRE" | ./node_modules/.bin/agentpay sign-transaction --chain solana --origin https://make.fun
```

- `sign-message` signs a text's UTF-8 bytes exactly as given, only when the rails pinned for the
  origin recognise it (a sign-in, an entry, a wallet registration); a control text (a merge, a
  payout change) is held for the owner. A trailing newline is refused unless
  `--keep-trailing-newline`.
- `sign-transaction` reads the wire (base64, or `--encoding base58`) with its signature slots,
  allows it only when every effect on this wallet is explained by a pinned counterparty and fits
  the caps in `AGENTPAY_HOME/policy.json`, counts it against the daily window, then fills only
  this wallet's slot: the message bytes never change. `--max-out`, `--expect @file` and
  `--expect-message-sha256` only narrow what it signs.
- `rails add https://make.fun` pins a counterparty's signed rails file; a site's first use with
  `--origin` pins it on its own when it is a publisher agentpay ships or the policy lists.

The chain is read from `AGENTPAY_SOLANA_RPC_URL`, else the policy's `solana.rpc`, else the public
endpoint of mainnet or devnet.

## The answer

stdout is one JSON line. `{"ok":true,…}` exits 0; a refusal is
`{"ok":false,"code":…,"exit":…,"rule":…,"why":…}` and exits with its code:

| Exit | Meaning |
| --- | --- |
| 0 | signed |
| 1 | internal error |
| 2 | usage |
| 3 | no wallet or locked |
| 4 | refused by policy |
| 5 | held for the owner (its `why` names the policy field that lifts it) |
| 6 | cannot decode or explain |
| 7 | over budget |
| 8 | expired |

Approving a held request, widening the policy and exporting a key are the owner's acts at an
interactive terminal: no flag, pipe or tool does them.
