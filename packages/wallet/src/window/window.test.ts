import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentpayError, ErrorCode, isAgentpayError } from '@agentpay/core';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from '../api.ts';
import { sourceHook } from '../test-support/source-hook.ts';
import { DAY_MS, SpendWindow, usd } from '../window.ts';

// retire: 'breaks a lock held past the stale timeout, even by a live pid' — a lock naming a pid of this host is judged by that pid alone, so a live holder's lock is held however old: covered by 'holds a live holder’s lock of this host however old: the wait runs out naming the lock and the pid' in window-lock.test.ts; age still breaks another host's lock: 'breaks a lock its age judges (another host’s) held past the stale timeout'

const ONE_USDC = 1_000_000n;
/** Unix milliseconds on a whole second. */
const T0 = 1_800_000_000_000;
const WINDOW_URL = new URL('../window.ts', import.meta.url).href;
const SIG_A =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const SIG_B = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
/** Mainnet's CAIP-2 id: a self-paid spend is offered for release only on its own chain. */
const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const SIGNER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
/** Where a self-paid spend signed on mainnet was signed: its chain, the one a release reads. */
const ON_MAINNET = {
  chain: MAINNET,
  signer: SIGNER,
  blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi',
  slot: 500n,
  signedHeight: 850n,
};

/** A server on the ledger: builds its window, says ready, then spends once on 'go'. */
const SPENDER = `
const [url, file, op, paymentId, amount] = process.argv.slice(1);
const { SpendWindow } = await import(url);
const window = new SpendWindow({ perCall: ${ONE_USDC}n, perDay: ${ONE_USDC}n, file });
process.once('message', () => {
  let outcome;
  try {
    window[op](paymentId, BigInt(amount));
    outcome = { ok: true };
  } catch (error) {
    outcome = { ok: false, code: error.code ?? String(error) };
  }
  process.send(outcome, () => process.disconnect());
});
process.send('ready');
`;

/** Takes the lock as another server would, says so, and lets it go after \`ms\`. */
const HOLDER = `
import { openSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
const [lock, ms] = process.argv.slice(1);
const fd = openSync(lock, 'wx', 0o600);
writeSync(fd, process.pid + ' ' + hostname() + '\\n');
process.send('held');
setTimeout(() => {
  unlinkSync(lock);
  process.disconnect();
}, Number(ms));
`;

interface Outcome {
  ok: boolean;
  code?: string;
}

const children: ChildProcess[] = [];

/** The children resolve `@agentpay/*` to the workspace's sources: they run with no build. */
const hookDir = mkdtempSync(join(tmpdir(), 'agentpay-wallet-window-hook-'));
const HOOK = sourceHook(hookDir);
afterAll(() => {
  rmSync(hookDir, { recursive: true, force: true });
});

