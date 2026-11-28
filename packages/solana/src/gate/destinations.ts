import type { Address } from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import type { AtaCreateIdempotentView } from '../decode/types.ts';
import { isBuiltinProgram } from '../rails/schema.ts';
import { associatedTokenAccount, type GateFailure, hold, railsOn } from './rules.ts';
import type { ChainReader, GatePolicy, PinnedRails, QuoteContext, TokenOut } from './types.ts';

/**
 * Where a payment's legs go. Each leg's destination must be the token account of a
 * pinned owner: a house account of the rails given, a payout wallet, a `send_to` entry, an x402
 * quote's `payTo` or a split's, the `pay_to` of the x402 origin pin the rail is, a relay's
 * `fee_to`, or an account a program of the rails given owns. The gate gives only the rail's own
 * rails file (none on an x402, relay or send rail): a rails file speaks for its own transactions,
 * never for another rail's, and lists no builtin program (`BUILTIN_PROGRAM_IDS`), so
 * "owned by a pinned program" never means "owned by the System program". The associated token
 * accounts of the known owners are derived locally; only the other destinations are read through
 * `ChainReader.accountOwners` (the token account's owner, then, when that owner is no known one,
 * the owner's program). A reader's throw propagates.
 *
 * A leg to none of these is allowed only beside a pinned leg and only while the unlisted legs total
 * at most `unlisted_leg_bps` of all the legs; otherwise the payment is held (exit 5
 * `destination_needs_owner`). A `send` intent's recipient is not pinned by the intent alone: it
 * must be a `send_to` entry or a payout wallet.
 */

/** Why a destination counts as pinned. */
export type PinnedBy = 'house' | 'payout' | 'send_to' | 'quote' | 'x402_pin' | 'relay' | 'program';

/** One leg as the rule judged it. */
export interface JudgedLeg {
  to: Address;
  mint: Address;
  amount: bigint;
  /** The token owner of `to`, when it could be told. */
  owner: Address | null;
  /** What pinned it, or null for an unlisted leg. */
  pinnedBy: PinnedBy | null;
}

export interface DestinationVerdict {
  kind: 'destinations';
  legs: readonly JudgedLeg[];
  /** Base units of the unlisted legs. */
  unlisted: bigint;
}

export interface DestinationInput {
  /** The wallet's legs, each with its destination token account. */
  legs: readonly TokenOut[];
  /** The transaction's `CreateIdempotent`s: an account created here has the owner it names. */
  creates?: readonly AtaCreateIdempotentView[];
  /** CAIP-2. */
  chain: string;
  rails: readonly PinnedRails[];
  policy: GatePolicy;
  quote?: QuoteContext;
  reader: ChainReader;
  /** The rail, for the held intent. */
  rail: string;
}

const BPS = 10_000n;

