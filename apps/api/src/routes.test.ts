import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADDR,
  AgentpayQuoteSchema,
  AgentpayWellKnownSchema,
  feeFor,
  fromWire,
} from '@agentpay/core';
import { HEALTH_PATH, LEDGER_FILE, parseServeConfig, QUOTE_PATH } from '@agentpay/serve';
import {
  type Client,
  createClient,
  custom,
  encodeFunctionResult,
  getAddress,
  type Hex,
  isAddressEqual,
  numberToHex,
  parseAbi,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  DEFAULT_BIND,
  DEFAULT_FEE_BPS,
  DEFAULT_PORT,
  ECHO_PATH,
  type Env,
  readApiConfig,
} from './config.ts';
import { INSTALL_LINE } from './landing.ts';
import { escapeHtml } from './page.ts';
import { type RunningApi, startApi } from './routes.ts';

// A key made for this run and a fresh treasury: nothing here reaches a chain.
const AUTH_KEY = generatePrivateKey();
const AUTH_ADDRESS = privateKeyToAccount(AUTH_KEY).address;
const TREASURY = getAddress('0x00000000000000000000000000000000000e2e01');
const FEE_WALLET = getAddress('0x00000000000000000000000000000000000e2e0f');
const THIRD_PARTY = getAddress('0x00000000000000000000000000000000000e2e03');
const BLOCK = 1_000n;
const BLOCK_TIME = 1_800_000_000;
const SWAP_GAS_USDC = 7n;

const QUOTER_ABI = parseAbi([
  'function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

const dirs: string[] = [];
const servers: Server[] = [];
let running: RunningApi | undefined;
let child: ChildProcess | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  child?.kill('SIGKILL');
  child = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-routes-'));
  dirs.push(dir);
  return dir;
}

function envFor(extra: Env = {}): Env {
  return {
    AGENTPAY_NETWORK: 'base-fork',
    AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:1',
    AGENTPAY_AUTH_KEY: AUTH_KEY,
    AGENTPAY_TREASURY: TREASURY,
    AGENTPAY_DATA_DIR: tempDir(),
    AGENTPAY_L1_FEE_WEI: '1000000000',
    AGENTPAY_DOCS_DIR: tempDir(),
    PORT: '0',
    ...extra,
  };
}

// The reads a 402 and the health route make; anything else fails like a dead RPC. `blockNumber`
// runs before each eth_blockNumber answer (a test holds one there).
function fakeChain(blockNumber: () => Promise<void> = async () => {}): Client {
  return createClient({
    chain: base,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        switch (method) {
          case 'eth_chainId':
            return numberToHex(base.id);
          case 'eth_blockNumber':
            await blockNumber();
            return numberToHex(BLOCK);
          case 'eth_getBlockByNumber':
            return { number: numberToHex(BLOCK), timestamp: numberToHex(BLOCK_TIME) };
          case 'eth_gasPrice':
            return numberToHex(1_000_000n);
          case 'eth_call': {
            const [tx] = params as [{ to: Hex }];
            if (isAddressEqual(tx.to, ADDR.QUOTER_V2)) {
              return encodeFunctionResult({
                abi: QUOTER_ABI,
                functionName: 'quoteExactOutputSingle',
                result: [SWAP_GAS_USDC, 0n, 0, 0n],
              });
            }
            return '0x';
          }
          default:
            throw new Error(`fake chain: unexpected RPC ${method}`);
        }
      },
    }),
  });
}

async function boot(env: Env = envFor(), client: Client = fakeChain()): Promise<RunningApi> {
  running = await startApi(readApiConfig(env), {
    client,
    onError: () => {},
    onChannelEvent: () => {},
  });
  return running;
}

/** What readApiConfig(env) throws. */
function refusalOf(env: Env): unknown {
  try {
    readApiConfig(env);
  } catch (error) {
    return error;
  }
  throw new Error('expected readApiConfig to throw');
}

