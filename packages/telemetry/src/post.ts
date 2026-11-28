/**
 * One batch to the ingest, the only network call telemetry makes: a POST to `TELEMETRY_PATH` under
 * the endpoint, abandoned at `SEND_TIMEOUT_MS`, answering whether the batch is done with
 * (`accepted`, `rejected`) or is to be sent again later (`retry`). Only an answer the ingest itself
 * marked (`INGEST_HEADER`) can say the batch is done. It posts only what the key screen passed (a
 * `ScreenedBatch`), never throws and records no event.
 */
import { ENVELOPE_VERSION, type Surface } from './schema.ts';
import { ScreenedBatch } from './screen.ts';
import { TELEMETRY_PATH } from './switch.ts';

/** A post that has not answered by then is abandoned (and its request aborted). */
export const SEND_TIMEOUT_MS = 5_000;
/** The most a batch's body holds, under the ingest's 512 KiB body cap. */
export const MAX_BATCH_BYTES: number = 448 * 1024;

/**
 * The response header the ingest sets on every answer it makes on `TELEMETRY_PATH`, its value the
 * envelope version it speaks (`INGEST_VERSION`). The endpoint sits behind a proxy and a web server
 * that answer on their own (a challenge page, a default site's 404, a proxy's 403 or 407, a captive
 * portal's 200): an answer without the mark is none of the ingest's, so it neither takes nor refuses
 * a batch. Shared by the client and the ingest, so the two cannot drift.
 *
 * The mark says WHO answered, never which version: a client reads any well-formed value as the
 * ingest's, whatever the number. A released client cannot be patched, so were its reading tied to
 * its own envelope version, the ingest's next version would turn every answer it gets into a retry
 * for good. What an ingest of another version answers is then what its status says.
 */
export const INGEST_HEADER = 'agentpay-ingest';
/** The mark's value the ingest sends: the envelope version it speaks, as its decimal text. */
export const INGEST_VERSION: string = String(ENVELOPE_VERSION);
/** A well-formed mark, once trimmed: decimal digits, at most 6. */
const INGEST_MARK = /^\d{1,6}$/;

/** Whether `response` is the ingest's own answer: it carries the mark with a well-formed value. */
export function fromIngest(response: Response): boolean {
  const mark = response.headers.get(INGEST_HEADER);
  return mark !== null && INGEST_MARK.test(mark.trim());
}

/** `globalThis.fetch`, or a test's stand-in for it. */
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

/**
 * - `accepted`: the ingest's own 2xx (it carries `INGEST_HEADER`); the batch is done.
 * - `rejected`: the ingest's own 4xx other than 429; it will never take this body, so it is done
 *   too.
 * - `retry`: a 429, a 5xx, any other status, ANY answer without the ingest's mark (whatever its
 *   status), a network error or no answer in time; `retryAfter` is the seconds the answer's
 *   `Retry-After` named, when it named any. The backoff and the spool's bounds cap what a retry
 *   costs.
 */
export type PostAnswer =
  | { result: 'accepted'; status: number }
  | { result: 'rejected'; status: number }
  | { result: 'retry'; status?: number; retryAfter?: number };

export interface PostOptions {
  /** Default `globalThis.fetch`. */
  fetch?: FetchLike;
  /** The agentpay release, for the `user-agent`. */
  version: string;
  surface: Surface;
  /** Shorter than `SEND_TIMEOUT_MS` when the caller's own run has less time left; never longer. */
  timeoutMs?: number;
}

/** A header value: printable ASCII only, short (a bad header would make every post throw). */
function headerWord(text: string): string {
  return String(text)
    .replace(/[^\x21-\x7e]/g, '')
    .slice(0, 64);
}

/**
 * `agentpay/<version> (<surface>)`: what the ingest's rejected-body counter reads, so a release
 * that sends what the table refuses can be told.
 */
export function userAgentOf(version: string, surface: Surface): string {
  return `agentpay/${headerWord(version) || 'unknown'} (${headerWord(surface) || 'unknown'})`;
}

/** The seconds a `Retry-After` names: delta seconds, or an HTTP date from now. */
export function retryAfterSeconds(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d{1,10}$/.test(text)) return Number(text);
  if (text === '' || /^[-+\d.]/.test(text)) return undefined;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

function timeoutOf(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return SEND_TIMEOUT_MS;
  return Math.max(0, Math.min(SEND_TIMEOUT_MS, Math.floor(ms)));
}

/**
 * POSTs the body of `batch`, which only the key screen makes (`screenBatch`), to
 * `<endpoint>/v1/telemetry` with `content-type: application/json` and
 * `user-agent: agentpay/<version> (<surface>)`. Anything else, whatever its shape, is refused
 * unsent: the answer is `retry` and no request is made, so what it held stays where it was. The
 * abort is a timer of its own (unref'd) raced against the fetch, so a fetch that ignores its signal
 * is abandoned all the same. A redirect is not followed: a batch goes to the endpoint or nowhere.
 * A 2xx or a 4xx is final only when the ingest marked it (`fromIngest`).
 */
export async function postBatch(
  endpoint: string,
  batch: ScreenedBatch,
  options: PostOptions,
): Promise<PostAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!ScreenedBatch.holds(batch)) return { result: 'retry' };
    const body = batch.body;
    const url = new URL(TELEMETRY_PATH, endpoint);
    const controller = new AbortController();
    const abandoned = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new DOMException('telemetry post timed out', 'TimeoutError'));
        resolve(undefined);
      }, timeoutOf(options.timeoutMs));
      timer.unref?.();
    });
    const send = (options.fetch ?? globalThis.fetch)(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': userAgentOf(options.version, options.surface),
      },
      body,
      redirect: 'error',
      signal: controller.signal,
    }).then(
      (response) => response,
      () => undefined,
    );
    const response = await Promise.race([send, abandoned]);
    if (response === undefined) return { result: 'retry' };
    const status = response.status;
    const retryAfter = retryAfterSeconds(response.headers.get('retry-after'));
    const ingests = fromIngest(response);
    discard(response);
    if (ingests && status >= 200 && status < 300) return { result: 'accepted', status };
    if (ingests && status >= 400 && status < 500 && status !== 429) {
      return { result: 'rejected', status };
    }
    return retryAfter === undefined
      ? { result: 'retry', status }
      : { result: 'retry', status, retryAfter };
  } catch {
    return { result: 'retry' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The answer's body is never read: let its connection go. */
function discard(response: Response): void {
  try {
    response.body?.cancel().catch(() => undefined);
  } catch {
    // A body already taken or locked: nothing held for us to release.
  }
}
