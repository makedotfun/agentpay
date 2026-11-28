import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDR,
  AgentpayError,
  appDataOf,
  BASE,
  CHANNEL_DEFAULTS,
  caliburTypedData,
  ErrorCode,
  encodeCaliburExecute,
  type Fee,
  feeFor,
  intentHash,
  laneOf,
  RelayReceiptSchema,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
  wrapSignature,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { compileCalls } from '@agentpay/sdk/compile';
import { batchSettlementABI } from '@x402/evm/batch-settlement';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { FileChannelStorage } from '@x402/evm/batch-settlement/server/file-storage';
import {
  type Address,
  createClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
  hexToBigInt,
  isAddressEqual,
  keccak256,
  numberToHex,
  toHex,
} from 'viem';
import { base } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHANNELS_DIR } from '../server/facilitator.ts';
import { type Ledger, openLedger, type ReservedPayment } from '../store/ledger.ts';
import { FALLBACK_GAS, SettlementError } from './broadcast.ts';
import {
  type ChannelStateReader,
  DuplicatePendingError,
  OrphanedSettlementError,
  PAY_ROUTE,
  Relayer,
  type RelayerOptions,
} from './relayer.ts';
import {
  delegationTo,
  EXECUTOR,
  EXECUTOR_KEY,
  fakeChain,
  type PaymentSpec,
  RECEIVER,
  rpcParams,
  type SentTx,
  signedPayment,
  testAccount,
  usdcTransfersOf,
} from './test-chain.ts';
import type { RelayMode } from './verify.ts';

const payer = testAccount('payer');

let dataDir: string;
let ledger: Ledger;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'agentpay-relayer-'));
  ledger = openLedger({ dataDir });
});

afterEach(() => {
  ledger.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function relayerOn(chain: ReturnType<typeof fakeChain>, extra: Partial<RelayerOptions> = {}) {
  return new Relayer({
    client: chain.client,
    executorKey: EXECUTOR_KEY,
    receiver: RECEIVER,
    ledger,
    pollingIntervalMs: 5,
    receiptTimeoutMs: 2_000,
    ...extra,
  });
}

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof AgentpayError) return error.code;
    throw error;
  }
  throw new Error('expected the payment to fail');
}

