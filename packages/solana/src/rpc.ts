import { createHash } from 'node:crypto';
import {
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  createSolanaRpcFromTransport,
  getBase58Encoder,
  getBase64Encoder,
  getTransactionDecoder,
  isAddress,
  isBlockhash,
  isSignature,
  isSolanaError,
  type RpcResponse,
  type RpcTransport,
  type Signature,
  unwrapOption,
} from '@solana/kit';
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  getAddressLookupTableDecoder,
} from '@solana-program/address-lookup-table';
import {
  AccountState,
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { resolveChain, SIGNER_TIMEOUT_MS, transactionErrorName } from './contract.ts';
import type { AddressTableLookup, DecodedTransaction } from './decode/types.ts';
import { decodeWire } from './decode/wire.ts';
import { associatedTokenAccount } from './gate/rules.ts';
import type {
  AccountOwnerInfo,
  AddressHistory,
  ChainReader,
  HistoryTransaction,
  LapseReader,
  SimulatedInnerTransfer,
  SimulatedTokenBalance,
  SimulationResult,
  TokenAccountState,
} from './gate/types.ts';
import { DEFAULT_MAX_PRICE_MICROLAMPORTS } from './x402/verify.ts';

/**
 * `@agentpay/solana/rpc`: the gate's `ChainReader` over kit 8.5.0's Solana RPC.
 *
 * Every method has a deadline (`timeoutMs`, 3 s by default, well inside the caller's
 * `SIGNER_TIMEOUT_MS`) and throws `ChainReadError` on a timeout, a transport failure, an RPC error
 * or an answer it cannot map: the gate answers exit 6 `chain_read_failed`, never an allow. An RPC
 * that refuses this machine's address (HTTP 403) or rate-limits it (HTTP 429, or a node's
 * rate-limit error) is said so, by the RPC's origin only, naming the policy's `rpc` field as the
 * wallet owner's step.
 *
 * `simulate` answers the same `SimulationResult` whether or not the RPC returns the balance arrays
 * (`preBalances`, `postBalances`, `preTokenBalances`, `postTokenBalances`). Mainnet's and devnet's
 * public endpoints returned all four, token rows included, on 2026-11-23 (Agave 4.4.0 and
 * 4.5.0-beta.0); the docs' 3.1.8 example answers a token transfer with them empty. So no list is
 * taken on its word: every simulation also reads every account key's state before (one
 * `getMultipleAccounts`, alongside) and asks its state after (the simulation's `accounts`), and a
 * list those states do not bear out is derived from them (`balancesOf`). What cannot be read stays
 * `malformed`. Every simulation asks for the inner instructions too (`innerInstructions: true`):
 * the SPL Token transfers among them are `innerTransfers` (`innerTransfersOf`), which only a
 * retired wallet's own legs read; an answer without them, or with one that cannot be read, leaves
 * the field out and nothing else of the answer changes.
 */

/** What went wrong reaching the chain. `config` is `rpcUrlFor` finding no URL to use. */
export type ChainReadErrorKind = 'config' | 'timeout' | 'transport' | 'rpc' | 'malformed';

/** The package's one reader error. */
export class ChainReadError extends Error {
  readonly kind: ChainReadErrorKind;
  /** The RPC method, or null for a config error. */
  readonly method: string | null;

  constructor(
    kind: ChainReadErrorKind,
    method: string | null,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ChainReadError';
    this.kind = kind;
    this.method = method;
  }
}

/** The part of `fetch` the reader uses; the real one fits, and so does a test's fake transport. */
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<Pick<Response, 'ok' | 'status' | 'statusText' | 'text'>>;

/**
 * How one JSON-RPC call failed, as a `wallet.op` row's `error_class` names it: `timeout` the
 * reader's deadline aborted it, `transport` the request threw otherwise, `refused` HTTP 403,
 * `rate_limited` HTTP 429 or a node's rate-limit answer, `http` another non-2xx status, `malformed`
 * an answer that is not JSON, `rpc` a JSON-RPC `error` member.
 */
export type RpcErrorClass =
  | 'timeout'
  | 'transport'
  | 'refused'
  | 'rate_limited'
  | 'http'
  | 'rpc'
  | 'malformed';

/** One JSON-RPC call as `onCall` hears of it. */
export interface RpcCall {
  /** The JSON-RPC method asked. */
  method: string;
  /** Milliseconds from the request sent to its answer parsed, or to its failure. */
  ms: number;
  /** Whether the call answered a JSON-RPC result. */
  ok: boolean;
  /** How it failed; absent when `ok`. */
  errorClass?: RpcErrorClass;
}

export interface ChainReaderOptions {
  rpcUrl: string;
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Each reader call's deadline; defaults to 3 000 ms. */
  timeoutMs?: number;
  /**
   * Told of each JSON-RPC call once, when it answers or fails (a reader call may make several). A
   * callback that throws changes nothing: the read answers or fails exactly as without it.
   */
  onCall?: (call: RpcCall) => void;
}

export const DEFAULT_RPC_TIMEOUT_MS = 3_000;
/** `getMultipleAccounts` takes at most this many addresses a request. */
const MAX_ACCOUNTS_PER_REQUEST = 100;

export const MAINNET_RPC_URL = 'https://api.mainnet.solana.com';
export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';

/**
 * The slice of the policy file `rpcUrlFor` and `ownerRpcUrl` read: `solana.rpc[<CAIP-2>]`, the
 * wallet's own endpoint, and `rpc[<CAIP-2>]`, the URLs the owner listed for the chain.
 */
export interface RpcPolicy {
  solana?: { rpc?: Readonly<Record<string, string>> };
  rpc?: Readonly<Record<string, readonly string[]>>;
}

/** The variable that names one RPC for every Solana chain, over the policy's `solana.rpc`. */
export const SOLANA_RPC_ENV = 'AGENTPAY_SOLANA_RPC_URL';

/** The RPC URL `env` names for Solana (`AGENTPAY_SOLANA_RPC_URL`), trimmed; undefined unset. */
export function solanaRpcOverride(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = env[SOLANA_RPC_ENV]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

/**
 * The public endpoint agentpay ships for a Solana chain (CAIP-2 or bare `solana`): mainnet's or
 * devnet's, else undefined. A built-in default, so a caller may always name it.
 */
export function publicRpcUrl(chain: string): string | undefined {
  const resolved = resolveChain(chain);
  if (resolved?.family !== 'solana') return undefined;
  return resolved.cluster === 'mainnet'
    ? MAINNET_RPC_URL
    : resolved.cluster === 'devnet'
      ? DEVNET_RPC_URL
      : undefined;
}

/**
 * The owner's RPC for a Solana chain, the one answer every owner-only read takes:
 * the policy's `solana.rpc[chain]` when set, else the first URL the owner listed under
 * `rpc[chain]`, else the chain's {@link publicRpcUrl}. Undefined for a chain that is not Solana, or
 * one with none of the three.
 */
export function ownerRpcUrl(
  chain: string,
  policy: RpcPolicy | null | undefined,
): string | undefined {
  const resolved = resolveChain(chain);
  if (resolved?.family !== 'solana') return undefined;
  const own = policy?.solana?.rpc?.[resolved.id]?.trim();
  if (own) return own;
  const listed = policy?.rpc?.[resolved.id]?.map((url) => url.trim()).find((url) => url !== '');
  return listed ?? publicRpcUrl(resolved.id);
}

/**
 * The RPC URL for a chain: `AGENTPAY_SOLANA_RPC_URL`, else the owner's RPC ({@link ownerRpcUrl}:
 * the policy's `solana.rpc[chain]`, else the first URL of its `rpc[chain]`, else the public
 * endpoint of mainnet or devnet). Any other chain without a URL, a chain that is not Solana, or a
 * URL that is not http(s) is a `ChainReadError` of kind `config`.
 *
 * Whose environment `env` is decides whether its URL may be used at all: where it
 * is the caller's (the CLI), the wallet takes it only when the owner's policy lists it under `rpc`
 * or it is the chain's {@link publicRpcUrl}, and checks that before it calls this.
 */
export function rpcUrlFor(
  chain: string,
  policy: RpcPolicy | null | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const resolved = resolveChain(chain);
  if (resolved?.family !== 'solana') {
    throw new ChainReadError('config', null, `${chain} is not a Solana chain`);
  }
  const url = solanaRpcOverride(env) || ownerRpcUrl(resolved.id, policy);
  if (!url) {
    throw new ChainReadError(
      'config',
      null,
      `no RPC URL for ${resolved.id}: the policy's solana.rpc and rpc name none for it, and the ` +
        "policy file is the wallet owner's to change",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (cause) {
    throw new ChainReadError('config', null, `the RPC URL for ${resolved.id} is not a URL`, {
      cause,
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ChainReadError('config', null, `the RPC URL for ${resolved.id} is not http(s)`);
  }
  return url;
}

/**
 * An RPC URL as a refusal or `status` names it: its origin, never its path, query or user part
 * (an RPC provider's key rides in one of them).
 */
export function rpcOriginOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'an RPC URL that does not parse';
  }
}

/** JSON-RPC error codes RPC nodes answer a rate limit with. */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([429, -32429]);
const RATE_LIMIT_TEXT = /rate.?limit|too many requests/i;

/** Whether a JSON-RPC answer is a node's rate-limit error (code 429 or -32429, or its words). */
export function isRateLimitAnswer(body: string): boolean {
  if (!body.includes('"error"')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const error = field(parsed, 'error');
  if (!error || typeof error !== 'object') return false;
  const code = field(error, 'code');
  const message = field(error, 'message');
  return (
    (typeof code === 'number' && RATE_LIMIT_CODES.has(code)) ||
    (typeof message === 'string' && RATE_LIMIT_TEXT.test(message))
  );
}

/**
 * An RPC that refused this machine's reads (HTTP 403) or rate-limited them (HTTP 429, or a node's
 * rate-limit error, `status` null), as the `chain_read_failed` a wallet answers:
 * what happened and the wallet owner's step first, the RPC by its origin only.
 */
export function refusedReadError(
  method: string,
  rpcUrl: string,
  how: 'refused' | 'rate-limited',
  status: number | null,
): ChainReadError {
  const answered = status === null ? 'a rate-limit error' : `HTTP ${status}`;
  const why =
    how === 'refused'
      ? 'a public endpoint refuses an address that sends it many requests, without notice'
      : 'the public endpoint allows about 100 requests per 10 s from one address, and a ' +
        'signature takes about three';
  return new ChainReadError(
    'transport',
    method,
    `the RPC at ${rpcOriginOf(rpcUrl)} ${how} this machine's address (${answered} to ${method}): ` +
      "the wallet owner's step is to list an RPC that serves this wallet for the chain in the " +
      "policy's rpc field (solana.rpc, when set, comes first), and the policy file is the wallet " +
      `owner's to change; ${why}`,
  );
}

/** The refused-read error an HTTP status is, or null for any other status. */
export function refusedStatusError(
  method: string,
  rpcUrl: string,
  status: number,
): ChainReadError | null {
  if (status === 403) return refusedReadError(method, rpcUrl, 'refused', status);
  if (status === 429) return refusedReadError(method, rpcUrl, 'rate-limited', status);
  return null;
}

/** The kit RPC over this module's transport. */
type ChainRpc = ReturnType<typeof createSolanaRpcFromTransport<RpcTransport>>;

/** Runs one reader call under its deadline; every failure leaves as a `ChainReadError`. */
type DeadlineCall = <T>(method: string, run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/**
 * The RPC over the given transport and the deadline every call of a reader runs under, shared by
 * `createChainReader`, `createLandingReader` and `createLapseReader`.
 */
function rpcWithDeadline(options: ChainReaderOptions): {
  rpc: ChainRpc;
  call: DeadlineCall;
} {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  if (!(timeoutMs > 0 && timeoutMs <= SIGNER_TIMEOUT_MS)) {
    throw new RangeError(`timeoutMs must be above 0 and at most ${SIGNER_TIMEOUT_MS}`);
  }
  const rpc = createSolanaRpcFromTransport(
    transportOver(options.rpcUrl, options.fetch ?? (globalThis.fetch as FetchLike), options.onCall),
  );

  async function call<T>(method: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new ChainReadError('timeout', method, `${method} did not answer within ${timeoutMs} ms`),
        );
        controller.abort();
      }, timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), deadline]);
    } catch (cause) {
      throw asChainReadError(method, cause);
    } finally {
      clearTimeout(timer);
    }
  }

  return { rpc, call };
}

