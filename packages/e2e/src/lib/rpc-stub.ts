// A loopback JSON-RPC stub for the offline surfaces: the Solana methods the wallet's chain reader
// and landing reader call, answered from a fixture's own `ChainReader` (a `fakeReader` or a
// `makefunReader`), and the few Base methods an exact USDC payment reads. The surface swaps the
// reader per row (`serve`), so the bin and the MCP server under test read the chain the fixture
// was built for, over real HTTP on 127.0.0.1, through their own RPC client.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ADDR } from '@agentpay/core';
import type {
  AccountOwnerInfo,
  ChainReader,
  SimulatedTokenBalance,
  SimulationResult,
} from '@agentpay/solana/gate';
import type { Address } from '@solana/kit';
import {
  decodeFunctionData,
  type Address as EvmAddress,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
  isAddressEqual,
  numberToHex,
  parseAbi,
} from 'viem';

/** The address lookup table program: its accounts are tables, never plain accounts. */
export const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
/** The Token program, whose accounts are answered `jsonParsed` as an RPC parses them. */
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw';
/** What `getBlockHeight` answers unless the stub is told otherwise. */
export const DEFAULT_BLOCK_HEIGHT = 300_000_000n;
/** The decimals every token balance is answered with (the fixtures' USDC). */
const DECIMALS = 6;
/** Base's chain id, as `eth_chainId` answers it. */
export const BASE_CHAIN_ID = 8453;

const USDC_ABI = [
  ...erc20Abi,
  ...parseAbi(['function isBlacklisted(address account) view returns (bool)']),
];

/** The Base half: an exact USDC payment reads the chain id, the payer's code and USDC. */
export interface BaseChain {
  payer: EvmAddress;
  /** USDC base units the payer holds. */
  usdc: bigint;
}

/** One request the stub answered, in order: the method and whether it answered an error. */
export interface StubCall {
  method: string;
  error: boolean;
}

export interface RpcStub {
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** Every request so far, in order. */
  readonly calls: readonly StubCall[];
  /** The Solana chain the next requests read; null answers every Solana method with an error. */
  serve(reader: ChainReader | null): void;
  /** The Base chain the next `eth_*` requests read; null answers them with an error. */
  base(chain: BaseChain | null): void;
  /** What `getBlockHeight` answers. */
  blockHeight(height: bigint): void;
  close(): Promise<void>;
}

interface Request {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** JSON with bigints written as JSON numbers, as kit's own RPC client reads integers. */
export function stringifyJson(value: unknown): string {
  const marked = JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `\u0000${v}` : v));
  return marked.replace(/"\\u0000(-?\d+)"/g, '$1');
}

/** An account as `getMultipleAccounts` with `jsonParsed` answers it; null when it does not exist. */
export function accountJson(info: AccountOwnerInfo | null | undefined): unknown {
  if (info === null || info === undefined) return null;
  const base = {
    owner: info.programOwner,
    lamports: info.lamports,
    executable: false,
    rentEpoch: 0,
    space: info.token === undefined ? 0 : 165,
  };
  const token = info.token;
  if (token === undefined) return { ...base, data: ['', 'base64'] };
  return {
    ...base,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner: token.owner,
          mint: token.mint,
          state: 'initialized',
          isNative: false,
          tokenAmount: tokenAmount(token.amount),
          ...(token.delegate === null
            ? {}
            : { delegate: token.delegate, delegatedAmount: tokenAmount(token.delegatedAmount) }),
          ...(token.closeAuthority === null ? {} : { closeAuthority: token.closeAuthority }),
        },
      },
    },
  };
}

