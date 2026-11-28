import {
  type AgentpayWellKnown,
  AgentpayWellKnownSchema,
  BASE,
  DEFAULT_DELEGATE,
  type FeeSchedule,
  HealthDocSchema,
  type Scheme,
  toWire,
} from '@agentpay/core';
import { Router } from 'express';
import type { Address, Client } from 'viem';
import { getBlockNumber } from 'viem/actions';
import pkg from '../../package.json' with { type: 'json' };
import { PAY_PATH } from './routes-pay.ts';

// What a payer reads before paying: the discovery document (who receives, who relays, which
// schemes, where /pay is, and in relay mode the fee and where to quote it) and a readiness
// probe that answers only while the chain does. With serve's `solana` block the document also
// carries a `solana` object (exact on Solana: its network, mint, payee and fee payer, and in relay
// mode the Solana send relay's routes and fee), and health's schemes list `exact@<CAIP-2>`.

export const WELL_KNOWN_PATH = '/.well-known/agentpay.json';
export const HEALTH_PATH = '/agentpay/v1/health';
export const SERVE_VERSION: string = pkg.version;

export interface MetaRoutesOptions {
  /** Read for the head block: health answers 503 while it cannot. */
  client: Client;
  receiver: Address;
  executor: Address;
  /** Every scheme some paid route accepts, in SCHEMES order. */
  schemes: readonly Scheme[];
  /**
   * Relay mode: the executor relays to any receiver for `fee`; `quoteEndpoint` is the quote route
   * serve mounts in relay mode (relayThirdParty). Unset, the document says relayThirdParty: false.
   */
  relay?: { fee: FeeSchedule; quoteEndpoint?: string };
  /** Health's version. Unset: AGENTPAY_RELEASE (the deployed sha), else SERVE_VERSION. */
  version?: string;
  /** exact on Solana (serve's `solana` block). Unset, neither document mentions Solana. */
  solana?: SolanaMeta;
}

/** What the discovery document says of Solana. */
export interface SolanaMeta {
  /** CAIP-2 id. */
  network: string;
  /** The mint a route's price is paid in. */
  asset: string;
  payTo: string;
  feePayer: string;
  /** Relay mode's send relay (relayThirdParty): its routes and what a relayed send pays. */
  relay?: {
    quoteEndpoint: string;
    payEndpoint: string;
    /** The fee wallet a relayed send's fee leg pays. */
    feeTo: string;
    fee: { bps: number; minAmount: bigint };
    /** Added to the fee when the recipient's token account is created; absent, none is. */
    rentUsdc?: bigint;
    /** The compute budget a relayed send may ask of the relayer: its limit and price caps. */
    maxComputeUnits: number;
    maxPriorityFeeMicroLamports: number;
  };
}

/** The document's `solana` object: amounts as decimal strings. */
function solanaWire(solana: SolanaMeta): Record<string, unknown> {
  const { relay } = solana;
  return {
    network: solana.network,
    schemes: ['exact'],
    asset: solana.asset,
    payTo: solana.payTo,
    feePayer: solana.feePayer,
    ...(relay === undefined
      ? {}
      : {
          relay: {
            quoteEndpoint: relay.quoteEndpoint,
            payEndpoint: relay.payEndpoint,
            feeTo: relay.feeTo,
            fee: { bps: relay.fee.bps, minAmount: relay.fee.minAmount.toString() },
            ...(relay.rentUsdc === undefined ? {} : { rentUsdc: relay.rentUsdc.toString() }),
            maxComputeUnits: relay.maxComputeUnits,
            maxPriorityFeeMicroLamports: relay.maxPriorityFeeMicroLamports,
          },
        }),
  };
}

export function metaRoutes(options: MetaRoutesOptions): Router {
  const wellKnown: AgentpayWellKnown = {
    v: 1,
    chainId: BASE.id,
    receiver: options.receiver,
    executor: options.executor,
    schemes: [...options.schemes],
    payEndpoint: PAY_PATH,
    delegate: DEFAULT_DELEGATE,
    relayThirdParty: options.relay !== undefined,
    ...(options.relay === undefined ? {} : { fee: options.relay.fee }),
    ...(options.relay?.quoteEndpoint === undefined
      ? {}
      : { quoteEndpoint: options.relay.quoteEndpoint }),
  };
  // The core schema reads Base's keys only: Solana's object rides beside them.
  const wellKnownWire = {
    ...toWire(AgentpayWellKnownSchema, wellKnown),
    ...(options.solana === undefined ? {} : { solana: solanaWire(options.solana) }),
  };
  const healthSchemes = [
    ...options.schemes,
    ...(options.solana === undefined ? [] : [`exact@${options.solana.network}`]),
  ];
  // The image bakes the release sha in (apps/api/Dockerfile); an empty one is no release, and
  // HealthDoc refuses an empty version.
  const version = options.version ?? (process.env.AGENTPAY_RELEASE || SERVE_VERSION);
  const router = Router();

  router.get(WELL_KNOWN_PATH, (_req, res) => {
    res.json(wellKnownWire);
  });

  router.get(HEALTH_PATH, async (_req, res) => {
    let block: bigint;
    try {
      block = await getBlockNumber(options.client, { cacheTime: 0 });
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      toWire(HealthDocSchema, {
        chainId: BASE.id,
        block: block.toString(),
        receiver: options.receiver,
        executor: options.executor,
        schemes: healthSchemes,
        version,
      }),
    );
  });

  return router;
}
