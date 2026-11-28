import { isIPv6 } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

// A per-IP token bucket for serve's two public routes that spend RPC: GET /agentpay/v1/quote and
// POST /agentpay/v1/pay. Each client holds up to `burst` tokens and regains `perMinute` a minute;
// a request spends one, and one that finds its bucket empty is answered 429 with Retry-After
// before a body is parsed or the chain is read. The client is `req.ip`: behind a reverse proxy the
// app must trust it, or every request shares the proxy's bucket. Trust exactly one hop, from a
// loopback or private peer (nginx on the same host, or the bridge gateway, 172.x, behind a
// Docker-published port): `app.set('trust proxy', trustOneProxyHop)` (trust-proxy.ts). Never
// `'loopback, uniquelocal'`: a client the proxy saw at a private address then picks its own key
// in X-Forwarded-For. The buckets live in memory; a restart refills them all.

export interface RateLimit {
  /** Tokens a client regains a minute: its sustained requests a minute. */
  perMinute: number;
  /** The most tokens a client holds: the requests it may make at once after a quiet spell. */
  burst: number;
}

export interface RateLimiterOptions {
  /** The clock buckets refill on, ms. Default Date.now. */
  now?: () => number;
}

interface Bucket {
  tokens: number;
  /** When `tokens` was counted, ms. */
  at: number;
}

/** How often the buckets of clients quiet long enough to be full again are dropped, ms. */
const SWEEP_MS = 60_000;

/**
 * The bucket a client address draws on: an IPv4 address (IPv4-mapped IPv6 included) is its own;
 * an IPv6 address shares its /64, the block one host is usually handed whole.
 */
export function clientKey(ip: string | undefined): string {
  if (ip === undefined || ip === '') return 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1] !== undefined) return mapped[1];
  const address = ip.split('%')[0] ?? ip;
  if (!isIPv6(address)) return ip;
  const [head = '', tail] = address.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  // A trailing dotted IPv4 is two groups.
  const width = right.reduce((n, group) => n + (group.includes('.') ? 2 : 1), 0);
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - width).fill('0'), ...right];
  const prefix = groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}

/** Express middleware: at most `limit` per client; over it, 429 `{ code: 'RATE_LIMITED', detail }`. */
export function rateLimiter(limit: RateLimit, options: RateLimiterOptions = {}): RequestHandler {
  const now = options.now ?? Date.now;
  const perMs = limit.perMinute / 60_000;
  const buckets = new Map<string, Bucket>();
  let swept = now();
  const tokensAt = (bucket: Bucket, t: number): number =>
    Math.min(limit.burst, bucket.tokens + (t - bucket.at) * perMs);

  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    if (t - swept >= SWEEP_MS) {
      swept = t;
      for (const [key, bucket] of buckets) {
        if (tokensAt(bucket, t) >= limit.burst) buckets.delete(key);
      }
    }
    const key = clientKey(req.ip);
    const bucket = buckets.get(key);
    const tokens = bucket === undefined ? limit.burst : tokensAt(bucket, t);
    if (tokens >= 1) {
      buckets.set(key, { tokens: tokens - 1, at: t });
      next();
      return;
    }
    buckets.set(key, { tokens, at: t });
    const retryAfter = Math.max(1, Math.ceil((1 - tokens) / perMs / 1_000));
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({
      code: 'RATE_LIMITED',
      detail: `over ${limit.perMinute} requests a minute (burst ${limit.burst}) from this client; retry in ${retryAfter} s`,
    });
  };
}
