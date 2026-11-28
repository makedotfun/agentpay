import { CHANNEL_DEFAULTS, type FeeSchedule } from '@agentpay/core';
import { isAddress as isSolanaAddress, type Address as SolanaAddress } from '@solana/kit';
import {
  SOLANA_DEVNET_CAIP2,
  SOLANA_MAINNET_CAIP2,
  SOLANA_TESTNET_CAIP2,
  USDC_DEVNET_ADDRESS,
  USDC_MAINNET_ADDRESS,
  USDC_TESTNET_ADDRESS,
} from '@x402/svm';
import { type Address, getAddress, type Hex, isAddress, isAddressEqual } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { TICK_SECS } from './channels/manager.ts';
import { FAULTS, type Fault } from './relayer/faults.ts';
import { type L1FeeFixture, L1FeeFixtureSchema } from './relayer/gas.ts';
import { MAX_VALID_TO_SECONDS } from './relayer/verify.ts';
import type { RateLimit } from './server/rate-limit.ts';

// serve(config)'s one input. Relay mode (relayThirdParty: the executor relays a payer's batch to
// any receiver, for `fee`, and serves the public quote route; with a `solana` block the Solana fee
// payer also relays 0-SOL USDC sends) is off unless turned on.

/** The x402 schemes serve offers, in the order a 402's `accepts` lists them. */
export const SCHEMES = ['exact', 'batch-settlement', 'agentpay-swap'] as const;
export type ServeScheme = (typeof SCHEMES)[number];

export interface RouteSpec {
  /** USDC units the route costs. agentpay-swap asks this plus gas (amount + `extra.gasUsdc`). */
  price: bigint;
  description: string;
  /** The schemes the route accepts, in SCHEMES order. Default all three. */
  schemes: readonly ServeScheme[];
}

/** A CAIP-2 id `@x402/svm` 2.32.0 accepts: Solana mainnet, devnet or testnet. */
export type SolanaNetwork =
  | typeof SOLANA_MAINNET_CAIP2
  | typeof SOLANA_DEVNET_CAIP2
  | typeof SOLANA_TESTNET_CAIP2;
/**
 * The Solana networks serve offers `exact` on: the stock scheme refuses any other CAIP-2 id, so a
 * local validator stands in as devnet's id with its own `rpcUrl`.
 */
export const SOLANA_NETWORKS: readonly [SolanaNetwork, ...SolanaNetwork[]] = [
  SOLANA_MAINNET_CAIP2,
  SOLANA_DEVNET_CAIP2,
  SOLANA_TESTNET_CAIP2,
];
/** Each network's USDC mint, the default `solana.mint`. */
export const SOLANA_USDC: Readonly<Record<SolanaNetwork, SolanaAddress>> = {
  [SOLANA_MAINNET_CAIP2]: USDC_MAINNET_ADDRESS as SolanaAddress,
  [SOLANA_DEVNET_CAIP2]: USDC_DEVNET_ADDRESS as SolanaAddress,
  [SOLANA_TESTNET_CAIP2]: USDC_TESTNET_ADDRESS as SolanaAddress,
};

/**
 * `exact` on Solana, settled by an in-process facilitator (`svm/facilitator.ts`). Every route that
 * accepts `exact` lists it after Base's entries, for the same price in base units.
 *
 * The facilitator's duplicate-settle cache, its broadcasts awaiting confirmation and its 24 h
 * ledger of sponsored account creations live in this process's memory, one of each per `serve()`:
 * a restart forgets them, and several replicas do not share them. A payee running more than one
 * process injects shared ones (`ServeOptions.solana`).
 */
