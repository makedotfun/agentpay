import { type Address, getBase58Encoder } from '@solana/kit';
import type { WireEncoding } from './contract.ts';
import {
  type AtaCreateIdempotentView,
  classifyInstructions,
  type DecodedTransaction,
  DecodeError,
  decodeWireToSign,
  type InstructionView,
  resolveLookups,
  type TokenTransferCheckedView,
} from './decode.ts';
import { type DestinationVerdict, judgeDestinations } from './gate/destinations.ts';
import { checkNarrowing } from './gate/narrowing.ts';
import {
  checkMemos,
  isTokenPayment,
  memosOf,
  readTokenPayment,
  TOKEN_PAYMENT_KINDS,
  tokenOutOf,
  walletFundedCreates,
} from './gate/payments.ts';
import {
  allowedMints,
  checkLifetime,
  checkMintCaps,
  checkMints,
  checkSigners,
  checkWalletRoles,
  checkWalletSigns,
  checkX402Pin,
  type GateFailure,
  isFailure,
  judgeFeePayer,
  type LookupTableOp,
  lookupTableEffects,
  type RailVerdict,
  railsJudging,
  tokenAccountRent,
  unpinnedProgramHint,
  usdcOutOf,
  walletLookupTableOps,
} from './gate/rules.ts';
import { checkPinnedInstructions, judgeSimulation, needsSimulation } from './gate/simulated.ts';
import type {
  ChainReader,
  Effects,
  GateDecision,
  GatePolicy,
  Narrowing,
  PinnedRails,
  Placed,
  QuoteContext,
  TokenOut,
  UnexplainedRule,
} from './gate/types.ts';
import { pinnedProgramsOf } from './instructions.ts';

/**
 * `@agentpay/solana/gate`: the gate. `judgeTransaction` gives one `GateDecision` for
 * a wire, before any key is touched; `judgeText` (from `./texts.ts`) is its text side. The gate's
 * types are published here for `@agentpay/wallet`, which builds only against this entry.
 *
 * The rails that judge are those pinned on this chain and, with `--origin`
 * (`narrowing.origin`), only those whose `origins` list it; without one, a rails file
 * is matched by fee payer or program. A refusal because nothing pinned names the transaction says
 * how to pin: `agentpay rails add <origin>`.
 *
 * The order is fixed and the first failure answers:
 *
 * 1. decode (exit 6 `undecodable`);
 * 2. resolve the lookup tables through the reader (exit 6 `lookups_unresolved`), then classify the
 *    instructions with the programs of the rails files that judge;
 * 3. the wallet is a required signer (exit 4 `not_a_signer`);
 * 4. no durable nonce, nor any System instruction that reads as a nonce advance (exit 4
 *    `durable_nonce`);
 * 5. the fee payer names the rail (exit 4, or 5 `x402_origin_unlisted`);
 * 6. every other signer is the fee payer or a cosigner of the rail (exit 4 `unknown_signer`);
 * 7. no instruction is unknown (exit 6 `unexplained_instruction`, naming its index and program;
 *    the wallet's own address lookup tables, `walletLookupTableOps`, are the one Address Lookup
 *    Table shape read), the wallet appears only where it may, and no transfer moves its tokens
 *    under another authority (exit 4 `wallet_role`, rent funded on a transaction another key pays
 *    for included, and a draw on the policy's `allowance` by a transaction bound to no x402
 *    quote; exit 7 `rent_not_allowed` for rent above `sol_cap_lamports`; the rent
 *    of each account the wallet funds is the reader's `rentExemptLamports`, asked only when it
 *    funds one);
 * 8. the effects: the wallet's own lookup tables pay their fee and rent and send nothing (exit 7
 *    `rent_not_allowed` above `sol_cap_lamports`); a transaction carrying a pinned program's
 *    instruction takes the simulated path (exit 5 `unlisted_program_instruction`, 6
 *    `simulation_failed`, 7 `sol_out`, 4 `authority_change`), and its own token legs are judged
 *    beside it like a payment's; any other must be a token payment, else its first instruction
 *    that no payment is made of is exit 6 `unexplained_instruction`;
 * 9. every mint the wallet sends is allowed on the rail (exit 4 `mint_not_allowed`), and one that
 *    is not the chain's USDC has a cap in `mint_caps` (exit 5 `mint_needs_owner`, its
 *    intent naming the mint); on an x402 origin the policy pins, the quote's payee and
 *    the primary leg's owner are the pin's `pay_to` (exit 4 `assertion_mismatch`);
 * 10. every leg's destination is pinned (a rails rail's houses and programs are its own file's
 *     only), or an unlisted leg within `unlisted_leg_bps` beside a pinned one (exit 5
 *     `destination_needs_owner`);
 * 11. the memos fit the rails file's prefixes (exit 4 `memo_not_allowed`);
 * 12. the caller's narrowing and the bound quote agree with the bytes (exit 4
 *     `assertion_mismatch`);
 * 13. the blockhash is still valid on the reader's RPC (exit 8 `expired`). This is also what binds
 *     the RPC to the transaction's cluster: there is no genesis-hash comparison.
 *
 * The caps (exit 7) are not the gate's, but for `sol_cap_lamports` (`sol_out`, `rent_not_allowed`):
 * an allow carries the USDC units (the chain's USDC only)
 * and the self-paid lamports the wallet's spend window counts, and its `railKind`, so the window
 * counts an unlisted x402 origin's payment against `x402.unlisted_per_day_usdc` too; the window
 * reads the other mints out (`otherMintsOut`) against `mint_caps` and the lamports paid beyond
 * fees (`solBeyondFees`) against `sol_per_day_lamports`. A reader's throw at any step is exit
 * 6 `chain_read_failed`, never an allow; any other throw is a fault and propagates.
 */

