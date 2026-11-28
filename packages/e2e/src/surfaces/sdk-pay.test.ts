// The `sdk-pay` surface repeats an earlier fork proof (a standalone viem script in which a payer
// holding 0 ETH paid exactly 10 USDC through Calibur on a Base mainnet fork at FORK_BLOCK) on the
// SDK's own API, with no serve in between. Fresh payer A (0 ETH, WETH only) signs with
// signPayment, executor = payee B, and B broadcasts the type-4 (A's 7702 authorization + Calibur
// execute) from its own key. Then an unrelated key submitting the same batch reverts, B's replay
// reverts InvalidNonce(), a 2-hop cbBTC → WETH → USDC exact-out lands exactly, and a USDC EIP-3009
// transfer signed by the delegated A still succeeds. Every tx's gas lands in txs.json; the type-4s
// are set against the proof's 254,266 / 237,166, and custody is checked over every block mined.
// Then a third fresh payer A3, delegated to Calibur v1.1.0 by a test-only authorization (the SDK
// first-delegates to v1.0.0 only), pays B through serve() on the fork: a batch signed under
// v1.0.0's domain is refused by serve's verify with nothing broadcast, and the SDK's own batch,
// signed under the v1.1.0 domain A3's code designates, settles exactly.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ADDR,
  appDataOf,
  BASE,
  CALIBUR_ABI,
  type CaliburDelegate,
  ErrorCode,
  encodeCaliburExecute,
  fromWire,
  laneOf,
  type PayIntent,
  type RelayReceipt,
  RelayReceiptSchema,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
} from '@agentpay/core';
import { type Served, serve } from '@agentpay/serve';
import express from 'express';
import {
  type Address,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  isAddressEqual,
  parseAbi,
  parseEther,
  type TransactionReceipt,
  toHex,
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { payerDelegation } from '../../../sdk/src/delegate.ts';
import { newPaymentId, VALID_FOR_SECONDS } from '../../../sdk/src/pay.ts';
import { type ExactOutQuote, quoteExactOut } from '../../../sdk/src/route.ts';
import { signPayment } from '../../../sdk/src/sign.ts';
import { fromViemAccount } from '../../../sdk/src/signers/viem.ts';
import { decodeV3Path } from '../../../sdk/src/ur.ts';
import {
  CBBTC,
  type ForkContext,
  fundEth,
  fundToken,
  fundUsdc,
  fundWeth,
} from '../fixtures/fund.ts';
import { freshRoles, type Roles, readKeys } from '../fixtures/keys.ts';
import { loadL1FeeFixture } from '../fixtures/l1fee.ts';
import { readTxLog, sendLogged, type TxRecord } from '../fixtures/txlog.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { runDir } from '../lib/run-dir.ts';

const PAY_USDC = 10_000_000n;
const TWO_HOP_USDC = 5_000_000n;
const ONE_USDC = 1_000_000n;
const PAYER_WETH = parseEther('0.01');
/** 0.0005 cbBTC (8 decimals): ~100× what 5 USDC costs at FORK_BLOCK. */
const PAYER_CBBTC = 50_000n;
/** The fork proof's Calibur payment, B the sender: the type-4 that moved B's USDC balance off 0. */
const PROOF_GAS_FRESH = 254_266n;
/**
 * The fork proof's Calibur payment, an unrelated relayer, B already holding USDC: 17,100 less, one
 * SSTORE 0 → non-zero.
 */
const PROOF_GAS_HELD = 237_166n;
const GAS_BAND_PCT = 15;
const TX_GAS = 2_000_000n;
const DELEGATED_CODE = `0xef0100${ADDR.CALIBUR.slice(2)}`.toLowerCase();
const DELEGATED_CODE_V1_1 = `0xef0100${ADDR.CALIBUR_V1_1.slice(2)}`.toLowerCase();

const USDC_3009_ABI = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
]);
const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

interface Signed {
  payment: SignedPayment;
  quote: ExactOutQuote;
}