export async function judgeDestinations(
  input: DestinationInput,
): Promise<DestinationVerdict | GateFailure> {
  const { policy, quote, reader } = input;
  const rails = railsOn(input.chain, input.rails);
  const known = knownOwners(rails, policy, quote, input);
  // A builtin program is no pin even in a file that predates the schema's refusal of one.
  const programs = new Set<string>(
    rails.flatMap((r) =>
      Object.values(r.payload.programs)
        .map((p) => p.id)
        .filter((id) => !isBuiltinProgram(id)),
    ),
  );

  const legs: JudgedLeg[] = [];
  for (const leg of input.legs) {
    if (leg.to === undefined) {
      throw new TypeError('a leg judged for its destination names its token account');
    }
    legs.push({ to: leg.to, mint: leg.mint, amount: leg.amount, owner: null, pinnedBy: null });
  }

  // 1. The associated token accounts of the known owners, derived locally.
  for (const leg of legs) {
    for (const [owner, by] of known) {
      if ((await associatedTokenAccount(owner, leg.mint)) === leg.to) {
        leg.owner = owner;
        leg.pinnedBy = by;
        break;
      }
    }
  }

  // 2. The owner a CreateIdempotent of this transaction names (the ATA program derives it). The
  // creates are indexed once by account and mint, the first of each kept, so the legs and the
  // creates a peer wrote cost one lookup a leg rather than a scan of every create.
  const creates = createsByAccount(input.creates ?? []);
  for (const leg of legs) {
    if (leg.pinnedBy !== null) continue;
    const create = creates.get(createKey(leg.to, leg.mint));
    if (create && (await associatedTokenAccount(create.owner, create.mint)) === leg.to) {
      leg.owner = create.owner;
    }
  }

  // 3. The rest are read: the token account's owner.
  const unreadLegs = legs.filter((l) => l.pinnedBy === null && l.owner === null);
  const unread = [...new Set(unreadLegs.map((l) => l.to))];
  if (unread.length > 0) {
    const infos = await reader.accountOwners(unread);
    for (const leg of legs) {
      if (leg.pinnedBy !== null || leg.owner !== null) continue;
      const info = infos.get(leg.to);
      if (info?.programOwner === TOKEN_PROGRAM_ADDRESS && info.token?.mint === leg.mint) {
        leg.owner = info.token.owner;
      }
    }
  }
  for (const leg of legs) {
    if (leg.pinnedBy !== null || leg.owner === null) continue;
    const by = known.get(leg.owner);
    if (by !== undefined) leg.pinnedBy = by;
  }

  // 4. An owner no pin names may be an account a pinned program owns (an escrow PDA).
  const ownedLegs = legs.filter((l) => l.pinnedBy === null && l.owner !== null);
  const owners = [...new Set(ownedLegs.map((l) => l.owner as Address))];
  if (owners.length > 0 && programs.size > 0) {
    const infos = await reader.accountOwners(owners);
    for (const leg of legs) {
      if (leg.pinnedBy !== null || leg.owner === null) continue;
      const info = infos.get(leg.owner);
      if (info && programs.has(info.programOwner)) leg.pinnedBy = 'program';
    }
  }

  const total = legs.reduce((sum, l) => sum + l.amount, 0n);
  const unlistedLegs = legs.filter((l) => l.pinnedBy === null);
  const unlisted = unlistedLegs.reduce((sum, l) => sum + l.amount, 0n);
  const verdict: DestinationVerdict = { kind: 'destinations', legs, unlisted };
  const [first] = [...unlistedLegs].sort((a, b) => (a.amount < b.amount ? 1 : -1));
  if (first === undefined) return verdict;

  const besidePinned = unlistedLegs.length < legs.length;
  const withinShare = unlisted * BPS <= BigInt(policy.unlisted_leg_bps) * total;
  if (besidePinned && withinShare) return verdict;
  const why = besidePinned
    ? `${unlisted} of the payment's ${total} base units go to token accounts no pin names, above unlisted_leg_bps ${policy.unlisted_leg_bps}`
    : `every leg goes to a token account no pin names (${first.to})`;
  return hold(
    'destination_needs_owner',
    `${why}: held for the wallet's owner, who can list its owner in send_to or payout_wallets, or approve it in a terminal`,
    {
      rail: input.rail,
      counterparty: first.owner ?? first.to,
      mint: first.mint,
      ceiling: unlisted,
    },
  );
}

/** The key a create is indexed by: the account it creates and its mint. */
function createKey(ata: Address, mint: Address): string {
  return `${ata}:${mint}`;
}

/** The creates by account and mint, the first of each in instruction order. */
function createsByAccount(
  creates: readonly AtaCreateIdempotentView[],
): Map<string, AtaCreateIdempotentView> {
  const index = new Map<string, AtaCreateIdempotentView>();
  for (const create of creates) {
    const key = createKey(create.ata, create.mint);
    if (!index.has(key)) index.set(key, create);
  }
  return index;
}

/** Every owner a pin names, with what pins it; the first reason given wins. */
function knownOwners(
  rails: readonly PinnedRails[],
  policy: GatePolicy,
  quote: QuoteContext | undefined,
  on: Pick<DestinationInput, 'chain' | 'rail'>,
): Map<Address, PinnedBy> {
  const known = new Map<Address, PinnedBy>();
  const add = (owner: string, by: PinnedBy) => {
    if (!known.has(owner as Address)) known.set(owner as Address, by);
  };
  for (const r of rails) {
    for (const owner of Object.values(r.payload.accounts)) add(owner, 'house');
  }
  for (const owner of policy.payout_wallets) add(owner, 'payout');
  for (const owner of policy.send_to) add(owner, 'send_to');
  if (quote?.kind === 'x402') {
    add(quote.requirement.payTo, 'quote');
    for (const split of quote.requirement.extra.splits ?? []) add(split.payTo, 'quote');
  }
  // On an x402 origin the policy pins, that pin's payee.
  for (const pin of policy.x402.origins) {
    if (pin.origin === on.rail && pin.network === on.chain) add(pin.pay_to, 'x402_pin');
  }
  for (const relay of policy.relays) add(relay.fee_to, 'relay');
  return known;
}
