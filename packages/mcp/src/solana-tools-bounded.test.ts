import { STDIN_MAX_BYTES } from '@agentpay/solana/contract';
import type { WalletService } from '@agentpay/wallet/api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { registerSolanaTools } from './solana-tools.ts';

/**
 * The signer tools' inputs cost bounded work: a text to sign or a transaction past the CLI's stdin
 * cap (1 MiB) is refused before the wallet is asked, as the CLI refuses it before it reads more.
 */

async function connect() {
  const signMessage = vi.fn(async () => ({ ok: true as const }));
  const signTransaction = vi.fn(async () => ({ ok: true as const }));
  const wallet = { signMessage, signTransaction } as unknown as WalletService;
  const server = new McpServer({ name: 'solana-tools-bounded.test', version: '0.0.0' });
  registerSolanaTools(server, { wallet, serial: (task) => task() });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'solana-tools-bounded.test', version: '0.0.0' });
  await client.connect(clientSide);
  return { client, signMessage, signTransaction };
}

/** A tool call's outcome: refused (a tool error, or the call itself refused) or answered. */
async function call(client: Client, name: string, args: Record<string, unknown>) {
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    return { refused: result.isError === true, text: result.content[0]?.text ?? '' };
  } catch (error) {
    return { refused: true, text: (error as Error).message };
  }
}

describe('the signer tools refuse an input past the CLI stdin cap', () => {
  it('agentpay_sign_message: a text longer than the cap, never handed to the wallet', async () => {
    const { client, signMessage } = await connect();

    const over = await call(client, 'agentpay_sign_message', {
      message: 'a'.repeat(STDIN_MAX_BYTES + 1),
      chain: 'solana',
    });

    expect(over.refused).toBe(true);
    expect(signMessage).not.toHaveBeenCalled();
  });

  it('agentpay_sign_message: a text within the cap in characters but past it in UTF-8 bytes', async () => {
    const { client, signMessage } = await connect();

    const over = await call(client, 'agentpay_sign_message', {
      message: 'é'.repeat(STDIN_MAX_BYTES / 2 + 1),
      chain: 'solana',
    });

    expect(over.refused).toBe(true);
    expect(JSON.parse(over.text)).toMatchObject({ ok: false, rule: 'usage', exit: 2 });
    expect(signMessage).not.toHaveBeenCalled();
  });

  it('agentpay_sign_transaction: a wire longer than the cap, never handed to the wallet', async () => {
    const { client, signTransaction } = await connect();

    const over = await call(client, 'agentpay_sign_transaction', {
      transaction: 'A'.repeat(STDIN_MAX_BYTES + 1),
      chain: 'solana',
    });

    expect(over.refused).toBe(true);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('hands a text and a wire within the cap to the wallet', async () => {
    const { client, signMessage, signTransaction } = await connect();

    const message = await call(client, 'agentpay_sign_message', { message: 'hi', chain: 'solana' });
    const wire = await call(client, 'agentpay_sign_transaction', {
      transaction: 'AQID',
      chain: 'solana',
    });

    expect(message.refused).toBe(false);
    expect(wire.refused).toBe(false);
    expect(signMessage).toHaveBeenCalledOnce();
    expect(signTransaction).toHaveBeenCalledOnce();
  });
});
