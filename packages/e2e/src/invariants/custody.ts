// The custody invariant, checked at every block from fork+1 to head after each surface: EZO never
// holds payer funds. Per block it reads `eth_getLogs` and `balanceOf` / `eth_getBalance` at that
// blockTag, and records the verdict in `<run>/invariants.json` (every surface's checks, merged).
//   - USDC and WETH balanceOf(AUTH) == 0
//   - WETH balanceOf(FEE) == 0, and FEE ΔUSDC(b) ≤ Σ fee legs in b: a fee leg is a USDC
//     Transfer(A → FEE) inside a tx sent to A itself, i.e. A's own relayed batch paying the fee
//   - TREASURY ΔUSDC(b) ≤ Σ Settled(receiver = TREASURY, token = USDC).amount in b from the
//     x402BatchSettlement contract: revenue for served calls only
//   - no Transfer(from = A, to ∈ {TREASURY, AUTH, FEE}), any token, other than a fee leg
//   - eth_getBalance(A) == 0
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADDR, FORK_BLOCK } from '@agentpay/core';
import {
  type Address,
  erc20Abi,
  getAddress,
  type Hash,
  type Hex,
  hexToBigInt,
  isAddressEqual,
  numberToHex,
  type PublicClient,
  pad,
  toEventSelector,
} from 'viem';
import { currentSurface } from '../lib/env.ts';
import { INVARIANTS_FILE } from '../lib/summary.ts';

export const TRANSFER_TOPIC: Hex = toEventSelector('Transfer(address,address,uint256)');
/** x402BatchSettlement `Settled(address indexed receiver, address indexed token, address indexed sender, uint128 amount)`. */
export const SETTLED_TOPIC: Hex = toEventSelector('Settled(address,address,address,uint128)');

export type CustodyRule =
  | 'auth-balance'
  | 'fee-balance'
  | 'fee-unearned'
  | 'treasury-unearned'
  | 'payer-to-ezo'
  | 'payer-eth';

export interface CustodyViolation {
  surface: string;
  /** Decimal block number. */
  block: string;
  rule: CustodyRule;
  detail: string;
}

type Who = Address | { address: Address };

export interface CustodyRoles {
  A: Who;
  AUTH: Who;
  TREASURY: Who;
  FEE: Who;
}

export type CustodyClient = Pick<
  PublicClient,
  'request' | 'readContract' | 'getBalance' | 'getBlockNumber'
>;

export interface CheckCustodyOptions {
  client: CustodyClient;
  run: string;
  roles: CustodyRoles;
  /** First block checked; default FORK_BLOCK + 1. */
  from?: bigint;
  /** Last block checked; default the head. */
  to?: bigint;
  /** The contract whose Settled events are TREASURY's earned revenue; default ADDR.X402_BATCH_SETTLEMENT. */
  earnedSource?: Address;
  /** Default the AGENTPAY_E2E_SURFACE marker, else `local`. */
  surface?: string;
}

/** A USDC Transfer(A → FEE) inside A's own batch: the relay fee, the one inflow FEE may take. */
export interface FeeLeg {
  /** Decimal block number. */
  block: string;
  tx: Hash;
  /** Decimal USDC units. */
  amount: string;
}

export interface CustodyReport {
  surface: string;
  from: string;
  to: string;
  blocks: number;
  ok: boolean;
  violations: CustodyViolation[];
  /** Every fee leg in [from, to], in block order. */
  feeLegs: FeeLeg[];
  checkedAt: string;
}

export interface CustodyCheck {
  surface: string;
  from: string;
  to: string;
  blocks: number;
  ok: boolean;
  violations: number;
  checkedAt: string;
}

/** `<run>/invariants.json`: `ok` and `violations` over every check, as summary.readCustody reads it. */
export interface InvariantsDoc {
  ok: boolean;
  violations: CustodyViolation[];
  checks: CustodyCheck[];
}

