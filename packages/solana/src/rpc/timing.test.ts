import { type Address, getAddressDecoder, getBase58Decoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import {
  ChainReadError,
  createChainReader,
  createLandingReader,
  createLapseReader,
  type FetchLike,
  type RpcCall,
  type RpcErrorClass,
} from '../rpc.ts';

const URL_ = 'http://127.0.0.1:8899';

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

function randomSignature(): string {
  return getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64)));
}

interface Request {
  id: unknown;
  method: string;
}

/** What the fake RPC answers a request: a result, a JSON-RPC error, or a raw HTTP answer. */
type Answer =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | { status: number; text: string };

/** A fake `fetch` answering from `handler`. No network. */
function fakeFetch(handler: (request: Request) => Answer): FetchLike {
  return async (_url, init) => {
    const request = JSON.parse(init.body) as Request;
    const answer = handler(request);
    if ('status' in answer) {
      return new Response(answer.text, { status: answer.status });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** An `onCall` that records each call. */
function recorder(): { calls: RpcCall[]; onCall: (call: RpcCall) => void } {
  const calls: RpcCall[] = [];
  return { calls, onCall: (call) => calls.push(call) };
}

async function readError(promise: Promise<unknown>): Promise<ChainReadError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChainReadError);
    return error as ChainReadError;
  }
  throw new Error('expected a ChainReadError');
}

function expectOk(call: RpcCall | undefined, method: string): void {
  expect(call?.method).toBe(method);
  expect(call?.ok).toBe(true);
  expect(call && 'errorClass' in call).toBe(false);
  expect(typeof call?.ms).toBe('number');
  expect(call?.ms).toBeGreaterThanOrEqual(0);
}

describe('onCall: one call per JSON-RPC call, named by its method', () => {
  it('createChainReader: getBalance', async () => {
    const { calls, onCall } = recorder();
    const reader = createChainReader({
      rpcUrl: URL_,
      fetch: fakeFetch(() => ({ result: { context: { slot: 1 }, value: 5 } })),
      onCall,
    });
    expect(await reader.balance(randomAddress())).toBe(5n);
    expect(calls).toHaveLength(1);
    expectOk(calls[0], 'getBalance');
  });

  it('createLandingReader: getBlockHeight, then getSignatureStatuses', async () => {
    const { calls, onCall } = recorder();
    const reader = createLandingReader({
      rpcUrl: URL_,
      fetch: fakeFetch((request) =>
        request.method === 'getBlockHeight'
          ? { result: 42 }
          : { result: { context: { slot: 1 }, value: [null] } },
      ),
      onCall,
    });
    expect(await reader.blockHeight()).toBe(42n);
    expect(await reader.signaturesFound([randomSignature()])).toEqual([false]);
    expect(calls).toHaveLength(2);
    expectOk(calls[0], 'getBlockHeight');
    expectOk(calls[1], 'getSignatureStatuses');
  });

  it('createLapseReader: a reader call of two requests is told twice, each by its own name', async () => {
    const { calls, onCall } = recorder();
    const reader = createLapseReader({
      rpcUrl: URL_,
      fetch: fakeFetch((request) => {
        if (request.method === 'getSlot') return { result: 7 };
        if (request.method === 'getSignaturesForAddress') return { result: [] };
        if (request.method === 'getFirstAvailableBlock') return { result: 0 };
        throw new Error(`unexpected ${request.method}`);
      }),
      onCall,
    });
    expect(await reader.finalizedSlot()).toBe(7n);
    expect(await reader.history(randomAddress(), 5n)).toEqual({
      transactions: [],
      complete: true,
    });
    expect(calls.map((call) => call.method)).toEqual([
      'getSlot',
      'getSignaturesForAddress',
      'getFirstAvailableBlock',
    ]);
    for (const call of calls) expectOk(call, call.method);
  });
});