/** `getSignatureStatuses` takes at most this many signatures a request. */
const MAX_SIGNATURES_PER_REQUEST = 256;

/**
 * The two chain reads that releasing a signed transaction's count takes (once it provably never
 * landed it stops counting against the day cap), beside the gate's `ChainReader`: a real one
 * (`createLandingReader`) asks `getBlockHeight` and `getSignatureStatuses` with
 * `searchTransactionHistory: true`.
 */
export interface LandingReader {
  /**
   * The chain's block height now, at `finalized` unless asked for `processed` (the newest
   * height at signing bounds when the transaction can land; the finalized one says whether
   * that bound has passed).
   */
  blockHeight(commitment?: 'processed' | 'finalized'): Promise<bigint>;
  /** For each signature (base58), whether the chain holds a transaction with it. */
  signaturesFound(signatures: readonly string[]): Promise<readonly boolean[]>;
}

/**
 * The two chain reads that releasing a signed transaction's count takes ({@link LandingReader}):
 * the block height, then whether the chain holds a transaction with each signature. Same transport,
 * deadline and `ChainReadError` as `createChainReader`.
 *
 * The height is read at `finalized` by default: every fork builds on the finalized block, so a
 * blockhash that lapsed by the finalized height cannot land on any of them. At signing it is read at
 * `processed`: the newest height, at or after the block of any blockhash the
 * transaction carries, so that height plus 150 bounds when it can land. The statuses are searched with
 * `searchTransactionHistory: true` at every commitment, so a transaction even only processed counts
 * as found, and one that landed and failed is found too (it paid its fee). Read the height first:
 * a signature found missing after it was already past landing.
 */
export function createLandingReader(options: ChainReaderOptions): LandingReader {
  const { rpc, call } = rpcWithDeadline(options);
  return {
    blockHeight(commitment = 'finalized') {
      const method = 'getBlockHeight';
      return call(method, async (signal) => {
        const answer: unknown = await rpc
          .getBlockHeight({ commitment })
          .send({ abortSignal: signal });
        return integer(method, answer, 'the block height');
      });
    },

    signaturesFound(signatures) {
      const method = 'getSignatureStatuses';
      return call(method, async (signal) => {
        const checked = signatures.map((signature, i) => {
          if (!isSignature(signature)) {
            throw new ChainReadError(
              'malformed',
              method,
              `${method}: entry ${i} is not a base58 signature`,
            );
          }
          return signature;
        });
        const chunks: Signature[][] = [];
        for (let i = 0; i < checked.length; i += MAX_SIGNATURES_PER_REQUEST) {
          chunks.push(checked.slice(i, i + MAX_SIGNATURES_PER_REQUEST));
        }
        const answers = await Promise.all(
          chunks.map((chunk) =>
            rpc
              .getSignatureStatuses(chunk, { searchTransactionHistory: true })
              .send({ abortSignal: signal }),
          ),
        );
        return answers.flatMap((answer, i) => {
          const value: unknown = answer.value;
          if (!Array.isArray(value) || value.length !== chunks[i]?.length) {
            throw malformed(method, 'the answer does not list one status per signature');
          }
          return value.map((status: unknown) => {
            if (status === null) return false;
            if (typeof status !== 'object') throw malformed(method, 'a status is not an object');
            return true;
          });
        });
      });
    },
  };
}

/** `getSignaturesForAddress` answers at most this many signatures a page (its `limit`'s top). */
const SIGNATURES_PER_PAGE = 1_000;
/** Pages of an address's history `history` reads before it counts the history as cut short. */
export const DEFAULT_HISTORY_PAGES = 3;
/** Transactions from the slot on `history` fetches before it counts the history as cut short. */
export const DEFAULT_HISTORY_CANDIDATES = 20;
/** Candidate transactions fetched at once. */
const CANDIDATES_AT_ONCE = 5;

export interface LapseReaderOptions extends ChainReaderOptions {
  /** Pages of history read before it is cut short; default {@link DEFAULT_HISTORY_PAGES}. */
  historyPages?: number;
  /** Signatures asked a page, 1 to 1 000; default 1 000. */
  pageSize?: number;
  /**
   * Transactions from the slot on fetched before the history is cut short; default
   * {@link DEFAULT_HISTORY_CANDIDATES}.
   */
  historyCandidates?: number;
}

