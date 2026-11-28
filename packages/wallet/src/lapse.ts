import type { LapseReader } from '@agentpay/solana/gate';
import type { SpendWindow, SponsoredLapsing } from './window.ts';

/**
 * What a sponsored Solana transaction counted is freed once it provably never landed, proven
 * against finality.
 *
 * Every Make.fun rail the house pays for, every x402 payment and every relayed send is sponsored:
 * another key pays the fee, so the transaction id is that key's signature, which this wallet never
 * sees, and the self-paid release (`window.lapsed` and a signature-status read) cannot look it up.
 * Instead each Solana spend is counted with its `lapse` (chain, signer, recent blockhash, the
 * finalized slot read before it was signed and `signedHeight`, the block height at `processed` read
 * before it was signed), and the sweep here frees one only when all hold, from an RPC the wallet's
 * owner chose:
 *
 * 0. the FINALIZED block height is greater than `signedHeight + 150`: the transaction's blockhash
 *    was produced at or before `signedHeight`, so no block it could land in is still to come.
 *    Before that nothing else about the spend is read: a fresh blockhash is unknown to the
 *    finalized bank (`isBlockhashValid` answers false) and a just-landed transaction is not in the
 *    finalized history, so both would say "never landed" of a spend that may have landed. A
 *    height lower than one a release read before frees nothing. A spend recorded without
 *    `signedHeight` (an older record) is never offered: it counts its 24 h;
 * 1. its blockhash is no longer valid at `finalized` (the decoder refuses durable nonces, so
 *    nothing else keeps it alive); then
 * 2. the signer's complete finalized history from the signing slot on holds no transaction whose
 *    message bytes hash to the spend's id (`sol_<sha256>`), whoever signed it first.
 *
 * A failed read, a timeout, a history cut short or a candidate that could not be fetched frees
 * nothing: counted is the safe side. A message found marks the spend landed, so it is never swept
 * again. The sweep runs only where a spend would otherwise be over a cap, and in `status`: at most
 * {@link SWEEP_LIMIT} spends a call, oldest first, under one {@link SWEEP_DEADLINE_MS} deadline
 * (Make.fun's provider kills a signer at 10 s); one that does not finish in time frees nothing.
 * Self-paid spends keep their signature-status path: one `selfPaid` marked is never offered here.
 */

/** The prefix of a Solana transaction's id in the spend window: `sol_<message sha256>`. */
export const SOLANA_SPEND_PREFIX = 'sol_';

/** Spends one sweep looks at, at most. */
export const SWEEP_LIMIT = 5;

/** One sweep's deadline, every read included. */
export const SWEEP_DEADLINE_MS = 3_000;

/**
 * The most blocks a blockhash stays valid for after its own (Agave's `MAX_PROCESSING_AGE`): a
 * blockhash the chain still takes at block height `h` lapses at or before `h + 150`.
 */
export const BLOCKHASH_VALID_BLOCKS = 150n;

/** A Solana transaction's id in the spend window. */
export function solanaSpendId(messageSha256: string): string {
  return `${SOLANA_SPEND_PREFIX}${messageSha256}`;
}

/** What the sweep does with the spend window. */
export type LapseLedger = Pick<
  SpendWindow,
  'sponsoredLapsing' | 'landed' | 'release' | 'finalizedHeightSeen'
>;

/** What one sweep runs over. */
export interface LapseSweep {
  /** The one spend window; its caps do not matter here. */
  window: LapseLedger;
  /**
   * The lapse reads on a chain (CAIP-2), over an RPC the wallet's owner chose: never one only the
   * caller named, since what it answers frees budget. It may throw: nothing is freed on that chain.
   */
  reader: (chain: string) => LapseReader;
}

export interface SweepOptions {
  /** Spends looked at, at most; default {@link SWEEP_LIMIT}. */
  limit?: number;
  /** The whole sweep's deadline; default {@link SWEEP_DEADLINE_MS}. */
  deadlineMs?: number;
}

/** What one sweep did. */
export interface SweepResult {
  /** Spends it freed: their blockhash lapsed and they never landed. */
  freed: string[];
  /** Spends it found on chain, now marked landed. */
  landed: string[];
  /** True when it did not finish within its deadline (and so changed nothing). */
  timedOut: boolean;
}

/** The verdict on one spend; `kept` when anything about it could not be proved. */
type Verdict = 'freed' | 'landed' | 'kept';

/**
 * One sweep of the sponsored spends `window.sponsoredLapsing` offers. Never throws, and changes
 * the window only when every read it made answered within the deadline.
 */
