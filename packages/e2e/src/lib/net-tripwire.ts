// Loaded with `node --import ./packages/e2e/src/lib/net-tripwire.ts <actor>`: every e2e actor
// talks to loopback only (the fork, the api, the payees). It installs an undici global
// dispatcher, so `fetch` (and viem's http transport on top of it) records each origin it
// contacts in <run>/net.jsonl and net.json, and refuses any host that is not loopback. Node's
// `http.request` does not go through undici and is not covered.
import { Agent, type Dispatcher, setGlobalDispatcher } from 'undici';
import { currentSurface, E2E_ENV } from './env.ts';
import { appendNet, isLoopbackHost, writeNet } from './net-log.ts';

const run = process.env[E2E_ENV.run] || null;
const surface = currentSurface();
const seen = new Set<string>();

class TripwireAgent extends Agent {
  override dispatch(
    opts: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const origin = new URL(String(opts.origin));
    const allowed = isLoopbackHost(origin.hostname);
    if (!allowed || !seen.has(origin.origin)) {
      seen.add(origin.origin);
      if (run) {
        appendNet(run, {
          at: new Date().toISOString(),
          pid: process.pid,
          surface,
          origin: origin.origin,
          host: origin.hostname,
          allowed,
        });
        writeNet(run);
      }
    }
    if (!allowed) {
      const message = `NET_TRIPWIRE: refused ${opts.method ?? 'GET'} ${origin.origin}: e2e actors reach loopback only`;
      process.stderr.write(`${message}\n`);
      throw new Error(message);
    }
    return super.dispatch(opts, handler);
  }
}

setGlobalDispatcher(new TripwireAgent());
