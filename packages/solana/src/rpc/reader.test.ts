import {
  AccountRole,
  type Address,
  createNoopSigner,
  getAddressDecoder,
  getBase58Decoder,
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
} from '@solana/kit';
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  getAddressLookupTableEncoder,
} from '@solana-program/address-lookup-table';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  AccountState,
  findAssociatedTokenPda,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { describe, expect, it } from 'vitest';
import { SOLANA_DEVNET, SOLANA_MAINNET } from '../contract.ts';
import { decodeWire, resolveLookups } from '../decode.ts';
import {
  compileWire,
  fakeReader,
  freshBlockhash,
  transferCheckedInstruction,
} from '../fixtures.ts';
import type { ChainReader, SimulationResult } from '../gate/types.ts';
import {
  ChainReadError,
  createChainReader,
  createLandingReader,
  createLapseReader,
  DEVNET_RPC_URL,
  type FetchLike,
  type LapseReaderOptions,
  MAINNET_RPC_URL,
  nonZeroPercentile,
  ownerRpcUrl,
  publicRpcUrl,
  readPriorityFees,
  rpcOriginOf,
  rpcUrlFor,
  solanaRpcOverride,
  walletBalances,
} from '../rpc.ts';

const URL_ = 'http://127.0.0.1:8899';
const SYSTEM = '11111111111111111111111111111111';

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

interface Request {
  jsonrpc: string;
  id: unknown;
  method: string;
  params: unknown[];
}

/** What a fake RPC answers: a result, a JSON-RPC error, or raw response text. */
type Answer = { result: unknown } | { error: { code: number; message: string } } | { raw: string };

/** A fake transport: records each request body and answers from `handler`. No network. */
function fakeRpc(handler: (request: Request) => Answer) {
  const requests: Request[] = [];
  const urls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    urls.push(url);
    expect(init.method).toBe('POST');
    const request = JSON.parse(init.body) as Request;
    requests.push(request);
    const answer = handler(request);
    const body =
      'raw' in answer ? answer.raw : JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { reader: createChainReader({ rpcUrl: URL_, fetch }), requests, urls };
}

const context = { slot: 1 };

/** A request's method and params, to compare exactly. */
function body(request: Request | undefined) {
  expect(request?.jsonrpc).toBe('2.0');
  return { method: request?.method, params: request?.params };
}

function jsonParsedTokenAccount(info: Record<string, unknown>) {
  return {
    data: { program: 'spl-token', parsed: { type: 'account', info }, space: 165 },
    executable: false,
    lamports: 1_488_440,
    owner: TOKEN_PROGRAM_ADDRESS,
    rentEpoch: 0,
    space: 165,
  };
}

function uiAmount(amount: string) {
  return { amount, decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: amount };
}

async function expectReadError(
  promise: Promise<unknown>,
  kind: ChainReadError['kind'],
): Promise<ChainReadError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChainReadError);
    expect((error as ChainReadError).kind).toBe(kind);
    return error as ChainReadError;
  }
  throw new Error('expected a ChainReadError');
}

describe('createChainReader: request bodies and answers', () => {
  it('lookupTables: getMultipleAccounts jsonParsed; a missing or foreign account is absent', async () => {
    const [parsedTable, rawTable, missing, foreign] = [
      randomAddress(),
      randomAddress(),
      randomAddress(),
      randomAddress(),
    ];
    const parsedAddresses = [randomAddress(), randomAddress()];
    const rawAddresses = [randomAddress(), randomAddress(), randomAddress()];
    const rawBytes = getAddressLookupTableEncoder().encode({
      deactivationSlot: 18446744073709551615n,
      lastExtendedSlot: 5n,
      lastExtendedSlotStartIndex: 0,
      authority: null,
      addresses: rawAddresses,
    });
    const { reader, requests, urls } = fakeRpc(() => ({
      result: {
        context,
        value: [
          {
            data: {
              program: 'address-lookup-table',
              parsed: {
                type: 'lookupTable',
                info: {
                  addresses: parsedAddresses,
                  deactivationSlot: '18446744073709551615',
                  lastExtendedSlot: '5',
                  lastExtendedSlotStartIndex: 0,
                },
              },
              space: 56 + 64,
            },
            executable: false,
            lamports: 1_000_000,
            owner: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
            rentEpoch: 0,
            space: 120,
          },
          {
            data: [Buffer.from(rawBytes).toString('base64'), 'base64'],
            executable: false,
            lamports: 1_000_000,
            owner: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
            rentEpoch: 0,
            space: rawBytes.length,
          },
          null,
          {
            data: ['', 'base64'],
            executable: false,
            lamports: 1,
            owner: SYSTEM,
            rentEpoch: 0,
            space: 0,
          },
        ],
      },
    }));

    const tables = await reader.lookupTables([parsedTable, rawTable, missing, foreign]);
    expect(urls).toEqual([URL_]);
    expect(requests).toHaveLength(1);
    expect(body(requests[0])).toEqual({
      method: 'getMultipleAccounts',
      params: [
        [parsedTable, rawTable, missing, foreign],
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ],
    });
    expect(tables).toEqual({ [parsedTable]: parsedAddresses, [rawTable]: rawAddresses });
  });

  it('lookupTables: more than 100 tables go in requests of 100', async () => {
    const tables = Array.from({ length: 150 }, randomAddress);
    const { reader, requests } = fakeRpc((request) => ({
      result: { context, value: (request.params[0] as unknown[]).map(() => null) },
    }));
    expect(await reader.lookupTables(tables)).toEqual({});
    expect(requests.map((r) => (r.params[0] as unknown[]).length)).toEqual([100, 50]);
  });

  it('accountOwners: program owner, lamports, and the token state of a Token account', async () => {
    const [token, rawToken, plain, missing] = [
      randomAddress(),
      randomAddress(),
      randomAddress(),
      randomAddress(),
    ];
    const [owner, mint, delegate, closer] = [
      randomAddress(),
      randomAddress(),
      randomAddress(),
      randomAddress(),
    ];
    const rawBytes = getTokenEncoder().encode({
      mint,
      owner,
      amount: 7n,
      delegate: null,
      state: AccountState.Initialized,
      isNative: null,
      delegatedAmount: 0n,
      closeAuthority: closer,
    });
    const { reader, requests } = fakeRpc(() => ({
      result: {
        context,
        value: [
          jsonParsedTokenAccount({
            isNative: false,
            mint,
            owner,
            state: 'initialized',
            tokenAmount: uiAmount('1500000'),
            delegate,
            delegatedAmount: uiAmount('250000'),
            closeAuthority: closer,
          }),
          {
            data: [Buffer.from(rawBytes).toString('base64'), 'base64'],
            executable: false,
            lamports: 1_488_440,
            owner: TOKEN_PROGRAM_ADDRESS,
            rentEpoch: 0,
            space: 165,
          },
          {
            data: ['', 'base64'],
            executable: false,
            lamports: 5_000,
            owner: SYSTEM,
            rentEpoch: 0,
            space: 0,
          },
          null,
        ],
      },
    }));

    const owners = await reader.accountOwners([token, rawToken, plain, missing]);
    expect(body(requests[0])).toEqual({
      method: 'getMultipleAccounts',
      params: [
        [token, rawToken, plain, missing],
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ],
    });
    expect([...owners.keys()]).toEqual([token, rawToken, plain, missing]);
    expect(owners.get(token)).toEqual({
      programOwner: TOKEN_PROGRAM_ADDRESS,
      lamports: 1_488_440n,
      token: {
        owner,
        mint,
        delegate,
        delegatedAmount: 250_000n,
        closeAuthority: closer,
        amount: 1_500_000n,
      },
    });
    expect(owners.get(rawToken)).toEqual({
      programOwner: TOKEN_PROGRAM_ADDRESS,
      lamports: 1_488_440n,
      token: {
        owner,
        mint,
        delegate: null,
        delegatedAmount: 0n,
        closeAuthority: closer,
        amount: 7n,
      },
    });
    expect(owners.get(plain)).toEqual({ programOwner: SYSTEM, lamports: 5_000n });
    expect(owners.get(missing)).toBeNull();
  });

  it('isBlockhashValid', async () => {
    const blockhash = randomAddress();
    const { reader, requests } = fakeRpc(() => ({ result: { context, value: false } }));
    expect(await reader.isBlockhashValid(blockhash)).toBe(false);
    expect(body(requests[0])).toEqual({
      method: 'isBlockhashValid',
      params: [blockhash, { commitment: 'confirmed' }],
    });
  });

  it('latestBlockhash: getLatestBlockhash at confirmed, the mainnet answer recorded as it came', async () => {
    // Recorded from api.mainnet.solana.com on 2026-11-24T06:56Z (Agave 4.4.0).
    const recorded =
      '{"jsonrpc":"2.0","result":{"context":{"apiVersion":"4.4.0","slot":473251796},"value":{"blockhash":"2PyTqBx2oGG2Uso73cuK98Qmfnr3d5E8UMCJYGKxzLbN","lastValidBlockHeight":451265118}},"id":ID}';
    const { reader, requests } = fakeRpc((request) => ({
      raw: recorded.replace('ID', JSON.stringify(request.id)),
    }));
    expect(await reader.latestBlockhash()).toEqual({
      blockhash: '2PyTqBx2oGG2Uso73cuK98Qmfnr3d5E8UMCJYGKxzLbN',
      lastValidBlockHeight: 451_265_118n,
    });
    expect(body(requests[0])).toEqual({
      method: 'getLatestBlockhash',
      params: [{ commitment: 'confirmed' }],
    });

    for (const value of [
      { blockhash: 'not a blockhash', lastValidBlockHeight: 1 },
      { blockhash: '2PyTqBx2oGG2Uso73cuK98Qmfnr3d5E8UMCJYGKxzLbN', lastValidBlockHeight: 'soon' },
      { lastValidBlockHeight: 1 },
    ]) {
      const odd = fakeRpc(() => ({ result: { context, value } }));
      await expectReadError(odd.reader.latestBlockhash(), 'malformed');
    }
  });

  it('balance: getBalance, read as an exact bigint', async () => {
    const wallet = randomAddress();
    const { reader, requests } = fakeRpc((request) => ({
      // Above 2^53: read from the JSON text, never through a float.
      raw: `{"jsonrpc":"2.0","id":${JSON.stringify(request.id)},"result":{"context":{"slot":1},"value":9007199254740993}}`,
    }));
    expect(await reader.balance(wallet)).toBe(9_007_199_254_740_993n);
    expect(body(requests[0])).toEqual({
      method: 'getBalance',
      params: [wallet, { commitment: 'confirmed' }],
    });
  });

  it('tokenBalance: getTokenAccountBalance; an account that does not exist is null', async () => {
    const account = randomAddress();
    const { reader, requests } = fakeRpc(() => ({
      result: { context, value: uiAmount('1500000') },
    }));
    expect(await reader.tokenBalance(account)).toBe(1_500_000n);
    expect(body(requests[0])).toEqual({
      method: 'getTokenAccountBalance',
      params: [account, { commitment: 'confirmed' }],
    });

    const gone = fakeRpc(() => ({
      error: { code: -32602, message: 'Invalid param: could not find account' },
    }));
    expect(await gone.reader.tokenBalance(account)).toBeNull();

    const notToken = fakeRpc(() => ({
      error: { code: -32602, message: 'Invalid param: not a Token account' },
    }));
    await expectReadError(notToken.reader.tokenBalance(account), 'rpc');
  });

  it('rentExemptLamports: getMinimumBalanceForRentExemption, read once per size for the reader', async () => {
    // Mainnet's answer on 2026-11-24: (128 + bytes) x 5 080.
    const { reader, requests } = fakeRpc((request) => ({
      result: (128 + Number(request.params[0])) * 5_080,
    }));
    expect(await reader.rentExemptLamports(165)).toBe(1_488_440n);
    expect(body(requests[0])).toEqual({
      method: 'getMinimumBalanceForRentExemption',
      params: [165, { commitment: 'confirmed' }],
    });
    const [again, zero] = await Promise.all([
      reader.rentExemptLamports(165),
      reader.rentExemptLamports(0),
    ]);
    expect([again, zero]).toEqual([1_488_440n, 650_240n]);
    expect(requests.map((r) => r.params[0])).toEqual([165, 0]);
  });

  it('rentExemptLamports: whatever the cluster answers, and a failed read is asked again', async () => {
    // A local solana-test-validator 3.1.10 answers (128 + bytes) x 6 960.
    let fail = true;
    const { reader, requests } = fakeRpc(() =>
      fail ? { error: { code: -32005, message: 'Node is behind' } } : { result: 2_039_280 },
    );
    await expectReadError(reader.rentExemptLamports(165), 'rpc');
    fail = false;
    expect(await reader.rentExemptLamports(165)).toBe(2_039_280n);
    expect(await reader.rentExemptLamports(165)).toBe(2_039_280n);
    expect(requests).toHaveLength(2);
  });

  it('rentExemptLamports: a size that is not a byte count, or an answer that is not an integer, is malformed', async () => {
    const { reader, requests } = fakeRpc(() => ({ result: 'lots' }));
    await expectReadError(reader.rentExemptLamports(-1), 'malformed');
    await expectReadError(reader.rentExemptLamports(1.5), 'malformed');
    expect(requests).toHaveLength(0);
    await expectReadError(reader.rentExemptLamports(165), 'malformed');
  });
});