/** A node process running `code`, answering over IPC. */
function child(code: string, args: string[]) {
  const flags = ['--import', HOOK, '--input-type=module', '-e', code];
  const proc = spawn(process.execPath, [...flags, ...args], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(proc);
  let stderr = '';
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  return {
    pid: proc.pid,
    next: () =>
      new Promise<unknown>((resolve, reject) => {
        const closed = (status: number | null) =>
          reject(new Error(`child closed (${status}) before answering: ${stderr}`));
        proc.once('close', closed);
        proc.once('message', (message) => {
          proc.off('close', closed);
          resolve(message);
        });
      }),
    send: (message: string) => proc.send(message),
    exited: () => new Promise<void>((resolve) => proc.once('exit', () => resolve())),
  };
}

/** Every spender ready first, then all told to go at once. */
async function race(
  file: string,
  op: 'reserve' | 'record',
  spends: { paymentId: string; amount: bigint }[],
): Promise<Outcome[]> {
  const spenders = spends.map(({ paymentId, amount }) =>
    child(SPENDER, [WINDOW_URL, file, op, paymentId, String(amount)]),
  );
  await Promise.all(spenders.map((spender) => spender.next()));
  const outcomes = spenders.map((spender) => spender.next());
  for (const spender of spenders) spender.send('go');
  return (await Promise.all(outcomes)) as Outcome[];
}

interface LedgerFile {
  v: number;
  spends: Record<string, unknown>[];
  lamports?: Record<string, unknown>[];
}

function ledgerIn(file: string): LedgerFile {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function spendsIn(file: string): { paymentId: string; amount: string; until?: number }[] {
  return ledgerIn(file).spends as { paymentId: string; amount: string; until?: number }[];
}

/** What the USDC left reads as to a reader from before the lamports list: v 1 and `spends` only. */
function leftToOlderReader(file: string, perDay: bigint, now: number): bigint {
  const parsed = ledgerIn(file);
  if (parsed.v !== 1 || !Array.isArray(parsed.spends)) throw new Error('unknown format');
  const spent = parsed.spends
    .map((spend) => ({
      amount: BigInt(spend.amount as string),
      at: spend.at as number,
      until: spend.until as number | undefined,
    }))
    .filter(({ at, until }) => at > now - DAY_MS && (until === undefined || until * 1000 > now))
    .reduce((sum, spend) => sum + spend.amount, 0n);
  return spent >= perDay ? 0n : perDay - spent;
}

function writeLedger(file: string, body: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(body)}\n`, { mode: 0o600 });
}

afterEach(() => {
  for (const proc of children.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  }
});

describe('usd', () => {
  it('writes USDC units as dollars', () => {
    expect(usd(1_250_000n)).toBe('$1.25');
    expect(usd(0n)).toBe('$0');
  });
});

describe('SpendWindow.reserve', () => {
  it('checks and counts in one step, once per payment id', () => {
    const window = new SpendWindow({ perCall: 600_000n, perDay: ONE_USDC });

    expect(window.reserve('a', 600_000n)).toBe(true);
    expect(window.reserve('a', 600_000n)).toBe(false);
    expect(window.left()).toBe(400_000n);
    expect(() => window.reserve('b', 600_000n)).toThrow(/above the \$0\.4 left/);
    expect(() => window.reserve('c', 700_000n, ONE_USDC)).toThrow(AgentpayError);
    expect(() => window.reserve('d', 700_000n)).toThrow(
      /above the per-payment limit \$0\.6 and above the \$0\.4 left of the daily limit \$1/,
    );
    expect(window.has('b')).toBe(false);
    expect(window.left()).toBe(400_000n);
  });

  it('gives back what release uncounts', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC });
    window.reserve('a', 600_000n);

    window.release('a');
    window.release('never');

    expect(window.has('a')).toBe(false);
    expect(window.reserve('b', 600_000n)).toBe(true);
  });

  it('only reads in check', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC });

    window.check(ONE_USDC);
    expect(() => window.check(ONE_USDC + 1n)).toThrow(/above the per-payment limit \$1 /);
    expect(window.left()).toBe(ONE_USDC);
  });
});

describe('SpendWindow.record', () => {
  it('counts a spend with an until only until then, or until its 24 h end if sooner', () => {
    let now = T0;
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, now: () => now });

    window.record('a', 300_000n, T0 / 1000 + 60);
    window.record('b', 200_000n, T0 / 1000 + 2 * 86_400);
    window.record('c', 100_000n);

    expect(window.left()).toBe(400_000n);
    now = T0 + 59_999;
    expect(window.has('a')).toBe(true);
    now = T0 + 60_000;
    expect(window.has('a')).toBe(false);
    expect(window.left()).toBe(700_000n);
    now = T0 + DAY_MS - 1;
    expect(window.left()).toBe(700_000n);
    now = T0 + DAY_MS;
    expect(window.left()).toBe(ONE_USDC);
  });

  it('counts nothing whose until has passed, and leaves an id already counted as it was', () => {
    let now = T0;
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, now: () => now });
    window.record('a', 200_000n);

    window.record('gone', 300_000n, T0 / 1000);
    window.record('a', 200_000n, T0 / 1000 + 1);

    expect(window.has('gone')).toBe(false);
    now = T0 + 1_000;
    expect(window.left()).toBe(800_000n);
  });
});

describe('SpendWindow self-paid lamports', () => {
  it('counts the USDC out and the self-paid lamports of a transaction in one step', () => {
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 100_000n,
    });

    expect(window.reserveTransaction('sol_a', { amount: 250_000n, lamports: 15_000n })).toBe(true);
    expect(window.left()).toBe(750_000n);
    expect(window.lamportsLeft()).toBe(85_000n);
    // The same message bytes, signed again, count once.
    expect(window.reserveTransaction('sol_a', { amount: 250_000n, lamports: 15_000n })).toBe(false);
    expect(window.lamportsLeft()).toBe(85_000n);
    // A fee-only transaction counts no USDC.
    expect(window.reserveTransaction('sol_b', { amount: 0n, lamports: 5_000n })).toBe(true);
    expect(window.left()).toBe(750_000n);
    expect(window.lamportsLeft()).toBe(80_000n);
  });

  it('stops a loop of fees at the day cap, counting neither counter for the refused one', () => {
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 20_000n,
    });

    for (let i = 0; i < 4; i += 1) {
      expect(window.reserveTransaction(`sol_${i}`, { amount: 1_000n, lamports: 5_000n })).toBe(
        true,
      );
    }
    let refusal: unknown;
    try {
      window.reserveTransaction('sol_4', { amount: 1_000n, lamports: 5_000n });
    } catch (error) {
      refusal = error;
    }

    expect(isAgentpayError(refusal, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    expect((refusal as Error).message).toContain(
      '5000 lamports of fees are above the 0 left of the daily self-paid fee budget 20000 lamports',
    );
    expect(window.has('sol_4')).toBe(false);
    expect(window.left()).toBe(ONE_USDC - 4_000n);
  });

  it('refuses on USDC before it counts lamports, and the per-call cap applies', () => {
    const window = new SpendWindow({
      perCall: 500_000n,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 100_000n,
    });

    expect(() =>
      window.reserveTransaction('sol_a', { amount: 600_000n, lamports: 5_000n }),
    ).toThrow(/above the per-payment limit \$0\.5/);
    expect(() =>
      window.reserveTransaction('sol_a', { amount: 600_000n, perCall: ONE_USDC, lamports: 5_000n }),
    ).not.toThrow();
    expect(window.lamportsLeft()).toBe(95_000n);
  });

  it('has no self-fee budget by default, and a transaction another key pays needs none', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC });

    expect(window.selfFeeLamportsPerDay).toBe(0n);
    expect(() => window.reserveTransaction('sol_a', { amount: 1n, lamports: 5_000n })).toThrow(
      /self-paid fee budget 0 lamports/,
    );
    expect(window.reserveTransaction('sol_b', { amount: 1n })).toBe(true);
    expect(window.left()).toBe(ONE_USDC - 1n);
  });

  it('ages lamports out with their 24 h, and release frees both counters', () => {
    let now = T0;
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 10_000n,
      now: () => now,
    });
    window.reserveTransaction('sol_a', { amount: 100_000n, lamports: 6_000n });
    now = T0 + 1_000;
    window.reserveTransaction('sol_b', { amount: 100_000n, lamports: 4_000n });

    window.release('sol_b');
    expect(window.left()).toBe(900_000n);
    expect(window.lamportsLeft()).toBe(4_000n);
    now = T0 + DAY_MS;
    expect(window.lamportsLeft()).toBe(10_000n);
    expect(window.left()).toBe(ONE_USDC);
  });
});

describe('SpendWindow unlisted x402 allowance', () => {
  it('counts an unlisted payment against the caps and its own day in one step', () => {
    let now = T0;
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: 10n * ONE_USDC,
      unlistedPerDay: ONE_USDC,
      now: () => now,
    });

    // Each one fits the allowance alone; together the day stops them.
    for (let i = 0; i < 4; i += 1) {
      expect(window.reserveTransaction(`sol_${i}`, { amount: 250_000n, unlisted: true })).toBe(
        true,
      );
    }
    expect(window.unlistedLeft()).toBe(0n);
    expect(window.left()).toBe(9n * ONE_USDC);
    let refusal: unknown;
    try {
      window.reserveTransaction('sol_4', { amount: 250_000n, unlisted: true });
    } catch (error) {
      refusal = error;
    }
    expect(isAgentpayError(refusal, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
    expect((refusal as Error).message).toContain(
      'above the $0 left of the daily unlisted allowance $1 (x402.unlisted_per_day_usdc)',
    );
    expect(window.has('sol_4')).toBe(false);
    expect(window.left()).toBe(9n * ONE_USDC);
    // A pinned counterparty's payment takes nothing of the allowance.
    expect(window.reserveTransaction('sol_pinned', { amount: 250_000n })).toBe(true);
    // Released, the allowance comes back; aged out, all of it does.
    window.release('sol_0');
    expect(window.unlistedLeft()).toBe(250_000n);
    now = T0 + DAY_MS;
    expect(window.unlistedLeft()).toBe(ONE_USDC);
  });

  it('has no unlisted allowance by default', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC });

    expect(window.unlistedPerDay).toBe(0n);
    expect(() => window.reserveTransaction('sol_a', { amount: 1n, unlisted: true })).toThrow(
      /daily unlisted allowance \$0/,
    );
    expect(window.left()).toBe(ONE_USDC);
  });

  it('keeps the allowance in its own list, which a reader before it ignores', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentpay-wallet-window-'));
    try {
      const file = join(dir, 'wallets', 'mcp-spend.json');
      const options = {
        perCall: ONE_USDC,
        perDay: ONE_USDC,
        unlistedPerDay: 500_000n,
        file,
        now: () => T0,
      };
      new SpendWindow(options).reserveTransaction('sol_a', { amount: 300_000n, unlisted: true });

      expect(ledgerIn(file)).toEqual({
        v: 1,
        spends: [{ paymentId: 'sol_a', amount: '300000', at: T0 }],
        unlisted: [{ paymentId: 'sol_a', amount: '300000', at: T0 }],
      });
      expect(leftToOlderReader(file, ONE_USDC, T0)).toBe(700_000n);
      const restarted = new SpendWindow(options);
      expect(restarted.unlistedLeft()).toBe(200_000n);
      restarted.release('sol_a');
      expect(ledgerIn(file)).toEqual({ v: 1, spends: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SpendWindow release of a self-paid transaction that can no longer land', () => {
  function windowAt(now: () => number, file?: string) {
    return new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 100_000n,
      now,
      ...(file === undefined ? {} : { file }),
    });
  }

  it('offers only marked transactions past their last valid block height', () => {
    const window = windowAt(() => T0);
    window.reserveTransaction('sol_self', {
      amount: 300_000n,
      lamports: 5_000n,
      lapse: ON_MAINNET,
    });
    window.reserveTransaction('sol_other', { amount: 200_000n });

    expect(window.selfPaid('sol_self', { signature: SIG_A, lastValidBlockHeight: 1_000n })).toBe(
      true,
    );
    expect(window.selfPaid('never', { signature: SIG_B, lastValidBlockHeight: 1_000n })).toBe(
      false,
    );

    expect(window.lapsed(MAINNET, 1_000n)).toEqual([]);
    expect(window.lapsed(MAINNET, 1_001n)).toEqual([
      {
        paymentId: 'sol_self',
        signature: SIG_A,
        lastValidBlockHeight: 1_000n,
        signer: SIGNER,
        slot: 500n,
      },
    ]);
  });

  it('frees the amount and its lamports once released, where another fee payer keeps its 24 h', () => {
    let now = T0;
    const window = windowAt(() => now);
    window.reserveTransaction('sol_self', {
      amount: 300_000n,
      lamports: 5_000n,
      lapse: ON_MAINNET,
    });
    window.reserveTransaction('sol_other', { amount: 200_000n });
    window.selfPaid('sol_self', { signature: SIG_A, lastValidBlockHeight: 1_000n });

    for (const { paymentId } of window.lapsed(MAINNET, 2_000n)) window.release(paymentId);

    expect(window.left()).toBe(800_000n);
    expect(window.lamportsLeft()).toBe(100_000n);
    expect(window.lapsed(MAINNET, 2_000n)).toEqual([]);
    now = T0 + DAY_MS - 1;
    expect(window.has('sol_other')).toBe(true);
    now = T0 + DAY_MS;
    expect(window.left()).toBe(ONE_USDC);
  });

  it('offers nothing that has aged out of the day', () => {
    let now = T0;
    const window = windowAt(() => now);
    window.reserveTransaction('sol_self', {
      amount: 300_000n,
      lamports: 5_000n,
      lapse: ON_MAINNET,
    });
    window.selfPaid('sol_self', { signature: SIG_A, lastValidBlockHeight: 1_000n });

    now = T0 + DAY_MS;
    expect(window.lapsed(MAINNET, 2_000n)).toEqual([]);
    expect(window.selfPaid('sol_self', { signature: SIG_A, lastValidBlockHeight: 1_000n })).toBe(
      false,
    );
  });
});

describe('SpendWindow on a file', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentpay-wallet-window-'));
    file = join(dir, 'wallets', 'mcp-spend.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps reservations owner-only across a restart, and leaves no lock behind', () => {
    const first = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    first.reserve('a', 600_000n);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.lock`)).toBe(false);
    const restarted = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    expect(restarted.left()).toBe(400_000n);
    expect(() => restarted.reserve('b', 600_000n)).toThrow(/BUDGET_EXCEEDED/);
    restarted.release('a');
    expect(first.left()).toBe(ONE_USDC);
  });

  it("keeps a spend's until across a restart", () => {
    let now = T0;
    const options = { perCall: ONE_USDC, perDay: ONE_USDC, file, now: () => now };
    new SpendWindow(options).record('a', 600_000n, T0 / 1000 + 60);

    expect(ledgerIn(file)).toEqual({
      v: 1,
      spends: [{ paymentId: 'a', amount: '600000', at: T0, until: T0 / 1000 + 60 }],
    });
    const restarted = new SpendWindow(options);
    now = T0 + 59_999;
    expect(restarted.left()).toBe(400_000n);
    now = T0 + 60_000;
    expect(restarted.left()).toBe(ONE_USDC);
  });

  it('reads a ledger written before spends had an until, each counted its whole 24 h', () => {
    const old = { paymentId: 'old', amount: '600000', at: T0 - 1_000 };
    writeLedger(file, { v: 1, spends: [old] });
    let now = T0;
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file, now: () => now });

    expect(window.left()).toBe(400_000n);
    window.record('new', 100_000n, T0 / 1000 + 2 * 86_400);
    expect(spendsIn(file)).toEqual([
      old,
      { paymentId: 'new', amount: '100000', at: T0, until: T0 / 1000 + 2 * 86_400 },
    ]);
    now = T0 - 1_000 + DAY_MS - 1;
    expect(window.left()).toBe(300_000n);
    now = T0 - 1_000 + DAY_MS;
    expect(window.left()).toBe(900_000n);
  });

  it('keeps the self-paid lamports in a list beside spends that a reader before it ignores', () => {
    let now = T0;
    const options = {
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 100_000n,
      file,
      now: () => now,
    };
    const window = new SpendWindow(options);
    window.reserve('base', 100_000n);
    window.reserveTransaction('sol_a', { amount: 250_000n, lamports: 15_000n, lapse: ON_MAINNET });
    window.selfPaid('sol_a', { signature: SIG_A, lastValidBlockHeight: 12_345_678_901n });

    expect(ledgerIn(file)).toEqual({
      v: 1,
      spends: [
        { paymentId: 'base', amount: '100000', at: T0 },
        {
          paymentId: 'sol_a',
          amount: '250000',
          at: T0,
          signature: SIG_A,
          lastValidBlockHeight: '12345678901',
          lapse: { ...ON_MAINNET, slot: '500', signedHeight: '850' },
        },
      ],
      lamports: [{ paymentId: 'sol_a', amount: '15000', at: T0 }],
    });
    expect(leftToOlderReader(file, ONE_USDC, T0)).toBe(650_000n);
    now = T0 + 1_000;
    const restarted = new SpendWindow(options);
    expect(restarted.left()).toBe(650_000n);
    expect(restarted.lamportsLeft()).toBe(85_000n);
    expect(restarted.lapsed(MAINNET, 12_345_678_902n)).toEqual([
      {
        paymentId: 'sol_a',
        signature: SIG_A,
        lastValidBlockHeight: 12_345_678_901n,
        signer: SIGNER,
        slot: 500n,
      },
    ]);
    restarted.release('sol_a');
    expect(ledgerIn(file)).toEqual({
      v: 1,
      spends: [{ paymentId: 'base', amount: '100000', at: T0 }],
    });
  });

  it('takes an id held in either list as counted, and counts it nothing more', () => {
    writeLedger(file, {
      v: 1,
      spends: [{ paymentId: 'sol_a', amount: '0', at: T0 }],
      lamports: [{ paymentId: 'sol_a', amount: '5000', at: T0 }],
    });
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 10_000n,
      file,
      now: () => T0,
    });

    expect(window.reserveTransaction('sol_a', { amount: 0n, lamports: 5_000n })).toBe(false);
    expect(window.lamportsLeft()).toBe(5_000n);
  });

  it.each([
    [
      'an until that is no unix time',
      { v: 1, spends: [{ paymentId: 'a', amount: '1', at: T0, until: 'soon' }] },
    ],
    ['an at that is no unix time', { v: 1, spends: [{ paymentId: 'a', amount: '1', at: null }] }],
    ['an unknown version', { v: 2, spends: [] }],
    ['a lamports field that is no list', { v: 1, spends: [], lamports: {} }],
    ['lamports with no at', { v: 1, spends: [], lamports: [{ paymentId: 'a', amount: '5000' }] }],
    [
      'a block height that is no integer',
      {
        v: 1,
        spends: [
          { paymentId: 'a', amount: '1', at: T0, signature: SIG_A, lastValidBlockHeight: 12.5 },
        ],
      },
    ],
    [
      'an empty signature',
      { v: 1, spends: [{ paymentId: 'a', amount: '1', at: T0, signature: '' }] },
    ],
  ])('refuses a ledger with %s, rather than drop the entry', (_name, body) => {
    writeLedger(file, body);
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file, now: () => T0 });

    expect(() => window.left()).toThrow(/is unreadable .*nothing is paid/);
    expect(() => window.lamportsLeft()).toThrow(WalletError);
    expect(() => window.reserve('b', 100_000n)).toThrow(/is unreadable/);
  });

  it('throws a WalletError for a ledger it cannot read at all', () => {
    mkdirSync(file, { recursive: true });
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });

    let thrown: unknown;
    try {
      window.left();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(WalletError);
    expect(thrown).toMatchObject({ name: 'WalletError', code: 'LEDGER_UNREADABLE' });
    expect((thrown as Error).message).toContain(`budget ledger ${file}`);
  });

  it('lets exactly one of 8 processes spend 0.6 of a 1.0 day at the same moment', async () => {
    const outcomes = await race(
      file,
      'reserve',
      Array.from({ length: 8 }, (_, i) => ({ paymentId: `pay-${i}`, amount: 600_000n })),
    );

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.code === 'BUDGET_EXCEEDED')).toHaveLength(7);
    expect(spendsIn(file)).toEqual([expect.objectContaining({ amount: '600000' })]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.lock`)).toBe(false);
  }, 30_000);

  it('loses none of 8 payments recorded by 8 processes at the same moment', async () => {
    const outcomes = await race(
      file,
      'record',
      Array.from({ length: 8 }, (_, i) => ({ paymentId: `pay-${i}`, amount: 100_000n })),
    );

    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(spendsIn(file).map((spend) => spend.paymentId)).toEqual(
      expect.arrayContaining(Array.from({ length: 8 }, (_, i) => `pay-${i}`)),
    );
    expect(spendsIn(file)).toHaveLength(8);
  }, 30_000);

  it('waits for a lock another live process holds', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    window.record('first', 1n);
    const holder = child(HOLDER, [`${file}.lock`, '300']);
    await holder.next();

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(window.has('a')).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  }, 30_000);

  it('breaks a lock whose holder on this host is gone, at once', async () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    window.record('first', 1n);
    const gone = child('', []);
    await gone.exited();
    writeFileSync(`${file}.lock`, `${gone.pid} ${hostname()}\n`, { mode: 0o600 });

    const started = Date.now();
    window.reserve('a', 600_000n);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(window.has('a')).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  }, 30_000);

  it('breaks a lock its age judges (another host’s) held past the stale timeout', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC, file });
    window.record('first', 1n);
    // A pid alive here, named for another host: no liveness to ask, so its age judges it.
    writeFileSync(`${file}.lock`, `${process.pid} not-${hostname()}\n`, { mode: 0o600 });
    const minuteAgo = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, minuteAgo, minuteAgo);

    window.reserve('a', 600_000n);

    expect(window.has('a')).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe('SpendWindow: a cap counts what it names', () => {
  const MINT = 'So11111111111111111111111111111111111111112';
  const OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

  function refusalOf(task: () => unknown): Error {
    try {
      task();
    } catch (error) {
      expect(isAgentpayError(error, ErrorCode.BUDGET_EXCEEDED)).toBe(true);
      return error as Error;
    }
    throw new Error('expected a refusal');
  }

  it('counts the SOL paid beyond fees against its own day, beside the USDC and the self-paid fee', () => {
    let now = T0;
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      selfFeeLamportsPerDay: 100_000n,
      solPerDayLamports: 3_000_000n,
      now: () => now,
    });
    expect(window.solLeft()).toBe(3_000_000n);
    expect(
      window.reserveTransaction('sol_a', { amount: 0n, lamports: 5_000n, solLamports: 1_488_440n }),
    ).toBe(true);
    expect(window.solLeft()).toBe(1_511_560n);
    expect(window.lamportsLeft()).toBe(95_000n);
    expect(window.left()).toBe(ONE_USDC);

    // Two more rents do not fit the day: refused, nothing of it counted.
    const refusal = refusalOf(() =>
      window.reserveTransaction('sol_b', { amount: 1n, lamports: 5_000n, solLamports: 2_976_880n }),
    );
    expect(refusal.message).toContain(
      '2976880 lamports paid beyond network fees are above the 1511560 left of the daily SOL budget 3000000 lamports (sol_per_day_lamports)',
    );
    expect(window.has('sol_b')).toBe(false);
    expect(window.left()).toBe(ONE_USDC);
    expect(window.lamportsLeft()).toBe(95_000n);

    // Released with the rest of its spend, and aged out with its 24 h.
    window.release('sol_a');
    expect(window.solLeft()).toBe(3_000_000n);
    window.reserveTransaction('sol_c', { amount: 0n, solLamports: 1_000_000n });
    now = T0 + DAY_MS;
    expect(window.solLeft()).toBe(3_000_000n);
  });

  it('has no SOL budget by default', () => {
    const window = new SpendWindow({ perCall: ONE_USDC, perDay: ONE_USDC });
    expect(window.solPerDayLamports).toBe(0n);
    expect(() => window.reserveTransaction('sol_a', { amount: 0n, solLamports: 1n })).toThrow(
      /daily SOL budget 0 lamports/,
    );
    expect(window.reserveTransaction('sol_b', { amount: 0n, solLamports: 0n })).toBe(true);
  });

  it('counts another mint against its own caps only, never the USDC ones', () => {
    const window = new SpendWindow({
      perCall: ONE_USDC,
      perDay: ONE_USDC,
      mintCaps: { [MINT]: { perCall: 5_000_000n, perDay: 8_000_000n } },
    });
    expect(window.mintLeft(MINT)).toBe(8_000_000n);
    // Two legs of the mint, 4 900 000 together: above the USDC caps, inside the mint's.
    expect(
      window.reserveTransaction('sol_a', {
        amount: 0n,
        tokens: [
          { mint: MINT, amount: 4_000_000n },
          { mint: MINT, amount: 900_000n },
        ],
      }),
    ).toBe(true);
    expect(window.left()).toBe(ONE_USDC);
    expect(window.mintLeft(MINT)).toBe(3_100_000n);

    const spending = (id: string, amount: bigint) => () =>
      window.reserveTransaction(id, { amount: 0n, tokens: [{ mint: MINT, amount }] });
    expect(refusalOf(spending('sol_b', 5_000_001n)).message).toContain(
      `5000001 base units of ${MINT} are above its per-transaction cap 5000000 (mint_caps)`,
    );
    expect(refusalOf(spending('sol_c', 3_100_001n)).message).toContain(
      'above the 3100000 left of its daily cap 8000000 (mint_caps)',
    );
    expect(window.has('sol_c')).toBe(false);

    // A mint with no cap counts against nothing, so it is refused.
    expect(window.mintLeft(OTHER)).toBe(0n);
    expect(
      refusalOf(() =>
        window.reserveTransaction('sol_d', { amount: 0n, tokens: [{ mint: OTHER, amount: 1n }] }),
      ).message,
    ).toContain("the policy's mint_caps names none for it");

    window.release('sol_a');
    expect(window.mintLeft(MINT)).toBe(8_000_000n);
  });

  it('keeps the SOL and mint counters across a restart, and reads a ledger from before them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentpay-wallet-window-'));
    try {
      const file = join(dir, 'wallets', 'mcp-spend.json');
      const options = {
        perCall: ONE_USDC,
        perDay: ONE_USDC,
        solPerDayLamports: 10_000_000n,
        mintCaps: { [MINT]: { perCall: 5n, perDay: 9n } },
        file,
        now: () => T0,
      };
      new SpendWindow(options).reserveTransaction('sol_a', {
        amount: 0n,
        solLamports: 2_560_320n,
        tokens: [{ mint: MINT, amount: 4n }],
      });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
        sol: [{ paymentId: 'sol_a', amount: '2560320', at: T0 }],
        tokens: [{ paymentId: 'sol_a', mint: MINT, amount: '4', at: T0 }],
      });
      const restarted = new SpendWindow(options);
      expect(restarted.solLeft()).toBe(10_000_000n - 2_560_320n);
      expect(restarted.mintLeft(MINT)).toBe(5n);

      // A ledger written before the counters: nothing counted against them.
      writeFileSync(file, `${JSON.stringify({ v: 1, spends: [] })}\n`, { mode: 0o600 });
      expect(new SpendWindow(options).solLeft()).toBe(10_000_000n);
      // One whose counters do not read is refused, never started over.
      writeFileSync(file, `${JSON.stringify({ v: 1, spends: [], sol: {} })}\n`, { mode: 0o600 });
      expect(() => new SpendWindow(options).solLeft()).toThrow(WalletError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
