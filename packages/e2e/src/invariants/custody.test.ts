import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR, FORK_BLOCK } from '@agentpay/core';
import {
  type Address,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  erc20Abi,
  type Hex,
  hexToBigInt,
  isAddressEqual,
  numberToHex,
  pad,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCustody } from '../lib/summary.ts';
import {
  assertCustodyHeld,
  type CustodyRoles,
  checkCustody,
  readInvariants,
  SETTLED_TOPIC,
  TRANSFER_TOPIC,
} from './custody.ts';

const key = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const roles = {
  A: privateKeyToAccount(key(0xa11ce)).address,
  AUTH: privateKeyToAccount(key(0xa0e4)).address,
  TREASURY: privateKeyToAccount(key(0x7ea5)).address,
  FEE: privateKeyToAccount(key(0xfee)).address,
} satisfies CustodyRoles;
const B_PAYEE = privateKeyToAccount(key(0xb0b)).address;
const SENDER = privateKeyToAccount(key(0x5e4d)).address;
const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';

const FROM = FORK_BLOCK + 1n;
const HEAD = FORK_BLOCK + 10n;

interface Delta {
  block: bigint;
  token: Address | 'ETH';
  holder: Address;
  amount: bigint;
}
interface Log {
  block: bigint;
  address: Address;
  topics: Hex[];
  data: Hex;
  tx: Hex;
}

/**
 * A synthetic chain from FORK_BLOCK to HEAD: balances are cumulative deltas, logs sit in their
 * block. The client is a real viem PublicClient over a custom EIP-1193 transport, so
 * checkCustody's eth_getLogs, eth_call (balanceOf at a blockTag), eth_getBalance and
 * eth_getTransactionByHash are answered the way an RPC would.
 */
class SyntheticChain {
  deltas: Delta[] = [];
  logs: Log[] = [];
  /** Each tx's `to`, as eth_getTransactionByHash answers it. */
  txTo = new Map<Hex, Address>();
  calls: string[] = [];
  /** Each request takes this long to answer, so overlapping requests show up in `peak`. */
  delayMs = 0;
  inFlight = 0;
  peak = 0;

  balance(token: Address | 'ETH', holder: Address, block: bigint): bigint {
    return this.deltas
      .filter(
        (d) =>
          d.block <= block &&
          (d.token === 'ETH'
            ? token === 'ETH'
            : token !== 'ETH' && isAddressEqual(d.token, token)) &&
          isAddressEqual(d.holder, holder),
      )
      .reduce((s, d) => s + d.amount, 0n);
  }

  /**
   * A token move as the chain would show it: both balances and the Transfer log. Its tx is a plain
   * call to the token unless `tx` names another.
   */
  transfer(
    block: bigint,
    token: Address,
    from: Address,
    to: Address,
    amount: bigint,
    tx?: { hash: Hex; to: Address },
  ): void {
    const hash = tx?.hash ?? pad(numberToHex(this.logs.length + 1));
    this.txTo.set(hash, tx?.to ?? token);
    this.deltas.push({ block, token, holder: from, amount: -amount });
    this.deltas.push({ block, token, holder: to, amount });
    this.logs.push({
      block,
      address: token,
      topics: [TRANSFER_TOPIC, pad(from.toLowerCase() as Hex), pad(to.toLowerCase() as Hex)],
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
      tx: hash,
    });
  }

  /** A relayed batch: one tx sent to the payer itself (Calibur runs it as the payer). */
  batch(block: bigint, payer: Address, legs: [token: Address, to: Address, amount: bigint][]): Hex {
    const hash = pad(numberToHex(0xba7c00 + this.logs.length));
    for (const [token, to, amount] of legs) {
      this.transfer(block, token, payer, to, amount, { hash, to: payer });
    }
    return hash;
  }

  settled(block: bigint, receiver: Address, token: Address, amount: bigint): void {
    this.logs.push({
      block,
      address: ADDR.X402_BATCH_SETTLEMENT,
      topics: [
        SETTLED_TOPIC,
        pad(receiver.toLowerCase() as Hex),
        pad(token.toLowerCase() as Hex),
        pad(SENDER.toLowerCase() as Hex),
      ],
      data: encodeAbiParameters([{ type: 'uint128' }], [amount]),
      tx: pad(numberToHex(this.logs.length + 1)),
    });
  }

  client() {
    return createPublicClient({
      transport: custom({
        request: async (args: { method: string; params?: unknown }) => {
          this.peak = Math.max(this.peak, ++this.inFlight);
          try {
            if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
            return this.answer(args);
          } finally {
            this.inFlight--;
          }
        },
      }),
    });
  }

