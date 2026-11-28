#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAgentpayMcpServer } from './server.ts';
import { createTelemetry, sendSpool, stopWith } from './telemetry.ts';

const [verb, sub, ...more] = process.argv.slice(2);
if (verb === 'telemetry' && sub === 'flush' && more.length === 0) {
  // The detached sender a stopped server starts (`stopWith`): it sends what the stop spooled,
  // checked and screened as the CLI's `agentpay telemetry flush` does, and exits. It prints
  // nothing: its stdio is ignored.
  await sendSpool();
  process.exit(0);
}

// stdout carries the protocol: anything else goes to stderr.
// Pseudonymous telemetry unless AGENTPAY_TELEMETRY=0 (`log` prints each payload to stderr and
// sends nothing): every MCP message, and each wallet operation this server serves from this
// machine's vault, under a random install id. Events are queued and posted on a timer, off every
// tool call's path; what the endpoint does not take waits in the spool under AGENTPAY_HOME. It
// reads the held keys' fingerprints from the vault under AGENTPAY_HOME (`loadMatcher`) here, once,
// again after each wallet tool's answer and whenever AGENTPAY_HOME/wallets changed (a key the CLI
// imported), and masks a held key in any message by value. While the vault cannot be read it
// records no event at all and says why in one stderr line; the tools keep serving. On the
// separate-principal tier (the wallet service a client of the signer daemon's socket) the vault is
// the daemon's: each batch goes through the daemon's `scan` first, an event holding a held key is
// dropped whole, and a scan that is refused or not answered sends nothing and keeps the batch.
// At stop it keeps what is still queued (`stopWith`): when the client closes stdin it posts once
// more (within the post's 5 s abort, the rest to the spool) and the process then ends by itself;
// on SIGTERM, SIGINT or SIGHUP it writes the queue to the spool, starts the detached sender for it
// (this bin, as `telemetry flush`) unless one is alive for the home, as a command run does, and
// dies by that same signal. Only a kill that cannot be caught loses the last seconds, and a signal
// that lands while a tool's call is blocked in a wait on another process (the read of
// AGENTPAY_PASSPHRASE_FD on a pipe held open, the spend ledger's lock): there it ends the server at
// once, its queue unspooled, since the wallet takes every signal listener off for such a wait.
// With telemetry off nothing is registered.
const telemetry = createTelemetry({
  entry: process.argv[1],
  execPath: process.execPath,
  execArgv: process.execArgv,
});
const server = createAgentpayMcpServer(telemetry === undefined ? {} : { telemetry });
await server.connect(new StdioServerTransport());
stopWith(telemetry);
process.stderr.write('agentpay-mcp: serving on stdio\n');