describe('onCall: each failure class', () => {
  const cases: {
    name: string;
    errorClass: RpcErrorClass;
    kind: ChainReadError['kind'];
    fetch: FetchLike;
  }[] = [
    {
      name: 'a fetch that throws',
      errorClass: 'transport',
      kind: 'transport',
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    },
    {
      name: 'HTTP 403',
      errorClass: 'refused',
      kind: 'transport',
      fetch: fakeFetch(() => ({ status: 403, text: 'Forbidden' })),
    },
    {
      name: 'HTTP 429',
      errorClass: 'rate_limited',
      kind: 'transport',
      fetch: fakeFetch(() => ({ status: 429, text: 'Too Many Requests' })),
    },
    {
      name: "a node's rate-limit code",
      errorClass: 'rate_limited',
      kind: 'transport',
      fetch: fakeFetch(() => ({ error: { code: -32429, message: 'slow down' } })),
    },
    {
      name: "a node's rate-limit words",
      errorClass: 'rate_limited',
      kind: 'transport',
      fetch: fakeFetch(() => ({ error: { code: -32005, message: 'Too many requests for a key' } })),
    },
    {
      name: 'HTTP 500',
      errorClass: 'http',
      kind: 'transport',
      fetch: fakeFetch(() => ({ status: 500, text: 'oops' })),
    },
    {
      name: 'HTTP 502',
      errorClass: 'http',
      kind: 'transport',
      fetch: fakeFetch(() => ({ status: 502, text: '' })),
    },
    {
      name: 'an answer that is not JSON',
      errorClass: 'malformed',
      kind: 'malformed',
      fetch: fakeFetch(() => ({ status: 200, text: '<html>not json</html>' })),
    },
    {
      name: 'a JSON-RPC error member',
      errorClass: 'rpc',
      kind: 'rpc',
      fetch: fakeFetch(() => ({ error: { code: -32602, message: 'Invalid param' } })),
    },
  ];

  for (const c of cases) {
    it(`${c.name}: ${c.errorClass}, and the read fails as before`, async () => {
      const { calls, onCall } = recorder();
      const reader = createChainReader({ rpcUrl: URL_, fetch: c.fetch, onCall });
      const error = await readError(reader.balance(randomAddress()));
      expect(error.kind).toBe(c.kind);
      expect(error.method).toBe('getBalance');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        method: 'getBalance',
        ms: expect.any(Number),
        ok: false,
        errorClass: c.errorClass,
      });
    });
  }

  it('a JSON-RPC error the reader answers anyway (a missing token account) is still rpc', async () => {
    const { calls, onCall } = recorder();
    const reader = createChainReader({
      rpcUrl: URL_,
      fetch: fakeFetch(() => ({
        error: { code: -32602, message: 'Invalid param: could not find account' },
      })),
      onCall,
    });
    expect(await reader.tokenBalance(randomAddress())).toBeNull();
    expect(calls).toEqual([
      { method: 'getTokenAccountBalance', ms: expect.any(Number), ok: false, errorClass: 'rpc' },
    ]);
  });

  it('the deadline: timeout, told at the abort though the fetch never settles', async () => {
    const { calls, onCall } = recorder();
    const reader = createChainReader({
      rpcUrl: URL_,
      fetch: () => new Promise(() => {}),
      timeoutMs: 20,
      onCall,
    });
    const error = await readError(reader.balance(randomAddress()));
    expect(error.kind).toBe('timeout');
    expect(calls).toEqual([
      { method: 'getBalance', ms: expect.any(Number), ok: false, errorClass: 'timeout' },
    ]);
    expect(calls[0]?.ms).toBeGreaterThanOrEqual(15);
  });

  it('the deadline: a fetch that rejects on the abort is told once, as timeout', async () => {
    const { calls, onCall } = recorder();
    let rejected!: Promise<void>;
    const reader = createChainReader({
      rpcUrl: URL_,
      fetch: (_url, init) => {
        const answer = new Promise<never>((_, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        });
        rejected = answer.then(
          () => {},
          () => {},
        );
        return answer;
      },
      timeoutMs: 20,
      onCall,
    });
    const error = await readError(reader.balance(randomAddress()));
    expect(error.kind).toBe('timeout');
    await rejected;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([
      { method: 'getBalance', ms: expect.any(Number), ok: false, errorClass: 'timeout' },
    ]);
  });
});

describe('onCall: a callback that throws changes nothing', () => {
  const throwing = (): void => {
    throw new Error('listener broke');
  };
  const rejecting = (async () => {
    throw new Error('listener broke later');
  }) as (call: RpcCall) => void;

  for (const [name, onCall] of [
    ['throws', throwing],
    ['returns a rejected promise', rejecting],
  ] as const) {
    it(`a callback that ${name}: the same answer`, async () => {
      const fetch = fakeFetch(() => ({ result: { context: { slot: 1 }, value: 9 } }));
      const address = randomAddress();
      const plain = await createChainReader({ rpcUrl: URL_, fetch }).balance(address);
      const heard = await createChainReader({ rpcUrl: URL_, fetch, onCall }).balance(address);
      expect(heard).toBe(plain);
      expect(heard).toBe(9n);
    });

    it(`a callback that ${name}: the same ChainReadError`, async () => {
      const fetches: FetchLike[] = [
        fakeFetch(() => ({ status: 403, text: '' })),
        fakeFetch(() => ({ status: 503, text: 'down' })),
        fakeFetch(() => ({ status: 200, text: 'nope' })),
        fakeFetch(() => ({ error: { code: -32602, message: 'Invalid param' } })),
        async () => {
          throw new TypeError('fetch failed');
        },
      ];
      for (const fetch of fetches) {
        const address = randomAddress();
        const plain = await readError(createChainReader({ rpcUrl: URL_, fetch }).balance(address));
        const heard = await readError(
          createChainReader({ rpcUrl: URL_, fetch, onCall }).balance(address),
        );
        expect({ kind: heard.kind, method: heard.method, message: heard.message }).toEqual({
          kind: plain.kind,
          method: plain.method,
          message: plain.message,
        });
      }
    });
  }

  it('a callback that throws on a timeout: still the timeout', async () => {
    const error = await readError(
      createChainReader({
        rpcUrl: URL_,
        fetch: () => new Promise(() => {}),
        timeoutMs: 20,
        onCall: throwing,
      }).balance(randomAddress()),
    );
    expect(error.kind).toBe('timeout');
    expect(error.message).toBe('getBalance did not answer within 20 ms');
  });
});

describe('onCall: no option, no call', () => {
  it("a reader without onCall tells nobody; another reader's callback hears only its own", async () => {
    const { calls, onCall } = recorder();
    const fetch = fakeFetch(() => ({ result: { context: { slot: 1 }, value: 3 } }));
    const quiet = createChainReader({ rpcUrl: URL_, fetch });
    const heard = createChainReader({ rpcUrl: URL_, fetch, onCall });
    expect(await quiet.balance(randomAddress())).toBe(3n);
    await readError(
      createChainReader({
        rpcUrl: URL_,
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      }).balance(randomAddress()),
    );
    expect(calls).toHaveLength(0);
    expect(await heard.balance(randomAddress())).toBe(3n);
    expect(calls).toHaveLength(1);
  });
});