describe('readApiConfig', () => {
  it('reads serve, the bind and the docs from env, on 127.0.0.1:18780 by default', () => {
    const env = envFor({
      PORT: undefined,
      AGENTPAY_CLAIM_INTERVAL_SECS: '30',
      AGENTPAY_SETTLE_INTERVAL_SECS: '120',
    });
    const config = readApiConfig(env);
    expect(config).toMatchObject({ port: DEFAULT_PORT, host: DEFAULT_BIND });
    expect(config.port).toBe(18780);
    expect(config.host).toBe('127.0.0.1');
    expect(config.docsDir).toBe(env.AGENTPAY_DOCS_DIR);
    const serve = parseServeConfig(config.serve);
    expect(serve).toMatchObject({
      network: 'base-fork',
      receiver: TREASURY,
      executorKey: AUTH_KEY,
      dataDir: env.AGENTPAY_DATA_DIR,
      l1FeeFixture: { l1Fee: 1_000_000_000n },
      claimIntervalSecs: 30,
      settleIntervalSecs: 120,
      relayThirdParty: false,
    });
    expect(serve.routes).toEqual({
      [`GET ${ECHO_PATH}`]: {
        price: 1000n,
        description: expect.any(String),
        schemes: ['exact', 'batch-settlement', 'agentpay-swap'],
      },
    });
    expect(readApiConfig(envFor({ AGENTPAY_BIND: '0.0.0.0', PORT: '8080' }))).toMatchObject({
      host: '0.0.0.0',
      port: 8080,
    });
  });

  it('names the required variables that are unset', () => {
    expect(() =>
      readApiConfig(envFor({ AGENTPAY_AUTH_KEY: undefined, AGENTPAY_TREASURY: '' })),
    ).toThrow('AGENTPAY_TREASURY, AGENTPAY_AUTH_KEY are not set');
    expect(() => readApiConfig(envFor({ PORT: 'eighty' }))).toThrow('PORT must be a whole number');
  });

  it('leaves a switch set to 0, false, no, off or empty off', () => {
    for (const off of ['0', 'false', 'FALSE', 'no', 'No', 'off', ' OFF ', '', undefined]) {
      const config = readApiConfig(envFor({ AGENTPAY_RELAY_THIRD_PARTY: off }));
      expect(parseServeConfig(config.serve).relayThirdParty).toBe(false);
    }
  });

  it('turns a switch set to 1, true, yes or on on', () => {
    for (const on of ['1', 'true', 'TRUE', 'yes', 'Yes', 'on', ' ON ']) {
      const env = envFor({ AGENTPAY_RELAY_THIRD_PARTY: on, AGENTPAY_FEE_TO: FEE_WALLET });
      expect(parseServeConfig(readApiConfig(env).serve).relayThirdParty).toBe(true);
    }
  });

  it.each(['enabled', 'disable', '2', 'y', 'n', 'of'])(
    'refuses a switch set to %s at boot, naming the variable and the value',
    (junk) => {
      const env = envFor({ AGENTPAY_RELAY_THIRD_PARTY: junk, AGENTPAY_FEE_TO: FEE_WALLET });
      expect(() => readApiConfig(env)).toThrow(
        `AGENTPAY_RELAY_THIRD_PARTY must be one of 1, true, yes, on, 0, false, no, off or empty, got '${junk}'`,
      );
    },
  );
});