  answer({ method, params }: { method: string; params?: unknown }): unknown {
    this.calls.push(method);
    const p = (params ?? []) as unknown[];
    if (method === 'eth_chainId') return '0x2105';
    if (method === 'eth_blockNumber') return numberToHex(HEAD);
    if (method === 'eth_getBalance') {
      const [holder, tag] = p as [Address, Hex];
      return numberToHex(this.balance('ETH', holder, hexToBigInt(tag)));
    }
    if (method === 'eth_call') {
      const [{ to, data }, tag] = p as [{ to: Address; data: Hex }, Hex];
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
      if (functionName !== 'balanceOf') throw new Error(`unexpected ${functionName}`);
      const bal = this.balance(to, args[0] as Address, hexToBigInt(tag));
      return encodeAbiParameters([{ type: 'uint256' }], [bal]);
    }
    if (method === 'eth_getTransactionByHash') {
      const [hash] = p as [Hex];
      const to = this.txTo.get(hash);
      return to === undefined ? null : { hash, to };
    }
    if (method === 'eth_getLogs') {
      const [f] = p as [
        { fromBlock: Hex; toBlock: Hex; address?: Address; topics: (Hex | null)[] },
      ];
      const lo = hexToBigInt(f.fromBlock);
      const hi = hexToBigInt(f.toBlock);
      return this.logs
        .filter(
          (l) =>
            l.block >= lo &&
            l.block <= hi &&
            (!f.address || isAddressEqual(f.address, l.address)) &&
            f.topics.every((t, i) => t === null || t.toLowerCase() === l.topics[i]?.toLowerCase()),
        )
        .map((l, i) => ({
          address: l.address,
          topics: l.topics,
          data: l.data,
          blockNumber: numberToHex(l.block),
          blockHash: pad(numberToHex(l.block)),
          transactionHash: l.tx,
          transactionIndex: '0x0',
          logIndex: numberToHex(i),
          removed: false,
        }));
    }
    throw new Error(`synthetic chain: no ${method}`);
  }
}

let run: string;
let chain: SyntheticChain;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'agentpay-custody-'));
  chain = new SyntheticChain();
  // A's working capital and B's revenue: payer funds that never touch EZO
  chain.transfer(FORK_BLOCK + 1n, ADDR.WETH, SENDER, roles.A, 10n ** 18n);
  chain.transfer(FORK_BLOCK + 2n, ADDR.USDC, SENDER, roles.A, 50_000_000n);
  chain.transfer(FORK_BLOCK + 3n, ADDR.USDC, roles.A, B_PAYEE, 1_000_000n);
  chain.transfer(FORK_BLOCK + 4n, ADDR.USDC, roles.A, ADDR.X402_BATCH_SETTLEMENT, 5_000_000n);
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

