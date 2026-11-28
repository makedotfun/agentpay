// The `serve-http` surface is the api's 402 wire contract, read only through its front door. The
// PAYMENT-REQUIRED on `GET /v1/echo` offers exact, batch-settlement and agentpay-swap in that
// order, every one Base USDC to TREASURY, the swap's executor AUTH and delegate Calibur; the
// decoded 402 is the surface's artifact, api.json. The well-known parses under core's schema with
// relay mode off (no fee), health has exactly its six keys, a paid 200 (the SDK's channel deposit
// plus voucher 1) is never cached and carries PAYMENT-RESPONSE, and the SDK's next payment with
// its payment-identifier taken out is refused, while the same payment with it is served.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ADDR, AgentpayWellKnownSchema, fromWire, HealthDocSchema } from '@agentpay/core';
import { createAgentpayFetch, fromViemAccount, MemoryStore } from '@agentpay/sdk';
import { HEALTH_PATH, WELL_KNOWN_PATH } from '@agentpay/serve';
import { type Address, isAddressEqual } from 'viem';
import { type Actor, startApi } from '../actors/index.ts';
import { type ForkContext, fundEth, fundUsdc } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { runDir } from '../lib/run-dir.ts';

const ECHO = '/v1/echo?msg=serve-http';
const SCHEMES = ['exact', 'batch-settlement', 'agentpay-swap'];
const NETWORK = 'eip155:8453';
const PAYMENT_IDENTIFIER = 'payment-identifier';
const HEALTH_KEYS = ['block', 'chainId', 'executor', 'receiver', 'schemes', 'version'];
/** serve's MIN_DEPOSIT: the channel the paid 200 opens. */
const DEPOSIT = 100_000n;
const PAYER_USDC = 200_000n;

interface Accept {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  extra?: Record<string, unknown>;
}

interface PaymentRequired {
  x402Version: number;
  error?: string;
  accepts: Accept[];
  extensions?: Record<string, unknown>;
}

interface Refusal {
  status: number;
  /** The reason the payee gave: PAYMENT-REQUIRED `error`, else PAYMENT-RESPONSE `errorReason`. */
  reason: string | undefined;
  settled: boolean;
}

/** x402's header encoding: base64 of the JSON. */
function decodeHeader<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T;
}

function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function paymentRequiredOf(res: Response): PaymentRequired {
  const header = res.headers.get('payment-required');
  assert.ok(header, `no PAYMENT-REQUIRED header on a ${res.status}`);
  return decodeHeader<PaymentRequired>(header);
}

function refusalOf(res: Response): Refusal {
  const required = res.headers.get('payment-required');
  const response = res.headers.get('payment-response');
  const settle =
    response === null
      ? undefined
      : decodeHeader<{ success?: boolean; errorReason?: string }>(response);
  return {
    status: res.status,
    reason:
      (required === null ? undefined : decodeHeader<PaymentRequired>(required).error) ??
      settle?.errorReason,
    settled: settle?.success === true,
  };
}

const run = runDir();
let fork: Fork | null = null;
let launchError: unknown = null;
try {
  fork = await forkOrSkip({ run });
} catch (err) {
  launchError = err;
}