/**
 * The reads that releasing a sponsored transaction's count takes ({@link LapseReader}), all at
 * `finalized` but the signing height, over the same transport and `ChainReadError` as `createChainReader`. Each method
 * runs under one deadline (`timeoutMs`), `history`'s pages and fetches included.
 *
 * - `finalizedSlot`: `getSlot`.
 * - `blockHeight`: `getBlockHeight` at the commitment asked (`processed` at signing, `finalized`
 *   when a release asks whether a spend's bound has passed).
 * - `blockhashValidAtFinalized`: `isBlockhashValid`.
 * - `history`: `getSignaturesForAddress` (newest first, paged by `before`) until an entry below the
 *   slot, then `getTransaction` (`base64`, `maxSupportedTransactionVersion` 0) of each entry from
 *   the slot on, its message bytes hashed whatever order its signatures are in. A history that
 *   runs out before the slot is complete only when the RPC's ledger reaches back to it
 *   (`getFirstAvailableBlock`). Past the page limit, or past the candidate limit, it answers
 *   `complete: false` with no transactions. A candidate the RPC does not answer, or answers with
 *   bytes that do not decode, is a `ChainReadError`.
 */
export function createLapseReader(options: LapseReaderOptions): LapseReader {
  const { rpc, call } = rpcWithDeadline(options);
  const pages = options.historyPages ?? DEFAULT_HISTORY_PAGES;
  const pageSize = options.pageSize ?? SIGNATURES_PER_PAGE;
  const most = options.historyCandidates ?? DEFAULT_HISTORY_CANDIDATES;
  if (!(Number.isSafeInteger(pages) && pages >= 1)) {
    throw new RangeError('historyPages must be a whole number of pages, at least 1');
  }
  if (!(Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= SIGNATURES_PER_PAGE)) {
    throw new RangeError(`pageSize must be a whole number from 1 to ${SIGNATURES_PER_PAGE}`);
  }
  if (!(Number.isSafeInteger(most) && most >= 0)) {
    throw new RangeError('historyCandidates must be a whole number');
  }

  /** One candidate's message hash, from its base64 wire. */
  async function messageHashOf(signature: Signature, signal: AbortSignal): Promise<string> {
    const method = 'getTransaction';
    const answer: unknown = await within(
      method,
      rpc
        .getTransaction(signature, {
          commitment: 'finalized',
          encoding: 'base64',
          maxSupportedTransactionVersion: 0,
        })
        .send({ abortSignal: signal }),
    );
    if (answer === null || answer === undefined) {
      throw malformed(
        method,
        `transaction ${signature} is in the history but could not be fetched`,
      );
    }
    const bytes = base64Data(field(answer, 'transaction'));
    if (!bytes) throw malformed(method, `transaction ${signature} carries no base64 wire`);
    let messageBytes: Uint8Array;
    try {
      messageBytes = new Uint8Array(getTransactionDecoder().decode(bytes).messageBytes);
    } catch (cause) {
      throw new ChainReadError(
        'malformed',
        method,
        `${method}: transaction ${signature} does not decode`,
        { cause },
      );
    }
    return createHash('sha256').update(messageBytes).digest('hex');
  }

  return {
    finalizedSlot() {
      const method = 'getSlot';
      return call(method, async (signal) => {
        const answer: unknown = await rpc
          .getSlot({ commitment: 'finalized' })
          .send({ abortSignal: signal });
        return integer(method, answer, 'the slot');
      });
    },

    blockHeight(commitment) {
      const method = 'getBlockHeight';
      return call(method, async (signal) => {
        const answer: unknown = await rpc
          .getBlockHeight({ commitment })
          .send({ abortSignal: signal });
        return integer(method, answer, 'the block height');
      });
    },

    blockhashValidAtFinalized(blockhash) {
      const method = 'isBlockhashValid';
      return call(method, async (signal) => {
        if (!isBlockhash(blockhash)) throw malformed(method, 'the blockhash asked is not one');
        const answer = await rpc
          .isBlockhashValid(blockhash, { commitment: 'finalized' })
          .send({ abortSignal: signal });
        const value: unknown = answer.value;
        if (typeof value !== 'boolean') throw malformed(method, 'the answer is not a boolean');
        return value;
      });
    },

    history(owner, fromSlot) {
      const method = 'getSignaturesForAddress';
      return call(method, async (signal): Promise<AddressHistory> => {
        if (!isAddress(owner)) throw malformed(method, 'the address asked is not one');
        const candidates: { signature: Signature; slot: bigint }[] = [];
        let before: Signature | undefined;
        let newest: bigint | undefined;
        let below = false;
        let ranOut = false;
        for (let page = 0; page < pages && !below && !ranOut; page++) {
          const answer: unknown = await rpc
            .getSignaturesForAddress(owner, {
              commitment: 'finalized',
              limit: pageSize,
              ...(before === undefined ? {} : { before }),
            })
            .send({ abortSignal: signal });
          if (!Array.isArray(answer)) throw malformed(method, 'the answer is not a list');
          for (const entry of answer) {
            const signature = field(entry, 'signature');
            if (typeof signature !== 'string' || !isSignature(signature)) {
              throw malformed(method, 'an entry names no signature');
            }
            const slot = integer(method, field(entry, 'slot'), 'a slot');
            if (newest !== undefined && slot > newest) {
              throw malformed(method, 'the history is not newest first');
            }
            newest = slot;
            before = signature;
            if (slot < fromSlot) {
              below = true;
              break;
            }
            candidates.push({ signature, slot });
          }
          if (answer.length < pageSize) ranOut = true;
        }
        let complete = below;
        if (!below && ranOut) {
          // No entry below the slot: all of it only if the RPC's ledger reaches back that far.
          const first: unknown = await within(
            'getFirstAvailableBlock',
            rpc.getFirstAvailableBlock().send({ abortSignal: signal }),
          );
          complete =
            integer('getFirstAvailableBlock', first, 'the first available block') <= fromSlot;
        }
        if (!complete || candidates.length > most) return { transactions: [], complete: false };
        const transactions: HistoryTransaction[] = [];
        for (let i = 0; i < candidates.length; i += CANDIDATES_AT_ONCE) {
          const chunk = candidates.slice(i, i + CANDIDATES_AT_ONCE);
          const hashes = await Promise.all(
            chunk.map((candidate) => messageHashOf(candidate.signature, signal)),
          );
          chunk.forEach((candidate, j) => {
            transactions.push({ ...candidate, messageSha256: hashes[j] as string });
          });
        }
        return { transactions, complete: true };
      });
    },
  };
}

/** What a Solana wallet holds: lamports, and USDC base units where the chain's mint is known. */
export interface WalletBalances {
  lamports: bigint;
  /** 0 when its USDC token account does not exist; null when the chain has no known USDC mint. */
  usdc: bigint | null;
}

/**
 * A wallet's SOL and USDC through a `ChainReader`: `balance` of the wallet, and `tokenBalance` of
 * its associated token account for `usdcMint` (Token program), derived locally. The two reads run
 * together; either one's `ChainReadError` is the answer's.
 */
export async function walletBalances(
  reader: Pick<ChainReader, 'balance' | 'tokenBalance'>,
  owner: string,
  usdcMint: string | null,
): Promise<WalletBalances> {
  if (!isAddress(owner)) {
    throw new ChainReadError('config', null, `${owner} is not a Solana address`);
  }
  if (usdcMint !== null && !isAddress(usdcMint)) {
    throw new ChainReadError('config', null, `${usdcMint} is not a mint address`);
  }
  const [lamports, usdc] = await Promise.all([
    reader.balance(owner),
    usdcMint === null
      ? Promise.resolve(null)
      : associatedTokenAccount(owner, usdcMint).then(async (ata) => {
          return (await reader.tokenBalance(ata)) ?? 0n;
        }),
  ]);
  return { lamports, usdc };
}

