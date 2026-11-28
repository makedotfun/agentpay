// Payee B: a third party running its own serve(), receiver = executor = B, selling one route,
// `POST /v1/invoice/:id` at X. startPayeeB spawns it hidden under the net tripwire; env carries
// its key, the fork, its data dir, the L1-fee wei and its port, and serve reads AGENTPAY_FAULTS
// itself. Like apps/api it reads the fork's clock, binds loopback, and drains on SIGTERM.
import { once } from 'node:events';
import { serve } from '@agentpay/serve';
import express from 'express';
import { createClient, type Hex, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getBlock } from 'viem/actions';
import { base } from 'viem/chains';
import { INVOICE_PATH, INVOICE_PRICE } from './invoice.ts';

const TAG = '[payee-b]';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

try {
  const key = required('AGENTPAY_PAYEE_KEY') as Hex;
  const rpcUrl = required('AGENTPAY_BASE_RPC_URL');
  const client = createClient({ chain: base, transport: http(rpcUrl) });
  const B = privateKeyToAccount(key).address;
  const served = serve(
    {
      network: 'base-fork',
      rpcUrl,
      receiver: B,
      executorKey: key,
      routes: {
        [`POST ${INVOICE_PATH}`]: {
          price: process.env.AGENTPAY_INVOICE_PRICE || INVOICE_PRICE,
          description: 'An invoice from payee B, a third party running serve() on its own key',
        },
      },
      dataDir: required('AGENTPAY_DATA_DIR'),
      l1FeeFixture: { l1Fee: required('AGENTPAY_L1_FEE_WEI') },
    },
    {
      client,
      channelClock: async () => Number((await getBlock(client, { blockTag: 'latest' })).timestamp),
    },
  );
  const app = express();
  app.disable('x-powered-by');
  app.use(served.router);
  // Reached only once serve's flow has verified (or, for agentpay-swap, settled) the payment.
  app.post(INVOICE_PATH, (req, res) => {
    res.json({ invoice: req.params.id, payee: B });
  });
  const server = app.listen(Number(required('PORT')), '127.0.0.1');
  await once(server, 'listening').catch(async (error: unknown) => {
    await served.close();
    throw error;
  });
  console.log(`${TAG} listening on http://127.0.0.1:${required('PORT')} (${B} relays)`);

  // In-flight requests finish (10 s at most), then serve closes its relayer, channels and ledger.
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${TAG} ${signal}: draining`);
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const timer = setTimeout(() => server.closeAllConnections(), 10_000);
    drained
      .then(() => {
        clearTimeout(timer);
        return served.close();
      })
      .then(
        () => {
          console.log(`${TAG} closed`);
          process.exit(0);
        },
        (error: unknown) => {
          console.error(`${TAG} close failed:`, error);
          process.exit(1);
        },
      );
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (error) {
  console.error(`${TAG} refusing to boot: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
