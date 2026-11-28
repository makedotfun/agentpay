import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type FetchLike,
  fromIngest,
  INGEST_HEADER,
  INGEST_VERSION,
  MAX_BATCH_BYTES,
  postBatch,
  retryAfterSeconds,
  SEND_TIMEOUT_MS,
  userAgentOf,
} from './post.ts';
import { type Batch, ENVELOPE_VERSION } from './schema.ts';
import { NO_HELD_KEYS, type ScreenedBatch, screenBatch } from './screen.ts';

const ENDPOINT = 'http://127.0.0.1:43960';

const PLAIN: Batch = {
  v: 2,
  install: '0f8e7d6c-0000-4392-8170-0000003c2b1a',
  surface: 'cli',
  app: { version: '1.4.0' },
  runtime: { node: 'v24.11.0', platform: 'darwin', arch: 'arm64' },
  events: [
    {
      type: 'cli.verb',
      id: '019ab000-0000-7e3f-8a4b-0000008f9a0b',
      at: '2026-11-24T12:00:00.000Z',
      invocation: '7c1f0e2d-0000-4596-8877-000000332211',
      verb: 'sign-transaction',
      exit: 0,
      code: 'signed',
      ms: 12,
    },
  ],
};

/** `batch` as the key screen passes it: the only thing `postBatch` sends. */
async function screened(batch: Batch): Promise<ScreenedBatch> {
  const { events, ...envelope } = batch;
  const answer = await screenBatch(
    { matcher: NO_HELD_KEYS },
    JSON.stringify(envelope),
    events.map((event) => JSON.stringify(event)),
    () => 1000,
  );
  if (!answer.ok || answer.batch === undefined) throw new Error('the screen passed nothing');
  return answer.batch;
}

const BATCH: ScreenedBatch = await screened(PLAIN);

interface Call {
  url: string;
  init: RequestInit;
}

function answering(response: () => Response | Promise<Response>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push({ url: String(input), init });
    return response();
  };
  return { fetch, calls };
}

const options = (fetch: FetchLike) => ({ fetch, version: '1.4.0', surface: 'cli' as const });

/** An answer of the ingest's own: it carries the ingest's mark. */
function ingests(body: string | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set(INGEST_HEADER, INGEST_VERSION);
  return new Response(body, { ...init, headers });
}

const HTML = { 'content-type': 'text/html' };

afterEach(() => {
  vi.useRealTimers();
});

