import { readFileSync, statSync } from 'node:fs';
import { type Hex, parseUnits } from 'viem';

/**
 * Every variable the server reads itself. `@agentpay/telemetry` reads the telemetry switch
 * (`AGENTPAY_TELEMETRY`), and `@agentpay/wallet` reads the rest: the unlock
 * (`AGENTPAY_UNLOCK`, `AGENTPAY_PASSPHRASE_*`), the Solana RPC (`AGENTPAY_SOLANA_RPC_URL`), the
 * operator's budget (`AGENTPAY_BUDGET_PER_CALL`, `AGENTPAY_BUDGET_PER_DAY`, through the policy)
 * and a new channel's deposit (`AGENTPAY_CHANNEL_DEPOSIT`, through `pay`). Nothing else
 * configures it, and it never asks.
 */
export const ENV = {
  KEY_FILE: 'AGENTPAY_KEY_FILE',
  INLINE_KEY: 'AGENTPAY_PRIVATE_KEY',
  RPC_URL: 'AGENTPAY_BASE_RPC_URL',
  HOME: 'AGENTPAY_HOME',
} as const;

export type Env = Readonly<Record<string, string | undefined>>;

/** Missing or unsafe configuration: answered as a tool error, never as a prompt. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const KEY = /^(?:0x)?([0-9a-fA-F]{64})$/;
const USDC = /^\$?(\d+(?:\.\d{1,6})?)$/;

/**
 * The operator's own payer key (tier `plain-file`): `AGENTPAY_KEY_FILE`
 * (owner-only, refused when group or other has any access to it) or `AGENTPAY_PRIVATE_KEY`. Set,
 * it takes precedence over the vault's wallets on Base. Setting both is refused; the key itself
 * never reaches a message. `@agentpay/wallet` answers this key's address (`envKeyWallet`) but
 * hands out no EVM key, so the Base signer reads it here.
 */
export function loadPrivateKey(env: Env): Hex {
  const file = nonEmpty(env[ENV.KEY_FILE]);
  const inline = nonEmpty(env[ENV.INLINE_KEY]);
  if (file !== undefined && inline !== undefined) {
    throw new ConfigError(`set ${ENV.KEY_FILE} or ${ENV.INLINE_KEY}, not both`);
  }
  if (file !== undefined) return readKeyFile(file);
  if (inline !== undefined) return parseKey(inline, ENV.INLINE_KEY);
  throw new ConfigError(
    `no payer key: set ${ENV.KEY_FILE} to a 0600 file holding the hex key, or ${ENV.INLINE_KEY}`,
  );
}

/** Reads a key file, refusing one that is not a regular file or that group or other can access. */
function readKeyFile(path: string): Hex {
  const source = ENV.KEY_FILE;
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch (error) {
    throw new ConfigError(`${source} ${path}: ${(error as Error).message}`);
  }
  if (!stat.isFile()) throw new ConfigError(`${source} ${path} is not a regular file`);
  const mode = Number(stat.mode) & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new ConfigError(
      `${source} ${path} is mode 0${mode.toString(8)}: group or other can access it; ` +
        `run chmod 600 ${path}`,
    );
  }
  return parseKey(readFileSync(path, 'utf8'), `${source} ${path}`);
}

function parseKey(raw: string, source: string): Hex {
  const match = KEY.exec(raw.trim());
  if (match === null) throw new ConfigError(`${source} does not hold a 32-byte hex private key`);
  return `0x${match[1]}` as Hex;
}

export function loadRpcUrl(env: Env): string {
  const raw = nonEmpty(env[ENV.RPC_URL]);
  if (raw === undefined) {
    throw new ConfigError(`${ENV.RPC_URL} is not set: a Base mainnet (chainId 8453) RPC URL`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${ENV.RPC_URL} is not a URL`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new ConfigError(`${ENV.RPC_URL} must be http(s) or ws(s), not ${url.protocol}`);
  }
  return raw;
}

/** The pattern every USDC amount on the MCP surface matches: decimal dollars, 6 places at most. */
export const USDC_PATTERN: RegExp = USDC;

/**
 * Decimal USDC ("0.25", "$0.25", 0.25) to units, or undefined for anything else. The MCP surface
 * speaks dollars; the SDK under it speaks units.
 */
export function usdcUnits(value: string | number): bigint | undefined {
  const text = typeof value === 'number' ? numberText(value) : value.trim();
  const match = text === undefined ? null : USDC.exec(text);
  return match === null ? undefined : parseUnits(match[1] as string, 6);
}

function numberText(value: number): string | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  const text = String(value);
  return text.includes('e') ? undefined : text;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}
