import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CI_NAMES } from './ci.ts';
import {
  type Batch,
  type CheckResult,
  type CliVerbEvent,
  checkBatch,
  checkEnvelope,
  checkEvent,
  ENVELOPE_VERSION,
  type Envelope,
  EVENT_TYPES,
  type EventType,
  FIELDS,
  type Field,
  type FieldPlace,
  MAX_BATCH_EVENTS,
  MAX_RPC_CALLS,
  type McpMessageEvent,
  type McpSession,
  type NameVersion,
  type OpMs,
  pruneEvent,
  schemaDigest,
  txidShapeOf,
  type WalletOpEvent,
  type WalletOpRpc,
  zodSchemas,
} from './schema.ts';

const {
  BatchSchema,
  CliVerbSchema,
  EnvelopeSchema,
  EventSchema,
  McpMessageSchema,
  WalletOpSchema,
} = zodSchemas();

/** The check's answer and the schema's, which must agree; the answer is returned. */
function agreeing(value: unknown, check: (value: unknown) => CheckResult, schema: z.ZodType) {
  const ok = check(value).ok;
  expect(ok, `the check and the schema on ${JSON.stringify(value)}`).toBe(
    schema.safeParse(value).success,
  );
  return ok;
}
const envelopeOk = (value: unknown): boolean => agreeing(value, checkEnvelope, EnvelopeSchema);
const eventOk = (value: unknown): boolean => agreeing(value, checkEvent, EventSchema);
const batchOk = (value: unknown): boolean => agreeing(value, checkBatch, BatchSchema);
/** A wallet.op: the event check, and the wallet.op schema as well as the event schema. */
function walletOpOk(value: unknown): boolean {
  const asOp = agreeing(value, checkEvent, WalletOpSchema);
  return eventOk(value) && asOp;
}

/** `schemaDigest()` of the table as built: a change to any field changes it, here and at the ingest. */
const DIGEST = '78738cb326db1afafcc9c111403e6a44457a42a65d5c9477eb6e4c30e14de911';
const INSTALL = '0b8f5c3e-0000-4f2b-9c7e-0000004a5b6c';
const INVOCATION = '5f0e9d8c-0000-4c3d-8e2f-0000008d7e6f';
const SESSION = 'a1b2c3d4-0000-4a7b-8c9d-0000003b4c5d';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIGNATURE =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const BASE = 'eip155:8453';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const EVM_TXID = `0x${'ab'.repeat(32)}`;

// Every field of every object, each typed `Required<…>`: the compiler holds the interfaces to these
// samples both ways, and the tests below hold the samples to FIELDS both ways.
const app = { version: '0.4.1' } satisfies Required<Envelope['app']>;
const runtime = {
  node: 'v24.12.0',
  platform: 'darwin',
  arch: 'arm64',
  ci: 'github_actions',
} satisfies Required<Envelope['runtime']>;
const client = { name: 'claude-ai', version: '1.2.3' } satisfies Required<NameVersion>;
const server = { name: 'agentpay', version: '0.4.1' } satisfies Required<NameVersion>;
const mcp = {
  session: SESSION,
  client,
  server,
  protocol: '2025-06-18',
} satisfies Required<McpSession>;
const envelope = {
  v: ENVELOPE_VERSION,
  install: INSTALL,
  surface: 'mcp',
  tier: 'os-store',
  app,
  runtime,
  agent: 'claude-code',
  mcp,
} satisfies Required<Envelope>;

const ms = { total: 41.5, unlock: 12, gate: 3.25, sign: 0.5 } satisfies Required<OpMs>;
const rpcRow = {
  method: 'getLatestBlockhash',
  ms: 88,
  ok: false,
  error_class: 'rate_limited',
  from: 'public',
  host: 'solana-mainnet',
} satisfies Required<WalletOpRpc>;

const walletOp = {
  id: '019abcde-0000-7345-8678-000000f01234',
  type: 'wallet.op',
  at: '2026-11-24T22:31:05.123Z',
  invocation: INVOCATION,
  op: 'sign_transaction',
  chain: SOLANA,
  rail: 'makefun-proxy',
  provider: 'none',
  origin: 'https://make.fun',
  asset: USDC,
  amount: '1000000',
  decimals: 6,
  fee_payer: 'self',
  outcome: 'signed',
  exit: 0,
  rule: 'per_tx_cap',
  txid: SIGNATURE,
  ms,
  rpc: [rpcRow],
  quote_id: 'q_01:abc',
  quoted_amount: '995000',
  realised_amount: '994812',
  fee_atomic: '1200',
} satisfies Required<WalletOpEvent>;

const cliVerb = {
  id: '019abcde-0000-7345-9678-000000f01235',
  type: 'cli.verb',
  at: '2026-11-24T22:31:05Z',
  invocation: INVOCATION,
  verb: 'policy payout add',
  exit: 4,
  code: 'refused',
  rule: 'payout_unlisted',
  ms: 120,
} satisfies Required<Omit<CliVerbEvent, 'signal'>>;

/** A run a signal ended before it answered: `signal` instead of `exit` and `code`, and no `rule`. */
const cliSignalled = {
  id: '019abcde-0000-7345-9678-000000f01237',
  type: 'cli.verb',
  at: '2026-11-24T22:31:07Z',
  invocation: INVOCATION,
  verb: 'sign-message',
  ms: 1003.5,
  signal: 'SIGTERM',
} satisfies Required<Omit<CliVerbEvent, 'exit' | 'code' | 'rule'>>;

