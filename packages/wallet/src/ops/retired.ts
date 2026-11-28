import { ownerAllowance } from '@agentpay/solana/allowance';
import { type FailureAnswer, failure, walletRetired } from '@agentpay/solana/contract';
import type {
  AtaCreateIdempotentView,
  DecodedTransaction,
  TokenTransferCheckedView,
} from '@agentpay/solana/decode';
import type { ChainReader, SimulationResult } from '@agentpay/solana/gate';
import { WalletError } from '../api.ts';
import type { VaultEnvelope } from '../envelope.ts';
import type { Successor, Vault } from '../vault.ts';

/**
 * What a retired wallet still does, and the words for it.
 *
 * A wallet rotated out (`wallet rotate`) signs two kinds of transaction: its transfer to its
 * successor (which only the rotation's sweep makes, through `signRetired`), and a transaction the
 * gate allows outright that passes the two checks below, run in `ops/sign-transaction.ts`. A claim
 * or a deposit coming back has no leg of its own (the program pays out by its own authority) and
 * signs, so it still collects what it is owed; a claim whose proceeds it forwards to its owner's
 * payout wallet signs too.
 *
 * - Leg by leg (`ownLegs`). A leg of its own is a top-level `TransferChecked` whose authority is
 *   this wallet, or a `Transfer` or `TransferChecked` of either Token program that a program makes
 *   inside its call with this wallet as authority, as the simulation's inner instructions tell
 *   (`innerLegTransfers`). Each must go to its successor (`successorsOf`) or to a destination its
 *   owner listed in the policy file (`payout_wallets`, `send_to`), whatever else the transaction
 *   brings in: one that brings 25 USDC in and sends the same 25 on to anyone else by such a leg,
 *   itself or through a program's call (a deposit, a market buy), is refused. So it takes no
 *   deduction from what it claims either (a claim that pays the house back for SOL it fronted): it
 *   claims with SOL of its own.
 * - By the net alone (`outBeyondLegs`). Anything else that moves tokens out of it is no leg of its
 *   own, wherever it is made: a transfer by a delegate it approved earlier, a Token-2022
 *   `TransferCheckedWithFee`, a `Burn`, a transfer whose authority is a multisig. For those the one
 *   check is the net: per mint, the loss of the token accounts whose owner is this wallet, as the
 *   gate simulated them, against what its own legs send of that mint; a larger loss is refused.
 *   What the same transaction pays it masks such a transfer: a delegate's 25 USDC out beside 25 USDC
 *   or more coming in nets no loss and signs. A transaction the gate reads without a simulation (a
 *   token payment, the wallet's own lookup tables) has no inner legs, and its loss is its top-level
 *   legs themselves.
 *
 * With lookup tables, the legs are read over the transaction as the gate resolved it: by the
 * lookup-tables answer the gate's own read got, kept as its reader answered it, never by a second
 * read of the chain, which could answer otherwise and leave the top-level legs unread.
 *
 * It signs no text, pays nothing, sends nothing, and is never held for the owner. Each refusal is
 * exit 3 `wallet_retired`, whose words keep "retired", say that fact for whoever reads them, name no
 * command to run, and carry the address to name instead as `successor`: the wallet at the end of the
 * rotations (`inPlaceOf`), the recorded successor unless that was itself rotated out since.
 *
 * A wallet retired with no successor recorded (before rotation recorded one) signs nothing and is
 * exit 3 `no_wallet`.
 */

/** What was asked of a retired wallet that it does not do. */
export type RetiredAct =
  /** `sign-message`. */
  | { kind: 'text' }
  /** A transaction the gate allowed that moves a token out of the wallet by no leg of its own. */
  | { kind: 'tokens_out' }
  /**
   * A transaction holding a leg of its own to a destination neither its successor nor one its
   * owner listed: what it sends (`25 USDC`) and to whom (the token owner, or the token account
   * when its owner could not be told). `repays` when the transaction also sends the wallet SOL,
   * so the leg pays back, out of what it claims, SOL fronted to it.
   */
  | { kind: 'own_leg'; sends: string; to: string; repays: boolean }
  /** A transaction the gate held for the owner, under `rule`. */
  | { kind: 'held'; rule: string }
  | { kind: 'pay' }
  | { kind: 'send' };

