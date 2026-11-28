import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { decodeWire } from '@agentpay/solana/decode';
import { base58Encode, zero } from '@agentpay/solana/keys';
import { createChainReader } from '@agentpay/solana/rpc';
import {
  createSponsoredRentLedger,
  ExtendedExactSvmScheme,
  type SponsoredRentLedger,
  sendRefusedByNode,
} from '@agentpay/solana/x402-facilitator';
import {
  type Address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  devnet,
  isAddress,
  type KeyPairSigner,
  mainnet,
  testnet,
} from '@solana/kit';
import type { PendingSettlementStore } from '@x402/core/facilitator';
import type { RouteConfig } from '@x402/core/server';
import {
  type FacilitatorRpcClient,
  type FacilitatorSvmSigner,
  SettlementCache,
  SOLANA_DEVNET_CAIP2,
  SOLANA_MAINNET_CAIP2,
  SOLANA_TESTNET_CAIP2,
  toFacilitatorSvmSigner,
} from '@x402/svm';
import { ExactSvmScheme as ExactSvmServerScheme } from '@x402/svm/exact/server';
import {
  RELAY_MAX_COMPUTE_UNITS,
  RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS,
  type SolanaNetwork,
  type SolanaServeConfig,
} from '../config.ts';

// `exact` on Solana, in serve's own process like Base's schemes: the fee payer's key signs only as
// the fee payer, and every chain read, simulation and send goes to the configured RPC. The
// facilitator half (`ExtendedExactSvmScheme`) joins Base's on the one x402Facilitator; the server
// half (`@x402/svm`'s scheme) fills each 402's `extra.feePayer`, `transactionVersions` and a
// recent blockhash.

/** As Base's exact: a blockhash lives about this long, and the payer signs right after the 402. */
export const SOLANA_EXACT_MAX_TIMEOUT_SECONDS = 60;

const KEYGEN_BYTES = 64;
const SEED_BYTES = 32;

/**
 * State the facilitator keeps between requests. Each is in this process's memory unless given: a
 * payee running more than one process injects shared ones. The broadcasts a settle is still
 * confirming stay per process whatever is given.
 */
export interface SolanaFacilitatorState {
  /** Refuses a transaction already being settled; shared by the stock and the extended paths. */
  settlementCache?: SettlementCache;
  /** Sponsored account creations of the last 24 h, so rent is not funded twice for one owner. */
  rentLedger?: SponsoredRentLedger;
  /** The stock scheme's broadcasts left unconfirmed, so a retry re-awaits instead of resending. */
  pendingSettlementStore?: PendingSettlementStore;
}

export interface SolanaFacilitator {
  readonly network: SolanaNetwork;
  /** The fee payer's address: the 402's `extra.feePayer`. */
  readonly feePayer: Address;
  /** What the facilitator scheme signs, simulates and sends through. */
  readonly signer: FacilitatorSvmSigner;
  /** For the x402Facilitator, at `network`. */
  readonly facilitatorScheme: ExtendedExactSvmScheme;
  /** For the x402ResourceServer, at `network`. */
  readonly serverScheme: ExactSvmServerScheme;
  readonly settlementCache: SettlementCache;
  readonly rentLedger: SponsoredRentLedger;
  /**
   * Settles once the fee payer's key is loaded and its public half proved to be its seed's;
   * rejects otherwise, and nothing is signed.
   */
  readonly ready: Promise<void>;
}

