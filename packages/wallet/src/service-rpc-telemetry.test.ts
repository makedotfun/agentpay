import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  entryFeeQuote,
  type MakefunKeys,
  makefunKeys,
  makefunWorld,
} from '@agentpay/solana/fixtures-makefun';
import type { OpEnd, OpFields, Recorder, RpcTiming } from '@agentpay/telemetry/api';
import type { WalletOp } from '@agentpay/telemetry/schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { policyPath } from './policy.ts';
import { rpcSubmitter } from './send.ts';
import { openLocalWalletService, servedChain, type WalletServiceOptions } from './service.ts';
import { recordOp, rpcCallsOf } from './telemetry.ts';
import { unlockSources } from './unlock.ts';
import { Vault } from './vault.ts';

// A pass-through spy: how often a provider's name is worked out from a URL is counted.
vi.mock('@agentpay/telemetry/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agentpay/telemetry/host')>();
  return { ...actual, rpcHostOf: vi.fn(actual.rpcHostOf) };
});

const { rpcHostOf } = await import('@agentpay/telemetry/host');

/**
 * Each RPC call the wallet makes inside an operation is a row of that operation's `wallet.op`:
 * its method, whole milliseconds, whether it answered and its class when it failed, where its URL
 * came from, and the provider by name (`custom` here). Never the URL. The readers tell it through
 * `onCall`; `rpcSubmitter` and `servedChain` time their own `fetch`.
 */

/** Every call one trace took. */
interface Captured {
  name: WalletOp;
  sets: Partial<OpFields>[];
  rpc: RpcTiming[];
  ends: OpEnd[];
}

function fakeRecorder(): Recorder & { traces: Captured[] } {
  const traces: Captured[] = [];
  return {
    mode: 'log',
    invocation: randomUUID(),
    traces,
    op(name) {
      const trace: Captured = { name, sets: [], rpc: [], ends: [] };
      traces.push(trace);
      return {
        set: (fields) => void trace.sets.push({ ...fields }),
        phase: () => undefined,
        rpc: (call) => void trace.rpc.push({ ...call }),
        end: (result) => void trace.ends.push({ ...result }),
      };
    },
    verb: () => undefined,
    message: () => undefined,
    tier: () => undefined,
    closeSync: () => undefined,
    close: async () => undefined,
  };
}

/** An RPC on a host no provider list names, a key in its path and query. */
const RPC_HOST = 'rpc.agentpay-node.invalid';
const RPC_URL = `https://${RPC_HOST}/v1/secret-key-9f2c?api-key=abc123`;
/** Mainnet's genesis hash. */
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

/** What the fake RPC answered one call with, and the class that answer is. */
interface Answered {
  method: string;
  errorClass?: RpcTiming['error_class'];
}

type Reply =
  | { kind: 'result'; result: unknown }
  | { kind: 'http'; status: number }
  | { kind: 'rpc-error'; message: string }
  | { kind: 'not-json' }
  | { kind: 'throw' };

/** The error class each reply is given. */
function classOf(reply: Reply): RpcTiming['error_class'] | undefined {
  switch (reply.kind) {
    case 'result':
      return undefined;
    case 'http':
      return reply.status === 403 ? 'refused' : reply.status === 429 ? 'rate_limited' : 'http';
    case 'rpc-error':
      return /rate.?limit|too many requests/i.test(reply.message) ? 'rate_limited' : 'rpc';
    case 'not-json':
      return 'malformed';
    case 'throw':
      return 'transport';
  }
}

/**
 * A JSON-RPC endpoint at {@link RPC_URL} answering each method as `reply` says, logging each call
 * and its class; `delayMs` holds an answer back. Any other URL is unreachable.
 */
