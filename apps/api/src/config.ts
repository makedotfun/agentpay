// The api's whole config comes from the environment, checked by serve's parseServeConfig. Relay
// mode (a third-party receiver, for a fee, and the public quote route) is off unless switched on.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envSwitch } from '@agentpay/core';
import { parseServeConfig, type ServeConfigInput } from '@agentpay/serve';
import {
  type ClickHouseConfig,
  checkClickHouseIdentifier,
  checkClickHouseUrl,
  DEFAULT_CLICKHOUSE_DATABASE,
  DEFAULT_CLICKHOUSE_TABLE,
} from './clickhouse.ts';
import { type Ga4Config, MEASUREMENT_ID } from './ga4.ts';
import { type InstallFile, readInstallFile } from './install.ts';
import { TELEMETRY_DB_FILE } from './telemetry.ts';

export type Env = Record<string, string | undefined>;

export const DEFAULT_PORT = 18780;
/** Loopback unless AGENTPAY_BIND says otherwise (the container binds 0.0.0.0 inside). */
export const DEFAULT_BIND = '127.0.0.1';
/** The site's docs (docs/index.md, docs/llms.txt): the repo's docs/, from src/ and dist/ alike. */
export const DEFAULT_DOCS_DIR: string = fileURLToPath(new URL('../../../docs/', import.meta.url));

/** The e2e and demo route: echoes `?msg=` once paid. */
export const ECHO_PATH = '/v1/echo';
/** USDC units ($0.001). */
export const ECHO_PRICE = 1000n;
/** A relayed payment's fee, unless AGENTPAY_FEE_BPS says otherwise: 0.25% of buyAmount. */
export const DEFAULT_FEE_BPS = 25;

export interface ApiConfig {
  /**
   * serve()'s input, already checked by parseServeConfig. Kept unparsed: serve parses it again,
   * and its L1 fee schema takes the wei as a string, not the bigint a parse leaves.
   */
  serve: ServeConfigInput;
  port: number;
  host: string;
  /** GET / and /llms.txt serve index.md and llms.txt from here, when present. */
  docsDir: string;
  /** The wallet registry, and nothing else: `<AGENTPAY_DATA_DIR>/telemetry.sqlite`. */
  telemetryDb: string;
  /**
   * Where the telemetry ingest writes its events (AGENTPAY_CLICKHOUSE_*). Absent: POST
   * /v1/telemetry answers 503 STORE_UNAVAILABLE and clients keep their spool.
   */
  clickHouse?: ClickHouseConfig;
  /**
   * AGENTPAY_GA4_MEASUREMENT_ID tags the HTML page with gtag; AGENTPAY_GA4_API_SECRET with it
   * forwards MCP telemetry through the Measurement Protocol. Neither set: no GA4 at all.
   */
  ga4?: Ga4Config;
  /**
   * AGENTPAY_INSTALL_SERVE on (default off) and the one-file CLI built in AGENTPAY_INSTALL_DIR:
   * what GET /install/ serves (install.ts). Absent, no /install/ path exists.
   */
  install?: InstallFile;
}

// serve's required fields, by the variable each is read from.
const REQUIRED = {
  network: 'AGENTPAY_NETWORK',
  rpcUrl: 'AGENTPAY_BASE_RPC_URL',
  receiver: 'AGENTPAY_TREASURY',
  executorKey: 'AGENTPAY_AUTH_KEY',
  dataDir: 'AGENTPAY_DATA_DIR',
} as const;