export type { GateFailure, RailKind, RailVerdict } from './gate/rules.ts';
export { otherMintsOut, solBeyondFees, solCapsWhy } from './gate/rules.ts';
export type * from './gate/types.ts';
export { type JudgeTextInput, judgeText, type TextPolicy } from './texts/judge.ts';

/** What `judgeTransaction` judges a wire in. */
export interface JudgeTransactionInput {
  /** The whole wire transaction as text, every slot as it came. */
  wire: string;
  encoding: WireEncoding;
  /** The wallet whose slot a signature would fill. */
  wallet: Address;
  /** CAIP-2: the chain the caller signs for; only the rails files pinned on it apply. */
  chain: string;
  /** Every verified rails file the wallet pinned (those of other clusters are ignored). */
  rails: readonly PinnedRails[];
  policy: GatePolicy;
  /** The chain, read through the reader for `chain`. */
  reader: ChainReader;
  /** The x402 quote or send intent the transaction is bound to. */
  quote?: QuoteContext;
  /** What the caller asserted (`--max-out`, `--expect`, `--expect-message-sha256`, `--origin`). */
  narrowing?: Narrowing;
  /**
   * Told where the transaction was placed, so a record of the attempt names its rail whatever the
   * answer: as soon as the fee payer names the rail (step 5), before that rail's rules run, and
   * again with the effects once they are decoded (step 8), since a later rule can still stop it.
   * Told alike for a transaction that ends allowed, refused, held, expired or over the SOL cap;
   * never for one no rail names. Called inside try/catch and never awaited: a listener that
   * throws or rejects changes no answer.
   */
  onPlaced?: (placed: Placed) => void;
}

/** Judge one wire transaction: the gate's one answer, before any key is touched. */
export async function judgeTransaction(input: JudgeTransactionInput): Promise<GateDecision> {
  try {
    return await judge(input, guardedReader(input.reader));
  } catch (error) {
    if (error instanceof DecodeError) {
      return error.rule === 'not_a_signer'
        ? { kind: 'refuse', rule: 'not_a_signer', why: error.message }
        : unexplained('undecodable', error.message);
    }
    if (error instanceof ReaderFailure) return unexplained('chain_read_failed', error.message);
    throw error;
  }
}

/** What the effects step found: the wallet's effects, and its legs for the static leg rules. */
interface Judged {
  kind: 'effects';
  effects: Effects;
  /** The `TransferChecked`s the wallet authorises, each with its destination. */
  legs: readonly TokenOut[];
}

