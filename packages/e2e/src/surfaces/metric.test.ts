// The metric, steps 1 → 2 → 3 → 3b → 4 in one fresh-key run, A driven only
// through createAgentpayFetch: the selector escrows all of D in a batch-settlement channel with
// apps/api, pays 20 vouchers that the api claims and settles (TREASURY +20,000), then pays payee B
// X = 10 USDC, plus the relay gas B prices into its 402, by swapping WETH through agentpay-swap (A
// has no free USDC left, so the selector picks the swap by itself), signs one more voucher through
// Calibur's isValidSignature now that A carries the 7702 delegation, and closes the channel: the
// x402 issue #3730 watchdog settles what the refund claimed.
// Custody holds at every block, no actor asks for a human, every connection stays on 127.0.0.1 and
// no response or log carries a deposit address.
//
// The api ticks every 60 s of wall time against the FORK's clock, so each claim and settle is a
// `warp` followed by a wait of up to 150 s: two ticks, plus the claim or settle confirming.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ADDR,
  BASE,
  batchSettlementDomain,
  fromWire,
  type SignedPayment,
  SignedPaymentSchema,
} from '@agentpay/core';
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
  concatHex,
  createPublicClient,
  erc20Abi,
  type Hex,
  hashTypedData,
  http,
  isAddressEqual,
  type PublicClient,
  parseAbi,
  parseAbiItem,
  parseEther,
  size,
} from 'viem';
import { type Actor, INVOICE_PRICE, invoicePath, startApi, startPayeeB } from '../actors/index.ts';
import { type ForkContext, fundEth, fundUsdc, fundWeth, warp } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { logTx, readTxLog } from '../fixtures/txlog.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import {
  type HumanTouchCounter,
  humanTouchCounter,
  NOT_ACTOR_LOGS,
} from '../invariants/human-touch.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { NET_FILE, offLoopback, readNet } from '../lib/net-log.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';

const SURFACE = 'metric';
/** The metric's D: A's whole USDC, all of it escrowed by the first payment. */
const D = 1_000_000n;
/** The metric's W: the WETH step 3 swaps from. */
const W = parseEther('0.01');
/** The metric's X: what payee B charges for invoice 42, bought with WETH. */
const X = 10_000_000n;
const INVOICE_ID = 42;
/**
 * The fetch's per-call budget: B's swap 402 asks X plus the relay gas, and the budget drops any
 * accept above it before the selector runs, so it leaves the gas room (up to X again).
 */
const PER_CALL = 2n * X;
/** apps/api's ECHO_PRICE. */
const PRICE = 1_000n;
const STEP2_CALLS = 20;
const CLAIM_INTERVAL_SECS = 900;
const SETTLE_INTERVAL_SECS = 3_600;
/** Two of the api's 60 s wall-clock ticks, plus the claim or settle confirming. */
const TICK_WAIT_MS = 150_000;
const ECHO_PATH = '/v1/echo';
/** A delegated account's code: the EIP-7702 designator followed by the delegate. */
const DELEGATED_CODE = concatHex(['0xef0100', ADDR.CALIBUR]).toLowerCase();
const ERC1271_MAGIC = '0x1626ba7e';
/** The only host any process of the run may reach. */
const LOOPBACK = '127.0.0.1';
/** A response field that would mean custody handed to a deposit address. */
const DEPOSIT_ADDRESS_KEY = /^(payin|deposit)_?address$/i;
const DEPOSIT_ADDRESS_TEXT = /payin_?address|deposit_?address/i;
/** serve-http's decoded 402, grepped too when the same run produced it. */
const API_JSON = 'api.json';

