/**
 * The switch and the destination: on unless the environment turns it off. The one place
 * `AGENTPAY_TELEMETRY` is read, by regular expression, never compared to a literal, so every
 * surface reads the same word the same way.
 */

/** `0`, `false`, `off` or `no` (any case) turns telemetry off; `log` prints and sends nothing. */
export const TELEMETRY_ENV = 'AGENTPAY_TELEMETRY';
/** An http(s) origin events go to instead of `TELEMETRY_ENDPOINT` (tests, the timing proof). */
export const TELEMETRY_ENDPOINT_ENV = 'AGENTPAY_TELEMETRY_ENDPOINT';
/**
 * The ingest's own hostname, so it can move or be blocked apart from wallet registration, which
 * stays on `https://agentpay.gg`.
 */
export const TELEMETRY_ENDPOINT = 'https://telemetry.agentpay.gg';
/** Where a batch is posted, under the endpoint. */
export const TELEMETRY_PATH = '/v1/telemetry';

/** `on`: spooled and sent; `off`: nothing made, kept or sent; `log`: printed to stderr only. */
export type TelemetryMode = 'on' | 'off' | 'log';

/** A process environment, or a copy of one. */
export type TelemetryEnv = Readonly<Record<string, string | undefined>>;

const OFF = /^\s*(?:0|false|off|no)\s*$/i;
const LOG = /^\s*log\s*$/i;
const BLANK = /^\s*$/;
/** `http(s)://host[:port]`, a trailing `/` at most: no user part, path, query or fragment. */
const ORIGIN = /^https?:\/\/[^/?#@\\\s]+\/?$/i;

/** The mode `AGENTPAY_TELEMETRY` names: anything but an off word or `log` (unset, `1`, a typo) is on. */
export function telemetryMode(env: TelemetryEnv): TelemetryMode {
  const raw = env[TELEMETRY_ENV] ?? '';
  if (OFF.test(raw)) return 'off';
  if (LOG.test(raw)) return 'log';
  return 'on';
}

/**
 * The origin batches go to: `AGENTPAY_TELEMETRY_ENDPOINT` when it is set and is an http(s) origin
 * (a scheme, a host and a port at most; a trailing `/` is allowed), else `TELEMETRY_ENDPOINT`. A
 * set value that is not such an origin answers undefined: send nowhere.
 */
export function telemetryEndpoint(env: TelemetryEnv): string | undefined {
  const raw = env[TELEMETRY_ENDPOINT_ENV] ?? '';
  if (BLANK.test(raw)) return TELEMETRY_ENDPOINT;
  const text = raw.trim();
  // Spelled as an origin before `new URL` forgives what is not one (`https:host`, backslashes).
  if (!ORIGIN.test(text)) return undefined;
  try {
    const url = new URL(text);
    return url.hostname === '' ? undefined : url.origin;
  } catch {
    return undefined;
  }
}