describe('checkCustody on a synthetic block range', () => {
  it('passes a clean range, walking every block from fork+1 to the head', async () => {
    const report = await checkCustody({ client: chain.client(), run, roles, surface: 'metric' });
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.from).toBe(FROM.toString());
    expect(report.to).toBe(HEAD.toString());
    expect(report.blocks).toBe(10);
    expect(chain.calls.filter((m) => m === 'eth_getBalance')).toHaveLength(10);
    expect(chain.calls.filter((m) => m === 'eth_getLogs')).toHaveLength(20);
    expect(chain.calls).not.toContain('eth_getTransactionByHash');
    expect(report.feeLegs).toEqual([]);
    expect(readInvariants(run)).toMatchObject({
      ok: true,
      violations: [],
      checks: [{ surface: 'metric', ok: true }],
    });
    expect(readCustody(run)).toEqual({ file: 'invariants.json', ok: true, violations: 0 });
  });

  it('catches a planted Transfer(A → AUTH) with its block number', async () => {
    const planted = FORK_BLOCK + 6n;
    chain.transfer(planted, CBBTC, roles.A, roles.AUTH, 1234n);
    const report = await checkCustody({ client: chain.client(), run, roles, surface: 'metric' });
    expect(report.ok).toBe(false);
    const hits = report.violations.filter((v) => v.rule === 'payer-to-ezo');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.block).toBe(planted.toString());
    expect(hits[0]?.detail).toContain(`→ AUTH ${roles.AUTH}`);
    expect(hits[0]?.detail).toContain('of 1234 token 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf');
    expect(() => assertCustodyHeld(report)).toThrow(`block ${planted} payer-to-ezo`);
    const doc = readInvariants(run);
    expect(doc?.ok).toBe(false);
    expect(doc?.violations.map((v) => [v.block, v.rule])).toEqual([
      [planted.toString(), 'payer-to-ezo'],
    ]);
    expect(readCustody(run)).toEqual({ file: 'invariants.json', ok: false, violations: 1 });
  });

  it('a planted USDC Transfer(A → AUTH) also trips AUTH balance at that block and after', async () => {
    const planted = FORK_BLOCK + 8n;
    chain.transfer(planted, ADDR.USDC, roles.A, roles.AUTH, 1n);
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [planted.toString(), 'payer-to-ezo'],
      [planted.toString(), 'auth-balance'],
      [(planted + 1n).toString(), 'auth-balance'],
      [(planted + 2n).toString(), 'auth-balance'],
    ]);
  });

  it('flags Transfer(A → TREASURY) and a WETH Transfer(A → FEE) the same way', async () => {
    chain.transfer(FORK_BLOCK + 5n, ADDR.WETH, roles.A, roles.TREASURY, 7n);
    chain.transfer(FORK_BLOCK + 7n, ADDR.WETH, roles.A, roles.FEE, 9n);
    const report = await checkCustody({ client: chain.client(), run, roles });
    const hits = report.violations.filter((v) => v.rule === 'payer-to-ezo');
    expect(hits.map((v) => v.block)).toEqual([
      (FORK_BLOCK + 5n).toString(),
      (FORK_BLOCK + 7n).toString(),
    ]);
    expect(report.violations.filter((v) => v.rule === 'fee-balance').map((v) => v.block)).toEqual(
      [7n, 8n, 9n, 10n].map((n) => (FORK_BLOCK + n).toString()),
    );
  });

  it("lets FEE take the USDC fee leg of A's own relayed batch, and reports it", async () => {
    const block = FORK_BLOCK + 6n;
    const tx = chain.batch(block, roles.A, [
      [ADDR.USDC, B_PAYEE, 10_000_000n],
      [ADDR.USDC, roles.FEE, 28_100n],
    ]);
    // FEE may spend what it earned
    chain.transfer(FORK_BLOCK + 8n, ADDR.USDC, roles.FEE, SENDER, 28_100n);
    const report = await checkCustody({ client: chain.client(), run, roles, surface: 'relay' });
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.feeLegs).toEqual([{ block: block.toString(), tx, amount: '28100' }]);
    expect(chain.calls.filter((m) => m === 'eth_getTransactionByHash')).toHaveLength(1);
  });

  it('still catches a stray FEE inflow: from anyone else, or from A outside its own batch', async () => {
    chain.transfer(FORK_BLOCK + 5n, ADDR.USDC, SENDER, roles.FEE, 1n);
    // A's USDC moved by a tx to the token (a transferFrom or a plain transfer), not A's batch
    chain.transfer(FORK_BLOCK + 7n, ADDR.USDC, roles.A, roles.FEE, 2n);
    // a fee leg plus a stray in the same block: the leg covers only itself
    chain.batch(FORK_BLOCK + 9n, roles.A, [[ADDR.USDC, roles.FEE, 3n]]);
    chain.transfer(FORK_BLOCK + 9n, ADDR.USDC, SENDER, roles.FEE, 4n);
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [(FORK_BLOCK + 5n).toString(), 'fee-unearned'],
      [(FORK_BLOCK + 7n).toString(), 'payer-to-ezo'],
      [(FORK_BLOCK + 7n).toString(), 'fee-unearned'],
      [(FORK_BLOCK + 9n).toString(), 'fee-unearned'],
    ]);
    expect(report.violations[1]?.detail).toContain(`not A's own batch (tx to ${ADDR.USDC})`);
    expect(report.violations[3]?.detail).toContain('ΔUSDC 7 > 3');
    expect(report.feeLegs.map((l) => [l.block, l.amount])).toEqual([
      [(FORK_BLOCK + 9n).toString(), '3'],
    ]);
  });

  it("flags WETH to FEE even inside A's own batch: the fee is USDC only", async () => {
    chain.batch(FORK_BLOCK + 10n, roles.A, [[ADDR.WETH, roles.FEE, 1n]]);
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [(FORK_BLOCK + 10n).toString(), 'payer-to-ezo'],
      [(FORK_BLOCK + 10n).toString(), 'fee-balance'],
    ]);
    expect(report.feeLegs).toEqual([]);
  });

  it('lets TREASURY take USDC settled to it by x402BatchSettlement, and no more', async () => {
    chain.transfer(
      FORK_BLOCK + 5n,
      ADDR.USDC,
      ADDR.X402_BATCH_SETTLEMENT,
      roles.TREASURY,
      2_000_000n,
    );
    chain.settled(FORK_BLOCK + 5n, roles.TREASURY, ADDR.USDC, 2_000_000n);
    expect((await checkCustody({ client: chain.client(), run, roles })).ok).toBe(true);

    chain.transfer(
      FORK_BLOCK + 9n,
      ADDR.USDC,
      ADDR.X402_BATCH_SETTLEMENT,
      roles.TREASURY,
      3_000_001n,
    );
    chain.settled(FORK_BLOCK + 9n, roles.TREASURY, ADDR.USDC, 3_000_000n);
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations).toEqual([
      expect.objectContaining({
        block: (FORK_BLOCK + 9n).toString(),
        rule: 'treasury-unearned',
        detail: expect.stringContaining('ΔUSDC 3000001 > 3000000'),
      }),
    ]);
  });

  it('does not count a Settled event to another receiver, or from another contract, as earned', async () => {
    chain.transfer(FORK_BLOCK + 5n, ADDR.USDC, SENDER, roles.TREASURY, 1_000_000n);
    chain.settled(FORK_BLOCK + 5n, B_PAYEE, ADDR.USDC, 1_000_000n);
    chain.logs.push({
      block: FORK_BLOCK + 5n,
      address: B_PAYEE,
      data: encodeAbiParameters([{ type: 'uint128' }], [1_000_000n]),
      tx: pad('0xbad'),
      topics: [
        SETTLED_TOPIC,
        pad(roles.TREASURY.toLowerCase() as Hex),
        pad(ADDR.USDC.toLowerCase() as Hex),
        pad(SENDER.toLowerCase() as Hex),
      ],
    });
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [(FORK_BLOCK + 5n).toString(), 'treasury-unearned'],
    ]);
  });

  it('flags any ETH on A at the block it arrives', async () => {
    chain.deltas.push({ block: FORK_BLOCK + 4n, token: 'ETH', holder: roles.A, amount: 1n });
    chain.deltas.push({ block: FORK_BLOCK + 5n, token: 'ETH', holder: roles.A, amount: -1n });
    const report = await checkCustody({ client: chain.client(), run, roles });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [(FORK_BLOCK + 4n).toString(), 'payer-eth'],
    ]);
  });

  it('checks only [from, to] when given, and an empty range passes', async () => {
    chain.transfer(FORK_BLOCK + 2n, ADDR.USDC, roles.A, roles.AUTH, 1n);
    const late = await checkCustody({
      client: chain.client(),
      run,
      roles,
      from: FORK_BLOCK + 9n,
      to: HEAD,
    });
    expect(late.violations.map((v) => v.rule)).toEqual(['auth-balance', 'auth-balance']);
    const empty = await checkCustody({
      client: chain.client(),
      run,
      roles,
      from: HEAD + 1n,
      to: HEAD,
    });
    expect(empty).toMatchObject({ ok: true, blocks: 0, violations: [] });
  });

  it('merges every surface into invariants.json: one violation anywhere fails the run', async () => {
    await checkCustody({ client: chain.client(), run, roles, surface: 'channel' });
    chain.transfer(FORK_BLOCK + 3n, ADDR.USDC, roles.A, roles.FEE, 5n);
    await checkCustody({ client: chain.client(), run, roles, surface: 'metric' });
    const doc = readInvariants(run);
    expect(doc?.checks.map((c) => [c.surface, c.ok])).toEqual([
      ['channel', true],
      ['metric', false],
    ]);
    expect(doc?.ok).toBe(false);
    expect(doc?.violations.every((v) => v.surface === 'metric')).toBe(true);
    expect(readCustody(run)?.ok).toBe(false);
  });

  it('sends its per-block reads one at a time (anvil 1.7.1 stalls on a concurrent burst)', async () => {
    chain.delayMs = 2;
    const report = await checkCustody({
      client: chain.client(),
      run,
      roles,
      to: FORK_BLOCK + 3n,
    });
    expect(report.ok).toBe(true);
    // the TREASURY and FEE baselines, then 8 reads per block: 2 eth_getLogs, 5 balanceOf,
    // 1 eth_getBalance
    expect(chain.calls).toHaveLength(2 + 3 * 8);
    expect(chain.peak).toBe(1);
  });

  it('accepts accounts as roles, as freshRoles returns them', async () => {
    const accounts = {
      A: { address: roles.A },
      AUTH: { address: roles.AUTH },
      TREASURY: { address: roles.TREASURY },
      FEE: { address: roles.FEE },
    };
    chain.transfer(FORK_BLOCK + 4n, ADDR.USDC, roles.A, roles.AUTH, 1n);
    const report = await checkCustody({
      client: chain.client(),
      run,
      roles: accounts,
      to: FORK_BLOCK + 4n,
    });
    expect(report.violations.map((v) => [v.block, v.rule])).toEqual([
      [(FORK_BLOCK + 4n).toString(), 'payer-to-ezo'],
      [(FORK_BLOCK + 4n).toString(), 'auth-balance'],
    ]);
  });
});