interface RpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  transactionHash: Hash | null;
}

const addressOf = (who: Who): Address => getAddress(typeof who === 'string' ? who : who.address);
const topicOf = (a: Address): Hex => pad(a.toLowerCase() as Hex, { size: 32 });
const topicAddress = (topic: Hex | undefined): Address | null =>
  topic && topic.length === 66 ? getAddress(`0x${topic.slice(26)}`) : null;

/** Walk every block in [from, to], record the verdict in invariants.json, and return it. */
export async function checkCustody(opts: CheckCustodyOptions): Promise<CustodyReport> {
  const { client } = opts;
  const surface = opts.surface ?? currentSurface() ?? 'local';
  const A = addressOf(opts.roles.A);
  const AUTH = addressOf(opts.roles.AUTH);
  const TREASURY = addressOf(opts.roles.TREASURY);
  const FEE = addressOf(opts.roles.FEE);
  const ezo: Array<[string, Address]> = [
    ['TREASURY', TREASURY],
    ['AUTH', AUTH],
    ['FEE', FEE],
  ];
  const earnedSource = getAddress(opts.earnedSource ?? ADDR.X402_BATCH_SETTLEMENT);
  const from = opts.from ?? FORK_BLOCK + 1n;
  const to = opts.to ?? (await client.getBlockNumber({ cacheTime: 0 }));

  const violations: CustodyViolation[] = [];
  const feeLegs: FeeLeg[] = [];
  const flag = (block: bigint, rule: CustodyRule, detail: string): void => {
    violations.push({ surface, block: block.toString(), rule, detail });
  };
  const balanceOf = (token: Address, holder: Address, block: bigint): Promise<bigint> =>
    client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
      blockNumber: block,
    });
  const logs = (block: bigint, filter: { address?: Address; topics: Hex[] }): Promise<RpcLog[]> =>
    client.request({
      method: 'eth_getLogs',
      params: [{ fromBlock: numberToHex(block), toBlock: numberToHex(block), ...filter }],
    }) as Promise<RpcLog[]>;
  /** The tx's `to`, or null for a creation or a tx the node does not know. */
  const txTo = async (hash: Hash): Promise<Address | null> => {
    const tx = (await client.request({
      method: 'eth_getTransactionByHash',
      params: [hash],
    })) as { to: Address | null } | null;
    return tx?.to ? getAddress(tx.to) : null;
  };

  // One read in flight at a time, never Promise.all: anvil 1.7.1 stalls on a burst of concurrent
  // reads pinned to a historical block (it deadlocked fixtures/keys.ts once, and timed an eth_call
  // out after 15 s).
  let treasuryBefore = from <= to ? await balanceOf(ADDR.USDC, TREASURY, from - 1n) : 0n;
  let feeBefore = from <= to ? await balanceOf(ADDR.USDC, FEE, from - 1n) : 0n;
  for (let b = from; b <= to; b++) {
    const fromA = await logs(b, { topics: [TRANSFER_TOPIC, topicOf(A)] });
    const settled = await logs(b, {
      address: earnedSource,
      topics: [SETTLED_TOPIC, topicOf(TREASURY), topicOf(ADDR.USDC)],
    });
    const authUsdc = await balanceOf(ADDR.USDC, AUTH, b);
    const authWeth = await balanceOf(ADDR.WETH, AUTH, b);
    const feeUsdc = await balanceOf(ADDR.USDC, FEE, b);
    const feeWeth = await balanceOf(ADDR.WETH, FEE, b);
    const treasury = await balanceOf(ADDR.USDC, TREASURY, b);
    const ethA = await client.getBalance({ address: A, blockNumber: b });

    let feeEarned = 0n;
    for (const log of fromA) {
      const dest = topicAddress(log.topics[2]);
      const hit = dest && ezo.find(([, addr]) => isAddressEqual(addr, dest));
      if (!hit) continue;
      const value = log.data && log.data.length > 2 ? hexToBigInt(log.data) : null;
      const token = getAddress(log.address);
      let outside = '';
      if (hit[0] === 'FEE' && isAddressEqual(token, ADDR.USDC) && value !== null) {
        // A relayed batch is a tx to A itself (Calibur runs it as A); anything else moving A's
        // USDC to FEE is not the fee A signed for.
        const tx = log.transactionHash;
        const sentTo = tx ? await txTo(tx) : null;
        if (tx && sentTo && isAddressEqual(sentTo, A)) {
          feeEarned += value;
          feeLegs.push({ block: b.toString(), tx, amount: value.toString() });
          continue;
        }
        outside = `, not A's own batch (tx to ${sentTo ?? 'nothing'})`;
      }
      flag(
        b,
        'payer-to-ezo',
        `Transfer(A ${A} → ${hit[0]} ${hit[1]}) of ${value ?? '?'} token ${token} in tx ${log.transactionHash}${outside}`,
      );
    }
    if (authUsdc !== 0n) flag(b, 'auth-balance', `USDC balanceOf(AUTH ${AUTH}) = ${authUsdc}`);
    if (authWeth !== 0n) flag(b, 'auth-balance', `WETH balanceOf(AUTH ${AUTH}) = ${authWeth}`);
    if (feeWeth !== 0n) flag(b, 'fee-balance', `WETH balanceOf(FEE ${FEE}) = ${feeWeth}`);
    const feeDelta = feeUsdc - feeBefore;
    if (feeDelta > feeEarned) {
      flag(
        b,
        'fee-unearned',
        `FEE ${FEE} ΔUSDC ${feeDelta} > ${feeEarned} in fee legs of A's own batches`,
      );
    }
    feeBefore = feeUsdc;

    const earned = settled.reduce((sum, log) => sum + hexToBigInt(log.data), 0n);
    const delta = treasury - treasuryBefore;
    if (delta > earned) {
      flag(
        b,
        'treasury-unearned',
        `TREASURY ${TREASURY} ΔUSDC ${delta} > ${earned} settled to it by ${earnedSource}`,
      );
    }
    treasuryBefore = treasury;
    if (ethA !== 0n) flag(b, 'payer-eth', `eth_getBalance(A ${A}) = ${ethA}`);
  }

  const report: CustodyReport = {
    surface,
    from: from.toString(),
    to: to.toString(),
    blocks: to >= from ? Number(to - from + 1n) : 0,
    ok: violations.length === 0,
    violations,
    feeLegs,
    checkedAt: new Date().toISOString(),
  };
  recordCustody(opts.run, report);
  return report;
}

export function readInvariants(run: string): InvariantsDoc | null {
  const file = join(run, INVARIANTS_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as InvariantsDoc;
}

/** Merge one report into `<run>/invariants.json`: a violation anywhere makes the run's `ok` false. */
export function recordCustody(run: string, report: CustodyReport): InvariantsDoc {
  const doc = readInvariants(run) ?? { ok: true, violations: [], checks: [] };
  doc.violations.push(...report.violations);
  doc.checks.push({
    surface: report.surface,
    from: report.from,
    to: report.to,
    blocks: report.blocks,
    ok: report.ok,
    violations: report.violations.length,
    checkedAt: report.checkedAt,
  });
  doc.ok = doc.violations.length === 0 && doc.checks.every((c) => c.ok);
  const file = join(run, INVARIANTS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, file);
  return doc;
}

/** Fail the surface with every violation's block number: `custody violated: block 53746405 payer-to-ezo …`. */
export function assertCustodyHeld(report: CustodyReport): void {
  if (report.ok) return;
  const lines = report.violations.map((v) => `block ${v.block} ${v.rule}: ${v.detail}`);
  throw new Error(
    `custody violated in ${report.violations.length} place(s) over blocks ${report.from}–${report.to}:\n${lines.join('\n')}`,
  );
}