describe('the telemetry store through env', () => {
  const CLICKHOUSE: Env = {
    AGENTPAY_CLICKHOUSE_URL: 'http://127.0.0.1:8123',
    AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
    AGENTPAY_CLICKHOUSE_PASSWORD: 'not-a-real-password',
  };

  it('configures no ClickHouse without AGENTPAY_CLICKHOUSE_URL, and boots', () => {
    expect(readApiConfig(envFor())).not.toHaveProperty('clickHouse');
    expect(
      readApiConfig(envFor({ AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest' })),
    ).not.toHaveProperty('clickHouse');
  });

  it('reads the ClickHouse the ingest writes to', () => {
    expect(readApiConfig(envFor(CLICKHOUSE)).clickHouse).toEqual({
      url: 'http://127.0.0.1:8123',
      database: 'agentpay',
      table: 'events',
      user: 'agentpay_ingest',
      password: 'not-a-real-password',
    });
  });

  it('refuses to boot with a URL and no user, or a table that is not an identifier', () => {
    expect(() =>
      readApiConfig(envFor({ ...CLICKHOUSE, AGENTPAY_CLICKHOUSE_USER: undefined })),
    ).toThrow('AGENTPAY_CLICKHOUSE_URL is set without AGENTPAY_CLICKHOUSE_USER');
    expect(() =>
      readApiConfig(envFor({ ...CLICKHOUSE, AGENTPAY_CLICKHOUSE_TABLE: 'events;' })),
    ).toThrow('AGENTPAY_CLICKHOUSE_TABLE must be a plain identifier');
  });
});

/** A ClickHouse HTTP interface on loopback: records each request, answers `status()`. */
async function fakeClickHouse(status: () => number = () => 200) {
  const received: { url: URL; headers: Record<string, unknown>; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({
        url: new URL(req.url ?? '/', 'http://clickhouse'),
        headers: req.headers,
        body,
      });
      const code = status();
      res.writeHead(code, { 'content-type': 'text/plain' });
      res.end(code === 200 ? '' : 'Code: 60. DB::Exception: Unknown table');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

function telemetryBatch() {
  const id = randomUUID();
  return {
    v: 2,
    install: randomUUID(),
    surface: 'cli',
    app: { version: '0.4.0' },
    runtime: { node: 'v24.0.0', platform: 'linux', arch: 'x64' },
    events: [
      {
        id: `${id.slice(0, 14)}7${id.slice(15)}`,
        type: 'cli.verb',
        at: '2026-11-24T09:30:00.000Z',
        invocation: randomUUID(),
        verb: 'sign-transaction',
        exit: 4,
        code: 'refused',
        rule: 'max_per_tx',
        ms: 41,
      },
    ],
  };
}

async function postTelemetry(url: string, body: unknown): Promise<Response> {
  return fetch(`${url}/v1/telemetry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('the telemetry ingest', () => {
  it('writes an accepted batch to the configured ClickHouse and answers 204', async () => {
    const clickHouse = await fakeClickHouse();
    const { url } = await boot(
      envFor({
        AGENTPAY_CLICKHOUSE_URL: clickHouse.url,
        AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
        AGENTPAY_CLICKHOUSE_PASSWORD: 'not-a-real-password',
      }),
    );
    const batch = telemetryBatch();
    const res = await postTelemetry(url, batch);
    expect(res.status).toBe(204);
    expect(clickHouse.received).toHaveLength(1);
    const [insert] = clickHouse.received;
    expect(insert?.url.searchParams.get('query')).toBe(
      'INSERT INTO agentpay.events FORMAT JSONEachRow',
    );
    expect(insert?.headers['x-clickhouse-user']).toBe('agentpay_ingest');
    expect(insert?.headers['x-clickhouse-key']).toBe('not-a-real-password');
    const row = JSON.parse(insert?.body ?? '') as Record<string, unknown>;
    expect(row).toMatchObject({
      event_id: batch.events[0]?.id,
      type: 'cli.verb',
      install: batch.install,
      verb: 'sign-transaction',
      op: null,
    });
  });

  it('answers 503 when ClickHouse refuses the insert, and when none is configured', async () => {
    const clickHouse = await fakeClickHouse(() => 500);
    const { url } = await boot(
      envFor({
        AGENTPAY_CLICKHOUSE_URL: clickHouse.url,
        AGENTPAY_CLICKHOUSE_USER: 'agentpay_ingest',
      }),
    );
    const res = await postTelemetry(url, telemetryBatch());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'STORE_UNAVAILABLE' });
    expect(clickHouse.received).toHaveLength(1);
    expect(clickHouse.received[0]?.headers).not.toHaveProperty('x-clickhouse-key');
    await running?.close();

    const none = await boot();
    const unstored = await postTelemetry(none.url, telemetryBatch());
    expect(unstored.status).toBe(503);
    expect(await unstored.json()).toMatchObject({ code: 'STORE_UNAVAILABLE' });
  });
});

describe('relay mode through env', () => {
  const RELAY: Env = {
    AGENTPAY_RELAY_THIRD_PARTY: '1',
    AGENTPAY_FEE_TO: FEE_WALLET,
  };

  it('turns relay mode and the quote route on, the fee at 25 bps with no floor by default', () => {
    const serve = parseServeConfig(readApiConfig(envFor(RELAY)).serve);
    expect(DEFAULT_FEE_BPS).toBe(25);
    expect(serve).toMatchObject({
      relayThirdParty: true,
      fee: { bps: 25, minAmount: 0n, to: FEE_WALLET },
    });
  });

  it('reads AGENTPAY_FEE_BPS and AGENTPAY_FEE_MIN (USDC units)', () => {
    const env = envFor({ ...RELAY, AGENTPAY_FEE_BPS: '30', AGENTPAY_FEE_MIN: '2500' });
    expect(parseServeConfig(readApiConfig(env).serve).fee).toEqual({
      bps: 30,
      minAmount: 2_500n,
      to: FEE_WALLET,
    });
    expect(() => readApiConfig(envFor({ ...RELAY, AGENTPAY_FEE_BPS: '2.5' }))).toThrow(
      'AGENTPAY_FEE_BPS must be a whole number',
    );
  });

  it('names AGENTPAY_FEE_TO as unset when relay mode is on without it', () => {
    expect(() => readApiConfig(envFor({ ...RELAY, AGENTPAY_FEE_TO: undefined }))).toThrow(
      'AGENTPAY_FEE_TO is not set',
    );
  });

  it.each<[string, Env, string]>([
    ['a fee without relay mode', { AGENTPAY_FEE_TO: FEE_WALLET }, 'fee'],
    ['a fee above 100%', { ...RELAY, AGENTPAY_FEE_BPS: '10001' }, 'fee'],
    ['a fee paid to the relayer itself', { ...RELAY, AGENTPAY_FEE_TO: AUTH_ADDRESS }, 'fee'],
  ])('refuses %s at boot', (_name, extra, key) => {
    const error = refusalOf(envFor(extra));
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues.map((i) => i.path[0])).toContain(key);
  });

  it('advertises the fee and quotes a third-party receiver with the live gas', async () => {
    const { url, served } = await boot(envFor(RELAY));
    const wellKnown = fromWire(
      AgentpayWellKnownSchema,
      await (await fetch(`${url}/.well-known/agentpay.json`)).json(),
    );
    expect(wellKnown).toMatchObject({
      receiver: TREASURY,
      relayThirdParty: true,
      fee: { bps: 25, minAmount: 0n, to: FEE_WALLET },
      quoteEndpoint: QUOTE_PATH,
    });
    const query = new URLSearchParams({
      receiver: THIRD_PARTY,
      buyAmount: '1000000',
      sellToken: ADDR.USDC,
    });
    const res = await fetch(`${url}${QUOTE_PATH}?${query}`);
    expect(res.status).toBe(200);
    const quote = fromWire(AgentpayQuoteSchema, await res.json());
    // One settlement's gas, quoted in USDC, on top of 25 bps of 1 USDC.
    const fee = feeFor(1_000_000n, { bps: 25, minAmount: 0n }, SWAP_GAS_USDC);
    expect(quote).toMatchObject({
      fee: { to: FEE_WALLET, amount: fee, gasUsdc: SWAP_GAS_USDC },
      sellAmountMax: 1_000_000n + fee,
      executor: served.relayer.executor,
    });
  });

  it('mounts no quote route and advertises no relay by default', async () => {
    const { url } = await boot();
    const wellKnown = (await (await fetch(`${url}/.well-known/agentpay.json`)).json()) as Record<
      string,
      unknown
    >;
    expect(wellKnown.relayThirdParty).toBe(false);
    expect(wellKnown).not.toHaveProperty('fee');
    expect(wellKnown).not.toHaveProperty('quoteEndpoint');
    const res = await fetch(`${url}${QUOTE_PATH}?receiver=${THIRD_PARTY}`);
    expect(res.status).toBe(404);
  });
});

describe('the api', () => {
  it('answers GET /v1/echo with a 402 offering all three schemes when unpaid', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}${ECHO_PATH}?msg=hi`);
    expect(res.status).toBe(402);
    const header = res.headers.get('payment-required');
    expect(header).not.toBeNull();
    const required = JSON.parse(Buffer.from(header as string, 'base64').toString('utf8')) as {
      accepts: { scheme: string; amount: string; payTo: string }[];
    };
    expect(required.accepts.map((a) => a.scheme)).toEqual([
      'exact',
      'batch-settlement',
      'agentpay-swap',
    ]);
    const [exact, batch, swap] = required.accepts;
    expect(exact).toMatchObject({ amount: '1000', payTo: TREASURY });
    expect(batch).toMatchObject({ amount: '1000' });
    // The swap asks the price plus one settlement's gas, quoted in USDC.
    expect(swap?.amount).toBe((1000n + SWAP_GAS_USDC).toString());
  });

  it('serves a health document of exactly six keys', async () => {
    const { url, served } = await boot();
    const res = await fetch(`${url}${HEALTH_PATH}`);
    expect(res.status).toBe(200);
    const health = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(health).sort()).toEqual(
      ['block', 'chainId', 'executor', 'receiver', 'schemes', 'version'].sort(),
    );
    expect(health).toMatchObject({
      block: BLOCK.toString(),
      chainId: 8453,
      receiver: TREASURY,
      executor: served.relayer.executor,
    });
  });

  it('reads the fork clock for its channel manager on base-fork', async () => {
    const { served } = await boot();
    await expect(served.channels.now()).resolves.toBe(BLOCK_TIME);
  });

  it('serves GET / and /llms.txt from the docs when present, 404 until then', async () => {
    const docs = tempDir();
    const { url } = await boot(envFor({ AGENTPAY_DOCS_DIR: docs }));
    expect((await fetch(`${url}/llms.txt`)).status).toBe(404);
    expect((await fetch(url)).status).toBe(404);

    writeFileSync(join(docs, 'llms.txt'), '# agentpay\n');
    writeFileSync(join(docs, 'index.md'), '# agentpay docs\n');
    mkdirSync(join(docs, 'private'));
    writeFileSync(join(docs, 'private', 'notes.md'), 'never served\n');
    const llms = await fetch(`${url}/llms.txt`);
    expect(llms.status).toBe(200);
    expect(llms.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await llms.text()).toBe('# agentpay\n');
    const index = await fetch(`${url}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toMatch(/^text\/markdown/);
    expect(await index.text()).toBe('# agentpay docs\n');
    const atDocs = await fetch(`${url}/docs`);
    expect(atDocs.headers.get('content-type')).toMatch(/^text\/markdown/);
    expect(await atDocs.text()).toBe('# agentpay docs\n');
    expect((await fetch(`${url}/private/notes.md`)).status).toBe(404);
  });

  it('gives a browser the landing at / and the docs page at /docs, and an agent the markdown at both', async () => {
    const env = envFor({ AGENTPAY_GA4_MEASUREMENT_ID: 'G-TEST1234' });
    const docs = env.AGENTPAY_DOCS_DIR as string;
    writeFileSync(join(docs, 'index.md'), '# agentpay docs\n\nPays **on Base**.\n');
    mkdirSync(join(docs, 'assets'));
    writeFileSync(
      join(docs, 'assets', 'logo-tile.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    const { url } = await boot(env);
    const browser = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

    const landing = await fetch(`${url}/`, { headers: browser });
    expect(landing.status).toBe(200);
    expect(landing.headers.get('content-type')).toMatch(/^text\/html/);
    expect(landing.headers.get('vary')).toMatch(/Accept/i);
    const home = await landing.text();
    expect(home).toContain(escapeHtml(INSTALL_LINE));
    expect(home).toContain('View on GitHub');
    expect(home).toContain('https://www.googletagmanager.com/gtag/js?id=G-TEST1234');
    expect(home).not.toContain('Pays <strong>on Base</strong>');

    const page = await fetch(`${url}/docs`, { headers: browser });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('vary')).toMatch(/Accept/i);
    const html = await page.text();
    expect(html).toContain('<h1 id="agentpay-docs">agentpay docs</h1>');
    expect(html).toContain('Pays <strong>on Base</strong>.');
    expect(html).toContain("fetch('/v1/wallets/'");
    expect(html).toContain('https://www.googletagmanager.com/gtag/js?id=G-TEST1234');

    // An agent: its fetch's */*, or text/markdown named, gets today's markdown at /.
    for (const headers of [{}, { accept: '*/*' }, { accept: 'text/markdown' }]) {
      const markdown = await fetch(`${url}/`, { headers });
      expect(markdown.headers.get('content-type')).toMatch(/^text\/markdown/);
      expect(await markdown.text()).toBe('# agentpay docs\n\nPays **on Base**.\n');
    }

    const icon = await fetch(`${url}/favicon.svg`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get('content-type')).toMatch(/^image\/svg\+xml/);
  });

  it('gives a browser the landing even before the docs are published, and the docs page 404', async () => {
    const { url } = await boot();
    const landing = await fetch(`${url}/`, { headers: { accept: 'text/html' } });
    expect(landing.status).toBe(200);
    expect(await landing.text()).not.toContain('googletagmanager');
    expect((await fetch(`${url}/docs`, { headers: { accept: 'text/html' } })).status).toBe(404);
  });

  it('drains in-flight requests on close, then closes the ledger', async () => {
    let held = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = await boot(
      envFor(),
      fakeChain(() => (held ? gate : Promise.resolve())),
    );
    // A keep-alive socket left idle by an earlier request must not hold the close open.
    expect((await fetch(`${api.url}${HEALTH_PATH}`)).status).toBe(200);
    held = true;
    const arrived = new Promise((resolve) => api.server.once('request', resolve));
    const inFlight = fetch(`${api.url}${HEALTH_PATH}`);
    await arrived;

    const started = Date.now();
    let closed = false;
    const closing = api.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    expect(api.served.ledger.getPayment('missing')).toBeUndefined();

    release();
    const res = await inFlight;
    expect(res.status).toBe(200);
    expect(res.headers.get('connection')).toBe('close');
    await closing;
    running = undefined;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(() => api.served.ledger.getPayment('missing')).toThrow();
    await expect(fetch(`${api.url}${HEALTH_PATH}`)).rejects.toThrow();
  });
});

describe('main', () => {
  const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

  function start(env: Env): { proc: ChildProcess; out: () => string; exited: Promise<number> } {
    let out = '';
    const proc = spawn(process.execPath, [MAIN], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    const exited = new Promise<number>((resolve) =>
      proc.once('exit', (code) => resolve(code ?? -1)),
    );
    return { proc, out: () => out, exited };
  }

  it('refuses to boot with a fee but relay mode off, before it listens', async () => {
    const { out, exited } = start(envFor({ AGENTPAY_FEE_TO: FEE_WALLET }));
    expect(await exited).toBe(1);
    expect(out()).toContain('refusing to boot:');
    expect(out()).toContain('set relayThirdParty too');
    expect(out()).not.toContain('listening');
  });

  it('refuses to boot with a switch it cannot read, before it listens', async () => {
    const { out, exited } = start(
      envFor({ AGENTPAY_RELAY_THIRD_PARTY: 'disabled', AGENTPAY_FEE_TO: FEE_WALLET }),
    );
    expect(await exited).toBe(1);
    expect(out()).toContain('refusing to boot: AGENTPAY_RELAY_THIRD_PARTY must be one of');
    expect(out()).toContain("got 'disabled'");
    expect(out()).not.toContain('listening');
  });

  it('drains on SIGTERM, closes sqlite and exits 0', async () => {
    const env = envFor();
    const { proc, out, exited } = start(env);
    const dataDir = env.AGENTPAY_DATA_DIR as string;
    await expect.poll(out, { timeout: 15_000 }).toContain('listening on http://127.0.0.1:');
    expect(existsSync(join(dataDir, `${LEDGER_FILE}-wal`))).toBe(true);
    proc.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(out()).toContain('SIGTERM: draining');
    expect(out()).toContain('closed');
    // A clean close checkpoints the WAL into the database and removes it.
    expect(existsSync(join(dataDir, LEDGER_FILE))).toBe(true);
    expect(existsSync(join(dataDir, `${LEDGER_FILE}-wal`))).toBe(false);
  }, 30_000);
});
