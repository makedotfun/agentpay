import { type Address, getBase64Encoder, getTransactionDecoder } from '@solana/kit';
import type {
  AccountOwnerInfo,
  ChainReader,
  HistoryTransaction,
  LapseReader,
  SimulationResult,
} from '../gate/types.ts';

/** Lamports a data byte the Rent sysvar reads on mainnet and devnet (2026-11-24, Agave 4.4.0). */
export const MAINNET_LAMPORTS_PER_BYTE = 5_080n;
/** Lamports a data byte a local solana-test-validator 3.1.10's genesis rent reads. */
export const LOCAL_VALIDATOR_LAMPORTS_PER_BYTE = 6_960n;
/** Bytes the runtime counts for every account beside its data. */
export const ACCOUNT_STORAGE_OVERHEAD = 128n;

/**
 * The rent-exempt minimum of an account of `bytes` data bytes, `(128 + bytes) x lamportsPerByte`:
 * what `getMinimumBalanceForRentExemption` answers. Fixtures model mainnet by default (a 165-byte
 * token account 1 488 440).
 */
export function rentExemptAt(
  bytes: number,
  lamportsPerByte: bigint = MAINNET_LAMPORTS_PER_BYTE,
): bigint {
  return (ACCOUNT_STORAGE_OVERHEAD + BigInt(bytes)) * lamportsPerByte;
}

/** A reader method's name. */
export type ReaderMethod = keyof ChainReader;

/** A canned simulation: one answer, or one computed from the request. */
export type CannedSimulation =
  | SimulationResult
  | ((wireBase64: string, addresses: readonly Address[]) => SimulationResult);

/** The in-memory chain a `fakeReader` answers from. Keys are base58 addresses. */
export interface FakeChainState {
  /** Accounts that exist: their owner program, lamports and token state. */
  accounts?: Readonly<Record<string, AccountOwnerInfo>>;
  /** Lookup tables that exist, with their addresses in table order. */
  lookupTables?: Readonly<Record<string, readonly Address[]>>;
  /** Blockhashes the chain still takes. */
  blockhashes?: readonly string[];
  /** Lamports by address; an account's own `lamports` when absent, else 0. */
  balances?: Readonly<Record<string, bigint>>;
  /**
   * Canned simulation answers keyed by the base64 wire, or by the lowercase hex SHA-256 of its
   * message bytes (which stays the same however the signature slots are filled).
   */
  simulations?: Readonly<Record<string, CannedSimulation>>;
  /** The answer for a wire `simulations` does not name; absent, such a simulate throws. */
  simulation?: CannedSimulation;
  /**
   * The rent the chain charges a data byte: `rentExemptLamports(bytes)` answers
   * `(128 + bytes) x lamportsPerByte`. Default mainnet's 5 080.
   */
  lamportsPerByte?: bigint;
  /**
   * What `recentPrioritizationFees` answers, micro-lamports a unit per recent slot, whatever
   * accounts are asked. Default none (an empty list: no slot saw a fee).
   */
  priorityFees?: readonly bigint[];
  /**
   * Methods that throw exactly this error (pass the package's `ChainReadError` to stand in for a
   * dead or failing RPC). The call is still recorded.
   */
  fail?: Partial<Record<ReaderMethod, Error>>;
}

/** One call a `fakeReader` answered (or failed). */
export interface FakeReaderCall {
  method: ReaderMethod;
  args: readonly unknown[];
}

/** A `ChainReader` over a `FakeChainState` that records every call made to it. */
export interface FakeReader extends ChainReader {
  readonly calls: readonly FakeReaderCall[];
  /** The calls made to one method, in order. */
  callsTo(method: ReaderMethod): FakeReaderCall[];
}

async function messageSha256(wireBase64: string): Promise<string | null> {
  try {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wireBase64));
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(transaction.messageBytes));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/**
 * A `ChainReader` over an in-memory table of accounts, lookup tables, blockhashes, canned
 * simulation answers and a rent per byte. A table, account or blockhash it does not hold is
 * answered as the chain would
 * (absent, null, false); a simulation with no canned answer, or a token balance of an account that
 * is not a token account, throws a plain `Error` naming it; `fail` makes a method throw the error
 * it names.
 */
export function fakeReader(state: FakeChainState = {}): FakeReader {
  const calls: FakeReaderCall[] = [];
  const accounts = state.accounts ?? {};
  const record = (method: ReaderMethod, args: readonly unknown[]): void => {
    calls.push({ method, args });
    const failure = state.fail?.[method];
    if (failure) throw failure;
  };
  return {
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    async lookupTables(tables) {
      record('lookupTables', [tables]);
      const out: Record<Address, Address[]> = {};
      for (const table of tables) {
        const addresses = state.lookupTables?.[table];
        if (addresses) out[table] = [...addresses];
      }
      return out;
    },
    async accountOwners(addresses) {
      record('accountOwners', [addresses]);
      return new Map(addresses.map((address) => [address, accounts[address] ?? null]));
    },
    async simulate(wireBase64, addresses) {
      record('simulate', [wireBase64, addresses]);
      const sha = await messageSha256(wireBase64);
      const canned =
        state.simulations?.[wireBase64] ??
        (sha === null ? undefined : state.simulations?.[sha]) ??
        state.simulation;
      if (canned === undefined) {
        throw new Error(
          `fakeReader: no canned simulation for this wire (message sha256 ${sha ?? 'undecodable'})`,
        );
      }
      return typeof canned === 'function' ? canned(wireBase64, addresses) : canned;
    },
    async isBlockhashValid(blockhash) {
      record('isBlockhashValid', [blockhash]);
      return state.blockhashes?.includes(blockhash) ?? false;
    },
    async balance(address) {
      record('balance', [address]);
      return state.balances?.[address] ?? accounts[address]?.lamports ?? 0n;
    },
    async tokenBalance(tokenAccount) {
      record('tokenBalance', [tokenAccount]);
      const account = accounts[tokenAccount];
      if (!account) return null;
      if (!account.token) throw new Error(`fakeReader: ${tokenAccount} is not a token account`);
      return account.token.amount;
    },
    async rentExemptLamports(bytes) {
      record('rentExemptLamports', [bytes]);
      return rentExemptAt(bytes, state.lamportsPerByte ?? MAINNET_LAMPORTS_PER_BYTE);
    },
    async recentPrioritizationFees(writable) {
      record('recentPrioritizationFees', [writable]);
      return [...(state.priorityFees ?? [])];
    },
  };
}

