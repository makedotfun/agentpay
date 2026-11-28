// Metric steps 1, 2 and 4 against apps/api, driven only through createAgentpayFetch: A opens a
// batch-settlement channel with all of D on the first paid GET /v1/echo, pays 19 more vouchers,
// the api claims at +900 s and settles at +3,600 s of fork time (TREASURY +20,000), then A closes
// the channel cooperatively and the x402 issue #3730 watchdog settles what the refund claimed
// before the api answers. Custody is checked over every block the surface mined, and no actor
// asked for a human.
//
// The api ticks every 60 s of wall time against the FORK's clock, so each claim and settle is a
// `warp` followed by a wait of at most one tick.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ADDR } from '@agentpay/core';
import {
  type ChannelClient,
  type ChannelRecord,
  closeChannel,
  createAgentpayFetch,
  createChannelClient,
  fromViemAccount,
  MemoryStore,
  type OnChainChannel,
} from '@agentpay/sdk';
import {
  type Address,
  erc20Abi,
  type Hex,
  isAddressEqual,
  parseAbi,
  parseAbiItem,
  parseEther,
} from 'viem';
import { type Actor, startApi } from '../actors/index.ts';
import { type ForkContext, fundEth, fundUsdc, fundWeth, warp } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { type HumanTouchCounter, humanTouchCounter } from '../invariants/human-touch.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';

/** The metric's D: A's whole USDC, all of it escrowed by the first payment. */
const D = 1_000_000n;
/** The metric's W: WETH the channel must leave alone. */
const W = parseEther('0.01');
/** apps/api's ECHO_PRICE. */
const PRICE = 1_000n;
const STEP2_CALLS = 20;
const CLAIM_INTERVAL_SECS = 900;
const SETTLE_INTERVAL_SECS = 3_600;
/** Two of the api's 60 s wall-clock ticks, plus the claim or settle confirming. */
const TICK_WAIT_MS = 150_000;
const ECHO_PATH = '/v1/echo';

const RECEIVERS_ABI = parseAbi([
  'function receivers(address receiver, address token) view returns (uint128 totalClaimed, uint128 totalSettled)',
]);
const SETTLED_EVENT = parseAbiItem(
  'event Settled(address indexed receiver, address indexed token, address indexed sender, uint128 amount)',
);

type Requirements = Parameters<ChannelClient['channelOf']>[0];

interface Settlement {
  tx: Hex;
  block: bigint;
  amount: bigint;
  sender: Address;
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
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
  const firstBlock = (await f.client.getBlockNumber()) + 1n;
  const store = new MemoryStore();
  const record: {
    roles?: { A: Address; TREASURY: Address; AUTH: Address };
    api?: string;
    channelId?: Hex;
    steps: Record<string, unknown>;
    custody: CustodyReport[];
    humanTouches?: number;
  } = { steps: {}, custody: [] };
  let roles: Roles | null = null;
  let api: Actor | null = null;
  let touches: HumanTouchCounter | null = null;
  let channels: ChannelClient | null = null;
  let pay: typeof globalThis.fetch | null = null;
  let channelId: Hex | null = null;
  let treasury0 = 0n;

  after(async () => {
    writeFileSync(join(run, 'channel.json'), json(record));
    await api?.stop();
    await f.stop();
  });

