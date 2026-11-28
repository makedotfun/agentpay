import type { Address } from '@solana/kit';
import { transactionErrorName } from '../contract.ts';
import type { DecodedTransaction, PinnedProgramView } from '../decode/types.ts';
import { type GateFailure, hold, railsOn, refuse, solOutRefusal } from './rules.ts';
import type {
  AccountOwnerInfo,
  ChainReader,
  Effects,
  GatePolicy,
  PinnedRails,
  SimulatedTokenBalance,
  TokenAccountState,
  TokenOut,
} from './types.ts';

/**
 * The simulated path, for a transaction that carries an instruction of a program a
 * pinned rails file names (Make.fun's claims and bets): its effects on the wallet are read from a
 * simulation, not from the instructions.
 *
 * 1. `checkPinnedInstructions`: each such instruction's discriminator must be one its rails file
 *    lists, else the transaction is held (exit 5 `unlisted_program_instruction`) until a rails
 *    version lists it.
 * 2. `judgeSimulation`: `ChainReader.simulate` (signature checks off); an error is exit 6
 *    `simulation_failed`. From the answer: per mint, the net change over the token accounts the
 *    wallet owns (a net loss is a token out, counted against the caps); the wallet's net lamports,
 *    refused when what it pays beyond its own network fee exceeds `sol_cap_lamports` (exit 7
 *    `sol_out`, its numbers carried for the wallet's words), and otherwise carried in
 *    `lamports_out`, so the spend window counts what it pays beyond its fee against
 *    `sol_per_day_lamports`; and the wallet's token accounts after, refused when an owner, a
 *    delegate (or a larger delegated amount) or a close authority changed or one closed (exit 4
 *    `authority_change`).
 */

/** A pinned program's instruction its rails file lists. */
export interface ListedInstruction {
  index: number;
  program: Address;
  /** The program's name in the rails file. */
  programName: string;
  /** The instruction's name in the rails file. */
  name: string;
  /** The rails id that lists it. */
  rail: string;
}

export interface ListedVerdict {
  kind: 'listed';
  listed: readonly ListedInstruction[];
}

/** The pinned-program instructions of a classified transaction, in message order. */
export function pinnedInstructionsOf(decoded: DecodedTransaction): PinnedProgramView[] {
  return decoded.instructions.filter((ix): ix is PinnedProgramView => ix.kind === 'pinned');
}

/** True when the transaction takes the simulated path: it holds a pinned program's instruction. */
export function needsSimulation(decoded: DecodedTransaction): boolean {
  return decoded.instructions.some((ix) => ix.kind === 'pinned');
}

/**
 * Every pinned-program instruction must be one its rails file lists by discriminator; the first
 * that is not is held (`unlisted_program_instruction`).
 */
export function checkPinnedInstructions(
  decoded: DecodedTransaction,
  chain: string,
  rails: readonly PinnedRails[],
): ListedVerdict | GateFailure {
  const pinned = railsOn(chain, rails);
  const listed: ListedInstruction[] = [];
  for (const ix of pinnedInstructionsOf(decoded)) {
    const owner = pinned.find((r) =>
      Object.values(r.payload.programs).some((p) => p.id === ix.programAddress),
    );
    const entry = owner
      ? Object.entries(owner.payload.programs).find(([, p]) => p.id === ix.programAddress)
      : undefined;
    const instruction = entry?.[1].instructions.find((i) => i.discriminator === ix.discriminator);
    if (!owner || !entry || !instruction) {
      const rail = owner?.payload.id;
      return hold(
        'unlisted_program_instruction',
        `instruction ${ix.index} of ${ix.programName} (${ix.programAddress}) has the discriminator ${ix.discriminator}, which ${rail ?? 'no pinned rails file'} does not list: it waits for a rails version that lists it, or the owner's approval`,
        { ...(rail === undefined ? {} : { rail }), counterparty: ix.programAddress },
      );
    }
    listed.push({
      index: ix.index,
      program: ix.programAddress,
      programName: entry[0],
      name: instruction.name,
      rail: owner.payload.id,
    });
  }
  return { kind: 'listed', listed };
}

export interface SimulationInput {
  decoded: DecodedTransaction;
  /** The wire as base64, slots as they came. */
  wireBase64: string;
  wallet: Address;
  policy: GatePolicy;
  reader: ChainReader;
  /** The network fee the wallet pays as fee payer (`RailVerdict.selfFeeLamports`), else 0. */
  selfFeeLamports: bigint;
}

/** What the simulation says the transaction does to the wallet. */
export interface SimulatedVerdict {
  kind: 'simulated';
  /** Each net loss per mint as a token out (no `to`), the lamports it pays, the fee payer. */
  effects: Effects;
  /** The net change per mint over the wallet's token accounts (negative is out). */
  tokenDelta: ReadonlyMap<Address, bigint>;
  /** The wallet's net lamports, its own fee included (negative is out). */
  lamportsDelta: bigint;
  unitsConsumed: bigint | null;
}

