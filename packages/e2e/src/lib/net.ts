import { type AddressInfo, createServer } from 'node:net';

/** A port nothing listens on right now, bound by the OS on 127.0.0.1. Never a default port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Rejects when `port` is already bound on 127.0.0.1: a launcher refuses to start rather than share. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', (err: NodeJS.ErrnoException) =>
      reject(
        err.code === 'EADDRINUSE'
          ? new Error(`port ${port} is already bound on 127.0.0.1: refusing to start`)
          : err,
      ),
    );
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()));
  });
}

export interface Retry429Result {
  res: Response;
  retried429: boolean;
  waited429Ms?: number;
}

/**
 * `fetch` with a per-attempt deadline that waits out one 429 (Retry-After, capped at 60s) and
 * tries once more. A shared upstream rate-limiting a run is weather, not a product failure.
 */
export async function fetchRetry429(
  url: string | URL,
  opts: RequestInit = {},
  timeoutMs = 20_000,
): Promise<Retry429Result> {
  const attempt = (): Promise<Response> => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    return fetch(url, { ...opts, signal: ctl.signal }).finally(() => clearTimeout(t));
  };
  const first = await attempt();
  if (first.status !== 429) return { res: first, retried429: false };
  const ra = Number(first.headers.get('retry-after'));
  const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : 20_000;
  await first.text().catch(() => {});
  await new Promise((r) => setTimeout(r, wait));
  return { res: await attempt(), retried429: true, waited429Ms: wait };
}