export interface SolanaServeConfig {
  /** A CAIP-2 id of the three in SOLANA_NETWORKS. */
  network: SolanaNetwork;
  /** The facilitator's JSON-RPC endpoint: its reads, simulations and sends, and the 402's blockhash. */
  rpcUrl: string;
  /** The payee (base58): the owner of the token account the payment lands in. */
  payTo: SolanaAddress;
  /**
   * The fee payer's solana-keygen file (64 integers), mode 0600. The fee payer pays network fees
   * (and, when sponsored, token account rent) in SOL; it is never a token authority, so it may not
   * be `payTo`.
   */
  feePayerKeyFile: string;
  /**
   * The token paid: the network's USDC unless given. A route's price is the same base units on
   * either chain, so another mint must also be a 6-decimal dollar token.
   */
  mint: SolanaAddress;
  /** Message versions accepted; default [0]. */
  transactionVersions: (0 | 1)[];
  /**
   * The fee payer funds `payTo`'s token account when it does not exist yet; default false. The
   * 402 then marks `payTo` `ataCreationRequired`.
   */
  ataCreationSponsored: boolean;
  /**
   * Relay mode only (relayThirdParty): the wallet (base58 owner) a relayed send's fee leg pays.
   * `payTo` when absent. Never the fee payer, which holds SOL only (checked at boot).
   */
  relayFeeTo?: SolanaAddress;
  /**
   * Relay mode only: USDC units a relayed send pays on top of the fee schedule when the
   * recipient's token account does not exist yet, for the fee payer funding its rent. Absent, a
   * send to a wallet with no token account is refused: rent is never a gift.
   */
  relayRentUsdc?: bigint;
  /**
   * Relay mode only: the highest compute unit limit a relayed send may set (the relayer pays for
   * it); default RELAY_MAX_COMPUTE_UNITS. A create, two transfers and a memo fit in it. A paid
   * route's Solana payment is held to the same cap (and to the default without relay mode).
   */
  relayMaxComputeUnits?: number;
  /**
   * Relay mode only: the highest compute unit price (micro-lamports a unit) a relayed send may
   * set; default RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS. A paid route's Solana payment is held to
   * the same cap (and to the default without relay mode).
   *
   * With both caps a relayed send costs the relayer at most 2 × 5 000 lamports of signature fees
   * plus ceil(relayMaxComputeUnits × relayMaxPriorityFeeMicroLamports / 10^6) lamports of
   * priority fee (with the defaults 10 000 + 1 200 = 11 200 lamports: relayWorstCaseLamports), and
   * the rent of an account it creates (repaid by relayRentUsdc). serve knows no SOL price, so it
   * cannot check the fee against that: size `fee.minAmount` (USDC units; boot refuses 0) to at
   * least that many lamports at the SOL price you plan for, and relayRentUsdc to the rent
   * likewise: read it for your cluster with `getMinimumBalanceForRentExemption(165)` (1 488 440
   * lamports on mainnet on 2026-11-24; the verifier reads the same figure from the chain when it
   * checks what the fee payer loses).
   */
  relayMaxPriorityFeeMicroLamports?: number;
}

/** A relayed send's default compute unit cap: a create plus two transfers and a memo fit. */
export const RELAY_MAX_COMPUTE_UNITS = 120_000;
/** A relayed send's default compute unit price cap, in micro-lamports a unit. */
export const RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS = 10_000;
/** The most compute units a Solana transaction may request. */
const SOLANA_MAX_COMPUTE_UNITS = 1_400_000;
/** A Solana signature's base fee. */
const LAMPORTS_PER_SIGNATURE = 5_000n;

/**
 * The most lamports a relayed send costs the fee payer at these caps, rent aside: its two
 * signatures and the priority fee of the whole limit at the price cap, rounded up.
 */
export function relayWorstCaseLamports(units: number, microLamports: number): bigint {
  return (
    2n * LAMPORTS_PER_SIGNATURE + (BigInt(units) * BigInt(microLamports) + 999_999n) / 1_000_000n
  );
}

export interface SolanaServeConfigInput {
  network: string;
  rpcUrl: string;
  payTo: string;
  feePayerKeyFile: string;
  mint?: string;
  transactionVersions?: readonly (0 | 1)[];
  ataCreationSponsored?: boolean;
  /** Relay mode only. Default payTo. */
  relayFeeTo?: string;
  /** Relay mode only: USDC units or '$0.40'. Absent: no send to a wallet with no token account. */
  relayRentUsdc?: bigint | number | string;
  /** Relay mode only. Default RELAY_MAX_COMPUTE_UNITS (120 000). */
  relayMaxComputeUnits?: number;
  /** Relay mode only. Default RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS (10 000). */
  relayMaxPriorityFeeMicroLamports?: number;
}