describe('Relayer.pay: settles', () => {
  it('broadcasts a type-4 execute() with the authorization from the executor, then records the receipt', async () => {
    const chain = fakeChain();
    chain.state.nonce.set(EXECUTOR.toLowerCase(), 41);
    const relayer = relayerOn(chain);
    expect(relayer.executor).toBe(EXECUTOR);
    const { payment, wire } = await signedPayment({ payer });

    const receipt = await relayer.pay(wire);

    expect(chain.state.sent).toHaveLength(1);
    const { tx, hash } = chain.state.sent[0] as (typeof chain.state.sent)[number];
    expect(tx.type).toBe('eip7702');
    expect(tx.chainId).toBe(8453);
    expect(tx.nonce).toBe(41);
    expect(tx.to?.toLowerCase()).toBe(payer.address.toLowerCase());
    expect(tx.data).toBe(encodeCaliburExecute(payment.batch, payment.signature));
    expect(tx.gas).toBe(180_000n + 36_000n);
    expect(tx.authorizationList?.map((a) => ({ ...a, address: a.address.toLowerCase() }))).toEqual([
      expect.objectContaining({
        address: ADDR.CALIBUR.toLowerCase(),
        chainId: 8453,
        nonce: 0,
        r: payment.authorization?.r,
        s: payment.authorization?.s,
        yParity: payment.authorization?.yParity,
      }),
    ]);
    const simulated = rpcParams(chain.state, 'eth_estimateGas')[0] as {
      from: string;
      authorizationList: unknown[];
    };
    expect(simulated.from.toLowerCase()).toBe(EXECUTOR.toLowerCase());
    expect(simulated.authorizationList).toHaveLength(1);

    expect(receipt).toEqual({
      paymentId: payment.paymentId,
      status: 'settled',
      txHash: hash,
      blockNumber: 1_001n,
      received: 1_000_000n,
      gasUsed: 150_000n,
    });
    const row = ledger.getPayment(payment.paymentId);
    expect(row?.status).toBe('settled');
    expect(row?.scheme).toBe('agentpay-swap');
    expect(row?.txHash).toBe(hash);
    expect(row?.receipt).toEqual(toWire(RelayReceiptSchema, receipt));
    expect(ledger.relaysOf(payment.paymentId)).toEqual([
      { txHash: hash, paymentId: payment.paymentId, nonce: 41, gasUsed: 150_000n, status: 'mined' },
    ]);
    expect(relayer.receiptOf(payment.paymentId)).toEqual(receipt);
  });

  it('sends a plain 1559 tx for a payer already delegated to Calibur', async () => {
    const chain = fakeChain();
    chain.state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    const { wire } = await signedPayment({ payer, authorizationNonce: null });
    await relayerOn(chain).pay(wire);
    expect(chain.state.sent[0]?.tx.type).toBe('eip1559');
    expect(chain.state.sent[0]?.tx.authorizationList).toBeUndefined();
  });

  it('falls back to 400,000 gas when the RPC cannot estimate a type-4 tx', async () => {
    const chain = fakeChain({ estimate: 'unsupported' });
    const { wire } = await signedPayment({ payer });
    await relayerOn(chain).pay(wire);
    expect(chain.state.sent[0]?.tx.gas).toBe(FALLBACK_GAS);
  });

  it('lands 3 payers x 3 lanes at once on 9 distinct executor nonces', async () => {
    const chain = fakeChain();
    const relayer = relayerOn(chain);
    const payers = ['a', 'b', 'c'].map((tag) => testAccount(`payer-${tag}`));
    const wires = await Promise.all(
      payers.flatMap((p) =>
        [0n, 1n, 2n].map(async (laneIndex) => (await signedPayment({ payer: p, laneIndex })).wire),
      ),
    );
    const receipts = await Promise.all(wires.map((w) => relayer.pay(w)));
    expect(receipts).toHaveLength(9);
    const nonces = chain.state.sent.map((s) => s.tx.nonce);
    expect(new Set(nonces).size).toBe(9);
    expect([...nonces].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('Relayer.pay: idempotency', () => {
  it('answers a re-POST of a settled payment with the cached receipt and no second tx (N1), even past its deadline and seq', async () => {
    const chain = fakeChain();
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    const first = await relayer.pay(wire);
    // The deadline has passed and the lane's seq moved on: verify alone would refuse it now.
    chain.state.time = BigInt(payment.intent.validTo + 600);
    chain.state.code.set(payer.address.toLowerCase(), delegationTo(ADDR.CALIBUR));
    chain.state.seq.set(`${payer.address.toLowerCase()}:${laneOf(RECEIVER)}`, 1n);
    expect(await relayer.pay(wire)).toEqual(first);
    expect(chain.state.sent).toHaveLength(1);
  });

  it('refuses the same paymentId for a different intent with PAYMENT_ID_CONFLICT', async () => {
    const chain = fakeChain();
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    await relayer.pay(wire);
    const other = await signedPayment({
      payer,
      paymentId: payment.paymentId,
      buyAmount: 2_000_000n,
      seq: 1n,
    });
    expect(await codeOf(relayer.pay(other.wire))).toBe(ErrorCode.PAYMENT_ID_CONFLICT);
  });

  it('answers a concurrent duplicate with DUPLICATE_PENDING and a Retry-After', async () => {
    // The first tx stays unmined until the duplicate has been answered.
    const chain = fakeChain({ mine: () => 'pending' });
    const relayer = relayerOn(chain, { retryAfterSecs: 3 });
    const { wire } = await signedPayment({ payer });
    const [a, b] = [relayer.pay(wire), relayer.pay(wire)];
    const duplicate = await b.catch((e: unknown) => e);
    expect(duplicate).toBeInstanceOf(DuplicatePendingError);
    expect((duplicate as DuplicatePendingError).retryAfter).toBeGreaterThan(0);
    for (let i = 0; i < 200 && chain.state.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    chain.minePending();
    await expect(a).resolves.toMatchObject({ status: 'settled' });
    expect(chain.state.sent).toHaveLength(1);
  });

  it('never broadcasts one signed batch twice at once under two paymentIds', async () => {
    const chain = fakeChain({ mine: () => 'pending' });
    const relayer = relayerOn(chain);
    const { wire } = await signedPayment({ payer, paymentId: 'pay_original_000001' });
    const copy = structuredClone(wire);
    copy.paymentId = 'pay_copycat_0000001';
    copy.intent.appData = appDataOf('pay_copycat_0000001');
    const original = relayer.pay(wire);
    for (let i = 0; i < 200 && chain.state.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The original is broadcast and unmined: the copy passes verify, then meets the guard.
    expect(await relayer.pay(copy).catch((e: unknown) => e)).toBeInstanceOf(DuplicatePendingError);
    chain.minePending();
    await expect(original).resolves.toMatchObject({ status: 'settled' });
    expect(chain.state.sent).toHaveLength(1);
    expect(ledger.getPayment('pay_copycat_0000001')?.status).toBe('failed');
  });
});

describe('Relayer.pay: failures', () => {
  it('refuses a payment whose simulation reverts: nothing broadcast, the id failed and open to a retry', async () => {
    const chain = fakeChain({ estimate: 'revert' });
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.SIMULATION_REVERTED);
    expect(chain.state.sent).toHaveLength(0);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('failed');

    chain.state.estimate = 170_000n;
    await relayer.pay(wire);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('settled');
  });

  it('marks the id failed with its tx when the tx reverts', async () => {
    const chain = fakeChain({ mine: () => ({ status: 'reverted', transfers: [] }) });
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.SETTLEMENT_FAILED);
    const hash = chain.state.sent[0]?.hash;
    expect(ledger.getPayment(payment.paymentId)).toMatchObject({ status: 'failed', txHash: hash });
    expect(ledger.relaysOf(payment.paymentId)[0]).toMatchObject({
      txHash: hash,
      status: 'reverted',
    });
  });

  it('fails with AMOUNT_MISMATCH when the receiver got anything but buyAmount', async () => {
    const chain = fakeChain({
      mine: (sent) => ({
        status: 'success',
        transfers: usdcTransfersOf(sent).map((t) => ({ ...t, value: t.value - 1n })),
      }),
    });
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.AMOUNT_MISMATCH);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('failed');
    expect(ledger.relaysOf(payment.paymentId)[0]?.status).toBe('mined');
  });

  it('only counts USDC Transfers to the receiver', async () => {
    const chain = fakeChain({
      mine: (sent) => ({
        status: 'success',
        transfers: [
          ...usdcTransfersOf(sent),
          { token: ADDR.WETH, from: payer.address, to: RECEIVER, value: 5n },
          { token: ADDR.USDC, from: payer.address, to: EXECUTOR, value: 7n },
        ],
      }),
    });
    const { wire } = await signedPayment({ payer });
    expect((await relayerOn(chain).pay(wire)).received).toBe(1_000_000n);
  });

  it('marks the id failed when the node refuses the tx', async () => {
    const chain = fakeChain({
      refuse: () =>
        Object.assign(new Error('insufficient funds for gas * price + value'), { code: -32000 }),
    });
    const relayer = relayerOn(chain);
    const { payment, wire } = await signedPayment({ payer });
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.SETTLEMENT_FAILED);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('failed');
  });

  it('keeps the id reserved while a broadcast tx is unconfirmed: a retry gets DUPLICATE_PENDING', async () => {
    const chain = fakeChain({ mine: () => 'pending' });
    const relayer = relayerOn(chain, { receiptTimeoutMs: 60 });
    const { payment, wire } = await signedPayment({ payer });
    const failure = await relayer.pay(wire).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SettlementError);
    expect((failure as SettlementError).final).toBe(false);
    expect((failure as SettlementError).txHash).toBe(chain.state.sent[0]?.hash);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('reserved');
    expect(ledger.relaysOf(payment.paymentId)[0]?.status).toBe('pending');
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.DUPLICATE_PENDING);
  });
});

// pay's tx outlives its reservation: while it is unmined, the id is failed (attempt 1) and a
// retry reserves it again (attempt 2). Whatever the tx comes to, pay's write names attempt 1 and
// the retry's reservation stays as it is. A tx that lands is kept as an orphan settlement, its
// receipt owed to the payer.
describe('Relayer.pay: an id reserved again while its tx was unmined', () => {
  const RETRY_INTENT = keccak256(toHex('retry-intent'));

  async function outlived(paymentId: string) {
    const chain = fakeChain({ mine: () => 'pending' });
    const errors: unknown[] = [];
    const relayer = relayerOn(chain, { onError: (error) => errors.push(error) });
    const { payment, wire } = await signedPayment({ payer, paymentId });
    const paying = relayer.pay(wire).catch((e: unknown) => e);
    for (let i = 0; i < 200 && chain.state.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(chain.state.sent).toHaveLength(1);
    expect(ledger.markFailed(paymentId, { attempt: 1 })).toEqual({ kind: 'applied' });
    expect(ledger.reserve(paymentId, RETRY_INTENT, 'agentpay-swap')).toMatchObject({
      kind: 'retry-after-failed',
      attempt: 2,
    });
    return { chain, relayer, errors, payment, wire, paying, retry: ledger.getPayment(paymentId) };
  }

  /** outlived, with the tx landing: the payer is charged under the retry's id. */
  async function orphaned(paymentId: string) {
    const outcome = await outlived(paymentId);
    outcome.chain.minePending();
    expect(await outcome.paying).toBeInstanceOf(OrphanedSettlementError);
    const hash = outcome.chain.state.sent[0]?.hash;
    if (hash === undefined) throw new Error('no tx was sent');
    return { ...outcome, hash };
  }

  it('keeps a tx that lands as one orphan, answered PAYMENT_ID_CONFLICT naming the tx, and the retry still holds the id', async () => {
    const { chain, errors, payment, paying, retry } = await outlived('pay_swap_outlived_01');
    chain.minePending();
    const error = await paying;
    const hash = chain.state.sent[0]?.hash;
    expect(error).toBeInstanceOf(OrphanedSettlementError);
    const refusal = error as OrphanedSettlementError;
    expect(refusal.code).toBe(ErrorCode.PAYMENT_ID_CONFLICT);
    expect(refusal.toJSON()).toEqual({
      code: ErrorCode.PAYMENT_ID_CONFLICT,
      detail: `payment pay_swap_outlived_01 charged you under tx ${hash} (attempt 1) after a retry reserved the id again (attempt 2); send this payment again, or GET /agentpay/v1/pay/pay_swap_outlived_01, for its receipt`,
      txHash: hash,
    });
    expect(ledger.getPayment('pay_swap_outlived_01')).toEqual(retry);
    expect(retry).toMatchObject({ status: 'reserved', attempt: 2, intentHash: RETRY_INTENT });

    expect(ledger.orphansOf('pay_swap_outlived_01')).toEqual([
      {
        paymentId: 'pay_swap_outlived_01',
        attempt: 1,
        txHash: hash,
        scheme: 'agentpay-swap',
        amount: '1000000',
        routeKey: PAY_ROUTE,
        payer: payment.intent.payer,
        intentHash: intentHash(payment.intent),
        receipt: expect.objectContaining({ paymentId: 'pay_swap_outlived_01', txHash: hash }),
        createdAt: expect.any(Number),
        claimedAt: null,
      },
    ]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain(
      `orphan settlement: payment pay_swap_outlived_01 attempt 1 charged ${payment.intent.payer} 1000000 for POST /agentpay/v1/pay under tx ${hash} after attempt 2 reserved the id again`,
    );
  });

  it("answers the payer's same payment sent again with the orphan's receipt, relaying nothing", async () => {
    const { chain, relayer, wire, retry, hash } = await orphaned('pay_swap_orphan_pay1');
    const receipt = await relayer.pay(wire);
    expect(receipt).toMatchObject({
      paymentId: 'pay_swap_orphan_pay1',
      status: 'settled',
      txHash: hash,
      received: 1_000_000n,
    });
    expect(ledger.orphansOf('pay_swap_orphan_pay1')[0]?.claimedAt).toEqual(expect.any(Number));
    // The same receipt again serves nothing twice; neither relays.
    expect(await relayer.pay(wire)).toEqual(receipt);
    expect(chain.state.sent).toHaveLength(1);
    expect(ledger.getPayment('pay_swap_orphan_pay1')).toEqual(retry);
  });

  it("answers GET /pay/:paymentId (receiptOf) with the orphan's receipt, and never claims it", async () => {
    const { chain, relayer, wire, hash } = await orphaned('pay_swap_orphan_get1');
    for (let i = 0; i < 3; i++) {
      expect(relayer.receiptOf('pay_swap_orphan_get1')).toMatchObject({
        status: 'settled',
        txHash: hash,
      });
    }
    expect(ledger.orphansOf('pay_swap_orphan_get1')[0]?.claimedAt).toBeNull();
    // The payer's own signed payment, sent again, is what claims it.
    expect(await relayer.pay(wire)).toMatchObject({ txHash: hash });
    expect(ledger.orphansOf('pay_swap_orphan_get1')[0]?.claimedAt).toEqual(expect.any(Number));
    expect(chain.state.sent).toHaveLength(1);
  });

  it("does not answer another payer's payment under the id with the orphan's receipt", async () => {
    const { chain, relayer } = await orphaned('pay_swap_orphan_who1');
    const other = await signedPayment({
      payer: testAccount('payer-other'),
      paymentId: 'pay_swap_orphan_who1',
    });
    expect(await codeOf(relayer.pay(other.wire))).toBe(ErrorCode.PAYMENT_ID_CONFLICT);
    expect(ledger.orphansOf('pay_swap_orphan_who1')[0]?.claimedAt).toBeNull();
    expect(chain.state.sent).toHaveLength(1);
  });

  it('leaves it reserved when the tx reverts: SETTLEMENT_FAILED, and the retry still holds the id', async () => {
    const { chain, paying, retry } = await outlived('pay_swap_outlived_02');
    chain.minePending(() => ({ status: 'reverted', transfers: [] }));
    expect(((await paying) as AgentpayError).code).toBe(ErrorCode.SETTLEMENT_FAILED);
    expect(ledger.getPayment('pay_swap_outlived_02')).toEqual(retry);
    expect(retry).toMatchObject({ status: 'reserved', attempt: 2, txHash: null });
  });
});

describe('Relayer faults (e2e only)', () => {
  it('hold-until-expiry withholds the tx until the chain passes validTo, then it reverts and the payer re-signs (N2)', async () => {
    const chain = fakeChain();
    const deadlineOf = new Map<string, number>();
    chain.state.mine = (sent) =>
      chain.state.time > BigInt(deadlineOf.get(sent.tx.data as string) ?? 0)
        ? { status: 'reverted', transfers: [] }
        : { status: 'success', transfers: usdcTransfersOf(sent) };
    const relayer = relayerOn(chain, { faults: new Set(['hold-until-expiry']) });
    const { payment, wire } = await signedPayment({ payer, paymentId: 'pay_withheld_000001' });
    deadlineOf.set(encodeCaliburExecute(payment.batch, payment.signature), payment.intent.validTo);

    const paying = relayer.pay(wire).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(chain.state.sent).toHaveLength(0);
    chain.state.time = BigInt(payment.intent.validTo + 1);
    const failure = await paying;
    expect((failure as AgentpayError).code).toBe(ErrorCode.SETTLEMENT_FAILED);
    expect(chain.state.sent).toHaveLength(1);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('failed');

    // The SDK re-signs the same lane/seq under the same paymentId; this time it goes through.
    const plain = relayerOn(chain);
    const again = await signedPayment({
      payer,
      paymentId: 'pay_withheld_000001',
      validTo: payment.intent.validTo + 1 + 120,
      authorizationNonce: 0,
    });
    deadlineOf.set(
      encodeCaliburExecute(again.payment.batch, again.payment.signature),
      again.payment.intent.validTo,
    );
    const receipt = await plain.pay(again.wire);
    expect(receipt.received).toBe(1_000_000n);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('settled');
  });
});

// Reconcile of the facilitator schemes runs against a chain with history: block n is stamped
// GENESIS_TIME + 2n, and USDC's EIP-3009 authorizations are used by the txs in `uses`.
const GENESIS_TIME = 1_700_000_000n;
const timeOf = (block: bigint) => GENESIS_TIME + 2n * block;
const NETWORK = 'eip155:8453';
const EIP3009 = [
  {
    type: 'function',
    name: 'authorizationState',
    stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'event',
    name: 'AuthorizationUsed',
    inputs: [
      { name: 'authorizer', type: 'address', indexed: true },
      { name: 'nonce', type: 'bytes32', indexed: true },
    ],
  },
] as const;

interface AuthorizationUse {
  authorizer: Address;
  nonce: Hex;
  block: bigint;
  txHash: Hex;
  /** The USDC Transfer the tx made. */
  transfer?: { from: Address; to: Address; value: bigint };
  /** cancelAuthorization: the nonce is spent, but no AuthorizationUsed is emitted. */
  canceled?: boolean;
}

function historyChain(head: bigint) {
  const state = {
    head,
    uses: [] as AuthorizationUse[],
    claimed: new Map<string, bigint>(),
    calls: [] as { method: string; params: unknown[] }[],
    /** Runs once the next `latest` block has been answered: a block landing just after it. */
    afterLatest: undefined as (() => void) | undefined,
  };
  const block = (n: bigint) => ({
    number: numberToHex(n),
    hash: keccak256(numberToHex(n)),
    parentHash: keccak256(numberToHex(n - 1n)),
    timestamp: numberToHex(timeOf(n)),
    baseFeePerGas: '0x1',
    gasLimit: numberToHex(30_000_000n),
    gasUsed: '0x0',
    miner: ADDR.WETH,
    nonce: '0x0000000000000000',
    difficulty: '0x0',
    extraData: '0x',
    logsBloom: `0x${'00'.repeat(256)}`,
    transactions: [],
    uncles: [],
  });
  const useLog = (use: AuthorizationUse, logIndex: number) => ({
    address: ADDR.USDC,
    topics: encodeEventTopics({
      abi: EIP3009,
      eventName: 'AuthorizationUsed',
      args: { authorizer: use.authorizer, nonce: use.nonce },
    }),
    data: '0x',
    blockHash: keccak256(numberToHex(use.block)),
    blockNumber: numberToHex(use.block),
    transactionHash: use.txHash,
    transactionIndex: '0x0',
    logIndex: numberToHex(logIndex),
    removed: false,
  });
  const receiptOf = (use: AuthorizationUse) => ({
    blockHash: keccak256(numberToHex(use.block)),
    blockNumber: numberToHex(use.block),
    contractAddress: null,
    cumulativeGasUsed: numberToHex(80_000n),
    effectiveGasPrice: numberToHex(1_000_000n),
    from: EXECUTOR,
    gasUsed: numberToHex(80_000n),
    logs: [
      ...(use.transfer === undefined
        ? []
        : [
            {
              ...useLog(use, 0),
              topics: encodeEventTopics({
                abi: erc20Abi,
                eventName: 'Transfer',
                args: { from: use.transfer.from, to: use.transfer.to },
              }),
              data: encodeAbiParameters([{ type: 'uint256' }], [use.transfer.value]),
            },
          ]),
      useLog(use, 1),
    ],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: ADDR.USDC,
    transactionHash: use.txHash,
    transactionIndex: '0x0',
    type: '0x2',
  });
  // `at` is the call's block: a number, or `latest` (viem's default when none is given).
  const ethCall = (tx: { to: Address; data: Hex }, at: Hex | 'latest'): Hex => {
    if (isAddressEqual(tx.to, ADDR.USDC)) {
      const { args } = decodeFunctionData({ abi: EIP3009, data: tx.data });
      const upTo = at === 'latest' ? state.head : hexToBigInt(at);
      const used = state.uses.some(
        (u) => isAddressEqual(u.authorizer, args[0]) && u.nonce === args[1] && u.block <= upTo,
      );
      return encodeFunctionResult({
        abi: EIP3009,
        functionName: 'authorizationState',
        result: used,
      });
    }
    if (isAddressEqual(tx.to, ADDR.X402_BATCH_SETTLEMENT)) {
      const { args } = decodeFunctionData({ abi: batchSettlementABI, data: tx.data });
      const channelId = String(args?.[0]).toLowerCase();
      return encodeFunctionResult({
        abi: batchSettlementABI,
        functionName: 'channels',
        result: [1_000_000n, state.claimed.get(channelId) ?? 0n],
      });
    }
    throw new Error(`history chain: unexpected eth_call to ${tx.to}`);
  };
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    const p = (params ?? []) as unknown[];
    state.calls.push({ method, params: p });
    switch (method) {
      case 'eth_chainId':
        return numberToHex(BASE.id);
      case 'eth_getBlockByNumber': {
        if (p[0] !== 'latest') return block(hexToBigInt(p[0] as Hex));
        const latest = block(state.head);
        const after = state.afterLatest;
        state.afterLatest = undefined;
        after?.();
        return latest;
      }
      case 'eth_call':
        return ethCall(p[0] as { to: Address; data: Hex }, p[1] as Hex | 'latest');
      case 'eth_getLogs': {
        const filter = p[0] as {
          address: Address;
          topics: (Hex | null)[];
          fromBlock: Hex;
          toBlock: Hex;
        };
        const [, authorizer, nonce] = filter.topics;
        return state.uses
          .filter(
            (u) =>
              !u.canceled &&
              u.block >= hexToBigInt(filter.fromBlock) &&
              u.block <= hexToBigInt(filter.toBlock) &&
              u.block <= state.head,
          )
          .map((u) => useLog(u, 1))
          .filter((log) => log.topics[1] === authorizer && log.topics[2] === nonce);
      }
      case 'eth_getTransactionReceipt': {
        const use = state.uses.find((u) => u.txHash === p[0]);
        return use === undefined ? null : receiptOf(use);
      }
      default:
        throw new Error(`history chain: unexpected RPC ${method}`);
    }
  };
  const client = createClient({ chain: base, transport: custom({ request }) });
  return { client, state };
}

/** A channel storage double: the stored charge per channel, and the channels a request holds. */
function channelsOf(charged: Record<string, bigint>, held: string[] = []): ChannelStateReader {
  return {
    get: async (id) => {
      const amount = charged[id];
      return amount === undefined ? undefined : { chargedCumulativeAmount: amount.toString() };
    },
    isHeld: async (id) => held.includes(id),
  };
}

const H = keccak256(toHex('reconcile-intent'));

describe('Relayer.reconcile: facilitator schemes', () => {
  const head = 5_000n;
  const later = () => Date.now() + 10_000;
  const from = payer.address;
  const nonceOf = (tag: string) => keccak256(toHex(`eip3009:${tag}`));

  function exactPayment(tag: string, validAfter: bigint, validBefore: bigint): ReservedPayment {
    return {
      accepted: {
        scheme: 'exact',
        network: NETWORK,
        amount: '10000',
        asset: ADDR.USDC,
        payTo: RECEIVER,
      },
      payload: {
        signature: `0x${'22'.repeat(65)}`,
        authorization: {
          from,
          to: RECEIVER,
          value: '10000',
          validAfter: validAfter.toString(),
          validBefore: validBefore.toString(),
          nonce: nonceOf(tag),
        },
      },
    };
  }

  function relayerWith(
    chain: ReturnType<typeof historyChain>,
    extra: Partial<RelayerOptions> = {},
  ) {
    return new Relayer({
      client: chain.client,
      executorKey: EXECUTOR_KEY,
      receiver: RECEIVER,
      ledger,
      receiptTimeoutMs: 2_000,
      clock: later,
      ...extra,
    });
  }

  it('exact: settles a used authorization whose tx paid the receiver, searching only its validity window', async () => {
    const chain = historyChain(head);
    const txHash = keccak256(toHex('tx:paid'));
    chain.state.uses.push({
      authorizer: from,
      nonce: nonceOf('paid'),
      block: 4_900n,
      txHash,
      transfer: { from, to: RECEIVER, value: 10_000n },
    });
    // Valid from block 4_750's time (exclusive) to just past the head's.
    ledger.reserve(
      'pay_exact_paid_00001',
      H,
      'exact',
      exactPayment('paid', timeOf(4_750n), timeOf(head) + 100n),
    );

    expect(await relayerWith(chain).reconcile()).toEqual({
      settled: ['pay_exact_paid_00001'],
      failed: [],
      pending: [],
    });
    expect(ledger.getPayment('pay_exact_paid_00001')).toMatchObject({
      status: 'settled',
      txHash,
      receipt: {
        success: true,
        transaction: txHash,
        network: NETWORK,
        payer: from,
        amount: '10000',
      },
    });
    const logs = chain.state.calls.filter((c) => c.method === 'eth_getLogs');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.params[0]).toMatchObject({
      fromBlock: numberToHex(4_751n),
      toBlock: numberToHex(head),
    });
    // The search starts at the lower bound timestamps allow, not at genesis.
    expect(
      chain.state.calls.filter((c) => c.method === 'eth_getBlockByNumber').length,
    ).toBeLessThan(30);
  });

  it('exact: fails a used authorization whose tx did not pay the receiver, naming that tx', async () => {
    const chain = historyChain(head);
    const elsewhere = keccak256(toHex('tx:elsewhere'));
    chain.state.uses.push({
      authorizer: from,
      nonce: nonceOf('elsewhere'),
      block: 4_990n,
      txHash: elsewhere,
      transfer: { from, to: EXECUTOR, value: 10_000n },
    });
    chain.state.uses.push({
      authorizer: from,
      nonce: nonceOf('cancelled'),
      block: 4_991n,
      txHash: keccak256(toHex('tx:cancel')),
      canceled: true,
    });
    const window = [timeOf(4_900n), timeOf(head) + 100n] as const;
    ledger.reserve('pay_exact_elsewhere1', H, 'exact', exactPayment('elsewhere', ...window));
    ledger.reserve('pay_exact_cancelled1', H, 'exact', exactPayment('cancelled', ...window));

    const result = await relayerWith(chain).reconcile();
    expect(result.failed.sort()).toEqual(['pay_exact_cancelled1', 'pay_exact_elsewhere1']);
    expect(result.settled).toEqual([]);
    expect(ledger.getPayment('pay_exact_elsewhere1')).toMatchObject({
      status: 'failed',
      txHash: elsewhere,
    });
    expect(ledger.getPayment('pay_exact_cancelled1')).toMatchObject({
      status: 'failed',
      txHash: null,
    });
  });

  it('exact: keeps an unused authorization pending until the chain passes validBefore, then fails it', async () => {
    const chain = historyChain(head);
    ledger.reserve(
      'pay_exact_unused_001',
      H,
      'exact',
      exactPayment('unused', timeOf(4_900n), timeOf(head) + 100n),
    );
    const relayer = relayerWith(chain);

    expect(await relayer.reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_exact_unused_001'],
    });
    expect(ledger.getPayment('pay_exact_unused_001')?.status).toBe('reserved');

    chain.state.head = head + 50n;
    expect(await relayer.reconcile()).toEqual({
      settled: [],
      failed: ['pay_exact_unused_001'],
      pending: [],
    });
  });

  it('exact: settles an authorization used after the first look, while still valid', async () => {
    const chain = historyChain(head);
    ledger.reserve(
      'pay_exact_late_00001',
      H,
      'exact',
      exactPayment('late', timeOf(4_900n), timeOf(head) + 100n),
    );
    const relayer = relayerWith(chain);
    expect((await relayer.reconcile()).pending).toEqual(['pay_exact_late_00001']);

    const txHash = keccak256(toHex('tx:late'));
    chain.state.uses.push({
      authorizer: from,
      nonce: nonceOf('late'),
      block: head + 10n,
      txHash,
      transfer: { from, to: RECEIVER, value: 10_000n },
    });
    chain.state.head = head + 200n;
    expect((await relayer.reconcile()).settled).toEqual(['pay_exact_late_00001']);
    expect(ledger.getPayment('pay_exact_late_00001')?.txHash).toBe(txHash);
  });

  it('exact: reads the authorization at the block it read the time of, not at whatever is latest by then', async () => {
    const chain = historyChain(head);
    ledger.reserve(
      'pay_exact_pinned_001',
      H,
      'exact',
      exactPayment('pinned', timeOf(4_900n), timeOf(head) + 100n),
    );
    // The use lands in the block right after the head reconcile reads. Read at `latest`, the
    // authorization would show used while its logs are searched only up to that head: a payment
    // that went through, failed.
    const txHash = keccak256(toHex('tx:pinned'));
    chain.state.afterLatest = () => {
      chain.state.uses.push({
        authorizer: from,
        nonce: nonceOf('pinned'),
        block: head + 1n,
        txHash,
        transfer: { from, to: RECEIVER, value: 10_000n },
      });
      chain.state.head = head + 1n;
    };
    const relayer = relayerWith(chain);

    expect(await relayer.reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_exact_pinned_001'],
    });
    const reads = chain.state.calls.filter((c) => c.method === 'eth_call');
    expect(reads.map((c) => c.params[1])).toEqual([numberToHex(head)]);
    expect(ledger.getPayment('pay_exact_pinned_001')?.status).toBe('reserved');

    expect((await relayer.reconcile()).settled).toEqual(['pay_exact_pinned_001']);
    expect(ledger.getPayment('pay_exact_pinned_001')?.txHash).toBe(txHash);
  });

  // Reconcile lists the row at attempt 1; while it reads the chain, the id is failed and reserved
  // again by a retry. Its write names attempt 1, so the retry's reservation stays as it is.
  it.each([
    ['settle', 'used', timeOf(head) + 100n],
    ['fail', 'unused', timeOf(head) - 2n],
  ] as const)(
    'exact: does not %s an id reserved again while it read the chain (%s authorization)',
    async (_verb, tag, validBefore) => {
      const chain = historyChain(head);
      if (tag === 'used') {
        chain.state.uses.push({
          authorizer: from,
          nonce: nonceOf(tag),
          block: 4_950n,
          txHash: keccak256(toHex(`tx:${tag}`)),
          transfer: { from, to: RECEIVER, value: 10_000n },
        });
      }
      const id = 'pay_exact_retried_01';
      const payment = exactPayment(tag, timeOf(4_900n), validBefore);
      ledger.reserve(id, H, 'exact', payment);
      const retryIntent = keccak256(toHex('retry-intent'));
      chain.state.afterLatest = () => {
        expect(ledger.markFailed(id, { attempt: 1 })).toEqual({ kind: 'applied' });
        expect(ledger.reserve(id, retryIntent, 'exact', payment)).toMatchObject({
          kind: 'retry-after-failed',
          attempt: 2,
        });
      };

      expect(await relayerWith(chain).reconcile()).toEqual({
        settled: [],
        failed: [],
        pending: [],
      });
      expect(ledger.getPayment(id)).toMatchObject({
        status: 'reserved',
        attempt: 2,
        intentHash: retryIntent,
        txHash: null,
        receipt: null,
      });
    },
  );

  it('leaves rows not yet stale, and rows it cannot read, as they are', async () => {
    const chain = historyChain(head);
    ledger.reserve('pay_exact_no_payment', H, 'exact');
    ledger.reserve('pay_exact_permit2_001', H, 'exact', {
      accepted: {
        scheme: 'exact',
        network: NETWORK,
        amount: '10000',
        asset: ADDR.USDC,
        payTo: RECEIVER,
      },
      payload: { signature: '0x', permit2Authorization: {} },
    });
    ledger.reserve('pay_exact_expired_01', H, 'exact', exactPayment('expired', 0n, 1n));

    const now = relayerWith(chain, { clock: () => Date.now() });
    expect(await now.reconcile()).toEqual({ settled: [], failed: [], pending: [] });
    expect(ledger.getPayment('pay_exact_expired_01')?.status).toBe('reserved');

    expect(await relayerWith(chain).reconcile()).toEqual({
      settled: [],
      failed: ['pay_exact_expired_01'],
      pending: [],
    });
    expect(ledger.getPayment('pay_exact_no_payment')?.status).toBe('reserved');
    expect(ledger.getPayment('pay_exact_permit2_001')?.status).toBe('reserved');
    expect(chain.state.calls.some((c) => c.method === 'eth_getLogs')).toBe(false);
  });

  it('agentpay-swap: still settles a stranded relay once it is mined to the receiver', async () => {
    const chain = fakeChain({ mine: () => 'pending' });
    const relayer = relayerOn(chain, { receiptTimeoutMs: 60, clock: later });
    const { payment, wire } = await signedPayment({ payer, paymentId: 'pay_swap_stranded_01' });
    expect(await relayer.pay(wire).catch((e: unknown) => (e as SettlementError).final)).toBe(false);
    chain.minePending();

    expect(await relayer.reconcile()).toEqual({
      settled: [payment.paymentId],
      failed: [],
      pending: [],
    });
    expect(relayer.receiptOf(payment.paymentId)?.received).toBe(1_000_000n);
  });

  describe('batch-settlement', () => {
    const channelA = keccak256(toHex('channel:a'));
    const channelB = keccak256(toHex('channel:b'));
    const channelC = keccak256(toHex('channel:c'));

    const channelConfig: Channel['channelConfig'] = {
      payer: from,
      payerAuthorizer: ZERO_ADDRESS,
      receiver: RECEIVER,
      receiverAuthorizer: EXECUTOR,
      token: ADDR.USDC,
      withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
      salt: `0x${'00'.repeat(32)}`,
    };

    function batchPayment(channelId: Hex, maxClaimableAmount: bigint): ReservedPayment {
      return {
        accepted: {
          scheme: 'batch-settlement',
          network: NETWORK,
          amount: '1000',
          asset: ADDR.USDC,
          payTo: RECEIVER,
        },
        payload: {
          type: 'voucher',
          channelConfig,
          voucher: {
            channelId,
            maxClaimableAmount: maxClaimableAmount.toString(),
            signature: `0x${'33'.repeat(65)}`,
          },
        },
      };
    }

    it('settles a voucher the stored or the claimed charge covers, and fails one neither does', async () => {
      const chain = historyChain(head);
      chain.state.claimed.set(channelB, 21_000n);
      ledger.reserve(
        'pay_batch_stored_001',
        H,
        'batch-settlement',
        batchPayment(channelA, 21_000n),
      );
      ledger.reserve(
        'pay_batch_claimed_01',
        H,
        'batch-settlement',
        batchPayment(channelB, 21_000n),
      );
      ledger.reserve(
        'pay_batch_short_0001',
        H,
        'batch-settlement',
        batchPayment(channelC, 21_000n),
      );
      const relayer = relayerWith(chain, {
        channels: channelsOf({ [channelA]: 21_000n, [channelB]: 20_000n, [channelC]: 20_000n }),
      });

      const result = await relayer.reconcile();
      expect(result.settled.sort()).toEqual(['pay_batch_claimed_01', 'pay_batch_stored_001']);
      expect(result.failed).toEqual(['pay_batch_short_0001']);
      expect(ledger.getPayment('pay_batch_stored_001')).toMatchObject({
        status: 'settled',
        txHash: null,
        receipt: { success: true, transaction: '', network: NETWORK, payer: from, amount: '1000' },
      });
      expect(ledger.getPayment('pay_batch_short_0001')?.status).toBe('failed');
      // The stored charge answered for channel A: the chain was read for B and C only.
      expect(chain.state.calls.filter((c) => c.method === 'eth_call')).toHaveLength(2);
    });

    it('keeps a voucher pending while a request holds its channel', async () => {
      const chain = historyChain(head);
      ledger.reserve(
        'pay_batch_held_00001',
        H,
        'batch-settlement',
        batchPayment(channelA, 21_000n),
      );
      const held = relayerWith(chain, { channels: channelsOf({}, [channelA]) });
      expect(await held.reconcile()).toEqual({
        settled: [],
        failed: [],
        pending: ['pay_batch_held_00001'],
      });
      expect(ledger.getPayment('pay_batch_held_00001')?.status).toBe('reserved');
    });

    it("reads x402's channel files beside the ledger by default", async () => {
      const chain = historyChain(head);
      const storage = new FileChannelStorage({ directory: join(dataDir, CHANNELS_DIR) });
      await storage.updateChannel(channelA, () => ({
        channelId: channelA,
        channelConfig,
        chargedCumulativeAmount: '21000',
        signedMaxClaimable: '21000',
        signature: `0x${'33'.repeat(65)}`,
        totalClaimed: '0',
        balance: '1000000',
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      }));
      ledger.reserve(
        'pay_batch_on_disk_01',
        H,
        'batch-settlement',
        batchPayment(channelA, 21_000n),
      );
      ledger.reserve('pay_batch_not_disk_1', H, 'batch-settlement', batchPayment(channelB, 1_000n));

      const result = await relayerWith(chain).reconcile();
      expect(result).toEqual({
        settled: ['pay_batch_on_disk_01'],
        failed: ['pay_batch_not_disk_1'],
        pending: [],
      });
    });
  });
});