/** A lookup table account as `jsonParsed` answers it. */
export function lookupTableJson(addresses: readonly string[]): unknown {
  return {
    owner: LOOKUP_TABLE_PROGRAM,
    lamports: 3_000_000n,
    executable: false,
    rentEpoch: 0,
    space: 56 + 32 * addresses.length,
    data: {
      program: 'address-lookup-table',
      space: 56 + 32 * addresses.length,
      parsed: {
        type: 'lookupTable',
        info: {
          addresses: [...addresses],
          deactivationSlot: '18446744073709551615',
          lastExtendedSlot: '1',
          lastExtendedSlotStartIndex: 0,
        },
      },
    },
  };
}

function tokenAmount(amount: bigint): Record<string, unknown> {
  const whole = amount / 10n ** BigInt(DECIMALS);
  const part = (amount % 10n ** BigInt(DECIMALS)).toString().padStart(DECIMALS, '0');
  const uiAmountString = `${whole}.${part}`.replace(/\.?0+$/, '') || '0';
  return { amount: amount.toString(), decimals: DECIMALS, uiAmountString };
}

function tokenRows(rows: readonly SimulatedTokenBalance[]): unknown[] {
  return rows.map((row) => ({
    accountIndex: row.accountIndex,
    mint: row.mint,
    ...(row.owner === null ? {} : { owner: row.owner }),
    programId: TOKEN_PROGRAM,
    uiTokenAmount: tokenAmount(row.amount),
  }));
}

/** A reader's simulation as `simulateTransaction` answers it for the requested `addresses`. */
export function simulationJson(result: SimulationResult): unknown {
  if (!result.ok) {
    return {
      err: JSON.parse(result.error) as unknown,
      logs: [...result.logs],
      accounts: null,
      unitsConsumed: 0n,
      returnData: null,
    };
  }
  return {
    err: null,
    logs: [...result.logs],
    accounts: result.postAccounts.map(accountJson),
    unitsConsumed: result.unitsConsumed ?? 0n,
    preBalances: [...result.preLamports],
    postBalances: [...result.postLamports],
    preTokenBalances: tokenRows(result.preTokenBalances),
    postTokenBalances: tokenRows(result.postTokenBalances),
    returnData: null,
  };
}

function stringList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new RpcError(-32602, `${what} is not a list of strings`);
  }
  return value;
}

function stringParam(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new RpcError(-32602, `${what} is not a string`);
  return value;
}

const context = { slot: 1n, apiVersion: '3.1.10' };

/**
 * One Solana request answered from `reader`. An address the reader holds as a lookup table is
 * answered as that table; an account the lookup-table program owns that the reader does not hold
 * as a table is answered null, as a table that does not exist (a fixture's chain lists the table
 * account beside the tables it resolves).
 */
async function solanaAnswer(
  reader: ChainReader,
  method: string,
  params: unknown[],
  height: bigint,
): Promise<unknown> {
  switch (method) {
    case 'getMultipleAccounts': {
      const addresses = stringList(params[0], 'the address list') as Address[];
      const [tables, owners] = await Promise.all([
        reader.lookupTables(addresses),
        reader.accountOwners(addresses),
      ]);
      return {
        context,
        value: addresses.map((address) => {
          const table = tables[address];
          if (table !== undefined) return lookupTableJson(table);
          const info = owners.get(address) ?? null;
          if (info?.programOwner === LOOKUP_TABLE_PROGRAM) return null;
          return accountJson(info);
        }),
      };
    }
    case 'simulateTransaction': {
      const wire = stringParam(params[0], 'the wire');
      const config = (params[1] ?? {}) as { accounts?: { addresses?: unknown } };
      const addresses = stringList(
        config.accounts?.addresses ?? [],
        'accounts.addresses',
      ) as Address[];
      return { context, value: simulationJson(await reader.simulate(wire, addresses)) };
    }
    case 'isBlockhashValid':
      return {
        context,
        value: await reader.isBlockhashValid(stringParam(params[0], 'the blockhash')),
      };
    case 'getBalance':
      return {
        context,
        value: await reader.balance(stringParam(params[0], 'the address') as Address),
      };
    case 'getBlockHeight':
      return height;
    case 'getSignatureStatuses':
      return { context, value: stringList(params[0], 'the signature list').map(() => null) };
    case 'getMinimumBalanceForRentExemption': {
      // The fixture's own rent figure (mainnet's unless its state says otherwise): never a
      // constant here, since mainnet and the local validator charge different rents.
      const bytes = Number(params[0]);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        throw new RpcError(-32602, 'the data size is not a byte count');
      }
      return await reader.rentExemptLamports(bytes);
    }
    case 'getTokenAccountBalance': {
      const amount = await reader.tokenBalance(
        stringParam(params[0], 'the token account') as Address,
      );
      // What an RPC answers for a token account that does not exist.
      if (amount === null) throw new RpcError(-32602, 'Invalid param: could not find account');
      return { context, value: tokenAmount(amount) };
    }
    default:
      throw new RpcError(-32601, `${method} is not served by the e2e RPC stub`);
  }
}

