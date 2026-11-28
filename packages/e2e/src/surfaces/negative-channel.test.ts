// The `negative-channel` surface: a batch-settlement channel whose payee misbehaves, or a payment
// whose settle fails, on the fork. N3: the api runs the `refuse-refund` fault, so A's cooperative
// close answers 503 and A exits unilaterally through relayer C: initiateWithdraw, a warp of the
// 86,400 s withdrawDelay, then finalizeWithdraw with a USDC gas leg to C. A recovers D − claimed,
// and TREASURY ends with exactly what A was served. On the way, the x402 3464 watcher: A is served
// and initiates the withdraw at once, and the api claims that latest voucher before the finalize.
// Settle-before-serve: a WETH-only payer's agentpay-swap payment, its WETH drained after the SDK
// quoted and signed but before the api broadcast, gets no 200 body and its ledger row is `failed`.
// x402 3730: the api stopped, an in-process serve() whose channel manager this file ticks takes a
// cooperative refund; with the settle watchdog disabled the claimed USDC stays in the contract
// through a tick, and with it enabled one tick moves it to TREASURY. Custody holds for every payer
// over every block the surface mined; the evidence is negative-channel.json.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, mock, test } from 'node:test';
import { ADDR } from '@agentpay/core';
import {
  type ChannelClient,
  createAgentpayFetch,
  createChannelClient,
  ErrorCode,
  fromViemAccount,
  isAgentpayError,
  MemoryStore,
} from '@agentpay/sdk';
import { type ChannelEvent, MIN_DEPOSIT, type Served, serve } from '@agentpay/serve';
import express from 'express';
import {
  type Address,
  encodeAbiParameters,
  erc20Abi,
  type Hex,
  keccak256,
  pad,
  parseAbi,
  parseEther,
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { type Actor, type RelayerC, roleKey, startApi, startRelayerC } from '../actors/index.ts';
import {
  type ForkContext,
  fundEth,
  fundUsdc,
  fundWeth,
  testClientOf,
  warp,
} from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';

const SURFACE = 'negative-channel';
const ECHO_PATH = '/v1/echo';
const ECHO = `${ECHO_PATH}?msg=${SURFACE}`;
/** The api's `GET /v1/echo` price, in USDC units. */
const ECHO_PRICE = 1_000n;
/** D: each channel's deposit, serve's minimum; each channel payer holds exactly this. */
const DEPOSIT = BigInt(MIN_DEPOSIT);
/** CHANNEL_DEFAULTS.withdrawDelay: initiateWithdraw to the first block finalizeWithdraw lands in. */
const WITHDRAW_DELAY = 86_400;
/** The USDC A's finalize batch pays C for the gas C spends relaying A's exit. */
const GAS_LEG = 10_000n;
const PAYER_WETH = parseEther('0.01');
/**
 * Ceiling on the swap payer's one call. The swap 402 asks the echo price plus the api's gas quote
 * (`extra.gasUsdc`, about 0.9 USDC on the fork), the SDK offers GAS_HEADROOM_BPS more of that gas,
 * and the budget drops any accept whose offer is above it before the selector runs: room to spare.
 */
const SWAP_BUDGET = 10_000_000n;
/** The api's channel manager ticks every TICK_SECS (60 s) of wall time; a settle waits one tick. */
const API_TICK_MS = 60_000;
const TICK_MARGIN_MS = 60_000;
/** Where WETH9 (Base's 0x4200…0006 predeploy) keeps balanceOf, then where a WETH98 layout would. */
const WETH_BALANCE_SLOTS = [3n, 0n];

const RECEIVERS_ABI = parseAbi([
  'function receivers(address receiver, address token) view returns (uint128 totalClaimed, uint128 totalSettled)',
]);

interface Accept {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

interface SignedPayload {
  accepted?: { scheme?: string; amount?: string };
  extensions?: Record<string, { info?: { id?: unknown } } | undefined>;
}

/** x402's header encoding: base64 of the JSON. */
function decodeHeader<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T;
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A fetch that keeps the batch-settlement accept of every 402 it passes through. */
function watching(seen: { channel?: Accept }): typeof globalThis.fetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    const header = res.status === 402 ? res.headers.get('payment-required') : null;
    if (header !== null) {
      const { accepts } = decodeHeader<{ accepts: Accept[] }>(header);
      seen.channel = accepts.find((a) => a.scheme === 'batch-settlement') ?? seen.channel;
    }
    return res;
  };
}