function value(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

function wholeNumber(env: Env, name: string): number | undefined {
  const raw = value(env, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got '${raw}'`);
  return Number(raw);
}

/**
 * The api's config from `env`. AGENTPAY_RELAY_THIRD_PARTY turns relay mode on (it mounts the
 * quote route), which needs AGENTPAY_FEE_TO (AGENTPAY_FEE_BPS default 25, AGENTPAY_FEE_MIN in USDC
 * units default 0). AGENTPAY_RATE_LIMIT_PER_MIN limits each client IP on quote and pay
 * (AGENTPAY_RATE_LIMIT_BURST default: a minute's worth). AGENTPAY_INSTALL_SERVE serves the
 * one-file CLI from AGENTPAY_INSTALL_DIR when it is built there (install.ts). AGENTPAY_CLICKHOUSE_*
 * name the telemetry ingest's event store (readClickHouse).
 * Throws an Error naming a switch or a number it cannot read (a switch takes 1, true, yes or on,
 * and 0, false, no, off or empty) or a built CLI its own checksum does not match, then one naming
 * the required variables that are unset, then a ZodError for a malformed or inconsistent value.
 */
export function readApiConfig(env: Env = process.env): ApiConfig {
  const relayThirdParty = envSwitch(env, 'AGENTPAY_RELAY_THIRD_PARTY');
  const install = readInstallFile(env);
  const feeTo = value(env, 'AGENTPAY_FEE_TO');
  const feeBps = wholeNumber(env, 'AGENTPAY_FEE_BPS');
  const feeMin = value(env, 'AGENTPAY_FEE_MIN');
  const l1FeeWei = value(env, 'AGENTPAY_L1_FEE_WEI');
  const claimIntervalSecs = wholeNumber(env, 'AGENTPAY_CLAIM_INTERVAL_SECS');
  const settleIntervalSecs = wholeNumber(env, 'AGENTPAY_SETTLE_INTERVAL_SECS');
  const ratePerMin = wholeNumber(env, 'AGENTPAY_RATE_LIMIT_PER_MIN');
  const rateBurst = wholeNumber(env, 'AGENTPAY_RATE_LIMIT_BURST');
  const raw: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(REQUIRED).map(([key, name]) => [key, value(env, name)])),
    routes: {
      [`GET ${ECHO_PATH}`]: {
        price: ECHO_PRICE,
        description: 'Echoes ?msg= back: the e2e and demo route',
      },
    },
    relayThirdParty,
    // Mapped whenever any fee variable is set: serve refuses a fee without relay mode.
    fee:
      feeTo === undefined && feeBps === undefined && feeMin === undefined
        ? undefined
        : { to: feeTo, bps: feeBps ?? DEFAULT_FEE_BPS, minAmount: feeMin ?? '0' },
    // A fork prices L1 from a recorded fee (rule 8): the e2e passes one from its l1fee fixture.
    l1FeeFixture: l1FeeWei === undefined ? undefined : { l1Fee: l1FeeWei },
    claimIntervalSecs,
    settleIntervalSecs,
    // Off unless set. Mapped whenever either variable is set: serve refuses a burst alone.
    rateLimit:
      ratePerMin === undefined && rateBurst === undefined
        ? undefined
        : { perMinute: ratePerMin, burst: rateBurst ?? ratePerMin },
  };
  const serve = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));
  const missing: string[] = Object.values(REQUIRED).filter(
    (name) => value(env, name) === undefined,
  );
  // Relay mode is paid by its fee: the wallet it goes to is required with it.
  if (relayThirdParty && feeTo === undefined) missing.push('AGENTPAY_FEE_TO');
  try {
    parseServeConfig(serve);
  } catch (error) {
    if (missing.length === 0) throw error;
    throw new Error(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`);
  }
  const port = wholeNumber(env, 'PORT') ?? DEFAULT_PORT;
  if (port > 65_535) throw new Error(`PORT must be at most 65535, got ${port}`);
  const ga4 = readGa4(env);
  const clickHouse = readClickHouse(env);
  return {
    serve: serve as unknown as ServeConfigInput,
    port,
    host: value(env, 'AGENTPAY_BIND') ?? DEFAULT_BIND,
    docsDir: value(env, 'AGENTPAY_DOCS_DIR') ?? DEFAULT_DOCS_DIR,
    telemetryDb: join(value(env, REQUIRED.dataDir) as string, TELEMETRY_DB_FILE),
    ...(ga4 === undefined ? {} : { ga4 }),
    ...(clickHouse === undefined ? {} : { clickHouse }),
    ...(install === undefined ? {} : { install }),
  };
}

function readGa4(env: Env): Ga4Config | undefined {
  const measurementId = value(env, 'AGENTPAY_GA4_MEASUREMENT_ID');
  const apiSecret = value(env, 'AGENTPAY_GA4_API_SECRET');
  if (measurementId === undefined) {
    if (apiSecret !== undefined) {
      throw new Error('AGENTPAY_GA4_API_SECRET is set without AGENTPAY_GA4_MEASUREMENT_ID');
    }
    return undefined;
  }
  if (!MEASUREMENT_ID.test(measurementId)) {
    throw new Error(`AGENTPAY_GA4_MEASUREMENT_ID must look like G-XXXXXXX, got '${measurementId}'`);
  }
  return { measurementId, ...(apiSecret === undefined ? {} : { apiSecret }) };
}

/**
 * The event store's ClickHouse, from AGENTPAY_CLICKHOUSE_URL (its HTTP interface),
 * AGENTPAY_CLICKHOUSE_DATABASE (default `agentpay`), AGENTPAY_CLICKHOUSE_TABLE (default
 * `events`), AGENTPAY_CLICKHOUSE_USER and AGENTPAY_CLICKHOUSE_PASSWORD. No URL: none, and the
 * api boots with the ingest answering 503, whatever else is set. Throws on a URL that is not
 * plain http(s) (or carries credentials, a query or a fragment), a URL without a user, or a
 * database or table name that is not a plain identifier.
 */
export function readClickHouse(env: Env): ClickHouseConfig | undefined {
  const url = value(env, 'AGENTPAY_CLICKHOUSE_URL');
  if (url === undefined) return undefined;
  checkClickHouseUrl(url, 'AGENTPAY_CLICKHOUSE_URL');
  const database = value(env, 'AGENTPAY_CLICKHOUSE_DATABASE');
  const table = value(env, 'AGENTPAY_CLICKHOUSE_TABLE');
  const user = value(env, 'AGENTPAY_CLICKHOUSE_USER');
  const password = value(env, 'AGENTPAY_CLICKHOUSE_PASSWORD');
  if (user === undefined) {
    throw new Error('AGENTPAY_CLICKHOUSE_URL is set without AGENTPAY_CLICKHOUSE_USER');
  }
  return {
    url,
    database: checkClickHouseIdentifier(
      database ?? DEFAULT_CLICKHOUSE_DATABASE,
      'AGENTPAY_CLICKHOUSE_DATABASE',
    ),
    table: checkClickHouseIdentifier(
      table ?? DEFAULT_CLICKHOUSE_TABLE,
      'AGENTPAY_CLICKHOUSE_TABLE',
    ),
    user,
    ...(password === undefined ? {} : { password }),
  };
}