if (launchError) {
  // `#` would come out TAP-escaped in the name the orchestrator quotes
  const message = (
    launchError instanceof Error ? launchError.message : String(launchError)
  ).replaceAll('#', '');
  test(`fork launch: ${message}`, () => {
    throw launchError;
  });
} else if (fork) {
  const f = fork;
  const ctx: ForkContext = { rpcUrl: f.rpcUrl, client: f.client, run };
  let roles: Roles | null = null;
  let api: Actor | null = null;
  let required: PaymentRequired | null = null;

  after(async () => {
    await api?.stop();
    await f.stop();
  });

  const same = (a: string | undefined, b: Address): boolean =>
    typeof a === 'string' && isAddressEqual(a as Address, b);

  test('the api starts on the fork: receiver TREASURY, executor AUTH, relay mode off', async () => {
    // Before the first tx: freshRoles reads the fork's balances to prove every key is fresh.
    roles = await freshRoles({ run, client: f.client });
    await fundEth(ctx, roles, 'AUTH');
    api = await startApi(run, roles);
    assert.ok(same(api.health.receiver, roles.TREASURY.address));
    assert.ok(same(api.health.executor, roles.AUTH.address));
  });

  test('GET /v1/echo is a 402 whose PAYMENT-REQUIRED accepts exact, batch-settlement, agentpay-swap in that order (api.json)', async () => {
    assert.ok(api, 'needs the api');
    const res = await fetch(`${api.url}${ECHO}`);
    assert.equal(res.status, 402);
    required = paymentRequiredOf(res);
    writeFileSync(join(run, 'api.json'), `${JSON.stringify(required, null, 2)}\n`);
    assert.deepEqual(
      required.accepts.map((a) => a.scheme),
      SCHEMES,
    );
  });

  test('every accept is Base USDC paid to TREASURY', () => {
    assert.ok(required && roles, 'needs the 402');
    for (const accept of required.accepts) {
      assert.equal(accept.network, NETWORK, `${accept.scheme} network`);
      assert.ok(
        same(accept.asset, ADDR.USDC),
        `${accept.scheme} asset ${accept.asset} is not USDC`,
      );
      assert.ok(
        same(accept.payTo, roles.TREASURY.address),
        `${accept.scheme} payTo ${accept.payTo} is not TREASURY`,
      );
    }
  });

  test('the agentpay-swap accept names AUTH its executor and Calibur its delegate', () => {
    assert.ok(required && roles, 'needs the 402');
    const swap = required.accepts.find((a) => a.scheme === 'agentpay-swap');
    assert.ok(swap, 'no agentpay-swap accept');
    const extra = swap.extra ?? {};
    assert.ok(
      same(extra.executor as string | undefined, roles.AUTH.address),
      `extra.executor ${String(extra.executor)} is not AUTH`,
    );
    assert.ok(
      same(extra.delegate as string | undefined, ADDR.CALIBUR),
      `extra.delegate ${String(extra.delegate)} is not Calibur`,
    );
  });

  test('the well-known parses under AgentpayWellKnownSchema with relayThirdParty false and no fee', async () => {
    assert.ok(api && roles, 'needs the api');
    const res = await fetch(`${api.url}${WELL_KNOWN_PATH}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    const wellKnown = fromWire(AgentpayWellKnownSchema, body);
    assert.equal(wellKnown.relayThirdParty, false);
    assert.ok(
      !('fee' in body),
      `relay mode is off, yet the well-known quotes a fee: ${JSON.stringify(body.fee)}`,
    );
    assert.ok(same(wellKnown.receiver, roles.TREASURY.address));
    assert.ok(same(wellKnown.executor, roles.AUTH.address));
  });

  test('health answers exactly its 6 keys', async () => {
    assert.ok(api && roles, 'needs the api');
    const res = await fetch(`${api.url}${HEALTH_PATH}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), HEALTH_KEYS);
    const health = fromWire(HealthDocSchema, body);
    assert.equal(health.chainId, 8453);
    assert.ok(same(health.receiver, roles.TREASURY.address));
    assert.ok(same(health.executor, roles.AUTH.address));
  });

  // One payer for both paid tests: the 200 opens A's channel, the refusal rides its voucher 2.
  let stripNext = false;
  const stripped: {
    sent?: Record<string, unknown>;
    original?: Record<string, unknown>;
    refusal?: Refusal;
  } = {};
  /** Sends a payment once more with its payment-identifier taken out, before sending it as signed. */
  const stripping: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const signature = request.headers.get('payment-signature');
    if (stripNext && signature !== null) {
      stripNext = false;
      const payload = decodeHeader<{ extensions?: Record<string, unknown> }>(signature);
      const { [PAYMENT_IDENTIFIER]: _id, ...extensions } = payload.extensions ?? {};
      stripped.original = payload.extensions;
      stripped.sent = extensions;
      const headers = new Headers(request.headers);
      headers.set('payment-signature', encodeHeader({ ...payload, extensions }));
      const res = await fetch(new Request(request.clone(), { headers }));
      stripped.refusal = refusalOf(res);
      await res.body?.cancel();
    }
    return fetch(request);
  };
  let payer: typeof globalThis.fetch | null = null;

  test('a paid 200 carries Cache-Control: no-store and PAYMENT-RESPONSE', async () => {
    assert.ok(api && roles, 'needs the api');
    await fundUsdc(ctx, roles.A.address, PAYER_USDC);
    payer = createAgentpayFetch({
      client: f.client,
      signer: fromViemAccount(roles.A),
      budget: { perCall: 1_000n, perDay: 10_000n },
      store: new MemoryStore(),
      channel: { deposit: DEPOSIT },
      fetch: stripping,
      maxPayments: 1,
    });
    const res = await payer(`${api.url}${ECHO}`);
    assert.equal(
      res.status,
      200,
      `the paid echo answered ${res.status}: ${await res.clone().text()}`,
    );
    assert.match(res.headers.get('cache-control') ?? '', /\bno-store\b/);
    const header = res.headers.get('payment-response');
    assert.ok(header, 'no PAYMENT-RESPONSE on the paid 200');
    const settle = decodeHeader<{ success?: boolean; network?: string }>(header);
    assert.equal(settle.success, true);
    assert.equal(settle.network, NETWORK);
    await res.body?.cancel();
  });

  test('a payment without its payment-identifier is refused; the same payment with it is served', async () => {
    assert.ok(api && payer, 'needs the paid 200');
    stripNext = true;
    const res = await payer(`${api.url}${ECHO}`);
    assert.ok(stripped.refusal, 'the SDK sent no payment to strip');
    assert.ok(
      stripped.original?.[PAYMENT_IDENTIFIER] !== undefined,
      'the SDK payment carried no payment-identifier',
    );
    assert.equal(stripped.sent?.[PAYMENT_IDENTIFIER], undefined);
    assert.deepEqual(stripped.refusal, {
      status: 402,
      reason: 'payment_identifier_required',
      settled: false,
    });
    assert.equal(
      res.status,
      200,
      `the signed payment answered ${res.status}: ${await res.clone().text()}`,
    );
    assert.ok(res.headers.get('payment-response'), 'no PAYMENT-RESPONSE on the signed payment');
    await res.body?.cancel();
  });
}