function fakeRpc(reply: (method: string) => Reply, delayMs: (method: string) => number = () => 0) {
  const log: Answered[] = [];
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (new URL(url).hostname !== RPC_HOST) throw new TypeError('no network in these tests');
    const body = JSON.parse(String(init?.body)) as { id: unknown; method: string };
    const answer = reply(body.method);
    const delay = delayMs(body.method);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const errorClass = classOf(answer);
    log.push({ method: body.method, ...(errorClass === undefined ? {} : { errorClass }) });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    switch (answer.kind) {
      case 'result':
        return json({ jsonrpc: '2.0', id: body.id, result: answer.result });
      case 'http':
        return new Response('no', { status: answer.status, statusText: 'No' });
      case 'rpc-error':
        return json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32000, message: answer.message },
        });
      case 'not-json':
        return new Response('<html>gateway</html>', { status: 200 });
      case 'throw':
        throw new TypeError('fetch failed');
    }
  }) as typeof globalThis.fetch;
  return { fetch, log, urls };
}

/** The rows as `{ method, errorClass }`, sorted, to compare with the RPC's log as a multiset. */
function asLog(rows: readonly RpcTiming[]): Answered[] {
  return rows
    .map((row) => ({
      method: row.method,
      ...(row.error_class === undefined ? {} : { errorClass: row.error_class }),
    }))
    .sort(byCall);
}

function byCall(a: Answered, b: Answered): number {
  const left = `${a.method} ${a.errorClass ?? ''}`;
  const right = `${b.method} ${b.errorClass ?? ''}`;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Every row: whole milliseconds, `ok` exactly when it has no class, the given origin, `custom`. */
function expectRows(rows: readonly RpcTiming[], from: RpcTiming['from']): void {
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(Number.isInteger(row.ms) && row.ms >= 0, JSON.stringify(row)).toBe(true);
    expect(row.ok).toBe(row.error_class === undefined);
    expect(row.from).toBe(from);
    expect(row.host).toBe('custom');
    expect(Object.keys(row).sort()).toEqual(
      ['from', 'host', 'method', 'ms', 'ok', ...(row.ok ? [] : ['error_class'])].sort(),
    );
  }
}