/** A recent blockhash and the last block height at which a transaction using it can land. */
export interface LatestBlockhash {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

/** `getRecentPrioritizationFees` takes at most this many addresses. */
export const MAX_PRIORITIZATION_FEE_ACCOUNTS = 128;

// ---------------------------------------------------------------------------------------------
// The priority fee a payment the wallet builds sets

/**
 * How a payment's compute-unit price is set (the policy's `solana.priority_fee`): `auto` from the
 * fees recent slots saw for the accounts it writes, inside the caps ({@link priorityFeePrice});
 * `fixed` at the floor, 1 micro-lamport.
 */
export const PRIORITY_FEE_MODES = ['auto', 'fixed'] as const;
export type PriorityFeeMode = (typeof PRIORITY_FEE_MODES)[number];
/** The least price, micro-lamports a compute unit: the reference x402 client's fixed one. */
export const PRIORITY_FEE_FLOOR_MICROLAMPORTS = 1n;
/** The price cap when the payee or the relay states none. */
export const DEFAULT_PRIORITY_FEE_CAP_MICROLAMPORTS = 10_000n;
/** The x402 verifier's cap on the price (the spec's Path 1; `x402/verify.ts`'s default). */
export const VERIFIER_PRIORITY_FEE_CAP_MICROLAMPORTS: bigint = BigInt(
  DEFAULT_MAX_PRICE_MICROLAMPORTS,
);
/** The percentile of the recent non-zero fees an `auto` price is set at. */
export const PRIORITY_FEE_PERCENTILE = 75;
/** The most the whole priority fee may be of the amount paid, in basis points: 1%. */
export const PRIORITY_FEE_MAX_BPS = 100n;
const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;

/** What bounds a payment's compute-unit price. */
export interface PriorityFeeBounds {
  /** The transaction's compute unit limit. */
  computeUnitLimit: number;
  /** The base units the payment moves, splits and a relay's fee leg included. */
  amount: bigint;
  /** The payee's or the relay's stated cap on the price; default 10 000. */
  statedCap?: bigint;
  /**
   * The most lamports the whole priority fee may take, beside the caps on the price: what is left
   * of a self-paid send's fee allowance once its signature is paid.
   */
  maxFeeLamports?: bigint;
}

/**
 * The `p`th percentile (nearest rank) of the non-zero fees, or null when every slot saw none: most
 * slots answer 0 for a quiet account, which says nothing of the price a busy slot takes.
 */
export function nonZeroPercentile(fees: readonly bigint[], p: number): bigint | null {
  const seen = fees.filter((fee) => fee > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (seen.length === 0) return null;
  const rank = Math.min(seen.length, Math.max(1, Math.ceil((p / 100) * seen.length)));
  return seen[rank - 1] ?? null;
}

/**
 * The compute-unit price of an `auto` payment: the 75th percentile of the
 * non-zero `fees` recent slots saw (the floor, 1, when none is; `null`, a fee read that failed, is
 * the floor too), clamped to the smallest of the stated cap (default 10 000), the verifier's
 * (5 000 000), the price at which the whole priority fee is 1% of the amount, and the lamports
 * `maxFeeLamports` leaves. Never below the floor: a cap under 1 micro-lamport still pays 1.
 *
 * The 1% counts the fee's lamports against the amount's base units one for one, with no price
 * read: a lamport is worth less than a USDC base unit while SOL is under 1 000 USDC, so the fee is
 * then under 1% of the amount in value too.
 */
export function priorityFeePrice(
  fees: readonly bigint[] | null,
  bounds: PriorityFeeBounds,
): bigint {
  const floor = PRIORITY_FEE_FLOOR_MICROLAMPORTS;
  const seen = fees === null ? null : nonZeroPercentile(fees, PRIORITY_FEE_PERCENTILE);
  const wanted = seen === null || seen < floor ? floor : seen;
  const units = BigInt(bounds.computeUnitLimit);
  if (units <= 0n) return floor;
  const caps = [
    bounds.statedCap ?? DEFAULT_PRIORITY_FEE_CAP_MICROLAMPORTS,
    VERIFIER_PRIORITY_FEE_CAP_MICROLAMPORTS,
    (bounds.amount * PRIORITY_FEE_MAX_BPS * MICRO_LAMPORTS_PER_LAMPORT) / (10_000n * units),
  ];
  if (bounds.maxFeeLamports !== undefined) {
    caps.push((bounds.maxFeeLamports * MICRO_LAMPORTS_PER_LAMPORT) / units);
  }
  let price = wanted;
  for (const cap of caps) if (cap < price) price = cap;
  // biome-ignore lint/complexity/useMathMinMax: these are bigints, and Math.max throws on a bigint.
  return price < floor ? floor : price;
}

/**
 * The recent fees for `writable` through `reader`, or null when the reader cannot ask or the read
 * fails: a fee read never refuses a payment, it only leaves the price at the floor.
 */
export async function readPriorityFees(
  reader: {
    recentPrioritizationFees?: (writable: readonly Address[]) => Promise<readonly bigint[]>;
  },
  writable: readonly Address[],
): Promise<readonly bigint[] | null> {
  if (reader.recentPrioritizationFees === undefined) return null;
  try {
    return await reader.recentPrioritizationFees([...new Set(writable)]);
  } catch {
    return null;
  }
}

/**
 * The gate's `ChainReader`, plus the reads a payer building its own transaction makes: a recent
 * blockhash (the x402 `exact` builder's lifetime when a challenge carries no
 * `extra.recentBlockhash`), and the recent prioritization fees of the accounts it writes.
 */
export interface SolanaChainReader extends ChainReader {
  latestBlockhash(): Promise<LatestBlockhash>;
  recentPrioritizationFees(writable: readonly Address[]): Promise<readonly bigint[]>;
}

/**
 * A `ChainReader` over the Solana RPC at `rpcUrl`, at kit's default commitment (`confirmed`).
 * `rentExemptLamports` is read once per byte count for the reader's life (a cluster's rent changes
 * only by a feature activation); a failed read is not kept.
 */
export function createChainReader(options: ChainReaderOptions): SolanaChainReader {
  const { rpc, call } = rpcWithDeadline(options);
  const rents = new Map<number, Promise<bigint>>();

  async function multipleAccounts(
    method: string,
    addresses: readonly Address[],
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const chunks: Address[][] = [];
    for (let i = 0; i < addresses.length; i += MAX_ACCOUNTS_PER_REQUEST) {
      chunks.push(addresses.slice(i, i + MAX_ACCOUNTS_PER_REQUEST));
    }
    const answers = await Promise.all(
      chunks.map((chunk) =>
        rpc.getMultipleAccounts(chunk, { encoding: 'jsonParsed' }).send({ abortSignal: signal }),
      ),
    );
    const accounts = answers.flatMap((answer, i) => {
      const value: unknown = answer.value;
      if (!Array.isArray(value) || value.length !== chunks[i]?.length) {
        throw malformed(method, 'the answer does not list one entry per address');
      }
      return value as unknown[];
    });
    return accounts;
  }

  /**
   * One `simulateTransaction`, its answer's `value`, with the post-states of `keys` asked. The
   * RPC refuses more addresses than the message has account keys ("Too many accounts provided;
   * max N"), so exactly the keys are asked.
   */
  async function simulateKeys(
    wireBase64: string,
    keys: readonly Address[],
    signal: AbortSignal,
  ): Promise<unknown> {
    const method = 'simulateTransaction';
    const answer = await within(
      method,
      rpc
        .simulateTransaction(wireBase64 as Base64EncodedWireTransaction, {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: false,
          innerInstructions: true,
          accounts: { addresses: [...keys], encoding: 'jsonParsed' },
        })
        .send({ abortSignal: signal }),
    );
    const value: unknown = answer.value;
    if (!value || typeof value !== 'object') throw malformed(method, 'the answer has no value');
    return value;
  }

  /**
   * Every account the message names, in account-key order: static, then loaded writable, then
   * loaded read-only, the loaded ones read from the message's lookup tables.
   */
  async function accountKeys(shape: KeyShape, signal: AbortSignal): Promise<AccountKeys> {
    if (shape.lookups.length === 0) {
      return { all: [...shape.statics], loaded: null };
    }
    const method = 'getMultipleAccounts';
    const lookups = shape.lookups;
    const tables = [...new Set(lookups.map((lookup) => lookup.table))];
    const accounts = await within(method, multipleAccounts(method, tables, signal));
    const byTable = new Map(
      tables.map((table, i) => [table, lookupTableAddresses(method, accounts[i])]),
    );
    const pick = (lookup: AddressTableLookup, index: number): Address => {
      const address = byTable.get(lookup.table)?.[index];
      if (address === undefined) {
        throw malformed(method, `lookup table ${lookup.table} holds no entry ${index}`);
      }
      return address;
    };
    const writable = lookups.flatMap((l) => l.writableIndexes.map((i) => pick(l, i)));
    const readonly = lookups.flatMap((l) => l.readonlyIndexes.map((i) => pick(l, i)));
    const all = [...shape.statics, ...writable, ...readonly];
    if (new Set(all).size !== all.length) {
      throw malformed('simulateTransaction', 'the message names an account twice');
    }
    return { all, loaded: { writable, readonly } };
  }

  return {
    lookupTables(tables) {
      const method = 'getMultipleAccounts';
      return call(method, async (signal) => {
        const accounts = await multipleAccounts(method, tables, signal);
        const out: Record<Address, Address[]> = {};
        tables.forEach((table, i) => {
          const addresses = lookupTableAddresses(method, accounts[i]);
          if (addresses) out[table] = addresses;
        });
        return out;
      });
    },

    accountOwners(addresses) {
      const method = 'getMultipleAccounts';
      return call(method, async (signal) => {
        const accounts = await multipleAccounts(method, addresses, signal);
        const out = new Map<Address, AccountOwnerInfo | null>();
        addresses.forEach((address, i) => {
          out.set(address, ownerInfo(method, accounts[i]));
        });
        return out;
      });
    },

    simulate(wireBase64, addresses) {
      const method = 'simulateTransaction';
      return call(method, async (signal): Promise<SimulationResult> => {
        const keys = await accountKeys(keyShapeOf(wireBase64), signal);
        const extra = [...new Set(addresses.filter((a) => !keys.all.includes(a)))];
        const preMethod = 'getMultipleAccounts';
        const [preStates, value] = await Promise.all([
          within(preMethod, multipleAccounts(preMethod, [...keys.all, ...extra], signal)),
          simulateKeys(wireBase64, keys.all, signal),
        ]);
        const failed = failedSimulation(value);
        if (failed) return failed;
        assertLoadedAddresses(value, keys);
        const states: AccountStates = {
          pre: preStates.slice(0, keys.all.length),
          post: accountList(method, value, keys.all.length),
        };
        const extraStates = preStates.slice(keys.all.length);
        return {
          ok: true,
          unitsConsumed: unitsOf(method, value),
          ...balancesOf(value, states),
          postAccounts: addresses.map((a) => {
            const key = keys.all.indexOf(a);
            return key >= 0
              ? ownerInfo(method, states.post[key])
              : ownerInfo(preMethod, extraStates[extra.indexOf(a)]);
          }),
          logs: logsOf(value),
          ...innerTransfersField(value, keys.all),
        };
      });
    },

    isBlockhashValid(blockhash) {
      const method = 'isBlockhashValid';
      return call(method, async (signal) => {
        const answer = await rpc
          .isBlockhashValid(blockhash as Blockhash)
          .send({ abortSignal: signal });
        const value: unknown = answer.value;
        if (typeof value !== 'boolean') throw malformed(method, 'the answer is not a boolean');
        return value;
      });
    },

    latestBlockhash() {
      const method = 'getLatestBlockhash';
      return call(method, async (signal) => {
        const answer = await rpc
          .getLatestBlockhash({ commitment: 'confirmed' })
          .send({ abortSignal: signal });
        const value: unknown = answer.value;
        const blockhash = field(value, 'blockhash');
        if (typeof blockhash !== 'string' || !isBlockhash(blockhash)) {
          throw malformed(method, 'the blockhash is not one');
        }
        return {
          blockhash,
          lastValidBlockHeight: integer(
            method,
            field(value, 'lastValidBlockHeight'),
            'the last valid block height',
          ),
        };
      });
    },

    recentPrioritizationFees(writable) {
      const method = 'getRecentPrioritizationFees';
      return call(method, async (signal) => {
        if (writable.length > MAX_PRIORITIZATION_FEE_ACCOUNTS) {
          throw malformed(method, `at most ${MAX_PRIORITIZATION_FEE_ACCOUNTS} accounts are asked`);
        }
        const answer: unknown = await rpc
          .getRecentPrioritizationFees([...writable])
          .send({ abortSignal: signal });
        if (!Array.isArray(answer)) throw malformed(method, 'the answer is not a list');
        return answer.map((entry) =>
          integer(method, field(entry, 'prioritizationFee'), 'a prioritization fee'),
        );
      });
    },

    balance(address) {
      const method = 'getBalance';
      return call(method, async (signal) => {
        const answer = await rpc.getBalance(address).send({ abortSignal: signal });
        return integer(method, answer.value, 'lamports');
      });
    },

    tokenBalance(tokenAccount) {
      const method = 'getTokenAccountBalance';
      return call(method, async (signal) => {
        try {
          const answer = await rpc
            .getTokenAccountBalance(tokenAccount)
            .send({ abortSignal: signal });
          return integer(method, field(answer.value, 'amount'), 'amount');
        } catch (cause) {
          if (isMissingAccount(cause)) return null;
          throw cause;
        }
      });
    },

    rentExemptLamports(bytes) {
      const method = 'getMinimumBalanceForRentExemption';
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        return Promise.reject(
          new ChainReadError('malformed', method, `${method}: ${bytes} is not a byte count`),
        );
      }
      const cached = rents.get(bytes);
      if (cached !== undefined) return cached;
      const read = call(method, async (signal) => {
        const answer: unknown = await rpc
          .getMinimumBalanceForRentExemption(BigInt(bytes))
          .send({ abortSignal: signal });
        return integer(method, answer, 'the rent-exempt minimum');
      });
      rents.set(bytes, read);
      // A failed read is not kept: the next ask reads again.
      read.catch(() => {
        if (rents.get(bytes) === read) rents.delete(bytes);
      });
      return read;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The transport: JSON-RPC over the given fetch, with kit's big-integer JSON

/**
 * kit's own HTTP transport always uses the global `fetch`, so this one is kit's shape over the
 * injected one. Integers in an answer are read as bigints and bigints in a request are written as
 * JSON numbers, as kit's `parseJsonWithBigInts` and `stringifyJsonWithBigInts` do.
 *
 * With `onCall`, each JSON-RPC call is timed from its request sent to its answer parsed and told
 * once ({@link RpcCall}); the deadline's abort tells it `timeout` at once, whether or not the
 * request ever settles. What the transport answers or throws does not depend on `onCall`.
 */
function transportOver(
  url: string,
  fetchImpl: FetchLike,
  onCall?: (call: RpcCall) => void,
): RpcTransport {
  return async <TResponse>({
    payload,
    signal,
  }: {
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<RpcResponse<TResponse>> => {
    const method = methodOf(payload);
    const call = onCall === undefined ? undefined : timeCall(method, signal, onCall);
    /** A throw's class: the deadline's abort, or any other failure to reach the RPC. */
    const thrown = (): RpcErrorClass => (signal?.aborted ? 'timeout' : 'transport');
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json; charset=utf-8' },
        body: stringifyWithBigInts(payload),
        signal: signal ?? new AbortController().signal,
      });
    } catch (cause) {
      call?.end(thrown());
      throw new ChainReadError('transport', method, `${method}: the RPC could not be reached`, {
        cause,
      });
    }
    const refused = refusedStatusError(method, url, response.status);
    if (refused !== null) {
      call?.end(response.status === 403 ? 'refused' : 'rate_limited');
      throw refused;
    }
    if (!response.ok) {
      call?.end('http');
      // The status alone: its reason phrase is the answering host's to choose.
      throw new ChainReadError(
        'transport',
        method,
        `${method}: the RPC answered HTTP ${response.status}`,
      );
    }
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      call?.end(thrown());
      throw cause;
    }
    if (isRateLimitAnswer(text)) {
      call?.end('rate_limited');
      throw refusedReadError(method, url, 'rate-limited', null);
    }
    let answer: unknown;
    try {
      answer = parseWithBigInts(text);
    } catch (cause) {
      call?.end('malformed');
      throw new ChainReadError('malformed', method, `${method}: the RPC's answer is not JSON`, {
        cause,
      });
    }
    call?.end(
      answer === null || typeof answer !== 'object'
        ? 'malformed'
        : 'error' in answer
          ? 'rpc'
          : undefined,
    );
    // An error answer leaves here, named by its code: kit would build its own error from it,
    // with the node's words (and its data) in the message.
    if (answer !== null && typeof answer === 'object' && 'error' in answer) {
      throw new RpcErrorAnswer(method, answer.error);
    }
    return answer as RpcResponse<TResponse>;
  };
}

/**
 * A JSON-RPC `error` member as the reader's error, in {@link rpcRefusalWords}: the method, a fixed
 * phrase for its numeric code, the code. The node's message is read for one thing only, whether
 * it is `getTokenAccountBalance`'s answer for an account that does not exist (invalid params,
 * "could not find account"), which a token balance reads as none.
 */
class RpcErrorAnswer extends ChainReadError {
  readonly missingAccount: boolean;

  constructor(method: string, error: unknown) {
    const code = field(error, 'code');
    const data = field(error, 'data');
    super('rpc', method, rpcRefusalWords(method, code, field(data, 'err')));
    const message = field(error, 'message');
    this.missingAccount =
      (code === -32602 || code === -32602n) &&
      typeof message === 'string' &&
      /could not find account/i.test(message);
  }
}

/**
 * One JSON-RPC call's clock: `end` tells `onCall` the call's method, its milliseconds so far and
 * its class (none when it answered a result), once; an abort of `signal` ends it as `timeout`.
 * Whatever `onCall` throws, or a promise it returns rejects with, is dropped.
 */
function timeCall(
  method: string,
  signal: AbortSignal | undefined,
  onCall: (call: RpcCall) => void,
): { end(errorClass?: RpcErrorClass): void } {
  const started = performance.now();
  let ended = false;
  const onAbort = (): void => end('timeout');
  function end(errorClass?: RpcErrorClass): void {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', onAbort);
    const call: RpcCall = {
      method,
      ms: performance.now() - started,
      ok: errorClass === undefined,
      ...(errorClass === undefined ? {} : { errorClass }),
    };
    try {
      const returned: unknown = onCall(call);
      if (returned instanceof Promise) returned.catch(() => {});
    } catch {
      // A listener's failure is never the read's.
    }
  }
  if (signal?.aborted === false) signal.addEventListener('abort', onAbort, { once: true });
  return { end };
}

function methodOf(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'method' in payload) {
    return String(payload.method);
  }
  return 'rpc';
}

const INTEGER = /^-?\d+$/;

function parseWithBigInts(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    return typeof value === 'number' && source !== undefined && INTEGER.test(source)
      ? BigInt(source)
      : value;
  });
}