export interface ServeConfig {
  network: 'base' | 'base-fork';
  rpcUrl: string;
  /** The payee: USDC lands here, whatever the scheme. */
  receiver: Address;
  /** Signs relays, exact settlements and batch-settlement claims (the receiverAuthorizer). */
  executorKey: Hex;
  /** Paid routes keyed `METHOD /path`. */
  routes: Record<string, RouteSpec>;
  /** The ledger and channel state live here. */
  dataDir: string;
  /**
   * Relay a payer's batch to any receiver, not only `receiver`, for `fee`, and mount and advertise
   * GET /agentpay/v1/quote. With `solana`, also relay 0-SOL USDC sends on Solana for the same fee
   * schedule (paid to `solana.relayFeeTo`): GET /agentpay/v1/solana/quote and POST
   * /agentpay/v1/solana/pay. Default false.
   */
  relayThirdParty: boolean;
  /**
   * What a relayed payment pays `fee.to`; present iff relayThirdParty. With `solana`, minAmount
   * must be above 0 (boot refuses 0): a relayed Solana send pays its fee in its own transaction,
   * and minAmount should cover the relayer's worst case at the caps (relayWorstCaseLamports; see
   * solana.relayMaxPriorityFeeMicroLamports).
   */
  fee?: FeeSchedule;
  faults: Fault[];
  /** The furthest validTo an agentpay-swap intent may carry, and what its 402 extra says. */
  maxValidToSeconds: number;
  /** Required on 'base-fork' (gas.ts prices L1 from it), refused on 'base'. */
  l1FeeFixture?: L1FeeFixture;
  /** How long a relay waits for its receipt. Default broadcast.ts's 120s. */
  receiptTimeoutMs?: number;
  /** How often unconfirmed relays are reconciled; 0 runs it at boot only. */
  reconcileIntervalMs: number;
  /**
   * How often the channel manager claims every batch-settlement voucher owed one. At most
   * MAX_CLAIM_INTERVAL_SECS, so a payer's withdrawal can never finalize past an unclaimed voucher.
   */
  claimIntervalSecs: number;
  /** How often the channel manager settles what its claims moved into the contract. */
  settleIntervalSecs: number;
  /**
   * A per-client-IP token bucket on GET /agentpay/v1/quote and POST /agentpay/v1/pay, the two
   * public routes that spend RPC (one bucket per IP across both). Off when absent.
   */
  rateLimit?: RateLimit;
  /** `exact` on Solana beside Base. Off when absent. */
  solana?: SolanaServeConfig;
}

export interface RouteSpecInput {
  /** USDC units: a bigint, an integer or its decimal string, or dollars as '$0.001'. */
  price: bigint | number | string;
  description: string;
  schemes?: readonly ServeScheme[];
}

export interface ServeConfigInput {
  network: 'base' | 'base-fork';
  rpcUrl: string;
  receiver: string;
  executorKey: string;
  routes: Record<string, RouteSpecInput>;
  dataDir: string;
  relayThirdParty?: boolean;
  /**
   * Required with relayThirdParty. Default bps 25, minAmount 0 (USDC units or '$0.01'); with a
   * `solana` block minAmount must be set above 0.
   */
  fee?: { bps?: number; minAmount?: bigint | number | string; to: string };
  faults?: readonly Fault[];
  maxValidToSeconds?: number;
  l1FeeFixture?: { l1Fee: bigint | number | string };
  receiptTimeoutMs?: number;
  reconcileIntervalMs?: number;
  /** Default CHANNEL_DEFAULTS.claimIntervalSecs (900); at most MAX_CLAIM_INTERVAL_SECS (85740). */
  claimIntervalSecs?: number;
  /** Default CHANNEL_DEFAULTS.settleIntervalSecs (3600). */
  settleIntervalSecs?: number;
  /** Off when absent. */
  rateLimit?: RateLimit;
  /** Off when absent. mint defaults to the network's USDC, transactionVersions to [0]. */
  solana?: SolanaServeConfigInput;
}

export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

/** Room for that claim's transaction to confirm. */
const CLAIM_MARGIN_SECS = 600;
/**
 * The longest claimIntervalSecs: a payer who starts a withdrawal right after a claim cannot
 * finalize it (withdrawDelay later) before the next claim, one tick late and slow to confirm, lands.
 */
export const MAX_CLAIM_INTERVAL_SECS: number =
  CHANNEL_DEFAULTS.withdrawDelay - TICK_SECS - CLAIM_MARGIN_SECS;

const USDC_DECIMALS = 6;
const ROUTE_KEY = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/;
// serve's own surface: a paid route may not shadow it.
const RESERVED_PATHS = /^\/(\.well-known\/agentpay\.json|agentpay\/)/;