// ---------------------------------------------------------------------------------------------
// simulate on both answer shapes

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as Address;
const BPF_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111' as Address;
/** u64::MAX, as a JSON number reads it (the RPC writes 18446744073709551615). */
const RENT_EXEMPT_EPOCH = 2 ** 64 - 1;

function systemAccount(lamports: number) {
  return {
    data: ['', 'base64'],
    executable: false,
    lamports,
    owner: SYSTEM,
    rentEpoch: RENT_EXEMPT_EPOCH,
    space: 0,
  };
}

function programAccount() {
  return {
    data: ['', 'base64'],
    executable: true,
    lamports: 1,
    owner: BPF_LOADER,
    rentEpoch: RENT_EXEMPT_EPOCH,
    space: 36,
  };
}

function mintAccount() {
  return {
    data: {
      program: 'spl-token',
      parsed: {
        type: 'mint',
        info: {
          decimals: 6,
          freezeAuthority: null,
          isInitialized: true,
          mintAuthority: null,
          supply: '1000000000',
        },
      },
      space: 82,
    },
    executable: false,
    lamports: 1_066_800,
    owner: TOKEN_PROGRAM_ADDRESS,
    rentEpoch: RENT_EXEMPT_EPOCH,
    space: 82,
  };
}

interface Holding {
  mint: Address;
  owner: Address;
  amount: bigint;
}

/** A token account the RPC could not parse, as `[base64, 'base64']`; Token-2022 with an extension. */
function rawTokenAccount(program: Address, holding: Holding) {
  const base = new Uint8Array(
    getTokenEncoder().encode({
      ...holding,
      delegate: null,
      state: AccountState.Initialized,
      isNative: null,
      delegatedAmount: 0n,
      closeAuthority: null,
    }),
  );
  // Token-2022: the account-type byte (2, an account) and one extension's type and length.
  const bytes = program === TOKEN_2022 ? new Uint8Array([...base, 2, 7, 0, 0, 0]) : base;
  return {
    data: [Buffer.from(bytes).toString('base64'), 'base64'],
    executable: false,
    lamports: 1_488_440,
    owner: program,
    rentEpoch: 0,
    space: bytes.length,
  };
}

function parsedTokenAccount(holding: Holding) {
  return jsonParsedTokenAccount({
    isNative: false,
    mint: holding.mint,
    owner: holding.owner,
    state: 'initialized',
    tokenAmount: uiAmount(holding.amount.toString()),
  });
}

type ChainAccounts = Readonly<Record<string, unknown>>;

/**
 * A TransferChecked from the wallet's token account and a Token-2022 instruction on another of its
 * token accounts, with the chain before and after it. Version 0 loads every non-program account
 * but the wallet from one lookup table.
 */