/** `JSON.rawJSON` (Node 21+) is not in the es2024 lib this repo compiles against. */
const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

function stringifyWithBigInts(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? rawJSON(v.toString()) : v,
  );
}

// ---------------------------------------------------------------------------------------------
// Mapping answers

/**
 * The JSON-RPC error codes a Solana node answers, each by a fixed phrase: what the code means,
 * never the words the node sent with it.
 */
const RPC_ERROR_PHRASES: ReadonlyMap<number, string> = new Map([
  [-32700, 'The server could not parse the request'],
  [-32600, 'The request is not a valid JSON-RPC request'],
  [-32601, 'The method does not exist or is not served'],
  [-32602, 'Invalid method parameters'],
  [-32603, 'Internal JSON-RPC error'],
  [-32001, 'The block was cleaned up'],
  [-32002, 'Transaction simulation failed'],
  [-32003, 'Transaction signature verification failure'],
  [-32004, 'The block is not available'],
  [-32005, 'Node is unhealthy'],
  [-32006, 'Transaction precompile verification failure'],
  [-32007, 'The slot was skipped'],
  [-32008, 'No snapshot'],
  [-32009, 'The slot was skipped in long-term storage'],
  [-32010, 'The key is excluded from the secondary index'],
  [-32011, 'Transaction history is not available from this node'],
  [-32012, 'Scan error'],
  [-32013, 'Transaction signature length mismatch'],
  [-32014, 'The block status is not available yet'],
  [-32015, 'Unsupported transaction version'],
  [-32016, 'Minimum context slot has not been reached'],
  [-32017, 'Epoch rewards period still active'],
  [-32018, 'The slot is not the epoch boundary'],
  [-32019, 'Long-term storage is unreachable'],
]);

