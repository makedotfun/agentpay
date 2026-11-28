// The RPC stub answers the wallet's own chain readers as the fixture's reader would: every row the
// signer surface runs through the bin reads the chain the fixture was built for.
import { ADDR } from '@agentpay/core';
import { fakeReader, fixtureChain, fixtureKeys, x402Payment } from '@agentpay/solana/fixtures';
import {
  claimV0,
  entryFeeHousePaid,
  makefunReader,
  makefunWorld,
} from '@agentpay/solana/fixtures-makefun';
import { ChainReadError, createChainReader, createLandingReader } from '@agentpay/solana/rpc';
import type { Address } from '@solana/kit';
import { createClient, erc20Abi, http } from 'viem';
import { getChainId, getCode, readContract } from 'viem/actions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASE_CHAIN_ID,
  DEFAULT_BLOCK_HEIGHT,
  type RpcStub,
  startRpcStub,
  stringifyJson,
} from './rpc-stub.ts';

let stub: RpcStub;

beforeAll(async () => {
  stub = await startRpcStub();
});

afterAll(async () => {
  await stub.close();
});

const readerOver = () => createChainReader({ rpcUrl: stub.url, timeoutMs: 2_000 });

describe('the Solana half', () => {
  it("answers accounts, token state, blockhashes and balances as the fixture's reader holds them", async () => {
    const keys = await fixtureKeys();
    const payment = await x402Payment(keys);
    const state = await fixtureChain(keys, [payment]);
    const fixture = fakeReader(state);
    stub.serve(fixture);
    const reader = readerOver();
    const addresses = [...Object.keys(state.accounts ?? {}), keys.stranger] as Address[];
    expect(await reader.accountOwners(addresses)).toEqual(await fixture.accountOwners(addresses));
    expect(await reader.isBlockhashValid(payment.lifetime)).toBe(true);
    expect(await reader.isBlockhashValid(keys.lookupTable)).toBe(false);
    expect(await reader.balance(keys.wallet)).toBe(50_000_000n);
    expect(await reader.balance(keys.stranger)).toBe(0n);
  });

  it('answers a lookup table the reader holds, and none for a table account it does not', async () => {
    const world = await makefunWorld();
    const fx = await claimV0(world);
    const [table] = Object.keys(fx.lookupTables) as Address[];
    expect(table).toBeDefined();
    if (table === undefined) return;
    stub.serve(makefunReader(fx));
    expect(await readerOver().lookupTables([table])).toEqual({ [table]: fx.lookupTables[table] });
    stub.serve(makefunReader(fx, { lookupTables: {} }));
    expect(await readerOver().lookupTables([table])).toEqual({});
  });

  it("simulates a Make.fun fixture to the canned simulation's balances and post states", async () => {
    const world = await makefunWorld();
    const fx = entryFeeHousePaid(world);
    const fixture = makefunReader(fx);
    stub.serve(fixture);
    const asked = [...fx.accountKeys, world.keys.stranger.address] as Address[];
    const viaRpc = await readerOver().simulate(fx.wire, asked);
    const direct = await fixture.simulate(fx.wire, asked);
    expect(viaRpc.ok).toBe(true);
    if (!viaRpc.ok || !direct.ok) return;
    expect(viaRpc.preLamports).toEqual(direct.preLamports);
    expect(viaRpc.postLamports).toEqual(direct.postLamports);
    expect(viaRpc.preTokenBalances).toEqual(direct.preTokenBalances);
    expect(viaRpc.postTokenBalances).toEqual(direct.postTokenBalances);
    expect(viaRpc.postAccounts.slice(0, fx.accountKeys.length)).toEqual(
      direct.postAccounts.slice(0, fx.accountKeys.length),
    );
    // An address outside the message is read before the simulation: it does not exist.
    expect(viaRpc.postAccounts.at(-1)).toBeNull();
  });

  it('answers the landing reads: the block height and no signature found', async () => {
    stub.serve(fakeReader({}));
    const landing = createLandingReader({ rpcUrl: stub.url, timeoutMs: 2_000 });
    expect(await landing.blockHeight()).toBe(DEFAULT_BLOCK_HEIGHT);
    stub.blockHeight(1_234n);
    expect(await landing.blockHeight()).toBe(1_234n);
    const signature = '1'.repeat(64);
    expect(await landing.signaturesFound([signature])).toEqual([false]);
    stub.blockHeight(DEFAULT_BLOCK_HEIGHT);
  });

  it("is a chain read error when no chain is served, or the fixture's reader fails", async () => {
    stub.serve(null);
    await expect(readerOver().isBlockhashValid('1'.repeat(32))).rejects.toBeInstanceOf(
      ChainReadError,
    );
    stub.serve(
      fakeReader({ fail: { isBlockhashValid: new Error('the fixture says the RPC is down') } }),
    );
    await expect(readerOver().isBlockhashValid('1'.repeat(32))).rejects.toMatchObject({
      kind: 'rpc',
    });
    expect(stub.calls.at(-1)).toEqual({ method: 'isBlockhashValid', error: true });
  });

  it("answers the rent-exempt minimum and token balances as the fixture's reader holds them", async () => {
    // Mainnet's figure on 2026-11-24, (128 + bytes) x 5 080, and the local validator's 6 960.
    stub.serve(fakeReader({}));
    expect(await readerOver().rentExemptLamports(165)).toBe(1_488_440n);
    stub.serve(fakeReader({ lamportsPerByte: 6_960n }));
    expect(await readerOver().rentExemptLamports(165)).toBe(2_039_280n);
    const res = await fetch(stub.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getMinimumBalanceForRentExemption',
        params: [-1],
      }),
    });
    expect(await res.json()).toMatchObject({ error: { code: -32602 } });

    const keys = await fixtureKeys();
    const state = await fixtureChain(keys);
    const fixture = fakeReader(state);
    stub.serve(fixture);
    const [held] = Object.entries(state.accounts ?? {}).filter(
      ([, info]) => info.token !== undefined && info.token.amount > 0n,
    );
    expect(held).toBeDefined();
    if (held === undefined) return;
    const account = held[0] as Address;
    expect(await readerOver().tokenBalance(account)).toBe(await fixture.tokenBalance(account));
    // A token account that does not exist holds nothing: null, as the RPC says it.
    expect(await readerOver().tokenBalance(keys.stranger)).toBeNull();
  });

  it('refuses a method it does not serve, by JSON-RPC error', async () => {
    const res = await fetch(stub.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'getSlot', params: [] }),
    });
    expect(await res.json()).toMatchObject({ id: 7, error: { code: -32601 } });
  });
});

describe('the Base half', () => {
  it('answers the chain id, a plain EOA and the USDC the payer holds', async () => {
    const payer = '0x00000000000000000000000000000000000000a1' as const;
    const client = createClient({ transport: http(stub.url, { retryCount: 0 }) });
    stub.base(null);
    await expect(getChainId(client)).rejects.toThrow();
    stub.base({ payer, usdc: 1_000_000n });
    expect(await getChainId(client)).toBe(BASE_CHAIN_ID);
    expect(await getCode(client, { address: payer })).toBeUndefined();
    const balanceOf = (owner: `0x${string}`) =>
      readContract(client, {
        address: ADDR.USDC,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [owner],
      });
    expect(await balanceOf(payer)).toBe(1_000_000n);
    expect(await balanceOf('0x00000000000000000000000000000000000000b2')).toBe(0n);
  });
});

describe('stringifyJson', () => {
  it('writes bigints as JSON numbers, past 2^53 exactly', () => {
    expect(stringifyJson({ a: 18_446_744_073_709_551_615n, b: [1n, 'x'] })).toBe(
      '{"a":18446744073709551615,"b":[1,"x"]}',
    );
  });
});
