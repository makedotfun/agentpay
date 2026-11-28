import { type Hex, NonceTooLowError, TransactionExecutionError } from 'viem';
import { describe, expect, it } from 'vitest';
import { isNonceError, NonceManager } from './nonce.ts';
import { EXECUTOR, fakeChain, rpcParams } from './test-chain.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function managerAt(pending: number) {
  const { client, state } = fakeChain();
  state.nonce.set(EXECUTOR.toLowerCase(), pending);
  const reads = () => state.calls.filter((c) => c.method === 'eth_getTransactionCount').length;
  return { nonces: new NonceManager({ client, address: EXECUTOR }), state, reads };
}

describe('NonceManager', () => {
  it('hands 20 concurrent assignments 20 distinct, consecutive nonces from one chain read', async () => {
    const { nonces, state, reads } = managerAt(7);
    const assigned = await Promise.all(
      Array.from({ length: 20 }, () =>
        nonces.withNonce(async (nonce) => {
          await tick();
          return nonce;
        }),
      ),
    );
    expect(new Set(assigned).size).toBe(20);
    expect([...assigned].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => 7 + i),
    );
    expect(reads()).toBe(1);
    expect(rpcParams(state, 'eth_getTransactionCount')[1]).toBe('pending');
  });

  it('keeps one assignment in flight at a time', async () => {
    const { nonces } = managerAt(0);
    let inFlight = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        nonces.withNonce(async (nonce) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await tick();
          inFlight--;
          return nonce;
        }),
      ),
    );
    expect(peak).toBe(1);
  });

  it('re-syncs from the chain and retries once on a nonce error', async () => {
    const { nonces, state, reads } = managerAt(0);
    expect(await nonces.withNonce(async (n) => n)).toBe(0);
    // Another sender moved the executor's nonce to 5 behind the manager's back.
    state.nonce.set(EXECUTOR.toLowerCase(), 5);
    const tried: number[] = [];
    const sent = await nonces.withNonce(async (n) => {
      tried.push(n);
      if (n < 5) throw new Error('nonce too low: next nonce 5, tx nonce 1');
      return n;
    });
    expect(tried).toEqual([1, 5]);
    expect(sent).toBe(5);
    expect(await nonces.withNonce(async (n) => n)).toBe(6);
    expect(reads()).toBe(2);
  });

  it('does not retry any other failure, and re-reads the chain on the next assignment', async () => {
    const { nonces, reads } = managerAt(3);
    let attempts = 0;
    await expect(
      nonces.withNonce(async () => {
        attempts++;
        throw new Error('insufficient funds for gas * price + value');
      }),
    ).rejects.toThrow('insufficient funds');
    expect(attempts).toBe(1);
    expect(await nonces.withNonce(async (n) => n)).toBe(3);
    expect(reads()).toBe(2);
  });

  it('keeps serving after a failed assignment (the queue does not jam)', async () => {
    const { nonces } = managerAt(0);
    const failed = nonces.withNonce(async () => {
      throw new Error('boom');
    });
    const next = nonces.withNonce(async (n) => n);
    await expect(failed).rejects.toThrow('boom');
    expect(await next).toBe(0);
  });
});

describe('isNonceError', () => {
  it("recognises viem's NonceTooLowError anywhere in the cause chain", () => {
    const cause = new NonceTooLowError({ nonce: 1 });
    const wrapped = new TransactionExecutionError(cause, {
      account: { address: EXECUTOR, type: 'json-rpc' },
      to: EXECUTOR,
      data: '0x' as Hex,
    } as never);
    expect(isNonceError(wrapped)).toBe(true);
  });

  it('recognises node messages and ignores everything else', () => {
    expect(isNonceError(new Error('nonce too high'))).toBe(true);
    expect(isNonceError(new Error('replacement transaction underpriced'))).toBe(true);
    expect(isNonceError(new Error('insufficient funds'))).toBe(false);
    expect(isNonceError('nonce too low')).toBe(false);
  });
});