/** USDC units from '$1.25' (at most 6 decimals) or from units as a decimal string. */
function usdcUnits(price: string): bigint | undefined {
  const dollars = /^\$(\d+)(?:\.(\d{1,6}))?$/.exec(price);
  if (dollars) {
    const [, whole = '0', frac = ''] = dollars;
    return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(frac.padEnd(USDC_DECIMALS, '0'));
  }
  return /^\d+$/.test(price) ? BigInt(price) : undefined;
}

const price = z.union([z.bigint(), z.int().nonnegative(), z.string()]).transform((v, ctx) => {
  const units = typeof v === 'string' ? usdcUnits(v) : BigInt(v);
  if (units === undefined || units <= 0n) {
    ctx.addIssue({ code: 'custom', message: 'expected a positive USDC price' });
    return z.NEVER;
  }
  return units;
});

const routeSpec = z.strictObject({
  price,
  description: z.string().min(1),
  schemes: z
    .array(z.enum(SCHEMES))
    .min(1)
    .optional()
    .transform((s): ServeScheme[] => SCHEMES.filter((name) => s === undefined || s.includes(name))),
});

const feeAddress = z
  .string()
  .refine((a) => isAddress(a, { strict: false }), 'expected a 20-byte address')
  .transform((a) => getAddress(a));

const feeSchedule = z.strictObject({
  bps: z.int().min(0).max(10_000).default(25),
  minAmount: z
    .union([z.bigint().nonnegative(), z.int().nonnegative(), z.string()])
    .default(0n)
    .transform((v, ctx) => {
      const units = typeof v === 'string' ? usdcUnits(v) : BigInt(v);
      if (units === undefined) {
        ctx.addIssue({ code: 'custom', message: 'expected USDC units or dollars' });
        return z.NEVER;
      }
      return units;
    }),
  to: feeAddress,
});

const relayRent = z.union([z.bigint(), z.int(), z.string()]).transform((v, ctx) => {
  const units = typeof v === 'string' ? usdcUnits(v) : BigInt(v);
  if (units === undefined || units <= 0n) {
    ctx.addIssue({
      code: 'custom',
      message:
        'expected a positive USDC amount; leave relayRentUsdc unset to refuse sends to a wallet with no token account',
    });
    return z.NEVER;
  }
  return units;
});

const solanaAddress = z
  .string()
  .refine((a) => isSolanaAddress(a), 'expected a base58 Solana address')
  .transform((a) => a as SolanaAddress);

const solanaConfig = z
  .strictObject({
    network: z.enum(SOLANA_NETWORKS, {
      error: `expected one of ${SOLANA_NETWORKS.join(', ')} (a local validator stands in as devnet's id)`,
    }),
    rpcUrl: z.url({ protocol: /^https?$/ }),
    payTo: solanaAddress,
    feePayerKeyFile: z.string().min(1),
    mint: solanaAddress.optional(),
    transactionVersions: z
      .array(z.union([z.literal(0), z.literal(1)]))
      .min(1)
      .default([0])
      .transform((v): (0 | 1)[] => ([0, 1] as const).filter((n) => v.includes(n))),
    ataCreationSponsored: z.boolean().default(false),
    relayFeeTo: solanaAddress.optional(),
    relayRentUsdc: relayRent.optional(),
    relayMaxComputeUnits: z.int().positive().max(SOLANA_MAX_COMPUTE_UNITS).optional(),
    relayMaxPriorityFeeMicroLamports: z.int().nonnegative().optional(),
  })
  .transform((s): SolanaServeConfig => ({ ...s, mint: s.mint ?? SOLANA_USDC[s.network] }));

const routeKey = z
  .string()
  .refine((k) => ROUTE_KEY.test(k), 'expected a route key like "GET /v1/echo"')
  .refine((k) => !RESERVED_PATHS.test(ROUTE_KEY.exec(k)?.[2] ?? ''), 'path is reserved by serve');

