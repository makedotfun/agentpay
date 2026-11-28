/**
 * What a peer's answer may cost and carry. A payee, a relayer or a facilitator chooses its own
 * answer, so its body is read through `readCapped` alone: as a stream, stopped and cancelled once
 * it passes a byte cap, and given up at a deadline or after a silence, never buffered whole before
 * a cap is checked and never waited on without an end. What of its text a caller repeats goes through
 * `peerWord` (a short token, else nothing) or `cleanPeerText` (cut and cleaned of control
 * characters).
 */

/**
 * How long a peer's short answer (an error, a well-known document, a quote, a receipt) may take to
 * arrive once its headers are in: as long as a caller gives a signature.
 */
export const PEER_READ_TIMEOUT_MS = 10_000;

/** A peer's document (a well-known, a quote, a receipt) is a few fields: kilobytes, never more. */
export const PEER_DOCUMENT_MAX_BYTES: number = 64 * 1024;

/** A peer's error answer is a code and a sentence. */
export const PEER_ERROR_MAX_BYTES: number = 16 * 1024;

/**
 * The longest PAYMENT-REQUIRED header decoded: Node's own fetch refuses all of a response's
 * headers past 16 KiB, and an injected fetch may have no limit of its own.
 */
export const PAYMENT_REQUIRED_MAX_CHARS: number = 16 * 1024;

/** How reading a body through `readCapped` ended. */
export type CappedBody =
  /** The whole body, at most `maxBytes`. */
  | { kind: 'whole'; bytes: Uint8Array }
  /**
   * The body passed `maxBytes`: its first `maxBytes` bytes, and how many bytes were pulled before
   * the stream was cancelled (at least `maxBytes + 1`; the rest was never read).
   */
  | { kind: 'too_large'; bytes: Uint8Array; pulled: number }
  /** The deadline passed (or the signal aborted) first: what had arrived, the stream cancelled. */
  | { kind: 'timed_out'; bytes: Uint8Array }
  /**
   * No byte arrived for `idleMs` first: what had arrived before the silence, the stream
   * cancelled.
   */
  | { kind: 'idle'; bytes: Uint8Array };

export interface ReadCappedOptions {
  /** The most bytes kept; one more and the read stops. */
  maxBytes: number;
  /** Milliseconds the whole read may take. */
  timeoutMs?: number;
  /**
   * Milliseconds the read may wait for its next byte: counted from the start of the read and
   * again from every chunk that carries a byte, so a body that keeps arriving, however slowly
   * in all, is never cut by it.
   */
  idleMs?: number;
  /** Ends the read as the deadline does. */
  signal?: AbortSignal;
}

/**
 * Reads `response.body` as a stream up to `options.maxBytes`, until `options.timeoutMs` passes,
 * no byte arrives for `options.idleMs`, or `options.signal` aborts (at least one of the three is
 * required: no read waits without an end). Past the cap, the deadline or the silence the stream
 * is cancelled, so nothing more is pulled from the peer, and the kind says which ended it. A
 * response with no body is an empty whole one. A stream that errors while it is read (the
 * connection dropped after the headers) throws `PeerAnswerError` `read_failed`, the stream's error
 * its cause: a class of the SDK's own, so a caller tells a broken answer by it, never by a message.
 */
