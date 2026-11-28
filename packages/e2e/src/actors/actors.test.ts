// The three actors on a live fork. Each boots hidden under the net tripwire, answers the six-key
// health contract on 127.0.0.1 with its own receiver and executor, logs to the run dir and is in
// origin.json; the api and payee B answer their paid routes with a 402; relayer C broadcasts a
// payer-signed Calibur batch bound to C and nothing bound to anyone else; faults reach serve by
// env; stop() drains every one to exit 0. Skips with the reason when there is no fork (anvil
// 1.7.1 missing, or the upstream unreachable on a cold cache). Needs `pnpm -r build`.

import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type AddressInfo, connect, createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDR,
  caliburNonce,
  caliburTypedData,
  encodeCaliburExecute,
  ROOT_KEY_HASH,
  type SignedBatchedCall,
  wrapSignature,
} from '@agentpay/core';
import { EXIT_LANE, ensureDelegation, fromViemAccount } from '@agentpay/sdk';
import { type Address, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ForkContext, fundEth } from '../fixtures/fund.ts';
import { freshRoles, type Roles } from '../fixtures/keys.ts';
import { readTxLog } from '../fixtures/txlog.ts';
import { type Fork, forkSkipReason, startFork } from '../lib/fork.ts';
import { assertPortFree } from '../lib/net.ts';
import { isLoopbackHost, readNet } from '../lib/net-log.ts';
import { readOrigin } from '../lib/origin.ts';
import {
  type Actor,
  type ActorFault,
  INVOICE_PRICE,
  invoicePath,
  type RelayerC,
  startApi,
  startPayeeB,
  startRelayerC,
} from './index.ts';

const HEALTH_KEYS = ['block', 'chainId', 'executor', 'receiver', 'schemes', 'version'];
const ALL_SCHEMES = ['exact', 'batch-settlement', 'agentpay-swap'];
const INVALID_NONCE = '0x756688fe';

const skip = await forkSkipReason();

interface Accept {
  scheme: string;
  amount: string;
  payTo: string;
}

/** The `accepts` of a 402's PAYMENT-REQUIRED header. */
function acceptsOf(res: Response): Accept[] {
  const header = res.headers.get('payment-required');
  if (header === null) throw new Error(`no payment-required header on a ${res.status}`);
  return (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts: Accept[] })
    .accepts;
}

