import { AccountRole, type Address, getAddressDecoder, getBase58Decoder } from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { describe, expect, it } from 'vitest';
import { decodeWire } from '../decode.ts';
import { compileWire } from '../fixtures.ts';
import type { SimulatedInnerTransfer, SimulationResult } from '../gate/types.ts';
import { createChainReader, type FetchLike } from '../rpc.ts';

/**
 * The reader's simulation and the inner instructions (a retired wallet's own legs inside a
 * program's call): the request asks for them as it always has (`innerInstructions: true`,
 * the same bytes for every wallet), and every SPL Token `Transfer` and `TransferChecked` among them
 * is mapped to `innerTransfers`, whichever shape the RPC answers it in. An answer without them, or
 * with a token instruction that does not read, leaves `innerTransfers` out and changes nothing
 * else of the answer: only a retired wallet's legs read the field. No network: a fake transport.
 */

const URL_ = 'http://127.0.0.1:8899';
const SYSTEM = '11111111111111111111111111111111' as Address;
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as Address;
const BPF_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111' as Address;
const context = { slot: 1 };

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

interface Request {
  method: string;
  params: unknown[];
}

function systemAccount(lamports: number) {
  return {
    data: ['', 'base64'],
    executable: false,
    lamports,
    owner: SYSTEM,
    rentEpoch: 0,
    space: 0,
  };
}

function programAccount() {
  return {
    data: ['', 'base64'],
    executable: true,
    lamports: 1,
    owner: BPF_LOADER,
    rentEpoch: 0,
    space: 36,
  };
}

function tokenAccount(mint: Address, owner: Address, amount: bigint) {
  return {
    data: {
      program: 'spl-token',
      parsed: {
        type: 'account',
        info: {
          isNative: false,
          mint,
          owner,
          state: 'initialized',
          tokenAmount: { amount: amount.toString(), decimals: 6, uiAmountString: '0' },
        },
      },
      space: 165,
    },
    executable: false,
    lamports: 1_488_440,
    owner: TOKEN_PROGRAM_ADDRESS,
    rentEpoch: 0,
    space: 165,
  };
}

/** Bytes as an inner instruction's `data`: base58. */
function base58(bytes: readonly number[]): string {
  return getBase58Decoder().decode(new Uint8Array(bytes));
}

/** A u64 as eight little-endian bytes. */
function u64(value: bigint): number[] {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return [...bytes];
}

/**
 * A claim-shaped transaction: one instruction of a program the wallet signs, naming the wallet's
 * token account, the program's vault, its authority, a destination, the mint and the token
 * program. The escrow pays 25 into the wallet's account; the simulation answers `inner`.
 */