/** A channel payer: its agentpay fetch and a channel client over the same store. */
interface ChannelPayer {
  account: PrivateKeyAccount;
  pay: typeof globalThis.fetch;
  channels: ChannelClient;
  seen: { channel?: Accept };
  served: number;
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
  const message = messageOf(launchError).replaceAll('#', '');
  test(`fork launch: ${message}`, () => {
    throw launchError;
  });
} else if (fork) {
  const f = fork;
  const ctx: ForkContext = { rpcUrl: f.rpcUrl, client: f.client, run };
  const firstBlock = (await f.client.getBlockNumber({ cacheTime: 0 })) + 1n;
  const apiData = join(run, 'data', `${SURFACE}-api`);
  const record: {
    roles?: { A: Address; A2?: Address; A3?: Address; C: Address; TREASURY: Address };
    n3: Record<string, unknown>;
    settleBeforeServe: Record<string, unknown>;
    watchdog: Record<string, unknown>;
    custody: CustodyReport[];
  } = { n3: {}, settleBeforeServe: {}, watchdog: {}, custody: [] };
  let roles: Roles | null = null;
  let api: Actor | null = null;
  let relayer: RelayerC | null = null;
  let payerA: ChannelPayer | null = null;
  let channelA: Hex | null = null;
  let treasuryAtStart = 0n;
  let payer2: PrivateKeyAccount | null = null;
  let served: Served | null = null;
  let server: Server | null = null;
  let payee3 = '';
  let payer3: ChannelPayer | null = null;
  let channel3: Hex | null = null;
  let treasuryBefore3730 = 0n;
  const channelEvents: ChannelEvent[] = [];
  const serveErrors: string[] = [];

  after(async () => {
    record.watchdog.events = channelEvents;
    record.watchdog.serveErrors = serveErrors;
    writeFileSync(join(run, `${SURFACE}.json`), json(record));
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await served?.close();
    await relayer?.stop();
    await api?.stop();
    await f.stop();
  });

  const usdcOf = (owner: Address): Promise<bigint> =>
    f.client.readContract({
      address: ADDR.USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
  const wethOf = (owner: Address): Promise<bigint> =>
    f.client.readContract({
      address: ADDR.WETH,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
  /** USDC the contract holds for `receiver`: claimed into it and not yet settled out. */
  const pendingOf = async (receiver: Address, blockNumber?: bigint): Promise<bigint> => {
    const [claimed, settled] = await f.client.readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: RECEIVERS_ABI,
      functionName: 'receivers',
      args: [receiver, ADDR.USDC],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
    return claimed - settled;
  };

  function channelPayer(account: PrivateKeyAccount): ChannelPayer {
    const store = new MemoryStore();
    const signer = fromViemAccount(account);
    const seen: { channel?: Accept } = {};
    return {
      account,
      pay: createAgentpayFetch({
        client: f.client,
        signer,
        budget: { perCall: ECHO_PRICE, perDay: 100n * ECHO_PRICE },
        store,
        channel: { deposit: DEPOSIT },
        fetch: watching(seen),
        maxPayments: 1,
      }),
      channels: createChannelClient({ client: f.client, signer, store }),
      seen,
      served: 0,
    };
  }

  /** One paid echo: a 200 with the echo body, counted against the channel. */
  async function echo(payer: ChannelPayer, origin: string): Promise<void> {
    const res = await payer.pay(`${origin}${ECHO}`);
    assert.equal(
      res.status,
      200,
      `the paid echo answered ${res.status}: ${await res.clone().text()}`,
    );
    assert.deepEqual(await res.json(), { msg: SURFACE });
    payer.served += 1;
  }

  function channelOf(payer: ChannelPayer): Hex {
    assert.ok(payer.seen.channel, 'no 402 offered batch-settlement');
    const requirements = payer.seen.channel as unknown as Parameters<ChannelClient['channelOf']>[0];
    return payer.channels.channelOf(requirements).channelId;
  }

  /**
   * The fault this row needs: `owner`'s WETH gone without a tx (the payer holds no ETH to send
   * one), as if spent elsewhere between the quote and the broadcast. The balance slot is the one
   * whose stored word reads back as the balance, and balanceOf must read 0 after.
   */
  async function drainWeth(owner: Address): Promise<bigint> {
    const held = await wethOf(owner);
    assert.ok(held > 0n, `${owner} holds no WETH to drain`);
    for (const slot of WETH_BALANCE_SLOTS) {
      const index = keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, slot]),
      );
      const word = await f.client.getStorageAt({ address: ADDR.WETH, slot: index });
      if (word === undefined || BigInt(word) !== held) continue;
      await testClientOf(ctx).setStorageAt({
        address: ADDR.WETH,
        index,
        value: pad('0x0', { size: 32 }),
      });
      assert.equal(await wethOf(owner), 0n, 'the WETH balance slot was written, yet WETH is held');
      return held;
    }
    throw new Error(
      `no WETH balanceOf slot among [${WETH_BALANCE_SLOTS.join(', ')}] holds ${owner}'s ${held}`,
    );
  }

  test('the api starts with the refuse-refund fault; A opens a channel of D and is served 3 echoes', async () => {
    roles = await freshRoles({ run, client: f.client });
    const { A, C, TREASURY } = roles;
    record.roles = { A: A.address, C: C.address, TREASURY: TREASURY.address };
    await fundEth(ctx, roles, 'AUTH');
    await fundEth(ctx, roles, 'C');
    [api, relayer] = await Promise.all([
      startApi(run, roles, { faults: ['refuse-refund'], dataDir: apiData, surface: SURFACE }),
      startRelayerC(run, roles, { surface: SURFACE }),
    ]);
    treasuryAtStart = await usdcOf(TREASURY.address);
    await fundUsdc(ctx, A.address, DEPOSIT);
    payerA = channelPayer(A);
    for (let i = 0; i < 3; i += 1) await echo(payerA, api.url);
    channelA = channelOf(payerA);
    const onchain = await payerA.channels.readChannel(channelA);
    assert.equal(onchain.balance, DEPOSIT);
    assert.equal(await usdcOf(A.address), 0n, 'A should hold nothing outside the channel');
    record.n3.channelId = channelA;
  });

  test('N3: the payee refuses the cooperative refund, 503 SETTLEMENT_FAILED, and the channel is untouched', async () => {
    assert.ok(payerA && channelA, 'needs A’s channel');
    const id = channelA;
    await assert.rejects(payerA.channels.closeChannel({ channelId: id }), (error: unknown) => {
      assert.ok(
        isAgentpayError(error, ErrorCode.SETTLEMENT_FAILED),
        `closeChannel failed otherwise: ${messageOf(error)}`,
      );
      record.n3.refundRefused = error.detail;
      return true;
    });
    const onchain = await payerA.channels.readChannel(id);
    assert.equal(onchain.balance, DEPOSIT);
    assert.equal(onchain.totalClaimed, 0n);
    assert.equal(onchain.withdrawal.initiatedAt, 0);
  });

  test('x402 issue 3464: A initiates a withdraw right after being served, and the api claims the latest voucher before the finalize', async () => {
    assert.ok(roles && api && relayer && payerA && channelA, 'needs A’s channel and relayer C');
    const { TREASURY } = roles;
    const payer = payerA;
    const id = channelA;
    await echo(payer, api.url);
    const charged = BigInt(payer.served) * ECHO_PRICE;
    const before = await payer.channels.readChannel(id);
    assert.equal(before.totalClaimed, 0n, 'the api claimed before the withdraw, not on it');

    const initiate = await payer.channels.exitChannel({ channelId: id, relayer: relayer.address });
    assert.equal(initiate.phase, 'initiate');
    assert.equal(initiate.amount, DEPOSIT);
    assert.ok(
      initiate.authorization,
      'A has no code yet: its first batch carries a 7702 authorization',
    );
    const sent = await relayer.relay(initiate, 'C relays A initiateWithdraw (N3)');
    assert.ok(sent.sent, `C did not send A's initiateWithdraw: ${sent.sent ? '' : sent.detail}`);
    assert.equal(sent.receipt.status, 'success');
    record.n3.initiate = {
      tx: sent.hash,
      block: sent.receipt.blockNumber,
      amount: initiate.amount,
    };

    // No warp: the watcher's claim, not the claim interval, lands it.
    const claimed = await poll(
      () => payer.channels.readChannel(id),
      (c) => c.totalClaimed === charged,
      {
        what: `the api's claim of ${charged} on ${id} after the WithdrawInitiated`,
        timeoutMs: 60_000,
        intervalMs: 1_000,
      },
    );
    assert.equal(claimed.withdrawal.amount, DEPOSIT);
    assert.ok(claimed.withdrawal.initiatedAt > 0, 'the withdrawal is still pending');
    assert.equal(await pendingOf(TREASURY.address), charged);
    record.n3.claimed = charged;
  });

  test('N3: the exit through relayer C after a warp of 86,400 s: A recovers D − claimed, C is paid its gas leg', async () => {
    assert.ok(roles && relayer && payerA && channelA, 'needs the initiated withdraw');
    const { A, C } = roles;
    const id = channelA;
    const claimed = BigInt(payerA.served) * ECHO_PRICE;
    const at = await warp(ctx, WITHDRAW_DELAY);

    const finalize = await payerA.channels.exitChannel({
      channelId: id,
      relayer: relayer.address,
      gasLeg: GAS_LEG,
    });
    assert.equal(finalize.phase, 'finalize');
    assert.equal(finalize.amount, DEPOSIT - claimed);
    assert.ok(
      finalize.notBefore !== undefined && finalize.notBefore <= at,
      `finalizeWithdraw opens at ${finalize.notBefore}, after the warp's ${at}`,
    );
    const [a0, c0] = await Promise.all([usdcOf(A.address), usdcOf(C.address)]);
    const sent = await relayer.relay(finalize, 'C relays A finalizeWithdraw + gas leg (N3)');
    assert.ok(sent.sent, `C did not send A's finalizeWithdraw: ${sent.sent ? '' : sent.detail}`);
    assert.equal(sent.receipt.status, 'success');

    const [a1, c1] = await Promise.all([usdcOf(A.address), usdcOf(C.address)]);
    assert.equal(a1 - a0 + GAS_LEG, DEPOSIT - claimed, 'A did not recover D − claimed');
    assert.equal(c1 - c0, GAS_LEG, 'C was not paid its gas leg');
    const onchain = await payerA.channels.readChannel(id);
    assert.equal(onchain.available, 0n);
    assert.equal(onchain.totalClaimed, claimed);
    assert.equal(onchain.withdrawal.initiatedAt, 0);
    assert.equal(await f.client.getBalance({ address: A.address }), 0n);
    record.n3.finalize = {
      tx: sent.hash,
      recovered: a1 - a0 + GAS_LEG,
      gasLeg: GAS_LEG,
      warpedTo: at,
    };
  });

  test('N3: TREASURY keeps exactly what A was served: the api settles the claim within a tick of the warp', async () => {
    assert.ok(roles && payerA, 'needs the exit');
    const { TREASURY } = roles;
    const earned = BigInt(payerA.served) * ECHO_PRICE;
    // Both reads at one block: the api's settle may land between two.
    const atBlock = async (): Promise<{ gained: bigint; pending: bigint }> => {
      const blockNumber = await f.client.getBlockNumber({ cacheTime: 0 });
      const [held, pending] = await Promise.all([
        f.client.readContract({
          address: ADDR.USDC,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [TREASURY.address],
          blockNumber,
        }),
        pendingOf(TREASURY.address, blockNumber),
      ]);
      return { gained: held - treasuryAtStart, pending };
    };
    const now = await atBlock();
    assert.equal(now.gained + now.pending, earned, 'TREASURY is owed other than what A was served');
    const settled = await poll(atBlock, (s) => s.pending === 0n, {
      what: `the api's settle of ${earned} to TREASURY`,
      timeoutMs: API_TICK_MS + TICK_MARGIN_MS,
      intervalMs: 2_000,
    });
    assert.equal(settled.gained, earned);
    record.n3.treasuryGained = settled.gained;
  });

  test('settle-before-serve: a swap payment whose WETH is drained between quote and broadcast gets no 200 body, and the ledger shows failed', async () => {
    assert.ok(api && roles, 'needs the api');
    const { TREASURY } = roles;
    payer2 = (await freshRoles({ run, client: f.client })).A;
    const A2 = payer2;
    if (record.roles) record.roles.A2 = A2.address;
    await fundWeth(ctx, A2.address, PAYER_WETH);
    const treasury0 = await usdcOf(TREASURY.address);

    const attempt: {
      scheme?: string;
      offered?: string;
      paymentId?: string;
      drained?: bigint;
      status?: number;
      body?: string;
    } = {};
    const draining: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const signature = request.headers.get('payment-signature');
      if (signature === null) return fetch(request);
      const payload = decodeHeader<SignedPayload>(signature);
      attempt.scheme = payload.accepted?.scheme;
      attempt.offered = payload.accepted?.amount;
      const id = payload.extensions?.['payment-identifier']?.info?.id;
      attempt.paymentId = typeof id === 'string' ? id : undefined;
      attempt.drained ??= await drainWeth(A2.address);
      const res = await fetch(request);
      attempt.status = res.status;
      attempt.body = await res.clone().text();
      return res;
    };
    const pay = createAgentpayFetch({
      client: f.client,
      signer: fromViemAccount(A2),
      budget: { perCall: SWAP_BUDGET, perDay: SWAP_BUDGET },
      store: new MemoryStore(),
      fetch: draining,
      maxPayments: 1,
      maxSends: 1,
    });
    const outcome = await pay(`${api.url}${ECHO}`).then(
      async (res) => ({ status: res.status, body: await res.text() }),
      (error: unknown) => ({ error: messageOf(error) }),
    );
    record.settleBeforeServe = { payer: A2.address, attempt, outcome };

    assert.equal(attempt.scheme, 'agentpay-swap', 'A2 holds only WETH: it pays by agentpay-swap');
    assert.ok(attempt.drained, 'the SDK sent no payment to drain ahead of');
    assert.ok(attempt.paymentId, 'the payment carried no payment-identifier');
    assert.notEqual(attempt.status, 200, `the failed settle was served: ${attempt.body}`);
    assert.ok(!attempt.body?.includes(SURFACE), `the echo body went out: ${attempt.body}`);
    if ('status' in outcome) assert.notEqual(outcome.status, 200);

    const db = new DatabaseSync(join(apiData, 'agentpay.sqlite'), { readOnly: true });
    let row: Record<string, unknown> | undefined;
    try {
      row = db
        .prepare('SELECT scheme, status, tx_hash FROM payments WHERE payment_id = ?')
        .get(attempt.paymentId) as Record<string, unknown> | undefined;
    } finally {
      db.close();
    }
    record.settleBeforeServe.ledger = row;
    assert.ok(row, `the api's ledger has no row for ${attempt.paymentId}`);
    assert.equal(row.scheme, 'agentpay-swap');
    assert.equal(row.status, 'failed');
    assert.equal(
      await usdcOf(TREASURY.address),
      treasury0,
      'TREASURY was paid for a failed settle',
    );
    assert.equal(await f.client.getBalance({ address: A2.address }), 0n);
  });

  test('x402 issue 3730 setup: the api stopped, an in-process serve whose manager only this file ticks, nothing pending for TREASURY', async () => {
    assert.ok(roles, 'needs the roles');
    const { TREASURY } = roles;
    // The api shares AUTH's nonces and TREASURY's pending settle: its ticks would race this row.
    await api?.stop();
    api = null;
    const s = serve(
      {
        network: 'base-fork',
        rpcUrl: f.rpcUrl,
        receiver: TREASURY.address,
        executorKey: roleKey(run, roles, 'AUTH'),
        routes: {
          [`GET ${ECHO_PATH}`]: {
            price: ECHO_PRICE.toString(),
            description: 'echo',
            schemes: ['batch-settlement'],
          },
        },
        dataDir: join(run, 'data', `${SURFACE}-3730`),
        reconcileIntervalMs: 0,
      },
      {
        channelClock: async () =>
          Number((await f.client.getBlock({ blockTag: 'latest' })).timestamp),
        onChannelEvent: (event) => channelEvents.push(event),
        onError: (error) => serveErrors.push(messageOf(error)),
      },
    );
    served = s;
    await s.ready;
    // serve started the manager once ready (its first tick included): from here, tick() by hand.
    await s.channels.stop();
    await s.channels.watchdog.check('interval');
    assert.equal(await pendingOf(TREASURY.address), 0n);

    const app = express();
    app.use(s.router);
    app.get(ECHO_PATH, (req, res) => {
      const { msg } = req.query;
      res.json({ msg: typeof msg === 'string' ? msg : '' });
    });
    const listening = app.listen(0, '127.0.0.1');
    server = listening;
    await new Promise<void>((resolve, reject) => {
      listening.once('listening', resolve);
      listening.once('error', reject);
    });
    payee3 = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;

    const A3 = (await freshRoles({ run, client: f.client })).A;
    if (record.roles) record.roles.A3 = A3.address;
    await fundUsdc(ctx, A3.address, DEPOSIT);
    payer3 = channelPayer(A3);
    for (let i = 0; i < 3; i += 1) await echo(payer3, payee3);
    channel3 = channelOf(payer3);
    const onchain = await payer3.channels.readChannel(channel3);
    assert.equal(onchain.balance, DEPOSIT);
    assert.equal(onchain.totalClaimed, 0n, 'nothing claims until a tick or the refund');
    treasuryBefore3730 = await usdcOf(TREASURY.address);
    record.watchdog.channelId = channel3;
  });

  test('x402 issue 3730: with the watchdog disabled, the cooperative refund leaves the claimed USDC in the contract, through a tick', async () => {
    assert.ok(roles && served && payer3 && channel3, 'needs the in-process serve and A3’s channel');
    const { TREASURY } = roles;
    const charged = BigInt(payer3.served) * ECHO_PRICE;
    const disabled = mock.method(served.channels.watchdog, 'check', async () => ({
      status: 'idle' as const,
    }));
    try {
      const refund = await payer3.channels.closeChannel({ channelId: channel3 });
      assert.equal(refund.refunded, DEPOSIT - charged);
      record.watchdog.refund = { tx: refund.txHash, refunded: refund.refunded, claimed: charged };
      const onchain = await payer3.channels.readChannel(channel3);
      assert.equal(onchain.totalClaimed, charged, 'the refund did not claim what A3 was served');
      assert.equal(onchain.available, 0n);
      assert.equal(await usdcOf(payer3.account.address), DEPOSIT - charged);
      assert.equal(await pendingOf(TREASURY.address), charged);
      assert.equal(await usdcOf(TREASURY.address), treasuryBefore3730);

      const report = await served.channels.tick();
      assert.ok(disabled.mock.callCount() >= 2, 'the refund and the tick both asked the watchdog');
      assert.equal(report.settle.status, 'idle');
      assert.equal(await pendingOf(TREASURY.address), charged, 'the claim left the contract');
      assert.equal(await usdcOf(TREASURY.address), treasuryBefore3730);
    } finally {
      disabled.mock.restore();
    }
  });

  test('x402 issue 3730: with the watchdog enabled, that USDC reaches TREASURY within one tick', async () => {
    assert.ok(roles && served && payer3, 'needs the refunded channel');
    const { TREASURY } = roles;
    const charged = BigInt(payer3.served) * ECHO_PRICE;
    const report = await served.channels.tick();
    assert.equal(report.settle.status, 'settled', `the tick's settle: ${json(report.settle)}`);
    if (report.settle.status === 'settled') {
      assert.equal(report.settle.amount, charged);
      record.watchdog.settle = { tx: report.settle.transaction, amount: report.settle.amount };
    }
    assert.equal(await usdcOf(TREASURY.address), treasuryBefore3730 + charged);
    assert.equal(await pendingOf(TREASURY.address), 0n);
  });

  test('custody holds over every block the surface mined, for A, A2 and A3', async () => {
    assert.ok(roles, 'needs the roles');
    const { A, AUTH, TREASURY, FEE } = roles;
    const to = await f.client.getBlockNumber({ cacheTime: 0 });
    const payers = [A, payer2, payer3?.account].filter((p): p is PrivateKeyAccount => !!p);
    for (const payer of payers) {
      record.custody.push(
        await checkCustody({
          client: f.client,
          run,
          roles: { A: payer, AUTH, TREASURY, FEE },
          from: firstBlock,
          to,
        }),
      );
    }
    for (const report of record.custody) assertCustodyHeld(report);
  });
}