/** The key file's bytes, read once from an open descriptor that is a 0600 regular file. */
function readKeyFile(path: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    throw new Error(`solana.feePayerKeyFile ${path} cannot be opened (${code})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`solana.feePayerKeyFile ${path} is not a file`);
    const access = stat.mode & 0o777;
    if ((access & 0o077) !== 0) {
      throw new Error(
        `solana.feePayerKeyFile ${path} is mode ${access.toString(8).padStart(4, '0')}: a key file allows its owner only (chmod 600)`,
      );
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A solana-keygen file's 64 bytes: the seed, then the public key. Any other content is refused
 * with fixed text: a parse error would quote the file.
 */
function keygenBytes(path: string, raw: Buffer): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    parsed = undefined;
  } finally {
    raw.fill(0);
  }
  const valid =
    Array.isArray(parsed) &&
    parsed.length === KEYGEN_BYTES &&
    parsed.every((b) => Number.isInteger(b) && b >= 0 && b <= 255);
  const bytes = valid ? Uint8Array.from(parsed as number[]) : undefined;
  if (Array.isArray(parsed)) parsed.fill(0);
  if (bytes === undefined) {
    throw new Error(
      `solana.feePayerKeyFile ${path} is not a solana-keygen key file (a JSON array of 64 integers)`,
    );
  }
  return bytes;
}

/** The kit RPC the facilitator signer uses, typed as the cluster `@x402/svm` checks it against. */
function facilitatorRpc(network: SolanaNetwork, url: string): FacilitatorRpcClient {
  switch (network) {
    case SOLANA_MAINNET_CAIP2:
      return createSolanaRpc(mainnet(url));
    case SOLANA_DEVNET_CAIP2:
      return createSolanaRpc(devnet(url));
    case SOLANA_TESTNET_CAIP2:
      return createSolanaRpc(testnet(url));
  }
}

/** The address a keygen file's public half names (proved against its seed by the load). */
function publicAddressOf(path: string, bytes: Uint8Array): Address {
  const address = base58Encode(bytes.subarray(SEED_BYTES));
  if (!isAddress(address)) {
    zero(bytes);
    throw new Error(`solana.feePayerKeyFile ${path} holds no valid public key`);
  }
  return address;
}

/**
 * The fee payer as a kit signer at `address`, its key loaded (non-extractable) once `loaded`
 * settles, and the key bytes then zeroed. Signing waits on the load; a key whose public half is
 * not its seed's rejects it, and every signature with it.
 */
function feePayerSigner(
  path: string,
  bytes: Uint8Array,
  address: Address,
): {
  signer: Pick<KeyPairSigner, 'address' | 'signMessages' | 'signTransactions'>;
  loaded: Promise<KeyPairSigner>;
} {
  const loaded = createKeyPairSignerFromBytes(bytes)
    .catch(() => {
      throw new Error(
        `solana.feePayerKeyFile ${path}: its public key is not the one its seed derives`,
      );
    })
    .then((keyPair) => {
      if (keyPair.address !== address) {
        throw new Error(
          `solana.feePayerKeyFile ${path}: its public key is not the one its seed derives`,
        );
      }
      return keyPair;
    })
    .finally(() => zero(bytes));
  // Observed by `ready` and by each signature; never an unhandled rejection on its own.
  loaded.catch(() => undefined);
  return {
    loaded,
    signer: {
      address,
      signMessages: async (messages, config) => (await loaded).signMessages(messages, config),
      signTransactions: async (transactions, config) =>
        (await loaded).signTransactions(transactions, config),
    },
  };
}

/**
 * `signer` whose `sendTransaction` answers the transaction's id (the fee payer's signature in slot
 * 0) when the call throws without the node refusing it: the bytes may be with the node, so the
 * scheme confirms it (or answers `settlement_pending`, and the reservation stays for reconcile)
 * instead of counting it failed. `@x402/svm`'s stock scheme would release a payment that can
 * still land; a refusal the node gave before taking the transaction (`sendRefusedByNode`, the set
 * `@agentpay/solana`'s settler releases on) is thrown as it came.
 */
export function sentUnlessRefused(signer: FacilitatorSvmSigner): FacilitatorSvmSigner {
  return {
    ...signer,
    async sendTransaction(transaction, network) {
      try {
        return await signer.sendTransaction(transaction, network);
      } catch (error) {
        if (sendRefusedByNode(error)) throw error;
        let slot: Uint8Array | null | undefined;
        try {
          slot = decodeWire(transaction, 'base64').signers[0]?.signature;
        } catch {
          slot = null;
        }
        if (slot === null || slot === undefined) throw error;
        return base58Encode(slot);
      }
    },
  };
}

/**
 * The Solana facilitator for `config`: reads the fee payer's key file (a regular file, mode 0600,
 * solana-keygen form) and refuses a `payTo` that is the fee payer, before anything is served.
 * The fee payer holds SOL only: as the payee it would own the tokens it settles.
 */
export function solanaFacilitator(
  config: SolanaServeConfig,
  state: SolanaFacilitatorState = {},
): SolanaFacilitator {
  const path = config.feePayerKeyFile;
  const bytes = keygenBytes(path, readKeyFile(path));
  const address = publicAddressOf(path, bytes);
  if (address === config.payTo) {
    zero(bytes);
    throw new Error(
      `solana.payTo ${config.payTo} is the fee payer: the fee payer holds SOL only and is never a token authority; pay to another address`,
    );
  }
  const { signer: keySigner, loaded } = feePayerSigner(path, bytes, address);
  const signer = sentUnlessRefused(
    toFacilitatorSvmSigner(keySigner, {
      [config.network]: facilitatorRpc(config.network, config.rpcUrl),
    }),
  );
  const settlementCache = state.settlementCache ?? new SettlementCache();
  const rentLedger = state.rentLedger ?? createSponsoredRentLedger();
  // The fee payer pays each payment's compute budget: the relay's caps bound it, never the
  // spec's widest (400 000 units at 5 000 000 micro-lamports, 2 000 000 lamports a payment).
  const facilitatorScheme = new ExtendedExactSvmScheme(signer, {
    reader: createChainReader({ rpcUrl: config.rpcUrl }),
    ataCreationSponsored: config.ataCreationSponsored,
    transactionVersions: config.transactionVersions,
    maxComputeUnits: config.relayMaxComputeUnits ?? RELAY_MAX_COMPUTE_UNITS,
    maxPriorityFeeMicroLamports:
      config.relayMaxPriorityFeeMicroLamports ?? RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS,
    settlementCache,
    rentLedger,
    ...(state.pendingSettlementStore === undefined
      ? {}
      : { stock: { pendingSettlementStore: state.pendingSettlementStore } }),
  });
  const ready = loaded.then(() => undefined);
  // serve() awaits it; a caller that never does still sees each signature refused.
  ready.catch(() => undefined);
  return {
    network: config.network,
    feePayer: address,
    signer,
    facilitatorScheme,
    serverScheme: new ExactSvmServerScheme({ rpcUrl: config.rpcUrl }),
    settlementCache,
    rentLedger,
    ready,
  };
}

/**
 * A route's `exact` entry on Solana for `amount` base units of the mint. The server scheme adds
 * the facilitator's `feePayer` and `transactionVersions` and a recent blockhash; a sponsoring
 * facilitator's 402 marks `payTo` `ataCreationRequired`, so the payer may create its token account
 * at the fee payer's cost (the spec's section 5.4).
 */
export function solanaExactAccept(
  config: SolanaServeConfig,
  amount: string,
): Exclude<RouteConfig['accepts'], unknown[]> {
  return {
    scheme: 'exact',
    network: config.network,
    payTo: config.payTo,
    price: { asset: config.mint, amount },
    maxTimeoutSeconds: SOLANA_EXACT_MAX_TIMEOUT_SECONDS,
    extra: {
      paymentFlow: 'upfront',
      ...(config.ataCreationSponsored ? { ataCreationRequired: true } : {}),
    },
  };
}
