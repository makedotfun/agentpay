import type { Address } from '@solana/kit';
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  AddressLookupTableInstruction,
} from '@solana-program/address-lookup-table';
import {
  identifySystemInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from '@solana-program/system';
import { findAssociatedTokenPda, getTokenSize, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { resolveChain } from '../contract.ts';
import type {
  DecodedTransaction,
  InstructionView,
  TokenTransferCheckedView,
} from '../decode/types.ts';
import { railsForOrigin, railsOriginOf } from '../rails/publishers.ts';
import type {
  AccountOwnerInfo,
  ChainReader,
  Effects,
  GateAllowance,
  GateDecision,
  GatePolicy,
  HeldIntent,
  HoldRule,
  PinnedRails,
  QuoteContext,
  RefuseRule,
  SolOut,
  TokenOut,
  X402OriginPin,
} from './types.ts';

/**
 * The gate's static rules: the ones that need no simulation. Functions only; the gate composes them
 * in its fixed order, and each answers `null` (or its verdict) when it passes and the `GateFailure`
 * that ends the judgement when it does not.
 *
 * Every function takes a transaction that is decoded, resolved and classified with the pinned
 * rails' programs (`classifyInstructions(decoded, pinnedProgramsOf(rails))`).
 */

/** A decision that ends the judgement: a refusal, a hold or an unexplained transaction. */
export type GateFailure = Extract<GateDecision, { kind: 'refuse' | 'hold' | 'unexplained' }>;

/** Lamports a transaction pays per signature. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;
/**
 * Rent-exempt minimum of one 165-byte token account, in lamports, as the chain reads it (never a
 * constant: mainnet 1 488 440 on 2026-11-24, a local validator 3.1.10 2 039 280). Ask it
 * only when a transaction funds an account, so a reader that never sees one is never asked.
 */
export function tokenAccountRent(reader: Pick<ChainReader, 'rentExemptLamports'>): Promise<bigint> {
  return reader.rentExemptLamports(getTokenSize());
}
/** The runtime's compute unit budget per instruction when no `SetComputeUnitLimit` is given. */
const DEFAULT_UNITS_PER_INSTRUCTION = 200_000n;
const MAX_COMPUTE_UNITS = 1_400_000n;
const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;

export function refuse(rule: RefuseRule, why: string): GateFailure {
  return { kind: 'refuse', rule, why };
}

/**
 * What a transaction over a SOL cap is told: which settings, in which policy file, and that the
 * file is the wallet owner's to change, first; then the lamports it would pay beyond its network
 * fee and every SOL cap they are above, so the owner raises each in one go. `daily`: what is left
 * of `solana.sol_per_day_lamports` and that cap, when the transaction is over it too (the spend
 * window's, which only the wallet reads). `policyFile`: the file's path, or `the policy file` where
 * the gate does not know it. `rent`: what the lamports are when they are rent alone
 * (`rent_not_allowed`). No command, no JSON, no variable.
 */
export function solCapsWhy(
  over: SolOut & { daily?: { left: bigint; perDay: bigint } },
  policyFile: string,
): string {
  const { lamports, cap, daily, rent } = over;
  const step =
    daily === undefined
      ? `solana.sol_cap_lamports in ${policyFile} sets the SOL one transaction may pay beyond ` +
        'its network fee'
      : `solana.sol_cap_lamports and solana.sol_per_day_lamports in ${policyFile} set the SOL ` +
        'this wallet may pay beyond network fees, in one transaction and in a day';
  const above =
    daily === undefined
      ? ''
      : ` and above the ${daily.left} lamports left of sol_per_day_lamports ${daily.perDay}`;
  const what = rent === undefined ? '' : ` ${rent}`;
  return (
    `${step}, and the policy file is the wallet owner's to change: this wallet would pay ` +
    `${lamports} lamports${what} beyond its fee, above sol_cap_lamports ${cap}${above}`
  );
}

/** The gate's `sol_out` (exit 7), its numbers carried for the wallet's words. */
export function solOutRefusal(lamports: bigint, cap: bigint): GateFailure {
  return {
    kind: 'refuse',
    rule: 'sol_out',
    why: solCapsWhy({ lamports, cap }, 'the policy file'),
    solOut: { lamports, cap },
  };
}

/**
 * The gate's `rent_not_allowed` (exit 7): rent the wallet would fund above
 * `sol_cap_lamports`, in `sol_out`'s words and with its numbers, so the wallet names every SOL cap
 * the rent is over. `rent` says what it is for.
 */
export function rentOverCapRefusal(lamports: bigint, cap: bigint, rent: string): GateFailure {
  const solOut: SolOut = { lamports, cap, rent };
  return {
    kind: 'refuse',
    rule: 'rent_not_allowed',
    why: solCapsWhy(solOut, 'the policy file'),
    solOut,
  };
}

export function hold(rule: HoldRule, why: string, intent: HeldIntent): GateFailure {
  return { kind: 'hold', rule, why, intent };
}

/** True for any `GateFailure` (a rule's verdict is never one of these kinds). */
export function isFailure(value: { kind: string } | null): value is GateFailure {
  return (
    value !== null &&
    (value.kind === 'refuse' || value.kind === 'hold' || value.kind === 'unexplained')
  );
}

const ataCache = new Map<string, Promise<Address>>();

/** The associated token account of `owner` for `mint` (Token program), derived locally. */
export function associatedTokenAccount(owner: Address, mint: Address): Promise<Address> {
  const key = `${owner}:${mint}`;
  let found = ataCache.get(key);
  if (found === undefined) {
    found = findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS }).then(
      ([ata]) => ata,
    );
    ataCache.set(key, found);
  }
  return found;
}

/** The pinned rails files for `chain`: a rails file judges only transactions on its cluster. */
export function railsOn(chain: string, rails: readonly PinnedRails[]): PinnedRails[] {
  return rails.filter((r) => r.payload.cluster === chain);
}

/**
 * The rails that may judge a transaction: those pinned for `chain`, and with an
 * asserted `--origin` only those whose `origins` list it. Without one, every rails file of the
 * chain, matched by fee payer or program (the store lets no two pinned ids share either).
 */
export function railsJudging(
  chain: string,
  rails: readonly PinnedRails[],
  origin: string | undefined,
): PinnedRails[] {
  const on = railsOn(chain, rails);
  return origin === undefined ? on : railsForOrigin(origin, on);
}

