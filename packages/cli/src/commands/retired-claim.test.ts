import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FailureAnswer, parseLine, type Verb } from '@agentpay/solana/contract';
import {
  claimForward,
  claimHousePaid,
  entryFeeHousePaid,
  type MakefunKeys,
  type MakefunTransaction,
  makefunKeys,
  makefunReader,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type {
  AccountOwnerInfo,
  ChainReader,
  SimulatedTokenBalance,
  SimulationResult,
} from '@agentpay/solana/gate';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import { MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * A wallet rotated out still collects what it is owed, through `run()` over the
 * real wallet service: a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier, Make.fun's signed
 * test rails served from a local Make.fun server's loopback origin, which the policy lists as
 * standing in for make.fun (a file for make.fun's own origin must be signed by make.fun's key once
 * agentpay ships it, and no test holds that key), and a JSON-RPC answer over the fixture's chain at
 * the built-in mainnet endpoint, through the service's fetch. The retired wallet signs a rails-explained claim
 * (the strict line, and a note on stderr saying what came in), and one forwarded on to its
 * successor (the note saying where it went); it refuses an entry fee and a claim forwarded to an
 * account the rails pin, each a token transfer of its own to someone its owner never listed.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = Date.parse(ISSUED) + 30_000;
const LOCAL = '127.0.0.1';
const LOCAL_ORIGIN = 'http://127.0.0.1:43613';
const WELL_KNOWN = `${LOCAL_ORIGIN}${RAILS_WELL_KNOWN_PATH}`;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw';

/** A Solana address as the reader takes it. */
type Address = Parameters<ChainReader['balance']>[0];

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-retired-claim-'));
  mkdirSync(join(root, 'user'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** JSON with bigints written as numbers, as an RPC answers them. */
function stringifyJson(value: unknown): string {
  const marked = JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `\u0000${v}` : v));
  return marked.replace(/"\\u0000(-?\d+)"/g, '$1');
}

function tokenAmount(amount: bigint): Record<string, unknown> {
  return { amount: amount.toString(), decimals: 6, uiAmountString: '0' };
}

/** An account as `getMultipleAccounts` with `jsonParsed` answers it; null when it does not exist. */
function accountJson(info: AccountOwnerInfo | null | undefined): unknown {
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

function tokenRows(rows: readonly SimulatedTokenBalance[]): unknown[] {
  return rows.map((row) => ({
    accountIndex: row.accountIndex,
    mint: row.mint,
    ...(row.owner === null ? {} : { owner: row.owner }),
    programId: TOKEN_PROGRAM,
    uiTokenAmount: tokenAmount(row.amount),
  }));
}

/**
 * A reader's simulation as `simulateTransaction` answers it, with the inner instructions it is
 * always asked for: none here (the fixture's programs make no token transfer of the retired
 * wallet's inside their calls).
 */
function simulationJson(result: SimulationResult): unknown {
  if (!result.ok) {
    return { err: JSON.parse(result.error) as unknown, logs: [...result.logs], accounts: null };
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
    innerInstructions: [],
    returnData: null,
  };
}

/** One JSON-RPC request answered from `reader`. */
async function answerOf(reader: ChainReader, method: string, params: unknown[]): Promise<unknown> {
  const context = { slot: 1 };
  const list = (params[0] ?? []) as Address[];
  switch (method) {
    case 'getMultipleAccounts': {
      const owners = await reader.accountOwners(list);
      return { context, value: list.map((a) => accountJson(owners.get(a))) };
    }
    case 'simulateTransaction': {
      const config = (params[1] ?? {}) as { accounts?: { addresses?: Address[] } };
      const simulated = await reader.simulate(String(params[0]), config.accounts?.addresses ?? []);
      return { context, value: simulationJson(simulated) };
    }
    case 'isBlockhashValid':
      return { context, value: await reader.isBlockhashValid(String(params[0])) };
    case 'getBalance':
      return { context, value: await reader.balance(String(params[0]) as Address) };
    case 'getMinimumBalanceForRentExemption':
      return await reader.rentExemptLamports(Number(params[0]));
    case 'getBlockHeight':
      return 300_000_000;
    case 'getSignatureStatuses':
      return { context, value: list.map(() => null) };
    default:
      throw new Error(`${method} is not served here`);
  }
}

interface Ran {
  exit: number;
  text: string;
  stderr: string;
}

/** A home whose web is the local Make.fun server's rails and an RPC over `chain.fx`'s chain. */
function homeOf() {
  const env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
  const chain: { fx: MakefunTransaction | undefined } = { fx: undefined };
  const fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === WELL_KNOWN) return new Response(railsFile);
    if (!url.startsWith(MAINNET_RPC_URL) || chain.fx === undefined) {
      return new Response('', { status: 404 });
    }
    const request = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params?: unknown[];
    };
    let body: Record<string, unknown>;
    try {
      body = {
        result: await answerOf(makefunReader(chain.fx), request.method, request.params ?? []),
      };
    } catch (error) {
      body = { error: { code: -32601, message: (error as Error).message } };
    }
    return new Response(stringifyJson({ jsonrpc: '2.0', id: request.id, ...body }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  const stdinOf = (text: string): CliStdin => ({
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text);
    },
  });
  return {
    chain,
    /** Lists the local Make.fun server as make.fun's stand-in in the policy, as the owner would. */
    listStandIn(): void {
      const file = join(env.AGENTPAY_HOME, 'policy.json');
      const policy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const publishers = [{ id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' }];
      writeFileSync(file, JSON.stringify({ ...policy, rails: { publishers } }), { mode: 0o600 });
    },
    async cli(argv: readonly string[], stdin = ''): Promise<Ran> {
      const writes: string[] = [];
      let stderr = '';
      const exit = await run(argv, {
        stdin: stdinOf(stdin),
        stdout: (text) => {
          writes.push(text);
        },
        stderr: (text) => {
          stderr += text;
        },
        env,
        cwd: root,
        service: {
          userHome: join(root, 'user'),
          keyring: async () => {
            throw new Error('no OS store in these tests');
          },
          fetch,
          now: () => new Date(NOW),
        },
      });
      expect(writes, 'exactly one stdout line').toHaveLength(1);
      return { exit, text: writes[0] ?? '', stderr };
    },
  };
}

function lineOf<V extends Verb>(verb: V, ran: Ran, exit: number) {
  const line = parseLine(verb, ran.text);
  expect(ran.exit, ran.text).toBe(exit);
  return line;
}

const SIGN_TX = ['sign-transaction', '--chain', 'solana', '--origin', LOCAL_ORIGIN] as const;

describe('a retired wallet through the CLI', () => {
  it('signs a claim, with a note on stderr, and refuses an entry fee as wallet_retired', async () => {
    const home = homeOf();
    const made = lineOf('wallet new', await home.cli(['wallet', 'new', '--chain', 'solana']), 0);
    if (!made.ok) throw new Error(made.why);
    const rotated = await home.cli(['wallet', 'rotate']);
    expect(rotated.exit, rotated.text).toBe(0);
    const successor = (JSON.parse(rotated.text) as { successor: { address: string } }).successor;
    home.listStandIn();
    const world = await makefunWorld({
      ...keys,
      wallet: { address: made.address } as unknown as MakefunKeys['wallet'],
    });

    // The claim: no token out of the retired wallet. The strict line, and the note beside it.
    const claim = await claimHousePaid(world);
    home.chain.fx = claim;
    const ran = await home.cli([...SIGN_TX, '--wallet', 'solana'], claim.wire);
    const signed = lineOf('sign-transaction', ran, 0);
    if (!signed.ok) throw new Error(ran.text);
    expect(signed.signer).toBe(made.address);
    expect(signed.effects.token_out).toEqual([]);
    expect(ran.stderr).toContain('wallet solana was retired at');
    expect(ran.stderr).toContain('it holds no token transfer of its own and loses no token, net');
    expect(ran.stderr).toContain('25 USDC came in to it');
    expect(ran.stderr).toContain(`solana-2 (${successor.address})`);
    expect(ran.stderr).toContain('agentpay wallet rotate --wallet solana --sweep');

    // The same claim forwarded in full to its successor: signed, the note saying where it went.
    const toSuccessor = await claimForward(world, successor.address as never, { shape: 'house' });
    home.chain.fx = toSuccessor;
    const forwarded = await home.cli([...SIGN_TX, '--wallet', 'solana'], toSuccessor.wire);
    if (!lineOf('sign-transaction', forwarded, 0).ok) throw new Error(forwarded.text);
    expect(forwarded.stderr).toContain(
      `it sent 25 USDC on to its successor solana-2 (${successor.address})`,
    );
    expect(forwarded.stderr).not.toContain('--sweep');

    // An entry fee sends USDC of its own to the house: refused, naming the successor.
    const fee = entryFeeHousePaid(world);
    home.chain.fx = fee;
    const refused = lineOf(
      'sign-transaction',
      await home.cli([...SIGN_TX, '--wallet', made.address], fee.wire),
      3,
    ) as FailureAnswer;
    expect(refused).toMatchObject({ rule: 'wallet_retired', successor: successor.address });
    expect(refused.why).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner listed',
    );

    // A claim whose whole amount goes on to Make.fun's fund nets zero, and is refused all the same.
    const toFund = await claimForward(world, keys.fund.address, { shape: 'house' });
    home.chain.fx = toFund;
    const pinned = lineOf(
      'sign-transaction',
      await home.cli([...SIGN_TX, '--wallet', 'solana'], toFund.wire),
      3,
    ) as FailureAnswer;
    expect(pinned).toMatchObject({ rule: 'wallet_retired', successor: successor.address });
    expect(pinned.why).toContain(`25 USDC to ${keys.fund.address}`);
  }, 60_000);
});