/**
 * A JSON-RPC error answer in the wallet's words: the method, a fixed phrase for the numeric code
 * and the code itself (a transaction error's variant too, from a preflight's `data.err`), e.g.
 * `getBalance: the RPC refused: Node is unhealthy (JSON-RPC error -32005)`. The message the node
 * sent is never repeated: whoever answers at the RPC's address chooses it.
 */
export function rpcRefusalWords(method: string, code: unknown, err?: unknown): string {
  const n = typeof code === 'bigint' ? Number(code) : code;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    return `${method}: the RPC refused: an error with no numeric code`;
  }
  const phrase = RPC_ERROR_PHRASES.get(n) ?? 'An unlisted error';
  const variant = err === undefined || err === null ? '' : `, ${transactionErrorName(err)}`;
  return `${method}: the RPC refused: ${phrase} (JSON-RPC error ${n}${variant})`;
}

/**
 * Any failure inside a reader call as a `ChainReadError`. An error answer already is one (the
 * transport's {@link RpcErrorAnswer}). A kit `SolanaError` here is kit refusing what the RPC
 * answered, named by its code alone: kit writes values it was handed into its message. A local
 * error keeps its own text.
 */
function asChainReadError(method: string, cause: unknown): ChainReadError {
  if (cause instanceof ChainReadError) return cause;
  if (isSolanaError(cause)) {
    return new ChainReadError(
      'malformed',
      method,
      `${method}: the RPC's answer did not pass the client library's checks (Solana error ${cause.context.__code})`,
      { cause },
    );
  }
  return new ChainReadError('transport', method, `${method}: ${String(cause)}`, { cause });
}

/** A request made inside another method's call, its failures named after its own method. */
async function within<T>(method: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (cause) {
    throw asChainReadError(method, cause);
  }
}

/** `getTokenAccountBalance` on an account that does not exist answers invalid params. */
function isMissingAccount(cause: unknown): boolean {
  return cause instanceof RpcErrorAnswer && cause.missingAccount;
}

function malformed(method: string, why: string): ChainReadError {
  return new ChainReadError('malformed', method, `${method}: ${why}`);
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function integer(method: string, value: unknown, what: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && INTEGER.test(value)) return BigInt(value);
  throw malformed(method, `${what} is not an integer`);
}

function address(method: string, value: unknown, what: string): Address {
  if (typeof value === 'string' && isAddress(value)) return value;
  throw malformed(method, `${what} is not an address`);
}

function optionalAddress(method: string, value: unknown, what: string): Address | null {
  return value === undefined || value === null ? null : address(method, value, what);
}

/** An account's raw bytes, when the RPC answered `[base64, 'base64']` (it could not parse it). */
function base64Data(data: unknown): Uint8Array | null {
  if (Array.isArray(data) && data[1] === 'base64' && typeof data[0] === 'string') {
    return new Uint8Array(getBase64Encoder().encode(data[0]));
  }
  return null;
}

function parsedData(data: unknown): { program: unknown; type: unknown; info: unknown } | null {
  const parsed = field(data, 'parsed');
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    program: field(data, 'program'),
    type: field(parsed, 'type'),
    info: field(parsed, 'info'),
  };
}

/** A lookup table's addresses in table order, or null when the account is not a lookup table. */
function lookupTableAddresses(method: string, account: unknown): Address[] | null {
  if (account === null || account === undefined) return null;
  if (field(account, 'owner') !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS) return null;
  const data = field(account, 'data');
  const parsed = parsedData(data);
  if (parsed) {
    if (parsed.type !== 'lookupTable') return null;
    const addresses = field(parsed.info, 'addresses');
    if (!Array.isArray(addresses)) throw malformed(method, 'a lookup table lists no addresses');
    return addresses.map((a, i) => address(method, a, `lookup table entry ${i}`));
  }
  const raw = base64Data(data);
  if (!raw) throw malformed(method, 'a lookup table account carries no data it can read');
  try {
    return [...getAddressLookupTableDecoder().decode(raw).addresses];
  } catch (cause) {
    throw new ChainReadError('malformed', method, `${method}: a lookup table does not decode`, {
      cause,
    });
  }
}

/** An account's owner program and lamports, with its token state when it is a Token account. */
function ownerInfo(method: string, account: unknown): AccountOwnerInfo | null {
  if (account === null || account === undefined) return null;
  const programOwner = address(method, field(account, 'owner'), 'an account owner');
  const lamports = integer(method, field(account, 'lamports'), 'lamports');
  const info: AccountOwnerInfo = { programOwner, lamports };
  if (programOwner === TOKEN_PROGRAM_ADDRESS) {
    const token = tokenState(method, field(account, 'data'));
    if (token) info.token = token;
  }
  return info;
}

