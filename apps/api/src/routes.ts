// EZO as its own merchant: serve() mounted at '/', the paid echo route, the landing page and the
// static docs (as HTML for a browser), the telemetry ingest (into ClickHouse) and the wallet
// registry.
import { readFile } from 'node:fs/promises';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  HEALTH_PATH,
  type Served,
  type ServeOptions,
  serve,
  trustOneProxyHop,
} from '@agentpay/serve';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { type Client, createClient, http, webSocket } from 'viem';
import { getBlock } from 'viem/actions';
import { base } from 'viem/chains';
import {
  clickHouseStore,
  TELEMETRY_STORAGE_HEADER,
  type TelemetryStorage,
  telemetryStorageCheck,
  telemetryStorageLineOf,
} from './clickhouse.ts';
import { type ApiConfig, ECHO_PATH } from './config.ts';
import { installRouter } from './install.ts';
import { renderLanding } from './landing.ts';
import { renderPage } from './page.ts';
import { telemetryRouter, WalletRegistry } from './telemetry.ts';

/** How long close() lets in-flight requests finish before it drops their connections. */
export const DRAIN_TIMEOUT_MS = 10_000;

// The docs a path serves, from the published docs directory. Named one by one: nothing else in
// the directory is reachable. `/` and `/docs` both serve index.md to an agent; a browser gets the
// landing page at `/` and the docs as HTML at `/docs`.
const DOCS: Record<string, string> = {
  '/': 'index.md',
  '/docs': 'index.md',
  '/llms.txt': 'llms.txt',
  '/favicon.svg': 'assets/logo-tile.svg',
};

/**
 * True for a browser: it asks for text/html over text/markdown. An agent's fetch, which accepts
 * anything, or one that asks for text/markdown, does not.
 */
function wantsHtml(req: Request): boolean {
  return req.accepts(['text/markdown', 'text/html']) === 'text/html';
}

export interface Api {
  app: Express;
  served: Served;
  registry: WalletRegistry;
  /**
   * The telemetry tables' state (`unset`, `ok`, `unreachable`, `refused`, or the columns they
   * lack), as the health route's TELEMETRY_STORAGE_HEADER says it; a recent answer is reused.
   * Never rejects.
   */
  telemetryStorage: () => Promise<TelemetryStorage>;
}

/**
 * Ahead of serve's health route: sets TELEMETRY_STORAGE_HEADER on its answer, then lets serve
 * answer. A header rather than a key, since the health document is exactly six keys and its
 * readers refuse a seventh; whatever the state, the answer is serve's, so a table that lacks a
 * column never makes the api unhealthy.
 */
export function telemetryStorageHeader(storage: () => Promise<TelemetryStorage>): RequestHandler {
  return async (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader(TELEMETRY_STORAGE_HEADER, telemetryStorageLineOf(await storage()));
    next();
  };
}

export interface RunningApi extends Api {
  server: Server;
  /** http://host:port, as bound. */
  url: string;
  /** Stops accepting, drains in-flight requests, then closes serve (channels, then sqlite) and the wallet registry. */
  close(): Promise<void>;
}

function rpcClient(rpcUrl: string): Client {
  return createClient({
    chain: base,
    transport: /^wss?:/.test(rpcUrl) ? webSocket(rpcUrl) : http(rpcUrl),
  });
}

/**
 * The api's express app around a fresh serve(). On base-fork the channel manager reads the fork's
 * clock (its head block's timestamp), so the e2e's warps move claims and settles; on Base, the
 * wall clock.
 */
