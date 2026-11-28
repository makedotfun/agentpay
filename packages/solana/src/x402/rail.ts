import {
  type Address,
  address,
  getBase64EncodedWireTransaction,
  type SignaturesMap,
  type Transaction,
} from '@solana/kit';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import type {
  Network,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from '@x402/core/types';
import { resolveChain } from '../contract.ts';
import { allowanceStanding, associatedTokenAccount } from '../gate/rules.ts';
import type { ChainReader, GateAllowance, QuoteContext } from '../gate/types.ts';
import type { LatestBlockhash, PriorityFeeMode } from '../rpc.ts';
import type { SolanaSigner } from '../signer.ts';
import {
  allowanceProblem,
  buildExactPayment,
  ExactPaymentError,
  type ExactPaymentReader,
  type ExactSource,
  mintProgramProblem,
  readExactTerms,
} from './builder.ts';

/**
 * `solanaExact`: the x402 `exact` client rail on Solana, an object of the SDK's
 * `PaymentRail` shape (`packages/sdk/src/rail.ts`) made without importing the SDK.
 *
 * - `offers` answers each `exact` accept on one of its chains that `buildExactPayment` pays, in the
 *   chain's USDC (the budget's unit), priced at `amount` and funded when the payer's USDC token
 *   account holds it. When it pays none of them and one is an asset of Token-2022 (by the
 *   challenge's `extra.tokenProgram`, or its mint's owner read from the chain), it throws that
 *   `token_program_unsupported` refusal, so the 402 is refused under its own name.
 *   An accept whose `extra.transactionVersions` leaves out version 0 (a facilitator that
 *   advertises version 1 only) is not payable. A challenge's
 *   `extra.recentBlockhash` is the lifetime when it carries one; otherwise the reader's
 *   `latestBlockhash` is (most x402 services send none: the client fetches its own).
 * - `source` is where every payment comes from: `own` (the default), the payer's USDC token
 *   account; or `allowance`, the owner's token account the payer is the SPL delegate on,
 *   when an accept is of the allowance's mint and funded when the chain's account is the allowance
 *   (`allowanceStanding`) and both its delegated amount and its balance cover the price. The
 *   payment's layout is the same either way; the gate judges the draw against the policy's
 *   `allowance`.
 * - `scheme` answers an x402 `SchemeNetworkClient` bound to one quote: it builds every payment,
 *   plain, marked recipient or splits, with `buildExactPayment` and signs it with
 *   `signer.bound(quote)`, so the gate judges the payment against its quote before the key is
 *   touched; its compute-unit price is set as `priorityFee` says before the gate sees the bytes.
 *   `@x402/svm`'s client scheme is not used: it takes three network ids only and builds through
 *   its own RPC client.
 * - `refusedOutright` is `@x402/svm` 2.32.0's `invalid_exact_svm_payload_*` family: the payee
 *   refused the signed transaction itself, so it cannot settle as signed.
 * - `settlesUntil` is `EXACT_SETTLES_WITHIN_SECS` after signing: past it the blockhash has lapsed.
 */

/** Seconds after signing by which an `exact` payment's blockhash has lapsed (150 blocks). */
export const EXACT_SETTLES_WITHIN_SECS = 150;

/**
 * The 402 errors of `@x402/svm` 2.32.0 that refuse a signed `exact` transaction itself (every
 * `invalid_exact_svm_payload_*` it defines, the legacy positional ones included).
 */
export const SOLANA_EXACT_REFUSED_OUTRIGHT: ReadonlySet<string> = new Set([
  'invalid_exact_svm_payload_amount_mismatch',
  'invalid_exact_svm_payload_excessive_signers',
  'invalid_exact_svm_payload_invalid_lighthouse_instruction',
  'invalid_exact_svm_payload_memo_count',
  'invalid_exact_svm_payload_memo_mismatch',
  'invalid_exact_svm_payload_mint_mismatch',
  'invalid_exact_svm_payload_missing_fee_payer',
  'invalid_exact_svm_payload_no_transfer_instruction',
  'invalid_exact_svm_payload_recipient_mismatch',
  'invalid_exact_svm_payload_signature_invalid',
  'invalid_exact_svm_payload_transaction',
  'invalid_exact_svm_payload_transaction_could_not_be_decoded',
  'invalid_exact_svm_payload_transaction_fee_payer_transferring_funds',
  'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction',
  'invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high',
  'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction',
  'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high',
  'invalid_exact_svm_payload_transaction_instructions_length',
  'invalid_exact_svm_payload_transaction_instructions_order',
  'invalid_exact_svm_payload_transaction_loaded_accounts_data_size_limit_missing',
  'invalid_exact_svm_payload_transaction_size_exceeded',
  'invalid_exact_svm_payload_transaction_v1_compute_budget_instruction',
  'invalid_exact_svm_payload_transaction_v1_heap_size',
  'invalid_exact_svm_payload_unknown_fifth_instruction',
  'invalid_exact_svm_payload_unknown_fourth_instruction',
  'invalid_exact_svm_payload_unknown_instruction',
  'invalid_exact_svm_payload_unknown_optional_instruction',
  'invalid_exact_svm_payload_unknown_sixth_instruction',
]);

/**
 * What the rail reads on a chain: the builder's reads, always with a recent blockhash, and the
 * payer's USDC. `createChainReader` (`rpc.ts`) is one.
 */
export interface SolanaExactReader extends ExactPaymentReader {
  latestBlockhash: () => Promise<LatestBlockhash>;
  tokenBalance: ChainReader['tokenBalance'];
}

export interface SolanaExactOptions {
  /** The wallet as a kit signer behind the gate; its address is the payer. */
  signer: Pick<SolanaSigner, 'address' | 'bound'>;
  /** One reader for every chain, or the reader for each chain. */
  reader: SolanaExactReader | ((network: Network) => SolanaExactReader);
  /** The chains it pays on: CAIP-2 ids, or the bare `solana` (mainnet). */
  chains: readonly string[];
  /** Where every payment comes from; `own` when absent. */
  source?: ExactSource;
  /** The allowance a payment draws on: required with `source: 'allowance'`, else unread. */
  allowance?: GateAllowance;
  /**
   * How each payment's compute-unit price is set (the policy's `solana.priority_fee`): `auto`, the
   * default, from the fees recent slots saw for the accounts it writes, inside the caps; `fixed` at
   * the floor.
   */
  priorityFee?: PriorityFeeMode;
}

/** One accept the rail could pay (the SDK's `RailOffer`). */
export interface SolanaExactOffer {
  requirements: PaymentRequirements;
  /** USDC units. */
  cost: bigint;
  funded: boolean;
}

/** The rail, of the SDK's `PaymentRail` shape. */
export interface SolanaExactRail {
  readonly id: string;
  readonly payer: string;
  readonly networks: readonly Network[];
  offers(
    accepts: readonly PaymentRequirements[],
    context: { origin: string },
  ): Promise<readonly SolanaExactOffer[]>;
  scheme(
    requirements: PaymentRequirements,
    context: { origin: string; paymentId: string },
  ): SchemeNetworkClient;
  readonly refusedOutright: ReadonlySet<string>;
  settlesUntil(header: string, signedAtSecs: number): number | undefined;
}

export const SOLANA_EXACT_RAIL_ID = 'solana-exact';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON with every object's keys sorted and undefined members left out. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The terms of an accept, for telling one quote from another. */
function quoteKey(requirements: PaymentRequirements): string {
  const { scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra } = requirements;
  return canonical({ scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra });
}

/** The x402 `exact` client rail on Solana for `signer`'s wallet. */
export function solanaExact(options: SolanaExactOptions): SolanaExactRail {
  const { signer } = options;
  const payer: Address = signer.address;
  const networks: Network[] = [];
  for (const chain of options.chains) {
    const resolved = resolveChain(chain);
    if (resolved?.family !== 'solana') {
      throw new TypeError(`solanaExact: ${chain} is not a Solana chain`);
    }
    const id = resolved.id as Network;
    if (!networks.includes(id)) networks.push(id);
  }
  if (networks.length === 0) throw new TypeError('solanaExact: no chain to pay on');
  const source: ExactSource = options.source ?? 'own';
  const { allowance } = options;
  if (source === 'allowance' && allowance === undefined) {
    throw new TypeError("solanaExact: source 'allowance' names no allowance");
  }
  const readerFor = (network: Network): SolanaExactReader =>
    typeof options.reader === 'function' ? options.reader(network) : options.reader;

  /** Why the rail does not pay `requirements`, or null when it does. */
  const problem = (requirements: PaymentRequirements): ExactPaymentError | null => {
    const { network } = requirements;
    if (!networks.includes(network)) {
      return new ExactPaymentError('unsupported_network', `${network} is not one of the rail's`);
    }
    const read = readExactTerms(requirements, payer);
    if (!read.ok) return new ExactPaymentError(read.reason, read.why);
    if (read.terms.mint !== resolveChain(network)?.usdcMint) {
      return new ExactPaymentError(
        'unknown_decimals',
        `${read.terms.mint} is not ${network}'s USDC, the one asset the rail prices`,
      );
    }
    return source === 'allowance' ? allowanceProblem(payer, read.terms, allowance) : null;
  };

  /**
   * The first accept refused for its token program, named by the challenge or read off
   * its mint's owner on the chain (only for the mints that are not the chain's USDC), else null.
   */
  const tokenProgramRefused = async (
    accepts: readonly PaymentRequirements[],
  ): Promise<ExactPaymentError | null> => {
    const named = accepts
      .map((requirements) => problem(requirements))
      .find((refused) => refused?.reason === 'token_program_unsupported');
    if (named !== undefined) return named;
    const mints = new Map<Network, Set<Address>>();
    for (const requirements of accepts) {
      if (!networks.includes(requirements.network)) continue;
      const read = readExactTerms(requirements, payer);
      if (!read.ok || read.terms.mint === resolveChain(requirements.network)?.usdcMint) continue;
      const set = mints.get(requirements.network) ?? new Set<Address>();
      set.add(read.terms.mint);
      mints.set(requirements.network, set);
    }
    for (const [network, set] of mints) {
      const owners = await readerFor(network).accountOwners([...set]);
      for (const mint of set) {
        const refused = mintProgramProblem(mint, owners);
        if (refused !== null) return refused;
      }
    }
    return null;
  };

  const offers = async (
    accepts: readonly PaymentRequirements[],
    _context: { origin: string },
  ): Promise<readonly SolanaExactOffer[]> => {
    const payable = accepts.filter((requirements) => problem(requirements) === null);
    if (payable.length === 0 && accepts.length > 0) {
      const refused = await tokenProgramRefused(accepts);
      if (refused !== null) throw refused;
    }
    const balances = new Map<Network, Promise<bigint>>();
    /** What a payment on `network` can take: the payer's USDC, or the allowance's spendable. */
    const readBalance = async (network: Network): Promise<bigint> => {
      if (source === 'allowance' && allowance !== undefined) {
        const account = address(allowance.token_account);
        const infos = await readerFor(network).accountOwners([account]);
        const standing = allowanceStanding(infos.get(account), allowance, payer);
        return standing.usable ? standing.spendable : 0n;
      }
      const mint = resolveChain(network)?.usdcMint;
      if (mint === null || mint === undefined) throw new TypeError(`${network} has no USDC`);
      const account = await associatedTokenAccount(payer, address(mint));
      return (await readerFor(network).tokenBalance(account)) ?? 0n;
    };
    const balanceOn = (network: Network): Promise<bigint> => {
      let balance = balances.get(network);
      if (balance === undefined) {
        balance = readBalance(network);
        balances.set(network, balance);
      }
      return balance;
    };
    return Promise.all(
      payable.map(async (requirements): Promise<SolanaExactOffer> => {
        const cost = BigInt(requirements.amount);
        const balance = await balanceOn(requirements.network);
        return { requirements, cost, funded: balance >= cost };
      }),
    );
  };

  const scheme = (
    requirements: PaymentRequirements,
    context: { origin: string; paymentId: string },
  ): SchemeNetworkClient => {
    const refused = problem(requirements);
    if (refused !== null) throw refused;
    const bound = quoteKey(requirements);
    const reader = readerFor(requirements.network);
    return {
      scheme: 'exact',
      async createPaymentPayload(
        x402Version: number,
        paymentRequirements: PaymentRequirements,
      ): Promise<PaymentPayloadResult> {
        if (x402Version !== 2) {
          throw new ExactPaymentError(
            'unsupported_x402_version',
            `x402 version ${x402Version}: this scheme pays version 2`,
          );
        }
        if (quoteKey(paymentRequirements) !== bound) {
          throw new ExactPaymentError(
            'not_the_quote',
            'these requirements are not the quote the scheme is bound to: it signs that payment and no other',
          );
        }
        const payment = await buildExactPayment({
          requirements,
          payer,
          reader,
          source,
          ...(allowance === undefined ? {} : { allowance }),
          ...(options.priorityFee === undefined ? {} : { priorityFee: options.priorityFee }),
        });
        const quote: QuoteContext = {
          kind: 'x402',
          origin: context.origin,
          requirement: payment.terms.requirement,
        };
        const [signed] = await signer.bound(quote).signTransactions([payment.transaction]);
        const signature = signed?.[payer];
        if (signature === undefined) {
          throw new Error('the wallet signer answered no signature for its own slot');
        }
        // Every other slot as it came, in its order; only the payer's is filled.
        const signatures: SignaturesMap = { ...payment.transaction.signatures, [payer]: signature };
        const transaction: Transaction = Object.freeze({
          messageBytes: payment.transaction.messageBytes,
          signatures,
        });
        return {
          x402Version: 2,
          payload: { transaction: getBase64EncodedWireTransaction(transaction) },
        };
      },
    };
  };

  const settlesUntil = (header: string, signedAtSecs: number): number | undefined => {
    if (!Number.isSafeInteger(signedAtSecs) || signedAtSecs < 0) return undefined;
    try {
      const { accepted, payload } = decodePaymentSignatureHeader(header);
      if (accepted.scheme !== 'exact' || !networks.includes(accepted.network)) return undefined;
      if (typeof payload.transaction !== 'string') return undefined;
      return signedAtSecs + EXACT_SETTLES_WITHIN_SECS;
    } catch {
      return undefined;
    }
  };

  return Object.freeze({
    id: SOLANA_EXACT_RAIL_ID,
    payer,
    networks: Object.freeze([...networks]),
    offers,
    scheme,
    refusedOutright: SOLANA_EXACT_REFUSED_OUTRIGHT,
    settlesUntil,
  });
}