const RECEIVERS_ABI = parseAbi([
  'function receivers(address receiver, address token) view returns (uint128 totalClaimed, uint128 totalSettled)',
]);
const ERC1271_ABI = parseAbi([
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);
const SETTLED_EVENT = parseAbiItem(
  'event Settled(address indexed receiver, address indexed token, address indexed sender, uint128 amount)',
);
const VOUCHER_TYPES = {
  Voucher: [
    { name: 'channelId', type: 'bytes32' },
    { name: 'maxClaimableAmount', type: 'uint128' },
  ],
} as const;

type Requirements = Parameters<ChannelClient['channelOf']>[0];

interface Settlement {
  tx: Hex;
  block: bigint;
  amount: bigint;
  sender: Address;
}

/** A PAYMENT-SIGNATURE the fetch sent, decoded: the offer it accepted and what it signed. */
interface SentPayment {
  scheme: string;
  amount: string;
  payload: unknown;
}

/** One request through the recording fetch and what came back. */
interface Exchange {
  step: string;
  method: string;
  url: string;
  status: number;
  payment?: SentPayment;
  paymentRequired?: unknown;
  paymentResponse?: unknown;
  body: unknown;
}

/** A batch-settlement voucher payload as the fetch sends it. */
interface VoucherPayload {
  type: 'voucher';
  voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex };
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/** An x402 header: base64 JSON. */
function decodeHeader(value: string | null): unknown {
  return value === null ? undefined : JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Every key path in `value` whose key names a deposit address. */
function depositAddressKeys(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => depositAddressKeys(v, `${path}[${i}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(DEPOSIT_ADDRESS_KEY.test(key) ? [`${path}.${key}`] : []),
    ...depositAddressKeys(v, `${path}.${key}`),
  ]);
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
  // viem caches getBlockNumber for 4 s by default, which would end a custody window early.
  const client: PublicClient = createPublicClient({
    cacheTime: 0,
    transport: http(f.rpcUrl, { retryCount: 0, timeout: 15_000 }),
  });
  const ctx: ForkContext = { rpcUrl: f.rpcUrl, client, run };
  const firstBlock = (await client.getBlockNumber()) + 1n;
  const store = new MemoryStore();
  const exchanges: Exchange[] = [];
  let step = 'setup';
  /** Where each step's blocks start: txs.json labels every tx with the step that mined it. */
  const marks: { step: string; from: bigint }[] = [{ step, from: firstBlock }];
  const begin = async (name: string): Promise<void> => {
    step = name;
    marks.push({ step: name, from: (await client.getBlockNumber()) + 1n });
  };
  const record: {
    roles?: { A: Address; B: Address; TREASURY: Address; AUTH: Address };
    api?: string;
    payeeB?: string;
    channelId?: Hex;
    steps: Record<string, unknown>;
    custody: CustodyReport[];
    humanTouches?: number;
    hosts?: string[];
    exchanges: Exchange[];
  } = { steps: {}, custody: [], exchanges };
  let roles: Roles | null = null;
  let api: Actor | null = null;
  let payee: Actor | null = null;
  let touches: HumanTouchCounter | null = null;
  let channels: ChannelClient | null = null;
  let pay: typeof globalThis.fetch | null = null;
  let channelId: Hex | null = null;
  let payerAuthorizer: Address | null = null;
  let treasury0 = 0n;
  let wethSpent = 0n;

  after(async () => {
    writeFileSync(join(run, `${SURFACE}.json`), json(record));
    await payee?.stop();
    await api?.stop();
    await f.stop();
  });

  /**
   * Every request A makes, the fetch's own included, goes through here: what was paid with which
   * scheme, and every response body, are kept for the asserts and for metric.json.
   */
  const recording: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const signature = decodeHeader(request.headers.get('payment-signature')) as
      | { accepted?: { scheme?: string; amount?: string }; payload?: unknown }
      | undefined;
    const res = await fetch(request);
    exchanges.push({
      step,
      method: request.method,
      url: request.url,
      status: res.status,
      ...(signature && {
        payment: {
          scheme: signature.accepted?.scheme ?? '',
          amount: signature.accepted?.amount ?? '',
          payload: signature.payload,
        },
      }),
      paymentRequired: decodeHeader(res.headers.get('payment-required')),
      paymentResponse: decodeHeader(res.headers.get('payment-response')),
      body: parseBody(await res.clone().text()),
    });
    return res;
  };
  /** The payments the fetch sent since exchange `from`. */
  const paidSince = (from: number): (Exchange & { payment: SentPayment })[] =>
    exchanges.slice(from).filter((e): e is Exchange & { payment: SentPayment } => !!e.payment);

  const balanceOf = (token: Address, owner: Address): Promise<bigint> =>
    client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
  /** receivers(TREASURY, USDC): what claims moved into the contract and what settle paid out. */
  const receiverOf = async (
    treasury: Address,
  ): Promise<{ claimed: bigint; settled: bigint; pending: bigint }> => {
    const [claimed, settled] = await client.readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: RECEIVERS_ABI,
      functionName: 'receivers',
      args: [treasury, ADDR.USDC],
    });
    return { claimed, settled, pending: claimed - settled };
  };
  /** Settled(TREASURY, USDC) logs from `fromBlock` to the head. */
  const settlementsSince = async (treasury: Address, fromBlock: bigint): Promise<Settlement[]> => {
    const logs = await client.getLogs({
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
  /** The unpaid 402's offers, from the payment-required header. */
  const acceptsOf = async (url: string, init: RequestInit): Promise<Requirements[]> => {
    const unpaid = await recording(url, init);
    assert.equal(unpaid.status, 402, `${init.method ?? 'GET'} ${url} unpaid`);
    const required = decodeHeader(unpaid.headers.get('payment-required')) as
      | { accepts: Requirements[] }
      | undefined;
    assert.ok(required, 'the 402 carries no payment-required header');
    return required.accepts;
  };
  const offerIn = (accepts: Requirements[], scheme: string): Requirements => {
    const offer = accepts.find((a) => a.scheme === scheme);
    assert.ok(offer, `no ${scheme} offer in ${accepts.map((a) => a.scheme)}`);
    return offer;
  };
  const codeOf = async (address: Address): Promise<string | undefined> =>
    (await client.getCode({ address }))?.toLowerCase();

  test('A holds D USDC and W WETH, no ETH and no code; the api and payee B are up on the fork', async () => {
    roles = await freshRoles({ run, client });
    const { A, B, AUTH, TREASURY } = roles;
    record.roles = {
      A: A.address,
      B: B.address,
      TREASURY: TREASURY.address,
      AUTH: AUTH.address,
    };
    await fundEth(ctx, roles, 'B');
    await fundEth(ctx, roles, 'AUTH');
    await fundUsdc(ctx, A.address, D);
    await fundWeth(ctx, A.address, W);
    assert.equal(await codeOf(A.address), undefined);
    assert.equal(await client.getBalance({ address: A.address }), 0n);
    assert.equal(await balanceOf(ADDR.USDC, A.address), D);
    assert.equal(await balanceOf(ADDR.WETH, A.address), W);

    touches = humanTouchCounter({ run });
    api = await startApi(run, roles, {
      rpcUrl: f.rpcUrl,
      surface: SURFACE,
      claimIntervalSecs: CLAIM_INTERVAL_SECS,
      settleIntervalSecs: SETTLE_INTERVAL_SECS,
    });
    payee = await startPayeeB(run, roles, { rpcUrl: f.rpcUrl, surface: SURFACE });
    record.api = api.url;
    record.payeeB = payee.url;
    treasury0 = await balanceOf(ADDR.USDC, TREASURY.address);

    const signer = fromViemAccount(A);
    channels = createChannelClient({ client, signer, store, fetch: recording });
    pay = createAgentpayFetch({
      client,
      signer,
      budget: { perCall: PER_CALL, perDay: PER_CALL + D },
      store,
      channel: { deposit: 'all' },
      fetch: recording,
    });
  });

  test('step 1: GET /v1/echo answers 402; the fetch escrows all of D in a channel with voucher 1, then 200', async () => {
    assert.ok(roles && api && channels, 'needs the roles, the api and the channel client');
    const { A, AUTH, TREASURY } = roles;
    await begin('step 1');

    const offer = offerIn(await acceptsOf(`${api.url}${ECHO_PATH}`, {}), 'batch-settlement');
    assert.equal(offer.amount, PRICE.toString());
    assert.ok(isAddressEqual(offer.payTo as Address, TREASURY.address), `payTo ${offer.payTo}`);
    const opened = channels.channelOf(offer);
    assert.ok(isAddressEqual(opened.config.payer, A.address), `payer ${opened.config.payer}`);
    assert.ok(isAddressEqual(opened.config.receiver, TREASURY.address));
    assert.ok(isAddressEqual(opened.config.receiverAuthorizer, AUTH.address));
    channelId = opened.channelId;
    payerAuthorizer = opened.config.payerAuthorizer;
    record.channelId = channelId;
    assert.equal((await chain(channelId)).balance, 0n, 'the channel is open before step 1');

    const from = exchanges.length;
    await echo('step 1');
    assert.deepEqual(
      paidSince(from).map((e) => e.payment.scheme),
      ['batch-settlement'],
      'the selector paid step 1 through batch-settlement',
    );
    const state = await chain(channelId);
    assert.equal(state.balance, D, 'the channel holds all of D');
    assert.equal(state.totalClaimed, 0n);
    assert.equal(await charged(channelId), PRICE, 'voucher 1 covers one call');
    assert.equal(await balanceOf(ADDR.USDC, A.address), 0n, 'A has no free USDC left');
    assert.equal(await balanceOf(ADDR.WETH, A.address), W, 'the channel left WETH alone');
    assert.equal(await client.getBalance({ address: A.address }), 0n);
    record.steps.step1 = { channel: state, charged: PRICE };
  });

  test('step 2: 19 more calls answer 200; +900 s the api claims 20,000, +3,600 s it settles them: TREASURY +20,000', async () => {
    assert.ok(roles && channelId, 'needs the roles and the channel from step 1');
    const { AUTH, TREASURY } = roles;
    const id = channelId;
    await begin('step 2');
    const from = exchanges.length;
    for (let i = 2; i <= STEP2_CALLS; i++) await echo(`step 2 call ${i}`);
    const schemes = new Set(paidSince(from).map((e) => e.payment.scheme));
    assert.deepEqual([...schemes], ['batch-settlement'], 'step 2 paid only vouchers');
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

    const settleFrom = (await client.getBlockNumber()) + 1n;
    const settleAt = await warp(ctx, SETTLE_INTERVAL_SECS);
    await poll(
      () => balanceOf(ADDR.USDC, TREASURY.address),
      (b) => b === treasury0 + step2,
      { what: `TREASURY +${step2} from settle`, timeoutMs: TICK_WAIT_MS, intervalMs: 1_000 },
    );
    assert.equal(await balanceOf(ADDR.USDC, TREASURY.address), treasury0 + step2);
    assert.equal((await receiverOf(TREASURY.address)).pending, 0n);
    const settled = await settlementsSince(TREASURY.address, settleFrom);
    assert.equal(settled.length, 1, `settles after +${SETTLE_INTERVAL_SECS} s: ${json(settled)}`);
    assert.equal(settled[0]?.amount, step2);
    assert.ok(settled[0] && isAddressEqual(settled[0].sender, AUTH.address), 'AUTH sent settle');
    record.steps.step2 = { charged: step2, claimAt, settleAt, claimed, settle: settled[0] };
  });

  test('step 3: POST B /v1/invoice/42 answers 402; with no free USDC the fetch pays X (plus the relay gas B prices in) through agentpay-swap from WETH, delegating A to Calibur: B receives exactly what it asked', async () => {
    assert.ok(
      roles && payee && pay && channelId,
      'needs the roles, payee B, the fetch and the channel',
    );
    const { A, B } = roles;
    const url = `${payee.url}${invoicePath(INVOICE_ID)}`;
    await begin('step 3');
    assert.equal(INVOICE_PRICE, X, "payee B's invoice price is the metric's X");

    // The route's price is X. agentpay-swap asks X plus one relay's gas in USDC (amount +
    // extra.gasUsdc: the payee prices gas into the 402, no gasLeg), so B receives at least that.
    const accepts = await acceptsOf(url, { method: 'POST' });
    const offer = offerIn(accepts, 'agentpay-swap');
    const others = accepts.filter((a) => a.scheme !== 'agentpay-swap');
    assert.ok(others.length > 0, 'B offers the route at its plain price too');
    for (const a of others) assert.equal(a.amount, X.toString(), `${a.scheme} asks X`);
    assert.equal(offer.extra.priceIncludesGas, true, 'the swap 402 says its price includes gas');
    assert.ok(BigInt(offer.amount) > X, `the swap asks X plus gas: ${offer.amount}`);
    assert.ok(isAddressEqual(offer.payTo as Address, B.address), `payTo ${offer.payTo}`);
    assert.equal(await balanceOf(ADDR.USDC, A.address), 0n, 'A has no free USDC to pay X with');
    assert.equal(await codeOf(A.address), undefined, 'A is not delegated before step 3');
    const b0 = await balanceOf(ADDR.USDC, B.address);
    const weth0 = await balanceOf(ADDR.WETH, A.address);
    const id = channelId;
    const channel0 = await chain(id);

    const from = exchanges.length;
    const res = await pay(url, { method: 'POST' });
    const body = await res.text();
    assert.equal(res.status, 200, `POST ${invoicePath(INVOICE_ID)}: ${res.status} ${body}`);
    assert.deepEqual(JSON.parse(body), { invoice: String(INVOICE_ID), payee: B.address });

    const paid = paidSince(from);
    assert.deepEqual(
      paid.map((e) => e.payment.scheme),
      ['agentpay-swap'],
      'the selector paid B once, through agentpay-swap',
    );
    const sent = paid[0];
    assert.ok(sent);
    const payment: SignedPayment = fromWire(SignedPaymentSchema, sent.payment.payload);
    const { intent } = payment;
    assert.ok(isAddressEqual(intent.payer, A.address), `payer ${intent.payer}`);
    assert.ok(isAddressEqual(intent.receiver, B.address), `receiver ${intent.receiver}`);
    assert.ok(isAddressEqual(intent.buyToken, ADDR.USDC));
    // The fetch signs against its own 402, which may quote gas a block later than ours.
    assert.equal(intent.buyAmount, BigInt(sent.payment.amount), 'buys exactly what B asked');
    const gasPricedIn = intent.buyAmount - X;
    assert.ok(gasPricedIn > 0n, `B asked X plus gas: ${intent.buyAmount}`);
    assert.ok(isAddressEqual(intent.sellToken, ADDR.WETH), 'A sells WETH');
    assert.ok(isAddressEqual(payment.batch.executor, B.address), 'the SignedBatchedCall names B');
    assert.ok(payment.authorization, 'the first swap carries the 7702 authorization');
    assert.equal(payment.authorization.chainId, BASE.id, '7702 authorization chainId');
    assert.ok(isAddressEqual(payment.authorization.address, ADDR.CALIBUR), 'delegates to Calibur');

    const settle = sent.paymentResponse as { success?: boolean; transaction?: Hex } | undefined;
    assert.ok(settle?.success && settle.transaction, `payment-response ${json(settle)}`);
    const hash = settle.transaction;
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ]);
    assert.equal(receipt.status, 'success', `swap tx ${hash}`);
    assert.ok(isAddressEqual(tx.from, B.address), 'B broadcast the swap');
    assert.ok(tx.to && isAddressEqual(tx.to, A.address), 'into A');
    assert.equal(tx.type, 'eip7702');
    const auth = tx.authorizationList?.[0];
    assert.ok(auth && tx.authorizationList?.length === 1, 'one 7702 authorization on chain');
    assert.equal(auth.chainId, BASE.id);
    assert.ok(isAddressEqual(auth.address, ADDR.CALIBUR));

    const bReceived = (await balanceOf(ADDR.USDC, B.address)) - b0;
    assert.equal(bReceived, X + gasPricedIn, 'B + X + the gas it priced in, exactly');
    assert.equal(await client.getBalance({ address: A.address }), 0n, 'A pays no gas');
    const weth1 = await balanceOf(ADDR.WETH, A.address);
    wethSpent = weth0 - weth1;
    assert.ok(wethSpent > 0n, 'the swap sold WETH');
    assert.ok(
      wethSpent <= intent.sellAmountMax,
      `A sold ${wethSpent} WETH, over sellAmountMax ${intent.sellAmountMax}`,
    );
    assert.equal(await balanceOf(ADDR.USDC, A.address), 0n, 'A keeps no USDC from the swap');
    assert.equal(await codeOf(A.address), DELEGATED_CODE, 'A is delegated to Calibur');
    const channel1 = await chain(id);
    assert.equal(channel1.balance, channel0.balance, 'the swap left the channel alone');
    assert.equal(channel1.totalClaimed, channel0.totalClaimed);
    record.steps.step3 = {
      tx: hash,
      block: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      routePrice: X,
      gasPricedIn,
      bReceived,
      wethSpent,
      sellAmountMax: intent.sellAmountMax,
      authorization: { chainId: auth.chainId, address: auth.address },
    };
  });

  test('step 3b: one more GET /v1/echo voucher answers 200 after the delegation: payerAuthorizer is 0, so Calibur isValidSignature (ERC-1271) vouches for it', async () => {
    assert.ok(roles && channelId, 'needs the roles and the channel');
    const { A } = roles;
    const id = channelId;
    await begin('step 3b');
    assert.equal(payerAuthorizer, '0x0000000000000000000000000000000000000000', 'payerAuthorizer');
    assert.equal(await codeOf(A.address), DELEGATED_CODE, 'A carries the Calibur delegation');

    const from = exchanges.length;
    await echo('step 3b');
    const paid = paidSince(from);
    assert.deepEqual(
      paid.map((e) => e.payment.scheme),
      ['batch-settlement'],
      'the selector paid step 3b through the open channel',
    );
    const payload = paid[0]?.payment.payload as VoucherPayload;
    assert.equal(payload.type, 'voucher', 'a voucher on the open channel, not a new deposit');
    const { voucher } = payload;
    const total = PRICE * BigInt(STEP2_CALLS) + PRICE;
    assert.equal(voucher.channelId, id);
    assert.equal(BigInt(voucher.maxClaimableAmount), total);
    assert.equal(size(voucher.signature), 65, 'a plain root-key signature, not ERC-6492-wrapped');
    // What the contract asks a payer with code: A's own Calibur answers for the voucher digest.
    const digest = hashTypedData({
      domain: batchSettlementDomain(),
      types: VOUCHER_TYPES,
      primaryType: 'Voucher',
      message: { channelId: id, maxClaimableAmount: total },
    });
    const magic = await client.readContract({
      address: A.address,
      abi: ERC1271_ABI,
      functionName: 'isValidSignature',
      args: [digest, voucher.signature],
    });
    assert.equal(magic, ERC1271_MAGIC, 'Calibur isValidSignature accepts the voucher');

    assert.equal(await charged(id), total);
    assert.equal(
      (await chain(id)).totalClaimed,
      PRICE * BigInt(STEP2_CALLS),
      'the 3b voucher is still unclaimed',
    );
    record.steps.step3b = { voucher, digest, isValidSignature: magic };
  });

  test('step 4: closeChannel refunds the remainder to A, the refund claims the 3b voucher, and the #3730 watchdog settles it before the api answers', async () => {
    assert.ok(roles && channelId, 'needs the roles and the channel');
    const { A, AUTH, TREASURY } = roles;
    const id = channelId;
    await begin('step 4');
    const total = PRICE * BigInt(STEP2_CALLS) + PRICE;
    assert.equal((await receiverOf(TREASURY.address)).pending, 0n);

    const options = { client, signer: fromViemAccount(A), store, fetch: recording };
    const refund = await closeChannel(options, { channelId: id });
    // Read before anything else can run: the api answered only after its watchdog settled.
    const treasury = await balanceOf(ADDR.USDC, TREASURY.address);
    const receiver = await receiverOf(TREASURY.address);
    const receipt = await client.getTransactionReceipt({ hash: refund.txHash });
    assert.equal(receipt.status, 'success', `refund tx ${refund.txHash}`);

    assert.equal(refund.refunded, D - total, 'the refund is everything above the charged total');
    assert.equal(await balanceOf(ADDR.USDC, A.address), D - total, 'A ends with D − 21,000 USDC');
    assert.equal(await balanceOf(ADDR.WETH, A.address), W - wethSpent, 'only the swap took WETH');
    assert.equal(await client.getBalance({ address: A.address }), 0n);
    const state = await chain(id);
    assert.equal(state.totalClaimed, total, 'the refund claimed the 3b voucher');
    assert.equal(state.available, 0n, 'nothing of A is left in the channel');
    assert.equal(state.balance, state.totalClaimed, 'the channel keeps only what it paid out');

    assert.equal(receiver.pending, 0n, 'no claimed USDC is left in the contract (#3730)');
    assert.equal(treasury, treasury0 + total, 'TREASURY +21,000 over the run');
    const settled = await settlementsSince(TREASURY.address, receipt.blockNumber);
    assert.equal(settled.length, 1, `settles after the refund: ${json(settled)}`);
    const watchdog = settled[0];
    assert.ok(watchdog);
    assert.equal(watchdog.amount, PRICE, 'the watchdog settled exactly what the refund claimed');
    assert.ok(watchdog.block > receipt.blockNumber, 'the settle follows the refund');
    assert.ok(isAddressEqual(watchdog.sender, AUTH.address), 'AUTH sent the watchdog settle');
    record.steps.step4 = {
      refund: { tx: refund.txHash, block: receipt.blockNumber, refunded: refund.refunded },
      watchdog,
      channel: state,
      treasuryDelta: treasury - treasury0,
      aUsdc: D - total,
    };
  });

  test('custody holds at every block of the run, no actor asked for a human, every host is 127.0.0.1, and nothing names a deposit address', async () => {
    assert.ok(roles && touches, 'needs the roles and the human-touch baseline');
    const { A, AUTH, TREASURY, FEE } = roles;
    step = 'after';
    const to = await client.getBlockNumber();
    assert.ok(to >= firstBlock, `the run mined no block: head ${to}, first ${firstBlock}`);

    // Every tx of the run goes to txs.json, the actors' and the contracts' included, labelled
    // with the step that mined it and who sent it where.
    const names = new Map<string, string>(
      [
        ...Object.entries(ADDR),
        ...Object.entries(roles).map(([n, a]) => [n, a.address] as const),
      ].map(([name, address]): [string, string] => [address.toLowerCase(), name]),
    );
    const nameOf = (address: Address | null): string =>
      address === null ? 'nothing' : (names.get(address.toLowerCase()) ?? address);
    const logged = new Set(readTxLog(run).map((t) => t.hash?.toLowerCase()));
    for (let b = firstBlock; b <= to; b++) {
      const block = await client.getBlock({ blockNumber: b });
      const at = marks.findLast((m) => m.from <= b)?.step ?? 'setup';
      for (const hash of block.transactions) {
        if (logged.has(hash.toLowerCase())) continue;
        const tx = await client.getTransaction({ hash });
        await logTx({ run, client, hash, label: `${at}: ${nameOf(tx.from)} → ${nameOf(tx.to)}` });
      }
    }
    const report = await checkCustody({
      client,
      run,
      roles: { A, AUTH, TREASURY, FEE },
      from: firstBlock,
      to,
      surface: SURFACE,
    });
    record.custody.push(report);
    assertCustodyHeld(report);

    record.humanTouches = touches.since();
    assert.equal(record.humanTouches, 0, 'humanTouches');

    // The fold the run writes to net.json: the metric's actors reached 127.0.0.1 and nothing else,
    // and no runtime phase of the run left loopback.
    const net = readNet(run);
    const hosts = net.phases[SURFACE]?.hosts ?? [];
    record.hosts = hosts;
    assert.ok(hosts.length > 0, `the tripwire logged no ${SURFACE} connection (${NET_FILE})`);
    assert.deepEqual(
      hosts.filter((h) => h !== LOOPBACK),
      [],
      `${NET_FILE} ${SURFACE} hosts beyond ${LOOPBACK}`,
    );
    assert.deepEqual(offLoopback(net), [], `${NET_FILE} runtime hosts beyond loopback`);
    assert.deepEqual(
      net.refused.filter((r) => r.surface === SURFACE),
      [],
      'no actor was refused a connection',
    );

    const fields = exchanges.flatMap((e, i) =>
      depositAddressKeys(
        { body: e.body, paymentRequired: e.paymentRequired, paymentResponse: e.paymentResponse },
        `exchanges[${i}]`,
      ),
    );
    assert.deepEqual(fields, [], 'a response names a deposit address');
    assert.ok(
      exchanges.some((e) => e.status === 402) && exchanges.some((e) => e.status === 200),
      'the recording saw the 402s and the 200s',
    );
    const files = readdirSync(run)
      .filter((name) => name.endsWith('.log') && !NOT_ACTOR_LOGS.includes(name))
      .concat(existsSync(join(run, API_JSON)) ? [API_JSON] : []);
    assert.ok(files.length > 0, 'no actor log to grep');
    const named = files.filter((name) =>
      DEPOSIT_ADDRESS_TEXT.test(readFileSync(join(run, name), 'utf8')),
    );
    assert.deepEqual(named, [], 'a log names a deposit address');
  });
}
