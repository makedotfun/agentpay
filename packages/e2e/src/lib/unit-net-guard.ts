// A vitest setup file, run before every test file of every project the root vitest.config.ts
// names: a unit test reaches loopback only. Like the e2e net tripwire it installs an undici global
// dispatcher, so a real `fetch` (and viem's http transport on top of it) to a host that is not
// loopback is refused with a named error before anything leaves the machine. Code that swallows a
// failed send (telemetry never throws into its caller) would hide that refusal, so each refusal is
// also kept, and the test it happened in fails at its end, naming it: a test that forgot to inject
// its fetch fails loudly instead of posting to a real endpoint.
//
// An injected or stubbed fetch never reaches the dispatcher and is unaffected; a test that installs
// its own dispatcher (undici's MockAgent) replaces this one while it runs. Node's `http.request`
// does not go through undici and is not covered.
import { Agent, type Dispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, afterEach } from 'vitest';
import { isLoopbackHost } from './net-log.ts';

/** What the guard keeps between a refusal and the end of the test it happened in. */
interface UnitNetGuardState {
  /** One message per refused request since the last test ended, oldest first. */
  refused: string[];
}

/**
 * Where the state lives: on the global, where unit-net-guard.test.ts reads it by the same key
 * without importing this file.
 */
const UNIT_NET_GUARD_KEY = Symbol.for('agentpay.e2e.unit-net-guard');

const state: UnitNetGuardState = { refused: [] };
(globalThis as Record<symbol, unknown>)[UNIT_NET_GUARD_KEY] = state;

class UnitNetGuard extends Agent {
  override dispatch(
    opts: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const origin = new URL(String(opts.origin));
    if (!isLoopbackHost(origin.hostname)) {
      const message =
        `UNIT_NET_GUARD: refused ${opts.method ?? 'GET'} ${origin.origin}: ` +
        'unit tests reach loopback only; inject a fetch or serve it on 127.0.0.1';
      state.refused.push(message);
      process.stderr.write(`${message}\n`);
      throw new Error(message);
    }
    return super.dispatch(opts, handler);
  }
}

setGlobalDispatcher(new UnitNetGuard());

/** Fails the test (or the file, after its last test) when a request was refused while it ran. */
function failOnRefused(): void {
  const refused = state.refused.splice(0);
  if (refused.length > 0) throw new Error(refused.join('\n'));
}

afterEach(failOnRefused);
afterAll(failOnRefused);