function tokenState(method: string, data: unknown): TokenAccountState | null {
  const parsed = parsedData(data);
  if (parsed) {
    if (parsed.type !== 'account') return null;
    const info = parsed.info;
    return {
      owner: address(method, field(info, 'owner'), 'a token owner'),
      mint: address(method, field(info, 'mint'), 'a token mint'),
      delegate: optionalAddress(method, field(info, 'delegate'), 'a delegate'),
      delegatedAmount:
        field(info, 'delegatedAmount') === undefined
          ? 0n
          : integer(method, field(field(info, 'delegatedAmount'), 'amount'), 'a delegated amount'),
      closeAuthority: optionalAddress(method, field(info, 'closeAuthority'), 'a close authority'),
      amount: integer(method, field(field(info, 'tokenAmount'), 'amount'), 'a token amount'),
    };
  }
  const raw = base64Data(data);
  if (!raw || raw.length !== getTokenSize()) return null;
  const token = getTokenDecoder().decode(raw);
  return {
    owner: token.owner,
    mint: token.mint,
    delegate: unwrapOption(token.delegate),
    delegatedAmount: token.delegatedAmount,
    closeAuthority: unwrapOption(token.closeAuthority),
    amount: token.amount,
  };
}

function tokenBalances(method: string, rows: unknown, what: string): SimulatedTokenBalance[] {
  if (!Array.isArray(rows)) throw malformed(method, `the simulation carries no ${what}`);
  return rows.map((row) => ({
    accountIndex: Number(integer(method, field(row, 'accountIndex'), 'an account index')),
    mint: address(method, field(row, 'mint'), 'a mint'),
    owner: optionalAddress(method, field(row, 'owner'), 'a token owner'),
    amount: integer(method, field(field(row, 'uiTokenAmount'), 'amount'), 'a token amount'),
  }));
}

function lamportList(method: string, list: unknown, what: string): bigint[] {
  if (!Array.isArray(list)) throw malformed(method, `the simulation carries no ${what}`);
  return list.map((v) => integer(method, v, what));
}

// ---------------------------------------------------------------------------------------------
// Simulation answers: the RPC's balance arrays where the account states agree, else derived

/** What the wire says about its account keys before any lookup table is read. */
interface KeyShape {
  /** The static accounts, in order. */
  statics: readonly Address[];
  lookups: readonly AddressTableLookup[];
}

/** The message's account keys in account-key order, and those its lookup tables loaded. */
interface AccountKeys {
  all: readonly Address[];
  loaded: { writable: readonly Address[]; readonly: readonly Address[] } | null;
}

/**
 * Every account key's state, in account-key order: `pre` read with `getMultipleAccounts`, `post`
 * the simulation's own `accounts`.
 */
interface AccountStates {
  pre: readonly unknown[];
  post: readonly unknown[];
}

type SimulatedBalances = Pick<
  Extract<SimulationResult, { ok: true }>,
  'preLamports' | 'postLamports' | 'preTokenBalances' | 'postTokenBalances'
>;

function keyShapeOf(wireBase64: string): KeyShape {
  let decoded: DecodedTransaction;
  try {
    decoded = decodeWire(wireBase64, 'base64');
  } catch (cause) {
    throw new ChainReadError(
      'malformed',
      'simulateTransaction',
      'simulateTransaction: the simulated wire does not decode, so its accounts cannot be read',
      { cause },
    );
  }
  return {
    statics: decoded.accounts.filter((a) => a.lookup === null).map((a) => a.address),
    lookups: decoded.addressTableLookups,
  };
}

/** A failed simulation as `ok: false`, or null when it succeeded. */
function failedSimulation(value: unknown): SimulationResult | null {
  const err = field(value, 'err');
  if (err === null || err === undefined) return null;
  return { ok: false, error: stringifyWithBigInts(err), logs: logsOf(value) };
}

/**
 * The four balance lists. Each one the RPC answered is used as it came only when the account
 * states bear it out; otherwise it is derived from those states (an RPC may omit a list, answer it
 * empty, or fill the lamports and leave the token lists empty):
 *
 * - `preLamports`: the RPC's, when it has one entry per account key.
 * - `postLamports`: the RPC's, when every entry equals that key's post-state lamports.
 * - `preTokenBalances`: the RPC's, when every key the pre-read shows as an initialised Token or
 *   Token-2022 account has a row at its index with the same mint (the pre-read is a moment apart
 *   from the simulation, so amounts and extra rows are the RPC's to tell).
 * - `postTokenBalances`: the RPC's, when its rows are exactly those of the post-states (the same
 *   simulation): the same indexes, mints and amounts, and the same owner where it names one.
 */
function balancesOf(value: unknown, states: AccountStates): SimulatedBalances {
  const count = states.post.length;
  const derivedPreRows = tokenRowsOf('getMultipleAccounts', states.pre);
  const derivedPostRows = tokenRowsOf('simulateTransaction', states.post);
  const derivedPostLamports = states.post.map((a) => lamportsOf('simulateTransaction', a));

  const pre = rpcLamports(value, 'preBalances', count);
  const post = rpcLamports(value, 'postBalances', count);
  const preRows = rpcTokenRows(value, 'preTokenBalances', count);
  const postRows = rpcTokenRows(value, 'postTokenBalances', count);
  return {
    preLamports: pre ?? states.pre.map((a) => lamportsOf('getMultipleAccounts', a)),
    postLamports: post?.every((lamports, i) => lamports === derivedPostLamports[i])
      ? post
      : derivedPostLamports,
    preTokenBalances: preRows && coversRows(preRows, derivedPreRows) ? preRows : derivedPreRows,
    postTokenBalances: postRows && sameRows(postRows, derivedPostRows) ? postRows : derivedPostRows,
  };
}

/** The RPC's lamport list, or null unless it is one integer per account key. */
function rpcLamports(value: unknown, key: string, count: number): bigint[] | null {
  const list = field(value, key);
  if (!Array.isArray(list) || list.length !== count) return null;
  return readsOrNull(() => lamportList('simulateTransaction', list, key));
}

/** The RPC's token rows, or null unless every row reads and names a distinct account key. */
function rpcTokenRows(value: unknown, key: string, count: number): SimulatedTokenBalance[] | null {
  const list = field(value, key);
  if (!Array.isArray(list)) return null;
  const rows = readsOrNull(() => tokenBalances('simulateTransaction', list, key));
  if (!rows) return null;
  const indexes = rows.map((row) => row.accountIndex);
  const inRange = indexes.every((i) => Number.isSafeInteger(i) && i >= 0 && i < count);
  return inRange && new Set(indexes).size === indexes.length ? rows : null;
}

function readsOrNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof ChainReadError) return null;
    throw cause;
  }
}

/** Every derived row has an RPC row at its index with the same mint. */
function coversRows(
  rows: readonly SimulatedTokenBalance[],
  derived: readonly SimulatedTokenBalance[],
): boolean {
  return derived.every((d) =>
    rows.some((r) => r.accountIndex === d.accountIndex && r.mint === d.mint),
  );
}

/** The RPC's rows are the derived rows: one each, same mint and amount, same owner if named. */
function sameRows(
  rows: readonly SimulatedTokenBalance[],
  derived: readonly SimulatedTokenBalance[],
): boolean {
  return (
    rows.length === derived.length &&
    derived.every((d) =>
      rows.some(
        (r) =>
          r.accountIndex === d.accountIndex &&
          r.mint === d.mint &&
          r.amount === d.amount &&
          (r.owner === null || r.owner === d.owner),
      ),
    )
  );
}

function accountList(method: string, value: unknown, requested: number): unknown[] {
  const accounts = field(value, 'accounts');
  if (!Array.isArray(accounts) || accounts.length !== requested) {
    throw malformed(method, 'the simulation does not list one account per requested address');
  }
  return accounts;
}

/**
 * When the answer lists `loadedAddresses`, they must be the accounts the lookup tables gave: a
 * table extended or changed between the reads leaves the states unplaceable.
 */
function assertLoadedAddresses(value: unknown, keys: AccountKeys): void {
  const loaded = field(value, 'loadedAddresses');
  const writable = field(loaded, 'writable');
  const readonly = field(loaded, 'readonly');
  if (!Array.isArray(writable) || !Array.isArray(readonly)) return;
  const want = keys.loaded ?? { writable: [], readonly: [] };
  const same = (a: readonly unknown[], b: readonly Address[]) =>
    a.length === b.length && a.every((x, i) => x === b[i]);
  if (!same(writable, want.writable) || !same(readonly, want.readonly)) {
    throw malformed(
      'simulateTransaction',
      'the simulation loaded other accounts than the lookup tables hold',
    );
  }
}

function unitsOf(method: string, value: unknown): bigint | null {
  const units = field(value, 'unitsConsumed');
  return units === undefined || units === null ? null : integer(method, units, 'units');
}