export async function sweepLapsed(
  sweep: LapseSweep,
  options: SweepOptions = {},
): Promise<SweepResult> {
  const none: SweepResult = { freed: [], landed: [], timedOut: false };
  let offered: SponsoredLapsing[];
  try {
    offered = sweep.window.sponsoredLapsing(options.limit ?? SWEEP_LIMIT);
  } catch {
    return none;
  }
  if (offered.length === 0) return none;

  const deadlineMs = options.deadlineMs ?? SWEEP_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), deadlineMs);
  });
  const judging = judge(sweep, offered);
  // A read still running past the deadline settles unseen.
  judging.catch(() => {});
  let verdicts: Judged | 'late';
  try {
    verdicts = await Promise.race([judging, late]);
  } catch {
    return none;
  } finally {
    clearTimeout(timer);
  }
  if (verdicts === 'late') return { ...none, timedOut: true };
  const judged = verdicts;

  const result: SweepResult = { freed: [], landed: [], timedOut: false };
  // A chain whose finalized height is below one read before frees nothing.
  const trusted = new Map<string, boolean>();
  const trust = (chain: string): boolean => {
    let ok = trusted.get(chain);
    if (ok === undefined) {
      const height = judged.heights.get(chain);
      try {
        ok = height !== undefined && sweep.window.finalizedHeightSeen(chain, height);
      } catch {
        ok = false;
      }
      trusted.set(chain, ok);
    }
    return ok;
  };
  // Every height read is recorded, freeing or not, so a lower one read later is known for one.
  for (const chain of judged.heights.keys()) trust(chain);
  for (const [paymentId, { verdict, chain }] of judged.verdicts) {
    try {
      if (verdict === 'landed' && sweep.window.landed(paymentId)) result.landed.push(paymentId);
      if (verdict === 'freed' && trust(chain)) {
        sweep.window.release(paymentId);
        result.freed.push(paymentId);
      }
    } catch {
      // A ledger that cannot be written keeps the spend counted.
    }
  }
  return result;
}

/** Each offered spend's verdict and chain, and the finalized height read on each chain. */
interface Judged {
  verdicts: Map<string, { verdict: Verdict; chain: string }>;
  heights: Map<string, bigint>;
}

/**
 * Each offered spend's verdict. The finalized block height is read first, once a chain: a spend
 * whose `signedHeight + 150` it has not passed is kept with nothing more read. Then the blockhashes
 * of the rest, then one history per chain and signer from the earliest lapsed spend's slot, so
 * every history read follows the reads it answers for.
 */
async function judge(sweep: LapseSweep, offered: readonly SponsoredLapsing[]): Promise<Judged> {
  const verdicts = new Map<string, { verdict: Verdict; chain: string }>(
    offered.map((spend) => [spend.paymentId, { verdict: 'kept', chain: spend.chain }]),
  );
  const heights = new Map<string, bigint>();
  const readers = new Map<string, LapseReader | null>();
  const readerOf = (chain: string): LapseReader | null => {
    if (!readers.has(chain)) {
      let reader: LapseReader | null;
      try {
        reader = sweep.reader(chain);
      } catch {
        reader = null;
      }
      readers.set(chain, reader);
    }
    return readers.get(chain) ?? null;
  };

  for (const chain of new Set(offered.map((spend) => spend.chain))) {
    const reader = readerOf(chain);
    if (reader === null) continue;
    try {
      heights.set(chain, await reader.blockHeight('finalized'));
    } catch {
      // A height that could not be read: nothing on this chain is looked at.
    }
  }
  const past = offered.filter((spend) => {
    const height = heights.get(spend.chain);
    return height !== undefined && height > spend.signedHeight + BLOCKHASH_VALID_BLOCKS;
  });

  const lapsed = (
    await Promise.all(
      past.map(async (spend) => {
        const reader = readerOf(spend.chain);
        if (reader === null) return null;
        try {
          return (await reader.blockhashValidAtFinalized(spend.blockhash)) ? null : spend;
        } catch {
          return null;
        }
      }),
    )
  ).filter((spend): spend is SponsoredLapsing => spend !== null);

  const groups = new Map<string, SponsoredLapsing[]>();
  for (const spend of lapsed) {
    const key = JSON.stringify([spend.chain, spend.signer]);
    groups.set(key, [...(groups.get(key) ?? []), spend]);
  }
  await Promise.all(
    [...groups.values()].map(async (spends) => {
      const [first] = spends;
      const reader = first === undefined ? null : readerOf(first.chain);
      if (first === undefined || reader === null) return;
      // The earliest slot of the group (slots are bigints, which `Math.min` does not take).
      let from = first.slot;
      for (const spend of spends) if (spend.slot < from) from = spend.slot;
      let found: Set<string>;
      try {
        const history = await reader.history(first.signer, from);
        if (!history.complete) return;
        found = new Set(history.transactions.map((tx) => solanaSpendId(tx.messageSha256)));
      } catch {
        return;
      }
      for (const spend of spends) {
        verdicts.set(spend.paymentId, {
          verdict: found.has(spend.paymentId) ? 'landed' : 'freed',
          chain: spend.chain,
        });
      }
    }),
  );
  return { verdicts, heights };
}