async function judge(input: JudgeTransactionInput, reader: ChainReader): Promise<GateDecision> {
  const { wallet, chain, policy, quote, narrowing } = input;
  const origin = narrowing?.origin;
  const rails = railsJudging(chain, input.rails, origin);

  // 1, 2. Decode, resolve, classify with the pinned programs. Decoded as a wire to sign: one the
  // chain could never land for its size is refused here, before a spend could count for it.
  const resolved = await resolveLookups(decodeWireToSign(input.wire, input.encoding), reader);
  if (resolved.unresolved) {
    const tables = resolved.addressTableLookups.map((lookup) => lookup.table).join(', ');
    return unexplained(
      'lookups_unresolved',
      `the message loads accounts from lookup tables the chain does not resolve (${tables})`,
    );
  }
  const decoded = classifyInstructions(resolved, pinnedProgramsOf(rails));

  // 3, 4. The wallet signs; the lifetime expires.
  const early = checkWalletSigns(decoded, wallet) ?? checkLifetime(decoded);
  if (early) return early;

  // 5, 6. The rail, and who else signs.
  const verdict = await judgeFeePayer({
    decoded,
    wallet,
    chain,
    rails,
    policy,
    quote,
    ...(origin === undefined ? {} : { origin }),
  });
  if (isFailure(verdict)) return verdict;
  const placed = { rail: verdict.rail, railKind: verdict.railKind };
  tellPlaced(input.onPlaced, placed);
  const signers = checkSigners(decoded, wallet, verdict);
  if (signers) return signers;

  // 7. Every instruction is one the gate reads; the wallet stands only where it may. The wallet's
  // own lookup-table instructions are read by `walletLookupTableOps`, every other is unknown.
  const lookups = walletLookupTableOps(decoded, wallet);
  const unknown =
    lookups === null ? decoded.instructions.find((ix) => ix.kind === 'unknown') : undefined;
  if (unknown) {
    return unexplainedInstruction(
      unknown,
      `is of a program nothing pinned explains: ${unpinnedProgramHint(origin, rails)}`,
    );
  }
  const roles = await checkWalletRoles({ decoded, wallet, policy, verdict, chain, reader, quote });
  if (roles) return roles;

  // 8. The effects: the wallet's own lookup tables, simulated, or read off a token payment.
  const judged =
    lookups === null
      ? await effectsOf(input, rails, decoded, verdict, reader)
      : await lookupTablesOf(decoded, lookups, verdict, policy, reader);
  if (isFailure(judged)) return judged;
  const { effects, legs } = judged;
  tellPlaced(input.onPlaced, { ...placed, effects });

  // 9. Mints: what the wallet loses, and every leg it authorises; on a pinned x402 origin, the
  // pin's payee. Only the chain's USDC counts as USDC; any other mint needs its own cap.
  const sent = [...effects.token_out, ...legs];
  const mints = checkMints(sent, allowedMints(chain, policy, verdict.rails));
  if (mints) return mints;
  const capped = checkMintCaps(effects.token_out, legs, chain, policy, verdict.rail);
  if (capped) return capped;
  const usdcOut = usdcOutOf(effects.token_out, chain);
  const pinned = await checkX402Pin({ verdict, legs, chain, policy, quote });
  if (pinned) return pinned;

  // 10. Destinations: a rails rail's own file pins its houses and programs, no other file does.
  const destinations: DestinationVerdict | GateFailure = await judgeDestinations({
    legs,
    creates: decoded.instructions.filter(
      (ix): ix is AtaCreateIdempotentView => ix.kind === 'ata-create-idempotent',
    ),
    chain,
    rails: verdict.rails === null ? [] : [verdict.rails],
    policy,
    quote,
    reader,
    rail: verdict.rail,
  });
  if (isFailure(destinations)) return destinations;

  // 11. Memos.
  const memos = memosOf(decoded);
  const memo = checkMemos(memos, verdict.rails);
  if (memo) return memo;

  // 12. Narrowing and the bound quote.
  const narrowed = await checkNarrowing({
    decoded,
    legs,
    memos: memos.map((m) => m.text),
    usdcOut,
    chain,
    verdict,
    narrowing,
    quote,
  });
  if (narrowed) return narrowed;

  // 13. The blockhash, on the RPC of `chain`. A nonce lifetime was refused at 4.
  if (decoded.lifetime.kind === 'blockhash') {
    const { blockhash } = decoded.lifetime;
    if (!(await reader.isBlockhashValid(blockhash))) {
      return {
        kind: 'expired',
        rule: 'expired',
        why: `the blockhash ${blockhash} is no longer valid on ${chain}: ask for a fresh transaction`,
      };
    }
  }

  return {
    kind: 'allow',
    rail: verdict.rail,
    railKind: verdict.railKind,
    effects,
    usdcOut,
    selfFeeLamports: verdict.selfFeeLamports,
    messageSha256: decoded.messageSha256,
  };
}

/**
 * Step 8. A pinned program's instruction sends the transaction to the simulated path: its listed
 * instructions, then the simulation, give the effects; the wallet's own `TransferChecked`s beside
 * it are still judged as legs. Any other transaction must be a token payment.
 */