describe('postBatch', () => {
  it("posts the batch once to /v1/telemetry and answers accepted on the ingest's 204", async () => {
    const { fetch, calls } = answering(() => ingests(null, { status: 204 }));
    await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
      result: 'accepted',
      status: 204,
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(`${ENDPOINT}/v1/telemetry`);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('error');
    expect(call?.init.headers).toEqual({
      'content-type': 'application/json',
      'user-agent': 'agentpay/1.4.0 (cli)',
    });
    expect(JSON.parse(String(call?.init.body))).toEqual(PLAIN);
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the body the screen spliced exactly as it is', async () => {
    const { fetch, calls } = answering(() => ingests(null, { status: 200 }));
    const batch = await screened({ ...PLAIN, surface: 'signerd', app: { version: '2.0.0' } });
    await postBatch(`${ENDPOINT}/`, batch, { fetch, version: '2.0.0', surface: 'signerd' });
    expect(calls[0]?.init.body).toBe(batch.body);
    expect(batch.body).toBe(
      `${batch.envelopeLine.slice(0, -1)},"events":[${batch.lines.join(',')}]}`,
    );
    expect(calls[0]?.url).toBe(`${ENDPOINT}/v1/telemetry`);
    expect(calls[0]?.init.headers).toMatchObject({ 'user-agent': 'agentpay/2.0.0 (signerd)' });
  });

  it.each([400, 401, 404, 413, 422])("answers rejected on the ingest's %i", async (status) => {
    const { fetch } = answering(() => ingests('{"code":"INVALID_TELEMETRY"}', { status }));
    await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
      result: 'rejected',
      status,
    });
  });

  it.each([429, 500, 502, 503, 504])('answers retry on a %i, marked or not', async (status) => {
    for (const answer of [() => ingests(null, { status }), () => new Response(null, { status })]) {
      const { fetch } = answering(answer);
      await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
        result: 'retry',
        status,
      });
    }
  });

  it.each([
    [403, 'a challenge page'],
    [404, "a default site's page"],
    [407, "a proxy's demand for its own credentials"],
    [400, "another server's error"],
    [413, "a proxy's body cap"],
  ])(
    'answers retry on a %i without the mark (%s): it is not the ingest refusing',
    async (status) => {
      const { fetch } = answering(
        () => new Response('<html><body>Access denied</body></html>', { status, headers: HTML }),
      );
      await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
        result: 'retry',
        status,
      });
    },
  );

  it.each([200, 201, 204])(
    'answers retry on a %i without the mark (a captive portal, a proxy): it is not the ingest taking it',
    async (status) => {
      const { fetch } = answering(
        () =>
          new Response(status === 204 ? null : '<html>Sign in to the network</html>', {
            status,
            headers: HTML,
          }),
      );
      await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
        result: 'retry',
        status,
      });
    },
  );

  it.each(['v2', '', '   ', '1234567', '2 3', '2, 2', ' 2x', '-1', '+2', '2.0', '²'])(
    'answers retry on a 204 or a 400 whose mark is not a well-formed version (%j)',
    async (mark) => {
      for (const status of [204, 400]) {
        const response = new Response(null, { status, headers: { [INGEST_HEADER]: mark } });
        expect(fromIngest(response)).toBe(false);
        const { fetch } = answering(
          () => new Response(null, { status, headers: { [INGEST_HEADER]: mark } }),
        );
        await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
          result: 'retry',
          status,
        });
      }
    },
  );

  it.each([
    ['one past', ENVELOPE_VERSION + 1],
    ['one before', ENVELOPE_VERSION - 1],
    ['far past', 999_999],
    ['zero', 0],
  ])(
    "takes the ingest's answer as final whatever version its mark names (%s: %i)",
    async (_name, version) => {
      const mark = String(version);
      expect(mark).toMatch(/^\d{1,6}$/);
      for (const [status, result] of [
        [200, 'accepted'],
        [202, 'accepted'],
        [204, 'accepted'],
        [400, 'rejected'],
        [404, 'rejected'],
        [413, 'rejected'],
        [422, 'rejected'],
      ] as const) {
        const { fetch } = answering(
          () => new Response(null, { status, headers: { [INGEST_HEADER]: mark } }),
        );
        await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
          result,
          status,
        });
      }
      for (const status of [429, 500, 503]) {
        const { fetch } = answering(
          () => new Response(null, { status, headers: { [INGEST_HEADER]: mark } }),
        );
        await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
          result: 'retry',
          status,
        });
      }
    },
  );

  it("reads the mark as who answered, never as the client's own version", () => {
    // A released client cannot be patched: when the ingest moves to the next envelope version,
    // its answers must still be final here, or every batch this client holds waits for good.
    const next = String(ENVELOPE_VERSION + 1);
    expect(next).not.toBe(INGEST_VERSION);
    const marked = (status: number) =>
      new Response(null, { status, headers: { [INGEST_HEADER]: next } });
    expect(fromIngest(marked(204))).toBe(true);
    expect(fromIngest(marked(400))).toBe(true);
    expect(fromIngest(new Response(null, { status: 204 }))).toBe(false);
  });

  it('reads the mark whatever case the header name arrives in, and the version trimmed', async () => {
    const { fetch } = answering(
      () =>
        new Response(null, { status: 204, headers: { 'Agentpay-Ingest': ` ${INGEST_VERSION} ` } }),
    );
    expect(INGEST_HEADER).toBe(INGEST_HEADER.toLowerCase());
    await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
      result: 'accepted',
      status: 204,
    });
  });

  it('keeps the Retry-After of an answer without the mark', async () => {
    const { fetch } = answering(
      () => new Response('<html>wait</html>', { status: 403, headers: { 'retry-after': '30' } }),
    );
    await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
      result: 'retry',
      status: 403,
      retryAfter: 30,
    });
  });

  it('answers retry with the seconds a Retry-After named', async () => {
    const { fetch } = answering(() =>
      ingests(null, { status: 429, headers: { 'retry-after': '120' } }),
    );
    await expect(postBatch(ENDPOINT, BATCH, options(fetch))).resolves.toEqual({
      result: 'retry',
      status: 429,
      retryAfter: 120,
    });
  });

  it('answers retry on a fetch that rejects, or throws before it returns', async () => {
    const rejecting: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    await expect(postBatch(ENDPOINT, BATCH, options(rejecting))).resolves.toEqual({
      result: 'retry',
    });
    const throwing: FetchLike = () => {
      throw new Error('boom');
    };
    await expect(postBatch(ENDPOINT, BATCH, options(throwing))).resolves.toEqual({
      result: 'retry',
    });
  });

  it('answers retry without a request for an endpoint that is not a URL', async () => {
    const { fetch, calls } = answering(() => ingests(null, { status: 204 }));
    await expect(postBatch('not a url', BATCH, options(fetch))).resolves.toEqual({
      result: 'retry',
    });
    expect(calls).toHaveLength(0);
  });

  it('abandons a fetch that never settles at 5 s and aborts its signal', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hanging: FetchLike = (_input, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    };
    let settled = false;
    const answer = postBatch(ENDPOINT, BATCH, options(hanging)).then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toEqual({ result: 'retry' });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abandons sooner when the caller has less time left, never later', async () => {
    vi.useFakeTimers();
    const hanging: FetchLike = () => new Promise<Response>(() => undefined);
    let settled = false;
    void postBatch(ENDPOINT, BATCH, { ...options(hanging), timeoutMs: 1000 }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(true);
    settled = false;
    void postBatch(ENDPOINT, BATCH, { ...options(hanging), timeoutMs: 60_000 }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expect(settled).toBe(true);
  });

  it('clears its timer once answered', async () => {
    vi.useFakeTimers();
    const { fetch } = answering(() => ingests(null, { status: 204 }));
    await postBatch(ENDPOINT, BATCH, options(fetch));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the batch cap under the ingest body cap of 512 KiB', () => {
    expect(MAX_BATCH_BYTES).toBe(448 * 1024);
    expect(MAX_BATCH_BYTES).toBeLessThan(512 * 1024);
  });
});