/** One Base request: the chain id, a plain EOA's code, USDC `balanceOf` and `isBlacklisted`. */
function baseAnswer(chain: BaseChain, method: string, params: unknown[]): unknown {
  switch (method) {
    case 'eth_chainId':
      return numberToHex(BASE_CHAIN_ID);
    case 'eth_getCode':
      return '0x';
    case 'eth_call': {
      const { to, data } = (params[0] ?? {}) as { to?: EvmAddress; data?: Hex };
      if (to === undefined || data === undefined || !isAddressEqual(to, ADDR.USDC)) {
        throw new RpcError(-32603, `eth_call to ${to ?? 'nothing'} is not served here`);
      }
      const call = decodeFunctionData({ abi: USDC_ABI, data });
      if (call.functionName === 'isBlacklisted') {
        return encodeFunctionResult({
          abi: USDC_ABI,
          functionName: 'isBlacklisted',
          result: false,
        });
      }
      if (call.functionName === 'balanceOf') {
        const [owner] = call.args as [EvmAddress];
        return encodeFunctionResult({
          abi: erc20Abi,
          functionName: 'balanceOf',
          result: isAddressEqual(owner, chain.payer) ? chain.usdc : 0n,
        });
      }
      throw new RpcError(-32603, `USDC.${call.functionName} is not served here`);
    }
    default:
      throw new RpcError(-32601, `${method} is not served by the e2e RPC stub`);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Starts the stub on 127.0.0.1 at a port the OS picks; it answers nothing until told what. */
export async function startRpcStub(): Promise<RpcStub> {
  let reader: ChainReader | null = null;
  let baseChain: BaseChain | null = null;
  let height = DEFAULT_BLOCK_HEIGHT;
  const calls: StubCall[] = [];

  async function answer(request: Request): Promise<Record<string, unknown>> {
    const id = request.id ?? null;
    const method = typeof request.method === 'string' ? request.method : '';
    const params = Array.isArray(request.params) ? (request.params as unknown[]) : [];
    try {
      let result: unknown;
      if (method.startsWith('eth_')) {
        if (baseChain === null) throw new RpcError(-32603, 'no Base chain is served now');
        result = baseAnswer(baseChain, method, params);
      } else {
        if (reader === null) throw new RpcError(-32603, 'no Solana chain is served now');
        result = await solanaAnswer(reader, method, params, height);
      }
      calls.push({ method, error: false });
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      calls.push({ method, error: true });
      const code = error instanceof RpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      return { jsonrpc: '2.0', id, error: { code, message } };
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        stringifyJson({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        }),
      );
      return;
    }
    const body = Array.isArray(parsed)
      ? await Promise.all(parsed.map((r) => answer(r as Request)))
      : await answer(parsed as Request);
    res.writeHead(200, { 'content-type': 'application/json' }).end(stringifyJson(body));
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    serve: (next) => {
      reader = next;
    },
    base: (next) => {
      baseChain = next;
    },
    blockHeight: (next) => {
      height = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
