import { failure, STDIN_MAX_BYTES, WIRE_ENCODINGS } from '@agentpay/solana/contract';
import { failureOf, type Outcome, type WalletService } from '@agentpay/wallet/api';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

/**
 * The signer tools: the `agentpay` CLI's `sign-message`, `sign-transaction` and
 * `wallet import --file`, as MCP tools over the same `WalletService`. Each answers the object the
 * CLI prints as its one line; a refusal is a tool error whose body is the contract's failure
 * object (`ok: false`, `code`, `exit`, `rule`, `why`, `approval_id?`). No tool takes key material:
 * an import names a file, and every answer is free of the key.
 */

export interface SolanaToolsContext {
  wallet: WalletService;
  /** The server's queue for calls that sign or count against the window. */
  serial: <T>(task: () => Promise<T>) => Promise<T>;
}

const CHAIN = z
  .string()
  .describe(
    'A Solana CAIP-2 id (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp is mainnet, ' +
      'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1 devnet) or bare "solana" for mainnet.',
  );
const WALLET = z
  .string()
  .optional()
  .describe("A wallet's name or address. Default: the Solana wallet in use.");
const ORIGIN = z
  .string()
  .optional()
  .describe(
    'The origin the request came from, e.g. https://make.fun: it picks the pinned rails the ' +
      'request is judged against and must agree with them. An assertion, never a grant.',
  );

export function registerSolanaTools(server: McpServer, ctx: SolanaToolsContext): void {
  server.registerTool(
    'agentpay_sign_message',
    {
      title: 'agentpay sign message',
      description:
        "Signs a text with a Solana wallet's key, as `agentpay sign-message` does: only a text " +
        'the pinned rails recognise (a sign-in, an entry, a wallet registration…) is signed, its ' +
        'UTF-8 bytes exactly as given; a control text (a merge, a payout change) is held for the ' +
        'owner. Answers the Ed25519 signature (base58), the signer, which text it was, and the ' +
        "key's tier.",
      inputSchema: {
        message: z
          .string()
          .max(STDIN_MAX_BYTES)
          .describe(
            'The exact text to sign; its UTF-8 bytes are signed, never rewritten. At most ' +
              `${STDIN_MAX_BYTES} bytes, as the CLI reads from stdin.`,
          ),
        chain: CHAIN,
        wallet: WALLET,
        origin: ORIGIN,
        keepTrailingNewline: z
          .boolean()
          .optional()
          .describe(
            'The text really ends in a newline: sign it with it. Default: a trailing newline is ' +
              'refused (exit 2), since it is usually not part of the text.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      contractAnswer(async () => {
        if (!input.message.isWellFormed()) {
          // A lone surrogate has no UTF-8 form: encoding it would rewrite the text.
          return failure(
            'text_unreadable',
            'message holds a lone UTF-16 surrogate, which has no UTF-8 bytes to sign',
          );
        }
        const bytes = new TextEncoder().encode(input.message);
        if (bytes.byteLength > STDIN_MAX_BYTES) {
          // The schema counts UTF-16 units; the cap the CLI holds a text to is in bytes.
          return failure('usage', `message holds more than ${STDIN_MAX_BYTES} bytes of UTF-8`);
        }
        return ctx.wallet.signMessage({
          bytes,
          chain: input.chain,
          wallet: input.wallet,
          origin: input.origin,
          keepTrailingNewline: input.keepTrailingNewline,
        });
      }),
  );

  server.registerTool(
    'agentpay_sign_transaction',
    {
      title: 'agentpay sign transaction',
      description:
        'Signs a Solana transaction, as `agentpay sign-transaction` does: the gate decodes it ' +
        'and allows it only when every effect on this wallet is explained by a pinned ' +
        'counterparty and inside the caps; it is counted against the daily window before the ' +
        "key is unlocked; only this wallet's signature slot is filled and the message bytes " +
        'never change. Answers the signed wire in the same encoding, its signature, the rail and ' +
        "the wallet's effects. Refusals carry the exit code and the rule; a held one names the " +
        'policy field that lifts it.',
      inputSchema: {
        transaction: z
          .string()
          .max(STDIN_MAX_BYTES)
          .describe(
            'The wire transaction with its signature slots, in `encoding`. At most ' +
              `${STDIN_MAX_BYTES} characters, as the CLI reads from stdin.`,
          ),
        chain: CHAIN,
        encoding: z
          .enum(WIRE_ENCODINGS)
          .optional()
          .describe('The wire encoding, kept in the answer. Default base64.'),
        wallet: WALLET,
        origin: ORIGIN,
        maxOut: z
          .string()
          .optional()
          .describe('The most USDC the transaction may send out of this wallet, e.g. "1.5".'),
        expectMessageSha256: z
          .string()
          .optional()
          .describe('The lowercase hex SHA-256 of the message bytes the caller built.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      contractAnswer(() =>
        ctx.serial(() =>
          ctx.wallet.signTransaction({
            transaction: input.transaction,
            chain: input.chain,
            encoding: input.encoding,
            wallet: input.wallet,
            origin: input.origin,
            maxOut: input.maxOut,
            expectMessageSha256: input.expectMessageSha256,
          }),
        ),
      ),
  );

  server.registerTool(
    'agentpay_wallet_import',
    {
      title: 'agentpay wallet import',
      description:
        'Seals a key file on this machine into the vault as a named wallet, as `agentpay wallet ' +
        'import --file` does: a Solana keypair (solana-keygen JSON, base58 or hex) or a 32-byte ' +
        'hex EVM key. Takes the path, never the key. Only with `retireSource: true` is the file ' +
        'overwritten and removed, once the sealed key has signed a test message; without it the ' +
        'file is kept, whatever its name or place, and the answer says the plaintext copy is ' +
        'still there. `copies` says where the key is now. The first wallet of its family is put ' +
        'in use.',
      inputSchema: {
        path: z.string().min(1).describe('The key file, absolute or relative to the server.'),
        name: z
          .string()
          .optional()
          .describe('The wallet name. Default: the family (solana, evm), then -2, -3.'),
        chain: z
          .string()
          .optional()
          .describe(
            'The family, needed only when the file holds 64 hex characters (a Solana seed or an ' +
              'EVM key): "solana", a solana:<genesis> id, or eip155:8453.',
          ),
        retireSource: z
          .boolean()
          .optional()
          .describe(
            'true: overwrite and remove the file after the import. Default: the file is kept.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (input) =>
      contractAnswer(() =>
        ctx.serial(() =>
          ctx.wallet.walletImport({
            file: input.path,
            name: input.name,
            chain: input.chain,
            retireSource: input.retireSource,
          }),
        ),
      ),
  );
}

/**
 * A service outcome as a tool result: the success line as the body, or a tool error whose body is
 * the contract's failure object. A throw is answered as the service answers one (`failureOf`): a
 * `WalletError` by its rule, anything else exit 1 `internal` with no detail, since it may come
 * from the key path.
 */
export async function contractAnswer(
  run: () => Promise<Outcome<{ ok: true }>>,
): Promise<CallToolResult> {
  let outcome: Outcome<{ ok: true }>;
  try {
    outcome = await run();
  } catch (error) {
    outcome = failureOf(error);
  }
  return {
    ...(outcome.ok ? {} : { isError: true }),
    content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
  };
}