describe('retryAfterSeconds', () => {
  it('reads delta seconds and an HTTP date, and nothing else', () => {
    const now = Date.UTC(2026, 10, 24, 12, 0, 0);
    expect(retryAfterSeconds('60', now)).toBe(60);
    expect(retryAfterSeconds(' 0 ', now)).toBe(0);
    expect(retryAfterSeconds(new Date(now + 90_500).toUTCString(), now)).toBe(90);
    expect(retryAfterSeconds(new Date(now - 10_000).toUTCString(), now)).toBe(0);
    expect(retryAfterSeconds(null, now)).toBeUndefined();
    expect(retryAfterSeconds('-5', now)).toBeUndefined();
    expect(retryAfterSeconds('1.5', now)).toBeUndefined();
    expect(retryAfterSeconds('soon', now)).toBeUndefined();
  });
});

describe('userAgentOf', () => {
  it('keeps the header printable, whatever the version says', () => {
    expect(userAgentOf('1.4.0', 'mcp')).toBe('agentpay/1.4.0 (mcp)');
    expect(userAgentOf('1.4.0\r\nx-evil: 1', 'cli')).toBe('agentpay/1.4.0x-evil:1 (cli)');
    expect(userAgentOf('', 'cli')).toBe('agentpay/unknown (cli)');
  });
});