const mcpMessage = {
  id: '019abcde-0000-7345-a678-000000f01236',
  type: 'mcp.message',
  at: '2026-11-24T22:31:06.5Z',
  invocation: INVOCATION,
  direction: 'in',
  method: 'tools/call',
  tool: 'agentpay_pay',
  ok: false,
  code: 'BUDGET_EXCEEDED',
  ms: 230,
  request: { url: '[redacted]', why: { bytes: 12 } },
  response: { isError: true },
} satisfies Required<McpMessageEvent>;

/** `runtime.ci` is optional on the wire: a batch whose run named no CI carries none. */
const minimalEnvelope: Envelope = {
  v: 2,
  install: INSTALL,
  surface: 'cli',
  app,
  runtime: { node: runtime.node, platform: runtime.platform, arch: runtime.arch },
};

function namesAt(...places: FieldPlace[]): string[] {
  return FIELDS.filter((field) => places.includes(field.where))
    .map((field) => field.name)
    .sort();
}

const keys = (value: object): string[] => Object.keys(value).sort();

describe('a batch of each type', () => {
  it('parses whole, every optional field present', () => {
    for (const event of [walletOp, cliVerb, mcpMessage]) {
      expect(batchOk({ ...envelope, events: [event] })).toBe(true);
    }
    expect(batchOk({ ...envelope, events: [walletOp, cliVerb, mcpMessage] })).toBe(true);
  });

  it('parses with only the required fields', () => {
    const op: Record<string, unknown> = { ...walletOp };
    for (const name of namesAt('wallet.op')) {
      const field = FIELDS.find((row) => row.where === 'wallet.op' && row.name === name);
      if (field?.required === false) delete op[name];
    }
    const batch = {
      ...minimalEnvelope,
      events: [op, { ...cliVerb, rule: undefined }, { ...mcpMessage, tool: undefined }],
    };
    expect(batchOk(JSON.parse(JSON.stringify(batch)))).toBe(true);
  });

  it('takes a Base payment through x402 as a wallet.op', () => {
    const basePay = {
      ...walletOp,
      op: 'pay',
      chain: BASE,
      rail: 'x402',
      asset: BASE_USDC,
      amount: '250000',
      decimals: 6,
      fee_payer: 'facilitator',
      outcome: 'submitted',
      txid: EVM_TXID,
      origin: 'https://api.example.com',
      rpc: undefined,
    } satisfies WalletOpEvent;
    expect(walletOpOk(basePay)).toBe(true);
    expect(batchOk({ ...minimalEnvelope, events: [basePay] })).toBe(true);
  });

  it('refuses an empty batch and one over MAX_BATCH_EVENTS', () => {
    expect(batchOk({ ...envelope, events: [] })).toBe(false);
    const events = Array.from({ length: MAX_BATCH_EVENTS }, () => cliVerb);
    expect(batchOk({ ...envelope, events })).toBe(true);
    expect(batchOk({ ...envelope, events: [...events, cliVerb] })).toBe(false);
  });
});

