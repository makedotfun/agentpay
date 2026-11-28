import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  compileWire,
  ENTRY_FEE_MEMO,
  type FixtureKeyOptions,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  legsTo,
  memoInstruction,
  proxyRails,
  transferCheckedInstruction,
} from '@agentpay/solana/fixtures';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPolicy, policyPath } from '../policy.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { signTransaction } from './sign-transaction.ts';

/**
 * MEASURED, not a setting: how many wallet-paid transactions an owner-written
 * `solana.self_fee_lamports_per_day` of 100 000 lamports lets a wallet sign in a day before
 * `self_fee_over_budget`. There is no default allowance: the owner writes this one
 * into the home's policy file, and the loop must stop at exactly floor(allowance / fee per
 * transaction). Each transaction is a token payment the wallet pays its own fee for, signed through
 * `sign-transaction` on pinned rails, its fee the gate's own arithmetic: 5 000 lamports a
 * signature, plus the priority fee, the compute-unit price times the limit rounded up to a lamport.
 * The prices are the self-paid send's (`send.ts`): the floor, 1 micro-lamport a unit (a quiet
 * market, a fixed `priority_fee`, a failed fee read), and the cap `auto` reaches in a busy one,
 * 10 000; the limits are its 20 000 units, 80 000 with a create.
 *
 * Measured 2026-11-24 at an allowance of 100 000 lamports a day:
 *
 * | fee setting                                           | lamports a tx | signed in a day |
 * | ----------------------------------------------------- | ------------- | --------------- |
 * | the base fee alone (no compute budget)                | 5 000         | 20              |
 * | the floor price, 1 micro-lamport a unit, 20 000 units | 5 001         | 19              |
 * | the auto cap, 10 000 micro-lamports, 20 000 units     | 5 200         | 19              |
 * | the auto cap with a create, 80 000 units              | 5 800         | 17              |
 */

/**
 * Each case's own timeout, not vitest's 5 s default. A case signs 17 to 20 transactions through
 * `signTransaction`. Each one opens the vault, and each open is one scrypt at N 65536, r 8: about
 * 95 ms on an idle core, up to 22 of them with the seal and its read-back. That is about 2.1 s of
 * the 2.9 s a case takes alone on the rehearsal box. The rest is the fixture chain, the gate and the spend file.
 *
 * Sized for the slower of the two runs a CI job makes. `pnpm test` and the e2e `unit` surface run
 * the identical `vitest run`, so a case near its limit gets two chances to fail each job, and the
 * slower one sets the limit. The slower one is the e2e surface, which shares the machine with every
 * other test file at once. On the 16-vCPU rehearsal (2026-11-24) the four cases took 4.4 to 5.0 s
 * there, and one timed out at 5 s. GitHub's runner ran 429 such in-process tests at 0.83x the
 * rehearsal's per-test time (median 0.81, p95 1.00, p99 2.00). Its long wall time comes from
 * running the files nearly one at a time, not from slower tests. 20 s is about twice the p99 ratio
 * times the worst case seen (2 x 2.00 x 5.02 s), and seven times a case run alone.
 */
const CASE_TIMEOUT_MS = 20_000;

/** Lamports a transaction pays per signature. */
const PER_SIGNATURE = 5_000n;

/** The gate's fee for one signature and `budget`: the price times the limit, rounded up. */
function feeOf(budget?: { units: number; microLamports: bigint }): bigint {
  if (budget === undefined) return PER_SIGNATURE;
  return PER_SIGNATURE + (budget.microLamports * BigInt(budget.units) + 999_999n) / 1_000_000n;
}

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
type Instruction = Parameters<typeof compileWire>[0]['instructions'][number];

/** `SetComputeUnitLimit` (discriminator 2, u32 LE). */
function unitLimit(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET as Instruction['programAddress'], data };
}