  const balanceOf = (token: Address, owner: Address): Promise<bigint> =>
    f.client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
  /** receivers(TREASURY, USDC): what claims moved into the contract and what settle paid out. */
  const receiverOf = async (
    treasury: Address,
  ): Promise<{ claimed: bigint; settled: bigint; pending: bigint }> => {
    const [claimed, settled] = await f.client.readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: RECEIVERS_ABI,
      functionName: 'receivers',
      args: [treasury, ADDR.USDC],
    });
    return { claimed, settled, pending: claimed - settled };
  };
  /** Settled(TREASURY, USDC) logs from `fromBlock` to the head. */
  const settlementsSince = async (treasury: Address, fromBlock: bigint): Promise<Settlement[]> => {
    const logs = await f.client.getLogs({
      address: ADDR.X402_BATCH_SETTLEMENT,
      event: SETTLED_EVENT,
      args: { receiver: treasury, token: ADDR.USDC },
      fromBlock,
      toBlock: 'latest',
    });
    return logs.map((log) => ({
      tx: log.transactionHash,
      block: log.blockNumber,
      amount: log.args.amount ?? 0n,
      sender: log.args.sender as Address,
    }));
  };
  const charged = async (id: Hex): Promise<bigint> => {
    assert.ok(channels, 'needs the channel client');
    const stored: ChannelRecord | undefined = await channels.record(id);
    return BigInt(stored?.context?.chargedCumulativeAmount ?? '0');
  };
  const chain = (id: Hex): Promise<OnChainChannel> => {
    assert.ok(channels, 'needs the channel client');
    return channels.readChannel(id);
  };
  /** One paid GET /v1/echo through the fetch; the body is the api's echo of `msg`. */
  const echo = async (msg: string): Promise<void> => {
    assert.ok(pay && api, 'needs the fetch and the api');
    const res = await pay(`${api.url}${ECHO_PATH}?msg=${encodeURIComponent(msg)}`);
    const body = await res.text();
    assert.equal(res.status, 200, `GET ${ECHO_PATH} ${msg}: ${res.status} ${body}`);
    assert.deepEqual(JSON.parse(body), { msg });
  };

  test('A holds D USDC and W WETH, no ETH and no code; the api is up on the fork', async () => {
    roles = await freshRoles({ run, client: f.client });
    const { A, AUTH, TREASURY } = roles;
    record.roles = { A: A.address, TREASURY: TREASURY.address, AUTH: AUTH.address };
    await fundEth(ctx, roles, 'AUTH');
    await fundUsdc(ctx, A.address, D);
    await fundWeth(ctx, A.address, W);
    assert.equal(await f.client.getCode({ address: A.address }), undefined);
    assert.equal(await f.client.getBalance({ address: A.address }), 0n);
    assert.equal(await balanceOf(ADDR.USDC, A.address), D);
    assert.equal(await balanceOf(ADDR.WETH, A.address), W);

    touches = humanTouchCounter({ run });
    api = await startApi(run, roles, {
      rpcUrl: f.rpcUrl,
      surface: 'channel',
      claimIntervalSecs: CLAIM_INTERVAL_SECS,
      settleIntervalSecs: SETTLE_INTERVAL_SECS,
    });
    record.api = api.url;
    treasury0 = await balanceOf(ADDR.USDC, TREASURY.address);

    const signer = fromViemAccount(A);
    channels = createChannelClient({ client: f.client, signer, store });
    pay = createAgentpayFetch({
      client: f.client,
      signer,
      budget: { perCall: PRICE, perDay: D },
      store,
      channel: { deposit: 'all' },
    });
  });

  test('step 1: GET /v1/echo answers 402; the fetch escrows all of D in a channel with voucher 1, then 200', async () => {
    assert.ok(roles && api && channels, 'needs the roles, the api and the channel client');
    const { A, AUTH, TREASURY } = roles;

    const unpaid = await fetch(`${api.url}${ECHO_PATH}`);
    assert.equal(unpaid.status, 402);
    const header = unpaid.headers.get('payment-required');
    assert.ok(header, 'the 402 carries no payment-required header');
    const required = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
      accepts: Requirements[];
    };
    const offer = required.accepts.find((a) => a.scheme === 'batch-settlement');
    assert.ok(offer, `no batch-settlement offer in ${required.accepts.map((a) => a.scheme)}`);
    assert.equal(offer.amount, PRICE.toString());
    assert.ok(isAddressEqual(offer.payTo as Address, TREASURY.address), `payTo ${offer.payTo}`);
    const opened = channels.channelOf(offer);
    assert.ok(isAddressEqual(opened.config.payer, A.address), `payer ${opened.config.payer}`);
    assert.ok(isAddressEqual(opened.config.receiver, TREASURY.address));
    assert.ok(isAddressEqual(opened.config.receiverAuthorizer, AUTH.address));
    channelId = opened.channelId;
    record.channelId = channelId;
    assert.equal((await chain(channelId)).balance, 0n, 'the channel is open before step 1');

    await echo('step 1');
    const state = await chain(channelId);
    assert.equal(state.balance, D, 'the channel holds all of D');
    assert.equal(state.totalClaimed, 0n);
    assert.equal(await charged(channelId), PRICE, 'voucher 1 covers one call');
    assert.equal(await balanceOf(ADDR.USDC, A.address), 0n, 'A has no free USDC left');
    assert.equal(await balanceOf(ADDR.WETH, A.address), W, 'the channel left WETH alone');
    assert.equal(await f.client.getBalance({ address: A.address }), 0n);
    record.steps.step1 = { channel: state, charged: PRICE };
  });

  test('step 2: 19 more calls answer 200; +900 s the api claims 20,000, +3,600 s it settles them: TREASURY +20,000', async () => {
    assert.ok(roles && channelId, 'needs the roles and the channel from step 1');
    const { AUTH, TREASURY } = roles;
    const id = channelId;
    for (let i = 2; i <= STEP2_CALLS; i++) await echo(`step 2 call ${i}`);
    const step2 = PRICE * BigInt(STEP2_CALLS);
    assert.equal(await charged(id), step2);
    assert.equal((await chain(id)).totalClaimed, 0n, 'nothing claimed before the claim interval');
    const receiver0 = await receiverOf(TREASURY.address);

    const claimAt = await warp(ctx, CLAIM_INTERVAL_SECS);
    const claimed = await poll(
      () => chain(id),
      (c) => c.totalClaimed === step2,
      { what: `the api's claim of ${step2} on ${id}`, timeoutMs: TICK_WAIT_MS, intervalMs: 1_000 },
    );
    assert.equal(claimed.balance, D);
    const afterClaim = await receiverOf(TREASURY.address);
    assert.equal(afterClaim.claimed - receiver0.claimed, step2);
    assert.equal(afterClaim.pending, step2, 'claimed into the contract, not yet settled');
    assert.equal(
      await balanceOf(ADDR.USDC, TREASURY.address),
      treasury0,
      'TREASURY is paid by settle, not by the claim',
    );

    const settleFrom = (await f.client.getBlockNumber()) + 1n;
    const settleAt = await warp(ctx, SETTLE_INTERVAL_SECS);
    await poll(
      () => balanceOf(ADDR.USDC, TREASURY.address),
      (b) => b === treasury0 + step2,
      { what: `TREASURY +${step2} from settle`, timeoutMs: TICK_WAIT_MS, intervalMs: 1_000 },
    );
    assert.equal((await receiverOf(TREASURY.address)).pending, 0n);
    const settled = await settlementsSince(TREASURY.address, settleFrom);
    assert.equal(settled.length, 1, `settles after +${SETTLE_INTERVAL_SECS} s: ${json(settled)}`);
    assert.equal(settled[0]?.amount, step2);
    assert.ok(settled[0] && isAddressEqual(settled[0].sender, AUTH.address), 'AUTH sent settle');
    record.steps.step2 = { charged: step2, claimAt, settleAt, claimed, settle: settled[0] };
  });

  test('step 4: closeChannel refunds the remainder to A, and the #3730 watchdog settles what the refund claimed before the api answers', async () => {
    assert.ok(roles && channelId, 'needs the roles and the channel');
    const { A, AUTH, TREASURY } = roles;
    const id = channelId;
    const step2 = PRICE * BigInt(STEP2_CALLS);
    // The metric's 3b voucher: unclaimed when the refund lands, so the refund's claim leaves
    // 1,000 pending in the contract, which only the watchdog settles (#3730).
    await echo('step 3b voucher');
    const total = step2 + PRICE;
    assert.equal(await charged(id), total);
    assert.equal((await chain(id)).totalClaimed, step2, 'the last voucher is still unclaimed');
    assert.equal((await receiverOf(TREASURY.address)).pending, 0n);

    const options = { client: f.client, signer: fromViemAccount(A), store };
    const refund = await closeChannel(options, { channelId: id });
    // Read before anything else can run: the api answered only after its watchdog settled.
    const treasury = await balanceOf(ADDR.USDC, TREASURY.address);
    const receiver = await receiverOf(TREASURY.address);
    const receipt = await f.client.getTransactionReceipt({ hash: refund.txHash });
    assert.equal(receipt.status, 'success', `refund tx ${refund.txHash}`);

    assert.equal(refund.refunded, D - total, 'the refund is everything above the charged total');
    assert.equal(await balanceOf(ADDR.USDC, A.address), D - total);
    assert.equal(await balanceOf(ADDR.WETH, A.address), W);
    assert.equal(await f.client.getBalance({ address: A.address }), 0n);
    const state = await chain(id);
    assert.equal(state.totalClaimed, total, 'the refund claimed the last voucher');
    assert.equal(state.available, 0n, 'nothing of A is left in the channel');
    assert.equal(state.balance, state.totalClaimed, 'the channel keeps only what it paid out');

    assert.equal(receiver.pending, 0n, 'no claimed USDC is left in the contract (#3730)');
    assert.equal(treasury, treasury0 + total, 'TREASURY +21,000 over the surface');
    const settled = await settlementsSince(TREASURY.address, receipt.blockNumber);
    assert.equal(settled.length, 1, `settles after the refund: ${json(settled)}`);
    const watchdog = settled[0];
    assert.ok(watchdog);
    assert.equal(watchdog.amount, PRICE, 'the watchdog settled exactly what the refund claimed');
    assert.ok(watchdog.block > receipt.blockNumber, 'the settle follows the refund');
    assert.ok(isAddressEqual(watchdog.sender, AUTH.address), 'AUTH sent the watchdog settle');
    record.steps.step4 = {
      voucher3b: PRICE,
      refund: { tx: refund.txHash, block: receipt.blockNumber, refunded: refund.refunded },
      watchdog,
      channel: state,
      treasuryDelta: treasury - treasury0,
    };
  });

  test('custody holds over every block the surface mined, and no actor asked for a human', async () => {
    assert.ok(roles && touches, 'needs the roles and the human-touch baseline');
    const { A, AUTH, TREASURY, FEE } = roles;
    const report = await checkCustody({
      client: f.client,
      run,
      roles: { A, AUTH, TREASURY, FEE },
      from: firstBlock,
      to: await f.client.getBlockNumber(),
      surface: 'channel',
    });
    record.custody.push(report);
    assertCustodyHeld(report);
    record.humanTouches = touches.since();
    assert.equal(record.humanTouches, 0, 'humanTouches');
  });
}
