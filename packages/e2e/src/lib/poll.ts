export interface PollOptions {
  /** What is awaited, for the timeout message: `fork RPC on :8545`. */
  what: string;
  timeoutMs?: number;
  intervalMs?: number;
  /** Checked before every reading: a reason here (a child that died) stops the wait at once. */
  abort?: () => string | null;
}

/** Thrown when a poll gives up: the message carries the last value read, never just "timed out". */
export class PollTimeoutError extends Error {
  readonly last: unknown;
  constructor(message: string, last: unknown) {
    super(message);
    this.name = 'PollTimeoutError';
    this.last = last;
  }
}

/** Thrown when `abort` names a reason to stop waiting. */
export class PollAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PollAbortedError';
  }
}

/**
 * Read until `check` accepts a value, every `intervalMs`, for at most `timeoutMs`. A read that
 * throws counts as a reading (its message is kept as the last value). The timeout error quotes
 * the last value, so a wait that never converged says where it stood.
 */
export async function poll<T>(
  read: () => T | Promise<T>,
  check: (value: T) => boolean,
  opts: PollOptions,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let last: unknown = '(never read)';
  for (;;) {
    const stop = opts.abort?.();
    if (stop) throw new PollAbortedError(`gave up waiting for ${opts.what}: ${stop}`);
    try {
      const value = await read();
      last = value;
      if (check(value)) return value;
    } catch (err) {
      last = `read failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (Date.now() >= deadline) {
      throw new PollTimeoutError(
        `timeout after ${timeoutMs}ms waiting for ${opts.what} (last value: ${describe(last)})`,
        last,
      );
    }
    await new Promise((r) =>
      setTimeout(r, Math.min(intervalMs, Math.max(0, deadline - Date.now()))),
    );
  }
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
    return text === undefined ? String(value) : text.slice(0, 300);
  } catch {
    return String(value);
  }
}