/** Whether a TCP connect to host:port gets through within a second. */
function dials(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * This host's LAN address, when a wildcard listener answers on it: the control that makes a
 * failed dial to an actor there mean it listens on loopback only, not that the LAN is firewalled.
 */
async function dialableLanAddress(): Promise<string | undefined> {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  if (lan === undefined) return undefined;
  const control = createServer().listen(0, '0.0.0.0');
  await once(control, 'listening');
  try {
    return (await dials(lan, (control.address() as AddressInfo).port)) ? lan : undefined;
  } finally {
    control.close();
  }
}

describe.skipIf(skip !== null)(`actors on a fork${skip ? ` (skipped: ${skip})` : ''}`, () => {
  let run: string;
  let fork: Fork;
  let ctx: ForkContext;
  let roles: Roles;
  let api: Actor;
  let payee: Actor;
  let relayer: RelayerC;

  beforeAll(async () => {
    run = mkdtempSync(join(tmpdir(), 'agentpay-actors-'));
    fork = await startFork({ run, checkContract: false });
    ctx = { rpcUrl: fork.rpcUrl, client: fork.client, run };
    roles = await freshRoles({ run, client: fork.client });
    for (const role of ['B', 'AUTH', 'C'] as const) await fundEth(ctx, roles, role);
    [api, payee, relayer] = await Promise.all([
      startApi(run, roles),
      startPayeeB(run, roles),
      startRelayerC(run, roles),
    ]);
  }, 240_000);

  afterAll(async () => {
    await Promise.allSettled([api, payee, relayer].filter(Boolean).map((a) => a.stop()));
    await fork?.stop();
    if (run) rmSync(run, { recursive: true, force: true });
  }, 60_000);

  it('each answers the six-key health with its own receiver and executor', () => {
    for (const actor of [api, payee, relayer]) {
      expect(Object.keys(actor.health).sort()).toEqual(HEALTH_KEYS);
      expect(actor.health.chainId).toBe(8453);
    }
    expect(api.health).toMatchObject({
      receiver: roles.TREASURY.address,
      executor: roles.AUTH.address,
      schemes: ALL_SCHEMES,
    });
    expect(payee.health).toMatchObject({
      receiver: roles.B.address,
      executor: roles.B.address,
      schemes: ALL_SCHEMES,
    });
    expect(relayer.health).toMatchObject({
      receiver: roles.C.address,
      executor: roles.C.address,
      schemes: [],
    });
  });

  it('records each in origin.json, listening on 127.0.0.1 only, logging to the run dir', async () => {
    const processes = readOrigin(run)?.processes ?? {};
    const lan = await dialableLanAddress();
    for (const actor of [api, payee, relayer]) {
      expect(processes[actor.name]).toMatchObject({
        origin: `http://127.0.0.1:${actor.port}`,
        port: actor.port,
        pid: actor.pid,
        log: `${actor.name}.log`,
        bind: '127.0.0.1',
      });
      expect(actor.logPath).toBe(join(run, `${actor.name}.log`));
      expect(readFileSync(actor.logPath, 'utf8')).toContain(
        `listening on http://127.0.0.1:${actor.port}`,
      );
      if (lan) expect(await dials(lan, actor.port)).toBe(false);
    }
  }, 30_000);

  it('keeps every key out of every log', () => {
    const keys = JSON.parse(readFileSync(join(run, 'keys.json'), 'utf8')) as {
      sets: { roles: Record<string, { privateKey: Hex }> }[];
    };
    const secrets = keys.sets.flatMap((s) => Object.values(s.roles).map((r) => r.privateKey));
    for (const actor of [api, payee, relayer]) {
      const log = readFileSync(actor.logPath, 'utf8').toLowerCase();
      for (const secret of secrets) expect(log).not.toContain(secret.slice(2).toLowerCase());
    }
  });

  it('the api answers GET /v1/echo with a 402 paying TREASURY 1,000 units', async () => {
    const res = await fetch(`${api.url}/v1/echo?msg=hi`);
    expect(res.status).toBe(402);
    const accepts = acceptsOf(res);
    expect(accepts.map((a) => a.scheme)).toEqual(ALL_SCHEMES);
    expect(accepts[0]).toMatchObject({ amount: '1000', payTo: roles.TREASURY.address });
  }, 30_000);

  it('payee B answers POST /v1/invoice/42 with a 402 paying B X, the swap X plus gas', async () => {
    const res = await fetch(`${payee.url}${invoicePath(42)}`, { method: 'POST' });
    expect(res.status).toBe(402);
    const accepts = acceptsOf(res);
    expect(accepts.map((a) => a.scheme)).toEqual(ALL_SCHEMES);
    const [exact, batch, swap] = accepts;
    expect(exact).toMatchObject({ amount: INVOICE_PRICE.toString(), payTo: roles.B.address });
    expect(batch).toMatchObject({ amount: INVOICE_PRICE.toString(), payTo: roles.B.address });
    expect(swap?.payTo).toBe(roles.B.address);
    expect(BigInt(swap?.amount ?? '0')).toBeGreaterThan(INVOICE_PRICE);
  }, 30_000);

  /** A's Calibur batch approving C for 0 USDC: harmless, but it executes only for `executor`. */
  async function signBatch(executor: Address, lane: bigint): Promise<{ to: Address; data: Hex }> {
    const A = roles.A.address;
    const block = await fork.client.getBlock();
    const batch: SignedBatchedCall = {
      batchedCall: {
        calls: [
          {
            to: ADDR.USDC,
            value: 0n,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [roles.C.address, 0n],
            }),
          },
        ],
        revertOnFailure: true,
      },
      nonce: caliburNonce(lane, 0n),
      keyHash: ROOT_KEY_HASH,
      executor,
      deadline: block.timestamp + 3_600n,
    };
    const signature = wrapSignature(await roles.A.signTypedData(caliburTypedData(A, batch)));
    return { to: A, data: encodeCaliburExecute(batch, signature) };
  }

  it('relayer C broadcasts a payer-signed batch with executor = C, delegating A, on its own gas', async () => {
    const A = roles.A.address;
    const authorization = await ensureDelegation(fork.client, fromViemAccount(roles.A));
    expect(authorization).toBeDefined();
    const signed = await signBatch(roles.C.address, EXIT_LANE);

    const sent = await relayer.relay({ ...signed, authorization }, 'C relays A batch (executor C)');
    if (!sent.sent) throw new Error(`C did not send: ${sent.detail}`);
    expect(sent.receipt.status).toBe('success');
    expect(sent.receipt.from.toLowerCase()).toBe(roles.C.address.toLowerCase());
    expect(sent.receipt.type).toBe('eip7702');
    expect((await fork.client.getCode({ address: A }))?.toLowerCase()).toBe(
      `0xef0100${ADDR.CALIBUR.slice(2)}`.toLowerCase(),
    );
    expect(await fork.client.getBalance({ address: A })).toBe(0n);
    expect(readTxLog(run).find((tx) => tx.hash === sent.hash)).toMatchObject({
      label: 'C relays A batch (executor C)',
      status: 'success',
    });

    // The same batch again: Calibur's nonce is spent. Simulated, nothing goes out ...
    const replay = await relayer.relay(signed, 'C replays A batch');
    expect(replay.sent).toBe(false);
    expect(replay.sent ? null : replay.revert?.selector).toBe(INVALID_NONCE);
    // ... and with a gas limit it lands and reverts, its revert decoded in txs.json.
    const forced = await relayer.relay({ ...signed, gas: 300_000n }, 'C force-replays A batch');
    if (!forced.sent) throw new Error(`C did not send: ${forced.detail}`);
    expect(forced.receipt.status).toBe('reverted');
    expect(readTxLog(run).find((tx) => tx.hash === forced.hash)?.revert).toMatchObject({
      selector: INVALID_NONCE,
      name: 'InvalidNonce',
    });
  }, 60_000);

  it('relayer C cannot submit a batch A bound to another executor', async () => {
    const forB = await signBatch(roles.B.address, EXIT_LANE + 1n);
    const outcome = await relayer.relay(forB, 'C submits A batch bound to B');
    expect(outcome.sent).toBe(false);
    expect(outcome.sent ? null : outcome.revert?.name).toBe('Unauthorized');
  }, 60_000);

  it('hands faults to serve by env: an unknown hook refuses to boot, a known one boots', async () => {
    const dataDir = join(run, 'data', 'faulty-payee-b');
    await expect(
      startPayeeB(run, roles, { dataDir, faults: ['no-such-fault' as ActorFault] }),
    ).rejects.toThrow(
      /payee-b exited: \[payee-b\] refusing to boot: unknown fault hooks \[no-such-fault\]/,
    );
    const faulty = await startPayeeB(run, roles, {
      dataDir,
      faults: ['drop-response-after-broadcast'],
    });
    try {
      expect(faulty.health.receiver).toBe(roles.B.address);
    } finally {
      await faulty.stop();
    }
    // origin.json now names the faulty one; the next launch records itself again
    expect(readOrigin(run)?.processes['payee-b']?.port).toBe(faulty.port);
  }, 120_000);

  it('stop() drains each to exit 0 and frees its port; every host they reached is loopback', async () => {
    for (const actor of [api, payee, relayer]) {
      const result = await actor.stop();
      expect(result).toEqual({ graceful: true, killed: [] });
      expect(actor.process.exitInfo()).toEqual({ code: 0, signal: null });
      await assertPortFree(actor.port);
    }
    const net = readNet(run);
    expect(net.refused).toEqual([]);
    expect(net.hosts).toContain('127.0.0.1');
    expect(net.hosts.every(isLoopbackHost)).toBe(true);
  }, 120_000);
});