/** `SetComputeUnitPrice` (discriminator 3, u64 LE micro-lamports a unit). */
function unitPrice(microLamports: bigint): Instruction {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET as Instruction['programAddress'], data };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-self-fee-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The allowance the owner writes in these homes: 100 000 lamports a day. */
const ALLOWANCE = 100_000;

/**
 * A home on the file tier with a Solana wallet in use and a policy file naming only the owner's
 * allowance of {@link ALLOWANCE}: every other field at its default (no USDC limit).
 */
async function freshHome(): Promise<{ home: string; vault: Vault; keys: FixtureKeys }> {
  const home = join(root, 'home');
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  const keys = await fixtureKeys({
    wallet: envelope.address as NonNullable<FixtureKeyOptions['wallet']>,
  });
  writeFileSync(
    policyPath(home),
    JSON.stringify({ v: 1, solana: { self_fee_lamports_per_day: ALLOWANCE } }),
    { mode: 0o600 },
  );
  return { home, vault, keys };
}

/**
 * Signs wallet-paid payments of 0.01 USDC (far inside every USDC cap) until one is refused, and
 * answers how many were signed, the refusal, and the fee each paid as the gate counts it.
 */
async function signUntilRefused(budget?: { units: number; microLamports: bigint }) {
  const { home, vault, keys } = await freshHome();
  // The owner's allowance, as the policy module reads it from the home's file.
  const allowance = BigInt(loadPolicy(home, {}).file.solana.self_fee_lamports_per_day ?? 0);
  expect(allowance).toBe(BigInt(ALLOWANCE));
  const wires = [];
  const enough = Number(allowance / PER_SIGNATURE) + 2;
  for (let i = 0; i < enough; i++) {
    const legs = await legsTo(keys, [{ owner: keys.escrow, amount: 10_000n }]);
    wires.push(
      compileWire({
        version: 'legacy',
        feePayer: keys.wallet,
        instructions: [
          ...(budget === undefined
            ? []
            : [unitLimit(budget.units), unitPrice(budget.microLamports)]),
          memoInstruction(ENTRY_FEE_MEMO),
          ...legs.map(transferCheckedInstruction),
        ],
      }),
    );
  }
  const reader = fakeReader(await fixtureChain(keys, wires));
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const ctx = {
    vault,
    rails: {
      pinnedRails: () => [proxyRails(keys)],
      ensureRails: async (origin: string) => {
        throw new Error(`no first use here: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(home, {}),
    reader: () => reader,
    window: (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
      new SpendWindow({ ...caps, file: spendFile }),
  };
  const fees: bigint[] = [];
  for (const wire of wires) {
    const answer = await signTransaction(ctx, { transaction: wire.wire, chain: SOLANA_MAINNET });
    if (!answer.ok) {
      return { allowance, signed: fees.length, refused: FailureAnswerSchema.parse(answer), fees };
    }
    fees.push(BigInt(answer.effects.lamports_out));
  }
  throw new Error(`${enough} wallet-paid transactions signed: no day cap was reached`);
}

describe('the self-fee allowance at 100 000 lamports a day the owner wrote, measured', () => {
  it.each([
    ['the base fee alone (no compute budget)', undefined],
    ['the floor price, 1 micro-lamport a unit, 20 000 units', { units: 20_000, microLamports: 1n }],
    [
      'the auto cap, 10 000 micro-lamports a unit, 20 000 units',
      { units: 20_000, microLamports: 10_000n },
    ],
    ['the auto cap with a create, 80 000 units', { units: 80_000, microLamports: 10_000n }],
  ] as const)(
    '%s',
    async (_name, budget) => {
      const { allowance, signed, refused, fees } = await signUntilRefused(budget);
      const fee = feeOf(budget);
      // Every transaction paid the fee the arithmetic gives, and the day held floor(allowance / fee).
      expect(new Set(fees)).toEqual(new Set([fee]));
      expect(BigInt(signed)).toBe(allowance / fee);
      expect([refused.exit, refused.rule]).toEqual([7, 'self_fee_over_budget']);
    },
    CASE_TIMEOUT_MS,
  );
});
