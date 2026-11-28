import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import type { KeyMatcher, OpTrace, Recorder, Sink, SinkLine } from './api.ts';
import * as host from './host.ts';
import { PACKAGE_NAME } from './index.ts';
import * as schema from './schema.ts';
import * as switches from './switch.ts';

describe('@agentpay/telemetry', () => {
  it('exports the name its manifest declares', () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
  });

  it('depends on zod alone, no workspace package', () => {
    expect(pkg.dependencies).toEqual({ zod: '4.6.7' });
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.engines.node).toBe('>=22');
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './*']);
  });

  it('exports every name of plan D1 for step 1, by module', () => {
    const names: Record<string, [Record<string, unknown>, string[]]> = {
      schema: [
        schema,
        [
          'ENVELOPE_VERSION',
          'EVENT_TYPES',
          'SURFACES',
          'TIER_NAMES',
          'WALLET_OPS',
          'OUTCOMES',
          'FEE_PAYERS',
          'RPC_ERROR_CLASSES',
          'RPC_FROM',
          'RPC_HOSTS',
          'AGENTS',
          'MAX_BATCH_EVENTS',
          'MAX_RPC_CALLS',
          'MAX_EVENT_BYTES',
          'MAX_TYPED_EVENT_BYTES',
          'FIELDS',
          'NEVER_SENT',
          'checkEnvelope',
          'checkEvent',
          'checkBatch',
          'zodSchemas',
          'zodSchemasBuilt',
          'schemaDigest',
          'txidShapeOf',
        ],
      ],
      switch: [
        switches,
        [
          'TELEMETRY_ENV',
          'TELEMETRY_ENDPOINT_ENV',
          'TELEMETRY_ENDPOINT',
          'TELEMETRY_PATH',
          'telemetryMode',
          'telemetryEndpoint',
        ],
      ],
      host: [host, ['rpcHostOf', 'originOf']],
    };
    for (const [module, [exports, expected]] of Object.entries(names)) {
      for (const name of expected) expect(exports[name], `${module}.${name}`).toBeDefined();
    }
  });

  it('builds the zod schemas only through zodSchemas(), never at load', () => {
    const six = [
      'EnvelopeSchema',
      'WalletOpSchema',
      'CliVerbSchema',
      'McpMessageSchema',
      'EventSchema',
      'BatchSchema',
    ];
    for (const name of six) expect(schema, name).not.toHaveProperty(name);
    expect(Object.keys(schema.zodSchemas()).sort()).toEqual([...six].sort());
    expect(schema.zodSchemas()).toBe(schema.zodSchemas());
  });

  it('pins the sizes of plan D1', () => {
    expect(schema.ENVELOPE_VERSION).toBe(2);
    expect(schema.MAX_BATCH_EVENTS).toBe(1000);
    expect(schema.MAX_RPC_CALLS).toBe(32);
    expect(schema.MAX_EVENT_BYTES).toBe(256 * 1024);
    expect(schema.MAX_TYPED_EVENT_BYTES).toBe(8 * 1024);
    expect(schema.WALLET_OPS).toHaveLength(20);
  });

  it('types the seams so a recorder, a sink and a matcher can be written to them', () => {
    const lines: SinkLine[] = [];
    const sink: Sink = {
      push: (line) => lines.push(line),
      closeSync: () => undefined,
      close: async () => undefined,
    };
    // `FingerprintMatcher` of @agentpay/wallet answers richer spans and hits: still a KeyMatcher.
    const matcher: KeyMatcher = {
      find: (text) => (text.includes('KEY') ? [{ start: 0, end: 3, wallet: 'main' }] : []),
      findInValue: () => undefined,
    };
    const trace: OpTrace = {
      set: () => undefined,
      phase: () => undefined,
      rpc: () => undefined,
      end: () => undefined,
    };
    const recorder: Recorder = {
      mode: 'on',
      invocation: '5f0e9d8c-0000-4c3d-8e2f-0000008d7e6f',
      op: () => trace,
      verb: () => undefined,
      message: () => undefined,
      tier: () => undefined,
      closeSync: () => sink.closeSync(),
      close: () => sink.close(),
    };
    recorder.op('send').end({ exit: 0 });
    expect(matcher.find('KEY')).toHaveLength(1);
    expect(lines).toEqual([]);
  });
});