/**
 * Whose step it is to pin a site's rails, and why: the owner's step first, the explanation after,
 * and no command. A publisher agentpay ships or the owner lists is pinned by itself on the first
 * signature that names `--origin`; any other site needs the wallet's owner to list it under
 * `rails.publishers` in the policy file. `also` names another policy field that would lift the
 * refusal, beside `rails.publishers`.
 */
export function pinRailsStep(also?: string): string {
  const or = also === undefined ? '' : ` (or ${also})`;
  return (
    `a site agentpay does not ship needs the wallet's owner to list it under rails.publishers${or} ` +
    "in the policy file, which is the wallet owner's to change; a publisher agentpay ships or the " +
    'owner lists is pinned by itself on the first signature that names --origin'
  );
}

/**
 * What a refusal that nothing pinned explains says: that nothing is pinned for the `--origin` given
 * (or that none was given, and that one is needed), then {@link pinRailsStep}. No command and no
 * JSON.
 */
export function pinRailsHint(origin: string | undefined, also?: string): string {
  const what =
    origin === undefined
      ? "no --origin names the site, so pass --origin <the site's origin>"
      : `nothing is pinned for ${railsOriginOf(origin) ?? origin} on this chain`;
  return `${what}: ${pinRailsStep(also)}`;
}

/**
 * Why an instruction of a program no pinned rails file lists is not explained. When rails ARE
 * pinned for the asserted `--origin`, nothing is missing a pin: those rails do not list the
 * program, and only a newer version of the publisher's own file can; the wallet fetches that
 * version from the site by itself, so the refusal names no step for the
 * owner. Otherwise it is {@link pinRailsHint}. No command and no JSON.
 */
export function unpinnedProgramHint(
  origin: string | undefined,
  pinned: readonly PinnedRails[],
): string {
  if (origin === undefined || pinned.length === 0) return pinRailsHint(origin);
  const site = railsOriginOf(origin) ?? origin;
  const ids = pinned.map((r) => r.payload.id).join(', ');
  return (
    `the rails pinned for ${site} (${ids}) do not explain this instruction, and only the ` +
    `publisher's rails file can: a newer version from ${site}, signed by its key, is fetched by ` +
    'itself when a signature names --origin, and none fetched lists this program'
  );
}

// ---------------------------------------------------------------------------------------------
// The wallet signs, the lifetime

/** The wallet must be a required signer (exit 4 `not_a_signer`). */
export function checkWalletSigns(decoded: DecodedTransaction, wallet: Address): GateFailure | null {
  if (decoded.signers.some((slot) => slot.address === wallet)) return null;
  return refuse('not_a_signer', `${wallet} is not a required signer of this transaction`);
}

/**
 * A durable nonce lifetime is refused (exit 4 `durable_nonce`): a nonce transaction never expires,
 * so a signature over it could be held and sent at any later time. Any `AdvanceNonceAccount`, first
 * or not, is refused the same way, and so is any System instruction whose data reads as one
 * whatever accounts it names, in any order and number (the runtime takes a nonce transaction by
 * its first instruction's data and first account, not by the three accounts the client lays out).
 */
export function checkLifetime(decoded: DecodedTransaction): GateFailure | null {
  if (decoded.lifetime.kind === 'nonce') {
    return refuse(
      'durable_nonce',
      `the transaction uses the durable nonce account ${decoded.lifetime.nonceAccount}, so it never expires`,
    );
  }
  for (const ix of decoded.instructions) {
    if (ix.kind === 'system-advance-nonce') {
      return refuse(
        'durable_nonce',
        `instruction ${ix.index} advances the nonce account ${ix.nonceAccount}`,
      );
    }
    if (ix.programAddress === SYSTEM_PROGRAM_ADDRESS && isAdvanceNonceData(ix.data)) {
      return refuse(
        'durable_nonce',
        `instruction ${ix.index} is a System AdvanceNonceAccount naming ${ix.accounts.length} account(s) (${ix.accounts.join(', ') || 'none'})`,
      );
    }
  }
  return null;
}