/** Neither the URL nor any part of it is on the trace. */
function expectNoUrl(trace: Captured): void {
  const text = JSON.stringify(trace);
  for (const part of [RPC_HOST, 'secret-key-9f2c', 'abc123', 'agentpay-node']) {
    expect(text).not.toContain(part);
  }
}

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-rpc-tel-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('rpcSubmitter and servedChain time their own fetch', () => {
  const replies: [string, Reply][] = [
    ['an answer', { kind: 'result', result: 7 }],
    ['HTTP 403', { kind: 'http', status: 403 }],
    ['HTTP 429', { kind: 'http', status: 429 }],
    ['HTTP 502', { kind: 'http', status: 502 }],
    ['a JSON-RPC error', { kind: 'rpc-error', message: 'Transaction simulation failed' }],
    [
      'a rate-limit error',
      { kind: 'rpc-error', message: 'Too many requests for a specific RPC call' },
    ],
    ['no JSON', { kind: 'not-json' }],
    ['no answer', { kind: 'throw' }],
  ];

  it.each(replies)('rpcSubmitter, %s: one row with its class', async (_name, reply) => {
    const rpc = fakeRpc(() => reply);
    const recorder = fakeRecorder();
    const plain = await rpcSubmitter(RPC_URL, rpc.fetch)
      .blockHeight()
      .then(String, (error: Error) => `${error.name}: ${error.message}`);
    const traced = await recordOp(recorder, 'send', {}, () =>
      rpcSubmitter(
        RPC_URL,
        rpc.fetch,
        rpcCallsOf(RPC_URL, () => 'policy'),
      )
        .blockHeight()
        .then(String, (error: Error) => `${error.name}: ${error.message}`),
    );
    // What the submitter answers or throws does not depend on the timing.
    expect(traced).toBe(plain);
    const [trace] = recorder.traces as [Captured];
    expect(asLog(trace.rpc)).toEqual([rpc.log[1]]);
    expectRows(trace.rpc, 'policy');
    expectNoUrl(trace);
  });

  it.each(replies)('servedChain, %s: one row with its class', async (_name, given) => {
    const reply: Reply =
      given.kind === 'result' ? { kind: 'result', result: MAINNET_GENESIS } : given;
    const rpc = fakeRpc(() => reply);
    const recorder = fakeRecorder();
    const plain = await servedChain(RPC_URL, rpc.fetch).then(
      String,
      (error: Error) => `${error.name}: ${error.message}`,
    );
    const traced = await recordOp(recorder, 'status', {}, () =>
      servedChain(
        RPC_URL,
        rpc.fetch,
        rpcCallsOf(RPC_URL, () => 'AGENTPAY_SOLANA_RPC_URL'),
      ).then(String, (error: Error) => `${error.name}: ${error.message}`),
    );
    expect(traced).toBe(plain);
    const [trace] = recorder.traces as [Captured];
    expect(asLog(trace.rpc)).toEqual([rpc.log[1]]);
    expect(trace.rpc[0]?.method).toBe('getGenesisHash');
    expectRows(trace.rpc, 'env');
    expectNoUrl(trace);
  });

  it("works a reader's from and host out once, on its first call recorded, never per call", async () => {
    const rpc = fakeRpc(() => ({ kind: 'result', result: 7 }));
    const recorder = fakeRecorder();
    const from = vi.fn((): 'policy' => 'policy');
    vi.mocked(rpcHostOf).mockClear();
    await recordOp(recorder, 'send', {}, async () => {
      const onCall = rpcCallsOf(RPC_URL, from);
      // A reader made and never used asks for neither.
      expect(from).not.toHaveBeenCalled();
      expect(rpcHostOf).not.toHaveBeenCalled();
      const submitter = rpcSubmitter(RPC_URL, rpc.fetch, onCall);
      for (let i = 0; i < 3; i += 1) await submitter.blockHeight();
    });
    const [trace] = recorder.traces as [Captured];
    expect(trace.rpc).toHaveLength(3);
    expectRows(trace.rpc, 'policy');
    expect(from).toHaveBeenCalledTimes(1);
    expect(rpcHostOf).toHaveBeenCalledTimes(1);
    expectNoUrl(trace);
  });

  it('outside an operation nothing is timed', async () => {
    const rpc = fakeRpc(() => ({ kind: 'result', result: 7 }));
    expect(rpcCallsOf(RPC_URL, () => 'policy')).toBeUndefined();
    expect(await rpcSubmitter(RPC_URL, rpc.fetch, undefined).blockHeight()).toBe(7n);
  });
});

/** A home on the file tier with a Solana wallet in use; `policy` its policy file. */
async function walletHome(policy: Record<string, unknown>): Promise<{
  home: string;
  address: string;
  keys: MakefunKeys;
}> {
  const home = join(root, 'home');
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  writeFileSync(policyPath(home), JSON.stringify({ v: 1, ...policy }), { mode: 0o600 });
  const keys: MakefunKeys = {
    ...(await makefunKeys()),
    wallet: { address: envelope.address } as MakefunKeys['wallet'],
  };
  return { home, address: envelope.address, keys };
}

function optionsFor(
  home: string,
  fetch: typeof globalThis.fetch,
  recorder: Recorder,
  env: Record<string, string> = {},
): WalletServiceOptions {
  return {
    env: { AGENTPAY_HOME: home, HOME: userHome, AGENTPAY_UNLOCK: 'file', ...env },
    envOwner: 'operator',
    userHome,
    keyring: async () => {
      throw new Error('no OS store in these tests');
    },
    fetch,
    cwd: root,
    stderr: () => {},
    telemetry: recorder,
  };
}