async function transferScenario(version: 'legacy' | 0) {
  const [wallet, payee, mint, mint2022, source, destination, extended, table] = Array.from(
    { length: 8 },
    randomAddress,
  ) as [Address, Address, Address, Address, Address, Address, Address, Address];
  const instructions = [
    transferCheckedInstruction({
      source,
      mint,
      destination,
      authority: wallet,
      amount: 1_500_000n,
      decimals: 6,
      owner: payee,
    }),
    {
      programAddress: TOKEN_2022,
      accounts: [{ address: extended, role: AccountRole.WRITABLE }],
      data: new Uint8Array([0]),
    },
  ];
  const lookupTables = version === 0 ? { [table]: [source, destination, mint, extended] } : {};
  const { wire } = compileWire({
    version,
    feePayer: wallet,
    instructions,
    ...(version === 0 ? { lookupTables } : {}),
  });
  const decoded = await resolveLookups(decodeWire(wire, 'base64'), fakeReader({ lookupTables }));
  const keys = decoded.accounts.map((a) => a.address);
  const loaded = decoded.accounts.filter((a) => a.lookup !== null);
  const loadedAddresses = {
    writable: loaded.filter((a) => a.writable).map((a) => a.address),
    readonly: loaded.filter((a) => !a.writable).map((a) => a.address),
  };

  const holdingsBefore: Record<string, Holding> = {
    [source]: { mint, owner: wallet, amount: 2_000_000n },
    [destination]: { mint, owner: payee, amount: 0n },
    [extended]: { mint: mint2022, owner: wallet, amount: 9n },
  };
  const holdingsAfter: Record<string, Holding> = {
    ...holdingsBefore,
    [source]: { mint, owner: wallet, amount: 500_000n },
    [destination]: { mint, owner: payee, amount: 1_500_000n },
  };
  const chain = (walletLamports: number, holdings: Record<string, Holding>): ChainAccounts => ({
    [wallet]: systemAccount(walletLamports),
    [source]: parsedTokenAccount(holdings[source] as Holding),
    [destination]: rawTokenAccount(TOKEN_PROGRAM_ADDRESS, holdings[destination] as Holding),
    [extended]: rawTokenAccount(TOKEN_2022, holdings[extended] as Holding),
    [mint]: mintAccount(),
    [TOKEN_PROGRAM_ADDRESS]: programAccount(),
    [TOKEN_2022]: programAccount(),
  });
  // Requested but not in the transaction: its state is the pre-read's.
  const bystander = randomAddress();
  const before = { ...chain(10_000_000, holdingsBefore), [bystander]: systemAccount(42) };
  const after = chain(9_995_000, holdingsAfter);

  const lamportsOf = (accounts: ChainAccounts) =>
    keys.map((key) => BigInt((accounts[key] as { lamports?: number } | undefined)?.lamports ?? 0));
  const rowsOf = (holdings: Record<string, Holding>) =>
    keys.flatMap((key, accountIndex) => {
      const holding = holdings[key];
      return holding ? [{ accountIndex, ...holding }] : [];
    });
  /** The RPC's own rows, in account-key order, as Agave lists them. */
  const rpcRowsOf = (holdings: Record<string, Holding>) =>
    rowsOf(holdings).map(({ accountIndex, mint, owner, amount }) => ({
      accountIndex,
      mint,
      owner,
      programId: keys[accountIndex] === extended ? TOKEN_2022 : TOKEN_PROGRAM_ADDRESS,
      uiTokenAmount: uiAmount(amount.toString()),
    }));

  const closed = randomAddress();
  const requested = [wallet, source, closed, bystander];
  const logs = ['Program log: Instruction: TransferChecked'];
  /** The full answer (mainnet's shape) for a simulation asking `addresses`. */
  const answer = (addresses: readonly string[]) => ({
    accounts: addresses.map((a) => after[a] ?? null),
    err: null,
    fee: 5000,
    innerInstructions: [],
    loadedAccountsDataSize: 1_024,
    loadedAddresses,
    logs,
    postBalances: lamportsOf(after).map(Number),
    postTokenBalances: rpcRowsOf(holdingsAfter),
    preBalances: lamportsOf(before).map(Number),
    preTokenBalances: rpcRowsOf(holdingsBefore),
    replacementBlockhash: null,
    returnData: null,
    unitsConsumed: 6_200,
  });

  const expected: SimulationResult = {
    ok: true,
    unitsConsumed: 6_200n,
    preLamports: lamportsOf(before),
    postLamports: lamportsOf(after),
    preTokenBalances: rowsOf(holdingsBefore),
    postTokenBalances: rowsOf(holdingsAfter),
    postAccounts: [
      { programOwner: SYSTEM as Address, lamports: 9_995_000n },
      {
        programOwner: TOKEN_PROGRAM_ADDRESS,
        lamports: 1_488_440n,
        token: {
          owner: wallet,
          mint,
          delegate: null,
          delegatedAmount: 0n,
          closeAuthority: null,
          amount: 500_000n,
        },
      },
      null,
      { programOwner: SYSTEM as Address, lamports: 42n },
    ],
    logs,
    innerTransfers: [],
  };

  const lookupTableAccount = {
    data: {
      program: 'address-lookup-table',
      parsed: {
        type: 'lookupTable',
        info: {
          addresses: lookupTables[table] ?? [],
          deactivationSlot: '18446744073709551615',
          lastExtendedSlot: '5',
          lastExtendedSlotStartIndex: 0,
        },
      },
      space: 56 + 32 * 4,
    },
    executable: false,
    lamports: 1_000_000,
    owner: ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
    rentEpoch: 0,
    space: 56 + 32 * 4,
  };

  return {
    wire,
    keys,
    wallet,
    table,
    closed,
    bystander,
    requested,
    before,
    after,
    answer,
    expected,
    lookupTableAccount,
  };
}

type Scenario = Awaited<ReturnType<typeof transferScenario>>;
type Shape = 'omitted' | 'null' | 'empty';
type Simulated = Record<string, unknown>;

/** The answer without its balance arrays: left out, null, or empty. */
function withoutBalances(answer: Simulated, shape: Shape): Simulated {
  const out = { ...answer };
  for (const key of ['preBalances', 'postBalances', 'preTokenBalances', 'postTokenBalances']) {
    if (shape === 'omitted') delete out[key];
    else out[key] = shape === 'null' ? null : [];
  }
  return out;
}

/** Full lamport lists and empty token lists, on a transaction that moves tokens. */
function withoutTokenRows(answer: Simulated): Simulated {
  return { ...answer, preTokenBalances: [], postTokenBalances: [] };
}

/**
 * An RPC over a scenario: `getMultipleAccounts` answers the chain before (and the lookup table);
 * a simulation answers `reshape` of the full answer for the addresses it asks.
 */
function scenarioRpc(scenario: Scenario, reshape: (answer: Simulated) => Simulated = (a) => a) {
  return fakeRpc((request) => {
    if (request.method === 'getMultipleAccounts') {
      const addresses = request.params[0] as string[];
      return {
        result: {
          context,
          value: addresses.map((a) =>
            a === scenario.table ? scenario.lookupTableAccount : (scenario.before[a] ?? null),
          ),
        },
      };
    }
    const asked = (request.params[1] as { accounts: { addresses: string[] } }).accounts.addresses;
    return { result: { context, value: reshape(scenario.answer(asked)) } };
  });
}

function simulateConfig(addresses: readonly string[]) {
  return {
    encoding: 'base64',
    sigVerify: false,
    replaceRecentBlockhash: false,
    innerInstructions: true,
    accounts: { addresses, encoding: 'jsonParsed' },
    commitment: 'confirmed',
  };
}

/** The requests made to one method, as method and params. */
function requestsTo(requests: readonly Request[], method: string) {
  return requests.filter((r) => r.method === method).map(body);
}

// The 1-unit USDC TransferChecked recorded on 2026-11-23 from api.mainnet.solana.com (Agave
// 4.4.0), simulated unsigned with the blockhash replaced; nothing was signed or sent. Public
// addresses: a funded exchange wallet and two of its USDC token accounts.
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as Address;
const HOLDER = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9' as Address;
const HOLDER_SOURCE = '2ocS3orPq3jyszjsJ4NozKWyhdotr3csDjAizmkj65aH' as Address;
const HOLDER_DESTINATION = '3MU8CwCqv82fAvufNDY3vwvfCGqSUMbq7Qexr4hofXG1' as Address;

function usdcAccount(amount: string) {
  return {
    data: {
      program: 'spl-token',
      parsed: {
        type: 'account',
        info: {
          isNative: false,
          mint: USDC,
          owner: HOLDER,
          state: 'initialized',
          tokenAmount: uiAmount(amount),
        },
      },
      space: 165,
    },
    executable: false,
    lamports: 2_500_000,
    owner: TOKEN_PROGRAM_ADDRESS,
    rentEpoch: RENT_EXEMPT_EPOCH,
    space: 165,
  };
}

function usdcRow(accountIndex: number, amount: string) {
  return {
    accountIndex,
    mint: USDC,
    owner: HOLDER,
    programId: TOKEN_PROGRAM_ADDRESS,
    uiTokenAmount: uiAmount(amount),
  };
}

/**
 * The recorded transfer: the answer as it came, and the states around it. `preSourceAmount` is
 * what the pre-read, a moment apart from the simulation, shows in the source.
 */
