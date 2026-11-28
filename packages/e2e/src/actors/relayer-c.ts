// Relayer C: a neutral exit relayer on C's key. It broadcasts what a payer signed for it (an exit
// batch with executor = C: initiateWithdraw, or finalizeWithdraw plus its gas leg to C) to the
// payer, as a type-4 tx while the payer still needs its 7702 authorization. It is not serve():
// serve refuses third-party relaying at boot, so this ships in no package. startRelayerC spawns
// it hidden under the net tripwire, with C's key, the fork and its port in env.
//
// POST /relay {to, data, authorization?, gas?} simulates the call from C (a revert answers 422
// SIMULATION_REVERTED and sends nothing), signs, sends and answers with the mined receipt. A
// `gas` limit skips the simulation, so a tx that reverts still lands (the N7 row). Relays run one
// at a time: C's nonce never collides with itself.
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Authorization7702Schema, BASE, HealthDocSchema, toWire } from '@agentpay/core';
import { HEALTH_PATH } from '@agentpay/serve';
import {
  BaseError,
  createClient,
  ExecutionRevertedError,
  type Hex,
  http,
  isAddress,
  isHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  estimateFeesPerGas,
  estimateGas,
  getBlockNumber,
  getTransactionCount,
  sendRawTransaction,
  waitForTransactionReceipt,
} from 'viem/actions';
import { base } from 'viem/chains';
import { z } from 'zod';
import { revertDataOf } from '../fixtures/txlog.ts';

const TAG = '[relayer-c]';
/** What serve's broadcast adds to an estimate: it is exact only for the state it ran against. */
const GAS_HEADROOM_PCT = 20n;

const RelayBodySchema = z.object({
  to: z.string().refine((v) => isAddress(v), 'expected an address'),
  data: z.string().refine((v) => isHex(v), 'expected hex calldata'),
  authorization: Authorization7702Schema.optional(),
  gas: z.string().regex(/^\d+$/, 'expected a decimal gas limit').optional(),
});

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function messageOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage;
  return error instanceof Error ? error.message : String(error);
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

try {
  const account = privateKeyToAccount(required('AGENTPAY_RELAYER_KEY') as Hex);
  const C = account.address;
  const client = createClient({ chain: base, transport: http(required('AGENTPAY_BASE_RPC_URL')) });
  const port = Number(required('PORT'));

  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const relay = async (res: ServerResponse, raw: unknown): Promise<void> => {
    const parsed = RelayBodySchema.safeParse(raw);
    if (!parsed.success) {
      reply(res, 400, { code: 'BAD_REQUEST', detail: z.prettifyError(parsed.error) });
      return;
    }
    const { authorization } = parsed.data;
    const to = parsed.data.to as Hex;
    const data = parsed.data.data as Hex;
    const authorizationList = authorization === undefined ? undefined : [authorization];
    let gas: bigint;
    if (parsed.data.gas !== undefined) gas = BigInt(parsed.data.gas);
    else {
      try {
        const estimate = await estimateGas(client, {
          account: C,
          to,
          data,
          ...(authorizationList === undefined ? {} : { authorizationList }),
        });
        gas = estimate + (estimate * GAS_HEADROOM_PCT) / 100n;
      } catch (error) {
        if (error instanceof BaseError && error.walk((e) => e instanceof ExecutionRevertedError)) {
          reply(res, 422, {
            code: 'SIMULATION_REVERTED',
            detail: messageOf(error),
            data: revertDataOf(error) ?? null,
          });
          return;
        }
        throw error;
      }
    }
    const fees = await estimateFeesPerGas(client);
    const nonce = await getTransactionCount(client, { address: C, blockTag: 'pending' });
    const common = {
      chainId: BASE.id,
      nonce,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      to,
      data,
    };
    const signed = await account.signTransaction(
      authorizationList === undefined
        ? { ...common, type: 'eip1559' }
        : { ...common, type: 'eip7702', authorizationList },
    );
    const hash = await sendRawTransaction(client, { serializedTransaction: signed });
    console.log(`${TAG} sent ${hash} to ${to} (nonce ${nonce})`);
    const receipt = await waitForTransactionReceipt(client, { hash, pollingInterval: 250 });
    console.log(`${TAG} ${hash} ${receipt.status} in block ${receipt.blockNumber}`);
    reply(res, 200, {
      hash,
      status: receipt.status,
      block: receipt.blockNumber.toString(),
      gasUsed: receipt.gasUsed.toString(),
    });
  };

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://relayer-c').pathname;
    if (req.method === 'GET' && path === HEALTH_PATH) {
      getBlockNumber(client, { cacheTime: 0 }).then(
        (block) =>
          reply(
            res,
            200,
            toWire(HealthDocSchema, {
              chainId: BASE.id,
              block: block.toString(),
              receiver: C,
              executor: C,
              schemes: [],
              version: 'relayer-c',
            }),
          ),
        () => reply(res, 503, { code: 'RPC_UNAVAILABLE', detail: 'the fork did not answer' }),
      );
      return;
    }
    if (req.method === 'POST' && path === '/relay') {
      bodyOf(req)
        .then(
          (raw) => serial(() => relay(res, raw)),
          () => reply(res, 400, { code: 'BAD_REQUEST', detail: 'the body is not JSON' }),
        )
        .catch((error: unknown) => {
          console.error(`${TAG} relay failed:`, error);
          reply(res, 502, { code: 'RELAY_FAILED', detail: messageOf(error) });
        });
      return;
    }
    reply(res, 404, { code: 'NOT_FOUND', detail: `${req.method} ${path}` });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log(`${TAG} listening on http://127.0.0.1:${port} (${C} relays)`);

  // A relay in flight finishes first: its tx is already with the node.
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${TAG} ${signal}: draining`);
    server.close();
    server.closeIdleConnections();
    queue.then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (error) {
  console.error(`${TAG} refusing to boot: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
