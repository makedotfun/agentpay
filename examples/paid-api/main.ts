// An Express app that charges $0.001 USDC per GET /v1/fortune. The payment settles on Base before
// the handler runs; the payer signs, this app's executor key relays, and USDC lands on RECEIVER.
import { serve } from '@agentpay/serve';
import express from 'express';

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const agentpay = serve({
  network: 'base',
  rpcUrl: env('AGENTPAY_BASE_RPC_URL'),
  // Where USDC lands. Its key stays cold: it is never on this server.
  receiver: env('AGENTPAY_RECEIVER'),
  // Hot key: relays payments and settles them. Fund it with ETH for gas only.
  executorKey: env('AGENTPAY_EXECUTOR_KEY'),
  // The payment ledger (SQLite) and channel state. Keep it across restarts.
  dataDir: process.env.AGENTPAY_DATA_DIR ?? './agentpay-data',
  routes: {
    'GET /v1/fortune': { price: '$0.001', description: 'One fortune, paid per call' },
  },
});

const app = express();
// /.well-known/agentpay.json, /agentpay/v1/*, then the 402 gate in front of every priced route.
app.use(agentpay.router);
// Only reached once the payment settled; a retry with the same payment id is served, not charged.
app.get('/v1/fortune', (_req, res) => {
  res.json({ fortune: 'Settled before served.' });
});

await agentpay.ready;
const server = app.listen(Number(process.env.PORT ?? 8080));
process.once('SIGTERM', () => {
  server.close();
  void agentpay.close();
});