export async function judgeSimulation(
  input: SimulationInput,
): Promise<SimulatedVerdict | GateFailure> {
  const { decoded, wallet, policy, reader } = input;
  const writable = [...new Set(decoded.accounts.filter((a) => a.writable).map((a) => a.address))];
  const before = await reader.accountOwners(writable);
  const sim = await reader.simulate(input.wireBase64, writable);
  if (!sim.ok) {
    return {
      kind: 'unexplained',
      rule: 'simulation_failed',
      why: `the simulation failed: ${simulationErrorName(sim.error)}`,
    };
  }

  const walletIndex = decoded.accounts.findIndex((a) => a.address === wallet);
  const pre = sim.preLamports[walletIndex];
  const post = sim.postLamports[walletIndex];
  if (walletIndex < 0 || pre === undefined || post === undefined) {
    return {
      kind: 'unexplained',
      rule: 'simulation_failed',
      why: "the simulation does not report this wallet's lamports",
    };
  }
  if (sim.postAccounts.length !== writable.length) {
    return {
      kind: 'unexplained',
      rule: 'simulation_failed',
      why: 'the simulation does not report every account it was asked for',
    };
  }

  const changed = authorityChange(wallet, writable, before, sim.postAccounts);
  if (changed) return refuse('authority_change', changed);

  const lamportsDelta = post - pre;
  const beyondFee = -lamportsDelta - input.selfFeeLamports;
  if (beyondFee > policy.sol_cap_lamports) {
    return solOutRefusal(beyondFee, policy.sol_cap_lamports);
  }

  const tokenDelta = walletTokenDelta(wallet, sim.preTokenBalances, sim.postTokenBalances);
  const tokenOut: TokenOut[] = [];
  for (const [mint, delta] of tokenDelta) if (delta < 0n) tokenOut.push({ mint, amount: -delta });
  return {
    kind: 'simulated',
    effects: {
      token_out: tokenOut,
      lamports_out: lamportsDelta < 0n ? -lamportsDelta : 0n,
      fee_payer: decoded.feePayer,
    },
    tokenDelta,
    lamportsDelta,
    unitsConsumed: sim.unitsConsumed,
  };
}

/**
 * A failed simulation's `err` (the RPC's JSON, as `SimulationResult.error` keeps it) by its variant
 * from Solana's fixed list, never the text the RPC sent.
 */
function simulationErrorName(error: string): string {
  let err: unknown;
  try {
    err = JSON.parse(error);
  } catch {
    err = error;
  }
  return transactionErrorName(err);
}

/** Per mint, the post less the pre balances of the token accounts the wallet owns. */
function walletTokenDelta(
  wallet: Address,
  pre: readonly SimulatedTokenBalance[],
  post: readonly SimulatedTokenBalance[],
): Map<Address, bigint> {
  const delta = new Map<Address, bigint>();
  for (const row of pre) {
    if (row.owner === wallet) delta.set(row.mint, (delta.get(row.mint) ?? 0n) - row.amount);
  }
  for (const row of post) {
    if (row.owner === wallet) delta.set(row.mint, (delta.get(row.mint) ?? 0n) + row.amount);
  }
  return delta;
}

/**
 * Why a token account the wallet owns before or after changed hands or authorities, or null. One
 * the wallet owned before must still exist, still be the wallet's, and keep its delegate (with no
 * larger delegated amount) and its close authority; one it comes to own must have no delegate and
 * no close authority.
 */
function authorityChange(
  wallet: Address,
  addresses: readonly Address[],
  before: ReadonlyMap<Address, AccountOwnerInfo | null>,
  after: readonly (AccountOwnerInfo | null)[],
): string | null {
  for (const [i, address] of addresses.entries()) {
    const was = before.get(address)?.token;
    const now = after[i]?.token;
    const owned = was?.owner === wallet;
    if (owned && was !== undefined) {
      if (now === undefined) return `the wallet's token account ${address} is closed`;
      if (now.owner !== wallet) {
        return `the wallet's token account ${address} passes to ${now.owner}`;
      }
      const what = authorityMoved(was, now);
      if (what) return `the wallet's token account ${address} ${what}`;
    } else if (now?.owner === wallet) {
      if (now.delegate !== null) {
        return `the wallet's token account ${address} comes with the delegate ${now.delegate}`;
      }
      if (now.closeAuthority !== null) {
        return `the wallet's token account ${address} comes with the close authority ${now.closeAuthority}`;
      }
    }
  }
  return null;
}

function authorityMoved(was: TokenAccountState, now: TokenAccountState): string | null {
  if (now.delegate !== was.delegate) return `gets the delegate ${now.delegate ?? 'none'}`;
  if (now.delegate !== null && now.delegatedAmount > was.delegatedAmount) {
    return `lets its delegate ${now.delegate} move more`;
  }
  if (now.closeAuthority !== was.closeAuthority) {
    return `gets the close authority ${now.closeAuthority ?? 'none'}`;
  }
  return null;
}