function recordedUsdcTransfer(preSourceAmount = '223113300') {
  const { wire } = compileWire({
    version: 0,
    feePayer: HOLDER,
    instructions: [
      transferCheckedInstruction({
        source: HOLDER_SOURCE,
        mint: USDC,
        destination: HOLDER_DESTINATION,
        authority: HOLDER,
        amount: 1n,
        decimals: 6,
        owner: HOLDER,
      }),
    ],
  });
  const mint = { ...mintAccount(), lamports: 563_101_605_301 };
  const tokenProgram = { ...programAccount(), lamports: 240_130_698 };
  const before: ChainAccounts = {
    [HOLDER]: systemAccount(65_864_510_077),
    [HOLDER_SOURCE]: usdcAccount(preSourceAmount),
    [HOLDER_DESTINATION]: usdcAccount('0'),
    [USDC]: mint,
    [TOKEN_PROGRAM_ADDRESS]: tokenProgram,
  };
  const after: ChainAccounts = {
    ...before,
    [HOLDER]: systemAccount(65_864_505_077),
    [HOLDER_SOURCE]: usdcAccount('223113299'),
    [HOLDER_DESTINATION]: usdcAccount('1'),
  };
  const recorded: Simulated = {
    err: null,
    fee: 5000,
    innerInstructions: [],
    loadedAccountsDataSize: 149,
    loadedAddresses: { readonly: [], writable: [] },
    logs: [
      'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]',
      'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed 105 of 200000 compute units',
      'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success',
    ],
    preBalances: [65864510077, 2500000, 2500000, 563101605301, 240130698],
    postBalances: [65864505077, 2500000, 2500000, 563101605301, 240130698],
    preTokenBalances: [usdcRow(1, '223113300'), usdcRow(2, '0')],
    postTokenBalances: [usdcRow(1, '223113299'), usdcRow(2, '1')],
    replacementBlockhash: null,
    returnData: null,
    unitsConsumed: 105,
  };
  const rpc = (reshape: (answer: Simulated) => Simulated = (a) => a) =>
    fakeRpc((request) => {
      const addresses =
        request.method === 'getMultipleAccounts'
          ? (request.params[0] as string[])
          : (request.params[1] as { accounts: { addresses: string[] } }).accounts.addresses;
      if (request.method === 'getMultipleAccounts') {
        return { result: { context, value: addresses.map((a) => before[a] ?? null) } };
      }
      const accounts = addresses.map((a) => after[a] ?? null);
      return { result: { context, value: reshape({ ...recorded, accounts }) } };
    });
  const row = (accountIndex: number, amount: bigint) => ({
    accountIndex,
    mint: USDC,
    owner: HOLDER,
    amount,
  });
  return { wire, recorded, rpc, row };
}

const RECORDED_LAMPORTS = {
  preLamports: [65_864_510_077n, 2_500_000n, 2_500_000n, 563_101_605_301n, 240_130_698n],
  postLamports: [65_864_505_077n, 2_500_000n, 2_500_000n, 563_101_605_301n, 240_130_698n],
};

describe('createChainReader: simulate', () => {
  it('request bodies: every key and requested address read before, exactly the keys simulated', async () => {
    const scenario = await transferScenario('legacy');
    const { reader, requests } = scenarioRpc(scenario);
    expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual(scenario.expected);
    expect(requests).toHaveLength(2);
    expect(requestsTo(requests, 'getMultipleAccounts')).toEqual([
      {
        method: 'getMultipleAccounts',
        params: [
          [...scenario.keys, scenario.closed, scenario.bystander],
          { encoding: 'jsonParsed', commitment: 'confirmed' },
        ],
      },
    ]);
    // The RPC refuses more addresses than the message has keys ("Too many accounts provided").
    expect(requestsTo(requests, 'simulateTransaction')).toEqual([
      { method: 'simulateTransaction', params: [scenario.wire, simulateConfig(scenario.keys)] },
    ]);
  });

  it('a failed simulation is ok:false with the error as JSON text', async () => {
    const scenario = await transferScenario('legacy');
    const { reader } = scenarioRpc(scenario, () => ({
      err: { InstructionError: [1, { Custom: 1 }] },
      logs: ['Program log: insufficient funds'],
      accounts: null,
      preBalances: null,
      postBalances: null,
      preTokenBalances: null,
      postTokenBalances: null,
      loadedAddresses: null,
      fee: null,
      replacementBlockhash: null,
      returnData: null,
    }));
    expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual({
      ok: false,
      error: '{"InstructionError":[1,{"Custom":1}]}',
      logs: ['Program log: insufficient funds'],
    });
  });

  it('a wire that does not decode is malformed before any request', async () => {
    const { reader, requests } = fakeRpc(() => ({ result: { context, value: [] } }));
    const error = await expectReadError(reader.simulate('AAAA', []), 'malformed');
    expect(error.method).toBe('simulateTransaction');
    expect(requests).toHaveLength(0);
  });

  it('the System transfer recorded from mainnet (Agave 4.4.0) maps as it came', async () => {
    // Recorded 2026-11-23: 1 000 000 lamports, simulated unsigned with the blockhash replaced;
    // addresses swapped for fresh ones.
    const [payer, recipient] = [randomAddress(), randomAddress()];
    const { wire } = compileWire({
      version: 0,
      feePayer: payer,
      instructions: [
        getTransferSolInstruction({
          source: createNoopSigner(payer),
          destination: recipient,
          amount: 1_000_000n,
        }),
      ],
    });
    const systemProgram = {
      data: ['', 'base64'],
      executable: true,
      lamports: 1,
      owner: 'NativeLoader1111111111111111111111111111111',
      rentEpoch: RENT_EXEMPT_EPOCH,
      space: 14,
    };
    const before: ChainAccounts = {
      [payer]: systemAccount(65864510077),
      [SYSTEM]: systemProgram,
    };
    const after: ChainAccounts = {
      ...before,
      [payer]: systemAccount(65863505077),
      [recipient]: systemAccount(1000000),
    };
    const { reader } = fakeRpc((request) => {
      if (request.method === 'getMultipleAccounts') {
        const addresses = request.params[0] as string[];
        return { result: { context, value: addresses.map((a) => before[a] ?? null) } };
      }
      const asked = (request.params[1] as { accounts: { addresses: string[] } }).accounts.addresses;
      return {
        result: {
          context: { apiVersion: '4.4.0', slot: 473098923 },
          value: {
            accounts: asked.map((a) => after[a] ?? null),
            err: null,
            fee: 5000,
            innerInstructions: [],
            loadedAccountsDataSize: 149,
            loadedAddresses: { readonly: [], writable: [] },
            logs: [
              'Program 11111111111111111111111111111111 invoke [1]',
              'Program 11111111111111111111111111111111 success',
            ],
            postBalances: [65863505077, 1000000, 1],
            postTokenBalances: [],
            preBalances: [65864510077, 0, 1],
            preTokenBalances: [],
            replacementBlockhash: {
              blockhash: '3uWxtwk5LBb6dwgJVrrjogVYcyRu67VDRZdWKDrJUJXh',
              lastValidBlockHeight: 451112343,
            },
            returnData: null,
            unitsConsumed: 150,
          },
        },
      };
    });
    expect(await reader.simulate(wire, [payer, recipient])).toEqual({
      ok: true,
      unitsConsumed: 150n,
      preLamports: [65_864_510_077n, 0n, 1n],
      postLamports: [65_863_505_077n, 1_000_000n, 1n],
      preTokenBalances: [],
      postTokenBalances: [],
      postAccounts: [
        { programOwner: SYSTEM, lamports: 65_863_505_077n },
        { programOwner: SYSTEM, lamports: 1_000_000n },
      ],
      logs: [
        'Program 11111111111111111111111111111111 invoke [1]',
        'Program 11111111111111111111111111111111 success',
      ],
      innerTransfers: [],
    });
  });

  it('the USDC transfer recorded from mainnet: its token rows are used as they came', async () => {
    // The pre-read, a moment apart, shows 5 more units in the source: the RPC's rows stand.
    const usdc = recordedUsdcTransfer('223113305');
    const { reader, requests } = usdc.rpc();
    const result = await reader.simulate(usdc.wire, [HOLDER_SOURCE, HOLDER_DESTINATION]);
    expect(requestsTo(requests, 'simulateTransaction')[0]?.params?.[1]).toEqual(
      simulateConfig([HOLDER, HOLDER_SOURCE, HOLDER_DESTINATION, USDC, TOKEN_PROGRAM_ADDRESS]),
    );
    expect(result).toMatchObject({
      ok: true,
      unitsConsumed: 105n,
      ...RECORDED_LAMPORTS,
      preTokenBalances: [usdc.row(1, 223_113_300n), usdc.row(2, 0n)],
      postTokenBalances: [usdc.row(1, 223_113_299n), usdc.row(2, 1n)],
    });
  });

  it('full lamports and empty token lists on a token transfer: the rows are derived', async () => {
    const usdc = recordedUsdcTransfer();
    const { reader } = usdc.rpc(withoutTokenRows);
    expect(await reader.simulate(usdc.wire, [HOLDER_SOURCE])).toMatchObject({
      ok: true,
      ...RECORDED_LAMPORTS,
      preTokenBalances: [usdc.row(1, 223_113_300n), usdc.row(2, 0n)],
      postTokenBalances: [usdc.row(1, 223_113_299n), usdc.row(2, 1n)],
    });
  });

  it('a token list missing a row is not taken: that list is derived', async () => {
    const usdc = recordedUsdcTransfer('223113305');
    const { reader } = usdc.rpc((answer) => ({
      ...answer,
      preTokenBalances: [usdcRow(1, '223113300')],
      postTokenBalances: [usdcRow(1, '223113299')],
    }));
    expect(await reader.simulate(usdc.wire, [HOLDER_SOURCE])).toMatchObject({
      ok: true,
      ...RECORDED_LAMPORTS,
      // Derived: the pre-read's amounts, and the simulation's post-states.
      preTokenBalances: [usdc.row(1, 223_113_305n), usdc.row(2, 0n)],
      postTokenBalances: [usdc.row(1, 223_113_299n), usdc.row(2, 1n)],
    });
  });

  it('post rows or post lamports the post-states do not bear out are derived', async () => {
    const usdc = recordedUsdcTransfer();
    const { reader } = usdc.rpc((answer) => ({
      ...answer,
      // Says nothing arrived, and no fee was paid.
      postTokenBalances: [usdcRow(1, '223113299'), usdcRow(2, '0')],
      postBalances: [65864510077, 2500000, 2500000, 563101605301, 240130698],
    }));
    expect(await reader.simulate(usdc.wire, [HOLDER_SOURCE])).toMatchObject({
      ok: true,
      ...RECORDED_LAMPORTS,
      postTokenBalances: [usdc.row(1, 223_113_299n), usdc.row(2, 1n)],
    });
  });

  it('token rows naming an index outside the keys, or twice, are not taken', async () => {
    const usdc = recordedUsdcTransfer('223113305');
    const { reader } = usdc.rpc((answer) => ({
      ...answer,
      preTokenBalances: [usdcRow(1, '223113300'), usdcRow(2, '0'), usdcRow(9, '5')],
      postTokenBalances: [usdcRow(1, '223113299'), usdcRow(2, '1'), usdcRow(2, '1')],
    }));
    expect(await reader.simulate(usdc.wire, [HOLDER_SOURCE])).toMatchObject({
      preTokenBalances: [usdc.row(1, 223_113_305n), usdc.row(2, 0n)],
      postTokenBalances: [usdc.row(1, 223_113_299n), usdc.row(2, 1n)],
    });
  });

  for (const version of ['legacy', 0] as const) {
    it(`version ${version}: the consistent answer is used, with the states read alongside`, async () => {
      const scenario = await transferScenario(version);
      const { reader, requests } = scenarioRpc(scenario);
      expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual(scenario.expected);
      expect(requests.map((r) => r.method).sort()).toEqual(
        version === 0
          ? ['getMultipleAccounts', 'getMultipleAccounts', 'simulateTransaction']
          : ['getMultipleAccounts', 'simulateTransaction'],
      );
      if (version === 0) expect(requests[0]?.params[0]).toEqual([scenario.table]);
    });

    for (const shape of ['omitted', 'null', 'empty'] as const) {
      it(`version ${version}, arrays ${shape}: derived from the states, the same result`, async () => {
        const scenario = await transferScenario(version);
        const { reader } = scenarioRpc(scenario, (answer) => withoutBalances(answer, shape));
        expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual(scenario.expected);
      });
    }

    it(`version ${version}, lamports full and token lists empty: the rows are derived`, async () => {
      const scenario = await transferScenario(version);
      const { reader } = scenarioRpc(scenario, withoutTokenRows);
      expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual(scenario.expected);
    });
  }

  it('loadedAddresses left out: the lookup table read stands', async () => {
    const scenario = await transferScenario(0);
    const { reader } = scenarioRpc(scenario, (answer) => ({
      ...withoutBalances(answer, 'omitted'),
      loadedAddresses: null,
    }));
    expect(await reader.simulate(scenario.wire, scenario.requested)).toEqual(scenario.expected);
  });

  it('what it cannot read stays a reader error', async () => {
    const legacy = await transferScenario('legacy');
    const v0 = await transferScenario(0);

    // loadedAddresses other than the lookup table holds.
    const moved = scenarioRpc(v0, (answer) => ({
      ...answer,
      loadedAddresses: {
        writable: [randomAddress(), randomAddress()],
        readonly: [randomAddress()],
      },
    }));
    await expectReadError(moved.reader.simulate(v0.wire, v0.requested), 'malformed');

    // The pre-states do not list one entry per address.
    const short = fakeRpc((request) =>
      request.method === 'getMultipleAccounts'
        ? { result: { context, value: [] } }
        : { result: { context, value: legacy.answer(legacy.keys) } },
    );
    const shortError = await expectReadError(
      short.reader.simulate(legacy.wire, legacy.requested),
      'malformed',
    );
    expect(shortError.method).toBe('getMultipleAccounts');

    // The lookup table is gone.
    const gone = fakeRpc((request) =>
      request.method === 'getMultipleAccounts'
        ? { result: { context, value: (request.params[0] as unknown[]).map(() => null) } }
        : { result: { context, value: v0.answer(v0.keys) } },
    );
    await expectReadError(gone.reader.simulate(v0.wire, v0.requested), 'malformed');

    // The simulation's accounts do not follow the keys asked.
    const missing = scenarioRpc(legacy, (answer) => ({ ...answer, accounts: [] }));
    await expectReadError(missing.reader.simulate(legacy.wire, legacy.requested), 'malformed');

    // The pre-read is refused: an RPC error named after its own method.
    const refused = fakeRpc((request) =>
      request.method === 'getMultipleAccounts'
        ? { error: { code: -32005, message: 'Node is behind' } }
        : { result: { context, value: legacy.answer(legacy.keys) } },
    );
    const refusedError = await expectReadError(
      refused.reader.simulate(legacy.wire, legacy.requested),
      'rpc',
    );
    expect(refusedError.method).toBe('getMultipleAccounts');
  });
});

