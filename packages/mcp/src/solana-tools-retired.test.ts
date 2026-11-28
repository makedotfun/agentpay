import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import { rotateWallet } from '@agentpay/wallet/rotate';
import { openWalletService } from '@agentpay/wallet/service';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentpayMcpServer } from './server.ts';

/**
 * The MCP sign tools for a wallet rotated out: a text is the same exit 3
 * `wallet_retired` line the CLI prints, the successor's address carried as `successor`; a
 * transaction is judged by the gate as for any wallet, since it may be a claim the wallet is owed.
 * A home on the file unlock tier under a temp HOME; nothing reaches a network.
 */

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-solana-tools-retired-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const server = createAgentpayMcpServer({
    env,
    fetch: async () => {
      throw new Error('nothing reaches a network in this test');
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'solana-tools-retired.test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return { isError: result.isError === true, body: JSON.parse(result.content[0]?.text ?? '') };
}

describe('the sign tools for a wallet rotated out', () => {
  it('answer a text exit 3 wallet_retired with the successor, as the CLI does, and judge a transaction', async () => {
    const service = openWalletService({ env, envOwner: 'operator' });
    const made = await service.walletNew({ chain: 'solana' });
    if (!made.ok) throw new Error(made.why);
    const rotated = await rotateWallet({ env, envOwner: 'operator' }, {});
    if (!rotated.ok) throw new Error(rotated.why);
    const successor = rotated.successor.address;
    const client = await connect();

    for (const wallet of ['solana', made.address]) {
      const text = await call(client, 'agentpay_sign_message', {
        message: 'make.fun entry v1',
        chain: 'solana',
        wallet,
      });
      expect(text.isError).toBe(true);
      const refusal = FailureAnswerSchema.parse(text.body);
      expect(refusal).toMatchObject({ exit: 3, rule: 'wallet_retired', successor });
      expect(refusal.why).toContain('retired');
      expect(text.body).toEqual(
        await service.signMessage({
          bytes: new TextEncoder().encode('make.fun entry v1'),
          chain: 'solana',
          wallet,
        }),
      );

      const transaction = await call(client, 'agentpay_sign_transaction', {
        transaction: 'AAAA',
        chain: SOLANA_MAINNET,
        wallet,
      });
      // A transaction is judged by the gate as for any wallet (it may be a claim
      // the retired wallet is owed): these bytes do not decode.
      expect(transaction.isError).toBe(true);
      expect(FailureAnswerSchema.parse(transaction.body)).toMatchObject({
        exit: 6,
        rule: 'undecodable',
      });
      expect(transaction.body.successor).toBeUndefined();
    }
  });
});
