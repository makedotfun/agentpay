// Negative pay surface, its rows: N1 replay, N2 withheld past the deadline, N4 a
// foreign 7702 delegation, N5 chainId 0, N6 a lost response (a: agentpay-swap, b: exact), N7 the
// wrong executor, and concurrency. Each row is its own test under an evm_snapshot / evm_revert, so
// a failing row names itself and leaves the next one a clean fork. A row starts its own payee B
// (and relayer C) inside its snapshot and stops them before the revert: a process that outlived
// the revert would hold relay nonces and ledger rows of blocks that no longer exist. Custody is
// checked over every block a row mined, before its revert.
//
// Reverts are asserted by selector value: Calibur's InvalidNonce() 0x756688fe, Unauthorized()
// 0x82b42900 and its deadline error SignatureExpired() 0x0819bdcd (looked up from the name and
// recorded in negative-pay.json). The UR's TransactionDeadlinePassed() 0x5bf6f916 is pinned too,
// but N2 cannot reach it: the batch deadline is the UR deadline, and Calibur checks it first.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ADDR,
  type Authorization7702,
  appDataOf,
  BASE,
  CALIBUR_ABI,
  caliburNonce,
  caliburTypedData,
  encodeCaliburExecute,
  fromWire,
  laneOf,
  type PayIntent,
  type RelayReceipt,
  ROOT_KEY_HASH,
  type SignedBatchedCall,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
  wrapSignature,
} from '@agentpay/core';
import { type Ledger, openLedger } from '@agentpay/serve';
import {
  type Address,
  createWalletClient,
  erc20Abi,
  getAddress,
  type Hash,
  type Hex,
  http,
  isAddressEqual,
  type LocalAccount,
  parseAbi,
  parseEther,
  toFunctionSelector,
} from 'viem';
import { mnemonicToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { compileCalls } from '../../../sdk/src/compile.ts';
import { ensureDelegation } from '../../../sdk/src/delegate.ts';
import { createAgentpayFetch } from '../../../sdk/src/fetch.ts';
import { newPaymentId, pay, VALID_FOR_SECONDS } from '../../../sdk/src/pay.ts';
import { quoteExactOut } from '../../../sdk/src/route.ts';
import { derivePaymentId, paymentIdOf } from '../../../sdk/src/schemes/common.ts';
import { fromViemAccount } from '../../../sdk/src/signers/viem.ts';
import { MemoryStore } from '../../../sdk/src/store.ts';
import {
  type Actor,
  type ActorFault,
  INVOICE_PRICE,
  invoicePath,
  type RelayerC,
  type RelayOutcome,
  startPayeeB,
  startRelayerC,
} from '../actors/index.ts';
import {
  type ForkContext,
  fundEth,
  fundUsdc,
  fundWeth,
  revert,
  snapshot,
  testClientOf,
  warp,
} from '../fixtures/fund.ts';
import { ANVIL_MNEMONIC, freshRoles, type Roles } from '../fixtures/keys.ts';
import {
  decodeRevert,
  logTx,
  type RevertInfo,
  readTxLog,
  type TxRecord,
} from '../fixtures/txlog.ts';
import { assertCustodyHeld, type CustodyReport, checkCustody } from '../invariants/custody.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';

/** X: what B charges, one payment's USDC. */
const X = INVOICE_PRICE;
/** ~10× what the most a payer pays here (5 × X in the concurrency row) costs at FORK_BLOCK. */
const PAYER_WETH = parseEther('0.1');
const TX_GAS = 2_000_000n;

const INVALID_NONCE: Hex = '0x756688fe';
const UNAUTHORIZED: Hex = '0x82b42900';
const UR_DEADLINE_PASSED: Hex = '0x5bf6f916';
/** Calibur's deadline check (`signedBatchedCall.deadline < block.timestamp`), looked up by name. */
const CALIBUR_DEADLINE_ERROR = 'SignatureExpired()';
const CALIBUR_DEADLINE = toFunctionSelector(CALIBUR_DEADLINE_ERROR);
/** What the lookup gave on the fork (Calibur 0x0000…8f00 at FORK_BLOCK): N2 reverts with it. */
const CALIBUR_DEADLINE_SEEN: Hex = '0x0819bdcd';
/**
 * B reserves the payment, then simulates it, then holds: the warp waits this long past the reserve
 * so the simulation runs on the clock before validTo and the broadcast on the clock after it.
 */
const HOLD_GRACE_MS = 3_000;

const USDC_3009_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

const run = runDir();
let fork: Fork | null = null;
let launchError: unknown = null;
try {
  fork = await forkOrSkip({ run });
} catch (error) {
  launchError = error;
}

interface RowRecord {
  ok: boolean;
  error?: string;
  txs: Record<string, Hash>;
  reverts: Record<string, RevertInfo>;
  notes: Record<string, unknown>;
  custody: CustodyReport[];
}

const record: {
  surface: 'negative-pay';
  rpcUrl: string | null;
  selectors: Record<string, Hex>;
  payers: Record<string, Address>;
  rows: Record<string, RowRecord>;
} = {
  surface: 'negative-pay',
  rpcUrl: fork?.rpcUrl ?? null,
  selectors: {},
  payers: {},
  rows: {},
};

after(async () => {
  writeFileSync(join(run, 'negative-pay.json'), `${JSON.stringify(record, jsonBig, 2)}\n`);
  await fork?.stop();
});

function jsonBig(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

if (!fork) {
  test('negative-pay: the fork started', () => {
    throw launchError;
  });
} else {
  const f = fork;
  const ctx: ForkContext = { rpcUrl: f.rpcUrl, client: f.client, run };
  let roles: Roles | null = null;
  /** The concurrency row's other two payers: each A of its own fresh role set. */
  let payer2: PrivateKeyAccount | null = null;
  let payer3: PrivateKeyAccount | null = null;

  const wallSecs = (): number => Math.floor(Date.now() / 1000);
  /** The fork's clock minus the wall clock: warps (and evm_revert) move it. */
  let clockOffset = 0;
  /**
   * The SDK's `now`, the clock serve judges validTo by: the wall clock, never earlier than the
   * fork's latest block (the fork starts hours behind the wall clock; a warp moves it ahead).
   */
  const payeeNow = (): number => wallSecs() + Math.max(0, clockOffset);

  /** The fork's head, uncached: viem's 4 s block-number cache outlives an evm_revert. */
  const head = (): Promise<bigint> => f.client.getBlockNumber({ cacheTime: 0 });

  /** Mines a block and reads the fork's clock off it. */
  async function syncClock(): Promise<void> {
    await testClientOf(ctx).mine({ blocks: 1 });
    const { timestamp } = await f.client.getBlock({ blockTag: 'latest' });
    clockOffset = Number(timestamp) - wallSecs();
  }

  /** The SDK's backoff, capped: a retry-after of seconds is not what these rows test. */
  const quick = (ms: number): Promise<void> => delay(Math.min(ms, 250));

  const usdcOf = (who: Address, blockNumber?: bigint): Promise<bigint> =>
    f.client.readContract({
      address: ADDR.USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [who],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  const wethOf = (who: Address, blockNumber?: bigint): Promise<bigint> =>
    f.client.readContract({
      address: ADDR.WETH,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [who],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  const sentBy = (who: Address): Promise<number> =>
    f.client.getTransactionCount({ address: who, blockTag: 'latest' });
  const seqOf = (payer: Address, laneIndex = 0n): Promise<bigint> =>
    f.client.readContract({
      address: payer,
      abi: CALIBUR_ABI,
      functionName: 'getSeq',
      args: [laneOf(needRoles().B.address, laneIndex)],
    });

  function needRoles(): Roles {
    assert.ok(roles, 'needs the setup row');
    return roles;
  }

  /** The txs.json row of `hash`. */
  function logged(hash: Hash): TxRecord {
    const tx = readTxLog(run).find((t) => t.hash === hash);
    assert.ok(tx, `tx ${hash} is not in txs.json`);
    return tx;
  }

  /** A revert with Calibur's CallFailed(bytes) peeled off: the call's own error. */
  function innermost(revert: RevertInfo | null | undefined): RevertInfo {
    assert.ok(revert, 'the tx carries no revert data');
    if (revert.name === 'CallFailed' && typeof revert.args?.[0] === 'string') {
      return innermost(decodeRevert(revert.args[0] as Hex));
    }
    return revert;
  }

  function codeOf(error: unknown): string | undefined {
    return typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : undefined;
  }

  /** A viem account that counts what it is asked to sign. */
  function spied(account: LocalAccount): { account: LocalAccount; signed: string[] } {
    const signed: string[] = [];
    return {
      signed,
      account: {
        ...account,
        signTypedData: (async (typedData) => {
          signed.push('typedData');
          return account.signTypedData(typedData);
        }) as LocalAccount['signTypedData'],
        signAuthorization: (async (request) => {
          signed.push('authorization');
          return (account.signAuthorization as NonNullable<LocalAccount['signAuthorization']>)(
            request,
          );
        }) as LocalAccount['signAuthorization'],
      },
    };
  }

  interface Sent {
    method: string;
    path: string;
    body: string;
    /** The x402 PAYMENT-SIGNATURE header, when the request carried one. */
    paymentSignature: string | null;
    /** `lost`: the fetch threw (the connection closed before an answer). */
    status: number | 'lost';
    code?: string;
  }

  interface Hooks {
    before?: (sent: Sent) => Promise<void>;
    after?: (sent: Sent) => Promise<void>;
  }

  /**
   * A fetch for the SDK that records each request and sends it to `origin()`, the payee B the row
   * runs now (N2 restarts B on a new port), running `hooks` around it.
   */
  function payeeFetch(origin: () => string, sent: Sent[], hooks: Hooks = {}): typeof fetch {
    return async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const body =
        request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
      const entry: Sent = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        body,
        paymentSignature: request.headers.get('payment-signature'),
        status: 'lost',
      };
      sent.push(entry);
      await hooks.before?.(entry);
      const response = await fetch(new URL(entry.path, origin()), {
        method: request.method,
        headers: request.headers,
        ...(body === '' ? {} : { body }),
      });
      entry.status = response.status;
      if (!response.ok) {
        entry.code = await response
          .clone()
          .json()
          .then((b: unknown) =>
            b !== null && typeof b === 'object' && 'code' in b && typeof b.code === 'string'
              ? b.code
              : undefined,
          )
          .catch(() => undefined);
      }
      await hooks.after?.(entry);
      return response;
    };
  }

  const posts = (sent: Sent[]): Sent[] => sent.filter((s) => s.method === 'POST');
  const paymentOf = (sent: Sent): SignedPayment =>
    fromWire(SignedPaymentSchema, JSON.parse(sent.body));

  /** What a row starts inside its snapshot: stopped (and closed) before the revert. */
  class Scope {
    readonly actors: Actor[] = [];
    readonly ledgers: Ledger[] = [];
    readonly rec: RowRecord = { ok: false, txs: {}, reverts: {}, notes: {}, custody: [] };
    readonly key: string;
    constructor(key: string) {
      this.key = key;
    }

    dataDir(): string {
      const parent = join(run, 'data');
      mkdirSync(parent, { recursive: true });
      return mkdtempSync(join(parent, `negative-pay-${this.key}-`));
    }

    async startB(opts: { faults?: readonly ActorFault[]; dataDir?: string } = {}): Promise<Actor> {
      const b = await startPayeeB(run, needRoles(), {
        dataDir: opts.dataDir ?? this.dataDir(),
        ...(opts.faults ? { faults: opts.faults } : {}),
      });
      this.actors.push(b);
      return b;
    }

    async startC(): Promise<RelayerC> {
      const c = await startRelayerC(run, needRoles());
      this.actors.push(c);
      return c;
    }

    async stop(actor: Actor): Promise<void> {
      this.actors.splice(this.actors.indexOf(actor), 1);
      await actor.stop();
    }

    /** B's ledger, read beside the running B (WAL: one writer, many readers). */
    ledger(dataDir: string): Ledger {
      const ledger = openLedger({ dataDir });
      this.ledgers.push(ledger);
      return ledger;
    }

    async close(): Promise<void> {
      for (const ledger of this.ledgers.splice(0)) ledger.close();
      const stopped = await Promise.allSettled(this.actors.splice(0).map((a) => a.stop()));
      const failed = stopped.find((s) => s.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }

  /**
   * One negative row: snapshot, the body, the actors stopped, custody over the blocks it mined for
   * each of `payers`, revert. The body's failure is the row's; custody is asserted after it.
   */
  function row(
    key: string,
    name: string,
    payers: () => PrivateKeyAccount[],
    body: (scope: Scope) => Promise<void>,
  ): void {
    test(name, async () => {
      const { AUTH, TREASURY, FEE } = needRoles();
      const id = await snapshot(ctx);
      const from = (await head()) + 1n;
      const scope = new Scope(key);
      record.rows[key] = scope.rec;
      let failure: unknown = null;
      try {
        await syncClock();
        await body(scope);
      } catch (error) {
        failure = error;
      }
      try {
        await scope.close();
        const to = await head();
        // syncClock mines a block in every row: an empty window is a misread head, not a pass.
        assert.ok(to >= from, `custody window ${from}..${to} is empty`);
        for (const payer of payers()) {
          scope.rec.custody.push(
            await checkCustody({
              client: f.client,
              run,
              roles: { A: payer, AUTH, TREASURY, FEE },
              from,
              to,
            }),
          );
        }
      } finally {
        await revert(ctx, id);
      }
      if (failure !== null) {
        scope.rec.error = failure instanceof Error ? failure.message : String(failure);
        throw failure;
      }
      for (const report of scope.rec.custody) assertCustodyHeld(report);
      scope.rec.ok = true;
    });
  }

  /** The SDK's pay() to B for X, on the fork's clock. */
  function payB(
    b: Actor,
    payer: PrivateKeyAccount,
    opts: { paymentId?: string; laneIndex?: bigint; fetch?: typeof fetch; maxSends?: number } = {},
  ): Promise<RelayReceipt> {
    return pay({
      client: f.client,
      signer: fromViemAccount(payer),
      payee: b.url,
      amount: X,
      store: new MemoryStore(),
      now: payeeNow,
      sleep: quick,
      ...opts,
    });
  }

  /**
   * A SignedPayment for X to B that never went through pay() or signPayment(): quoted and compiled
   * by the SDK's parts, its batch signed by the payer's root key under the default Calibur domain,
   * as a payer that skips the SDK signs it. `authorization` is the 7702 tuple it carries (the
   * payer's own when omitted); no SDK check sees it, so a row can carry one signPayment refuses.
   * Its wire body is what the crafted rows tamper with and post.
   */
  async function craft(
    payer: LocalAccount,
    b: { executor: Address },
    authorization?: Authorization7702,
  ): Promise<{ payment: SignedPayment; wire: Record<string, unknown> }> {
    const signer = fromViemAccount(payer);
    const paymentId = newPaymentId();
    const tuple = authorization ?? (await ensureDelegation(f.client, signer));
    const quote = await quoteExactOut({
      client: f.client,
      sellToken: ADDR.WETH,
      buyToken: ADDR.USDC,
      buyAmount: X,
    });
    const intent: PayIntent = {
      v: 2,
      chainId: BASE.id,
      payer: payer.address,
      receiver: b.executor,
      buyToken: ADDR.USDC,
      buyAmount: X,
      sellToken: ADDR.WETH,
      sellAmountMax: quote.sellAmountMax,
      validTo: payeeNow() + VALID_FOR_SECONDS,
      lane: laneOf(b.executor),
      seq: 0n,
      appData: appDataOf(paymentId),
    };
    const batch: SignedBatchedCall = {
      batchedCall: { calls: compileCalls(intent, quote.route), revertOnFailure: true },
      nonce: caliburNonce(intent.lane, intent.seq),
      keyHash: ROOT_KEY_HASH,
      executor: getAddress(b.executor),
      deadline: BigInt(intent.validTo),
    };
    const signature = await signer.signTypedData(caliburTypedData(payer.address, batch));
    const payment: SignedPayment = {
      paymentId,
      intent,
      route: quote.route,
      batch,
      signature: wrapSignature(signature),
      ...(tuple ? { authorization: tuple } : {}),
    };
    return { payment, wire: toWire(SignedPaymentSchema, payment) as Record<string, unknown> };
  }

  /** POSTs a raw SignedPayment body to B's pay endpoint, as a payer that skips the SDK. */
  async function postRaw(
    b: Actor,
    body: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const known = (await (await fetch(new URL('/.well-known/agentpay.json', b.url))).json()) as {
      payEndpoint: string;
    };
    const res = await fetch(new URL(known.payEndpoint, b.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  test('setup: fresh roles and two more payers (WETH only), B and C with gas; the selectors', async () => {
    // Every key is minted before the first tx: freshRoles reads at FORK_BLOCK, which anvil serves
    // slowly (or not at all) once the head has moved past it.
    roles = await freshRoles({ run, client: f.client });
    payer2 = (await freshRoles({ run, client: f.client })).A;
    payer3 = (await freshRoles({ run, client: f.client })).A;
    const from = (await head()) + 1n;
    await fundEth(ctx, roles, 'B');
    await fundEth(ctx, roles, 'C');
    const payers = [roles.A, payer2, payer3];
    for (const p of payers) await fundWeth(ctx, p.address, PAYER_WETH);
    for (const p of payers) {
      assert.equal(await f.client.getCode({ address: p.address }), undefined, `${p.address} code`);
      assert.equal(await f.client.getBalance({ address: p.address }), 0n, `${p.address} ETH`);
      assert.equal(await usdcOf(p.address), 0n, `${p.address} USDC`);
      assert.equal(await wethOf(p.address), PAYER_WETH, `${p.address} WETH`);
    }
    record.payers = { A: roles.A.address, P2: payer2.address, P3: payer3.address };

    assert.equal(toFunctionSelector('InvalidNonce()'), INVALID_NONCE);
    assert.equal(toFunctionSelector('Unauthorized()'), UNAUTHORIZED);
    assert.equal(toFunctionSelector('TransactionDeadlinePassed()'), UR_DEADLINE_PASSED);
    assert.equal(CALIBUR_DEADLINE, CALIBUR_DEADLINE_SEEN);
    assert.equal(decodeRevert(CALIBUR_DEADLINE).name, 'SignatureExpired', 'txlog knows the error');
    record.selectors = {
      'InvalidNonce()': INVALID_NONCE,
      'Unauthorized()': UNAUTHORIZED,
      'TransactionDeadlinePassed()': UR_DEADLINE_PASSED,
      [CALIBUR_DEADLINE_ERROR]: CALIBUR_DEADLINE,
    };

    const to = await head();
    const { AUTH, TREASURY, FEE } = roles;
    for (const A of payers) {
      assertCustodyHeld(
        await checkCustody({ client: f.client, run, roles: { A, AUTH, TREASURY, FEE }, from, to }),
      );
    }
  });

  row(
    'N1',
    'N1 replay: B re-broadcasts the settled batch (InvalidNonce 0x756688fe); A re-POSTs it and gets the cached receipt, no second tx',
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const dataDir = scope.dataDir();
      const b = await scope.startB({ dataDir });
      const ledger = scope.ledger(dataDir);
      const usdcB = await usdcOf(B.address);
      const paymentId = newPaymentId();
      const sent: Sent[] = [];
      const receipt = await payB(b, A, { paymentId, fetch: payeeFetch(() => b.url, sent) });
      const [post] = posts(sent);
      assert.ok(post, 'pay() posted nothing');
      assert.equal(
        (await logTx({ run, client: f.client, hash: receipt.txHash, label: 'N1 B settles' }))
          .status,
        'success',
      );
      scope.rec.txs.settled = receipt.txHash;

      // A re-POSTs the same bytes: the ledger answers with the receipt, B sends nothing.
      const nonceB = await sentBy(B.address);
      const again = await postRaw(b, post.body);
      assert.equal(again.status, 200, `the re-POST answered ${JSON.stringify(again.json)}`);
      assert.equal(again.json.txHash, receipt.txHash, 'the re-POST is the cached receipt');
      assert.equal(again.json.paymentId, paymentId);
      assert.equal(await sentBy(B.address), nonceB, 'B broadcast on the re-POST');
      assert.equal(ledger.relaysOf(paymentId).length, 1, 'B relays the payment once');

      // B re-broadcasts the same signed batch itself: Calibur has spent the nonce.
      const payment = paymentOf(post);
      const wallet = createWalletClient({ account: B, chain: base, transport: http(f.rpcUrl) });
      const hash = await wallet.sendTransaction({
        to: payment.intent.payer,
        data: encodeCaliburExecute(payment.batch, payment.signature),
        gas: TX_GAS,
      });
      const replayed = await logTx({
        run,
        client: f.client,
        hash,
        label: 'N1 B re-broadcasts the settled batch',
      });
      assert.equal(replayed.status, 'reverted', 'the re-broadcast landed');
      const revert = innermost(logged(hash).revert);
      scope.rec.txs.rebroadcast = hash;
      scope.rec.reverts.rebroadcast = revert;
      assert.equal(revert.selector, INVALID_NONCE, `the re-broadcast reverted ${revert.name}`);
      assert.equal(revert.name, 'InvalidNonce');

      assert.equal((await usdcOf(B.address)) - usdcB, X, "B's USDC moved by X once");
    },
  );

  row(
    'N2',
    'N2 withheld past validTo: the broadcast reverts on the deadline, A is not charged, the SDK re-signs (same lane, seq, paymentId) and B is paid X once',
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const dataDir = scope.dataDir();
      const held = await scope.startB({ faults: ['hold-until-expiry'], dataDir });
      let b = held;
      const ledger = scope.ledger(dataDir);
      const usdcB = await usdcOf(B.address);
      const wethA = await wethOf(A.address);
      const paymentId = newPaymentId();
      const sent: Sent[] = [];
      const fetchB = payeeFetch(() => b.url, sent, {
        after: async (s) => {
          // serve's faults are boot-scoped: B comes back on the same ledger without the hold, a
          // payee that stopped withholding, before the SDK sends again.
          if (b !== held || s.method !== 'POST' || s.status !== 502) return;
          await scope.stop(held);
          b = await scope.startB({ dataDir });
        },
      });
      let early: string | null = null;
      const paying = payB(b, A, { paymentId, fetch: fetchB, maxSends: 10 });
      paying.then(
        () => {
          early = 'pay() returned before the hold';
        },
        (error: unknown) => {
          early = `pay() threw: ${error instanceof Error ? error.message : String(error)}`;
        },
      );

      await poll(
        () => ledger.getPayment(paymentId)?.status,
        (status) => status === 'reserved',
        { what: `B to reserve ${paymentId}`, abort: () => early },
      );
      await delay(HOLD_GRACE_MS);
      const [firstPost] = posts(sent);
      assert.ok(firstPost);
      const first = paymentOf(firstPost);
      const latest = await f.client.getBlock({ blockTag: 'latest' });
      const warped = await warp(ctx, BigInt(first.intent.validTo) - latest.timestamp + 1n);
      clockOffset = Number(warped) - wallSecs();
      assert.ok(warped > BigInt(first.intent.validTo), 'the clock passed validTo');

      const receipt = await paying;
      assert.equal(receipt.paymentId, paymentId);
      scope.rec.txs.settled = receipt.txHash;
      assert.equal(
        (
          await logTx({
            run,
            client: f.client,
            hash: receipt.txHash,
            label: 'N2 B settles the re-signed payment',
          })
        ).status,
        'success',
      );

      // The withheld broadcast: on chain, reverted on the deadline.
      const relays = ledger.relaysOf(paymentId);
      const late = relays.filter((r) => r.txHash !== receipt.txHash);
      assert.equal(late.length, 1, `relays: ${JSON.stringify(relays, jsonBig)}`);
      const lateHash = (late[0] as { txHash: Hash }).txHash;
      const lateReceipt = await logTx({
        run,
        client: f.client,
        hash: lateHash,
        label: 'N2 B broadcasts past validTo',
      });
      assert.equal(lateReceipt.status, 'reverted');
      const revert = innermost(logged(lateHash).revert);
      scope.rec.txs.late = lateHash;
      scope.rec.reverts.late = revert;
      scope.rec.notes.deadlineSelector = revert.selector;
      assert.notEqual(
        revert.selector,
        UR_DEADLINE_PASSED,
        "the UR ran past Calibur's deadline check",
      );
      assert.equal(
        revert.selector,
        CALIBUR_DEADLINE_SEEN,
        `the late broadcast reverted ${revert.name}, not Calibur's ${CALIBUR_DEADLINE_ERROR}`,
      );
      assert.equal(revert.name, 'SignatureExpired');
      const at = lateReceipt.blockNumber;
      assert.equal(await wethOf(A.address, at), await wethOf(A.address, at - 1n), "A's WETH");
      assert.equal(await usdcOf(A.address, at), await usdcOf(A.address, at - 1n), "A's USDC");

      // What the SDK saw: the 502, the resend refused on the deadline, the lookup, the re-signed post.
      scope.rec.notes.sends = sent.map(
        (s) => `${s.method} ${s.status}${s.code ? ` ${s.code}` : ''}`,
      );
      assert.deepEqual(
        posts(sent).map((s) => [s.status, s.code ?? null]),
        [
          [502, 'SETTLEMENT_FAILED'],
          [400, 'DEADLINE_PASSED'],
          [200, null],
        ],
      );
      const resigned = paymentOf(posts(sent)[2] as Sent);
      assert.equal(resigned.paymentId, paymentId);
      assert.equal(resigned.intent.lane, first.intent.lane, 'same lane');
      assert.equal(resigned.intent.seq, first.intent.seq, 'same seq');
      assert.ok(resigned.intent.validTo > first.intent.validTo, 'a later validTo');
      assert.equal(ledger.getPayment(paymentId)?.status, 'settled');

      assert.equal((await usdcOf(B.address)) - usdcB, X, "B's USDC moved by X once");
      const spent = wethA - (await wethOf(A.address));
      scope.rec.notes.spentWeth = spent;
      assert.ok(
        spent > 0n && spent <= resigned.intent.sellAmountMax,
        `A paid one swap: ${spent} WETH`,
      );
    },
  );

  row(
    'N4',
    'N4 foreign 7702: the SDK refuses FOREIGN_DELEGATION before signing; B refuses an authorization to that delegate with 400 DELEGATE_NOT_ALLOWED',
    () => [needRoles().A],
    async (scope) => {
      const { B } = needRoles();
      const dev0 = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 0 });
      const code = (await f.client.getCode({ address: dev0.address })) ?? '0x';
      assert.ok(
        code.toLowerCase().startsWith('0xef0100') && code.length === 48,
        `anvil dev key 0 ${dev0.address} carries no 7702 delegation on the fork (code ${code})`,
      );
      const delegate = getAddress(`0x${code.slice(8)}`);
      assert.ok(!isAddressEqual(delegate, ADDR.CALIBUR), 'dev key 0 is delegated to Calibur');
      scope.rec.notes.payer = dev0.address;
      scope.rec.notes.delegate = delegate;

      const dataDir = scope.dataDir();
      const b = await scope.startB({ dataDir });
      const ledger = scope.ledger(dataDir);
      const nonceB = await sentBy(B.address);

      const spy = spied(dev0);
      const sent: Sent[] = [];
      await assert.rejects(
        pay({
          client: f.client,
          signer: fromViemAccount(spy.account),
          payee: b.url,
          amount: X,
          store: new MemoryStore(),
          fetch: payeeFetch(() => b.url, sent),
          now: payeeNow,
        }),
        (error) => codeOf(error) === 'FOREIGN_DELEGATION',
      );
      assert.deepEqual(spy.signed, [], 'the SDK signed before refusing');
      assert.deepEqual(posts(sent), [], 'the SDK posted a payment');

      const nonce = await sentBy(dev0.address);
      if (!dev0.signAuthorization) throw new Error('local account cannot sign 7702 authorizations');
      const tuple = await dev0.signAuthorization({ address: delegate, chainId: BASE.id, nonce });
      const crafted = await craft(
        dev0,
        { executor: B.address },
        {
          chainId: BASE.id,
          address: delegate,
          nonce,
          yParity: tuple.yParity === 1 ? 1 : 0,
          r: tuple.r,
          s: tuple.s,
        },
      );
      const res = await postRaw(b, JSON.stringify(crafted.wire));
      scope.rec.notes.answer = res;
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.code, 'DELEGATE_NOT_ALLOWED');
      assert.equal(await sentBy(B.address), nonceB, 'B broadcast');
      assert.equal(
        ledger.getPayment(crafted.payment.paymentId),
        undefined,
        'B reserved the payment',
      );
      assert.equal(
        await f.client.getCode({ address: dev0.address }),
        code,
        "dev key 0's code moved",
      );
    },
  );

  row(
    'N5',
    'N5 chainId 0: the SDK refuses a chainId-0 authorization with CHAIN_ID_ZERO; B refuses a chainId-0 tuple with 400 CHAIN_ID_ZERO',
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const dataDir = scope.dataDir();
      const b = await scope.startB({ dataDir });
      const ledger = scope.ledger(dataDir);
      const nonceB = await sentBy(B.address);

      const spy = spied(A);
      await assert.rejects(
        fromViemAccount(spy.account).signAuthorization({
          chainId: 0,
          address: ADDR.CALIBUR,
          nonce: 0,
        }),
        (error) => codeOf(error) === 'CHAIN_ID_ZERO',
      );
      assert.deepEqual(spy.signed, [], 'the account signed a chainId-0 authorization');

      const crafted = await craft(A, { executor: B.address });
      const authorization = crafted.payment.authorization;
      assert.ok(authorization, 'A has no code: the payment carries its 7702 tuple');
      const zero = await A.signAuthorization({
        address: authorization.address,
        chainId: 0,
        nonce: authorization.nonce,
      });
      const wire = {
        ...crafted.wire,
        authorization: {
          ...(crafted.wire.authorization as Record<string, unknown>),
          chainId: 0,
          yParity: zero.yParity,
          r: zero.r,
          s: zero.s,
        },
      };
      const res = await postRaw(b, JSON.stringify(wire));
      scope.rec.notes.answer = res;
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.code, 'CHAIN_ID_ZERO');
      assert.equal(await sentBy(B.address), nonceB, 'B broadcast');
      assert.equal(
        ledger.getPayment(crafted.payment.paymentId),
        undefined,
        'B reserved the payment',
      );
      assert.equal(await f.client.getCode({ address: A.address }), undefined, 'A was delegated');
    },
  );

  row(
    'N6a',
    'N6a lost response after broadcast (agentpay-swap): the SDK re-sends, gets the cached receipt, and B is paid X once',
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const dataDir = scope.dataDir();
      const b = await scope.startB({ faults: ['drop-response-after-broadcast'], dataDir });
      const ledger = scope.ledger(dataDir);
      const usdcB = await usdcOf(B.address);
      const nonceB = await sentBy(B.address);
      const paymentId = newPaymentId();
      const sent: Sent[] = [];
      const receipt = await payB(b, A, {
        paymentId,
        fetch: payeeFetch(() => b.url, sent),
        maxSends: 20,
      });
      scope.rec.notes.sends = sent.map(
        (s) => `${s.method} ${s.status}${s.code ? ` ${s.code}` : ''}`,
      );
      const sends = posts(sent);
      assert.equal(sends[0]?.status, 'lost', 'the first answer was not dropped');
      assert.ok(sends.length >= 2, 'the SDK did not re-send');
      assert.equal(sends.at(-1)?.status, 200);
      assert.ok(
        sends.every((s) => s.body === sends[0]?.body),
        'the SDK re-signed instead of re-sending',
      );
      assert.equal(receipt.paymentId, paymentId);
      scope.rec.txs.settled = receipt.txHash;
      assert.equal(
        (
          await logTx({
            run,
            client: f.client,
            hash: receipt.txHash,
            label: 'N6a B settles (answer dropped)',
          })
        ).status,
        'success',
      );
      assert.deepEqual(
        ledger.relaysOf(paymentId).map((r) => r.txHash),
        [receipt.txHash],
        'B relays the payment once',
      );
      assert.equal((await sentBy(B.address)) - nonceB, 1, 'B sent one tx');
      assert.equal((await usdcOf(B.address)) - usdcB, X, "B's USDC moved by X once");
    },
  );

  row(
    'N6b',
    'N6b exact: re-signed with a fresh EIP-3009 nonce under the same paymentId, the second authorization is refused (409 PAYMENT_ID_CONFLICT) and never broadcast; A is charged once',
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const b = await scope.startB();
      // Two payments' worth: the second must still be affordable as exact for the SDK to pick it.
      await fundUsdc(ctx, A.address, 2n * X);
      const usdcA = await usdcOf(A.address);
      const usdcB = await usdcOf(B.address);
      const url = new URL(invoicePath('n6b'), b.url).toString();
      const paymentId = derivePaymentId(A.address, 'POST', url, 'N6b');

      const payInvoice = async (): Promise<{ res: Response; sent: Sent[] }> => {
        const sent: Sent[] = [];
        const agentFetch = createAgentpayFetch({
          client: f.client,
          signer: fromViemAccount(A),
          budget: { perCall: X, perDay: 10n * X },
          store: new MemoryStore(),
          paymentKey: () => 'N6b',
          fetch: payeeFetch(() => b.url, sent),
          sleep: quick,
        });
        return { res: await agentFetch(url, { method: 'POST' }), sent };
      };
      const exactOf = (sent: Sent[]): { nonce: Hex; paymentId: string | undefined } => {
        const header = sent.find((s) => s.paymentSignature !== null)?.paymentSignature;
        assert.ok(header, 'no payment was sent');
        const payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
          accepted: { scheme: string };
          payload: { authorization: { nonce: Hex } };
          extensions?: Record<string, unknown>;
        };
        assert.equal(payload.accepted.scheme, 'exact');
        return {
          nonce: payload.payload.authorization.nonce,
          paymentId: paymentIdOf(payload.extensions),
        };
      };

      const nonceB = await sentBy(B.address);
      const one = await payInvoice();
      assert.equal(one.res.status, 200, await one.res.clone().text());
      const first = exactOf(one.sent);
      assert.equal(first.paymentId, paymentId);
      assert.equal((await sentBy(B.address)) - nonceB, 1, 'B settled the first authorization');

      const two = await payInvoice();
      const answer = (await two.res.json()) as { code?: string };
      scope.rec.notes.second = { status: two.res.status, answer };
      assert.equal(two.res.status, 409, JSON.stringify(answer));
      assert.equal(answer.code, 'PAYMENT_ID_CONFLICT');
      const second = exactOf(two.sent);
      assert.equal(second.paymentId, paymentId, 'the second payment kept the paymentId');
      assert.notEqual(second.nonce, first.nonce, 'the second payment re-used the EIP-3009 nonce');
      scope.rec.notes.nonces = [first.nonce, second.nonce];

      const used = (nonce: Hex): Promise<boolean> =>
        f.client.readContract({
          address: ADDR.USDC,
          abi: USDC_3009_ABI,
          functionName: 'authorizationState',
          args: [A.address, nonce],
        });
      assert.equal(await used(first.nonce), true, 'the first authorization did not land');
      assert.equal(await used(second.nonce), false, 'the second authorization was broadcast');
      assert.equal((await sentBy(B.address)) - nonceB, 1, 'B sent a second tx');
      assert.equal(usdcA - (await usdcOf(A.address)), X, 'A was charged once');
      assert.equal((await usdcOf(B.address)) - usdcB, X, "B's USDC moved by X once");
    },
  );

  row(
    'N7',
    "N7 wrong executor: C submits B's signed batch and it reverts Unauthorized() 0x82b42900; B settles its own copy once",
    () => [needRoles().A],
    async (scope) => {
      const { A, B } = needRoles();
      const dataDir = scope.dataDir();
      const b = await scope.startB({ dataDir });
      const c = await scope.startC();
      const ledger = scope.ledger(dataDir);
      // A first payment delegates A: the next batch carries no 7702 tuple, so C's copy reaches
      // Calibur's executor check instead of an EOA that accepts any call.
      await payB(b, A);
      assert.notEqual(await f.client.getCode({ address: A.address }), undefined, 'A has no code');
      const usdcB = await usdcOf(B.address);

      const paymentId = newPaymentId();
      const sent: Sent[] = [];
      let stolen: RelayOutcome | null = null;
      const fetchB = payeeFetch(() => b.url, sent, {
        before: async (s) => {
          if (s.method !== 'POST' || stolen !== null) return;
          const payment = paymentOf(s);
          assert.equal(payment.authorization, undefined);
          assert.ok(isAddressEqual(payment.batch.executor, B.address), 'the batch names B');
          stolen = await c.relay(
            {
              to: payment.intent.payer,
              data: encodeCaliburExecute(payment.batch, payment.signature),
              gas: TX_GAS,
            },
            "N7 C submits B's signed batch",
          );
        },
      });
      const receipt = await payB(b, A, { paymentId, fetch: fetchB });

      const outcome = stolen as RelayOutcome | null;
      assert.ok(outcome?.sent, `C did not broadcast: ${JSON.stringify(outcome, jsonBig)}`);
      assert.equal(outcome.receipt.status, 'reverted', "C's copy landed");
      const revert = innermost(logged(outcome.hash).revert);
      scope.rec.txs.stolen = outcome.hash;
      scope.rec.reverts.stolen = revert;
      assert.equal(revert.selector, UNAUTHORIZED, `C's copy reverted ${revert.name}`);
      assert.equal(revert.name, 'Unauthorized');

      assert.equal(receipt.paymentId, paymentId);
      scope.rec.txs.settled = receipt.txHash;
      assert.equal(
        (
          await logTx({
            run,
            client: f.client,
            hash: receipt.txHash,
            label: 'N7 B settles its own copy',
          })
        ).status,
        'success',
      );
      assert.deepEqual(
        posts(sent).map((s) => s.status),
        [200],
        'B settled the first post',
      );
      assert.deepEqual(
        ledger.relaysOf(paymentId).map((r) => r.txHash),
        [receipt.txHash],
      );
      assert.equal((await usdcOf(B.address)) - usdcB, X, "B's USDC moved by X once");
    },
  );

  row(
    'concurrency',
    'concurrency: 3 payers x 3 parallel pays, then one payer on lanes 0 and 1 at once; every payment lands once, B gets the sum, B nonces never collide',
    () => [needRoles().A, payer2 as PrivateKeyAccount, payer3 as PrivateKeyAccount],
    async (scope) => {
      const { A, B } = needRoles();
      assert.ok(payer2 && payer3, 'needs the setup row');
      const dataDir = scope.dataDir();
      const b = await scope.startB({ dataDir });
      const ledger = scope.ledger(dataDir);
      const usdcB = await usdcOf(B.address);
      const nonceB = await sentBy(B.address);

      const payers = [A, payer2, payer3];
      const wave = await Promise.all(payers.flatMap((p) => [0, 1, 2].map(() => payB(b, p))));
      const lanes = await Promise.all([0n, 1n].map((laneIndex) => payB(b, A, { laneIndex })));
      const receipts = [...wave, ...lanes];

      assert.equal(new Set(receipts.map((r) => r.paymentId)).size, receipts.length, 'paymentIds');
      assert.equal(new Set(receipts.map((r) => r.txHash)).size, receipts.length, 'one tx each');
      const nonces: number[] = [];
      for (const [i, r] of receipts.entries()) {
        const rcpt = await logTx({
          run,
          client: f.client,
          hash: r.txHash,
          label: `concurrency pay ${i + 1}`,
        });
        assert.equal(rcpt.status, 'success', `pay ${i + 1} ${r.txHash}`);
        const tx = await f.client.getTransaction({ hash: r.txHash });
        assert.ok(isAddressEqual(tx.from, B.address), `pay ${i + 1} was sent by ${tx.from}`);
        nonces.push(tx.nonce);
        assert.deepEqual(
          ledger.relaysOf(r.paymentId).map((x) => x.txHash),
          [r.txHash],
          `pay ${i + 1} relays`,
        );
        assert.equal(ledger.getPayment(r.paymentId)?.status, 'settled');
        scope.rec.txs[`pay${i + 1}`] = r.txHash;
      }
      nonces.sort((x, y) => x - y);
      scope.rec.notes.nonces = nonces;
      assert.deepEqual(
        nonces,
        receipts.map((_, i) => nonceB + i),
        'B nonces collided or skipped',
      );
      assert.equal((await sentBy(B.address)) - nonceB, receipts.length, 'B sent other txs');

      const sum = receipts.reduce((s, r) => s + r.received, 0n);
      assert.equal(sum, BigInt(receipts.length) * X, 'each receipt is X');
      assert.equal((await usdcOf(B.address)) - usdcB, sum, "B's USDC moved by the sum");
      assert.equal(await seqOf(A.address, 0n), 4n, "A's lane 0 seq");
      assert.equal(await seqOf(A.address, 1n), 1n, "A's lane 1 seq");
      assert.equal(await seqOf(payer2.address), 3n, "payer 2's lane 0 seq");
      assert.equal(await seqOf(payer3.address), 3n, "payer 3's lane 0 seq");
    },
  );
}