function claimScenario() {
  const [wallet, program, mint, walletAta, vault, escrow, destination] = Array.from(
    { length: 7 },
    randomAddress,
  ) as [Address, Address, Address, Address, Address, Address, Address];
  const { wire } = compileWire({
    version: 'legacy',
    feePayer: wallet,
    instructions: [
      {
        programAddress: program,
        accounts: [
          { address: wallet, role: AccountRole.WRITABLE_SIGNER },
          { address: walletAta, role: AccountRole.WRITABLE },
          { address: vault, role: AccountRole.WRITABLE },
          { address: destination, role: AccountRole.WRITABLE },
          { address: escrow, role: AccountRole.READONLY },
          { address: mint, role: AccountRole.READONLY },
          { address: TOKEN_PROGRAM_ADDRESS, role: AccountRole.READONLY },
        ],
        data: new Uint8Array([7]),
      },
    ],
  });
  const keys = decodeWire(wire, 'base64').accounts.map((a) => a.address);
  const before: Record<string, unknown> = {
    [wallet]: systemAccount(10_000_000),
    [walletAta]: tokenAccount(mint, wallet, 0n),
    [vault]: tokenAccount(mint, escrow, 100_000_000n),
    [destination]: tokenAccount(mint, destination, 0n),
    [program]: programAccount(),
    [TOKEN_PROGRAM_ADDRESS]: programAccount(),
  };
  const after: Record<string, unknown> = {
    ...before,
    [wallet]: systemAccount(9_995_000),
    [walletAta]: tokenAccount(mint, wallet, 25_000_000n),
    [vault]: tokenAccount(mint, escrow, 75_000_000n),
  };
  /** The simulation's answer for `asked`, with `extra` fields beside it. */
  const answer = (asked: readonly string[], extra: Record<string, unknown>) => ({
    accounts: asked.map((a) => after[a] ?? null),
    err: null,
    fee: 5000,
    loadedAddresses: { readonly: [], writable: [] },
    logs: [`Program ${program} invoke [1]`, `Program ${program} success`],
    replacementBlockhash: null,
    returnData: null,
    unitsConsumed: 9_000,
    ...extra,
  });
  /** A reader over a fake RPC whose simulation answers `extra` (its inner instructions). */
  const rpc = (extra: Record<string, unknown>) => {
    const requests: Request[] = [];
    const fetch: FetchLike = async (_url, init) => {
      const request = JSON.parse(init.body) as Request & { id: unknown };
      requests.push(request);
      let result: unknown;
      if (request.method === 'getMultipleAccounts') {
        const addresses = request.params[0] as string[];
        result = { context, value: addresses.map((a) => before[a] ?? null) };
      } else {
        const asked = (request.params[1] as { accounts: { addresses: string[] } }).accounts
          .addresses;
        result = { context, value: answer(asked, extra) };
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { reader: createChainReader({ rpcUrl: URL_, fetch }), requests };
  };
  const simulate = async (extra: Record<string, unknown>) => {
    const { reader, requests } = rpc(extra);
    const result = await reader.simulate(wire, [wallet, walletAta]);
    return { result, requests };
  };
  return { wire, keys, wallet, program, mint, walletAta, vault, escrow, destination, simulate };
}

type Scenario = ReturnType<typeof claimScenario>;

/** The escrow paying the claim, as Agave answers it (`jsonParsed`). */
function parsedPayout(s: Scenario) {
  return {
    parsed: {
      type: 'transferChecked',
      info: {
        source: s.vault,
        mint: s.mint,
        destination: s.walletAta,
        authority: s.escrow,
        tokenAmount: { amount: '25000000', decimals: 6, uiAmountString: '25' },
      },
    },
    program: 'spl-token',
    programId: TOKEN_PROGRAM_ADDRESS,
    stackHeight: 2,
  };
}

function ok(result: SimulationResult): Extract<SimulationResult, { ok: true }> {
  if (!result.ok) throw new Error(`the simulation failed: ${result.error}`);
  return result;
}

describe('createChainReader: simulate and the inner instructions', () => {
  it('asks for them in the one request every wallet makes, as it always has', async () => {
    const s = claimScenario();
    const { requests } = await s.simulate({ innerInstructions: [] });
    const simulations = requests.filter((r) => r.method === 'simulateTransaction');
    expect(simulations).toHaveLength(1);
    expect(simulations[0]?.params).toEqual([
      s.wire,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: false,
        innerInstructions: true,
        accounts: { addresses: s.keys, encoding: 'jsonParsed' },
        commitment: 'confirmed',
      },
    ]);
  });

  it('maps every Token Transfer and TransferChecked, in each shape an RPC answers, and nothing else', async () => {
    const s = claimScenario();
    const out = randomAddress();
    const multisig = randomAddress();
    const tokenIndex = s.keys.indexOf(TOKEN_PROGRAM_ADDRESS);
    const at = (a: Address) => s.keys.indexOf(a);
    const { result } = await s.simulate({
      innerInstructions: [
        {
          index: 0,
          instructions: [
            parsedPayout(s),
            // A plain Transfer out of the wallet, by its authority, parsed: no mint.
            {
              parsed: {
                type: 'transfer',
                info: {
                  source: s.walletAta,
                  destination: s.destination,
                  authority: s.wallet,
                  amount: '5',
                },
              },
              program: 'spl-token',
              programId: TOKEN_PROGRAM_ADDRESS,
              stackHeight: 2,
            },
            // A multisig's transfer names its multisig as the authority.
            {
              parsed: {
                type: 'transfer',
                info: {
                  source: s.vault,
                  destination: s.destination,
                  multisigAuthority: multisig,
                  signers: [s.wallet],
                  amount: '6',
                },
              },
              program: 'spl-token',
              programId: TOKEN_PROGRAM_ADDRESS,
              stackHeight: 2,
            },
            // Other parsed instructions pass: a System transfer, a Token approve, a memo.
            {
              parsed: {
                type: 'transfer',
                info: { source: s.wallet, destination: out, lamports: 1 },
              },
              program: 'system',
              programId: SYSTEM,
              stackHeight: 2,
            },
            {
              parsed: {
                type: 'approve',
                info: { source: s.walletAta, delegate: out, owner: s.wallet, amount: '1' },
              },
              program: 'spl-token',
              programId: TOKEN_PROGRAM_ADDRESS,
              stackHeight: 2,
            },
            {
              parsed: 'a memo',
              program: 'spl-memo',
              programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
              stackHeight: 2,
            },
            // Partially decoded: a Transfer, a Token-2022 TransferChecked, another program's.
            {
              programId: TOKEN_PROGRAM_ADDRESS,
              accounts: [s.walletAta, out, s.wallet],
              data: base58([3, ...u64(7n)]),
              stackHeight: 2,
            },
            {
              programId: TOKEN_2022,
              accounts: [s.walletAta, s.mint, out, s.wallet],
              data: base58([12, ...u64(8n), 6]),
              stackHeight: 3,
            },
            {
              programId: s.program,
              accounts: [s.wallet],
              data: base58([3, 1, 2]),
              stackHeight: 2,
            },
            // By account index, as a node that does not parse answers: a TransferChecked.
            {
              programIdIndex: tokenIndex,
              accounts: [at(s.walletAta), at(s.mint), at(s.destination), at(s.wallet)],
              data: base58([12, ...u64(9n), 6]),
              stackHeight: 2,
            },
          ],
        },
      ],
    });

    const transfer = (t: Omit<SimulatedInnerTransfer, 'index'>): SimulatedInnerTransfer => ({
      index: 0,
      ...t,
    });
    expect(ok(result).innerTransfers).toEqual([
      transfer({
        program: TOKEN_PROGRAM_ADDRESS,
        source: s.vault,
        destination: s.walletAta,
        authority: s.escrow,
        mint: s.mint,
        amount: 25_000_000n,
      }),
      transfer({
        program: TOKEN_PROGRAM_ADDRESS,
        source: s.walletAta,
        destination: s.destination,
        authority: s.wallet,
        mint: null,
        amount: 5n,
      }),
      transfer({
        program: TOKEN_PROGRAM_ADDRESS,
        source: s.vault,
        destination: s.destination,
        authority: multisig,
        mint: null,
        amount: 6n,
      }),
      transfer({
        program: TOKEN_PROGRAM_ADDRESS,
        source: s.walletAta,
        destination: out,
        authority: s.wallet,
        mint: null,
        amount: 7n,
      }),
      transfer({
        program: TOKEN_2022,
        source: s.walletAta,
        destination: out,
        authority: s.wallet,
        mint: s.mint,
        amount: 8n,
      }),
      transfer({
        program: TOKEN_PROGRAM_ADDRESS,
        source: s.walletAta,
        destination: s.destination,
        authority: s.wallet,
        mint: s.mint,
        amount: 9n,
      }),
    ]);
  });

  it('an answer that carries none leaves the field out, and the rest of the answer as it was', async () => {
    const s = claimScenario();
    const answered = ok(
      (await s.simulate({ innerInstructions: [{ index: 0, instructions: [] }] })).result,
    );
    expect(answered.innerTransfers).toEqual([]);
    const { innerTransfers: _, ...rest } = answered;

    for (const extra of [{}, { innerInstructions: null }]) {
      const unanswered = ok((await s.simulate(extra)).result);
      expect('innerTransfers' in unanswered).toBe(false);
      expect(unanswered).toEqual(rest);
    }
  });

  it('a token instruction that does not read leaves the field out, and never fails the simulation', async () => {
    const s = claimScenario();
    const unreadable: unknown[] = [
      // A parsed transfer whose authority is not an address.
      {
        parsed: {
          type: 'transfer',
          info: { source: s.walletAta, destination: s.destination, authority: 'x', amount: '1' },
        },
        program: 'spl-token',
        programId: TOKEN_PROGRAM_ADDRESS,
      },
      // A Transfer whose data stops before its amount.
      {
        programId: TOKEN_PROGRAM_ADDRESS,
        accounts: [s.walletAta, s.destination, s.wallet],
        data: base58([3, 1]),
      },
      // A TransferChecked short of its authority.
      {
        programId: TOKEN_PROGRAM_ADDRESS,
        accounts: [s.walletAta, s.mint, s.destination],
        data: base58([12, ...u64(1n), 6]),
      },
      // Data that is not base58.
      {
        programId: TOKEN_PROGRAM_ADDRESS,
        accounts: [s.walletAta, s.destination, s.wallet],
        data: '0OIl',
      },
      // An account index past the message's keys.
      { programIdIndex: s.keys.length, accounts: [], data: base58([3, ...u64(1n)]) },
    ];
    const answered = ok((await s.simulate({ innerInstructions: [] })).result);
    const { innerTransfers: _, ...rest } = answered;
    for (const instruction of unreadable) {
      const result = ok(
        (
          await s.simulate({
            innerInstructions: [{ index: 0, instructions: [parsedPayout(s), instruction] }],
          })
        ).result,
      );
      expect('innerTransfers' in result).toBe(false);
      expect(result).toEqual(rest);
    }
    // A group with no instruction index cannot be placed either.
    const unplaced = ok((await s.simulate({ innerInstructions: [{ instructions: [] }] })).result);
    expect('innerTransfers' in unplaced).toBe(false);
  });
});