export const ServeConfigSchema: z.ZodType<ServeConfig, ServeConfigInput> = z
  .strictObject({
    network: z.enum(['base', 'base-fork']),
    rpcUrl: z.url({ protocol: /^(https?|wss?)$/ }),
    receiver: z
      .string()
      .refine((a) => isAddress(a, { strict: false }), 'expected a 20-byte address')
      .transform((a) => getAddress(a)),
    executorKey: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, 'expected a 32-byte private key')
      .transform((k) => k as Hex),
    routes: z
      .record(routeKey, routeSpec)
      .refine((r) => Object.keys(r).length > 0, 'expected at least one paid route'),
    dataDir: z.string().min(1),
    relayThirdParty: z.boolean().default(false),
    fee: feeSchedule.optional(),
    faults: z
      .array(z.enum(FAULTS))
      .default([])
      .transform((f) => [...f]),
    maxValidToSeconds: z.int().positive().default(MAX_VALID_TO_SECONDS),
    l1FeeFixture: L1FeeFixtureSchema.optional(),
    receiptTimeoutMs: z.int().positive().optional(),
    reconcileIntervalMs: z.int().nonnegative().default(DEFAULT_RECONCILE_INTERVAL_MS),
    claimIntervalSecs: z
      .int()
      .positive()
      .max(
        MAX_CLAIM_INTERVAL_SECS,
        `must be at most ${MAX_CLAIM_INTERVAL_SECS}s: the channels' withdrawDelay (${CHANNEL_DEFAULTS.withdrawDelay}s) less the channel manager's ${TICK_SECS}s tick and ${CLAIM_MARGIN_SECS}s for the claim to confirm, or a withdrawal can finalize before the claim`,
      )
      .default(CHANNEL_DEFAULTS.claimIntervalSecs),
    settleIntervalSecs: z.int().positive().default(CHANNEL_DEFAULTS.settleIntervalSecs),
    rateLimit: z
      .strictObject({ perMinute: z.int().positive(), burst: z.int().positive() })
      .optional(),
    solana: solanaConfig.optional(),
  })
  .superRefine((config, ctx) => {
    if (config.relayThirdParty && config.fee === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['fee'],
        message: 'relayThirdParty charges a fee: set fee.to (bps default 25, minAmount 0)',
      });
    }
    if (!config.relayThirdParty && config.fee !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['fee'],
        message: 'a fee is charged only on relayed payments: set relayThirdParty too',
      });
    }
    const { solana } = config;
    if (solana !== undefined && !config.relayThirdParty) {
      for (const key of [
        'relayFeeTo',
        'relayRentUsdc',
        'relayMaxComputeUnits',
        'relayMaxPriorityFeeMicroLamports',
      ] as const) {
        if (solana[key] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['solana', key],
            message: `${key} is read only by relayed sends: set relayThirdParty too`,
          });
        }
      }
    }
    // A relayed Solana send pays its fee leg in its own transaction, and a small send's fee is the
    // floor: a zero floor leaves the relayer paying its SOL for nothing.
    if (
      solana !== undefined &&
      config.relayThirdParty &&
      config.fee !== undefined &&
      config.fee.minAmount === 0n
    ) {
      const units = solana.relayMaxComputeUnits ?? RELAY_MAX_COMPUTE_UNITS;
      const price = solana.relayMaxPriorityFeeMicroLamports ?? RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS;
      ctx.addIssue({
        code: 'custom',
        path: ['fee', 'minAmount'],
        message: `fee.minAmount is 0: a relayed Solana send costs the relayer up to ${relayWorstCaseLamports(units, price)} lamports at its caps (2 signatures at ${LAMPORTS_PER_SIGNATURE} lamports, plus ceil(relayMaxComputeUnits ${units} x relayMaxPriorityFeeMicroLamports ${price} / 10^6) of priority fee) and serve knows no SOL price: set fee.minAmount to at least that many lamports' worth of USDC (units or dollars) at the SOL price you plan for`,
      });
    }
    // The executor only broadcasts: a fee paid to it would leave value on the relayer's key.
    // Refinements still run past a malformed field: compare only well-formed addresses.
    const executor = executorAddress(config.executorKey);
    const feeTo = config.fee?.to;
    if (
      feeTo !== undefined &&
      executor !== undefined &&
      isAddress(feeTo, { strict: false }) &&
      isAddressEqual(feeTo, executor)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['fee', 'to'],
        message: 'fee.to must not be the executor: the relayer holds no USDC',
      });
    }
  });

function executorAddress(key: Hex): Address | undefined {
  try {
    return privateKeyToAccount(key).address;
  } catch {
    return undefined;
  }
}

/** Parses serve's config; anything malformed or inconsistent throws a ZodError before boot. */
export function parseServeConfig(input: unknown): ServeConfig {
  return ServeConfigSchema.parse(input);
}