export function createApi(config: ApiConfig, options: ServeOptions = {}): Api {
  const client = options.client ?? rpcClient(config.serve.rpcUrl);
  const forkClock =
    config.serve.network === 'base-fork' && options.channelClock === undefined
      ? {
          channelClock: async () =>
            Number((await getBlock(client, { blockTag: 'latest' })).timestamp),
        }
      : {};
  const served = serve(config.serve, { ...options, client, ...forkClock });

  const app = express();
  app.disable('x-powered-by');
  // One hop from a loopback or private peer: behind a reverse proxy on the same host, reaching
  // the container through a port Docker publishes on 127.0.0.1, the peer the api sees is the
  // container network's gateway, and req.ip, the rate-limit key of serve and of the telemetry
  // ingest, is the client the proxy saw.
  app.set('trust proxy', trustOneProxyHop);
  // Ahead of serve's router: free docs never wait on the payment stack. An agent's fetch (*/*)
  // or text/markdown keeps the markdown at both paths; a browser asks for text/html.
  const measurementId = config.ga4?.measurementId;
  app.get('/', (req: Request, res: Response, next: NextFunction) => {
    res.vary('Accept');
    if (!wantsHtml(req)) {
      next();
      return;
    }
    res.type('html').send(renderLanding({ measurementId }));
  });
  app.get('/docs', async (req: Request, res: Response, next: NextFunction) => {
    res.vary('Accept');
    if (!wantsHtml(req)) {
      next();
      return;
    }
    let markdown: string;
    try {
      markdown = await readFile(join(config.docsDir, DOCS['/'] as string), 'utf8');
    } catch {
      next();
      return;
    }
    res.type('html').send(renderPage(markdown, { measurementId }));
  });
  for (const [path, file] of Object.entries(DOCS)) {
    app.get(path, (_req: Request, res: Response) => {
      res.sendFile(file, { root: config.docsDir }, (error) => {
        if (error === undefined || res.headersSent) return;
        res.status(404).json({ code: 'NOT_FOUND', detail: `${path} is not published yet` });
      });
    });
  }
  // The one-file CLI, only when AGENTPAY_INSTALL_SERVE is on and the file was built: otherwise
  // /install/ is as unknown as any other path.
  if (config.install !== undefined) app.use(installRouter(config.install));
  const registry = new WalletRegistry(config.telemetryDb);
  // With no ClickHouse configured, POST /v1/telemetry answers a valid batch 503
  // STORE_UNAVAILABLE and clients keep their spool.
  const events = config.clickHouse === undefined ? undefined : clickHouseStore(config.clickHouse);
  app.use(telemetryRouter({ registry, events, ga4: config.ga4 }));
  // Nothing is asked of ClickHouse until the first ask: main.ts asks once at boot.
  const telemetryStorage = telemetryStorageCheck(config.clickHouse);
  app.get(HEALTH_PATH, telemetryStorageHeader(telemetryStorage));
  app.use(served.router);
  // Reached only once serve's flow has verified the payment; it settles after this answers.
  app.get(ECHO_PATH, (req: Request, res: Response) => {
    const { msg } = req.query;
    res.json({ msg: typeof msg === 'string' ? msg : '' });
  });
  return { app, served, registry, telemetryStorage };
}

function listen(app: Express, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => {
      server.off('error', reject);
      resolve(server);
    });
    server.once('error', reject);
  });
}

/** createApi, listening on config.host:config.port. A failed bind closes serve again. */
export async function startApi(config: ApiConfig, options: ServeOptions = {}): Promise<RunningApi> {
  const api = createApi(config, options);
  let server: Server;
  try {
    server = await listen(api.app, config.port, config.host);
  } catch (error) {
    await api.served.close();
    api.registry.close();
    throw error;
  }
  const { address, port } = server.address() as AddressInfo;
  const url = `http://${address.includes(':') ? `[${address}]` : address}:${port}`;

  // Responses still to be written. Once closing, each goes out with `connection: close`, so its
  // keep-alive socket ends with it rather than idling until the keep-alive timeout.
  const open = new Set<ServerResponse>();
  let closing: Promise<void> | undefined;
  const hangUp = (res: ServerResponse): void => {
    if (!res.headersSent) res.setHeader('connection', 'close');
  };
  server.on('request', (_req, res: ServerResponse) => {
    if (closing !== undefined) hangUp(res);
    open.add(res);
    res.once('close', () => open.delete(res));
  });
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const drained = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const res of open) hangUp(res);
      server.closeIdleConnections();
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, DRAIN_TIMEOUT_MS);
        timer.unref();
      });
      await Promise.race([drained, timedOut]);
      clearTimeout(timer);
      await api.served.close();
      api.registry.close();
    })();
    return closing;
  };
  return { ...api, server, url, close };
}
