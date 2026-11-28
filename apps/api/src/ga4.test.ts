import { randomUUID } from 'node:crypto';
import { CI_NAMES } from '@agentpay/telemetry/ci';
import {
  AGENTS,
  type Batch,
  type CliVerbEvent,
  type McpMessageEvent,
} from '@agentpay/telemetry/schema';
import { describe, expect, it } from 'vitest';
import { ga4PayloadOf, sendGa4 } from './ga4.ts';

const AT = '2026-11-25T12:00:00.000Z';

function eventId(): string {
  return randomUUID();
}

function verb(invocation: string): CliVerbEvent {
  return {
    id: eventId(),
    type: 'cli.verb',
    at: AT,
    invocation,
    verb: 'sign-transaction',
    exit: 0,
    ms: 41,
  };
}

function call(invocation: string): McpMessageEvent {
  return {
    id: eventId(),
    type: 'mcp.message',
    at: AT,
    invocation,
    direction: 'in',
    method: 'tools/call',
    tool: 'agentpay_fetch',
    ok: true,
    ms: 12,
  };
}

/** A batch of the MCP server's, run by a harness inside a CI service. */
function batchOf(): Batch {
  const invocation = randomUUID();
  return {
    v: 2,
    install: randomUUID(),
    surface: 'mcp',
    tier: 'encrypted-file',
    app: { version: '0.4.0' },
    runtime: { node: 'v24.0.0', platform: 'linux', arch: 'arm64', ci: 'github_actions' },
    agent: 'cursor-cli',
    mcp: {
      session: randomUUID(),
      client: { name: 'cursor', version: '2.1.0' },
      server: { name: 'agentpay', version: '0.4.0' },
      protocol: '2025-06-18',
    },
    events: [call(invocation), verb(invocation)],
  };
}

/** The batch with no CI service and no harness named: a person's run. */
function unmarked(batch: Batch): Batch {
  const { ci: _ci, ...runtime } = batch.runtime;
  const { agent: _agent, ...rest } = batch;
  return { ...rest, runtime };
}

describe('the user properties of what GA4 is sent', () => {
  it("are the MCP client, the platform, the batch's CI service and its agent harness", () => {
    expect(ga4PayloadOf(batchOf()).user_properties).toEqual({
      mcp_client: { value: 'cursor' },
      platform: { value: 'linux' },
      ci: { value: 'github_actions' },
      agent: { value: 'cursor-cli' },
    });
  });

  it('say none for a batch that named no CI service and no harness', () => {
    expect(ga4PayloadOf(unmarked(batchOf())).user_properties).toEqual({
      mcp_client: { value: 'cursor' },
      platform: { value: 'linux' },
      ci: { value: 'none' },
      agent: { value: 'none' },
    });
  });

  it("tell an automated run's batch (a CI, no harness) from a harness's inside a CI", () => {
    const batch = batchOf();
    const { agent: _agent, ...automated } = batch;
    const generic = { ...batch, runtime: { ...batch.runtime, ci: 'generic' as const } };

    expect(ga4PayloadOf(automated).user_properties).toMatchObject({
      ci: { value: 'github_actions' },
      agent: { value: 'none' },
    });
    expect(ga4PayloadOf(generic).user_properties).toMatchObject({
      ci: { value: 'generic' },
      agent: { value: 'cursor-cli' },
    });
  });

  it('take none from neither fixed list, so it never reads as a CI service or a harness', () => {
    expect(CI_NAMES).not.toContain('none');
    expect(AGENTS).not.toContain('none');
  });

  it('send no other member of the runtime, and change no event', () => {
    const batch = batchOf();
    const payload = ga4PayloadOf(batch);
    const otherRuntime = { ...batch, runtime: { ...batch.runtime, node: 'v22.1.0', arch: 'x64' } };

    expect(JSON.stringify(payload)).not.toMatch(/v24\.0\.0|arm64|"node"|"arch"/);
    expect(ga4PayloadOf(otherRuntime)).toEqual(payload);
    expect(payload.events).toEqual(ga4PayloadOf(unmarked(batch)).events);
    for (const event of payload.events) {
      expect(Object.keys(event.params)).not.toContain('ci');
      expect(Object.keys(event.params)).not.toContain('agent');
    }
  });

  it('ride every request of a batch split at 25 events', async () => {
    const batch = batchOf();
    const invocation = randomUUID();
    const many = {
      ...batch,
      events: Array.from({ length: 30 }, () => call(invocation)),
    };
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: URL, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;

    await sendGa4(
      { measurementId: 'G-TEST1234', apiSecret: 's3cret' },
      ga4PayloadOf(many),
      fetchImpl,
    );

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.user_properties).toEqual({
        mcp_client: { value: 'cursor' },
        platform: { value: 'linux' },
        ci: { value: 'github_actions' },
        agent: { value: 'cursor-cli' },
      });
    }
  });
});