/** A lapse reader method's name. */
export type LapseMethod = keyof LapseReader;

/** A transaction of a `FakeLapseState` history, with the block height it landed at. */
export interface FakeHistoryTransaction extends HistoryTransaction {
  /**
   * The block height it landed at: the finalized history holds it only once `finalizedHeight` has
   * reached it. Absent, it is finalized already.
   */
  height?: bigint;
}

/**
 * The chain a `fakeLapseReader` answers from, with its finality gap: `processed`
 * ahead of `finalized`, a transaction that landed absent from the finalized history until finality
 * reaches its height, a fresh blockhash unknown to the finalized bank. A test moves the chain by
 * changing the state it handed over: every read answers from it as it stands.
 */
export interface FakeLapseState {
  /** What `finalizedSlot` answers; default 1 000. */
  slot?: bigint;
  /** The block height at `processed`; default 1 000. */
  processedHeight?: bigint;
  /** The block height at `finalized`; default 968, 32 blocks behind `processed`'s default. */
  finalizedHeight?: bigint;
  /** Blockhashes still valid at `finalized`, named outright; any other is not, unless... */
  blockhashes?: readonly string[];
  /**
   * ...it is produced at a block height here: valid at `finalized` once finality reached that
   * height and until it is 150 blocks past it; before finality reached it the finalized bank does
   * not know it, and `isBlockhashValid` at `finalized` answers false.
   */
  blockhashHeights?: Readonly<Record<string, bigint>>;
  /**
   * Each address's transactions, in any order: `history` answers those from the slot on that are
   * finalized (see `FakeHistoryTransaction.height`), newest first. An address not named has none.
   */
  transactions?: Readonly<Record<string, readonly FakeHistoryTransaction[]>>;
  /** Addresses whose history the RPC cuts short (`complete: false`, no transactions). */
  cut?: readonly string[];
  /** Methods that throw exactly this error; the call is still recorded. */
  fail?: Partial<Record<LapseMethod, Error>>;
  /** Milliseconds each method waits before it answers (a slow RPC). */
  delayMs?: Partial<Record<LapseMethod, number>>;
}

/** A `LapseReader` over a `FakeLapseState` that records every call made to it. */
export interface FakeLapseReader extends LapseReader {
  readonly calls: readonly { method: LapseMethod; args: readonly unknown[] }[];
  callsTo(method: LapseMethod): { method: LapseMethod; args: readonly unknown[] }[];
}

/** The fake chain's defaults: the processed tip, and finality 32 blocks behind it. */
export const FAKE_PROCESSED_HEIGHT = 1_000n;
export const FAKE_FINALIZED_HEIGHT = 968n;

/**
 * A `LapseReader` over an in-memory chain with its finality gap: the slot, the block heights at
 * `processed` and `finalized`, the blockhashes valid at `finalized`, and each address's transactions
 * with their message hashes and landing heights. `fail` makes a method throw, `cut` cuts an
 * address's history short, `delayMs` slows a method down.
 */
export function fakeLapseReader(state: FakeLapseState = {}): FakeLapseReader {
  const calls: { method: LapseMethod; args: readonly unknown[] }[] = [];
  const record = async (method: LapseMethod, args: readonly unknown[]): Promise<void> => {
    calls.push({ method, args });
    const delay = state.delayMs?.[method];
    if (delay !== undefined) await new Promise((done) => setTimeout(done, delay));
    const failure = state.fail?.[method];
    if (failure) throw failure;
  };
  const finalized = (): bigint => state.finalizedHeight ?? FAKE_FINALIZED_HEIGHT;
  return {
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    async finalizedSlot() {
      await record('finalizedSlot', []);
      return state.slot ?? 1_000n;
    },
    async blockHeight(commitment) {
      await record('blockHeight', [commitment]);
      return commitment === 'processed'
        ? (state.processedHeight ?? FAKE_PROCESSED_HEIGHT)
        : finalized();
    },
    async blockhashValidAtFinalized(blockhash) {
      await record('blockhashValidAtFinalized', [blockhash]);
      if (state.blockhashes?.includes(blockhash)) return true;
      const at = state.blockhashHeights?.[blockhash];
      return at !== undefined && at <= finalized() && finalized() <= at + 150n;
    },
    async history(address, fromSlot) {
      await record('history', [address, fromSlot]);
      if (state.cut?.includes(address)) return { transactions: [], complete: false };
      const held = state.transactions?.[address] ?? [];
      const transactions = held
        .filter(
          (tx) => tx.slot >= fromSlot && (tx.height === undefined || tx.height <= finalized()),
        )
        .map(({ height: _height, ...tx }) => tx)
        .sort((a, b) => (a.slot === b.slot ? 0 : a.slot > b.slot ? -1 : 1));
      return { transactions, complete: true };
    },
  };
}