/** True when System instruction data reads as `AdvanceNonceAccount` (its u32 tag is 4). */
function isAdvanceNonceData(data: Uint8Array): boolean {
  try {
    return identifySystemInstruction(data) === SystemInstruction.AdvanceNonceAccount;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The network fee

export interface NetworkFee {
  /** 5 000 lamports for each required signature. */
  signatures: bigint;
  /** The priority fee: price times unit limit, rounded up (a v1 message states it in lamports). */
  priority: bigint;
  total: bigint;
}

/**
 * The fee the fee payer pays: 5 000 lamports a signature plus the priority fee. In a legacy or v0
 * message the priority fee is `SetComputeUnitPrice` (micro-lamports a unit) times the unit limit
 * (`SetComputeUnitLimit`, else 200 000 for each instruction that is not a compute budget one, at
 * most 1 400 000), rounded up; a v1 message carries it as `priorityFeeLamports`.
 */
export function networkFee(decoded: DecodedTransaction): NetworkFee {
  const signatures = LAMPORTS_PER_SIGNATURE * BigInt(decoded.signers.length);
  let priority = 0n;
  if (decoded.version === 1) {
    priority = decoded.v1Config?.priorityFeeLamports ?? 0n;
  } else {
    let price = 0n;
    let limit: bigint | null = null;
    let others = 0n;
    for (const ix of decoded.instructions) {
      if (ix.kind === 'compute-unit-price') price = ix.microLamports;
      else if (ix.kind === 'compute-unit-limit') limit = BigInt(ix.units);
      else if (ix.kind !== 'compute-budget-other') others += 1n;
    }
    const byCount = others * DEFAULT_UNITS_PER_INSTRUCTION;
    const units = limit ?? (byCount > MAX_COMPUTE_UNITS ? MAX_COMPUTE_UNITS : byCount);
    priority = (price * units + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;
  }
  return { signatures, priority, total: signatures + priority };
}

// ---------------------------------------------------------------------------------------------
// The fee payer and the rail

/**
 * What names the rail. `lookup-table` is the wallet's own address lookup tables
 * (`walletLookupTableOps`), on a transaction no `--origin` ties to a pinned rails file.
 */
export type RailKind = 'rails' | 'x402' | 'x402-unlisted' | 'relay' | 'send' | 'lookup-table';

/** The contract's `rail` of a `lookup-table` rail. */
export const LOOKUP_TABLE_RAIL = 'lookup-table';

/** The rail a transaction runs on: its fee payer names it (its content, when the wallet pays). */
export interface RailVerdict {
  kind: 'rail';
  /** The contract's `rail`: a rails id, an x402 origin, a relay origin, or `send`. */
  rail: string;
  railKind: RailKind;
  feePayer: Address;
  walletPaysFee: boolean;
  /** The rails file the rail is, when `railKind` is `rails`. */
  rails: PinnedRails | null;
  /** Keys that may sign beside the wallet and the fee payer: the rails file's `cosigners`. */
  cosigners: readonly Address[];
  /** Lamports the wallet pays as its own fee (0 when another key pays), for the self-fee window. */
  selfFeeLamports: bigint;
}

export interface RailInput {
  decoded: DecodedTransaction;
  wallet: Address;
  /** CAIP-2. */
  chain: string;
  rails: readonly PinnedRails[];
  policy: GatePolicy;
  quote?: QuoteContext;
  /** `--origin`, for the refusal that names `agentpay rails add <origin>`. */
  origin?: string;
}

/**
 * The fee payer names the rail.
 *
 * - This wallet: refused (`wallet_is_fee_payer`) when the owner set `self_fee_lamports_per_day` and
 *   it does not cover the fee (5 000 a signature plus the priority fee; the window counts the day's
 *   use); with none set, no allowance bounds it, since there is no default. The rail
 *   is the first pinned rails file the transaction matches by a house account (named in the
 *   message, or whose associated token account a leg pays), a program, or a memo prefix; else a
 *   `send` intent; else the wallet's own lookup tables (`walletLookupTableOps`), on the rails of
 *   `--origin` when one is given and pinned, else on the `lookup-table` rail; else
 *   `wallet_is_fee_payer`, since nothing pinned names the transaction.
 * - Another key: with an x402 quote, the pin of the quote's origin whose `fee_payer` it is (the
 *   quote binds it to that pin even where a rails file lists the same fee payer);
 *   then a pinned rails file's `fee_payers` (rail: its id); then, with no x402 quote, a pinned x402
 *   origin's `fee_payer`; then a pinned relay's (with a
 *   `send` intent naming a relay, only that relay); else, with an x402 quote from an origin the
 *   policy does not list, a hold (`x402_origin_unlisted`) unless `x402.unlisted_per_day_usdc`
 *   covers the quote and the fee payer is the quote's own `feePayer` (rail kind `x402-unlisted`,
 *   which the window counts against that allowance); else `fee_payer_not_pinned`.
 */
export async function judgeFeePayer(input: RailInput): Promise<RailVerdict | GateFailure> {
  const { decoded, wallet, chain, policy, quote } = input;
  const rails = railsOn(chain, input.rails);
  const feePayer = decoded.feePayer;

  if (feePayer === wallet) {
    const fee = networkFee(decoded);
    const allowance = policy.self_fee_lamports_per_day;
    if (allowance !== null && fee.total > allowance) {
      return refuse(
        'wallet_is_fee_payer',
        `this wallet would pay a ${fee.total}-lamport fee, above self_fee_lamports_per_day ${allowance}`,
      );
    }
    const paid = { feePayer, walletPaysFee: true, selfFeeLamports: fee.total } as const;
    for (const pinned of rails) {
      if (await matchesRails(decoded, pinned)) {
        return {
          kind: 'rail',
          rail: pinned.payload.id,
          railKind: 'rails',
          rails: pinned,
          cosigners: pinned.payload.cosigners,
          ...paid,
        };
      }
    }
    if (quote?.kind === 'send') {
      return { kind: 'rail', rail: 'send', railKind: 'send', rails: null, cosigners: [], ...paid };
    }
    if (walletLookupTableOps(decoded, wallet) !== null) {
      // The wallet's own lookup tables: for the site `--origin` names, when its rails are pinned.
      const named = input.origin === undefined ? undefined : rails[0];
      return named === undefined
        ? {
            kind: 'rail',
            rail: LOOKUP_TABLE_RAIL,
            railKind: 'lookup-table',
            rails: null,
            cosigners: [],
            ...paid,
          }
        : {
            kind: 'rail',
            rail: named.payload.id,
            railKind: 'rails',
            rails: named,
            cosigners: named.payload.cosigners,
            ...paid,
          };
    }
    return refuse(
      'wallet_is_fee_payer',
      `this wallet pays the fee of a transaction no pinned rails file and no send intent names: ${pinRailsHint(input.origin)}`,
    );
  }

  const sponsored = { feePayer, walletPaysFee: false, selfFeeLamports: 0n } as const;
  const origins = policy.x402.origins.filter((pin) => pin.network === chain);
  // One origin may hold a rails file and an x402 pin with the same fee payer (a
  // door beside a house-paid fee). A transaction bound to an x402 quote for a pinned origin is that
  // pin's payment; one with no such quote is the rails file's, whose fee payers name it first.
  const bound =
    quote?.kind === 'x402'
      ? origins.find((pin) => pin.origin === quote.origin && pin.fee_payer === feePayer)
      : undefined;
  if (bound) {
    return {
      kind: 'rail',
      rail: bound.origin,
      railKind: 'x402',
      rails: null,
      cosigners: [],
      ...sponsored,
    };
  }
  const byRails = rails.find((r) => (r.payload.fee_payers as readonly string[]).includes(feePayer));
  if (byRails) {
    return {
      kind: 'rail',
      rail: byRails.payload.id,
      railKind: 'rails',
      rails: byRails,
      cosigners: byRails.payload.cosigners,
      ...sponsored,
    };
  }

  // Unbound, a pin names the transaction by its fee payer only where no rails file does.
  const x402Pin =
    quote?.kind === 'x402' ? undefined : origins.find((pin) => pin.fee_payer === feePayer);
  if (x402Pin) {
    return {
      kind: 'rail',
      rail: x402Pin.origin,
      railKind: 'x402',
      rails: null,
      cosigners: [],
      ...sponsored,
    };
  }

  const relay =
    quote?.kind === 'send' && quote.relay !== undefined
      ? policy.relays.find((pin) => pin.origin === quote.relay && pin.fee_payer === feePayer)
      : policy.relays.find((pin) => pin.fee_payer === feePayer);
  if (relay) {
    return {
      kind: 'rail',
      rail: relay.origin,
      railKind: 'relay',
      rails: null,
      cosigners: [],
      ...sponsored,
    };
  }

  if (quote?.kind === 'x402' && !origins.some((pin) => pin.origin === quote.origin)) {
    const amount = decimalUnits(quote.requirement.amount);
    const room = policy.x402.unlisted_per_day_usdc;
    if (amount !== null && amount <= room && quote.requirement.extra.feePayer === feePayer) {
      return {
        kind: 'rail',
        rail: quote.origin,
        railKind: 'x402-unlisted',
        rails: null,
        cosigners: [],
        ...sponsored,
      };
    }
    return hold(
      'x402_origin_unlisted',
      `the x402 origin ${quote.origin} is held for the wallet's owner, whose step is to pin it ` +
        `under the policy's x402.origins, or raise x402.unlisted_per_day_usdc to cover ` +
        `${quote.requirement.amount} (the policy file is the wallet owner's to change): the ` +
        'policy lists no such origin, and what unlisted origins may take today does not cover it',
      {
        counterparty: quote.origin,
        mint: quote.requirement.asset,
        ...(amount === null ? {} : { ceiling: amount }),
      },
    );
  }

  return refuse('fee_payer_not_pinned', feePayerNotPinnedWhy(feePayer, rails, input.origin));
}

/**
 * Why `feePayer` names no rail. When rails ARE pinned for the asserted `--origin`, nothing is
 * missing a pin: those rails do not list this fee payer, and only the publisher's rails file can
 * (the owner's other step is an x402 or relay pin of it). Otherwise nothing is pinned for the
 * origin, and the refusal says how one is pinned. The fee payer's address is public; no command and
 * no JSON, the step first.
 */
function feePayerNotPinnedWhy(
  feePayer: string,
  pinned: readonly PinnedRails[],
  origin: string | undefined,
): string {
  if (origin === undefined || pinned.length === 0) {
    return `the fee payer ${feePayer} is no pinned rails file's, x402 origin's or relay's: ${pinRailsHint(origin, 'pin this fee payer under x402.origins or relays')}`;
  }
  const site = railsOriginOf(origin) ?? origin;
  const ids = pinned.map((r) => r.payload.id).join(', ');
  return (
    `the publisher's rails file for ${site} is what would have to list the fee payer ${feePayer}, ` +
    `in a version signed by its key, or the wallet's owner pins this fee payer under x402.origins ` +
    `or relays in the policy file, which is the wallet owner's to change: the rails pinned for ` +
    `${site} (${ids}) do not list it among their fee payers`
  );
}

export interface X402PinInput {
  verdict: RailVerdict;
  /** The wallet's legs in instruction order, each with its destination token account. */
  legs: readonly TokenOut[];
  /** CAIP-2. */
  chain: string;
  policy: GatePolicy;
  quote?: QuoteContext;
}

/** The policy's pin of an x402 rail: its origin on the chain, paid for by the rail's fee payer. */
function x402PinOf(input: X402PinInput): X402OriginPin | undefined {
  const { verdict, chain, policy } = input;
  return policy.x402.origins.find(
    (pin) =>
      pin.network === chain && pin.origin === verdict.rail && pin.fee_payer === verdict.feePayer,
  );
}

/**
 * A payment on an x402 origin the policy pins pays that pin's `pay_to` (exit 4
 * `assertion_mismatch` otherwise): a bound quote must name it as its `payTo` (and, when the quote
 * names a fee payer, the pin's `fee_payer`), and the primary leg (the first `TransferChecked` the
 * wallet authorises, as the x402 layout orders it) must go to `pay_to`'s associated token account
 * of its mint. The fee payer itself is the pin's already: that is how the rail was named. Any other
 * rail passes.
 */
export async function checkX402Pin(input: X402PinInput): Promise<GateFailure | null> {
  if (input.verdict.railKind !== 'x402') return null;
  const pin = x402PinOf(input);
  const origin = input.verdict.rail;
  if (pin === undefined) {
    return refuse('assertion_mismatch', `no x402 pin of ${origin} names the fee payer`);
  }
  const { quote } = input;
  if (quote?.kind === 'x402') {
    if (quote.requirement.payTo !== pin.pay_to) {
      return refuse(
        'assertion_mismatch',
        `the x402 quote pays ${quote.requirement.payTo}, not the pay_to ${pin.pay_to} the policy pins for ${origin}`,
      );
    }
    const feePayer = quote.requirement.extra.feePayer;
    if (feePayer !== undefined && feePayer !== pin.fee_payer) {
      return refuse(
        'assertion_mismatch',
        `the x402 quote's fee payer is ${feePayer}, not the fee_payer ${pin.fee_payer} the policy pins for ${origin}`,
      );
    }
  }
  const [primary] = input.legs;
  if (primary === undefined) {
    return refuse(
      'assertion_mismatch',
      `a payment on the pinned x402 origin ${origin} pays nothing to its pay_to ${pin.pay_to}`,
    );
  }
  const payee = await associatedTokenAccount(pin.pay_to as Address, primary.mint);
  if (primary.to !== payee) {
    return refuse(
      'assertion_mismatch',
      `the primary leg goes to ${primary.to}, not to the token account of the pay_to ${pin.pay_to} the policy pins for ${origin}`,
    );
  }
  return null;
}

/** A decimal string of base units, or null when it is not one. */
export function decimalUnits(text: string): bigint | null {
  return /^(0|[1-9]\d*)$/.test(text) ? BigInt(text) : null;
}

/** Whether a wallet-paid transaction names this rails file by a house account, program or memo. */
async function matchesRails(decoded: DecodedTransaction, pinned: PinnedRails): Promise<boolean> {
  const { payload } = pinned;
  const programs = new Set<string>(Object.values(payload.programs).map((p) => p.id));
  const houses = new Set<string>(Object.values(payload.accounts));
  for (const ix of decoded.instructions) {
    if (programs.has(ix.programAddress)) return true;
    if (ix.kind === 'memo' && payload.memo_prefixes.some((prefix) => ix.text.startsWith(prefix))) {
      return true;
    }
  }
  if (decoded.accounts.some((account) => houses.has(account.address))) return true;
  for (const ix of decoded.instructions) {
    if (ix.kind !== 'token-transfer-checked') continue;
    for (const house of houses) {
      if ((await associatedTokenAccount(house as Address, ix.mint)) === ix.destination) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// The signer set

/**
 * Every required signer other than the wallet must be the fee payer or one of the rail's
 * `cosigners` (exit 4 `unknown_signer`).
 */
export function checkSigners(
  decoded: DecodedTransaction,
  wallet: Address,
  verdict: RailVerdict,
): GateFailure | null {
  const allowed = new Set<string>([wallet, verdict.feePayer, ...verdict.cosigners]);
  const stranger = decoded.signers.find((slot) => !allowed.has(slot.address));
  if (!stranger) return null;
  return refuse(
    'unknown_signer',
    `${stranger.address} must sign too, and is neither the fee payer nor a cosigner of ${verdict.rail}`,
  );
}

// ---------------------------------------------------------------------------------------------
// The wallet's roles

export interface WalletRoleInput {
  decoded: DecodedTransaction;
  wallet: Address;
  policy: GatePolicy;
  verdict: RailVerdict;
  /** CAIP-2: the allowed mints whose associated token accounts are told as the wallet's. */
  chain: string;
  /**
   * Reads the owner of a transfer's source when it is no associated account of the wallet, and a
   * token account's rent when the wallet funds one.
   */
  reader: ChainReader;
  /**
   * The quote the transaction is bound to: only one bound to an x402 quote may draw on the policy's
   * `allowance` (`checkTransferSources`).
   */
  quote?: QuoteContext | undefined;
}

/**
 * Where the wallet may appear in an instruction's accounts, and nowhere else (exit 4
 * `wallet_role`):
 *
 * - the authority of a `TransferChecked` out of its own associated token account of that mint (the
 *   mint itself is `checkMints`'s);
 * - the owner in a `CreateIdempotent`; its funding payer only when the wallet pays its own fee
 *   (else `wallet_role`: no cap lets it fund rent on a transaction another key pays for) and
 *   `sol_cap_lamports` covers the rent of every account it funds, read from the chain (else exit 7
 *   `rent_not_allowed`, in `sol_out`'s words); that rent is in the allow's `lamports_out`, and the
 *   spend window counts it against `sol_per_day_lamports` (`solBeyondFees`);
 * - a memo signer;
 * - the destination of a System transfer;
 * - any account of a pinned program's instruction (whether that instruction is listed, and what it
 *   does to the wallet, is the simulated path's).
 *
 * And no `TransferChecked` may move tokens out of one of the wallet's token accounts under another
 * authority (a delegate's), since such a leg is no leg the wallet authorises and would leave
 * uncounted: the source is the wallet's when it is the wallet's associated token account of the
 * transfer's mint or of any mint allowed on the rail, else when the reader says the wallet owns it.
 *
 * The one widening: a `TransferChecked` this wallet authorises may come out of the policy's
 * `allowance` token account, as `checkTransferSources` reads it, instead of its own, in an x402
 * payment only.
 *
 * An `unknown` instruction is skipped here: the gate answers it exit 6 `unexplained_instruction`.
 */
export async function checkWalletRoles(input: WalletRoleInput): Promise<GateFailure | null> {
  const { decoded, wallet, policy, verdict } = input;
  const foreign = await foreignTransferOutOfWallet(input);
  if (foreign) return foreign;
  const sources = await checkTransferSources(input);
  if (sources) return sources;
  let rent = 0n;
  for (const ix of decoded.instructions) {
    if (ix.kind === 'unknown' || ix.kind === 'pinned') continue;
    if (!ix.accounts.includes(wallet)) continue;
    const failure = await walletRoleIn(ix, wallet);
    if (failure) return failure;
    if (ix.kind === 'ata-create-idempotent' && ix.payer === wallet) {
      if (!verdict.walletPaysFee) {
        return refuse(
          'wallet_role',
          `instruction ${ix.index} makes this wallet fund a token account's rent on a transaction ${verdict.feePayer} pays for`,
        );
      }
      rent += await tokenAccountRent(input.reader);
    }
  }
  if (rent > policy.sol_cap_lamports) {
    return rentOverCapRefusal(
      rent,
      policy.sol_cap_lamports,
      'of rent for the token accounts it funds',
    );
  }
  return null;
}

/**
 * The first `TransferChecked` out of a token account of the wallet under another authority, as a
 * `wallet_role` refusal, or null. Derived associated accounts first (the transfer's mint and every
 * mint allowed on the rail); the reader is asked only about the sources left.
 */
async function foreignTransferOutOfWallet(input: WalletRoleInput): Promise<GateFailure | null> {
  const { decoded, wallet, policy, verdict, chain, reader } = input;
  const transfers = decoded.instructions.filter(
    (ix): ix is TokenTransferCheckedView =>
      ix.kind === 'token-transfer-checked' && ix.authority !== wallet,
  );
  if (transfers.length === 0) return null;
  const mints = new Set<string>(allowedMints(chain, policy, verdict.rails));
  for (const ix of transfers) mints.add(ix.mint);
  const derived = new Set<string>();
  for (const mint of mints) derived.add(await associatedTokenAccount(wallet, mint as Address));
  const bad = (ix: TokenTransferCheckedView) =>
    refuse(
      'wallet_role',
      `instruction ${ix.index} (token-transfer-checked) moves tokens out of this wallet's token account ${ix.source} under the authority ${ix.authority}, not this wallet`,
    );
  const unread: TokenTransferCheckedView[] = [];
  for (const ix of transfers) {
    if (derived.has(ix.source)) return bad(ix);
    unread.push(ix);
  }
  const infos = await reader.accountOwners([...new Set(unread.map((ix) => ix.source))]);
  const owned = unread.find((ix) => infos.get(ix.source)?.token?.owner === wallet);
  return owned === undefined ? null : bad(owned);
}

async function walletRoleIn(ix: InstructionView, wallet: Address): Promise<GateFailure | null> {
  const bad = (role: string) =>
    refuse('wallet_role', `instruction ${ix.index} (${ix.kind}) names this wallet ${role}`);
  switch (ix.kind) {
    case 'token-transfer-checked': {
      if (ix.authority !== wallet) return bad('in a token transfer it does not authorise');
      if ([ix.source, ix.mint, ix.destination, ...ix.extraAccounts].includes(wallet)) {
        return bad('as a token account of a transfer');
      }
      // The source (its own token account, or the allowance's) is `checkTransferSources`'s.
      return null;
    }
    case 'ata-create-idempotent': {
      const others = ix.accounts.filter(
        (a, i) =>
          a === wallet && !((i === 0 && ix.payer === wallet) || (i === 2 && ix.owner === wallet)),
      );
      return others.length === 0 ? null : bad('other than as the owner or the payer');
    }
    case 'memo':
      return null;
    case 'system-transfer':
      return ix.from === wallet ? bad('as the source of a SOL transfer') : null;
    default:
      return bad('where it may not appear');
  }
}

// ---------------------------------------------------------------------------------------------
// The sources of the wallet's transfers, and the allowance

/** What an allowance's token account lets its delegate move, as the chain has it. */
export type AllowanceStanding =
  | {
      usable: true;
      /** Base units the delegate may still move (the account's `delegatedAmount`). */
      delegatedAmount: bigint;
      /** Base units the account holds. */
      balance: bigint;
      /** The smaller of the two: the most one payment from it can take. */
      spendable: bigint;
    }
  | {
      usable: false;
      /** About the token account, as "it …" (`it does not exist`). */
      why: string;
    };

/**
 * Whether `info`, the chain's read of `allowance.token_account`, is the allowance the policy names
 * with `delegate` its delegate: a Token program account of the allowance's mint, owned by the
 * allowance's owner, delegating to `delegate`. The amounts are the chain's.
 */
export function allowanceStanding(
  info: AccountOwnerInfo | null | undefined,
  allowance: GateAllowance,
  delegate: Address,
): AllowanceStanding {
  if (info === null || info === undefined) return { usable: false, why: 'it does not exist' };
  const token = info.token;
  if (info.programOwner !== TOKEN_PROGRAM_ADDRESS || token === undefined) {
    return { usable: false, why: 'it is no Token program token account' };
  }
  if (token.mint !== allowance.mint) {
    return {
      usable: false,
      why: `it holds ${token.mint}, not the allowance's mint ${allowance.mint}`,
    };
  }
  if (token.owner !== allowance.owner) {
    return {
      usable: false,
      why: `it is owned by ${token.owner}, not the allowance's owner ${allowance.owner}`,
    };
  }
  if (token.delegate === null) {
    return {
      usable: false,
      why: 'it has no delegate (the owner revoked it, or the delegated amount was spent)',
    };
  }
  if (token.delegate !== delegate) {
    return { usable: false, why: `its delegate is ${token.delegate}, not ${delegate}` };
  }
  const { delegatedAmount, amount: balance } = token;
  let spendable = delegatedAmount;
  if (balance < spendable) spendable = balance;
  return { usable: true, delegatedAmount, balance, spendable };
}

/**
 * Every `TransferChecked` this wallet authorises comes out of its own associated token account of
 * the transfer's mint or, when the policy names an `allowance`, out of that token account (exit 4
 * `wallet_role` otherwise). A transfer naming the wallet as one of its token accounts is
 * `walletRoleIn`'s.
 *
 * The legs drawn on the allowance pass when the transaction comes bound to an x402 quote (the
 * allowance pays x402 `exact` payments only: a plain token payment, or a send, drawing on it is
 * refused as a transfer out of an account not the wallet's, before the allowance is read); read
 * through the reader, the account is the
 * allowance (`allowanceStanding`: its mint, its owner, this wallet its delegate) and its delegated
 * amount covers the legs together; each leg is of the allowance's mint; the fee payer is not the
 * allowance's owner (a sponsor never owns what the wallet pays with); and the transaction is a
 * token payment, with no pinned program's instruction: a simulated transaction's effects count only
 * the wallet's own token accounts, so an allowance leg there would go uncounted. In a token payment
 * every leg the wallet authorises is a token out of its effects (`readTokenPayment`), so the caps
 * count an allowance payment as any other.
 */
export async function checkTransferSources(input: WalletRoleInput): Promise<GateFailure | null> {
  const { decoded, wallet, policy, reader } = input;
  const allowance = policy.allowance;
  const drawn: TokenTransferCheckedView[] = [];
  for (const ix of decoded.instructions) {
    if (ix.kind !== 'token-transfer-checked' || ix.authority !== wallet) continue;
    if ([ix.source, ix.mint, ix.destination, ...ix.extraAccounts].includes(wallet)) continue;
    if ((await associatedTokenAccount(wallet, ix.mint)) === ix.source) continue;
    if (allowance !== undefined && ix.source === allowance.token_account) {
      drawn.push(ix);
      continue;
    }
    return refuse(
      'wallet_role',
      `instruction ${ix.index} (${ix.kind}) names this wallet as the authority of a transfer out of ${ix.source}, not its own token account${allowance === undefined ? '' : " nor the allowance's"}`,
    );
  }
  const [first] = drawn;
  if (allowance === undefined || first === undefined) return null;
  const draws = (ix: TokenTransferCheckedView, why: string) =>
    refuse(
      'wallet_role',
      `instruction ${ix.index} (${ix.kind}) draws on the allowance's token account ${allowance.token_account}, but ${why}`,
    );
  if (input.quote?.kind !== 'x402') {
    return draws(first, 'it comes with no x402 quote: the allowance pays x402 exact payments only');
  }
  const pinned = decoded.instructions.find((ix) => ix.kind === 'pinned');
  if (pinned) {
    return draws(
      first,
      `instruction ${pinned.index} is a pinned program's: an allowance pays a token payment only`,
    );
  }
  const otherMint = drawn.find((ix) => ix.mint !== allowance.mint);
  if (otherMint) {
    return draws(
      otherMint,
      `it moves ${otherMint.mint}, not the allowance's mint ${allowance.mint}`,
    );
  }
  if (decoded.feePayer === allowance.owner) {
    return draws(first, `the fee payer ${decoded.feePayer} is the allowance's owner`);
  }
  const account = allowance.token_account as Address;
  const infos = await reader.accountOwners([account]);
  const standing = allowanceStanding(infos.get(account), allowance, wallet);
  if (!standing.usable) return draws(first, standing.why);
  const total = drawn.reduce((sum, ix) => sum + ix.amount, 0n);
  if (total > standing.delegatedAmount) {
    return draws(
      first,
      `its delegated amount ${standing.delegatedAmount} is short of the ${total} the legs draw`,
    );
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Mints

/**
 * The mints a rail may move: the chain's USDC (on a named cluster), the policy's `mints[chain]`,
 * and the rail's rails file's `mints`.
 */
export function allowedMints(
  chain: string,
  policy: GatePolicy,
  rails: PinnedRails | null,
): Set<string> {
  const out = new Set<string>(policy.mints[chain] ?? []);
  const usdc = resolveChain(chain)?.usdcMint;
  if (usdc) out.add(usdc);
  for (const mint of rails?.payload.mints ?? []) out.add(mint);
  return out;
}

/** Every token the wallet sends must be of an allowed mint (exit 4 `mint_not_allowed`). */
export function checkMints(
  tokenOut: readonly TokenOut[],
  allowed: ReadonlySet<string>,
): GateFailure | null {
  const leg = tokenOut.find((out) => !allowed.has(out.mint));
  if (!leg) return null;
  return refuse('mint_not_allowed', `the mint ${leg.mint} is not allowed on this rail`);
}

/** The chain's USDC mint (mainnet's or devnet's), or null on a cluster with no known USDC. */
export function chainUsdc(chain: string): string | null {
  return resolveChain(chain)?.usdcMint ?? null;
}

/**
 * The USDC units the window counts against the USDC caps: the tokens out of the chain's USDC mint
 * and of no other. Another mint's base units are never USDC units, whatever allows the
 * mint; a cluster with no known USDC counts none (`otherMintsOut` has them all).
 */
export function usdcOutOf(tokenOut: readonly TokenOut[], chain: string): bigint {
  const usdc = chainUsdc(chain);
  return tokenOut.reduce((sum, out) => (out.mint === usdc ? sum + out.amount : sum), 0n);
}

/**
 * The base units out of each mint that is not the chain's USDC, summed per mint in first-seen
 * order: what the window counts against each mint's `mint_caps` entry.
 */
export function otherMintsOut(tokenOut: readonly TokenOut[], chain: string): Map<Address, bigint> {
  const usdc = chainUsdc(chain);
  const out = new Map<Address, bigint>();
  for (const leg of tokenOut) {
    if (leg.mint === usdc) continue;
    out.set(leg.mint, (out.get(leg.mint) ?? 0n) + leg.amount);
  }
  return out;
}

/**
 * Every mint the wallet sends that is not the chain's USDC must have a cap in the policy's
 * `mint_caps` for the chain, else the transaction is held for the owner (exit 5
 * `mint_needs_owner`, the intent's counterparty and mint the mint, its ceiling what the
 * transaction sends of it: the larger of what the effects lose and what the wallet's legs move,
 * since on a token payment they are the same legs). The cap itself is the window's to apply.
 */
export function checkMintCaps(
  tokenOut: readonly TokenOut[],
  legs: readonly TokenOut[],
  chain: string,
  policy: GatePolicy,
  rail: string,
): GateFailure | null {
  const caps = policy.mint_caps?.[chain] ?? {};
  const lost = otherMintsOut(tokenOut, chain);
  const moved = otherMintsOut(legs, chain);
  for (const mint of new Set([...lost.keys(), ...moved.keys()])) {
    if (Object.hasOwn(caps, mint)) continue;
    // The larger of the two, as bigints (`Math.max` takes no bigint).
    let amount = lost.get(mint) ?? 0n;
    const legsMove = moved.get(mint) ?? 0n;
    if (legsMove > amount) amount = legsMove;
    return hold(
      'mint_needs_owner',
      `the transaction sends ${amount} base units of the mint ${mint}, held for the wallet's ` +
        `owner, whose step is to name a cap for that mint under the policy's solana.mint_caps ` +
        `for ${chain} (the policy file is the wallet owner's to change): it is not the chain's ` +
        'USDC, so it counts against no USDC cap',
      { rail, counterparty: mint, mint, ceiling: amount },
    );
  }
  return null;
}

/**
 * Lamports the wallet pays beyond its own network fee (rent for the accounts it funds, a System
 * transfer a pinned program takes): its `lamports_out` less the fee it pays as fee payer, never
 * below 0. What `sol_per_day_lamports` counts in the spend window.
 */
export function solBeyondFees(paid: { effects: Effects; selfFeeLamports: bigint }): bigint {
  const beyond = paid.effects.lamports_out - paid.selfFeeLamports;
  return beyond > 0n ? beyond : 0n;
}

// ---------------------------------------------------------------------------------------------
// The wallet's own address lookup tables

/** What the Address Lookup Table program allows the wallet to do with its own tables. */
export type LookupTableAction = 'create' | 'extend' | 'deactivate' | 'close';

/** One Address Lookup Table instruction of the wallet's own, as `walletLookupTableOps` read it. */
export interface LookupTableOp {
  /** Its index in the message. */
  index: number;
  action: LookupTableAction;
  table: Address;
  /** Addresses an `extend` appends (0 for the others). */
  added: number;
}

/** A lookup table's fixed header, in bytes (`LOOKUP_TABLE_META_SIZE`); each address adds 32. */
const LOOKUP_TABLE_META_BYTES = 56;
const LOOKUP_TABLE_ADDRESS_BYTES = 32;

/**
 * The wallet's own lookup-table transaction, read off the bytes, or null when the transaction is
 * any other (the gate then answers each Address Lookup Table instruction exit 6
 * `unexplained_instruction`, as it does any program nothing pins).
 *
 * The wallet pays the fee, and every instruction is a compute unit limit or price or one of these
 * Address Lookup Table instructions, at least one, the wallet its authority:
 *
 * - `CreateLookupTable` (13 data bytes; table, authority, payer, System program): the wallet the
 *   authority and the payer;
 * - `ExtendLookupTable` (4 + 8 + 32 bytes an address, at least one): the wallet the authority, and
 *   when it names a payer (with the System program after it) the payer;
 * - `DeactivateLookupTable` (table, authority);
 * - `CloseLookupTable` (table, authority, recipient): the wallet the recipient of the lamports.
 *
 * `FreezeLookupTable`, and any instruction naming more or fewer accounts, is not the wallet's own.
 */
export function walletLookupTableOps(
  decoded: DecodedTransaction,
  wallet: Address,
): LookupTableOp[] | null {
  if (decoded.feePayer !== wallet || decoded.unresolved) return null;
  const ops: LookupTableOp[] = [];
  for (const ix of decoded.instructions) {
    if (ix.kind === 'compute-unit-limit' || ix.kind === 'compute-unit-price') continue;
    if (ix.kind !== 'unknown' || ix.programAddress !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS) {
      return null;
    }
    const op = lookupTableOpOf(ix, wallet);
    if (op === null) return null;
    ops.push(op);
  }
  return ops.length === 0 ? null : ops;
}

function lookupTableOpOf(ix: InstructionView, wallet: Address): LookupTableOp | null {
  const { data, accounts } = ix;
  if (data.length < 4) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = view.getUint32(0, true);
  const [table, authority, third, fourth] = accounts;
  if (table === undefined || table === wallet || authority !== wallet) return null;
  const op = (action: LookupTableAction, added = 0): LookupTableOp => ({
    index: ix.index,
    action,
    table,
    added,
  });
  switch (tag) {
    case AddressLookupTableInstruction.CreateLookupTable:
      return data.length === 13 &&
        accounts.length === 4 &&
        third === wallet &&
        fourth === SYSTEM_PROGRAM_ADDRESS
        ? op('create')
        : null;
    case AddressLookupTableInstruction.ExtendLookupTable: {
      if (data.length < 12) return null;
      const count = view.getBigUint64(4, true);
      if (
        count === 0n ||
        BigInt(data.length) !== 12n + count * BigInt(LOOKUP_TABLE_ADDRESS_BYTES)
      ) {
        return null;
      }
      const payerOk =
        accounts.length === 2 ||
        (accounts.length === 4 && third === wallet && fourth === SYSTEM_PROGRAM_ADDRESS);
      return payerOk ? op('extend', Number(count)) : null;
    }
    case AddressLookupTableInstruction.DeactivateLookupTable:
      return data.length === 4 && accounts.length === 2 ? op('deactivate') : null;
    case AddressLookupTableInstruction.CloseLookupTable:
      return data.length === 4 && accounts.length === 3 && third === wallet ? op('close') : null;
    default:
      return null;
  }
}

/** The most rent reads `lookupTableRent` has in flight at once. */
const RENT_READS_AT_ONCE = 8;

/**
 * `read` of each item, at most `atOnce` in flight, started in the items' order; the answers in that
 * order. The first failure is thrown once every read started has settled, and starts no more.
 */
async function inPool<T, R>(
  items: readonly T[],
  atOnce: number,
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = [];
  let next = 0;
  let failed = false;
  const lane = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const at = next++;
      try {
        answers[at] = await read(items[at] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const lanes = Array.from({ length: Math.min(atOnce, items.length) }, lane);
  const settled = await Promise.allSettled(lanes);
  const refused = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (refused !== undefined) throw refused.reason;
  return answers;
}

/**
 * The lamports of rent the wallet pays for its lookup-table instructions, read from the chain:
 * each table's lamports and address count before (`accountOwners`, `lookupTables`), then, in
 * instruction order, what the program takes from the payer: a create, the rent-exempt minimum of
 * the 56-byte header less what the table holds; an extend, the rent of the table at its new size
 * less what it holds. Rent is the chain's (`rentExemptLamports`). A deactivate takes nothing; a
 * close returns the table's lamports to the wallet, which is never counted as SOL in.
 */
export async function lookupTableRent(
  ops: readonly LookupTableOp[],
  reader: Pick<ChainReader, 'accountOwners' | 'lookupTables' | 'rentExemptLamports'>,
): Promise<bigint> {
  const tables = [...new Set(ops.map((op) => op.table))];
  const owners = await reader.accountOwners(tables);
  const existing = tables.filter((t) => (owners.get(t) ?? null) !== null);
  const contents = existing.length === 0 ? {} : await reader.lookupTables(existing);
  const state = new Map(
    tables.map((t) => [
      t,
      {
        lamports: owners.get(t)?.lamports ?? 0n,
        count: BigInt(contents[t]?.length ?? 0),
      },
    ]),
  );
  // First the address count each create or extend leaves its table at, in instruction order; then
  // the rent of each distinct size, read once, `RENT_READS_AT_ONCE` at a time in order of first
  // use: no more reads than there are sizes, a round trip per eight of them rather than per
  // instruction, and never more connections to the owner's RPC at once than that.
  const counts = new Map(tables.map((t) => [t, state.get(t)?.count ?? 0n]));
  const sizes: number[] = [];
  for (const op of ops) {
    if (op.action === 'create' || op.action === 'extend') {
      const count = op.action === 'create' ? 0n : (counts.get(op.table) ?? 0n) + BigInt(op.added);
      counts.set(op.table, count);
      sizes.push(LOOKUP_TABLE_META_BYTES + Number(count) * LOOKUP_TABLE_ADDRESS_BYTES);
    } else if (op.action === 'close') {
      counts.set(op.table, 0n);
    }
  }
  const distinct = [...new Set(sizes)];
  const read = await inPool(distinct, RENT_READS_AT_ONCE, (bytes) =>
    reader.rentExemptLamports(bytes),
  );
  const rents = new Map(read.map((lamports, i) => [distinct[i] as number, lamports]));
  const rentFor = (count: bigint): bigint => {
    const lamports = rents.get(
      LOOKUP_TABLE_META_BYTES + Number(count) * LOOKUP_TABLE_ADDRESS_BYTES,
    );
    if (lamports === undefined) throw new Error('a lookup table size was not read before its rent');
    return lamports;
  };
  let rent = 0n;
  for (const op of ops) {
    const table = state.get(op.table);
    if (table === undefined) continue;
    if (op.action === 'create' || op.action === 'extend') {
      const count = op.action === 'create' ? 0n : table.count + BigInt(op.added);
      let needed = rentFor(count);
      if (needed < 1n) needed = 1n;
      const pays = needed > table.lamports ? needed - table.lamports : 0n;
      rent += pays;
      table.lamports += pays;
      table.count = count;
    } else if (op.action === 'close') {
      table.lamports = 0n;
      table.count = 0n;
    }
  }
  return rent;
}

/**
 * The effects of the wallet's own lookup-table transaction: nothing out in tokens, and its fee and
 * the tables' rent out in lamports. Rent above `sol_cap_lamports` is refused (exit 7
 * `rent_not_allowed`, in `sol_out`'s words); the rent counts against
 * `sol_per_day_lamports` in the spend window.
 */
export async function lookupTableEffects(
  decoded: DecodedTransaction,
  ops: readonly LookupTableOp[],
  verdict: RailVerdict,
  policy: GatePolicy,
  reader: ChainReader,
): Promise<Effects | GateFailure> {
  const rent = await lookupTableRent(ops, reader);
  if (rent > policy.sol_cap_lamports) {
    return rentOverCapRefusal(
      rent,
      policy.sol_cap_lamports,
      'of rent for its address lookup tables',
    );
  }
  return {
    token_out: [],
    lamports_out: verdict.selfFeeLamports + rent,
    fee_payer: decoded.feePayer,
  };
}