describe('what the wire refuses', () => {
  it('an unknown envelope field, at any depth', () => {
    expect(envelopeOk(envelope)).toBe(true);
    for (const bad of [
      { ...envelope, hostname: 'box' },
      { ...envelope, app: { ...app, commit: 'abc' } },
      { ...envelope, runtime: { ...runtime, cwd: '/home/me' } },
      { ...envelope, mcp: { ...mcp, user: 'me' } },
      { ...envelope, mcp: { ...mcp, client: { ...client, path: '/x' } } },
    ]) {
      expect(envelopeOk(bad)).toBe(false);
      expect(batchOk({ ...bad, events: [cliVerb] })).toBe(false);
    }
  });

  it('a runtime.ci off the fixed list, and takes each token of it or none', () => {
    for (const ci of [...CI_NAMES, undefined]) {
      expect(envelopeOk({ ...envelope, runtime: { ...runtime, ci } }), String(ci)).toBe(true);
    }
    // The boolean it replaced, a number, a token's other spellings, a value an environment holds.
    for (const ci of [
      true,
      false,
      'true',
      'false',
      1,
      0,
      null,
      {},
      [],
      '',
      'GITHUB_ACTIONS',
      'github-actions',
      'woodpecker',
      'generic ',
    ]) {
      const bad = { ...envelope, runtime: { ...runtime, ci } };
      expect(envelopeOk(bad), JSON.stringify(ci)).toBe(false);
      expect(batchOk({ ...bad, events: [cliVerb] }), JSON.stringify(ci)).toBe(false);
    }
    expect(checkEnvelope({ ...envelope, runtime: { ...runtime, ci: true } })).toMatchObject({
      ok: false,
      path: 'runtime.ci',
    });
    expect(checkEnvelope({ ...envelope, runtime: { ...runtime, ci: 'woodpecker' } })).toMatchObject(
      { ok: false, path: 'runtime.ci' },
    );
  });

  it('an envelope of another version, and the events member on the envelope alone', () => {
    expect(envelopeOk({ ...envelope, v: 1 })).toBe(false);
    expect(envelopeOk({ ...envelope, events: [cliVerb] })).toBe(false);
  });

  it('an unknown event field, at any depth', () => {
    for (const bad of [
      { ...walletOp, memo: 'hello' },
      { ...walletOp, ms: { ...ms, network: 4 } },
      { ...walletOp, rpc: [{ ...rpcRow, url: 'https://rpc.example.com/KEY' }] },
      { ...cliVerb, argv: ['pay'] },
      { ...mcpMessage, session: SESSION },
    ]) {
      expect(eventOk(bad)).toBe(false);
      expect(batchOk({ ...envelope, events: [bad] })).toBe(false);
    }
  });

  it('an unknown event type', () => {
    for (const type of ['wallet.address', 'cli', '', undefined]) {
      const bad = { ...cliVerb, type };
      expect(eventOk(bad)).toBe(false);
      expect(batchOk({ ...envelope, events: [bad] })).toBe(false);
    }
  });

  it('a wallet.op carrying an address or a wallet', () => {
    const address = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    expect(walletOpOk({ ...walletOp, address })).toBe(false);
    expect(walletOpOk({ ...walletOp, wallet: 'main' })).toBe(false);
    expect(eventOk({ ...walletOp, wallet: 'main' })).toBe(false);
  });

  it('an origin with a port, a path, a query or a user part', () => {
    for (const origin of [
      'https://make.fun:8443',
      'https://make.fun/api',
      'https://make.fun/',
      'https://make.fun?x=1',
      'https://user@make.fun',
      'https://user:pw@make.fun',
      'ftp://make.fun',
      'make.fun',
    ]) {
      expect(walletOpOk({ ...walletOp, origin }), origin).toBe(false);
    }
    for (const origin of ['https://make.fun', 'http://127.0.0.1', 'http://[::1]']) {
      expect(walletOpOk({ ...walletOp, origin }), origin).toBe(true);
    }
  });

  it(`more than ${MAX_RPC_CALLS} rpc rows`, () => {
    const rows = Array.from({ length: MAX_RPC_CALLS }, () => rpcRow);
    expect(walletOpOk({ ...walletOp, rpc: rows })).toBe(true);
    expect(walletOpOk({ ...walletOp, rpc: [...rows, rpcRow] })).toBe(false);
  });

  it('closed sets and patterns', () => {
    for (const bad of [
      { ...walletOp, op: 'signTransaction' },
      { ...walletOp, exit: 9 },
      { ...walletOp, exit: 1.5 },
      { ...walletOp, provider: 'jupiter' },
      { ...walletOp, outcome: 'landed' },
      { ...walletOp, amount: '-1' },
      { ...walletOp, amount: '01' },
      { ...walletOp, amount: '1.5' },
      { ...walletOp, chain: 'solana' },
      { ...walletOp, txid: 'not a signature' },
      { ...walletOp, rule: 'Per tx cap' },
      { ...walletOp, ms: { ...ms, total: -1 } },
      { ...walletOp, ms: { ...ms, total: Number.POSITIVE_INFINITY } },
      { ...walletOp, id: INVOCATION },
      { ...walletOp, at: '2026-11-24 22:31:05' },
      { ...cliVerb, verb: 'pay --max-price 5' },
      { ...cliVerb, verb: 'Pay' },
      { ...cliVerb, code: 'refused_by_policy' },
      { ...mcpMessage, direction: 'both' },
      { ...mcpMessage, method: '' },
    ]) {
      expect(eventOk(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('a cli.verb a signal ended before its answer line', () => {
  const { exit: _exit, code: _code, rule: _rule, ...unanswered } = cliVerb;

  it('takes `signal` in place of `exit` and `code`, alone and in a batch', () => {
    expect(eventOk(cliSignalled)).toBe(true);
    expect(agreeing(cliSignalled, checkEvent, CliVerbSchema)).toBe(true);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      expect(eventOk({ ...cliSignalled, signal }), signal).toBe(true);
    }
    expect(batchOk({ ...minimalEnvelope, events: [cliVerb, cliSignalled] })).toBe(true);
  });

  it('refuses `signal` beside an exit or its word, naming the field and never the value', () => {
    expect(eventOk({ ...cliSignalled, exit: 0, code: 'signed' })).toBe(false);
    expect(checkEvent({ ...cliSignalled, exit: 0, code: 'signed' })).toEqual({
      ok: false,
      path: 'exit',
      why: 'present beside its alternative',
    });
    expect(checkEvent({ ...cliSignalled, code: 'signed' })).toEqual({
      ok: false,
      path: 'code',
      why: 'present beside its alternative',
    });
    expect(checkEvent({ ...cliVerb, signal: 'SIGINT' })).toEqual({
      ok: false,
      path: 'exit',
      why: 'present beside its alternative',
    });
    expect(agreeing({ ...cliVerb, signal: 'SIGINT' }, checkEvent, CliVerbSchema)).toBe(false);
    expect(batchOk({ ...minimalEnvelope, events: [{ ...cliSignalled, exit: 1 }] })).toBe(false);
  });

  it('refuses a run with neither an exit nor a signal, or half an answer', () => {
    expect(checkEvent(unanswered)).toEqual({ ok: false, path: 'exit', why: 'required' });
    expect(eventOk(unanswered)).toBe(false);
    expect(eventOk({ ...unanswered, exit: 0 })).toBe(false);
    expect(checkEvent({ ...unanswered, exit: 0 })).toEqual({
      ok: false,
      path: 'code',
      why: 'required',
    });
    expect(eventOk({ ...unanswered, code: 'signed' })).toBe(false);
  });

  it('refuses a signal it does not record: SIGKILL cannot be caught', () => {
    for (const signal of ['SIGKILL', 'SIGUSR1', 'sigterm', 'TERM', 15]) {
      expect(eventOk({ ...cliSignalled, signal }), String(signal)).toBe(false);
    }
  });

  it('prunes a signal the table refuses beside an exit, and the answered run passes', () => {
    const answered = pruneEvent(JSON.parse(JSON.stringify({ ...cliVerb, signal: 'SIGKILL' })));
    expect(answered).not.toHaveProperty('signal');
    expect(checkEvent(answered)).toEqual({ ok: true });
    // With no exit to fall back on, the run is left with neither, and the check refuses it.
    const neither = pruneEvent(JSON.parse(JSON.stringify({ ...cliSignalled, signal: 'SIGKILL' })));
    expect(checkEvent(neither)).toEqual({ ok: false, path: 'exit', why: 'required' });
    // A valid exit beside a valid signal is no field's own fault: pruning keeps both, and the
    // check refuses the event whole.
    const both = pruneEvent({ ...cliSignalled, exit: 0, code: 'signed' });
    expect(both).toMatchObject({ exit: 0, code: 'signed', signal: 'SIGTERM' });
    expect(checkEvent(both).ok).toBe(false);
  });
});

describe('txidShapeOf', () => {
  it("keeps a transaction id only in its chain's shape", () => {
    expect(txidShapeOf(SOLANA, SIGNATURE)).toBe(true);
    expect(txidShapeOf('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', SIGNATURE)).toBe(true);
    expect(txidShapeOf(SOLANA, EVM_TXID)).toBe(false);
    expect(txidShapeOf(SOLANA, SIGNATURE.slice(0, 60))).toBe(false);
    expect(txidShapeOf(BASE, EVM_TXID)).toBe(true);
    expect(txidShapeOf(BASE, EVM_TXID.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(txidShapeOf(BASE, SIGNATURE)).toBe(false);
    expect(txidShapeOf(BASE, `${EVM_TXID}00`)).toBe(false);
  });

  it('answers false for a chain of an unknown family, or no CAIP-2 id', () => {
    expect(txidShapeOf('cosmos:cosmoshub-4', EVM_TXID)).toBe(false);
    expect(txidShapeOf('bip122:000000000019d6689c085ae165831e93', EVM_TXID)).toBe(false);
    expect(txidShapeOf('solana', SIGNATURE)).toBe(false);
    expect(txidShapeOf('constructor:x', EVM_TXID)).toBe(false);
    expect(txidShapeOf('', '')).toBe(false);
  });

  it('agrees with the wallet.op txid field', () => {
    const txid = FIELDS.find((field) => field.where === 'wallet.op' && field.name === 'txid');
    expect(Object.keys(txid?.byFamily ?? {}).sort()).toEqual(['eip155', 'solana']);
    for (const [chain, text] of [
      [SOLANA, SIGNATURE],
      [BASE, EVM_TXID],
    ] as const) {
      expect(txidShapeOf(chain, text)).toBe(true);
      expect(walletOpOk({ ...walletOp, chain, txid: text })).toBe(true);
    }
  });
});

describe('pruneEvent', () => {
  /** A copy of `event` pruned: the table's own rows say what goes. */
  const pruned = (event: object): Record<string, unknown> =>
    pruneEvent(JSON.parse(JSON.stringify(event)) as Record<string, unknown>);

  it('leaves an event the table takes as it is, key for key', () => {
    for (const event of [walletOp, cliVerb, cliSignalled, mcpMessage]) {
      expect(pruned(event)).toEqual(event);
      expect(Object.keys(pruned(event))).toEqual(Object.keys(event));
    }
  });

  it('removes each optional field the table refuses, and the event then passes', () => {
    const bad = {
      ...walletOp,
      chain: 'solana:not-a-chain',
      origin: 'https://under_score.example',
      rail: 'Not A Rail',
      asset: 'not an asset',
      amount: '1.5',
      decimals: 300,
      rule: 'Not A Rule',
      quote_id: 7,
    };
    expect(checkEvent(bad).ok).toBe(false);
    const kept = pruned(bad);
    const gone = ['chain', 'origin', 'rail', 'asset', 'amount', 'decimals', 'rule', 'quote_id'];
    for (const key of gone) expect(kept, key).not.toHaveProperty(key);
    expect(kept).toMatchObject({ op: walletOp.op, exit: walletOp.exit, ms: walletOp.ms });
    expect(checkEvent(kept)).toEqual({ ok: true });
    const verb = pruned({ ...cliVerb, rule: 'Not A Rule' });
    expect(verb).not.toHaveProperty('rule');
    expect(checkEvent(verb)).toEqual({ ok: true });
  });

  it('holds a txid to the shape of the chain the event names, by its family', () => {
    expect(pruned({ ...walletOp, chain: SOLANA, txid: SIGNATURE }).txid).toBe(SIGNATURE);
    expect(pruned({ ...walletOp, chain: SOLANA, txid: EVM_TXID })).not.toHaveProperty('txid');
    expect(pruned({ ...walletOp, chain: BASE, txid: EVM_TXID }).txid).toBe(EVM_TXID);
    expect(pruned({ ...walletOp, chain: BASE, txid: SIGNATURE })).not.toHaveProperty('txid');
    // With no chain the table takes, the row's own pattern is the rule.
    const { chain: _chain, ...noChain } = walletOp;
    expect(pruned({ ...noChain, txid: EVM_TXID }).txid).toBe(EVM_TXID);
    expect(pruned({ ...walletOp, chain: 'x', txid: SIGNATURE }).txid).toBe(SIGNATURE);
  });

  it('leaves a required field, an unknown field and the stamps for the check, which still refuses them', () => {
    for (const bad of [
      { ...walletOp, exit: 99 },
      { ...walletOp, ms: { total: -1 } },
      { ...walletOp, unlisted: 'a field' },
      { ...cliVerb, verb: 'NOT A VERB' },
      { ...cliVerb, id: 'not-an-id' },
    ]) {
      const kept = pruned(bad);
      expect(kept).toEqual(JSON.parse(JSON.stringify(bad)));
      expect(checkEvent(kept).ok).toBe(false);
    }
    // An event of no known type is left whole.
    const odd = { type: 'other', chain: 'x' };
    expect(pruned(odd)).toEqual(odd);
  });

  it('moves nothing of the table: the digest is the one the wire is pinned to', () => {
    pruned({ ...walletOp, chain: 'x', txid: 'y' });
    expect(schemaDigest()).toBe(DIGEST);
  });
});

describe('schemaDigest', () => {
  it('pins the table', () => {
    expect(schemaDigest()).toBe(DIGEST);
  });

  it('is a function of FIELDS alone', () => {
    expect(schemaDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(schemaDigest()).toBe(schemaDigest());
  });
});

// ---------------------------------------------------------------------------------------------
// FIELDS and the schemas agree, both ways

interface Json {
  type?: string;
  properties?: Record<string, Json>;
  required?: string[];
  additionalProperties?: unknown;
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: Json;
}

const jsonOf = (schema: z.ZodType): Json => z.toJSONSchema(schema) as Json;

function valuesOf(json: Json): unknown[] | undefined {
  if (json.enum !== undefined) return json.enum;
  if ('const' in json) return [json.const];
  return undefined;
}

/** The object at `places` (one place, or `event` and a type's) is exactly its FIELDS rows. */
function agrees(json: Json, places: FieldPlace[], type?: EventType): void {
  const rows = FIELDS.filter((field) => places.includes(field.where));
  expect(json.type).toBe('object');
  expect(json.additionalProperties).toBe(false);
  expect(keys(json.properties ?? {})).toEqual(rows.map((row) => row.name).sort());
  expect([...(json.required ?? [])].sort()).toEqual(
    rows
      .filter((row) => row.required)
      .map((row) => row.name)
      .sort(),
  );
  for (const row of rows) {
    const property = json.properties?.[row.name] as Json;
    if (type !== undefined && row.name === 'type') {
      expect(valuesOf(property)).toEqual([type]);
      expect(row.values).toContain(type);
      continue;
    }
    fieldAgrees(property, row);
  }
}

function fieldAgrees(json: Json, row: Field): void {
  const at = `${row.where}.${row.name}`;
  switch (row.type) {
    case 'string':
      expect(json.type, at).toBe('string');
      expect(valuesOf(json), at).toEqual(row.values === undefined ? undefined : [...row.values]);
      expect(json.pattern, at).toBe(row.pattern);
      break;
    case 'integer':
    case 'number':
      if (row.values !== undefined) {
        expect(valuesOf(json), at).toEqual([...row.values]);
        expect(
          row.values.every((value) => Number.isInteger(value)),
          at,
        ).toBe(row.type === 'integer');
      } else {
        expect(json.type, at).toBe(row.type);
        expect(json.minimum, at).toBe(row.min);
        if (row.max !== undefined) expect(json.maximum, at).toBe(row.max);
      }
      break;
    case 'boolean':
      expect(json.type, at).toBe('boolean');
      break;
    case 'json':
      expect(json, at).toEqual({});
      break;
    case 'object':
      agrees(json, [row.of as FieldPlace]);
      break;
    case 'array':
      expect(json.type, at).toBe('array');
      expect(json.minItems, at).toBe(row.min);
      expect(json.maxItems, at).toBe(row.max);
      if (row.of !== 'event') agrees(json.items as Json, [row.of as FieldPlace]);
      break;
  }
}

describe('FIELDS and the schemas', () => {
  it('agree on the envelope', () => {
    agrees(jsonOf(EnvelopeSchema), ['envelope']);
  });

  it('agree on each event type', () => {
    agrees(jsonOf(WalletOpSchema), ['event', 'wallet.op'], 'wallet.op');
    agrees(jsonOf(CliVerbSchema), ['event', 'cli.verb'], 'cli.verb');
    agrees(jsonOf(McpMessageSchema), ['event', 'mcp.message'], 'mcp.message');
  });

  it('agree on the batch', () => {
    agrees(jsonOf(BatchSchema), ['envelope', 'batch']);
  });

  it('name every place a row points at, and every event type', () => {
    const places = new Set(FIELDS.map((field) => field.where));
    for (const field of FIELDS) {
      if (field.of !== undefined && field.of !== 'event') expect(places).toContain(field.of);
    }
    for (const type of EVENT_TYPES) expect(places).toContain(type);
    const typeRow = FIELDS.find((field) => field.where === 'event' && field.name === 'type');
    expect(typeRow?.values).toEqual([...EVENT_TYPES]);
  });

  it('hold no field twice in one place, and every row says what it is', () => {
    const seen = new Set<string>();
    for (const field of FIELDS) {
      const at = `${field.where}.${field.name}`;
      expect(seen.has(at), at).toBe(false);
      seen.add(at);
      expect(field.says.length, at).toBeGreaterThan(0);
      if (field.type === 'string') {
        expect((field.values === undefined) !== (field.pattern === undefined), at).toBe(true);
      }
    }
  });

  it('agree with the types, field for field (the samples are typed Required<…>)', () => {
    expect(keys(app)).toEqual(namesAt('envelope.app'));
    expect(keys(runtime)).toEqual(namesAt('envelope.runtime'));
    expect(keys(client)).toEqual(namesAt('envelope.mcp.client'));
    expect(keys(server)).toEqual(namesAt('envelope.mcp.server'));
    expect(keys(mcp)).toEqual(namesAt('envelope.mcp'));
    expect(keys(envelope)).toEqual(namesAt('envelope'));
    expect(keys(ms)).toEqual(namesAt('wallet.op.ms'));
    expect(keys(rpcRow)).toEqual(namesAt('wallet.op.rpc'));
    expect(keys(walletOp)).toEqual(namesAt('event', 'wallet.op'));
    expect([...new Set([...keys(cliVerb), ...keys(cliSignalled)])].sort()).toEqual(
      namesAt('event', 'cli.verb'),
    );
    expect(keys(mcpMessage)).toEqual(namesAt('event', 'mcp.message'));
    expect(keys({ ...envelope, events: [] })).toEqual(namesAt('envelope', 'batch'));
  });

  it('let no field name an address, a wallet, a key, a URL or a path', () => {
    const forbidden =
      /^(?:address|wallet|signer|payer|destination|to|from_address|key|seed|url|rpc_url|path|memo|argv|env|host_name|user|balance)$/;
    for (const field of FIELDS) expect(field.name, field.name).not.toMatch(forbidden);
  });
});

// ---------------------------------------------------------------------------------------------
// The check (no zod) and the zod schemas agree, on every single mutation the table generates

type Key = string | number;
type Path = readonly Key[];

/** One value for both sides. `valid` is what the table says of it, where the mutation decides. */
interface Case {
  name: string;
  value: unknown;
  valid?: boolean;
  /** Where the check must say it failed, and the rule it must name. */
  path?: string;
  why?: string;
}

const label = (path: Path): string =>
  path.reduce<string>(
    (text, key) =>
      typeof key === 'number' ? `${text}[${key}]` : text === '' ? key : `${text}.${key}`,
    '',
  );

function valueAt(root: unknown, path: Path): unknown {
  let value = root;
  for (const key of path) value = (value as Record<Key, unknown>)[key];
  return value;
}

function edited(root: unknown, path: Path, edit: (parent: Record<Key, unknown>, key: Key) => void) {
  const copy = structuredClone(root);
  const key = path.at(-1) as Key;
  edit(valueAt(copy, path.slice(0, -1)) as Record<Key, unknown>, key);
  return copy;
}
const setAt = (root: unknown, path: Path, value: unknown): unknown =>
  edited(root, path, (parent, key) => {
    parent[key] = value;
  });
const dropAt = (root: unknown, path: Path): unknown =>
  edited(root, path, (parent, key) => {
    delete parent[key];
  });

const rowsAt = (...places: FieldPlace[]): Field[] =>
  FIELDS.filter((field) => places.includes(field.where));

/** Values of another type than the row's (an integer's non-integer among them). */
const WRONG_TYPES: Record<Field['type'], unknown[]> = {
  string: [42, null, true, ['x']],
  integer: ['7', null, 1.5, Number.NaN, Number.POSITIVE_INFINITY],
  number: ['7', null, false, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
  boolean: ['true', 0, null],
  object: ['x', [], null, 1],
  array: ['x', {}, null],
  json: [],
};

/** Strings some pattern of the table refuses; each row is broken by every one its own refuses. */
const BROKEN = ['', ' ', '\u0000', 'x\n', '~'.repeat(300), 'ABC', '0x'];

const show = (value: unknown): string =>
  typeof value === 'number' || value === undefined ? String(value) : JSON.stringify(value);

/**
 * Every single mutation of the object at `at` in `root`, from `rows` (its table rows): an unknown
 * key added; each row dropped, set undefined, given each wrong type, a value outside its closed
 * set, each broken pattern, each bound passed by one (and held); each array one over its max and
 * one under its min; and the same, recursively, inside each object and array element it holds.
 */
function* mutationsOf(root: unknown, at: Path, rows: readonly Field[]): Generator<Case> {
  const here = valueAt(root, at) as Record<string, unknown>;
  for (const extra of [1, undefined]) {
    const path = [...at, 'zz_unknown'];
    yield {
      name: `${label(path)}: an unknown key (${show(extra)})`,
      value: setAt(root, path, extra),
      valid: false,
      path: label(path),
      why: 'unknown field',
    };
  }
  for (const row of rows) {
    const path = [...at, row.name];
    const name = label(path);
    // Dropped, the row is missed when it is required, when its `insteadOf` alternative is absent
    // too, or when it is the alternative of a row the object does not hold (the check names that
    // row, the first such in the table's order).
    const orphan = rows.find(
      (other) => other.insteadOf === row.name && here[other.name] === undefined,
    );
    const required =
      row.required || (row.insteadOf !== undefined && here[row.insteadOf] === undefined)
        ? { valid: false, path: name, why: 'required' }
        : orphan !== undefined
          ? { valid: false, path: label([...at, orphan.name]), why: 'required' }
          : { valid: true };
    yield { name: `${name}: dropped`, value: dropAt(root, path), ...required };
    yield { name: `${name}: undefined`, value: setAt(root, path, undefined), ...required };
    for (const wrong of WRONG_TYPES[row.type]) {
      yield {
        name: `${name}: wrong type ${show(wrong)}`,
        value: setAt(root, path, wrong),
        valid: false,
        path: name,
        why: 'wrong type',
      };
    }
    if (row.values !== undefined) {
      const outside =
        row.type === 'string'
          ? [`${row.values[0]}_x`, String(row.values[0]).toUpperCase(), '']
          : [Math.max(...(row.values as number[])) + 1, Math.min(...(row.values as number[])) - 1];
      for (const value of outside) {
        if (row.values.includes(value)) continue;
        yield {
          name: `${name}: outside its set ${show(value)}`,
          value: setAt(root, path, value),
          valid: false,
          path: name,
          why: 'not one of the allowed values',
        };
      }
    }
    if (row.pattern !== undefined) {
      const pattern = new RegExp(row.pattern);
      const broken = BROKEN.filter((text) => !pattern.test(text));
      expect(broken.length, `${name}: no candidate breaks its pattern`).toBeGreaterThan(0);
      for (const text of broken) {
        yield {
          name: `${name}: pattern broken by ${show(text.slice(0, 12))}`,
          value: setAt(root, path, text),
          valid: false,
          path: name,
          why: 'does not match its pattern',
        };
      }
    }
    if ((row.type === 'integer' || row.type === 'number') && row.values === undefined) {
      const bounds: [number, boolean][] = [];
      if (row.min !== undefined) bounds.push([row.min - 1, false], [row.min, true]);
      if (row.max !== undefined) bounds.push([row.max + 1, false], [row.max, true]);
      if (row.type === 'integer') bounds.push([2 ** 53, false]);
      else bounds.push([1e300, row.max === undefined], [0.25, (row.min ?? 0) <= 0.25]);
      for (const [value, valid] of bounds) {
        yield {
          name: `${name}: ${show(value)}`,
          value: setAt(root, path, value),
          valid,
          ...(valid ? {} : { path: name, why: 'out of range' }),
        };
      }
    }
    const present = here[row.name];
    if (row.type === 'object' && present !== undefined) {
      yield* mutationsOf(root, path, rowsAt(row.of as FieldPlace));
    }
    if (row.type === 'array' && Array.isArray(present) && present.length > 0) {
      const max = row.max as number;
      const min = row.min ?? 0;
      const filled = (length: number) =>
        Array.from({ length }, (_, i) => present[i % present.length]);
      yield {
        name: `${name}: ${max} items`,
        value: setAt(root, path, filled(max)),
        valid: true,
      };
      yield {
        name: `${name}: ${max + 1} items`,
        value: setAt(root, path, filled(max + 1)),
        valid: false,
        path: name,
        why: 'too many',
      };
      if (min > 0) {
        yield {
          name: `${name}: ${min - 1} items`,
          value: setAt(root, path, filled(min - 1)),
          valid: false,
          path: name,
          why: 'too few',
        };
      }
      for (let i = 0; i < present.length; i++) {
        if (row.of === 'event') yield* eventMutationsOf(root, [...path, i]);
        else yield* mutationsOf(root, [...path, i], rowsAt(row.of as FieldPlace));
      }
    }
  }
}

/** An event's mutations: its own type's rows, and its `type` turned into each other type. */
function* eventMutationsOf(root: unknown, at: Path): Generator<Case> {
  const type = (valueAt(root, at) as { type: EventType }).type;
  yield* mutationsOf(root, at, rowsAt('event', type));
  for (const other of EVENT_TYPES) {
    if (other === type) continue;
    yield {
      name: `${label([...at, 'type'])}: ${type} as ${other}`,
      value: setAt(root, [...at, 'type'], other),
      valid: false,
    };
  }
}

/** Not an object at all, at the root. */
const NOT_OBJECTS: Case[] = [null, undefined, [], 'x', 1, true].map((value) => ({
  name: `the root as ${show(value)}`,
  value,
  valid: false,
  path: '',
  why: 'wrong type',
}));

/** An own `__proto__` key, as `JSON.parse` makes one: an unknown key like any other. */
const withProto = (value: object): Case => ({
  name: 'an own __proto__ key',
  value: JSON.parse(JSON.stringify(value).replace(/^\{/, '{"__proto__":{"v":2},')),
  valid: false,
  path: '__proto__',
  why: 'unknown field',
});

const basePay = {
  ...walletOp,
  op: 'pay',
  chain: BASE,
  rail: 'x402',
  asset: BASE_USDC,
  amount: '250000',
  decimals: 6,
  fee_payer: 'facilitator',
  outcome: 'submitted',
  txid: EVM_TXID,
  origin: 'https://api.example.com',
  rpc: [{ ...rpcRow, ok: true, error_class: undefined, host: 'base-mainnet', from: 'env' }],
} satisfies WalletOpEvent;

/**
 * Only the fields of `sample` (an event of one type) it cannot go without: the required ones, and
 * whichever of a row and its `insteadOf` alternative it holds.
 */
function requiredOf(sample: Record<string, unknown>): Record<string, unknown> {
  const rows = rowsAt('event', sample.type as EventType);
  const needed = (row: Field): boolean =>
    row.required ||
    (row.insteadOf !== undefined && sample[row.insteadOf] === undefined) ||
    rows.some((other) => other.insteadOf === row.name && sample[other.name] === undefined);
  return Object.fromEntries(
    Object.entries(sample).filter(([name]) => rows.some((row) => row.name === name && needed(row))),
  );
}

const EVENT_SAMPLES: Record<string, unknown>[] = [
  walletOp,
  basePay,
  cliVerb,
  cliSignalled,
  mcpMessage,
  requiredOf(walletOp),
  requiredOf(cliVerb),
  requiredOf(cliSignalled),
  requiredOf(mcpMessage),
];
const ENVELOPE_SAMPLES: Envelope[] = [envelope, minimalEnvelope];

function eventCases(): Case[] {
  const cases: Case[] = [...NOT_OBJECTS, withProto(cliVerb)];
  for (const sample of EVENT_SAMPLES) {
    cases.push({ name: `${sample.type} sample`, value: sample, valid: true });
    cases.push(...eventMutationsOf(sample, []));
  }
  return cases;
}

function envelopeCases(): Case[] {
  const cases: Case[] = [...NOT_OBJECTS, withProto(envelope)];
  for (const sample of ENVELOPE_SAMPLES) {
    cases.push({ name: 'envelope sample', value: sample, valid: true });
    cases.push(...mutationsOf(sample, [], rowsAt('envelope')));
  }
  return cases;
}

function batchCases(): Case[] {
  const cases: Case[] = [...NOT_OBJECTS, withProto({ ...envelope, events: [cliVerb] })];
  // Through JSON, so no two events share an object (`walletOp` and `basePay` share `ms`): a
  // mutation of one event's object is then that event's alone.
  for (const sample of [
    { ...envelope, events: [walletOp, basePay, cliVerb, mcpMessage, cliSignalled] },
    { ...minimalEnvelope, events: [requiredOf(walletOp)] },
  ].map((batch) => JSON.parse(JSON.stringify(batch)) as Batch)) {
    cases.push({ name: 'batch sample', value: sample, valid: true });
    cases.push(...mutationsOf(sample, [], rowsAt('envelope', 'batch')));
  }
  return cases;
}

/** Every case the check and the schema answer differently, or both against the table, by name. */
function disagreements(
  cases: readonly Case[],
  check: (value: unknown) => CheckResult,
  schema: z.ZodType,
): string[] {
  const wrong: string[] = [];
  for (const one of cases) {
    const result = check(one.value);
    const parsed = schema.safeParse(one.value).success;
    if (result.ok !== parsed) {
      wrong.push(`${one.name}: the check says ${result.ok}, the schema ${parsed}`);
    } else if (one.valid !== undefined && result.ok !== one.valid) {
      wrong.push(`${one.name}: both say ${result.ok}, the table ${one.valid}`);
    } else if (!result.ok && one.path !== undefined) {
      const said = `${result.path}: ${result.why}`;
      if (said !== `${one.path}: ${one.why}`) wrong.push(`${one.name}: the check named ${said}`);
    }
  }
  return wrong;
}

describe('the check and the zod schemas', () => {
  it('agree on every mutation of each event type', () => {
    const cases = eventCases();
    expect(cases.length).toBeGreaterThan(800);
    expect(cases.filter((one) => one.valid === false).length).toBeGreaterThan(600);
    expect(disagreements(cases, checkEvent, EventSchema)).toEqual([]);
  });

  it('agree on every mutation of the envelope', () => {
    const cases = envelopeCases();
    expect(cases.length).toBeGreaterThan(250);
    expect(disagreements(cases, checkEnvelope, EnvelopeSchema)).toEqual([]);
  });

  it('agree on every mutation of a batch, its events and its envelope inside it', () => {
    const cases = batchCases();
    expect(cases.length).toBeGreaterThan(1000);
    expect(cases.some((one) => one.path?.startsWith('events[3].'))).toBe(true);
    expect(disagreements(cases, checkBatch, BatchSchema)).toEqual([]);
  });

  it('agree with each event type schema on its own events', () => {
    for (const [type, schema] of [
      ['wallet.op', WalletOpSchema],
      ['cli.verb', CliVerbSchema],
      ['mcp.message', McpMessageSchema],
    ] as const) {
      const cases = eventCases().filter(
        (one) => (one.value as { type?: unknown } | null)?.type === type,
      );
      expect(cases.length, type).toBeGreaterThan(100);
      expect(disagreements(cases, checkEvent, schema), type).toEqual([]);
    }
  });

  it('name where and which rule, never the value', () => {
    const FAKE = 'sk_test_fake_S3CR3T_0123456789abcdef';
    const answers: [CheckResult, string, string][] = [
      [checkEvent({ ...walletOp, rule: FAKE }), 'rule', 'does not match its pattern'],
      [checkEvent({ ...walletOp, op: FAKE }), 'op', 'not one of the allowed values'],
      [checkEvent({ ...cliVerb, ms: FAKE }), 'ms', 'wrong type'],
      [checkEvent({ ...cliVerb, note: FAKE }), 'note', 'unknown field'],
      [
        checkBatch({
          ...envelope,
          events: [cliVerb, { ...walletOp, rpc: [{ ...rpcRow, host: FAKE }] }],
        }),
        'events[1].rpc[0].host',
        'not one of the allowed values',
      ],
      [
        checkEnvelope({ ...envelope, runtime: { ...runtime, node: FAKE } }),
        'runtime.node',
        'does not match its pattern',
      ],
      [
        checkEnvelope({ ...envelope, mcp: { ...mcp, client: { ...client, name: `${FAKE}\n` } } }),
        'mcp.client.name',
        'does not match its pattern',
      ],
    ];
    for (const [result, path, why] of answers) {
      expect(result).toEqual({ ok: false, path, why });
      expect(JSON.stringify(result)).not.toContain('S3CR3T');
    }
  });
});

describe('load cost', () => {
  it('loads with no zod schema built, and a whole client run builds none', async () => {
    vi.resetModules();
    const fresh = await import('./schema.ts');
    expect(fresh.zodSchemasBuilt()).toBe(false);
    const [{ createRecorder }, spool, screen] = await Promise.all([
      import('./recorder.ts'),
      import('./spool.ts'),
      import('./screen.ts'),
      import('./mask.ts'),
      import('./flush.ts'),
      import('./post.ts'),
      import('./host.ts'),
      import('./agent.ts'),
      import('./install.ts'),
      import('./switch.ts'),
    ]);
    expect(fresh.zodSchemasBuilt()).toBe(false);
    const home = mkdtempSync(join(tmpdir(), 'telemetry-load-cost-'));
    try {
      const recorder = createRecorder({
        mode: 'on',
        install: INSTALL,
        surface: 'cli',
        version: '0.4.1',
        env: {},
        sink: spool.spoolSink({ home }),
        matcher: screen.NO_HELD_KEYS,
      });
      const trace = recorder.op('sign_transaction');
      trace.set({ chain: SOLANA, txid: SIGNATURE });
      trace.end({ exit: 0 });
      recorder.verb({ verb: 'sign', exit: 0, code: 'signed', ms: 12 });
      recorder.closeSync();
      const names = readdirSync(spool.spoolDir(home));
      expect(names).toHaveLength(1);
      const read = spool.readSpoolFile(join(spool.spoolDir(home), names[0] ?? ''));
      expect(read.events.map((line) => JSON.parse(line).type)).toEqual(['wallet.op', 'cli.verb']);
      expect(fresh.checkEnvelope(JSON.parse(read.envelopeLine))).toEqual({ ok: true });
      expect(fresh.zodSchemasBuilt()).toBe(false);
      // The ingest's first ask builds them, once.
      const built = fresh.zodSchemas();
      expect(fresh.zodSchemasBuilt()).toBe(true);
      expect(fresh.zodSchemas()).toBe(built);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