describe('Relayer.pay: relay mode (a third-party receiver, for the fee)', () => {
  const THIRD = testAccount('third').address;
  const FEE_TO = testAccount('fee').address;
  const SCHEDULE = { bps: 25, minAmount: 0n, to: FEE_TO };
  const GAS_USDC = 3_100n;
  const relay: RelayMode = { fee: SCHEDULE, gasUsdc: async () => GAS_USDC };
  const fee = { to: FEE_TO, amount: feeFor(1_000_000n, SCHEDULE, GAS_USDC) };

  /** signedPayment with its fee compiled into the calls, as the SDK signs it. */
  async function relayedPayment(spec: PaymentSpec & { fee: Fee }) {
    const { fee: owed, ...rest } = spec;
    const { payment } = await signedPayment(rest);
    const intent = {
      ...payment.intent,
      fee: owed,
      sellAmountMax: payment.intent.sellAmountMax + owed.amount,
    };
    const batch = {
      ...payment.batch,
      batchedCall: { calls: compileCalls(intent, payment.route), revertOnFailure: true as const },
    };
    const signature = wrapSignature(
      await spec.payer.signTypedData(caliburTypedData(spec.payer.address, batch) as never),
    );
    const relayed: SignedPayment = { ...payment, intent, batch, signature };
    return { payment: relayed, wire: toWire(SignedPaymentSchema, relayed) };
  }

  it('settles once the receiver got buyAmount and the fee wallet the fee, and reserves its payTo', async () => {
    const chain = fakeChain();
    const relayer = relayerOn(chain, { relay });
    const { payment, wire } = await relayedPayment({ payer, receiver: THIRD, fee });

    const receipt = await relayer.pay(wire);

    expect(receipt.received).toBe(1_000_000n);
    expect(chain.state.sent).toHaveLength(1);
    expect(chain.state.sent[0]?.tx.to?.toLowerCase()).toBe(payer.address.toLowerCase());
    expect(usdcTransfersOf(chain.state.sent[0] as SentTx)).toEqual([
      expect.objectContaining({ to: THIRD, value: 1_000_000n }),
      expect.objectContaining({ to: FEE_TO, value: fee.amount }),
    ]);
    const row = ledger.getPayment(payment.paymentId);
    expect(row).toMatchObject({ status: 'settled' });
    expect(row?.payment?.accepted).toMatchObject({ payTo: THIRD, amount: '1000000' });
  });

  it('fails with FEE_MISMATCH when the fee wallet got anything but fee.amount', async () => {
    const chain = fakeChain({
      mine: (sent) => ({
        status: 'success',
        transfers: usdcTransfersOf(sent).map((t) =>
          isAddressEqual(t.to, FEE_TO) ? { ...t, value: t.value - 1n } : t,
        ),
      }),
    });
    const relayer = relayerOn(chain, { relay });
    const { payment, wire } = await relayedPayment({ payer, receiver: THIRD, fee });
    expect(await codeOf(relayer.pay(wire))).toBe(ErrorCode.FEE_MISMATCH);
    expect(ledger.getPayment(payment.paymentId)?.status).toBe('failed');
    expect(ledger.relaysOf(payment.paymentId)[0]?.status).toBe('mined');
  });

  it('refuses a third-party receiver with relay mode off, and on the 402 path (an amount), unbroadcast', async () => {
    const off = fakeChain();
    const { wire } = await relayedPayment({ payer, receiver: THIRD, fee });
    expect(await codeOf(relayerOn(off).pay(wire))).toBe(ErrorCode.EXECUTOR_NOT_PAYEE);
    expect(off.state.sent).toEqual([]);

    const on = fakeChain();
    const relayer = relayerOn(on, { relay });
    expect(await codeOf(relayer.verify(wire, { amount: 1_000_000n }))).toBe(
      ErrorCode.EXECUTOR_NOT_PAYEE,
    );
    expect(on.state.sent).toEqual([]);
  });

  it('reconcile settles a stranded relayed payment by the receiver it was reserved with', async () => {
    const chain = fakeChain({ mine: () => 'pending' });
    const relayer = relayerOn(chain, {
      relay,
      receiptTimeoutMs: 60,
      clock: () => Date.now() + 10_000,
    });
    const { payment, wire } = await relayedPayment({
      payer,
      receiver: THIRD,
      fee,
      paymentId: 'pay_relay_stranded_1',
    });
    expect(await relayer.pay(wire).catch((e: unknown) => (e as SettlementError).final)).toBe(false);
    chain.minePending();

    expect(await relayer.reconcile()).toEqual({
      settled: [payment.paymentId],
      failed: [],
      pending: [],
    });
    expect(relayer.receiptOf(payment.paymentId)?.received).toBe(1_000_000n);
  });
});