describe('createChainReader: failures are reader errors, never answers', () => {
  const methods = (reader: ReturnType<typeof createChainReader>) => {
    const a = randomAddress();
    const { wire } = compileWire({
      version: 'legacy',
      feePayer: a,
      instructions: [
        getTransferSolInstruction({
          source: createNoopSigner(a),
          destination: randomAddress(),
          amount: 1n,
        }),
      ],
    });
    return [
      () => reader.lookupTables([a]),
      () => reader.accountOwners([a]),
      () => reader.simulate(wire, [a]),
      () => reader.isBlockhashValid(a),
      () => reader.balance(a),
      () => reader.tokenBalance(a),
      () => reader.latestBlockhash(),
      () => reader.rentExemptLamports(165),
    ];
  };

  it('an RPC error', async () => {
    const { reader } = fakeRpc(() => ({ error: { code: -32005, message: 'Node is behind' } }));
    for (const run of methods(reader)) await expectReadError(run(), 'rpc');
  });

  it('a timeout, whether or not the transport honours the abort', async () => {
    const honours: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const ignores: FetchLike = () => new Promise(() => {});
    for (const fetch of [honours, ignores]) {
      const reader = createChainReader({ rpcUrl: URL_, fetch, timeoutMs: 30 });
      for (const run of methods(reader)) {
        const started = performance.now();
        const error = await expectReadError(run(), 'timeout');
        expect(performance.now() - started).toBeLessThan(1_000);
        expect(error.message).toMatch(/did not answer within 30 ms/);
      }
    }
  });

  it('an HTTP error, an unreachable RPC and an answer that is not JSON', async () => {
    const http: FetchLike = async () =>
      new Response('busy', { status: 503, statusText: 'Service Unavailable' });
    const down: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    for (const fetch of [http, down]) {
      const reader = createChainReader({ rpcUrl: URL_, fetch });
      for (const run of methods(reader)) await expectReadError(run(), 'transport');
    }
    const { reader } = fakeRpc(() => ({ raw: '<html>' }));
    for (const run of methods(reader)) await expectReadError(run(), 'malformed');
  });

  it('an answer it cannot map', async () => {
    const { reader } = fakeRpc(() => ({
      result: { context, value: [{ owner: 'not an address', lamports: 1 }] },
    }));
    await expectReadError(reader.accountOwners([randomAddress()]), 'malformed');
    const short = fakeRpc(() => ({ result: { context, value: [] } }));
    await expectReadError(short.reader.lookupTables([randomAddress()]), 'malformed');
  });

  it('a deadline outside the caller’s 10 s is refused', () => {
    expect(() => createChainReader({ rpcUrl: URL_, timeoutMs: 10_001 })).toThrow(RangeError);
    expect(() => createChainReader({ rpcUrl: URL_, timeoutMs: 0 })).toThrow(RangeError);
  });
});

function randomSignature(): string {
  return getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64)));
}