/** True for a retired wallet whose successor is recorded: it still collects what it is owed. */
export function collects(vault: Pick<Vault, 'successorOf'>, wallet: VaultEnvelope): boolean {
  return wallet.retired !== undefined && vault.successorOf(wallet.name) !== undefined;
}

/**
 * The addresses a retired wallet's own legs may go to as its successor: the recorded successor and
 * the wallet in its place now, both (the same one unless the recorded one was itself rotated out
 * since). The wallet in its place is where `inPlaceOf` ends the walk from the recorded one: the
 * first wallet on it that is not retired, or one retired with no successor recorded (that one, which
 * signs nothing itself, is then the one its legs may go to and its refusals name), or one the vault
 * no longer holds. None when no successor is recorded.
 */
export function successorsOf(vault: Pick<Vault, 'successorOf'>, retired: VaultEnvelope): string[] {
  const rotation = rotationOf(vault, retired);
  if (rotation === undefined) return [];
  return [...new Set([rotation.first.address, rotation.live.address])];
}

/** The refusal for `act` asked of the retired wallet `retired`. */
export function retiredRefusal(
  vault: Pick<Vault, 'successorOf'>,
  retired: VaultEnvelope,
  act: RetiredAct,
): FailureAnswer {
  const rotation = rotationOf(vault, retired);
  if (rotation === undefined) {
    return failure(
      'no_wallet',
      `wallet ${retired.name} was retired at ${retired.retired} and names no successor: it signs ` +
        'nothing, and whoever names it names another wallet instead',
    );
  }
  const { first, live } = rotation;
  return walletRetired(
    `wallet ${retired.name} was retired at ${retired.retired} and ${refused(act)}: it was rotated ` +
      `out in favour of ${first.name} (${first.address})${since(rotation)}. It still signs its ` +
      `transfer to ${first.name}, and a transaction whose token transfers of its own, if any, go ` +
      `only to ${first.name} or to a destination its owner listed, such as a claim or a deposit ` +
      'coming back. To sign a text, pay or send, whoever names this wallet, by --wallet or by a ' +
      `key stored for it, names ${live.name} instead`,
    live.address,
  );
}

/** What a retired wallet's signed transaction did, for the note beside it. */
export interface RetiredSigning {
  /** What came in to the wallet's token accounts, one text a mint (`25 USDC`); empty for none. */
  cameIn: readonly string[];
  /** Each leg of its own: what it sent and to whom, as `legTo` words it. */
  legs: readonly { sends: string; to: string }[];
  /** Whether USDC stays in it for the sweep: its USDC balance grew. */
  stays: boolean;
}

/** The legs of its own a retired wallet's signed note names one by one; past them, a count. */
export const RETIRED_LEGS_NAMED = 5;

/**
 * The stderr note beside a retired wallet's signed transaction (the strict line is unchanged):
 * why it signed; when USDC stays in it, that it waits there for the sweep to its successor, and the
 * command that sweeps it; what came in; and where each leg of its own went, the first
 * {@link RETIRED_LEGS_NAMED} by name and the rest as a count. The sweep comes before the lists,
 * whose length the transaction sets: whatever cuts the note keeps its start.
 */
export function retiredSignedNote(
  vault: Pick<Vault, 'successorOf'>,
  retired: VaultEnvelope,
  signing: RetiredSigning,
): string {
  const rotation = rotationOf(vault, retired);
  const first = rotation?.first;
  const why =
    signing.legs.length === 0
      ? 'it holds no token transfer of its own and loses no token, net'
      : 'every token transfer of its own in it goes to its successor or to a destination its ' +
        'owner listed, and it loses no more of a mint, net, than those transfers send';
  const waits =
    first === undefined || !signing.stays
      ? ''
      : `; the USDC it collects waits in it until the sweep moves it to its successor ` +
        `${first.name} (${first.address}): agentpay wallet rotate --wallet ${retired.name} --sweep`;
  const came =
    signing.cameIn.length === 0
      ? '; nothing came in to it'
      : `; ${signing.cameIn.join(' and ')} came in to it`;
  const named = signing.legs
    .slice(0, RETIRED_LEGS_NAMED)
    .map((leg) => `; it sent ${leg.sends} on to ${leg.to}`)
    .join('');
  const more = signing.legs.length - RETIRED_LEGS_NAMED;
  const rest =
    more > 0
      ? `; and ${more} more transfer${more === 1 ? '' : 's'} of its own, on the same terms`
      : '';
  return (
    `wallet ${retired.name} was retired at ${retired.retired}: it signed this transaction because ` +
    `${why}${waits}${came}${named}${rest}`
  );
}

