import { join } from 'node:path';
import { ADDR } from '@agentpay/core';
import { createChainReader } from '@agentpay/solana/rpc';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import {
  type HTTPRequestContext,
  type RouteConfig,
  type RoutesConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from '@x402/core/server';
import { ExactEvmScheme as ExactServerScheme } from '@x402/evm/exact/server';
import {
  declarePaymentIdentifierExtension,
  PAYMENT_IDENTIFIER,
  paymentIdentifierResourceServerExtension,
} from '@x402/extensions/payment-identifier';
import { type NextFunction, type Request, type Response, Router } from 'express';
import { type Address, type Client, createClient, http, webSocket } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { channelChain } from './channels/chain.ts';
import { type ChannelEvent, ChannelManager } from './channels/manager.ts';
import { refundRoutes } from './channels/refund.ts';
import {
  parseServeConfig,
  type RouteSpec,
  SCHEMES,
  type ServeConfig,
  type ServeConfigInput,
  type ServeScheme,
} from './config.ts';
import { resolveFaults } from './relayer/faults.ts';
import { GasPricer } from './relayer/gas.ts';
import { type ReconcileResult, Relayer } from './relayer/relayer.ts';
import type { RelayMode } from './relayer/verify.ts';
import {
  AGENTPAY_SWAP,
  AgentpaySwapServerScheme,
  omitUnpricedSwap,
} from './schemes/agentpay-swap.ts';
import { guardBatchSettlement } from './schemes/batch-settlement.ts';
import {
  CHANNELS_DIR,
  type InProcessFacilitator,
  inProcessFacilitator,
  MIN_DEPOSIT,
  NETWORK,
} from './server/facilitator.ts';
import { paymentFlow } from './server/flow.ts';
import { metaRoutes } from './server/meta.ts';
import { rateLimiter } from './server/rate-limit.ts';
import { payRoutes } from './server/routes-pay.ts';
import { QUOTE_PATH, quoteRoutes } from './server/routes-quote.ts';
import { SOLANA_PAY_PATH, SOLANA_QUOTE_PATH, solanaRoutes } from './server/routes-solana.ts';
import { type Ledger, openLedger } from './store/ledger.ts';
import {
  type SolanaFacilitator,
  type SolanaFacilitatorState,
  solanaExactAccept,
  solanaFacilitator,
} from './svm/facilitator.ts';
import { relayFeeWallet, SolanaRelay, solanaLandingChain, solanaReconciler } from './svm/relay.ts';

export const PACKAGE_NAME = '@agentpay/serve';

export {
  type BlockedEntry,
  type ChannelEvent,
  ChannelManager,
  type ClaimReport,
  type TickReport,
} from './channels/manager.ts';
export { REFUND_PATH, refundRoutes } from './channels/refund.ts';
export * from './config.ts';
export {
  DuplicatePendingError,
  OrphanedSettlementError,
  PAY_ROUTE,
  type ReconcileResult,
  Relayer,
  type SolanaReservationResolver,
  type SolanaResolution,
} from './relayer/relayer.ts';
export {
  AGENTPAY_SWAP,
  AgentpaySwapFacilitatorScheme,
  AgentpaySwapServerScheme,
  omitUnpricedSwap,
} from './schemes/agentpay-swap.ts';
export { BATCH_SETTLEMENT, guardBatchSettlement } from './schemes/batch-settlement.ts';
export {
  type InProcessFacilitator,
  inProcessFacilitator,
  MIN_DEPOSIT,
  NETWORK,
} from './server/facilitator.ts';
export { paymentDigest, paymentFlow } from './server/flow.ts';
export {
  HEALTH_PATH,
  metaRoutes,
  SERVE_VERSION,
  type SolanaMeta,
  WELL_KNOWN_PATH,
} from './server/meta.ts';
export {
  clientKey,
  type RateLimit,
  type RateLimiterOptions,
  rateLimiter,
} from './server/rate-limit.ts';
export { PAY_PATH, payRoutes } from './server/routes-pay.ts';
export { QUOTE_PATH, type QuoteRoutesOptions, quoteRoutes } from './server/routes-quote.ts';
export {
  SOLANA_PAY_PATH,
  SOLANA_QUOTE_PATH,
  type SolanaRelayQuoteWire,
  type SolanaRoutesOptions,
  solanaQuoteWire,
  solanaRoutes,
} from './server/routes-solana.ts';
export { trustOneProxyHop } from './server/trust-proxy.ts';
export * from './store/ledger.ts';
export {
  SOLANA_EXACT_MAX_TIMEOUT_SECONDS,
  type SolanaFacilitator,
  type SolanaFacilitatorState,
  solanaExactAccept,
  solanaFacilitator,
} from './svm/facilitator.ts';
export {
  relayFeeWallet,
  SOLANA_PAY_ROUTE,
  type SolanaLandingChain,
  type SolanaReconcilerOptions,
  SolanaRelay,
  type SolanaRelayOptions,
  type SolanaRelayQuote,
  type SolanaRelayReceipt,
  type SolanaSignatureStatus,
  solanaLandingChain,
  solanaReconciler,
  tokenAccountOf,
} from './svm/relay.ts';

/** exact's EIP-712 domain for Base USDC (EIP-3009 transferWithAuthorization). */
const USDC_DOMAIN = { name: 'USD Coin', version: '2' } as const;
const EXACT_MAX_TIMEOUT_SECONDS = 60;

export interface ServeOptions {
  /**
   * Where failures with no request to answer go (a reconcile pass, a 500), and each orphan
   * settlement: a charge that landed after a retry took its payment id. Default stderr.
   */
  onError?: (error: unknown) => void;
  /** Read the chain through this instead of config.rpcUrl (tests). */
  client?: Client;
  /** Each channel manager event. Default: the failures and blocks go to onError. */
  onChannelEvent?: (event: ChannelEvent) => void;
  /** The channel manager's clock, unix seconds. Default the wall clock; the e2e reads the fork's. */
  channelClock?: () => number | Promise<number>;
  /**
   * With config.solana: the facilitator's duplicate-settle cache, sponsored-rent ledger and pending
   * store, shared by every process of one payee. Default one of each in this process's memory.
   */
  solana?: SolanaFacilitatorState;
}

export interface Served {
  /** Mount at '/': the well-known document, health, /pay, and the paid routes' 402 flow. */
  router: Router;
  facilitator: InProcessFacilitator;
  relayer: Relayer;
  /**
   * Relay mode with a `solana` block: the relay for 0-SOL sends behind GET
   * /agentpay/v1/solana/quote and POST /agentpay/v1/solana/pay. Undefined otherwise.
   */
  solanaRelay?: SolanaRelay;
  ledger: Ledger;
  /**
   * Claims, settles and refunds batch-settlement channels; ticking from once `ready` settles
   * (tick() runs one by hand).
   */
  channels: ChannelManager;
  /** Settles once x402 has read the facilitator's supported kinds; paid routes wait on it. */
  ready: Promise<void>;
  /** Resolves relays left unconfirmed. Runs at boot and every config.reconcileIntervalMs. */
  reconcile(): Promise<ReconcileResult>;
  /**
   * Stops reconciling and the channel manager (a claim, settle or refund in flight finishes
   * first), then closes the ledger.
   */
  close(): Promise<void>;
}

/** The USDC amount a request's agentpay-swap payment offers, if it carries one. */
function offeredSwapAmount(context: HTTPRequestContext): bigint | undefined {
  const header = context.adapter.getHeader('payment-signature');
  if (header === undefined) return undefined;
  try {
    const { accepted } = decodePaymentSignatureHeader(header);
    return accepted.scheme === AGENTPAY_SWAP && /^\d+$/.test(accepted.amount)
      ? BigInt(accepted.amount)
      : undefined;
  } catch {
    return undefined;
  }
}

function acceptsOf(
  spec: RouteSpec,
  receiver: Address,
  maxValidToSeconds: number,
  pricer: GasPricer | undefined,
  solana: ServeConfig['solana'],
): RouteConfig['accepts'] {
  const amount = spec.price.toString();
  const accept = (scheme: ServeScheme): Exclude<RouteConfig['accepts'], unknown[]> => {
    switch (scheme) {
      case 'exact':
        return {
          scheme,
          network: NETWORK,
          payTo: receiver,
          price: { asset: ADDR.USDC, amount, extra: { ...USDC_DOMAIN } },
          maxTimeoutSeconds: EXACT_MAX_TIMEOUT_SECONDS,
          extra: { paymentFlow: 'upfront' },
        };
      case 'batch-settlement':
        return {
          scheme,
          network: NETWORK,
          payTo: receiver,
          // name/version: the deposit is an EIP-3009 authorization too.
          price: { asset: ADDR.USDC, amount, extra: { ...USDC_DOMAIN } },
          extra: { minDeposit: MIN_DEPOSIT },
        };
      case 'agentpay-swap':
        if (pricer === undefined) throw new Error('agentpay-swap needs a gas pricer');
        return {
          scheme,
          network: NETWORK,
          payTo: receiver,
          maxTimeoutSeconds: maxValidToSeconds,
          // The price plus the relay's gas. The quote moves with gas prices, so a payment
          // signed against an earlier 402 still matches while it covers today's quote. The gas
          // part rides in extra.gasUsdc: the payer's SDK offers headroom on it, so a gas rise
          // between the 402 and the paid retry does not challenge again.
          price: async (context: HTTPRequestContext) => {
            const gasUsdc = await pricer.gasUsdc();
            const quote = spec.price + gasUsdc;
            const offered = offeredSwapAmount(context);
            const asked = offered !== undefined && offered >= quote ? offered : quote;
            return {
              asset: ADDR.USDC,
              amount: asked.toString(),
              extra: { gasUsdc: gasUsdc.toString() },
            };
          },
        };
    }
  };
  const base = spec.schemes.map(accept);
  // Base's entries first, then exact on Solana for the same price.
  return solana !== undefined && spec.schemes.includes('exact')
    ? [...base, solanaExactAccept(solana, amount)]
    : base;
}

/**
 * Boots serve: the ledger, the relayer, the in-process x402 facilitator and the routes. Throws a
 * ZodError for a malformed or inconsistent config (relay mode without a fee, a fee without relay
 * mode), FORK_L1_PRICING for a fork without its L1-fee fixture, and, with config.solana, an Error
 * for a fee-payer key file that is unreadable, not mode 0600 or not solana-keygen JSON, or whose
 * fee payer is solana.payTo (or, in relay mode, the fee wallet solana.relayFeeTo).
 */
export function serve(input: ServeConfigInput | ServeConfig, options: ServeOptions = {}): Served {
  const config = parseServeConfig(input);
  const onError =
    options.onError ?? ((error: unknown) => console.error('[@agentpay/serve]', error));
  const client =
    options.client ??
    createClient({
      chain: base,
      transport: /^wss?:/.test(config.rpcUrl) ? webSocket(config.rpcUrl) : http(config.rpcUrl),
    });
  const offered = SCHEMES.filter((s) =>
    Object.values(config.routes).some((r) => r.schemes.includes(s)),
  );
  // Relay mode offers agentpay-swap through POST /pay to any receiver, paid route or not.
  const advertised = SCHEMES.filter(
    (s) => offered.includes(s) || (config.relayThirdParty && s === AGENTPAY_SWAP),
  );
  // Resolved first: a fork without its L1-fee fixture, or a fault hook without AGENTPAY_E2E=1,
  // must fail before anything opens.
  const pricer = advertised.includes(AGENTPAY_SWAP)
    ? new GasPricer({ client, network: config.network, l1FeeFixture: config.l1FeeFixture })
    : undefined;
  const faults = resolveFaults(config.faults);
  // The fee payer's key file and the payTo check, before anything opens too.
  const solana: SolanaFacilitator | undefined =
    config.solana === undefined ? undefined : solanaFacilitator(config.solana, options.solana);
  // Relay mode's Solana sends, for the same fee schedule: their fee wallet is never the fee payer
  // (relayFeeWallet throws), checked before anything opens too.
  const solanaSends =
    config.relayThirdParty && config.fee !== undefined && config.solana !== undefined && solana
      ? { config: config.solana, fee: config.fee, facilitator: solana }
      : undefined;
  if (solanaSends !== undefined)
    relayFeeWallet(solanaSends.config, solanaSends.facilitator.feePayer);
  // The fee reimburses the relayer's gas: its gas part is the pricer's quote, the same one the
  // 402s and quotes of this ~2 s Base block read (GAS_QUOTE_TTL_MS).
  const relay: RelayMode | undefined =
    config.relayThirdParty && config.fee !== undefined && pricer !== undefined
      ? { fee: config.fee, gasUsdc: () => pricer.gasUsdc() }
      : undefined;

  const ledger = openLedger({ dataDir: config.dataDir });
  const solanaReader =
    config.solana === undefined ? undefined : createChainReader({ rpcUrl: config.solana.rpcUrl });
  const relayer = new Relayer({
    client,
    executorKey: config.executorKey,
    receiver: config.receiver,
    ...(relay === undefined ? {} : { relay }),
    ledger,
    faults,
    maxValidToSeconds: config.maxValidToSeconds,
    pollingIntervalMs: client.pollingInterval,
    ...(config.receiptTimeoutMs === undefined ? {} : { receiptTimeoutMs: config.receiptTimeoutMs }),
    // A Solana exact reservation (an x402 payment or a relayed send) is resolved from the chain.
    ...(solana === undefined || config.solana === undefined || solanaReader === undefined
      ? {}
      : {
          solana: solanaReconciler({
            network: solana.network,
            feePayer: solana.feePayer,
            signer: solana.signer,
            reader: solanaReader,
            chain: solanaLandingChain(config.solana.rpcUrl),
          }),
        }),
    onError,
  });
  const solanaRelay =
    solanaSends === undefined
      ? undefined
      : new SolanaRelay({
          ...solanaSends,
          ledger,
          ...(solanaReader === undefined ? {} : { reader: solanaReader }),
          onError,
        });
  const facilitator = inProcessFacilitator({
    client,
    account: privateKeyToAccount(config.executorKey),
    relayer,
    receiver: config.receiver,
    channelsDir: join(config.dataDir, CHANNELS_DIR),
    ...(solana === undefined ? {} : { solana }),
  });

  const server = new x402ResourceServer(facilitator.client)
    .register(NETWORK, new ExactServerScheme())
    .register(NETWORK, facilitator.batchSettlement)
    .register(
      NETWORK,
      new AgentpaySwapServerScheme({
        executor: relayer.executor,
        maxValidToSeconds: config.maxValidToSeconds,
      }),
    )
    .registerExtension(paymentIdentifierResourceServerExtension);
  if (solana !== undefined) server.register(solana.network, solana.serverScheme);
  // A dead quote drops agentpay-swap from the 402, not the 402 itself.
  omitUnpricedSwap(server, onError);
  // Ahead of the flow's hooks: manual hooks run in the order they are registered.
  guardBatchSettlement(server, {
    signer: facilitator.signer,
    storage: facilitator.batchSettlement.getStorage(),
  });
  const routes: RoutesConfig = Object.fromEntries(
    Object.entries(config.routes).map(([key, spec]) => [
      key,
      {
        description: spec.description,
        accepts: acceptsOf(spec, config.receiver, config.maxValidToSeconds, pricer, config.solana),
        extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) },
      } satisfies RouteConfig,
    ]),
  );
  const httpServer = new x402HTTPResourceServer(server, routes);
  const flow = paymentFlow({
    server,
    http: httpServer,
    facilitator: facilitator.client,
    ledger,
    onError,
  });
  // With Solana, also the fee payer's key loaded and proved.
  const ready =
    solana === undefined
      ? httpServer.initialize()
      : Promise.all([httpServer.initialize(), solana.ready]).then(() => undefined);
  ready.catch(onError);

  const channels = new ChannelManager({
    facilitator: facilitator.client,
    storage: facilitator.batchSettlement.getStorage(),
    chain: channelChain(client),
    receiver: config.receiver,
    claimIntervalSecs: config.claimIntervalSecs,
    settleIntervalSecs: config.settleIntervalSecs,
    ...(options.channelClock === undefined ? {} : { now: options.channelClock }),
    onEvent:
      options.onChannelEvent ??
      ((event: ChannelEvent) => {
        if ('detail' in event) onError(new Error(`channels: ${event.type}: ${event.detail}`));
      }),
  });
  let closed = false;
  // Claims owe nothing to x402's init, so a failed one starts the manager too: vouchers left
  // unclaimed past a payer's withdrawal are lost.
  const startChannels = (): void => {
    if (!closed) channels.start();
  };
  ready.then(startChannels, startChannels).catch(onError);

  const router = Router();
  router.use(
    metaRoutes({
      client,
      receiver: config.receiver,
      executor: relayer.executor,
      schemes: advertised,
      // A relaying payee always has a quote route: it is where a payer reads the fee's gas part.
      ...(relay === undefined ? {} : { relay: { fee: relay.fee, quoteEndpoint: QUOTE_PATH } }),
      ...(solana === undefined || config.solana === undefined
        ? {}
        : {
            solana: {
              network: solana.network,
              asset: config.solana.mint,
              payTo: config.solana.payTo,
              feePayer: solana.feePayer,
              ...(solanaRelay === undefined
                ? {}
                : {
                    relay: {
                      quoteEndpoint: SOLANA_QUOTE_PATH,
                      payEndpoint: SOLANA_PAY_PATH,
                      feeTo: solanaRelay.feeTo,
                      fee: { bps: solanaRelay.fee.bps, minAmount: solanaRelay.fee.minAmount },
                      ...(solanaRelay.rentUsdc === undefined
                        ? {}
                        : { rentUsdc: solanaRelay.rentUsdc }),
                      maxComputeUnits: solanaRelay.maxComputeUnits,
                      maxPriorityFeeMicroLamports: solanaRelay.maxPriorityFeeMicroLamports,
                    },
                  }),
            },
          }),
    }),
  );
  // One bucket per client IP across quote and pay: the two public routes that spend RPC.
  const limiter = config.rateLimit === undefined ? undefined : rateLimiter(config.rateLimit);
  router.use(payRoutes(relayer, { onError, ...(limiter === undefined ? {} : { limiter }) }));
  if (relay !== undefined) {
    router.use(
      quoteRoutes({
        client,
        receiver: config.receiver,
        executor: relayer.executor,
        fee: relay.fee,
        gasUsdc: relay.gasUsdc,
        maxValidToSeconds: config.maxValidToSeconds,
        onError,
        ...(limiter === undefined ? {} : { limiter }),
      }),
    );
  }
  // Off unless relay mode and a solana block: both paths are then 404.
  if (solanaRelay !== undefined) {
    router.use(
      solanaRoutes(solanaRelay, { onError, ...(limiter === undefined ? {} : { limiter }) }),
    );
  }
  router.use(
    refundRoutes({
      manager: channels,
      signer: facilitator.signer,
      receiverAuthorizer: relayer.executor,
      faults: relayer.faults,
      onError,
    }),
  );
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ready;
    } catch (error) {
      next(error);
      return;
    }
    await flow(req, res, next);
  });

  let pass: Promise<unknown> = Promise.resolve();
  const reconcile = (): Promise<ReconcileResult> => {
    const run = relayer.reconcile();
    pass = run.catch(() => undefined);
    return run;
  };
  const tick = (): void => {
    reconcile().catch(onError);
  };
  tick();
  const timer =
    config.reconcileIntervalMs > 0 ? setInterval(tick, config.reconcileIntervalMs) : undefined;
  timer?.unref();

  return {
    router,
    facilitator,
    relayer,
    ...(solanaRelay === undefined ? {} : { solanaRelay }),
    ledger,
    channels,
    ready,
    reconcile,
    close: async () => {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      await channels.stop();
      await pass;
      ledger.close();
    },
  };
}
