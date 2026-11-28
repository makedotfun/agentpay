// The `relay` surface proves relay mode on a Base fork, through the api's front door. The api runs
// with AGENTPAY_RELAY_THIRD_PARTY and a 25 bps fee to FEE. A fresh payer A (0 ETH, WETH only)
// asks GET /agentpay/v1/quote what paying a fresh third party R (not the api's TREASURY) costs,
// then pay()s R exactly X USDC through the api's relayer: AUTH broadcasts A's own batch, which
// swaps X + fee into A and transfers X to R and the fee to FEE, the fee pay() signs being the
// quote's with the SDK's GAS_HEADROOM_BPS on its gas part. Then a fee below the schedule is
// refused FEE_MISMATCH with nothing broadcast, replays are refused (the same bytes answer the
// first receipt, another paymentId conflicts, AUTH re-sending the batch reverts InvalidNonce()),
// and the api with relay mode off refuses R. Custody is checked over every block mined with the
// real FEE, which may take only the fee legs of A's own batches.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ADDR,
  type AgentpayQuote,
  AgentpayQuoteSchema,
  type AgentpayWellKnown,
  AgentpayWellKnownSchema,
  ErrorCode,
  encodeCaliburExecute,
  feeFor,
  fromWire,
  isAgentpayError,
  laneOf,
  type RelayReceipt,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
} from '@agentpay/core';
import {
  type Address,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  isAddressEqual,
  parseEther,
} from 'viem';
import { base } from 'viem/chains';
import { GAS_HEADROOM_BPS, newPaymentId, pay } from '../../../sdk/src/pay.ts';
import { fromViemAccount } from '../../../sdk/src/signers/viem.ts';
import { MemoryStore } from '../../../sdk/src/store.ts';
import { type Actor, startApi } from '../actors/index.ts';
import { type ForkContext, fundEth, fundWeth } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { logTx, readTxLog, sendLogged } from '../fixtures/txlog.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { runDir } from '../lib/run-dir.ts';

/** X: what R receives, exactly. */
const PAY_USDC = 10_000_000n;
const PAYER_WETH = parseEther('0.01');
const FEE_BPS = 25;
const PAY_PATH = '/agentpay/v1/pay';
const QUOTE_PATH = '/agentpay/v1/quote';
const TX_GAS = 2_000_000n;