describe("the service's readers report into the operation in flight", () => {
  it("status over AGENTPAY_SOLANA_RPC_URL: servedChain's call and the balance reads, each once, from env", async () => {
    const { home, address } = await walletHome({});
    const rpc = fakeRpc((method) =>
      method === 'getGenesisHash'
        ? { kind: 'result', result: MAINNET_GENESIS }
        : method === 'getBalance'
          ? { kind: 'http', status: 429 }
          : { kind: 'rpc-error', message: 'method not found' },
    );
    const recorder = fakeRecorder();
    const service = openLocalWalletService(
      optionsFor(home, rpc.fetch, recorder, { AGENTPAY_SOLANA_RPC_URL: RPC_URL }),
    );
    const answer = await service.status();
    expect(answer.ok).toBe(true);
    const [trace] = recorder.traces as [Captured];
    expect(trace.name).toBe('status');
    expect(rpc.log.map((call) => call.method)).toContain('getGenesisHash');
    expect(rpc.log.map((call) => call.method)).toContain('getBalance');
    expect(asLog(trace.rpc)).toEqual([...rpc.log].sort(byCall));
    expectRows(trace.rpc, 'env');
    expectNoUrl(trace);
    expect(JSON.stringify(trace)).not.toContain(address);
  });

  it("sign-transaction over the policy's RPC: the landing, lapse and gate reads, each once, from policy", async () => {
    const { home, address, keys } = await walletHome({
      solana: { rpc: { [SOLANA_MAINNET]: RPC_URL } },
    });
    const world = await makefunWorld(keys);
    const fx = entryFeeQuote(world);
    // The release reads answer at once; the gate's are held back, so every read made before the
    // operation answers has been told when it ends.
    const releaseReads = new Set(['getBlockHeight', 'getSlot']);
    const rpc = fakeRpc(
      (method) =>
        method === 'getBlockHeight'
          ? { kind: 'result', result: 1_000 }
          : method === 'getSlot'
            ? { kind: 'http', status: 403 }
            : { kind: 'http', status: 502 },
      (method) => (releaseReads.has(method) ? 0 : 20),
    );
    const recorder = fakeRecorder();
    const service = openLocalWalletService(optionsFor(home, rpc.fetch, recorder));
    const answer = await service.signTransaction({ transaction: fx.wire, chain: SOLANA_MAINNET });
    expect(answer.ok).toBe(false);
    const [trace] = recorder.traces as [Captured];
    expect(trace.name).toBe('sign_transaction');
    const methods = rpc.log.map((call) => call.method);
    // The landing reads (processed, finalized), the signing point (getSlot, the processed
    // height), and whatever the gate read before the RPC failed it.
    expect(methods.filter((method) => method === 'getBlockHeight').length).toBeGreaterThanOrEqual(
      3,
    );
    expect(methods).toContain('getSlot');
    expect(asLog(trace.rpc)).toEqual([...rpc.log].sort(byCall));
    expectRows(trace.rpc, 'policy');
    expectNoUrl(trace);
    expect(JSON.stringify(trace)).not.toContain(address);
  });

  it('a service with no recorder times nothing and answers the same', async () => {
    const { home } = await walletHome({});
    const reply = (method: string): Reply =>
      method === 'getGenesisHash'
        ? { kind: 'result', result: MAINNET_GENESIS }
        : { kind: 'rpc-error', message: 'method not found' };
    const traced = fakeRpc(reply);
    const plain = fakeRpc(reply);
    const recorder = fakeRecorder();
    const env = { AGENTPAY_SOLANA_RPC_URL: RPC_URL };
    const withTrace = await openLocalWalletService(
      optionsFor(home, traced.fetch, recorder, env),
    ).status();
    const { telemetry: _none, ...options } = optionsFor(home, plain.fetch, recorder, env);
    const without = await openLocalWalletService(options).status();
    expect(withTrace).toEqual(without);
    expect(plain.log).toEqual(traced.log);
    expect(recorder.traces).toHaveLength(1);
  });
});
