import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORK_BLOCK } from '@agentpay/core';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { anvilDevAccounts, freshRoles, KEYS_FILE, ROLE_NAMES, readKeys } from './keys.ts';

// anvil's account 0 key: the public `test test … junk` mnemonic, index 0
const ANVIL_KEY_0: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

interface Seen {
  address: Address;
  blockNumber?: bigint;
}

function blankChain(
  overrides: { code?: Record<string, Hex>; nonce?: Record<string, number> } = {},
) {
  const seen: Seen[] = [];
  return {
    seen,
    client: {
      getCode: async (args: { address: Address; blockNumber?: bigint }) => {
        seen.push(args);
        return overrides.code?.[args.address.toLowerCase()];
      },
      getTransactionCount: async (args: { address: Address; blockNumber?: bigint }) => {
        seen.push(args);
        return overrides.nonce?.[args.address.toLowerCase()] ?? 0;
      },
    } as unknown as Parameters<typeof freshRoles>[0]['client'],
  };
}

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'agentpay-keys-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

describe('freshRoles', () => {
  it('returns six distinct local accounts, none an anvil dev account', async () => {
    const roles = await freshRoles({ run, client: blankChain().client });
    expect(Object.keys(roles)).toEqual([...ROLE_NAMES]);
    const addresses = ROLE_NAMES.map((r) => roles[r].address.toLowerCase());
    expect(new Set(addresses).size).toBe(6);
    const dev = anvilDevAccounts().map((a) => a.toLowerCase());
    expect(addresses.filter((a) => dev.includes(a))).toEqual([]);
    for (const r of ROLE_NAMES) expect(roles[r].type).toBe('local');
  });

  it('reads code and nonce for every role at FORK_BLOCK', async () => {
    const chain = blankChain();
    const roles = await freshRoles({ run, client: chain.client });
    expect(chain.seen).toHaveLength(12);
    expect(chain.seen.every((s) => s.blockNumber === FORK_BLOCK)).toBe(true);
    const asked = new Set(chain.seen.map((s) => s.address));
    for (const r of ROLE_NAMES) expect(asked.has(roles[r].address)).toBe(true);
  });

  it('sends its FORK_BLOCK reads one at a time (anvil 1.7.1 deadlocks on a concurrent burst)', async () => {
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    const slow = async <T>(value: T): Promise<T> => {
      calls++;
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return value;
    };
    const client = {
      getCode: () => slow(undefined),
      getTransactionCount: () => slow(0),
    } as unknown as Parameters<typeof freshRoles>[0]['client'];
    await freshRoles({ run, client });
    expect(calls).toBe(12);
    expect(peak).toBe(1);
  });

  it('writes keys.json with mode 0600, holding each role key that signs as its address', async () => {
    const roles = await freshRoles({ run, client: blankChain().client });
    const file = join(run, KEYS_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const doc = readKeys(run);
    expect(doc?.chainId).toBe(8453);
    expect(doc?.forkBlock).toBe(FORK_BLOCK.toString());
    expect(doc?.sets).toHaveLength(1);
    for (const r of ROLE_NAMES) {
      const entry = doc?.sets[0]?.roles[r];
      expect(entry?.address).toBe(roles[r].address);
      expect(privateKeyToAccount(entry?.privateKey as Hex).address).toBe(roles[r].address);
    }
  });

  it('appends a second set to keys.json instead of overwriting the first, still 0600', async () => {
    const first = await freshRoles({ run, client: blankChain().client });
    const second = await freshRoles({ run, client: blankChain().client });
    const doc = readKeys(run);
    expect(doc?.sets.map((s) => s.roles.A.address)).toEqual([first.A.address, second.A.address]);
    expect(statSync(join(run, KEYS_FILE)).mode & 0o777).toBe(0o600);
  });

  it('throws when a generated key is an anvil dev account, and writes nothing', async () => {
    let n = 0;
    const generate = (): Hex => (n++ === 3 ? ANVIL_KEY_0 : generatePrivateKey());
    await expect(freshRoles({ run, client: blankChain().client, generate })).rejects.toThrow(
      /role AUTH 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 is anvil dev account 0/,
    );
    expect(readKeys(run)).toBeNull();
  });

  it('throws when two roles share a key', async () => {
    const key = generatePrivateKey();
    await expect(
      freshRoles({ run, client: blankChain().client, generate: () => key }),
    ).rejects.toThrow(/share the address/);
  });

  it('throws when a role has code at FORK_BLOCK', async () => {
    const key = generatePrivateKey();
    const addr = privateKeyToAccount(key).address.toLowerCase();
    let n = 0;
    const generate = (): Hex => (n++ === 0 ? key : generatePrivateKey());
    const chain = blankChain({
      code: { [addr]: '0xef0100000000009b1d0af20d8c6d0a44e162d11f9b8f00' },
    });
    await expect(freshRoles({ run, client: chain.client, generate })).rejects.toThrow(
      /role A 0x[0-9a-fA-F]{40} has code 0xef0100/,
    );
    expect(readKeys(run)).toBeNull();
  });

  it('throws when a role has a nonce at FORK_BLOCK', async () => {
    const key = generatePrivateKey();
    const addr = privateKeyToAccount(key).address.toLowerCase();
    let n = 0;
    const generate = (): Hex => (n++ === 5 ? key : generatePrivateKey());
    const chain = blankChain({ nonce: { [addr]: 3 } });
    await expect(freshRoles({ run, client: chain.client, generate })).rejects.toThrow(
      /role FEE 0x[0-9a-fA-F]{40} has nonce 3 at FORK_BLOCK/,
    );
  });

  it('knows anvil dev account 0 and 9', () => {
    const dev = anvilDevAccounts();
    expect(dev).toHaveLength(10);
    expect(dev[0]).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    expect(dev[9]).toBe('0xa0Ee7A142d267C1f36714E4a8F75612F20a79720');
  });
});