/** The stderr note beside a retired wallet's `address` line (the strict line is unchanged). */
export function retiredAddressNote(
  vault: Pick<Vault, 'successorOf'>,
  retired: VaultEnvelope,
): string {
  const rotation = rotationOf(vault, retired);
  if (rotation === undefined) {
    return (
      `wallet ${retired.name} was retired at ${retired.retired} and names no successor: it ` +
      'answers its address and signs nothing'
    );
  }
  const { first } = rotation;
  return (
    `wallet ${retired.name} was retired at ${retired.retired}: it answers its address, and was ` +
    `rotated out in favour of ${first.name} (${first.address})${since(rotation)}; it signs only ` +
    `its transfer to ${first.name} and a transaction whose token transfers of its own, if any, go ` +
    `only to ${first.name} or to a destination its owner listed`
  );
}

function refused(act: RetiredAct): string {
  const legs =
    'signs no token transfer of its own but to its successor or a destination its owner listed';
  switch (act.kind) {
    case 'text':
      return 'signs no text';
    case 'tokens_out':
      return `${legs}, and this one moves a token out of it`;
    case 'own_leg':
      return act.repays
        ? `${legs}, and this one sends ${act.sends} to ${act.to} out of what it claims, paying ` +
            'back SOL fronted to it: it takes no such deduction, and claims with SOL of its own'
        : `${legs}, and this one sends ${act.sends} to ${act.to}`;
    case 'held':
      return `is never held for the owner, and this transaction was (${act.rule})`;
    case 'pay':
      return 'pays nothing';
    case 'send':
      return 'sends nothing';
  }
}

// ---------------------------------------------------------------------------------------------
// Its own legs

/** Why a leg of a retired wallet's own may go where it goes, or null when it may not. */
export type LegAllowedBy = 'successor' | 'payout' | 'send_to';

/** A token transfer a retired wallet authorises, before its destination's owner is told. */
export interface LegTransfer {
  mint: string;
  amount: bigint;
  /** The token account it leaves. */
  source: string;
  /** The destination token account. */
  destination: string;
}

/** One token transfer a retired wallet authorises, with where it goes. */
export interface OwnLeg {
  mint: string;
  amount: bigint;
  /** The token account it leaves. */
  source: string;
  /** The destination token account. */
  to: string;
  /** The destination's token owner, when it could be told. */
  owner: string | null;
  allowedBy: LegAllowedBy | null;
}

/** What a retired wallet's own legs are judged against. */
export interface OwnLegsInput {
  /** The transaction, its lookups resolved. */
  decoded: DecodedTransaction;
  wallet: string;
  /**
   * The token transfers programs made out of the wallet's authority inside their calls
   * (`innerLegTransfers`), judged as its top-level ones are; none when the gate did not simulate.
   */
  inner?: readonly LegTransfer[];
  /** `successorsOf` the retired wallet. */
  successors: readonly string[];
  /** The owner's policy file's `payout_wallets` and `send_to`. */
  payoutWallets: readonly string[];
  sendTo: readonly string[];
  /** For a destination whose owner neither a derivation nor a create in the bytes tells. */
  reader: Pick<ChainReader, 'accountOwners'>;
}

/**
 * Every `TransferChecked` the wallet authorises at the top level, then every transfer in `inner`,
 * with its destination's owner: the associated token account of a successor or of an owner-listed
 * address (derived locally), else the owner a `CreateIdempotent` of the same transaction names for
 * it, else the token account's owner as the chain reads it. A leg is allowed by the first of
 * successor, payout wallet, `send_to` its owner is; any other owner, or one that could not be told,
 * allows it by nothing.
 */