/** The fee pay() signs for X: feeFor(X, 25 bps, ceil(quoted gas * (10_000 + headroom) / 10_000)) */
function paidFee(gasUsdc: bigint): bigint {
  const gas = (gasUsdc * BigInt(10_000 + GAS_HEADROOM_BPS) + 9_999n) / 10_000n;
  return feeFor(PAY_USDC, { bps: FEE_BPS, minAmount: 0n }, gas);
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/**
 * What a fetch-wrapped pay() POSTed and was quoted: the signed payments, the api's answer to each
 * (its status and JSON body, read from a copy), and the quotes, in order.
 */
interface Posted {
  fetch: typeof globalThis.fetch;
  payments: SignedPayment[];
  answers: { status: number; body: unknown }[];
  quotes: AgentpayQuote[];
}

/**
 * pay()'s fetch, recording each POST /agentpay/v1/pay body and the api's answer to it, and each
 * quote pay() is answered with; `quote` may rewrite the quote.
 */
function recordingFetch(quote?: (q: AgentpayQuote) => AgentpayQuote): Posted {
  const payments: SignedPayment[] = [];
  const answers: Posted['answers'] = [];
  const quotes: AgentpayQuote[] = [];
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const posted =
      init?.method === 'POST' && url.pathname === PAY_PATH && typeof init.body === 'string';
    if (posted) payments.push(fromWire(SignedPaymentSchema, JSON.parse(init.body as string)));
    const res = await fetch(input, init);
    if (posted) {
      answers.push({
        status: res.status,
        body: await res
          .clone()
          .json()
          .catch(() => undefined),
      });
    }
    if (url.pathname !== QUOTE_PATH || !res.ok) return res;
    const answered = fromWire(AgentpayQuoteSchema, await res.clone().json());
    if (quote === undefined) {
      quotes.push(answered);
      return res;
    }
    const rewritten = quote(answered);
    quotes.push(rewritten);
    return Response.json(toWire(AgentpayQuoteSchema, rewritten));
  };
  return { fetch: wrapped as typeof globalThis.fetch, payments, answers, quotes };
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
  const firstBlock = (await f.client.getBlockNumber({ cacheTime: 0 })) + 1n;
  const record: {
    roles?: { A: Address; R: Address; AUTH: Address; TREASURY: Address; FEE: Address };
    quote?: unknown;
    payQuote?: AgentpayQuote;
    payment?: SignedPayment;
    receipt?: RelayReceipt;
    balances?: Record<string, bigint>;
    refused: Record<string, { code: string; detail: string }>;
    replay: Record<string, unknown>;
    custody: CustodyReport[];
  } = { refused: {}, replay: {}, custody: [] };
  let roles: Roles | null = null;
  let R: Address | null = null;
  let api: Actor | null = null;
  let quote: AgentpayQuote | null = null;
  let paid: { payment: SignedPayment; receipt: RelayReceipt } | null = null;
  let treasuryBefore = 0n;

  after(async () => {
    writeFileSync(join(run, 'relay.json'), json(record));
    await api?.stop();
    await f.stop();
  });

  const ethOf = (address: Address): Promise<bigint> => f.client.getBalance({ address });
  const balanceOf = (token: Address, owner: Address, blockNumber?: bigint): Promise<bigint> =>
    f.client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  const authNonce = (): Promise<number> => {
    assert.ok(roles);
    return f.client.getTransactionCount({ address: roles.AUTH.address, blockTag: 'latest' });
  };

  /** A refused pay(): the AgentpayError's code and detail. */
  async function refusal(attempt: Promise<unknown>): Promise<{ code: string; detail: string }> {
    const error = await attempt.then(
      () => assert.fail('the payment settled'),
      (e: unknown) => e,
    );
    assert.ok(isAgentpayError(error), `not an AgentpayError: ${String(error)}`);
    return { code: error.code, detail: error.detail };
  }

  test('fresh roles: payer A has no code, 0 ETH and only WETH; R is a fresh third party; AUTH holds ETH for gas', async () => {
    // Both sets before the first tx: once the head is past FORK_BLOCK, freshRoles' concurrent
    // reads pinned at FORK_BLOCK hang anvil 1.7.1.
    roles = await freshRoles({ run, client: f.client });
    const others = await freshRoles({ run, client: f.client });
    R = others.B.address;
    const { A, AUTH, TREASURY, FEE } = roles;
    record.roles = {
      A: A.address,
      R,
      AUTH: AUTH.address,
      TREASURY: TREASURY.address,
      FEE: FEE.address,
    };
    await fundEth(ctx, roles, 'AUTH');
    await fundWeth(ctx, A.address, PAYER_WETH);
    assert.equal(await f.client.getCode({ address: A.address }), undefined);
    assert.equal(await ethOf(A.address), 0n);
    assert.equal(await balanceOf(ADDR.WETH, A.address), PAYER_WETH);
    for (const who of [A.address, R, FEE.address, AUTH.address]) {
      assert.equal(await balanceOf(ADDR.USDC, who), 0n, `${who} holds USDC`);
    }
    assert.ok(!isAddressEqual(R, TREASURY.address));
    treasuryBefore = await balanceOf(ADDR.USDC, TREASURY.address);
  });

  test('the api in relay mode advertises the fee and its quote route; the quote for R is X + feeFor(X, 25 bps, gas)', async () => {
    assert.ok(roles && R, 'needs the roles');
    const { AUTH, TREASURY, FEE } = roles;
    api = await startApi(run, roles, {
      env: {
        AGENTPAY_RELAY_THIRD_PARTY: '1',
        AGENTPAY_FEE_TO: FEE.address,
        AGENTPAY_FEE_BPS: String(FEE_BPS),
      },
    });
    const wellKnown: AgentpayWellKnown = fromWire(
      AgentpayWellKnownSchema,
      await (await fetch(`${api.url}/.well-known/agentpay.json`)).json(),
    );
    assert.ok(isAddressEqual(wellKnown.receiver, TREASURY.address));
    assert.ok(isAddressEqual(wellKnown.executor, AUTH.address));
    assert.equal(wellKnown.relayThirdParty, true);
    assert.deepEqual(wellKnown.fee, { bps: FEE_BPS, minAmount: 0n, to: FEE.address });
    assert.equal(wellKnown.quoteEndpoint, QUOTE_PATH);
    assert.ok(wellKnown.schemes.includes('agentpay-swap'));

    const query = new URLSearchParams({
      receiver: R,
      buyAmount: PAY_USDC.toString(),
      sellToken: ADDR.WETH,
    });
    const res = await fetch(`${api.url}${QUOTE_PATH}?${query}`);
    const body = (await res.json()) as unknown;
    assert.equal(res.status, 200, json(body));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    quote = fromWire(AgentpayQuoteSchema, body);
    record.quote = body;
    assert.ok(quote.fee, 'a third-party receiver is quoted no fee');
    assert.ok(quote.fee.gasUsdc > 0n, 'the quote carries no gas');
    assert.ok(isAddressEqual(quote.fee.to, FEE.address));
    assert.equal(
      quote.fee.amount,
      feeFor(PAY_USDC, { bps: FEE_BPS, minAmount: 0n }, quote.fee.gasUsdc),
    );
    assert.ok(isAddressEqual(quote.executor, AUTH.address));
    assert.ok(isAddressEqual(quote.delegate, ADDR.CALIBUR));
    assert.equal(quote.lane, laneOf(R));
    assert.equal(quote.route.kind, 'v3');
    assert.ok(quote.sellAmountMax <= PAYER_WETH, `sellAmountMax ${quote.sellAmountMax} > funded`);
  });

  test("A pays R exactly X through the api's relayer: R gets X, FEE the paid fee, AUTH broadcasts and keeps nothing", async () => {
    assert.ok(roles && R && api, 'needs the api');
    const { A, AUTH, TREASURY, FEE } = roles;
    const posted = recordingFetch();
    const receipt = await pay({
      client: f.client,
      signer: fromViemAccount(A),
      payee: api.url,
      receiver: R,
      amount: PAY_USDC,
      sellToken: ADDR.WETH,
      maxSellAmount: PAYER_WETH,
      store: new MemoryStore(),
      fetch: posted.fetch,
    });
    const [payment] = posted.payments;
    assert.ok(payment, 'pay() POSTed nothing');
    paid = { payment, receipt };
    record.payment = payment;
    record.receipt = receipt;
    // pay()'s own quote, not the earlier test's: the fork's base fee moves with every block mined.
    assert.equal(posted.quotes.length, 1, 'pay() fetched one quote');
    const [payQuote] = posted.quotes;
    record.payQuote = payQuote;
    assert.ok(payQuote?.fee, "pay()'s quote carries no fee");

    // The intent: R receives X, the fee is the gas pay()'s quote named plus headroom, to FEE; no
    // gas leg; bound to AUTH.
    assert.ok(isAddressEqual(payment.intent.receiver, R));
    assert.equal(payment.intent.buyAmount, PAY_USDC);
    assert.deepEqual(payment.intent.fee, {
      to: FEE.address,
      amount: paidFee(payQuote.fee.gasUsdc),
    });
    assert.equal(payment.intent.gasLeg, undefined);
    assert.equal(payment.intent.lane, laneOf(R));
    assert.ok(isAddressEqual(payment.batch.executor, AUTH.address));
    assert.ok(payment.authorization, 'a payer with no code signs a 7702 authorization');
    // approve → Permit2.approve → UR.execute → USDC.transfer(R) → USDC.transfer(FEE) → Permit2.approve(0)
    assert.equal(payment.batch.batchedCall.calls.length, 6);

    const tx = await logTx({
      run,
      client: f.client,
      hash: receipt.txHash,
      label: "AUTH relays A's type-4 to third party R (X + fee)",
    });
    assert.equal(tx.status, 'success');
    assert.equal(tx.type, 'eip7702');
    assert.ok(isAddressEqual(tx.from, AUTH.address), `sent by ${tx.from}, not AUTH`);
    assert.ok(tx.to && isAddressEqual(tx.to, A.address), `sent to ${tx.to}, not A`);
    assert.equal(receipt.received, PAY_USDC);

    const balances = {
      R: await balanceOf(ADDR.USDC, R),
      FEE: await balanceOf(ADDR.USDC, FEE.address),
      AUTH_USDC: await balanceOf(ADDR.USDC, AUTH.address),
      AUTH_WETH: await balanceOf(ADDR.WETH, AUTH.address),
      A_USDC: await balanceOf(ADDR.USDC, A.address),
      A_ETH: await ethOf(A.address),
      TREASURY: await balanceOf(ADDR.USDC, TREASURY.address),
    };
    record.balances = balances;
    assert.equal(balances.R, PAY_USDC);
    assert.equal(balances.FEE, payment.intent.fee?.amount);
    assert.equal(balances.AUTH_USDC, 0n);
    assert.equal(balances.AUTH_WETH, 0n);
    assert.equal(balances.A_USDC, 0n, 'A kept USDC: the swap bought more than X + fee');
    assert.equal(balances.A_ETH, 0n);
    assert.equal(balances.TREASURY, treasuryBefore);
  });

  test('a fee below the schedule is refused FEE_MISMATCH, with nothing broadcast', async () => {
    assert.ok(roles && R && api && paid, 'needs the first payment');
    const { A } = roles;
    const nonce = await authNonce();
    const head = await f.client.getBlockNumber({ cacheTime: 0 });
    // The quote's gas zeroed on the way in: pay() then signs 25 bps of X alone, short of the gas.
    const posted = recordingFetch((q) => (q.fee ? { ...q, fee: { ...q.fee, gasUsdc: 0n } } : q));
    const refused = await refusal(
      pay({
        client: f.client,
        signer: fromViemAccount(A),
        payee: api.url,
        receiver: R,
        amount: PAY_USDC,
        sellToken: ADDR.WETH,
        store: new MemoryStore(),
        fetch: posted.fetch,
        maxSends: 1,
      }),
    );
    record.refused.feeBelowSchedule = refused;
    assert.equal(refused.code, ErrorCode.FEE_MISMATCH, refused.detail);
    assert.equal(
      posted.payments[0]?.intent.fee?.amount,
      feeFor(PAY_USDC, { bps: FEE_BPS, minAmount: 0n }, 0n),
    );
    assert.equal(await authNonce(), nonce);
    assert.equal(await f.client.getBlockNumber({ cacheTime: 0 }), head);
  });

  test('replay is refused: the same bytes answer the first receipt, another paymentId conflicts, nothing is broadcast', async () => {
    assert.ok(roles && R && api && paid, 'needs the first payment');
    const { url } = api;
    const nonce = await authNonce();
    const usdcR = await balanceOf(ADDR.USDC, R);
    const post = (payment: SignedPayment): Promise<Response> =>
      fetch(`${url}${PAY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(toWire(SignedPaymentSchema, payment)),
      });

    const again = await post(paid.payment);
    const answered = (await again.json()) as { txHash?: Hex };
    assert.equal(again.status, 200);
    assert.equal(answered.txHash, paid.receipt.txHash);

    const renamed = await post({ ...paid.payment, paymentId: newPaymentId() });
    const conflict = (await renamed.json()) as { code: string; detail: string };
    record.replay = {
      sameBytes: answered,
      otherPaymentId: { status: renamed.status, ...conflict },
    };
    assert.equal(renamed.status, 409, json(conflict));
    assert.equal(conflict.code, ErrorCode.PAYMENT_ID_CONFLICT);

    assert.equal(await authNonce(), nonce);
    assert.equal(await balanceOf(ADDR.USDC, R), usdcR);
  });

  test("AUTH re-sending A's signed batch on chain reverts InvalidNonce(): the batch moved funds once", async () => {
    assert.ok(roles && R && api && paid, 'needs the first payment');
    const { A, AUTH, FEE } = roles;
    const { batch, signature } = paid.payment;
    const usdcR = await balanceOf(ADDR.USDC, R);
    const usdcFee = await balanceOf(ADDR.USDC, FEE.address);
    const wethA = await balanceOf(ADDR.WETH, A.address);
    // The api is stopped first: its nonce manager owns AUTH's nonces while it runs.
    await api.stop();
    api = null;
    const wallet = createWalletClient({ account: AUTH, chain: base, transport: http(f.rpcUrl) });
    const receipt = await sendLogged(
      {
        run,
        client: f.client,
        label: "AUTH replays A's relayed batch",
        from: AUTH.address,
        to: A.address,
      },
      () =>
        wallet.sendTransaction({
          to: A.address,
          data: encodeCaliburExecute(batch, signature),
          gas: TX_GAS,
        }),
    );
    assert.equal(receipt.status, 'reverted');
    const row = readTxLog(run).find((r) => r.hash === receipt.transactionHash);
    assert.equal(row?.revert?.name, 'InvalidNonce', json(row?.revert));
    record.replay.onChain = { tx: receipt.transactionHash, revert: row?.revert?.name ?? null };
    assert.equal(await balanceOf(ADDR.USDC, R), usdcR);
    assert.equal(await balanceOf(ADDR.USDC, FEE.address), usdcFee);
    assert.equal(await balanceOf(ADDR.WETH, A.address), wethA);
    assert.equal(await ethOf(A.address), 0n);
  });

  test('with relay mode off (the default api) a third-party receiver is refused, by pay() and by the api', async () => {
    assert.ok(roles && R && paid && quote, 'needs the first payment and its quote');
    const relayQuote = quote;
    const { A, AUTH, TREASURY } = roles;
    api = await startApi(run, roles, { dataDir: join(run, 'data', 'relay-api-off') });
    const wellKnown = fromWire(
      AgentpayWellKnownSchema,
      await (await fetch(`${api.url}/.well-known/agentpay.json`)).json(),
    );
    assert.equal(wellKnown.relayThirdParty, false);
    assert.equal(wellKnown.fee, undefined);
    const quoteRes = await fetch(
      `${api.url}${QUOTE_PATH}?receiver=${R}&buyAmount=1&sellToken=${ADDR.USDC}`,
    );
    assert.equal(quoteRes.status, 404);

    // pay() reads relayThirdParty: false and refuses before signing.
    await assert.rejects(
      pay({
        client: f.client,
        signer: fromViemAccount(A),
        payee: api.url,
        receiver: R,
        amount: PAY_USDC,
        store: new MemoryStore(),
      }),
      /does not relay to third-party receivers/,
    );

    // A payer that claims otherwise (a relaying document, its quote route answered with the
    // relay-mode api's quote for this same payment, since this api mounts none) signs and
    // reaches the api, which refuses R before anything is broadcast.
    const nonce = await authNonce();
    const claimed: AgentpayWellKnown = {
      ...wellKnown,
      relayThirdParty: true,
      fee: { bps: FEE_BPS, minAmount: 0n, to: roles.FEE.address },
      quoteEndpoint: QUOTE_PATH,
    };
    const posted = recordingFetch();
    const quoting = async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === QUOTE_PATH
        ? Response.json(toWire(AgentpayQuoteSchema, relayQuote))
        : posted.fetch(input, init);
    const refused = await refusal(
      pay({
        client: f.client,
        signer: fromViemAccount(A),
        payee: claimed,
        payeeUrl: api.url,
        receiver: R,
        amount: PAY_USDC,
        sellToken: ADDR.WETH,
        store: new MemoryStore(),
        fetch: quoting as typeof globalThis.fetch,
        maxSends: 1,
      }),
    );
    assert.equal(posted.payments.length, 1, 'pay() never reached the api');
    assert.ok(relayQuote.fee, 'the relay-mode quote carries no fee');
    assert.deepEqual(posted.payments[0]?.intent.fee, {
      to: roles.FEE.address,
      amount: paidFee(relayQuote.fee.gasUsdc),
    });
    record.refused.relayOff = refused;
    const [answer] = posted.answers;
    assert.ok(answer, 'the api gave no answer to the POST');
    // pay() repeats only the api's request, status and code, none of the api's words.
    assert.equal(refused.code, ErrorCode.EXECUTOR_NOT_PAYEE, refused.detail);
    assert.equal(
      refused.detail,
      `POST ${new URL(api.url).origin} answered ${answer.status} ${ErrorCode.EXECUTOR_NOT_PAYEE}`,
    );
    // The api's own sentence, on its own answer.
    const said = answer.body as { code?: unknown; detail?: unknown } | undefined;
    assert.equal(said?.code, ErrorCode.EXECUTOR_NOT_PAYEE, json(said));
    assert.match(String(said?.detail), /relays to no third party/);
    assert.equal(await authNonce(), nonce);
    assert.ok(isAddressEqual(wellKnown.receiver, TREASURY.address));
    assert.ok(isAddressEqual(wellKnown.executor, AUTH.address));
  });

  test('custody over every block: AUTH holds 0 USDC/WETH, TREASURY unchanged, A 0 ETH; FEE gained only the fee legs', async () => {
    assert.ok(roles && paid, 'needs the roles and the payment');
    const { FEE, TREASURY } = roles;
    const fee = paid.payment.intent.fee?.amount;
    assert.ok(fee, 'the relayed payment carries no fee');
    const to = await f.client.getBlockNumber({ cacheTime: 0 });
    assert.ok(to >= paid.receipt.blockNumber, `head ${to} is before the payment's block`);
    // The real FEE: checkCustody lets it take only the USDC fee legs of A's own batches.
    const report = await checkCustody({ client: f.client, run, roles, from: firstBlock, to });
    record.custody.push(report);
    assertCustodyHeld(report);
    assert.equal(report.blocks, Number(to - firstBlock + 1n), 'custody skipped blocks');
    assert.equal(await balanceOf(ADDR.USDC, TREASURY.address), treasuryBefore);

    // exactly one fee leg, the relayed payment's, for exactly the paid fee, and it stayed on FEE
    assert.equal(report.feeLegs.length, 1, json(report.feeLegs));
    const [leg] = report.feeLegs;
    assert.ok(leg);
    assert.equal(leg.tx, paid.receipt.txHash);
    assert.equal(leg.block, paid.receipt.blockNumber.toString());
    assert.equal(leg.amount, fee.toString());
    const feeGained =
      (await balanceOf(ADDR.USDC, FEE.address, to)) -
      (await balanceOf(ADDR.USDC, FEE.address, firstBlock - 1n));
    assert.equal(feeGained, fee, 'FEE USDC over the run');
  });
}