interface Paid extends Signed {
  receipt: TransactionReceipt;
  /** sellToken the payer gave up. */
  spent: bigint;
}

interface GasNote {
  label: string;
  hash: Hex;
  gasUsed: bigint;
  proof: bigint;
  deltaPct: number;
  withinBand: boolean;
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

function gasNote(label: string, hash: Hex, gasUsed: bigint, proof: bigint): GasNote {
  const deltaPct = Math.round((Number(gasUsed - proof) / Number(proof)) * 10_000) / 100;
  return { label, hash, gasUsed, proof, deltaPct, withinBand: Math.abs(deltaPct) <= GAS_BAND_PCT };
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
  const transport = http(f.rpcUrl);
  const firstBlock = (await f.client.getBlockNumber({ cacheTime: 0 })) + 1n;
  const record: {
    roles?: { A: Address; B: Address; C: Address; A2?: Address; A3?: Address };
    payments: Record<string, { payment: SignedPayment; tx: Hex; gasUsed: bigint; spent: bigint }>;
    rejected: Record<string, { tx: Hex; gasUsed: bigint; revert: string | null }>;
    refused: Record<string, { payment: SignedPayment; status: number; code: unknown }>;
    gas: GasNote[];
    custody: CustodyReport[];
  } = { payments: {}, rejected: {}, refused: {}, gas: [], custody: [] };
  let roles: Roles | null = null;
  let payer2: PrivateKeyAccount | null = null;
  let payer3: PrivateKeyAccount | null = null;
  let first: Paid | null = null;
  let second: Paid | null = null;
  /** serve() for payee B (B's key the executor), started by the Calibur v1.1.0 tests. */
  let payeeB: { served: Served; server: Server; url: string } | null = null;
  const serveErrors: string[] = [];

  after(async () => {
    writeFileSync(join(run, 'sdk-pay.json'), json(record));
    if (payeeB) {
      const { server, served } = payeeB;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await served.close();
    }
    await f.stop();
  });

  const ethOf = (address: Address): Promise<bigint> => f.client.getBalance({ address });
  const balanceOf = (token: Address, owner: Address): Promise<bigint> =>
    f.client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
  const codeOf = async (address: Address): Promise<string | undefined> =>
    (await f.client.getCode({ address }))?.toLowerCase();
  const seqOf = (payer: Address, receiver: Address): Promise<bigint> =>
    f.client.readContract({
      address: payer,
      abi: CALIBUR_ABI,
      functionName: 'getSeq',
      args: [laneOf(receiver)],
    });

  /** The txs.json row sendLogged wrote for `hash`. */
  function logged(hash: Hex): TxRecord {
    const row = readTxLog(run).find((r) => r.hash?.toLowerCase() === hash.toLowerCase());
    assert.ok(row, `${hash} is not in txs.json`);
    return row;
  }

  /**
   * What pay() does before it POSTs, minus serve: payerDelegation, quoteExactOut, getSeq (0 while
   * the authorization is pending), the PayIntent with validTo on chain time, then signPayment
   * bound to executor = the payee, under the domain of the Calibur the payer runs on (or
   * `signFor`'s, for a batch that payer's Calibur must refuse). `viaServe`: validTo on serve's
   * clock instead, max(wall clock, chain time) as its verify reads it, the fork's head being
   * FORK_BLOCK's time.
   */
  async function sign(
    payer: PrivateKeyAccount,
    payee: Address,
    sellToken: Address,
    buyAmount: bigint,
    { signFor, viaServe = false }: { signFor?: CaliburDelegate; viaServe?: boolean } = {},
  ): Promise<Signed> {
    const signer = fromViemAccount(payer);
    const { authorization, delegate } = await payerDelegation(f.client, signer);
    const quote = await quoteExactOut({
      client: f.client,
      sellToken,
      buyToken: ADDR.USDC,
      buyAmount,
    });
    const lane = laneOf(payee);
    const seq = authorization === undefined ? await seqOf(payer.address, payee) : 0n;
    const { timestamp } = await f.client.getBlock({ blockTag: 'latest' });
    const paymentId = newPaymentId();
    const intent: PayIntent = {
      v: 2,
      chainId: BASE.id,
      payer: payer.address,
      receiver: payee,
      buyToken: ADDR.USDC,
      buyAmount,
      sellToken,
      sellAmountMax: quote.sellAmountMax,
      validTo:
        (viaServe
          ? Math.max(Number(timestamp), Math.floor(Date.now() / 1000))
          : Number(timestamp)) + VALID_FOR_SECONDS,
      lane,
      seq,
      appData: appDataOf(paymentId),
    };
    const payment = await signPayment(intent, quote.route, payee, {
      signer,
      paymentId,
      delegate: signFor ?? delegate,
      ...(authorization === undefined ? {} : { authorization }),
    });
    return { payment, quote };
  }

  /** Starts payee B's serve() on the fork once, mounted on a loopback port. */
  async function payeeServe(B: Address): Promise<{ served: Served; url: string }> {
    if (payeeB) return payeeB;
    const keys = readKeys(run)?.sets.find((s) => s.roles.B.address === B);
    assert.ok(keys, 'keys.json lacks the roles freshRoles wrote');
    const calibur = loadL1FeeFixture().txs.find((t) => t.kind.startsWith('Calibur execute'));
    assert.ok(calibur, 'the L1 fee fixture has no Calibur execute tx');
    const served = serve(
      {
        network: 'base-fork',
        rpcUrl: f.rpcUrl,
        receiver: B,
        executorKey: keys.roles.B.privateKey,
        routes: { 'POST /v1/invoice/:id': { price: '$1', description: 'an invoice' } },
        dataDir: join(run, 'sdk-pay-payee-b'),
        // A decimal string: serve's schema refuses the bigint its input type admits.
        l1FeeFixture: { l1Fee: calibur.l1FeeUpperBoundWei.toString() },
        reconcileIntervalMs: 0,
      },
      {
        onError: (error) =>
          serveErrors.push(error instanceof Error ? error.message : String(error)),
      },
    );
    await served.ready;
    const server = express().use(served.router).listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    payeeB = { served, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    return payeeB;
  }

  /** POSTs a signed payment to serve's /agentpay/v1/pay, as pay() does. */
  async function postPay(
    url: string,
    payment: SignedPayment,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${url}/agentpay/v1/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toWire(SignedPaymentSchema, payment)),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  /** `from` sends `payer.execute(batch, signature)`: a type-4 when `authorized`, else a plain call. */
  function submit(
    from: PrivateKeyAccount,
    payment: SignedPayment,
    label: string,
    authorized: boolean,
  ): Promise<TransactionReceipt> {
    const wallet = createWalletClient({ account: from, chain: base, transport });
    const to = payment.intent.payer;
    const data = encodeCaliburExecute(payment.batch, payment.signature);
    return sendLogged({ run, client: f.client, label, from: from.address, to }, () => {
      if (!authorized) return wallet.sendTransaction({ to, data, gas: TX_GAS });
      assert.ok(payment.authorization, `${label}: the payment carries no authorization`);
      return wallet.sendTransaction({
        to,
        data,
        authorizationList: [payment.authorization],
        gas: TX_GAS,
      });
    });
  }

  /** B broadcasts a fresh payment and A's ETH, sellToken and B's USDC are read around it. */
  async function payAndCheck(
    payer: PrivateKeyAccount,
    payee: PrivateKeyAccount,
    signed: Signed,
    label: string,
  ): Promise<Paid> {
    const { payment, quote } = signed;
    const { sellToken } = payment.intent;
    const ethBefore = await ethOf(payer.address);
    const sellBefore = await balanceOf(sellToken, payer.address);
    const usdcBefore = await balanceOf(ADDR.USDC, payee.address);
    const receipt = await submit(payee, payment, label, payment.authorization !== undefined);
    assert.equal(
      receipt.status,
      'success',
      `${label}: ${logged(receipt.transactionHash).revert?.name ?? 'reverted'}`,
    );
    assert.ok(isAddressEqual(receipt.from, payee.address), `sent by ${receipt.from}, not B`);
    assert.equal(
      (await balanceOf(ADDR.USDC, payee.address)) - usdcBefore,
      payment.intent.buyAmount,
    );
    const spent = sellBefore - (await balanceOf(sellToken, payer.address));
    assert.ok(spent > 0n, 'the payer gave up no sellToken');
    assert.ok(
      spent <= payment.intent.sellAmountMax,
      `spent ${spent} > sellAmountMax ${payment.intent.sellAmountMax}`,
    );
    // nothing else trades on the fork: the swap costs exactly what QuoterV2 quoted
    assert.equal(spent, quote.quotedIn);
    assert.equal(ethBefore, 0n);
    assert.equal(await ethOf(payer.address), 0n);
    assert.equal(await codeOf(payer.address), DELEGATED_CODE);
    return { payment, quote, receipt, spent };
  }

  function recordPaid(key: string, paid: Paid): void {
    record.payments[key] = {
      payment: paid.payment,
      tx: paid.receipt.transactionHash,
      gasUsed: paid.receipt.gasUsed,
      spent: paid.spent,
    };
  }

  test('fresh roles: payer A has no code, 0 ETH and only WETH; B and C hold ETH for gas', async () => {
    // Both sets before the first tx: once the head is past FORK_BLOCK, freshRoles' 12 concurrent
    // reads pinned at FORK_BLOCK hang anvil 1.7.1 (every later request times out too).
    roles = await freshRoles({ run, client: f.client });
    payer2 = (await freshRoles({ run, client: f.client })).A;
    payer3 = (await freshRoles({ run, client: f.client })).A;
    const { A, B, C } = roles;
    record.roles = {
      A: A.address,
      B: B.address,
      C: C.address,
      A2: payer2.address,
      A3: payer3.address,
    };
    await fundEth(ctx, roles, 'B');
    await fundEth(ctx, roles, 'C');
    await fundWeth(ctx, A.address, PAYER_WETH);
    assert.equal(await f.client.getCode({ address: A.address }), undefined);
    assert.equal(await ethOf(A.address), 0n);
    assert.equal(await balanceOf(ADDR.WETH, A.address), PAYER_WETH);
    assert.equal(await balanceOf(ADDR.USDC, A.address), 0n);
    assert.equal(await balanceOf(CBBTC, A.address), 0n);
    assert.equal(await balanceOf(ADDR.USDC, B.address), 0n);
  });

  test('A pays B exactly 10,000,000 USDC units from WETH: signPayment binds executor = B, B broadcasts the type-4 from its own key', async () => {
    assert.ok(roles, 'needs the roles from the first test');
    const { A, B } = roles;
    const signed = await sign(A, B.address, ADDR.WETH, PAY_USDC);
    const { payment, quote } = signed;
    assert.ok(payment.authorization, 'payerDelegation signed nothing for a payer with no code');
    assert.ok(isAddressEqual(payment.authorization.address, ADDR.CALIBUR));
    assert.equal(payment.authorization.nonce, 0);
    assert.equal(payment.intent.seq, 0n);
    assert.ok(
      isAddressEqual(payment.batch.executor, B.address),
      `executor ${payment.batch.executor}`,
    );
    assert.ok(payment.route.kind === 'v3', `route ${payment.route.kind}`);
    assert.equal(payment.route.fees.length, 1);
    assert.ok(quote.sellAmountMax <= PAYER_WETH, `sellAmountMax ${quote.sellAmountMax} > funded`);

    first = await payAndCheck(
      A,
      B,
      signed,
      'B type-4: delegate A + execute (A pays B 10 USDC from WETH)',
    );
    assert.equal(first.receipt.type, 'eip7702');
    recordPaid('weth', first);
  });

  test("an unrelated key (C) submitting A's signed batch reverts Unauthorized(): the batch is bound to executor B", async () => {
    assert.ok(roles && first, 'needs the settled payment from the previous test');
    const { A, B, C } = roles;
    const usdcB = await balanceOf(ADDR.USDC, B.address);
    const wethA = await balanceOf(ADDR.WETH, A.address);
    const receipt = await submit(
      C,
      first.payment,
      "C submits A's signed batch (executor B)",
      false,
    );
    assert.equal(receipt.status, 'reverted');
    const row = logged(receipt.transactionHash);
    assert.equal(row.revert?.name, 'Unauthorized', `revert ${json(row.revert)}`);
    record.rejected.unrelated = {
      tx: receipt.transactionHash,
      gasUsed: receipt.gasUsed,
      revert: row.revert?.name ?? null,
    };
    assert.equal(await balanceOf(ADDR.USDC, B.address), usdcB);
    assert.equal(await balanceOf(ADDR.WETH, A.address), wethA);
    assert.equal(await ethOf(A.address), 0n);
  });

  test("B replaying A's signed type-4 reverts InvalidNonce(): the nonce is spent and the stale authorization is skipped", async () => {
    assert.ok(roles && first, 'needs the settled payment');
    const { A, B } = roles;
    const usdcB = await balanceOf(ADDR.USDC, B.address);
    const wethA = await balanceOf(ADDR.WETH, A.address);
    const receipt = await submit(B, first.payment, "B replays A's signed type-4", true);
    assert.equal(receipt.status, 'reverted');
    assert.equal(receipt.type, 'eip7702');
    const row = logged(receipt.transactionHash);
    assert.equal(row.revert?.name, 'InvalidNonce', `revert ${json(row.revert)}`);
    assert.equal(row.revert?.selector, '0x756688fe');
    record.rejected.replay = {
      tx: receipt.transactionHash,
      gasUsed: receipt.gasUsed,
      revert: row.revert?.name ?? null,
    };
    assert.equal(await balanceOf(ADDR.USDC, B.address), usdcB);
    assert.equal(await balanceOf(ADDR.WETH, A.address), wethA);
    assert.equal(await seqOf(A.address, B.address), 1n);
    // the authorization's nonce 0 is behind A's 1: it is skipped, not applied again
    assert.equal(await f.client.getTransactionCount({ address: A.address }), 1);
    assert.equal(await codeOf(A.address), DELEGATED_CODE);
    assert.equal(await ethOf(A.address), 0n);
  });

  test('2-hop cbBTC → WETH → USDC exact-out: the delegated A (seq 1, no authorization) pays B exactly 5,000,000 USDC units', async () => {
    assert.ok(roles && first, 'needs the delegated A');
    const { A, B } = roles;
    await fundToken(ctx, { token: CBBTC, to: A.address, amount: PAYER_CBBTC });
    const wethA = await balanceOf(ADDR.WETH, A.address);
    const signed = await sign(A, B.address, CBBTC, TWO_HOP_USDC);
    const { payment, quote } = signed;
    assert.equal(payment.authorization, undefined);
    assert.equal(payment.intent.seq, 1n);
    assert.ok(payment.route.kind === 'v3', `route ${payment.route.kind}`);
    const { tokens, fees } = decodeV3Path(payment.route.path);
    assert.deepEqual(
      tokens.map((t) => t.toLowerCase()),
      [ADDR.USDC, ADDR.WETH, CBBTC].map((t) => t.toLowerCase()),
    );
    assert.equal(fees.length, 2);
    assert.ok(quote.sellAmountMax <= PAYER_CBBTC, `sellAmountMax ${quote.sellAmountMax} > funded`);
    // approve → Permit2.approve → UR.execute → Permit2.approve(0)
    assert.equal(payment.batch.batchedCall.calls.length, 4);

    const paid = await payAndCheck(
      A,
      B,
      signed,
      'B execute: A pays B 5 USDC, 2-hop cbBTC → WETH → USDC',
    );
    assert.equal(paid.receipt.type, 'eip1559');
    assert.equal(await balanceOf(ADDR.WETH, A.address), wethA, 'the WETH hop touched A');
    assert.equal(await seqOf(A.address, B.address), 2n);
    recordPaid('cbbtc2hop', paid);
  });

  test('post-delegation: a USDC EIP-3009 transferWithAuthorization signed by A succeeds', async () => {
    assert.ok(roles && first, 'needs the delegated A');
    const { A, B } = roles;
    assert.equal(await codeOf(A.address), DELEGATED_CODE);
    await fundUsdc(ctx, A.address, ONE_USDC);
    const usdcA = await balanceOf(ADDR.USDC, A.address);
    const usdcB = await balanceOf(ADDR.USDC, B.address);
    const { timestamp } = await f.client.getBlock({ blockTag: 'latest' });
    const message = {
      from: A.address,
      to: B.address,
      value: ONE_USDC,
      validAfter: 0n,
      validBefore: timestamp + 1_800n,
      nonce: toHex(randomBytes(32)),
    };
    const signature = await A.signTypedData({
      domain: { name: 'USD Coin', version: '2', chainId: BASE.id, verifyingContract: ADDR.USDC },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message,
    });
    const wallet = createWalletClient({ account: B, chain: base, transport });
    const receipt = await sendLogged(
      {
        run,
        client: f.client,
        label: "B relays A's EIP-3009 transferWithAuthorization (1 USDC)",
        from: B.address,
        to: ADDR.USDC,
      },
      () =>
        wallet.writeContract({
          address: ADDR.USDC,
          abi: USDC_3009_ABI,
          functionName: 'transferWithAuthorization',
          args: [
            message.from,
            message.to,
            message.value,
            message.validAfter,
            message.validBefore,
            message.nonce,
            signature,
          ],
          gas: 300_000n,
        }),
    );
    assert.equal(
      receipt.status,
      'success',
      `3009: ${json(logged(receipt.transactionHash).revert)}`,
    );
    assert.equal(usdcA - (await balanceOf(ADDR.USDC, A.address)), ONE_USDC);
    assert.equal((await balanceOf(ADDR.USDC, B.address)) - usdcB, ONE_USDC);
    assert.equal(await ethOf(A.address), 0n);
  });

  test('a second fresh payer (0 ETH, WETH only) pays B exactly 10,000,000 USDC units by type-4 while B already holds USDC', async () => {
    assert.ok(roles && payer2, 'needs the roles');
    const { B } = roles;
    await fundWeth(ctx, payer2.address, PAYER_WETH);
    assert.equal(await f.client.getCode({ address: payer2.address }), undefined);
    assert.equal(await ethOf(payer2.address), 0n);
    assert.equal(await balanceOf(ADDR.USDC, payer2.address), 0n);
    assert.ok((await balanceOf(ADDR.USDC, B.address)) > 0n, 'B holds no USDC');
    const signed = await sign(payer2, B.address, ADDR.WETH, PAY_USDC);
    assert.ok(
      signed.payment.authorization,
      'payerDelegation signed nothing for a payer with no code',
    );
    second = await payAndCheck(
      payer2,
      B,
      signed,
      'B type-4: delegate A2 + execute (A2 pays B 10 USDC from WETH, B holds USDC)',
    );
    assert.equal(second.receipt.type, 'eip7702');
    recordPaid('weth-held', second);
  });

  test('a third fresh payer A3 is delegated to Calibur v1.1.0 by a test-only type-4 from C, not by the SDK', async () => {
    assert.ok(roles && payer3, 'needs the roles');
    const { C } = roles;
    const A3 = payer3;
    await fundWeth(ctx, A3.address, PAYER_WETH);
    assert.equal(await f.client.getCode({ address: A3.address }), undefined);
    const authorization = await A3.signAuthorization({
      chainId: BASE.id,
      address: ADDR.CALIBUR_V1_1,
      nonce: await f.client.getTransactionCount({ address: A3.address }),
    });
    const wallet = createWalletClient({ account: C, chain: base, transport });
    const receipt = await sendLogged(
      {
        run,
        client: f.client,
        label: 'C type-4: delegate A3 to Calibur v1.1.0 (test-only authorization)',
        from: C.address,
        to: A3.address,
      },
      () =>
        wallet.sendTransaction({
          to: A3.address,
          authorizationList: [authorization],
          gas: TX_GAS,
        }),
    );
    assert.equal(receipt.status, 'success');
    assert.equal(receipt.type, 'eip7702');
    assert.equal(await codeOf(A3.address), DELEGATED_CODE_V1_1);
    assert.equal(await ethOf(A3.address), 0n);
    // The SDK reads A3's Calibur off its code and signs nothing more for it.
    const delegation = await payerDelegation(f.client, fromViemAccount(A3));
    assert.equal(delegation.authorization, undefined);
    assert.equal(delegation.delegate, ADDR.CALIBUR_V1_1);
  });

  test("serve refuses A3's batch signed under Calibur v1.0.0's domain with INVALID_PAYMENT before broadcast: no tx, no gas, nothing moves", async () => {
    assert.ok(roles && payer3, 'needs the v1.1.0-delegated A3');
    const { B } = roles;
    const A3 = payer3;
    assert.equal(await codeOf(A3.address), DELEGATED_CODE_V1_1);
    const { url } = await payeeServe(B.address);
    const signed = await sign(A3, B.address, ADDR.WETH, PAY_USDC, {
      signFor: ADDR.CALIBUR,
      viaServe: true,
    });
    assert.equal(signed.payment.authorization, undefined);
    const head = await f.client.getBlockNumber({ cacheTime: 0 });
    const nonceB = await f.client.getTransactionCount({ address: B.address });
    const ethB = await ethOf(B.address);
    const usdcB = await balanceOf(ADDR.USDC, B.address);
    const wethA3 = await balanceOf(ADDR.WETH, A3.address);

    const { status, body } = await postPay(url, signed.payment);
    record.refused.v10SaltOnV11Payer = { payment: signed.payment, status, code: body.code };
    assert.ok(status >= 400 && status < 500, `status ${status}: ${json(body)}`);
    assert.equal(body.code, ErrorCode.INVALID_PAYMENT, json(body));
    assert.match(String(body.detail), new RegExp(`signed under Calibur ${ADDR.CALIBUR}`));
    assert.match(String(body.detail), new RegExp(`to Calibur ${ADDR.CALIBUR_V1_1}`));

    assert.equal(await f.client.getBlockNumber({ cacheTime: 0 }), head, 'a block was mined');
    assert.equal(await f.client.getTransactionCount({ address: B.address }), nonceB);
    assert.equal(await ethOf(B.address), ethB, "B's ETH moved: gas was spent");
    assert.equal(await balanceOf(ADDR.USDC, B.address), usdcB);
    assert.equal(await balanceOf(ADDR.WETH, A3.address), wethA3);
    assert.equal(await seqOf(A3.address, B.address), 0n);
    assert.equal(await ethOf(A3.address), 0n);
  });

  test('A3 pays B exactly 10,000,000 USDC units through serve: the SDK signs under the v1.1.0 domain its code designates', async (t) => {
    assert.ok(roles && payer3, 'needs the v1.1.0-delegated A3');
    const { B } = roles;
    const A3 = payer3;
    const { url } = await payeeServe(B.address);
    const signed = await sign(A3, B.address, ADDR.WETH, PAY_USDC, { viaServe: true });
    const { payment, quote } = signed;
    assert.equal(payment.authorization, undefined);
    assert.equal(payment.intent.seq, 0n);
    assert.ok(isAddressEqual(payment.batch.executor, B.address));
    assert.ok(quote.sellAmountMax <= PAYER_WETH, `sellAmountMax ${quote.sellAmountMax} > funded`);
    const usdcB = await balanceOf(ADDR.USDC, B.address);
    const wethA3 = await balanceOf(ADDR.WETH, A3.address);

    const { status, body } = await postPay(url, payment);
    assert.equal(status, 200, json(body));
    const relayed: RelayReceipt = fromWire(RelayReceiptSchema, body);
    assert.equal(relayed.paymentId, payment.paymentId);
    assert.equal(relayed.status, 'settled');
    const receipt = await f.client.getTransactionReceipt({ hash: relayed.txHash });
    assert.equal(receipt.status, 'success');
    assert.equal(receipt.type, 'eip1559');
    assert.ok(isAddressEqual(receipt.from, B.address), `sent by ${receipt.from}, not B`);
    assert.ok(receipt.to && isAddressEqual(receipt.to, A3.address), `sent to ${receipt.to}`);

    assert.equal((await balanceOf(ADDR.USDC, B.address)) - usdcB, PAY_USDC);
    const spent = wethA3 - (await balanceOf(ADDR.WETH, A3.address));
    assert.ok(spent <= payment.intent.sellAmountMax, `spent ${spent} > sellAmountMax`);
    // nothing else trades on the fork: the swap costs exactly what QuoterV2 quoted
    assert.equal(spent, quote.quotedIn);
    assert.equal(await ethOf(A3.address), 0n);
    assert.equal(await codeOf(A3.address), DELEGATED_CODE_V1_1);
    assert.equal(await seqOf(A3.address, B.address), 1n);
    record.payments['v1.1.0'] = {
      payment,
      tx: relayed.txHash,
      gasUsed: receipt.gasUsed,
      spent,
    };
    t.diagnostic(
      `gas A3's execute on Calibur v1.1.0 (already delegated, via serve): ${receipt.gasUsed}`,
    );
    assert.deepEqual(serveErrors, [], 'serve reported failures');
  });

  test("gas in txs.json vs the proof's 254,266 (B's USDC at 0) / 237,166 (B holding USDC): outside ±15% is a note, not a fail", (t) => {
    assert.ok(first && second, 'needs both WETH type-4s');
    const pairs: [Paid, bigint, string][] = [
      [first, PROOF_GAS_FRESH, "A's type-4, B's USDC at 0"],
      [second, PROOF_GAS_HELD, "A2's type-4, B holding USDC"],
    ];
    for (const [paid, proof, label] of pairs) {
      const row = logged(paid.receipt.transactionHash);
      assert.ok(row.gasUsed, `txs.json has no gasUsed for ${label}`);
      assert.equal(BigInt(row.gasUsed), paid.receipt.gasUsed);
      const note = gasNote(label, paid.receipt.transactionHash, BigInt(row.gasUsed), proof);
      record.gas.push(note);
      const sign = note.deltaPct >= 0 ? '+' : '';
      t.diagnostic(
        `gas ${label}: ${note.gasUsed} vs proof ${proof} (${sign}${note.deltaPct}%), ${note.withinBand ? 'within' : 'OUTSIDE'} the ±${GAS_BAND_PCT}% band`,
      );
    }
  });

  test('custody holds over every block the surface mined, for A, A2 and A3', async () => {
    assert.ok(roles, 'needs the roles');
    const { A, AUTH, TREASURY, FEE } = roles;
    // uncached: viem holds a block number ~4 s, and a stale head would check a short or empty
    // range and pass
    const to = await f.client.getBlockNumber({ cacheTime: 0 });
    assert.ok(to >= firstBlock, `no block mined after ${firstBlock - 1n}`);
    for (const paid of [first, second]) {
      if (!paid) continue;
      const { blockNumber } = paid.receipt;
      assert.ok(to >= blockNumber, `head ${to} is before the payment's block ${blockNumber}`);
    }
    const payers = [A, payer2, payer3].filter((p): p is PrivateKeyAccount => p !== null);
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
    for (const report of record.custody) {
      assertCustodyHeld(report);
      assert.equal(report.blocks, Number(to - firstBlock + 1n), 'custody skipped blocks');
    }
  });
}