function logsOf(value: unknown): string[] {
  const logs = field(value, 'logs');
  return Array.isArray(logs) ? logs.map(String) : [];
}

/** An account's lamports; one that does not exist holds none, as the RPC's balances say. */
function lamportsOf(method: string, account: unknown): bigint {
  if (account === null || account === undefined) return 0n;
  return integer(method, field(account, 'lamports'), 'lamports');
}

/** The Token-2022 program, whose token accounts the RPC's token balances list as well. */
const TOKEN_2022_PROGRAM_ADDRESS = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as Address;
/** A Token-2022 account's type byte after the base layout: 2 is an account (1 a mint). */
const TOKEN_2022_ACCOUNT_TYPE = 2;
/** A multisig's size, which no Token-2022 account with extensions is given. */
const MULTISIG_SIZE = 355;

/**
 * The token-balance rows of accounts in account-key order, as the RPC would list them: one per
 * initialised Token or Token-2022 token account, at its index.
 */
function tokenRowsOf(method: string, accounts: readonly unknown[]): SimulatedTokenBalance[] {
  return accounts.flatMap((account, accountIndex) => {
    const row = tokenRowOf(method, account);
    return row ? [{ accountIndex, ...row }] : [];
  });
}

function tokenRowOf(
  method: string,
  account: unknown,
): Omit<SimulatedTokenBalance, 'accountIndex'> | null {
  if (account === null || account === undefined) return null;
  const program = field(account, 'owner');
  if (program !== TOKEN_PROGRAM_ADDRESS && program !== TOKEN_2022_PROGRAM_ADDRESS) return null;
  const data = field(account, 'data');
  const parsed = parsedData(data);
  if (parsed) {
    if (parsed.type !== 'account') return null;
    return {
      mint: address(method, field(parsed.info, 'mint'), 'a token mint'),
      owner: address(method, field(parsed.info, 'owner'), 'a token owner'),
      amount: integer(method, field(field(parsed.info, 'tokenAmount'), 'amount'), 'a token amount'),
    };
  }
  const raw = base64Data(data);
  if (!raw) throw malformed(method, 'a token program account carries no data it can read');
  const size = getTokenSize();
  const isAccount =
    raw.length === size ||
    (program === TOKEN_2022_PROGRAM_ADDRESS &&
      raw.length > size &&
      raw.length !== MULTISIG_SIZE &&
      raw[size] === TOKEN_2022_ACCOUNT_TYPE);
  if (!isAccount) return null;
  const token = getTokenDecoder().decode(raw.subarray(0, size));
  if (token.state === AccountState.Uninitialized) return null;
  return { mint: token.mint, owner: token.owner, amount: token.amount };
}

// ---------------------------------------------------------------------------------------------
// Inner instructions: the token transfers programs made inside their calls

/** The token programs whose `Transfer` and `TransferChecked` are read among inner instructions. */
const TOKEN_PROGRAMS: ReadonlySet<string> = new Set([
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
]);
/** The Token instructions' first data byte: `Transfer` and `TransferChecked`. */
const TOKEN_TRANSFER = 3;
const TOKEN_TRANSFER_CHECKED = 12;

/** `innerTransfers` as the answer's field, or nothing when there are none to read. */
function innerTransfersField(
  value: unknown,
  keys: readonly Address[],
): { innerTransfers?: SimulatedInnerTransfer[] } {
  const transfers = readsOrNull(() => innerTransfersOf(value, keys));
  return transfers === null ? {} : { innerTransfers: transfers };
}

/**
 * Every SPL Token `Transfer` and `TransferChecked` (Token or Token-2022) among the answer's inner
 * instructions, in the order it lists them, from any of the shapes an RPC answers one in: parsed
 * (`jsonParsed`, Agave's way for the Token programs), partially decoded (`programId`, account
 * addresses and base58 `data`), or by account index (`programIdIndex`, into `keys`). Any other
 * instruction is passed over. Null when the answer carries no `innerInstructions` list (an RPC that
 * ignores the flag); a `malformed` error when a group or a token instruction cannot be read.
 */
function innerTransfersOf(
  value: unknown,
  keys: readonly Address[],
): SimulatedInnerTransfer[] | null {
  const method = 'simulateTransaction';
  const groups = field(value, 'innerInstructions');
  if (!Array.isArray(groups)) return null;
  const transfers: SimulatedInnerTransfer[] = [];
  for (const group of groups) {
    const index = field(group, 'index');
    const instructions = field(group, 'instructions');
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
      throw malformed(method, 'an inner instruction group names no instruction index');
    }
    if (!Array.isArray(instructions)) {
      throw malformed(method, 'an inner instruction group lists no instructions');
    }
    for (const instruction of instructions) {
      const transfer = innerTransferOf(method, instruction, keys);
      if (transfer !== null) transfers.push({ index, ...transfer });
    }
  }
  return transfers;
}

type InnerTransfer = Omit<SimulatedInnerTransfer, 'index'>;

/** One inner instruction as a token transfer, or null when it is something else. */
function innerTransferOf(
  method: string,
  instruction: unknown,
  keys: readonly Address[],
): InnerTransfer | null {
  const parsed = field(instruction, 'parsed');
  if (parsed !== undefined) {
    const program = address(method, field(instruction, 'programId'), 'an inner program');
    if (!TOKEN_PROGRAMS.has(program)) return null;
    return parsedTransferOf(method, program, parsed);
  }
  const indexed = field(instruction, 'programIdIndex');
  const program =
    indexed === undefined
      ? address(method, field(instruction, 'programId'), 'an inner program')
      : keyAt(method, keys, indexed);
  if (!TOKEN_PROGRAMS.has(program)) return null;
  const listed = field(instruction, 'accounts');
  if (!Array.isArray(listed))
    throw malformed(method, 'a token inner instruction lists no accounts');
  const accounts = listed.map((account) =>
    indexed === undefined
      ? address(method, account, 'a token inner instruction account')
      : keyAt(method, keys, account),
  );
  const data = field(instruction, 'data');
  if (typeof data !== 'string') throw malformed(method, 'a token inner instruction has no data');
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(getBase58Encoder().encode(data));
  } catch (cause) {
    throw new ChainReadError(
      'malformed',
      method,
      `${method}: a token inner instruction's data is not base58`,
      { cause },
    );
  }
  // The Token programs read the amount (and a TransferChecked's decimals) and ignore what follows.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === TOKEN_TRANSFER) {
    const [source, destination, authority] = accounts;
    if (bytes.length < 9 || !source || !destination || !authority) {
      throw malformed(method, 'a token Transfer inside a call does not read');
    }
    return {
      program,
      source,
      destination,
      authority,
      mint: null,
      amount: view.getBigUint64(1, true),
    };
  }
  if (bytes[0] === TOKEN_TRANSFER_CHECKED) {
    const [source, mint, destination, authority] = accounts;
    if (bytes.length < 10 || !source || !mint || !destination || !authority) {
      throw malformed(method, 'a token TransferChecked inside a call does not read');
    }
    return {
      program,
      source,
      destination,
      authority,
      mint,
      amount: view.getBigUint64(1, true),
    };
  }
  return null;
}

/** A parsed Token instruction (`jsonParsed`) as a transfer, or null when it is something else. */
function parsedTransferOf(method: string, program: Address, parsed: unknown): InnerTransfer | null {
  const type = field(parsed, 'type');
  if (type !== 'transfer' && type !== 'transferChecked') return null;
  const info = field(parsed, 'info');
  const signer = field(info, 'authority') ?? field(info, 'multisigAuthority');
  const amount = integer(
    method,
    type === 'transfer' ? field(info, 'amount') : field(field(info, 'tokenAmount'), 'amount'),
    'an inner transfer amount',
  );
  if (amount < 0n) throw malformed(method, 'an inner transfer amount is negative');
  return {
    program,
    source: address(method, field(info, 'source'), 'an inner transfer source'),
    destination: address(method, field(info, 'destination'), 'an inner transfer destination'),
    authority: address(method, signer, 'an inner transfer authority'),
    mint: type === 'transfer' ? null : address(method, field(info, 'mint'), 'an inner mint'),
    amount,
  };
}

/** The account key at `index`, as an inner instruction names it by index. */
function keyAt(method: string, keys: readonly Address[], index: unknown): Address {
  const key = typeof index === 'number' && Number.isSafeInteger(index) ? keys[index] : undefined;
  if (key === undefined) throw malformed(method, 'an inner instruction names no account key');
  return key;
}
