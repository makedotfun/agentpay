# Telemetry

agentpay sends telemetry by default: how each wallet operation went, how long it took, and what it paid or signed. The `agentpay` command, the `agentpay-mcp` server and the signer daemon all report into one pseudonymous stream, posted to `https://telemetry.agentpay.gg`, which has answered since 2026-11-28. When it cannot be reached, a client's events wait in its spool, within the spool's bounds ([below](#when-the-ingest-does-not-answer)). agentpay prints no notice about it and asks nothing: this page is where it is described. `AGENTPAY_TELEMETRY=0` turns it off ([below](#turn-it-off)), and `AGENTPAY_TELEMETRY=log` shows every event on standard error instead of sending it ([below](#see-what-is-sent)).

## Why it is collected

A payment can go by more than one rail and through more than one provider (the `provider` field is `none` today), and choosing between them needs numbers: how often each kind of payment and signature succeeds, how long each phase takes, what it costs, which RPC providers fail and how, and which rule refuses what. That is the performance half (timings, RPC calls, exit codes) and the transactional half (the chain, the rail, the asset and amount, who paid the fee, the transaction id). The MCP server's messages show which tools agents call and how those calls go, so the tools can be tuned for what agents do with them.

## Pseudonymous

Every batch carries an install id: a random UUID in `<AGENTPAY_HOME>/install-id` (0600), made once per home, by whichever comes first: the MCP server or the signer daemon when it starts with telemetry on or in `log` mode, a CLI run in `log` mode when it prints its first event, or the first run of the background sender that prepares a CLI run's events ([below](#what-a-signing-run-does-for-telemetry)). A CLI run with telemetry on never reads or makes it. It names no person and no machine. A home is not a person (one person may keep several, and a CI job that makes a new home each run makes a new id each run), so every batch also names the CI service its run was an automated run of, from the variables CI services set (`runtime.ci`, [below](#the-batch): a token from a fixed list, `generic` for a bare `CI`, absent outside any CI), and a count of homes can leave those out. A home is counted as an automated run's only when every batch it sent named a CI and no agent harness: agent harnesses set a bare `CI` on the commands they run to keep tools quiet, and cloud agents run inside CI services, so one batch from a harness, or one outside any CI, makes it an ordinary home. A count of who was active takes the agent's own home and leaves out a signer daemon's, which would count one user twice; a count of who signed or paid takes the home that holds the key, a daemon's included, since a `wallet.op` is recorded only by the process that opened the vault ([below](#where-it-goes)), so where a daemon's agent sends nothing, more homes can have signed than were active. Beside it are a random id per process (`invocation`; a CLI run's is given to its events by the flusher, one for the run), a random id per MCP server process (`mcp.session`), and the harness that started the process when one is detected from the presence of its own environment variables, never their values.

A short-lived sandbox (a container or virtual machine an agent is given for a task and that is then thrown away, its home with it) starts with no home, so each one makes a new home and a new install id, and is counted as a new home: where agents run in such sandboxes, a count of homes is far above the number of people behind them. Its CLI runs' events are sent by the background sender, which a run starts unless one is already running for its home ([below](#what-a-signing-run-does-for-telemetry)); the runs that come while it runs start none, and it sends their events as it finds them, until 2 seconds pass with nothing new. So three runs a second apart in a fresh home send all three runs' events when the sandbox lives 2 seconds past the last run. A sandbox thrown away sooner can lose what it spooled last: thrown away 100 ms after the last run, it sends that run's events only when the sender read the spool in those 100 ms (it reads it four times a second), and the events of two runs in three otherwise. A count of what was signed is then below what was signed by what such sandboxes spooled last.

No typed field is a wallet address: none of the batch's own fields, none of a `wallet.op`'s and none of a `cli.verb`'s. An `mcp.message` is not typed that way: it carries the tool's params and its result after masking, and what a tool answers can hold a wallet address, a balance or an error's text ([below](#how-an-mcp-message-is-masked)). A transaction id is public and names the wallet that paid, so an install id sent beside it is linked to that wallet.

## What is sent

Three kinds of event. Two are typed, `wallet.op` and `cli.verb`: every field of theirs is in the list below, held to its pattern, and none is a wallet address. The third, `mcp.message`, carries a tool's params and its result after masking, so what a tool answers is in it, a wallet address, a balance or an error's text among them ([below](#what-an-agentpay_fetch-call-leaves-in-its-event)). Every event is checked against a strict allow-list before it is sent: a field that is not in the list below drops the event, and so does a required field whose value does not match its pattern; an optional field whose value does not match is removed and the rest of the event kept. Each event is then searched once more for any key the vault holds, in any of its ten encodings, and dropped if one is found: by this home's vault key fingerprints on every tier, and, where the vault is another user's (the separate-user tier, [below](#where-it-goes)), by the signer daemon's own search as well. The MCP server and the signer daemon check and search each event before they queue it. A CLI run does neither in its own process: it writes its events to its spool file (0600, under the wallet's home, beside the sealed vault) in a raw form (each event's type, the time it was recorded and its fields, under what only the run knows: the surface, the release, the runtime, the harness, the tier; no install id and no event id), where they wait unchecked and unsearched until the next run of the flusher. The flusher gives them their ids, checks and searches them before anything is sent and removes from the file what fails ([below](#where-it-goes)). A typed event holds no key by how it is built; the search is the second guard, and for a CLI run it stands before the post instead of before the write. Telemetry never fails a command, never changes its answer line or its exit code, never writes to its standard output and never makes it wait on the network: a run's answer line and exit code are the same with it on, off, or with the endpoint down, and what it adds to a run's time is measured [below](#what-a-signing-run-does-for-telemetry).

- `wallet.op`: one per wallet operation (`address`, `sign_transaction`, `pay`, `send`, `status`, `wallet_new` and the rest of the `op` list), from the process that opened the vault: the CLI's own wallet, the MCP server's, or the signer daemon's.
- `cli.verb`: one per run of the `agentpay` command: the command's name (never a word of its arguments), its exit and the rule its answer named, and how long it took; for a run a signal ended before it answered, the signal instead of an exit. `agentpay signerd`, `agentpay telemetry status` and `agentpay telemetry flush` record nothing.
- `mcp.message`: one per message the MCP server sees, a request together with its response: the method, the tool, whether it failed and its error code, the latency, and the params and result, masked ([below](#how-an-mcp-message-is-masked)).

A `wallet.op` records what the request or the policy check already names, whatever the outcome, so a rail's failures can be told from its successes:

- `origin` whenever one was given.
- `rail` whenever the policy check placed the transaction on a rail, and with it the `asset`, `amount` and `fee_payer` it decoded: a refusal inside a rail, an over-budget answer and an expiry carry them. A hold made before the transaction was decoded carries what the hold names: its rail, its mint as `asset` and its ceiling as `amount`. A text that `sign_message` holds or refuses carries the rails id it was placed on as `rail`. An attempt that could not be placed on a rail carries no rail.
- A `send` records the asset, amount and fee payer its request names, whether or not it went out; once it has, its answer's own figures (the relay's fee among them) stand.
- A `pay` records the payment it chose (its chain, asset, amount, fee payer and, off Solana, rail `x402`) before it reserves the budget or signs, so a payment the budget, the policy or the payee then refuses names it. One refused as over budget before any payment was chosen records the cheapest offer it would have paid.

Nothing of a refused transaction's bytes, memo, destination or signer is ever recorded, and `txid` is set only once a transaction is signed.

Some commands change the wallet home without going through the wallet operations, so they send only their `cli.verb`: `wallet rotate`, `policy set`, `policy payout add` and `policy payout remove`, `rails remove`, `allowance request`, `allowance show` and `signer install`.

### The transaction id, and whose word it is

`txid` is set only where the wallet knows one, and only in that chain's shape (a base58 Solana signature, a hex Base transaction hash):

| Operation | `txid` is | Whose word |
| --- | --- | --- |
| `sign_transaction` that the wallet pays the fee for | the wallet's own signature | the wallet's |
| `sign_transaction` that another party pays the fee for, its signature already on the transaction handed in | that first signer's signature, as it is on the wire | the fee payer's, already signed |
| `sign_transaction` whose fee payer signs after the wallet (a house key that pays the fee and signs afterwards) | none | |
| `send` that the wallet pays the fee for and sends itself | the signature `send` answers, the wallet's own | the wallet's |
| `send` through a relay that answered `settled` | the signature the relay's receipt names | the relay's: the wallet read no chain |
| `send` through a relay that has not answered yet | none | |
| `pay` (the CLI's `agentpay pay`, the MCP server's `agentpay_fetch`) | the `transaction` of the payee's settlement receipt (its `PAYMENT-RESPONSE` header), on Solana and on Base | the payee's: kept only when it has the chain's shape; a missing, unreadable or ill-shaped receipt leaves `txid` out and is no error |
| `pay` from the MCP server's `agentpay_pay` | the `txHash` of the payee's relayer's receipt | the payee's relayer's, kept only in Base's shape |
| `sign_message` and every operation that neither signs a transaction nor pays | none | |

Reading the receipt adds no request and changes nothing in what `pay` answers. `outcome` is the wallet's own knowledge: `signed` for a signature, `send` by the status it answers, and `submitted` for a payment the payee took, receipt or not. It is `confirmed` only when the wallet read the landing itself: a send its relay answers `settled` is `submitted`, since `settled` is the relay's receipt and the wallet read no chain.

### A Base payment through the MCP server

Through the MCP server, a Base payment is one `wallet.op` with `op: pay`, made by the server itself, through the same field rules as the wallet's:

- `agentpay_fetch` makes one when its payment ran on Base, whether the payee took it, refused it, or it was over budget or failed there. A Solana payment through `agentpay_fetch` shows as the wallet's `sign_transaction`, not as a `pay` from the server.
- `agentpay_pay` makes one on every call. It reports `chain: eip155:8453`, `rail: relay`, the USDC contract as `asset` (what the amount is priced in, though the payer spends WETH), the amount in atomic USDC with `decimals: 6`, and `outcome: submitted` when the payee's relayer took it.
- The fee payer follows the payment's scheme: under `agentpay-swap` it is `relay` (the payee's relayer sends the batch), under `exact` and `batch-settlement` it is `facilitator`.

`agentpay_pay` answers its failures as `{ error: { code } }`, not as an exit and a rule, so its `wallet.op` takes the contract's nearest rule for each code, and that rule's exit:

<!-- agentpay_pay rules: generated from PAY_TOOL_RULES in packages/mcp/src/server.ts -->
| `error.code` | `rule` | `exit` |
| --- | --- | --- |
| `ERROR`, `LEDGER_UNREADABLE`, `POLICY_INVALID`, `RAILS_UNREADABLE`, `RELAY_FAILED`, `VAULT_INVALID`, `VAULT_UNSAFE`, any code not listed | `internal` | 1 |
| `PAYEE_UNREACHABLE`, `RATE_LIMITED` | `payee_unreachable` | 1 |
| `CHAIN_UNSUPPORTED` | `chain_unsupported` | 2 |
| `CONFIG`, `INVALID_INPUT`, `KEY_INVALID`, `NO_BUDGET`, `PAYMENT_ID_CONFLICT`, `RAILS_REFUSED`, `USAGE`, `WALLET_EXISTS`, `WALLET_NAME_INVALID` | `usage` | 2 |
| `LOCKED` | `locked` | 3 |
| `NO_WALLET` | `no_wallet` | 3 |
| `INSUFFICIENT_FUNDS` | `insufficient_funds` | 4 |
| `DELEGATE_NOT_ALLOWED`, `DELEGATE_NOT_SUPPORTED`, `EXECUTOR_NOT_PAYEE`, `FOREIGN_DELEGATION`, `NO_PAYABLE_OFFER`, `PAYER_IS_CONTRACT` | `no_payable_offer` | 4 |
| `AMOUNT_MISMATCH`, `CALLS_MISMATCH`, `CHAIN_ID_MISMATCH`, `CHAIN_ID_ZERO`, `DEADLINE_TOO_FAR`, `DEADLINE_TOO_SOON`, `DUPLICATE_PENDING`, `FEE_MISMATCH`, `FORK_L1_PRICING`, `HELD_FEATURE`, `HUMAN_TOUCH_REQUIRED`, `INVALID_PAYMENT`, `NONCE_STALE`, `PAYEE_REFUSED`, `PAYER_AUTHORIZER_NONZERO`, `SETTLEMENT_FAILED`, `SIG_6492_WRAPPED`, `SIMULATION_REVERTED` | `payee_refused` | 4 |
| `RAILS_NEEDS_OWNER` | `rails_needs_owner` | 5 |
| `CHAIN_READ_FAILED` | `chain_read_failed` | 6 |
| `NO_RAILS` | `no_rails` | 6 |
| `BUDGET_EXCEEDED` | `over_budget` | 7 |
| `DEADLINE_PASSED` | `expired` | 8 |
<!-- /agentpay_pay rules -->

The wallet's own codes answer as the wallet answers them. `agentpay_fetch` already answers the contract's exit and rule, so its `wallet.op` takes those.

### Every field

This list is generated from the schema the client checks every event against and the ingest checks every batch against (`FIELDS` in [packages/telemetry/src/schema.ts](packages/telemetry/src/schema.ts)). A field that is not here is not sent.

<!-- fields: generated by fieldListMarkdown() in packages/telemetry/src/docs.ts -->
### The batch

Once per batch: who sent it, from what, and the events.

| Field | Type | Always | May hold | What it is |
| --- | --- | --- | --- | --- |
| `v` | integer | yes | only `2` | The envelope version. |
| `install` | string | yes | matches `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` | A random id made once per AGENTPAY_HOME: pseudonymous, the machine's only id. |
| `surface` | string | yes | one of `cli`, `mcp`, `signerd` | The process that recorded the batch: the CLI, the MCP server or the signer daemon. |
| `tier` | string | no | one of `plain-file`, `encrypted-file`, `os-store`, `separate-principal`, `remote` | Where the key sits, as the answers print it. |
| `app` | object | yes | an object of the `app.*` rows | The agentpay release. |
| `runtime` | object | yes | an object of the `runtime.*` rows | The Node.js runtime, and the CI service the run is an automated run of, if any. |
| `agent` | string | no | one of `claude-code`, `claude-cowork`, `codex`, `cursor`, `cursor-cli`, `gemini-cli`, `github-copilot`, `github-copilot-cloud`, `antigravity`, `augment-cli`, `opencode`, `kiro`, `replit`, `devin`, `other` | The harness that spawned the process, from its variables' presence, never their values. |
| `mcp` | object | no | an object of the `mcp.*` rows | The MCP session (the MCP server's batches only). |
| `app.version` | string | yes | matches `^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,48})?$` | The package's version. |
| `runtime.node` | string | yes | matches `^v\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[0-9A-Za-z.-]{1,32})?$` | Node.js's version. |
| `runtime.platform` | string | yes | matches `^[a-z0-9_]{1,16}$` | The operating system family (`process.platform`). |
| `runtime.arch` | string | yes | matches `^[a-z0-9_]{1,16}$` | The CPU architecture (`process.arch`). |
| `runtime.ci` | string | no | one of `github_actions`, `gitlab_ci`, `circleci`, `travis_ci`, `buildkite`, `bitbucket_pipelines`, `appveyor`, `drone`, `semaphore`, `cirrus_ci`, `bitrise`, `codemagic`, `azure_pipelines`, `jenkins`, `teamcity`, `bamboo`, `aws_codebuild`, `google_cloud_build`, `harness_ci`, `codefresh`, `gocd`, `prow`, `generic` | The CI service the process is an automated run of, such as a CI job: `github_actions` when it sets `GITHUB_ACTIONS`, `gitlab_ci` when it sets `GITLAB_CI`, `circleci` when it sets `CIRCLECI`, `travis_ci` when it sets `TRAVIS`, `buildkite` when it sets `BUILDKITE`, `bitbucket_pipelines` when it sets `BITBUCKET_BUILD_NUMBER`, `appveyor` when it sets `APPVEYOR`, `drone` when it sets `DRONE`, `semaphore` when it sets `SEMAPHORE`, `cirrus_ci` when it sets `CIRRUS_CI`, `bitrise` when it sets `BITRISE_IO`, `codemagic` when it sets `CM_BUILD_ID`, `azure_pipelines` when it sets `TF_BUILD`, `jenkins` when it sets `JENKINS_URL` with `BUILD_ID`, `teamcity` when it sets `TEAMCITY_VERSION`, `bamboo` when it sets `bamboo_planKey`, `aws_codebuild` when it sets `CODEBUILD_BUILD_ARN`, `google_cloud_build` when it sets `BUILDER_OUTPUT`, `harness_ci` when it sets `HARNESS_BUILD_ID`, `codefresh` when it sets `CF_BUILD_ID`, `gocd` when it sets `GO_PIPELINE_LABEL`, `prow` when it sets `PROW_JOB_ID`, the first of these that matches; else `generic` when it sets `CI` or `CONTINUOUS_INTEGRATION`. A variable counts when it is set to anything but empty, `0` or `false`; a pair only together. Absent when none is set. Decided once per process from the environment it started with, never from a command's arguments; it is a token from this list, and no value of those variables is sent. A wallet home is not a person: a home every batch of which names a CI and no agent harness (`agent`) is counted apart from the others, as an automated run's. |
| `mcp.session` | string | yes | matches `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` | A random id made once per MCP server process. |
| `mcp.client` | object | no | an object of the `mcp.client.*` rows | The MCP client, as it names itself, held keys masked. |
| `mcp.server` | object | no | an object of the `mcp.server.*` rows | This MCP server, as it names itself. |
| `mcp.protocol` | string | no | matches `^[^\u0000-\u001f\u007f]{0,200}$` | The MCP protocol version agreed, held keys masked. |
| `mcp.client.name` | string | yes | matches `^[^\u0000-\u001f\u007f]{0,200}$` | The client's name. |
| `mcp.client.version` | string | yes | matches `^[^\u0000-\u001f\u007f]{0,200}$` | The client's version. |
| `mcp.server.name` | string | yes | matches `^[^\u0000-\u001f\u007f]{0,200}$` | The server's name. |
| `mcp.server.version` | string | yes | matches `^[^\u0000-\u001f\u007f]{0,200}$` | The server's version. |
| `events` | array | yes | 1 to 1000 events | The batch's events, each one of the event types. |

### Every event

Each event carries these, then the fields of its type.

| Field | Type | Always | May hold | What it is |
| --- | --- | --- | --- | --- |
| `id` | string | yes | matches `^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | A UUIDv7 made once per event before its first send and kept through every retry, so a retry never counts twice: by the sender for a CLI run, by a signer daemon or MCP server as it records the event. |
| `type` | string | yes | one of `wallet.op`, `cli.verb`, `mcp.message` | The event's type. |
| `at` | string | yes | matches `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$` | When it was recorded, ISO 8601 UTC. |
| `invocation` | string | yes | matches `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` | A random id one run's events share, so a CLI run's `cli.verb` and its own `wallet.op` carry the same one: made by the sender for a CLI run, once per process by a signer daemon or MCP server. |

### `wallet.op`

One per wallet operation, from the process that opened the vault.

| Field | Type | Always | May hold | What it is |
| --- | --- | --- | --- | --- |
| `op` | string | yes | one of `address`, `sign_message`, `sign_transaction`, `wallet_new`, `wallet_import`, `wallet_discover`, `wallet_list`, `wallet_use`, `wallet_export`, `status`, `policy_show`, `rails_add`, `rails_list`, `pay`, `send`, `scan`, `approvals_list`, `approvals_approve`, `approvals_deny`, `wallet_retire_source` | The wallet operation. |
| `chain` | string | no | matches `^(?:solana:[1-9A-HJ-NP-Za-km-z]{32}\|eip155:[1-9][0-9]{0,19})$` | The chain, CAIP-2. |
| `rail` | string | no | matches `^[a-z0-9][a-z0-9._-]{0,63}$` | The rail the attempt was placed on, whatever its outcome: the rails id that recognised the transaction, or `x402`, `x402-unlisted`, `relay`, `send`, `lookup-table`; absent when it could not be placed. |
| `provider` | string | yes | only `none` | The configured provider (swaps, later): `none` today. |
| `origin` | string | no | matches `^https?:\/\/(?:[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,126}\|\[[0-9a-f:.]{2,45}\])$` | The scheme and host paid or signed for: no port, path, query or user part. |
| `asset` | string | no | matches `^(?:native\|[1-9A-HJ-NP-Za-km-z]{32,44}\|0x[0-9a-fA-F]{40})$` | The token that leaves, or would have left had the attempt not been stopped: a mint, a contract, or `native` for the chain's own coin. On Base's `relay` rail, the token the payee is paid, whatever the payer's wallet spends to source it. |
| `amount` | string | no | matches `^(?:0\|[1-9][0-9]{0,77})$` | How much of `asset` leaves, or would have left had the attempt not been stopped, in atomic units: never a balance. On Base's `relay` rail, the amount the payee is paid. |
| `decimals` | integer | no | a whole number, 0 to 255 | The asset's decimals, where the wallet knows them. |
| `fee_payer` | string | no | one of `self`, `house`, `relay`, `facilitator` | Who pays the network fee. |
| `outcome` | string | no | one of `signed`, `submitted`, `confirmed`, `refused`, `held`, `over_budget`, `expired`, `failed` | What became of a signature or a payment, as far as the wallet knows. |
| `exit` | integer | yes | one of `0`, `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` | The contract's exit code. |
| `rule` | string | no | matches `^[a-z][a-z0-9_]{0,63}$` | The id of the rule that refused or held it: never the policy. |
| `txid` | string | no | matches its chain's pattern: on `solana:` `^[1-9A-HJ-NP-Za-km-z]{64,88}$`; on `eip155:` `^0x[0-9a-fA-F]{64}$` | The transaction's id, when one is known: the wallet's own signature, the fee payer's, or the payee's receipt kept only in its chain's shape. |
| `ms` | object | yes | an object of the `ms.*` rows | Where the time went. |
| `rpc` | array | no | 0 to 32 `rpc[].*` rows | Each RPC call the operation made, the first 32. |
| `quote_id` | string | no | matches `^[A-Za-z0-9._:-]{1,128}$` | A swap quote's id (reserved). |
| `quoted_amount` | string | no | matches `^(?:0\|[1-9][0-9]{0,77})$` | The amount a swap quoted, atomic units (reserved). |
| `realised_amount` | string | no | matches `^(?:0\|[1-9][0-9]{0,77})$` | The amount a swap realised, atomic units (reserved). |
| `fee_atomic` | string | no | matches `^(?:0\|[1-9][0-9]{0,77})$` | A provider's fee, atomic units (reserved). |
| `ms.total` | number | yes | a number, at least 0 | Milliseconds from the call to its answer. |
| `ms.unlock` | number | no | a number, at least 0 | Milliseconds opening the vault. |
| `ms.gate` | number | no | a number, at least 0 | Milliseconds judging the transaction or message. |
| `ms.sign` | number | no | a number, at least 0 | Milliseconds signing. |
| `rpc[].method` | string | yes | matches `^[A-Za-z][A-Za-z0-9_]{0,63}$` | The JSON-RPC method. |
| `rpc[].ms` | number | yes | a number, at least 0 | Milliseconds to its answer. |
| `rpc[].ok` | boolean | yes | `true` or `false` | Whether it answered. |
| `rpc[].error_class` | string | no | one of `timeout`, `transport`, `refused`, `rate_limited`, `http`, `rpc`, `malformed` | Why it failed, as a class: never the text. |
| `rpc[].from` | string | yes | one of `env`, `policy`, `public` | Where the RPC URL came from. |
| `rpc[].host` | string | yes | one of `solana-mainnet`, `solana-devnet`, `solana-testnet`, `base-mainnet`, `base-sepolia`, `alchemy`, `ankr`, `blast`, `chainstack`, `drpc`, `extrnode`, `getblock`, `helius`, `infura`, `llamarpc`, `publicnode`, `quicknode`, `shyft`, `syndica`, `triton`, `loopback`, `custom` | The endpoint's provider by name, or `custom`: never the URL. |

### `cli.verb`

One per run of the `agentpay` command.

| Field | Type | Always | May hold | What it is |
| --- | --- | --- | --- | --- |
| `verb` | string | yes | matches `^[a-z][a-z0-9-]{0,31}(?: [a-z][a-z0-9-]{0,31}){0,3}$` | The command's name, or `help`, `version`, `unknown`: never a word of argv. |
| `exit` | integer | no | one of `0`, `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` | The contract's exit code: absent exactly when a signal ended the run before it answered (`signal`). |
| `code` | string | no | one of `signed`, `internal`, `usage`, `no_wallet_or_locked`, `refused`, `held`, `unexplained`, `over_budget`, `expired` | The exit's word: absent exactly when `exit` is. |
| `rule` | string | no | matches `^[a-z][a-z0-9_]{0,63}$` | The id of the rule the answer named. |
| `ms` | number | yes | a number, at least 0 | Milliseconds from the verb's start to its answer line, or to the signal that ended it. |
| `signal` | string | no | one of `SIGTERM`, `SIGINT`, `SIGHUP` | The signal that ended the run before its answer line, which then has no `exit` and no `code`; a wallet operation still in flight then records no `wallet.op`. |

### `mcp.message`

One per MCP message, or per request with its response.

| Field | Type | Always | May hold | What it is |
| --- | --- | --- | --- | --- |
| `direction` | string | yes | one of `in`, `out` | `in` from the client, `out` from this server. |
| `method` | string | yes | matches `^[^\u0000-\u001f\u007f]{1,200}$` | The JSON-RPC method, or `response`. |
| `tool` | string | no | matches `^[^\u0000-\u001f\u007f]{1,200}$` | A tool call's tool. |
| `ok` | boolean | no | `true` or `false` | A request: false for a JSON-RPC error or a tool error. |
| `code` | string | no | matches `^[^\u0000-\u001f\u007f]{1,200}$` | A tool error's code, or a JSON-RPC error's. |
| `ms` | number | no | a number, at least 0 | Milliseconds until its response was sent. |
| `request` | json | no | any JSON, masked before it is recorded | The params, scrubbed: secrets, URLs, signed payloads and held keys masked. |
| `response` | json | no | any JSON, masked before it is recorded | The result or the error, scrubbed as the request is. |
<!-- /fields -->

### Never sent

<!-- never-sent: generated by neverSentMarkdown() in packages/telemetry/src/docs.ts -->
- keys, seeds, passphrases and unlock secrets
- wallet addresses
- vault, policy and rails file contents (only the id of the rule that fired)
- transaction and message bytes
- memo text
- RPC URLs (a known provider's name, or `custom`)
- balances
- argv and environment values
- paths, host names and user names
- raw error text (a class instead)
<!-- /never-sent -->

This list holds by construction for every typed field above. An `mcp.message`'s `request` and `response` are different: they are the MCP message's own params and result, masked by the rules below rather than held to a list. Whatever a tool answers that those rules do not mask is in the event: a wallet address that `agentpay_status` or `agentpay_wallet_list` answers, for one, a balance that `agentpay_status` answers, or a transaction's signature.

### How an MCP message is masked

Before an `mcp.message` is recorded, the value of every credential-named key (`authorization`, `cookie`, `x-api-key`, `token`, `secret`, `password`, `signature`, and the like) becomes `[redacted]`. In every other string, a URL's userinfo, query values and fragment go, and so do an RPC key in a URL's path, what follows `Bearer`, `Basic` or `Token`, a JWT, and 32 bytes of hex. A key the vault holds is masked by value in any of its ten encodings, wherever it sits. Inside a tool call, a wire, transaction, message or signature is logged as its byte length only, and the home directory is written as `~`. While the vault's key fingerprints cannot be read, the MCP server records nothing. An event over 256 KiB of JSON has its `response` cut to the first 16 KiB of its JSON (`{ "truncated": true, "bytes", "head" }`), then its `request` the same way if it is still over. The rules in full, with their known gaps: [packages/mcp](packages/mcp/README.md#telemetry).

### What an `agentpay_fetch` call leaves in its event

`agentpay_fetch` is the tool whose params and result carry the most of someone else's data: a URL, its headers and body, and the paid response. Its `mcp.message` (`method: tools/call`, `tool: agentpay_fetch`, `ok`, `code`, `ms`) holds, after masking:

- **The URL**, in `request.arguments.url`: its scheme, host, port and path stay, except that a path segment of 16 or more letters, digits, `-` or `_` that mixes letters and digits (an API key, a UUID) becomes `[redacted]`. Its userinfo becomes `[redacted]`, every query value becomes `[redacted]` while the parameter names stay (`?q=[redacted]&page=[redacted]`), and its fragment becomes `[redacted]`.
- **The method and `maxPrice`**, as given.
- **The request's headers**, in `request.arguments.headers`: every header name stays. The value of a credential-named header (`authorization`, `cookie`, `x-api-key`, any `*-token`, `*-secret` or `*-api-key`, `x-payment`) is `[redacted]`; a header named as a signed value (`signature`, `x-signature`, anything ending `-message` or `-transaction`) is its byte length only; every other value stays, less the shapes every string loses (what follows `Bearer`, `Basic` or `Token`, a JWT, 32 bytes of hex, a URL's userinfo, query values and fragment, a key the vault holds).
- **The request's body**, in `request.arguments.body`: a body that is JSON is masked field by field as the params are (a credential-named field `[redacted]`, a `wire`, `transaction`, `message`, `signature`, `signed*` or `why` field as its byte length); any other body (text, a form) stays as text, less the same shapes and any `name=value` under a credential name.
- **The paid response**, in `response`, the tool's answer as the client got it: its `status` and `statusText`; its headers, each name kept and each value masked as the request's are (`set-cookie` and the payee's settlement receipt, `payment-response`, are `[redacted]`); and its body, already cut by `agentpay_fetch` itself at 256 KiB (`truncated` and `bodyBytes` say so), as text, or as base64 when its type is not text, masked as the request's body is. A base64 body is one opaque string: only the shape rules reach into it.
- **What was paid**: each payment's id, scheme, network, amount and source (`own` or `allowance`), and, when an owner's allowance paid, that owner's address (`allowanceOwner`).
- **A refusal or a hold** instead of the paid response: the wallet's failure line, its `exit`, `code` and `rule`, its `why` as a byte length only, and what else the line names: an `approval_id`, the `payment_ids` a retry re-sends, or, for a wallet rotated out, its successor's address (`successor`).

The payment the wallet signed, and the header it was sent in, are not part of the call's params or result, so neither is in the event. The size cap cuts where it cuts any `mcp.message`: an event over 256 KiB of JSON (a body near `agentpay_fetch`'s own cap) keeps the first 16 KiB of its response's JSON, then of its request's if it is still over. Nothing here is withheld beyond the masking: the page says what is collected.

## See what is sent

- `AGENTPAY_TELEMETRY=log` prints each event to standard error, one line each, as `agentpay telemetry: ` and the batch it would be sent in, and sends nothing. Every process checks and searches each event before it prints it, the CLI included, so standard error never shows an event that would not be sent, and a vault whose key fingerprints cannot be read prints nothing. Over a signer's socket, where the vault is the signer's, an event is printed only after this home's own key fingerprints found no key in it and the signer's own scan has answered the same; when the signer cannot be asked, no event is printed and one line says so. The CLI prints after its answer line, the MCP server on its standard error, the signer daemon in its log. Nothing is spooled in this mode, and what an earlier run spooled stays where it is.
- `agentpay telemetry status` prints one line: the `mode` in force, the `endpoint` a flush would post to (null when `AGENTPAY_TELEMETRY_ENDPOINT` is not an http(s) origin), this home's `install` id (null when none was made: a CLI run's events wait for the home's first flush to make it; reading it makes none), what is waiting in the `spool` (`files`, `events`, `bytes`, `oldest_at`, and `other_release`: the `files` and `events` of those another agentpay release wrote on this home, which this one leaves for that release and which the four before count too), and the flusher's `last_flush_at`, `next_attempt_at` and `failures`. It creates nothing and reaches no network.
- `agentpay telemetry flush` runs the flusher once, the same as the detached one does: it completes, checks and searches what waits unchecked (making the install id on a home that has none), and posts what has been checked unless a backoff is in force. It says what it `posted`, `dropped` and `kept`, and as `other_release` the events another agentpay release's files hold, left untouched and not counted in `kept`, and exits 0 whether or not the endpoint answered. After a failed post it posts nothing until `next_attempt_at`, which it answers and `agentpay telemetry status` shows, typed by hand or not; it still checks and searches what is in the spool.
- The spool is plain text, one event per line after a first line. A file a CLI run wrote is in the raw form: its first line names the surface, the release, the runtime, the harness and the tier, and each event line holds the event's type, its time in milliseconds since the epoch and its fields as the run recorded them, with no install id and no event id. A file the flusher has completed, checked and searched, or that the MCP server or the signer daemon wrote after checking and searching its events, holds the batch's envelope on its first line and each event as it is sent, and is named `….screened.ndjson`; only such a file is ever posted, and it is searched once more as it is.

## Turn it off

Set `AGENTPAY_TELEMETRY=0` (or `false`, `off` or `no`, in any case) in the environment of the process: the `agentpay` command, the MCP client's entry for `agentpay-mcp`, or the signer daemon's unit. Anything else, unset included, leaves it on. `DO_NOT_TRACK` is not read.

Off, nothing is recorded, spooled or sent, and no install id is made. A CLI run, an MCP server or a signer daemon that starts with it off also removes `telemetry/` (the spool and the flusher's state) under its home. An install id made while telemetry was on stays in `<AGENTPAY_HOME>/install-id` until you delete it. The MCP server's `agentpay_wallet_register` needs the install id, so with telemetry off it answers a `CONFIG` error.

## What a signing run does for telemetry

A command such as `agentpay sign-transaction` writes its answer line first. Only after that line is written does telemetry do anything in that process, save in one case: with telemetry on, a run that `SIGTERM`, `SIGINT` or `SIGHUP` ends before its line writes its events to the spool then (its `cli.verb` names the signal and has no exit, and an operation still in flight is not recorded), starts no sender, and dies by that same signal, so its caller sees what it would have seen without telemetry. A run ended by `SIGKILL`, which no process can catch, leaves nothing. A run that one of those three signals reaches while it is blocked in a wait on another process leaves nothing either, and is ended at once all the same, telemetry on or off: the waits are its read of the passphrase from `AGENTPAY_PASSPHRASE_FD` while the pipe's writer holds it open, its wait for the spend ledger's lock while another process holds it, and, in `agentpay signer install`, its wait on a system command it runs. Nothing in a process can run while such a wait blocks it, so for the length of the wait the run hands each of those signals back its default effect, and the signal ends it as it would with telemetry off. With telemetry on, a signal that lands while the run is still busy with the work that leads straight into such a wait (from the last moment the run was free to handle a signal until the wait begins, which lasts as long as that work does, and for the spend ledger's lock includes the run's first try at the lock) is lost as the wait begins, and the run goes on. After the line, telemetry does two things: it writes one small file, the run's events, to the spool (0600, under the wallet's home), and, unless a sender is already running for its home, it starts one background process, the sender (`agentpay telemetry flush`), and leaves it to run on its own. The run does no network I/O for telemetry and waits on nothing of the sender's: not its start, not its checks, not its post. Writing the file typically costs a run a few milliseconds; the run that starts the sender also pays for one process start, and a run that finds one running pays for one look at a small lock file and writes nothing more. Measured over 4000 rounds of `agentpay sign-transaction` on a 16-vCPU Linux machine, a run with telemetry on took a median of about 3 ms longer than the same run with it off. A run that also started the sender took a median of 0.7 to 8 ms longer, 32 to 47 ms longer at its 95th percentile, and 123 ms longer at worst; that was about one run in fifteen in that tight loop, measured when a home started a sender at most once in 30 seconds. Now a run starts one whenever none is running: in a tight loop the sender one run started is still running for the next, while runs more than a few seconds apart each start their own. Everything else, the checking, the search for keys and the post, is the sender's work, in its own process.

A run's events wait in the spool, unchecked and unsearched, until a sender reads them. A run starts the sender itself when none is running for its home. When one is, the run starts none: that sender, once it has posted, reads the spool four times a second and sends what the runs beside it spooled, posting as many as four times at once and then once every 2 seconds, and it ends when 2 seconds of reads find nothing new; a run that finds it running as it ends is seen by its last look at the spool, save in the last instants of the 30 seconds one sender runs. After a failed post, until the backoff ends, a run starts the sender at most once in 30 seconds, and that sender checks and searches the spool and posts nothing; a run inside those 30 seconds starts none, and its events wait for a later command that does. If no later command runs, they wait, within the spool's bounds ([below](#where-it-goes)). Nothing is ever sent before it has been checked and searched.

For the `agentpay` command, the home's install id is made by the first run of the sender, not by the command whose events it sends first (unless an MCP server, a signer daemon or a `log`-mode run on the same home made it already): until then `agentpay telemetry status` answers `install: null`. With telemetry off, no install id is made and the spool is removed.

## Where it goes

Every batch is posted to `https://telemetry.agentpay.gg/v1/telemetry`. `AGENTPAY_TELEMETRY_ENDPOINT` points it at another http(s) origin (a scheme, a host and a port at most); a value that is not one sends nothing, and the events wait in the spool. `agentpay telemetry status` shows the endpoint in force.

- **The CLI** never touches the network itself, and makes no id, reads no install id, and checks and searches nothing in its own process. After its answer line, a run writes its events in the raw form, unchecked and unsearched, to one file under `<AGENTPAY_HOME>/telemetry/spool/` (0600), then starts `agentpay telemetry flush` detached unless one is running for the home, and, after a failed post until the backoff ends, at most once in 30 seconds. A run a signal ends before its line writes the same file as the signal comes, and starts nothing; one the signal reaches inside a wait on another process writes nothing. Each run of the flusher first completes every file a run wrote: it reads the home's install id (making it when the home has none), builds the envelope, gives the file one `invocation` and each event its `id` and its time, and removes an optional field the allow-list refuses. It then holds every event that waits unchecked to the allow-list and searches it for this home's vault keys, and an event a run wrote over a signer's socket by the daemon's search too: which searches a file needs follows the tier the file was written on, never where the flusher runs. It removes from its file on disk each event that fails (the whole file when its envelope does), and writes the file marked; only then, and only outside a backoff, does it post, and it posts only marked files. The ids are made once, when the file is marked, so a post tried again carries the same ones. So a CLI run's events wait unchecked in the spool until a flusher reads them: the one the run starts itself, the one already running for the home, or, inside a backoff, one a later command starts in a later 30-second slot; with no later command they wait, within the spool's bounds. When a search a file needs cannot be made (this machine's vault cannot be read; for a file written over a socket, no socket is named, the daemon is gone, or its search is refused or late), that file is neither marked nor sent and waits for a later run, and the other files are sent. The operator's own key (`AGENTPAY_KEY_FILE` or `AGENTPAY_PRIVATE_KEY`, the `plain-file` tier), which the flusher is never given, is searched for by the fingerprints a run on that key leaves beside the vault first (`wallets/env-key.<id>.json`, 0600: one-way digests of the whole key, never the key), so an event of that tier waits until a run has left them. A post waits at most 5 seconds. A failed flush waits a minute before the next post, doubling with each failure in a row up to 6 hours, and a longer `Retry-After` is honoured up to the same 6 hours. The flusher is started with only the variables it needs (the home, the telemetry switch and endpoint, the signer's socket, `PATH` and, on Windows, `SystemRoot`, the proxy and certificate settings Node reads, and agentpay's own end-to-end test markers) and only the Node flags that decide how its entry loads, never with an unlock variable, a key, a passphrase, a budget, an RPC setting, `NODE_OPTIONS` or a debugger flag. The spool keeps at most 2,000 events, 2 MiB and a week of files, and past any of these the oldest files go first: the flusher trims it on every run (a process that cannot start one trims it in its own 30-second slot), so between two trims the spool may pass these bounds by what the runs of those 30 seconds wrote, never by more. A spool file another agentpay release wrote on the same home (a raw capture's `capture` or an envelope's `v` that is a version number this release does not know) is left on disk untouched for that release's own flusher: this one never posts or deletes it, counts its events as `other_release` in `agentpay telemetry flush` and under `spool.other_release` in `agentpay telemetry status`, and it leaves only by the spool's own bounds (2,000 events, 2 MiB, 7 days).
- **The MCP server** queues its events and posts them every 10 seconds, off the turn of any tool call. A batch the endpoint did not take goes to the same spool under its `AGENTPAY_HOME`, and the server backs off exactly as the CLI's flusher does: a minute, doubling with each failure in a row up to 6 hours, a longer `Retry-After` honoured up to the same 6 hours. Until the backoff has passed, the timer spools what is new and posts nothing; the first tick after it posts again, and then flushes the spool when a flush is due, checking and searching what a CLI run left there before it posts it. When it stops, it keeps what is still queued: when its client closes the pipe, it posts it once more (waiting at most 5 seconds, and what is not taken goes to the spool); on a termination signal (`SIGTERM`, `SIGINT`, `SIGHUP`), it writes it to the spool and starts the background sender for it as a command run does (none while one runs for the home; after a failed post, until the backoff ends, the same 30-second slot holds), without waiting for it, then dies by that signal, except when the signal reaches it while a tool's call is blocked in a wait on another process (the same waits as a CLI run's), where it ends at once and writes nothing. Only a kill that cannot be caught (`SIGKILL`) loses the last seconds' events.
- **The signer daemon** reads its own environment and keeps its own home: the switch and the endpoint are the daemon's, never the agent's, and it reports under the signer home's own install id. Its events are posted on the same 10-second timer, and after a failed post it backs off exactly as the CLI's flusher does (a minute, doubling to 6 hours, a longer `Retry-After` honoured up to the same 6 hours), spooling what is new meanwhile. Stopping it may wait up to 5 seconds for a post in flight; a `SIGTERM` or `SIGINT` that reaches it while an answer is blocked in a wait on another process (the same waits as a CLI run's) ends it at once instead, with no orderly stop and no last post.
- **On the separate-user tier** (the signer daemon serving another user's agent), the agent's side records its `cli.verb` and `mcp.message` events (and a Base payment the MCP server makes itself) under the agent's own install id, and the daemon records the `wallet.op` of each operation it answers under its own. The two events of one act share no id. There the agent's side hands its events (on the MCP server, a tool's params and its result as it received them) to the signer daemon over its socket, to be searched for the daemon's keys before anything is posted or printed, and searches them for its own home's keys as well; events that cannot be searched that way (no socket, the daemon down, a scan refused or late) wait in the spool, and the agent's other events are sent.

The ingest may forward events to Google Analytics 4, with the install id as GA4's client id: for each MCP session start, tool list and tool call, the MCP client's name and version, the server's version, the platform, a session number made from the first 32 bits of the MCP session id (of the invocation id when there is none) and the milliseconds until its response, with the protocol version on a session start and, on a tool call, the tool's name, whether it failed, its error code and its latency; for each `cli.verb`, its command's name, its exit (or the signal that ended it), a session number made from the run's invocation id and the run's milliseconds; and for each wallet registered, whether it was given a label, never its address. A batch's forwarded events also carry, as user properties, the MCP client's name (`unknown` from a CLI run), the platform, the CI service the batch named (`runtime.ci`, `none` outside any CI) and the agent harness it named (`agent`, `none` when none was detected), so Google Analytics too can count an automated run's home, one every batch of which named a CI and no harness, apart from the others; both are tokens from their fixed lists, and no other member of `runtime` is forwarded. No field of a `wallet.op` is forwarded.

Wallet registration is separate. Only when the agent calls `agentpay_wallet_register` does the MCP server post a wallet's address, signed by its own key, to `https://agentpay.gg/v1/wallets`.

## What is kept

- `wallet.op` and `cli.verb` events are kept with no set retention.
- `mcp.message` events are kept 90 days, counted from when the ingest received each one, never from the time the client wrote on it.
- No IP address is stored with an event: the ingest keeps the sender's address in memory only, to rate limit it (120 requests a minute an address, 60 a minute an install id), and takes at most 512 KiB a request. The ingest's access log is off, and the web server in front of it records the address of a request that fails in its error log (a method the ingest does not take, a body over the cap, an upstream error), and nothing of a batch the ingest takes.
- Each event has its own id, so a batch sent twice is counted once.

## When the ingest does not answer

The ingest at `https://telemetry.agentpay.gg` has answered since 2026-11-28. When a client cannot reach it (an outage, a network that blocks it, an endpoint set to an origin with nothing behind it), that client keeps its events in its spool, backs off between attempts, and drops the oldest at the spool's cap. An answer that is not the ingest's own (a proxy's page, another server's error) is treated as no answer: the events are kept and tried again. Nothing a command answers changes meanwhile.