export async function readCapped(
  response: Pick<Response, 'body'>,
  options: ReadCappedOptions,
): Promise<CappedBody> {
  const { maxBytes, timeoutMs, idleMs, signal } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`readCapped: maxBytes ${maxBytes} is not a whole number of bytes`);
  }
  if (timeoutMs === undefined && idleMs === undefined && signal === undefined) {
    throw new TypeError('readCapped needs an end: a timeoutMs, an idleMs or a signal');
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new RangeError(`readCapped: timeoutMs ${timeoutMs} is not a duration`);
  }
  if (idleMs !== undefined && (!Number.isFinite(idleMs) || idleMs < 0)) {
    throw new RangeError(`readCapped: idleMs ${idleMs} is not a duration`);
  }
  const body = response.body;
  if (body === null || body === undefined) return { kind: 'whole', bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let stop = (_why: 'timed_out' | 'idle'): void => {};
  // The first end to come wins: a promise settles once.
  const stopped = new Promise<'timed_out' | 'idle'>((resolve) => {
    stop = resolve;
  });
  const timedOut = (): void => stop('timed_out');
  const timer = timeoutMs === undefined ? undefined : setTimeout(timedOut, timeoutMs);
  let silence = idleMs === undefined ? undefined : setTimeout(() => stop('idle'), idleMs);
  const heard = (): void => {
    if (silence === undefined) return;
    clearTimeout(silence);
    silence = setTimeout(() => stop('idle'), idleMs);
  };
  if (signal?.aborted === true) timedOut();
  signal?.addEventListener('abort', timedOut, { once: true });
  const cancel = (): void => {
    reader.cancel().catch(() => {
      // A stream that cannot be cancelled is let go: nothing more is read from it.
    });
  };
  const read = () =>
    reader.read().catch((error: unknown) => {
      throw new PeerAnswerError('read_failed', options, { cause: error });
    });
  try {
    for (;;) {
      const next = await Promise.race([read(), stopped]);
      if (next === 'timed_out' || next === 'idle') {
        cancel();
        return { kind: next, bytes: joined(chunks, size) };
      }
      if (next.done) return { kind: 'whole', bytes: joined(chunks, size) };
      const chunk = bytesOf(next.value);
      // Only a byte breaks the silence: an empty chunk is no sign of an answer coming.
      if (chunk.byteLength > 0) heard();
      if (size + chunk.byteLength > maxBytes) {
        cancel();
        chunks.push(chunk.subarray(0, maxBytes - size));
        return {
          kind: 'too_large',
          bytes: joined(chunks, maxBytes),
          pulled: size + chunk.byteLength,
        };
      }
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (silence !== undefined) clearTimeout(silence);
    signal?.removeEventListener('abort', timedOut);
  }
}

/**
 * Why a peer's answer was not read: too large, too slow, silent too long, not JSON, or its stream
 * broke off while it was read (`read_failed`, the one `readCapped` itself throws).
 */
export type PeerAnswerFailure = 'too_large' | 'timed_out' | 'idle' | 'not_json' | 'read_failed';

/**
 * A peer's answer that could not be read, in fixed words: never any of the answer's text (a
 * runtime's own parse error quotes the start of the body, and a stream's error can say anything).
 */
export class PeerAnswerError extends Error {
  readonly reason: PeerAnswerFailure;

  constructor(reason: PeerAnswerFailure, options: ReadCappedOptions, errorOptions?: ErrorOptions) {
    super(
      reason === 'too_large'
        ? `the answer is over ${options.maxBytes} bytes`
        : reason === 'timed_out'
          ? options.timeoutMs === undefined
            ? 'the answer did not arrive before the call was stopped'
            : `the answer did not arrive within ${options.timeoutMs} ms`
          : reason === 'idle'
            ? `no byte of the answer arrived for ${options.idleMs} ms`
            : reason === 'read_failed'
              ? 'the answer broke off while it was read'
              : 'the answer is not JSON',
      errorOptions,
    );
    this.name = 'PeerAnswerError';
    this.reason = reason;
  }
}

/**
 * `response`'s body read through `readCapped` and parsed as JSON; a body too large, too slow, not
 * JSON or broken off throws `PeerAnswerError`.
 */
export async function readCappedJson(
  response: Pick<Response, 'body'>,
  options: ReadCappedOptions,
): Promise<unknown> {
  const read = await readCapped(response, options);
  if (read.kind !== 'whole') throw new PeerAnswerError(read.kind, options);
  try {
    return JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    throw new PeerAnswerError('not_json', options);
  }
}

/**
 * A peer's word a caller may repeat: a short token, never a URL, a sentence or a control. The
 * Solana contract's `SHORT_TOKEN` is the same pattern (neither package may import the other); a
 * wallet test holds the two equal.
 */
export const PEER_WORD: RegExp = /^[A-Za-z0-9:._-]{1,96}$/;

/** `value` when it is a `PEER_WORD`, else undefined. */
export function peerWord(value: unknown): string | undefined {
  return typeof value === 'string' && PEER_WORD.test(value) ? value : undefined;
}

/** What a control character in a peer's text is shown as. */
const REPLACED = '\uFFFD';

/**
 * A peer's text cut to `maxChars` (an ellipsis says it was) and every control character (C0, DEL
 * and C1, tab and newline included) replaced by U+FFFD: it stays on one line and moves no cursor.
 */
export function cleanPeerText(text: string, maxChars: number): string {
  let cut = text;
  if (text.length > maxChars) {
    cut = text.slice(0, maxChars);
    // Never half a surrogate pair at the cut.
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    cut = `${cut}…`;
  }
  return cut.replace(/\p{Cc}/gu, REPLACED);
}

/**
 * A body's text form with its C0 and C1 control characters and DEL replaced by U+FFFD, bar tab,
 * newline and carriage return: the text keeps its lines and no escape sequence survives.
 */
export function cleanBodyText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the match.
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, REPLACED);
}

function bytesOf(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  throw new TypeError('readCapped: the body yielded a chunk that is not bytes');
}

function joined(chunks: readonly Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]?.byteLength === size) return chunks[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