/** A fake transport for a landing reader, answering from `handler`. No network. */
function fakeLandingRpc(handler: (request: Request) => Answer, timeoutMs?: number) {
  const requests: Request[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const request = JSON.parse(init.body) as Request;
    requests.push(request);
    const answer = handler(request);
    const body =
      'raw' in answer ? answer.raw : JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return {
    landing: createLandingReader({
      rpcUrl: URL_,
      fetch,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }),
    requests,
  };
}

describe('createLandingReader: the release reads', () => {
  it('blockHeight: getBlockHeight at finalized (the server default, which kit sends as no config)', async () => {
    const { landing, requests } = fakeLandingRpc(() => ({ result: 312_448_901 }));
    expect(await landing.blockHeight()).toBe(312_448_901n);
    expect(body(requests[0])).toEqual({ method: 'getBlockHeight', params: [] });
  });

  it('signaturesFound: getSignatureStatuses searching history; null is not found, a failed one is', async () => {
    const [landed, failed, missing] = [randomSignature(), randomSignature(), randomSignature()];
    // Recorded from Agave's answer shape: a landed status, a landed-and-failed one, and null.
    const { landing, requests } = fakeLandingRpc(() => ({
      result: {
        context: { slot: 312_449_100, apiVersion: '3.1.10' },
        value: [
          {
            slot: 312_448_870,
            confirmations: null,
            err: null,
            status: { Ok: null },
            confirmationStatus: 'finalized',
          },
          {
            slot: 312_448_880,
            confirmations: 12,
            err: { InstructionError: [0, { Custom: 1 }] },
            status: { Err: { InstructionError: [0, { Custom: 1 }] } },
            confirmationStatus: 'confirmed',
          },
          null,
        ],
      },
    }));
    expect(await landing.signaturesFound([landed, failed, missing])).toEqual([true, true, false]);
    expect(body(requests[0])).toEqual({
      method: 'getSignatureStatuses',
      params: [[landed, failed, missing], { searchTransactionHistory: true }],
    });
  });

  it('asks at most 256 signatures a request, and answers in order', async () => {
    const signatures = Array.from({ length: 300 }, randomSignature);
    const found = new Set(signatures.filter((_, i) => i % 7 === 0));
    const { landing, requests } = fakeLandingRpc((request) => {
      const asked = request.params[0] as string[];
      return {
        result: {
          context,
          value: asked.map((s) =>
            found.has(s)
              ? { slot: 1, confirmations: null, err: null, confirmationStatus: 'finalized' }
              : null,
          ),
        },
      };
    });
    expect(await landing.signaturesFound(signatures)).toEqual(signatures.map((s) => found.has(s)));
    expect(requests.map((r) => (r.params[0] as string[]).length)).toEqual([256, 44]);
  });

  it('every failure is a ChainReadError: an RPC error, a short answer, a timeout, a bad signature', async () => {
    const refused = fakeLandingRpc(() => ({
      error: { code: -32005, message: 'Node is behind by 120 slots' },
    }));
    const rpcError = await expectReadError(refused.landing.blockHeight(), 'rpc');
    expect(rpcError.method).toBe('getBlockHeight');
    expect(rpcError.message).toContain('getBlockHeight: the RPC refused');

    const short = fakeLandingRpc(() => ({ result: { context, value: [null] } }));
    const malformedError = await expectReadError(
      short.landing.signaturesFound([randomSignature(), randomSignature()]),
      'malformed',
    );
    expect(malformedError.method).toBe('getSignatureStatuses');

    const notHeight = fakeLandingRpc(() => ({ result: 'soon' }));
    await expectReadError(notHeight.landing.blockHeight(), 'malformed');

    const slow = createLandingReader({
      rpcUrl: URL_,
      timeoutMs: 30,
      fetch: () => new Promise(() => {}),
    });
    await expectReadError(slow.blockHeight(), 'timeout');
    await expectReadError(slow.signaturesFound([randomSignature()]), 'timeout');

    const none = fakeLandingRpc(() => {
      throw new Error('no request is sent for a malformed signature');
    });
    await expectReadError(none.landing.signaturesFound(['not-a-signature']), 'malformed');
    expect(none.requests).toEqual([]);

    expect(() => createLandingReader({ rpcUrl: URL_, timeoutMs: 0 })).toThrow(RangeError);
  });
});

/** The two reads `walletBalances` makes, typed as the reader's. */
function balanceReader(reads: Pick<ChainReader, 'balance' | 'tokenBalance'>) {
  return reads;
}

describe('walletBalances', () => {
  it('reads the lamports and the USDC of the associated token account, 0 when it does not exist', async () => {
    const owner = randomAddress();
    const mint = randomAddress();
    const [ata] = await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const asked: string[] = [];
    const reader = balanceReader({
      balance: async (address) => {
        asked.push(`balance ${address}`);
        return 2_500_000n;
      },
      tokenBalance: async (account) => {
        asked.push(`token ${account}`);
        return account === ata ? 7_250_000n : null;
      },
    });
    expect(await walletBalances(reader, owner, mint)).toEqual({
      lamports: 2_500_000n,
      usdc: 7_250_000n,
    });
    expect(asked.sort()).toEqual([`balance ${owner}`, `token ${ata}`].sort());

    const empty = balanceReader({ balance: async () => 0n, tokenBalance: async () => null });
    expect(await walletBalances(empty, owner, mint)).toEqual({ lamports: 0n, usdc: 0n });
    expect(await walletBalances(empty, owner, null)).toEqual({ lamports: 0n, usdc: null });
  });

  it("a reader's error is the answer's, and an owner that is not an address is a config error", async () => {
    const down = balanceReader({
      balance: async () => {
        throw new ChainReadError(
          'transport',
          'getBalance',
          'getBalance: the RPC could not be reached',
        );
      },
      tokenBalance: async () => 0n,
    });
    await expectReadError(walletBalances(down, randomAddress(), randomAddress()), 'transport');
    await expectReadError(walletBalances(down, 'not an address', null), 'config');
  });
});

describe('rpcUrlFor', () => {
  const custom = 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z';

  it('AGENTPAY_SOLANA_RPC_URL first, then the policy, then the public endpoints', () => {
    const policy = {
      solana: {
        rpc: { [SOLANA_MAINNET]: 'https://rpc.example/main', [custom]: 'http://127.0.0.1:8899' },
      },
    };
    const env = { AGENTPAY_SOLANA_RPC_URL: 'https://env.example' };
    expect(rpcUrlFor('solana', policy, env)).toBe('https://env.example');
    expect(rpcUrlFor(SOLANA_MAINNET, policy, {})).toBe('https://rpc.example/main');
    expect(rpcUrlFor('solana', policy, { AGENTPAY_SOLANA_RPC_URL: '' })).toBe(
      'https://rpc.example/main',
    );
    expect(rpcUrlFor(custom, policy, {})).toBe('http://127.0.0.1:8899');
    expect(rpcUrlFor('solana', null, {})).toBe(MAINNET_RPC_URL);
    expect(rpcUrlFor(SOLANA_MAINNET, {}, {})).toBe('https://api.mainnet.solana.com');
    expect(rpcUrlFor(SOLANA_DEVNET, undefined, {})).toBe(DEVNET_RPC_URL);
    expect(DEVNET_RPC_URL).toBe('https://api.devnet.solana.com');
  });

  it('a config error otherwise', () => {
    for (const [chain, policy, env] of [
      [custom, null, {}],
      ['eip155:8453', null, {}],
      ['bitcoin', null, {}],
      ['solana', null, { AGENTPAY_SOLANA_RPC_URL: 'not a url' }],
      ['solana', { solana: { rpc: { [SOLANA_MAINNET]: 'file:///etc/passwd' } } }, {}],
    ] as const) {
      try {
        rpcUrlFor(chain, policy, env);
        throw new Error(`expected a config error for ${chain}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ChainReadError);
        expect((error as ChainReadError).kind).toBe('config');
      }
    }
  });
});

describe('the public endpoints and the override, as the wallet checks them', () => {
  it('publicRpcUrl answers the built-in endpoint of mainnet and devnet only', () => {
    expect(publicRpcUrl('solana')).toBe(MAINNET_RPC_URL);
    expect(publicRpcUrl(SOLANA_MAINNET)).toBe(MAINNET_RPC_URL);
    expect(publicRpcUrl(SOLANA_DEVNET)).toBe(DEVNET_RPC_URL);
    expect(publicRpcUrl('solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z')).toBeUndefined();
    expect(publicRpcUrl('eip155:8453')).toBeUndefined();
  });

  it('solanaRpcOverride reads AGENTPAY_SOLANA_RPC_URL trimmed, and nothing when it is blank', () => {
    expect(solanaRpcOverride({ AGENTPAY_SOLANA_RPC_URL: ' https://rpc.example ' })).toBe(
      'https://rpc.example',
    );
    expect(solanaRpcOverride({ AGENTPAY_SOLANA_RPC_URL: '  ' })).toBeUndefined();
    expect(solanaRpcOverride({})).toBeUndefined();
  });

  it('a chain with no URL names the policy field and whose it is, and no variable to set', () => {
    try {
      rpcUrlFor('solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z', null, {});
      throw new Error('expected a config error');
    } catch (error) {
      expect(error).toBeInstanceOf(ChainReadError);
      const { message } = error as ChainReadError;
      expect(message).toContain('solana.rpc');
      expect(message).toContain("the wallet owner's to change");
      expect(message).not.toContain('AGENTPAY_SOLANA_RPC_URL');
      expect(message).not.toContain('{');
    }
  });
});

/** A fake transport for a lapse reader, answering from `handler`. No network. */
function fakeLapseRpc(
  handler: (request: Request) => Answer,
  options: Omit<LapseReaderOptions, 'rpcUrl' | 'fetch'> = {},
) {
  const requests: Request[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const request = JSON.parse(init.body) as Request;
    requests.push(request);
    const answer = handler(request);
    const body =
      'raw' in answer ? answer.raw : JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { lapse: createLapseReader({ rpcUrl: URL_, fetch, ...options }), requests };
}

/**
 * A landed sponsored transaction as `getTransaction` answers it in base64: the house pays the fee
 * and signed first, the wallet signed second.
 */
function housePaidWire(wallet: Address): { wire: string; messageSha256: string } {
  const house = randomAddress();
  const { wire } = compileWire({
    version: 'legacy',
    feePayer: house,
    instructions: [
      getTransferSolInstruction({
        source: createNoopSigner(wallet),
        destination: randomAddress(),
        amount: 1n,
      }),
    ],
  });
  const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const signed = getTransactionEncoder().encode({
    ...decoded,
    signatures: {
      [house]: crypto.getRandomValues(new Uint8Array(64)),
      [wallet]: crypto.getRandomValues(new Uint8Array(64)),
    } as unknown as typeof decoded.signatures,
  });
  const filled = getBase64Decoder().decode(signed);
  const order = decodeWire(filled, 'base64').signers.map((slot) => slot.address);
  expect(order).toEqual([house, wallet]);
  return { wire: filled, messageSha256: decodeWire(wire, 'base64').messageSha256 };
}

/** One `getSignaturesForAddress` entry as Agave answers it. */
function entry(signature: string, slot: number) {
  return {
    signature,
    slot,
    err: null,
    memo: null,
    blockTime: null,
    confirmationStatus: 'finalized',
  };
}

/** One `getTransaction` answer in base64. */
function landedAnswer(wire: string, slot: number) {
  return {
    result: { slot, blockTime: null, meta: null, transaction: [wire, 'base64'], version: 'legacy' },
  };
}

describe('createLapseReader: the release reads of a sponsored transaction', () => {
  it('finalizedSlot and blockhashValidAtFinalized read at finalized', async () => {
    const blockhash = freshBlockhash();
    const { lapse, requests } = fakeLapseRpc((request) =>
      request.method === 'getSlot'
        ? { result: 345_001_200 }
        : { result: { context, value: false } },
    );
    expect(await lapse.finalizedSlot()).toBe(345_001_200n);
    expect(await lapse.blockhashValidAtFinalized(blockhash)).toBe(false);
    // kit leaves the server's default commitment, finalized, out of the request.
    expect(body(requests[0])).toEqual({ method: 'getSlot', params: [] });
    expect(body(requests[1])).toEqual({ method: 'isBlockhashValid', params: [blockhash] });
  });

  it('blockHeight reads at the commitment asked: processed at signing, finalized for a release', async () => {
    const { lapse, requests } = fakeLapseRpc((request) => {
      const params = (request as { params?: { commitment?: string }[] }).params ?? [];
      return { result: params[0]?.commitment === 'processed' ? 1_032 : 1_000 };
    });
    expect(await lapse.blockHeight('processed')).toBe(1_032n);
    expect(await lapse.blockHeight('finalized')).toBe(1_000n);
    expect(body(requests[0])).toEqual({
      method: 'getBlockHeight',
      params: [{ commitment: 'processed' }],
    });
    // kit leaves the server's default commitment, finalized, out of the request.
    expect(body(requests[1])).toEqual({ method: 'getBlockHeight', params: [] });
  });

  it('pages the history newest first until below the slot, and hashes each message whoever signed first', async () => {
    const wallet = randomAddress();
    const ours = housePaidWire(wallet);
    const others = [housePaidWire(wallet), housePaidWire(wallet)];
    const [s1, s2, s3, s4] = [
      randomSignature(),
      randomSignature(),
      randomSignature(),
      randomSignature(),
    ];
    const wires: Record<string, string> = {
      [s1 as string]: (others[0] as { wire: string }).wire,
      [s2 as string]: ours.wire,
      [s3 as string]: (others[1] as { wire: string }).wire,
    };
    const { lapse, requests } = fakeLapseRpc(
      (request) => {
        if (request.method === 'getSignaturesForAddress') {
          const config = request.params[1] as { before?: string };
          return {
            result:
              config.before === undefined
                ? [entry(s1 as string, 700), entry(s2 as string, 650)]
                : [entry(s3 as string, 500), entry(s4 as string, 499)],
          };
        }
        const signature = request.params[0] as string;
        return landedAnswer(wires[signature] as string, 1);
      },
      { pageSize: 2 },
    );

    const history = await lapse.history(wallet, 500n);

    expect(history).toEqual({
      complete: true,
      transactions: [
        {
          signature: s1,
          slot: 700n,
          messageSha256: (others[0] as { messageSha256: string }).messageSha256,
        },
        { signature: s2, slot: 650n, messageSha256: ours.messageSha256 },
        {
          signature: s3,
          slot: 500n,
          messageSha256: (others[1] as { messageSha256: string }).messageSha256,
        },
      ],
    });
    const asked = requests.map(body);
    expect(asked.slice(0, 2)).toEqual([
      { method: 'getSignaturesForAddress', params: [wallet, { limit: 2 }] },
      { method: 'getSignaturesForAddress', params: [wallet, { before: s2, limit: 2 }] },
    ]);
    expect(asked.slice(2)).toEqual(
      [s1, s2, s3].map((signature) => ({
        method: 'getTransaction',
        params: [signature, { encoding: 'base64', maxSupportedTransactionVersion: 0 }],
      })),
    );
  });

  it('a history that runs out is complete only when the RPC ledger reaches back to the slot', async () => {
    const wallet = randomAddress();
    const run = (first: number) =>
      fakeLapseRpc((request) => {
        if (request.method === 'getSignaturesForAddress') return { result: [] };
        if (request.method === 'getFirstAvailableBlock') return { result: first };
        throw new Error(`not asked: ${request.method}`);
      });
    const reaches = run(400);
    expect(await reaches.lapse.history(wallet, 500n)).toEqual({ transactions: [], complete: true });
    expect(reaches.requests.map((r) => r.method)).toEqual([
      'getSignaturesForAddress',
      'getFirstAvailableBlock',
    ]);
    const pruned = run(501);
    expect(await pruned.lapse.history(wallet, 500n)).toEqual({ transactions: [], complete: false });
  });

  it('is cut short past its page limit or its candidate limit, and fetches nothing then', async () => {
    const wallet = randomAddress();
    const full = (request: Request): Answer =>
      request.method === 'getSignaturesForAddress'
        ? { result: [entry(randomSignature(), 900), entry(randomSignature(), 800)] }
        : { error: { code: -32601, message: `not asked: ${request.method}` } };
    const pages = fakeLapseRpc(full, { pageSize: 2, historyPages: 1 });
    expect(await pages.lapse.history(wallet, 500n)).toEqual({ transactions: [], complete: false });
    expect(pages.requests.map((r) => r.method)).toEqual(['getSignaturesForAddress']);

    const many = fakeLapseRpc(
      (request) =>
        request.method === 'getSignaturesForAddress'
          ? {
              result: [
                entry(randomSignature(), 900),
                entry(randomSignature(), 800),
                entry(randomSignature(), 1),
              ],
            }
          : { error: { code: -32601, message: `not asked: ${request.method}` } },
      { historyCandidates: 1 },
    );
    expect(await many.lapse.history(wallet, 500n)).toEqual({ transactions: [], complete: false });
    expect(many.requests.map((r) => r.method)).toEqual(['getSignaturesForAddress']);
  });

  it('every failure is a ChainReadError: a candidate not fetched, bytes that do not decode, an order that is not newest first, a timeout', async () => {
    const wallet = randomAddress();
    const listed = (request: Request, answer: Answer): Answer =>
      request.method === 'getSignaturesForAddress'
        ? { result: [entry(randomSignature(), 900), entry(randomSignature(), 1)] }
        : answer;
    const missing = fakeLapseRpc((request) => listed(request, { result: null }));
    const notFetched = await expectReadError(missing.lapse.history(wallet, 500n), 'malformed');
    expect(notFetched.method).toBe('getTransaction');

    const garbled = fakeLapseRpc((request) =>
      listed(request, {
        result: { slot: 900, meta: null, transaction: ['AAAA', 'base64'], version: 'legacy' },
      }),
    );
    await expectReadError(garbled.lapse.history(wallet, 500n), 'malformed');

    const unordered = fakeLapseRpc(() => ({
      result: [entry(randomSignature(), 800), entry(randomSignature(), 900)],
    }));
    await expectReadError(unordered.lapse.history(wallet, 500n), 'malformed');

    const refused = fakeLapseRpc(() => ({ error: { code: -32005, message: 'Node is behind' } }));
    const rpcError = await expectReadError(refused.lapse.history(wallet, 500n), 'rpc');
    expect(rpcError.method).toBe('getSignaturesForAddress');

    const slow = createLapseReader({
      rpcUrl: URL_,
      timeoutMs: 30,
      fetch: () => new Promise(() => {}),
    });
    await expectReadError(slow.finalizedSlot(), 'timeout');
    await expectReadError(slow.blockhashValidAtFinalized(freshBlockhash()), 'timeout');
    await expectReadError(slow.history(wallet, 1n), 'timeout');

    expect(() => createLapseReader({ rpcUrl: URL_, pageSize: 1_001 })).toThrow(RangeError);
    expect(() => createLapseReader({ rpcUrl: URL_, historyPages: 0 })).toThrow(RangeError);
  });
});

describe("the owner's RPC, a refused read, and the recent fees", () => {
  const custom = 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z';
  const KEYED = 'https://rpc.example:8443/v2/secret-path?api-key=sekret';

  it('ownerRpcUrl: solana.rpc, else the first URL rpc lists for the chain, else the public endpoint', () => {
    const listed = {
      rpc: { [SOLANA_MAINNET]: ['https://first.example', 'https://second.example'] },
    };
    expect(ownerRpcUrl('solana', listed)).toBe('https://first.example');
    expect(
      ownerRpcUrl(SOLANA_MAINNET, {
        ...listed,
        solana: { rpc: { [SOLANA_MAINNET]: 'https://own.example' } },
      }),
    ).toBe('https://own.example');
    expect(ownerRpcUrl(SOLANA_MAINNET, { rpc: { [SOLANA_DEVNET]: ['https://dev.example'] } })).toBe(
      MAINNET_RPC_URL,
    );
    expect(ownerRpcUrl(custom, { rpc: { [custom]: ['http://127.0.0.1:8899'] } })).toBe(
      'http://127.0.0.1:8899',
    );
    expect(ownerRpcUrl(custom, null)).toBeUndefined();
    expect(ownerRpcUrl('eip155:8453', { rpc: { 'eip155:8453': ['https://base.example'] } })).toBe(
      undefined,
    );
    // rpcUrlFor takes the same answer when no override is set, and the override first.
    expect(rpcUrlFor(SOLANA_MAINNET, listed, {})).toBe('https://first.example');
    expect(
      rpcUrlFor(SOLANA_MAINNET, listed, { AGENTPAY_SOLANA_RPC_URL: 'https://env.example' }),
    ).toBe('https://env.example');
  });

  /** A reader over `KEYED` whose every request is answered `status` with `text`. */
  function answering(status: number, text: string) {
    const fetch: FetchLike = async () =>
      new Response(text, { status, headers: { 'content-type': 'application/json' } });
    return {
      reader: createChainReader({ rpcUrl: KEYED, fetch }),
      lapse: createLapseReader({ rpcUrl: KEYED, fetch }),
      landing: createLandingReader({ rpcUrl: KEYED, fetch }),
    };
  }

  function expectWorded(error: ChainReadError, what: 'refused' | 'rate-limited') {
    expect(
      error.message.startsWith(
        `the RPC at https://rpc.example:8443 ${what} this machine's address`,
      ),
    ).toBe(true);
    expect(error.message).toContain("the wallet owner's step is to list an RPC");
    expect(error.message).toContain("the policy's rpc field");
    expect(error.message).toContain("the policy file is the wallet owner's to change");
    // The RPC by its origin only: a provider's key rides in its path or query.
    expect(error.message).not.toContain('sekret');
    expect(error.message).not.toContain('secret-path');
    expect(error.message).not.toContain('?');
    expect(error.message).not.toMatch(/\{|agentpay |AGENTPAY_/);
  }

  it("an HTTP 403 says the RPC refused this machine, by its origin, and names the owner's field", async () => {
    const { reader, lapse, landing } = answering(403, 'Forbidden');
    const errors = [
      await expectReadError(reader.balance(randomAddress()), 'transport'),
      await expectReadError(reader.latestBlockhash(), 'transport'),
      await expectReadError(lapse.finalizedSlot(), 'transport'),
      await expectReadError(landing.blockHeight(), 'transport'),
    ];
    for (const error of errors) {
      expectWorded(error, 'refused');
      expect(error.message).toContain('(HTTP 403 to ');
      expect(error.message).toContain('refuses an address that sends it many requests');
    }
  });

  it("an HTTP 429, and a node's rate-limit error, say the RPC rate-limited this machine", async () => {
    const limited = answering(
      429,
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Too many requests' } }),
    );
    const http = await expectReadError(
      limited.reader.accountOwners([randomAddress()]),
      'transport',
    );
    expectWorded(http, 'rate-limited');
    expect(http.message).toContain('(HTTP 429 to getMultipleAccounts)');
    expect(http.message).toContain('about 100 requests per 10 s');

    for (const error of [
      { code: -32429, message: 'rate limited' },
      { code: -32000, message: 'Too Many Requests for a specific RPC call' },
    ]) {
      const { reader } = fakeRpc(() => ({ error }));
      const node = await expectReadError(reader.balance(randomAddress()), 'transport');
      expect(node.message).toContain('rate-limited this machine');
      expect(node.message).toContain('(a rate-limit error to getBalance)');
      expect(node.message).toContain("the policy's rpc field");
    }
    // Any other node error stays the RPC's own.
    const { reader } = fakeRpc(() => ({ error: { code: -32005, message: 'Node is behind' } }));
    const behind = await expectReadError(reader.balance(randomAddress()), 'rpc');
    expect(behind.message).toContain('getBalance: the RPC refused: Node is unhealthy');
    expect(behind.message).not.toContain('rate-limited');
  });

  it('rpcOriginOf names an RPC by its origin only', () => {
    expect(rpcOriginOf(KEYED)).toBe('https://rpc.example:8443');
    expect(rpcOriginOf('https://user:pass@rpc.example/x')).toBe('https://rpc.example');
    expect(rpcOriginOf('not a url')).toBe('an RPC URL that does not parse');
  });

  it('recentPrioritizationFees: getRecentPrioritizationFees over the accounts written, each fee', async () => {
    const [a, b] = [randomAddress(), randomAddress()];
    const { reader, requests } = fakeRpc(() => ({
      result: [
        { slot: 100, prioritizationFee: 0 },
        { slot: 101, prioritizationFee: 1_068 },
        { slot: 102, prioritizationFee: 1_737_858 },
      ],
    }));
    expect(await reader.recentPrioritizationFees([a, b])).toEqual([0n, 1_068n, 1_737_858n]);
    expect(body(requests[0])).toEqual({ method: 'getRecentPrioritizationFees', params: [[a, b]] });
    const bad = fakeRpc(() => ({ result: { not: 'a list' } }));
    await expectReadError(bad.reader.recentPrioritizationFees([a]), 'malformed');
    const many = Array.from({ length: 129 }, () => a);
    await expectReadError(reader.recentPrioritizationFees(many), 'malformed');
  });

  it('readPriorityFees answers null for a reader without the read, or a read that fails', async () => {
    const a = randomAddress();
    expect(await readPriorityFees({}, [a])).toBeNull();
    const failing = fakeRpc(() => ({ error: { code: -32601, message: 'Method not found' } }));
    expect(await readPriorityFees(failing.reader, [a])).toBeNull();
    const { reader, requests } = fakeRpc(() => ({ result: [{ slot: 1, prioritizationFee: 7 }] }));
    expect(await readPriorityFees(reader, [a, a])).toEqual([7n]);
    // An account written twice is asked once.
    expect(body(requests[0]).params).toEqual([[a]]);
  });

  it('nonZeroPercentile: the nearest-rank percentile of the non-zero fees, null for none', () => {
    expect(nonZeroPercentile([0n, 0n], 75)).toBeNull();
    expect(nonZeroPercentile([], 75)).toBeNull();
    expect(nonZeroPercentile([0n, 40n, 10n, 0n, 30n, 20n], 75)).toBe(30n);
    expect(nonZeroPercentile([5n], 75)).toBe(5n);
    expect(nonZeroPercentile([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n], 75)).toBe(6n);
  });
});
