import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient, custom } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentpayMcpOptions, createAgentpayMcpServer } from './server.ts';

/**
 * agentpay_fetch pays through the wallet's `pay`, so a final 402
 * nothing was sent for (an x402 version 1 challenge in the body, or nothing the wallet can read)
 * is the wallet's `no_payable_offer` line, never the payee's 402 handed back as a fetched answer
 * (`isError` false, `status: 402`, `paid: []`), which is what it answered before. Base is
 * configured in full over an RPC that is down, so nothing reaches a chain; the payer is an EVM
 * wallet made through the tool, on the file tier.
 */

// biome-ignore lint/suspicious/noExplicitAny: assertions narrow it
type Answer = Record<string, any>;

const ORIGIN = 'https://payee.test';
const URL_ = `${ORIGIN}/v1/report?api_key=k3y`;

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-mcp-fetch-402-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
    AGENTPAY_TELEMETRY: '0',
    AGENTPAY_BASE_RPC_URL: 'http://base-rpc.test',
    AGENTPAY_BUDGET_PER_CALL: '2',
    AGENTPAY_BUDGET_PER_DAY: '10',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A Base RPC that is down: every request fails, and each method asked is recorded. */
function baseDown() {
  const asked: string[] = [];
  const client = createClient({
    transport: custom(
      {
        async request({ method }) {
          asked.push(method);
          throw new Error('connect ECONNREFUSED base-rpc.test');
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, asked };
}

/** The server over a payee answering every request with `answer()`, and an EVM wallet in use. */
async function connected(answer: () => Response) {
  const base = baseDown();
  const signatures: string[] = [];
  const options: AgentpayMcpOptions = {
    client: base.client,
    fetch: async (input, init) => {
      const header = new Request(input, init).headers.get('payment-signature');
      if (header !== null) signatures.push(header);
      return answer();
    },
  };
  const server = createAgentpayMcpServer({ env, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'fetch-402.test', version: '0.0.0' });
  await client.connect(clientSide);
  const evm = await call(client, 'agentpay_wallet_create', { name: 'evm', chain: 'base' });
  expect(evm.body).toMatchObject({ ok: true, in_use: true });
  return { client, base, signatures, payer: evm.body.address as string };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return {
    isError: result.isError === true,
    body: JSON.parse(result.content[0]?.text ?? '') as Answer,
  };
}

const fetched = (client: Client) =>
  call(client, 'agentpay_fetch', { url: URL_, method: 'GET', maxPrice: '1' });

const V1 = {
  x402Version: 1,
  error: 'X-PAYMENT header is required',
  accepts: [
    {
      scheme: 'exact',
      network: 'base-sepolia',
      maxAmountRequired: '10000',
      resource: URL_,
      payTo: '0x00000000000000000000000000000000000000b2',
      maxTimeoutSeconds: 60,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    },
  ],
};

describe('agentpay_fetch: a 402 it did not pay is no_payable_offer', () => {
  it('refuses an x402 version 1 challenge, naming its version and what it offered', async () => {
    const { client, base, signatures, payer } = await connected(() =>
      Response.json(V1, { status: 402 }),
    );

    const answer = await fetched(client);

    expect(answer.isError).toBe(true);
    expect(answer.body).toMatchObject({ ok: false, exit: 4, rule: 'no_payable_offer' });
    expect(answer.body.why).toContain(`${ORIGIN} offers nothing this wallet pays`);
    expect(answer.body.why).toContain(
      'it asks to be paid by x402 version 1 (its challenge in the response body), a version ' +
        'this wallet does not pay: it pays x402 version 2',
    );
    expect(answer.body.why).toContain('it offers exact on base-sepolia');
    expect(answer.body.why).toContain(`from ${payer}`);
    // What this wallet pays and that nothing was signed come before what the payee offered.
    expect(answer.body.why).toContain(
      '. Nothing was signed (offered: it asks to be paid by x402 version 1',
    );
    expect(answer.body.why).not.toContain('k3y');
    expect(answer.body).not.toHaveProperty('status');
    expect(signatures).toEqual([]);
    expect(base.asked).toEqual([]);
  });

  it('refuses a 402 with nothing the wallet can read', async () => {
    const { client, signatures } = await connected(
      () => new Response('Payment Required', { status: 402 }),
    );

    const answer = await fetched(client);

    expect(answer.isError).toBe(true);
    expect(answer.body).toMatchObject({ ok: false, exit: 4, rule: 'no_payable_offer' });
    expect(answer.body.why).toContain(
      'the 402 carries nothing this wallet can read: no x402 PAYMENT-REQUIRED offer, and no x402 ' +
        'challenge in its body',
    );
    expect(answer.body.why).toContain(
      '. Nothing was signed (offered: the 402 carries nothing this wallet can read',
    );
    expect(signatures).toEqual([]);
  });

  it('hands back any other status as the payee answered it, paying nothing', async () => {
    const { client, signatures } = await connected(() => Response.json(V1, { status: 404 }));

    const answer = await fetched(client);

    expect(answer.isError).toBe(false);
    expect(answer.body).toMatchObject({ status: 404, paid: [] });
    expect(JSON.parse(answer.body.body as string)).toMatchObject({ x402Version: 1 });
    expect(signatures).toEqual([]);
  });
});