async function effectsOf(
  input: JudgeTransactionInput,
  rails: readonly PinnedRails[],
  decoded: DecodedTransaction,
  verdict: RailVerdict,
  reader: ChainReader,
): Promise<Judged | GateFailure> {
  const { wallet, chain, policy } = input;
  const selfFeeLamports = verdict.selfFeeLamports;
  if (needsSimulation(decoded)) {
    const listed = checkPinnedInstructions(decoded, chain, rails);
    if (isFailure(listed)) return listed;
    const simulated = await judgeSimulation({
      decoded,
      wireBase64: base64Of(input.wire, input.encoding),
      wallet,
      policy,
      reader,
      selfFeeLamports,
    });
    if (isFailure(simulated)) return simulated;
    const legs = decoded.instructions
      .filter(
        (ix): ix is TokenTransferCheckedView =>
          ix.kind === 'token-transfer-checked' && ix.authority === wallet,
      )
      .map(tokenOutOf);
    return { kind: 'effects', effects: simulated.effects, legs };
  }
  // The rent of the accounts the wallet funds is the chain's, read only when it funds one.
  const funds = isTokenPayment(decoded) && walletFundedCreates(decoded, wallet).length > 0;
  const payment = readTokenPayment({
    decoded,
    wallet,
    selfFeeLamports,
    ...(funds ? { tokenAccountRentLamports: await tokenAccountRent(reader) } : {}),
  });
  if (payment === null) {
    const odd = decoded.instructions.find((ix) => !TOKEN_PAYMENT_KINDS.has(ix.kind));
    return odd === undefined
      ? unexplained('unexplained_instruction', 'the transaction is not a token payment')
      : unexplainedInstruction(
          odd,
          `(${odd.kind}) is not part of a token payment, and no pinned program's instruction explains the transaction`,
        );
  }
  return { kind: 'effects', effects: payment.effects, legs: payment.legs.map(tokenOutOf) };
}

/** Step 8 for the wallet's own lookup tables: no legs, its fee and the tables' rent out. */
async function lookupTablesOf(
  decoded: DecodedTransaction,
  ops: readonly LookupTableOp[],
  verdict: RailVerdict,
  policy: GatePolicy,
  reader: ChainReader,
): Promise<Judged | GateFailure> {
  const effects = await lookupTableEffects(decoded, ops, verdict, policy, reader);
  if ('rule' in effects) return effects;
  return { kind: 'effects', effects, legs: [] };
}

/**
 * Tells `listener` where the transaction was placed. A throw, or a promise it answers that
 * rejects, is dropped: the gate's answer is never the listener's.
 */
function tellPlaced(listener: JudgeTransactionInput['onPlaced'], placed: Placed): void {
  if (listener === undefined) return;
  try {
    const told: unknown = listener(placed);
    if (told instanceof Promise) told.catch(() => {});
  } catch {
    // A listener's failure is never the gate's.
  }
}

function unexplained(rule: UnexplainedRule, why: string): GateFailure {
  return { kind: 'unexplained', rule, why };
}

function unexplainedInstruction(ix: InstructionView, what: string): GateFailure {
  return {
    kind: 'unexplained',
    rule: 'unexplained_instruction',
    why: `instruction ${ix.index} (program ${ix.programAddress}) ${what}`,
    instruction: { index: ix.index, program: ix.programAddress },
  };
}

/** The wire as base64 for `ChainReader.simulate`: the same bytes the decoder read. */
function base64Of(wire: string, encoding: WireEncoding): string {
  const body = wire.trim();
  return encoding === 'base64'
    ? body
    : Buffer.from(getBase58Encoder().encode(body)).toString('base64');
}

// ---------------------------------------------------------------------------------------------
// Reader errors

/** A throw out of a `ChainReader` method: the gate answers it exit 6 `chain_read_failed`. */
class ReaderFailure extends Error {
  readonly method: keyof ChainReader;

  constructor(method: keyof ChainReader, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`the chain could not be read (${method}): ${detail}`, { cause });
    this.name = 'ReaderFailure';
    this.method = method;
  }
}

/**
 * The reader with each method's throw marked as a reader failure, so a fault in the gate itself is
 * never mistaken for an unreadable chain (nor the other way round).
 */
function guardedReader(reader: ChainReader): ChainReader {
  const guard =
    <A extends unknown[], R>(method: keyof ChainReader, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await call(...args);
      } catch (cause) {
        throw new ReaderFailure(method, cause);
      }
    };
  return {
    lookupTables: guard('lookupTables', reader.lookupTables.bind(reader)),
    accountOwners: guard('accountOwners', reader.accountOwners.bind(reader)),
    simulate: guard('simulate', reader.simulate.bind(reader)),
    isBlockhashValid: guard('isBlockhashValid', reader.isBlockhashValid.bind(reader)),
    balance: guard('balance', reader.balance.bind(reader)),
    tokenBalance: guard('tokenBalance', reader.tokenBalance.bind(reader)),
    // Called through, not bound: a reader that never meets a funded account need not have it.
    rentExemptLamports: guard('rentExemptLamports', (bytes: number) =>
      reader.rentExemptLamports(bytes),
    ),
  };
}
