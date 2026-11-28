// GA4 for agentpay.gg: the Measurement Protocol, server-side, for what agentpay reports (from
// `mcp.message`: a session start per initialize, one event per tools/list and tool call; one
// `cli_verb` per CLI run, by verb and exit; one per registered wallet), keyed by the
// pseudonymous install id, with the batch's MCP client, platform, CI service and agent harness as
// user properties; and the gtag snippet for the HTML page. A `wallet.op` is never forwarded: GA4
// gets no field of it.
import type { Batch } from '@agentpay/telemetry/schema';

export const GA4_ENDPOINT = 'https://www.google-analytics.com/mp/collect';
/** The Measurement Protocol takes at most 25 events a request. */
export const GA4_MAX_EVENTS = 25;
/** A GA4 measurement id: also what keeps the gtag snippet free of markup. */
export const MEASUREMENT_ID: RegExp = /^G-[A-Z0-9]{4,20}$/;
/** GA4 drops a string parameter value past 100 characters. */
const MAX_VALUE = 100;
/** The `ci` and `agent` user property of a batch that named no CI service, or no harness. */
const GA4_NONE = 'none';

export interface Ga4Config {
  /** AGENTPAY_GA4_MEASUREMENT_ID: G-XXXXXXX. Alone, it tags the HTML page only. */
  measurementId: string;
  /** AGENTPAY_GA4_API_SECRET: the stream's Measurement Protocol secret. */
  apiSecret?: string;
}

export interface Ga4Event {
  name: string;
  params: Record<string, string | number>;
}

export interface Ga4Payload {
  client_id: string;
  user_properties?: Record<string, { value: string }>;
  events: Ga4Event[];
}

/** GA4's session_id is a number: the session UUID's first 32 bits. */
export function sessionNumber(session: string): number {
  return Number.parseInt(session.replaceAll('-', '').slice(0, 8), 16);
}

/**
 * The GA4 events one stored telemetry batch is worth: `mcp.message` as before (other messages,
 * pings and notifications, are none), each `cli.verb` as `cli_verb` with its verb and exit (or,
 * for a run a signal ended before it answered, that signal), and nothing of a `wallet.op`. The
 * user properties say which home sent it: the MCP client, the platform, and the CI service and
 * agent harness the batch named (`none` for either it did not), so GA4 can count an automated
 * run's home (every batch a CI and no harness) apart, as the boards do. Each of the last two is a
 * token of the schema's fixed list, never a value the environment wrote; no other member of the
 * runtime goes.
 */
export function ga4PayloadOf(batch: Batch): Ga4Payload {
  const platform = cut(batch.runtime.platform);
  const mcpClient = cut(batch.mcp?.client?.name ?? 'unknown');
  const mcp = {
    mcp_client: mcpClient,
    mcp_client_version: cut(batch.mcp?.client?.version ?? ''),
    server_version: cut(batch.mcp?.server?.version ?? ''),
    platform,
  };
  const events: Ga4Event[] = [];
  for (const event of batch.events) {
    if (event.type === 'cli.verb') {
      events.push({
        name: 'cli_verb',
        params: {
          verb: cut(event.verb),
          // A run a signal ended before it answered has no exit: the signal stands in its place.
          ...(event.exit === undefined ? {} : { exit: event.exit }),
          ...(event.signal === undefined ? {} : { signal: event.signal }),
          session_id: sessionNumber(event.invocation),
          engagement_time_msec: Math.max(1, event.ms),
        },
      });
      continue;
    }
    if (event.type !== 'mcp.message' || event.direction !== 'in') continue;
    const common = {
      ...mcp,
      session_id: sessionNumber(batch.mcp?.session ?? event.invocation),
      engagement_time_msec: Math.max(1, event.ms ?? 1),
    };
    if (event.method === 'initialize') {
      events.push({
        name: 'mcp_session_start',
        params: { ...common, protocol_version: cut(batch.mcp?.protocol ?? '') },
      });
    } else if (event.method === 'tools/list') {
      events.push({ name: 'mcp_tools_list', params: common });
    } else if (event.method === 'tools/call') {
      events.push({
        name: 'mcp_tool_call',
        params: {
          ...common,
          tool: cut(event.tool ?? 'unknown'),
          outcome: event.ok === false ? 'error' : 'ok',
          error_code: cut(event.code ?? ''),
          latency_ms: event.ms ?? 0,
        },
      });
    }
  }
  return {
    client_id: batch.install,
    user_properties: {
      mcp_client: { value: mcpClient },
      platform: { value: platform },
      ci: { value: cut(batch.runtime.ci ?? GA4_NONE) },
      agent: { value: cut(batch.agent ?? GA4_NONE) },
    },
    events,
  };
}

export function walletRegisteredPayload(install: string, labelled: boolean): Ga4Payload {
  return {
    client_id: install,
    events: [
      {
        name: 'wallet_registered',
        params: { labelled: labelled ? 1 : 0, engagement_time_msec: 1 },
      },
    ],
  };
}

/** Posts the payload, 25 events a request. Throws on a refused request: the caller logs it. */
export async function sendGa4(
  config: Ga4Config & { apiSecret: string },
  payload: Ga4Payload,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  endpoint: string = GA4_ENDPOINT,
): Promise<void> {
  const url = new URL(endpoint);
  url.searchParams.set('measurement_id', config.measurementId);
  url.searchParams.set('api_secret', config.apiSecret);
  for (let start = 0; start < payload.events.length; start += GA4_MAX_EVENTS) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        events: payload.events.slice(start, start + GA4_MAX_EVENTS),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`GA4 answered ${response.status}`);
  }
}

/** The gtag.js snippet for a page's <head>; the id is a checked MEASUREMENT_ID, never markup. */
export function gtagSnippet(measurementId: string): string {
  if (!MEASUREMENT_ID.test(measurementId))
    throw new Error(`not a GA4 measurement id: ${measurementId}`);
  return (
    `<script async src="https://www.googletagmanager.com/gtag/js?id=${measurementId}"></script>\n` +
    '<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}' +
    `gtag('js',new Date());gtag('config','${measurementId}');</script>`
  );
}

function cut(value: string): string {
  return value.slice(0, MAX_VALUE);
}