export async function ownLegs(input: OwnLegsInput): Promise<OwnLeg[]> {
  const { decoded, wallet } = input;
  const transfers: LegTransfer[] = [
    ...decoded.instructions
      .filter(
        (ix): ix is TokenTransferCheckedView =>
          ix.kind === 'token-transfer-checked' && ix.authority === wallet,
      )
      .map((ix) => ({
        mint: ix.mint,
        amount: ix.amount,
        source: ix.source,
        destination: ix.destination,
      })),
    ...(input.inner ?? []),
  ];
  if (transfers.length === 0) return [];
  const known = new Map<string, LegAllowedBy>();
  for (const a of input.successors) if (!known.has(a)) known.set(a, 'successor');
  for (const a of input.payoutWallets) if (!known.has(a)) known.set(a, 'payout');
  for (const a of input.sendTo) if (!known.has(a)) known.set(a, 'send_to');

  // The transaction's creates, indexed once by account and mint, each key's creates in instruction
  // order: a leg looks up its own rather than scanning every instruction a peer wrote.
  const creates = new Map<string, AtaCreateIdempotentView[]>();
  for (const ix of decoded.instructions) {
    if (ix.kind !== 'ata-create-idempotent') continue;
    const key = `${ix.ata}:${ix.mint}`;
    const same = creates.get(key);
    if (same === undefined) creates.set(key, [ix]);
    else same.push(ix);
  }

  const legs: OwnLeg[] = [];
  for (const ix of transfers) {
    let owner: string | null = null;
    for (const candidate of known.keys()) {
      if ((await associatedAccount(candidate, ix.mint)) === ix.destination) {
        owner = candidate;
        break;
      }
    }
    if (owner === null) {
      for (const create of creates.get(`${ix.destination}:${ix.mint}`) ?? []) {
        if ((await associatedAccount(create.owner, create.mint)) === ix.destination) {
          owner = create.owner;
          break;
        }
      }
    }
    legs.push({
      mint: ix.mint,
      amount: ix.amount,
      source: ix.source,
      to: ix.destination,
      owner,
      allowedBy: null,
    });
  }
  type ChainAddress = Parameters<ChainReader['balance']>[0];
  const unread = [
    ...new Set(legs.filter((l) => l.owner === null).map((l) => l.to as ChainAddress)),
  ];
  if (unread.length > 0) {
    const infos = await input.reader.accountOwners(unread);
    for (const leg of legs) {
      if (leg.owner !== null) continue;
      const token = infos.get(leg.to as ChainAddress)?.token;
      if (token !== undefined && token.mint === leg.mint) leg.owner = token.owner;
    }
  }
  for (const leg of legs)
    leg.allowedBy = leg.owner === null ? null : (known.get(leg.owner) ?? null);
  return legs;
}

/** What the simulation's inner instructions say a retired wallet authorised, or why they cannot. */
export type InnerLegTransfers = { ok: true; transfers: LegTransfer[] } | { ok: false; why: string };

/**
 * The token transfers programs made inside their calls with `wallet` as authority (each Token
 * `Transfer` or `TransferChecked` among the simulation's `innerTransfers`): legs of its own, as a
 * top-level one is. A plain `Transfer` names no mint: it is the source's, else the destination's,
 * as the simulation's token rows tell. A program's own transfers (authority a program address or
 * another account) are not the wallet's. Not `ok` when the answer carries no inner instructions
 * (they were asked for: the node did not answer them, or not in a form that reads), or a mint
 * cannot be told: then the wallet's own legs cannot be judged.
 */
export function innerLegTransfers(
  simulation: Extract<SimulationResult, { ok: true }>,
  decoded: DecodedTransaction,
  wallet: string,
): InnerLegTransfers {
  const inner = simulation.innerTransfers;
  if (inner === undefined) {
    return {
      ok: false,
      why:
        'the node did not answer the inner instructions the simulation asked for, so the token ' +
        'transfers a program would make out of this retired wallet inside its own call cannot be ' +
        'judged, and nothing was signed',
    };
  }
  const mints = new Map<string, string>();
  for (const row of [...simulation.preTokenBalances, ...simulation.postTokenBalances]) {
    const account = decoded.accounts[row.accountIndex]?.address;
    if (account !== undefined && !mints.has(account)) mints.set(account, row.mint);
  }
  const transfers: LegTransfer[] = [];
  for (const t of inner.filter((t) => t.authority === wallet)) {
    const mint = t.mint ?? mints.get(t.source) ?? mints.get(t.destination);
    if (mint === undefined) {
      return {
        ok: false,
        why:
          'the simulation does not say which mint a token transfer this retired wallet authorises ' +
          "inside a program's call moves, so where it goes cannot be judged, and nothing was signed",
      };
    }
    transfers.push({ mint, amount: t.amount, source: t.source, destination: t.destination });
  }
  return { ok: true, transfers };
}

/** True when the transaction sends the wallet lamports by a System transfer from another key. */
export function sendsWalletSol(decoded: DecodedTransaction, wallet: string): boolean {
  return decoded.instructions.some(
    (ix) => ix.kind === 'system-transfer' && ix.to === wallet && ix.from !== wallet,
  );
}

/** Per mint, the post less the pre balances of the token accounts `wallet` owns, as simulated. */
export function walletTokenChange(
  simulation: Extract<SimulationResult, { ok: true }>,
  wallet: string,
): Map<string, bigint> {
  const change = new Map<string, bigint>();
  for (const row of simulation.preTokenBalances) {
    if (row.owner === wallet) change.set(row.mint, (change.get(row.mint) ?? 0n) - row.amount);
  }
  for (const row of simulation.postTokenBalances) {
    if (row.owner === wallet) change.set(row.mint, (change.get(row.mint) ?? 0n) + row.amount);
  }
  return change;
}

/** The token accounts `wallet` owns before or after, as simulated, by address. */
export function walletTokenAccounts(
  simulation: Extract<SimulationResult, { ok: true }>,
  decoded: DecodedTransaction,
  wallet: string,
): Set<string> {
  const accounts = new Set<string>();
  for (const row of [...simulation.preTokenBalances, ...simulation.postTokenBalances]) {
    const address = decoded.accounts[row.accountIndex]?.address;
    if (row.owner === wallet && address !== undefined) accounts.add(address);
  }
  return accounts;
}

/** A leg's destination in a note's words. */
export function legTo(
  vault: Pick<Vault, 'successorOf'>,
  retired: VaultEnvelope,
  leg: OwnLeg,
): string {
  const owner = leg.owner ?? leg.to;
  switch (leg.allowedBy) {
    case 'successor': {
      const rotation = rotationOf(vault, retired);
      const named =
        rotation === undefined
          ? undefined
          : [rotation.first, rotation.live].find((s) => s.address === owner);
      return named === undefined
        ? `its successor ${owner}`
        : `its successor ${named.name} (${named.address})`;
    }
    case 'payout':
      return `${owner}, a payout wallet its owner listed`;
    case 'send_to':
      return `${owner}, an address its owner listed in send_to`;
    default:
      return owner;
  }
}

/** A token amount in words: the chain's USDC in USDC, any other mint in its base units. */
export function tokenText(mint: string, amount: bigint, usdcMint: string | null): string {
  if (mint !== usdcMint) return `${amount} base units of ${mint}`;
  const whole = amount / 1_000_000n;
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${fraction === '' ? whole : `${whole}.${fraction}`} USDC`;
}

/** `owner`'s associated token account of `mint` (Token program), as the gate derives it. */
async function associatedAccount(owner: string, mint: string): Promise<string> {
  type KitAddress = Parameters<typeof ownerAllowance>[0];
  return (await ownerAllowance(owner as KitAddress, mint as KitAddress)).token_account;
}

// ---------------------------------------------------------------------------------------------
// The rotations

interface Rotation {
  /** The successor recorded for the retired wallet. */
  first: Successor;
  /** The wallet in its place now: `first`, or where its own rotations led. */
  live: Successor;
}

function rotationOf(
  vault: Pick<Vault, 'successorOf'>,
  retired: VaultEnvelope,
): Rotation | undefined {
  const first = vault.successorOf(retired.name);
  if (first === undefined) return undefined;
  return { first, live: inPlaceOf(vault, retired.name, first) };
}

function since({ first, live }: Rotation): string {
  return live.name === first.name
    ? ''
    : `; ${first.name} was itself rotated out since, in favour of ${live.name} (${live.address})`;
}

/**
 * The wallet at the end of the rotations from `first`: each successor that was itself rotated out
 * is followed to its own. A successor the vault no longer holds ends the walk where it is.
 */
function inPlaceOf(vault: Pick<Vault, 'successorOf'>, start: string, first: Successor): Successor {
  const seen = new Set([start]);
  let at = first;
  while (!seen.has(at.name)) {
    seen.add(at.name);
    let next: Successor | undefined;
    try {
      next = vault.successorOf(at.name);
    } catch (error) {
      if (!(error instanceof WalletError) || error.code !== 'NO_WALLET') throw error;
      return at;
    }
    if (next === undefined) return at;
    at = next;
  }
  return at;
}
