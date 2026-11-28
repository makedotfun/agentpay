import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Address,
  CallExecutionError,
  encodeErrorResult,
  type Hash,
  type Hex,
  parseAbi,
  RawContractError,
  type TransactionReceipt,
  toFunctionSelector,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodeRevert,
  KNOWN_ERRORS,
  type LogTxOptions,
  logTx,
  logTxError,
  readTxLog,
  revertDataOf,
  sendLogged,
  TXS_FILE,
} from './txlog.ts';

const HASH: Hash = `0x${'ab'.repeat(32)}`;
const FROM: Address = '0x1111111111111111111111111111111111111111';
const TO: Address = '0x2222222222222222222222222222222222222222';

function receipt(status: 'success' | 'reverted'): TransactionReceipt {
  return {
    transactionHash: HASH,
    from: FROM,
    to: TO,
    status,
    blockNumber: 53_746_405n,
    gasUsed: 51_000n,
    effectiveGasPrice: 1_000_000n,
    type: 'eip7702',
  } as TransactionReceipt;
}

function client(opts: { status: 'success' | 'reverted'; trace?: Hex | 'throws'; replay?: Hex }) {
  const methods: string[] = [];
  return {
    methods,
    client: {
      waitForTransactionReceipt: async () => receipt(opts.status),
      request: async ({ method }: { method: string }) => {
        methods.push(method);
        if (opts.trace === 'throws') throw new Error('method not found');
        return { output: opts.trace };
      },
      getTransaction: async () => ({ from: FROM, to: TO, input: '0x', value: 0n, gas: 100_000n }),
      call: async () => {
        methods.push('eth_call');
        throw new CallExecutionError(new RawContractError({ data: opts.replay ?? '0x' }), {});
      },
    } as unknown as LogTxOptions['client'],
  };
}

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'agentpay-txlog-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

describe('decodeRevert', () => {
  it("names Calibur's InvalidNonce() 0x756688fe, the revert the fork proof's replay got", () => {
    expect(decodeRevert('0x756688fe')).toEqual({
      selector: '0x756688fe',
      name: 'InvalidNonce',
      args: [],
      data: '0x756688fe',
    });
  });

  it('decodes Error(string), Panic(uint256) and errors with args', () => {
    const err = encodeErrorResult({
      abi: parseAbi(['error Error(string)']),
      errorName: 'Error',
      args: ['ERC20: transfer amount exceeds balance'],
    });
    expect(decodeRevert(err)).toMatchObject({
      selector: '0x08c379a0',
      name: 'Error',
      args: ['ERC20: transfer amount exceeds balance'],
    });
    const panic = encodeErrorResult({
      abi: parseAbi(['error Panic(uint256)']),
      errorName: 'Panic',
      args: [0x11n],
    });
    expect(decodeRevert(panic)).toMatchObject({
      selector: '0x4e487b71',
      name: 'Panic',
      args: ['17'],
    });
    const allowance = encodeErrorResult({
      abi: KNOWN_ERRORS,
      errorName: 'InsufficientAllowance',
      args: [5n],
    });
    expect(decodeRevert(allowance)).toMatchObject({ name: 'InsufficientAllowance', args: ['5'] });
  });

  it("names x402BatchSettlement's WithdrawDelayNotElapsed() 0xf3965827, inside Calibur's CallFailed too", () => {
    expect(toFunctionSelector('WithdrawDelayNotElapsed()')).toBe('0xf3965827');
    expect(decodeRevert('0xf3965827')).toEqual({
      selector: '0xf3965827',
      name: 'WithdrawDelayNotElapsed',
      args: [],
      data: '0xf3965827',
    });
    const wrapped = encodeErrorResult({
      abi: KNOWN_ERRORS,
      errorName: 'CallFailed',
      args: ['0xf3965827'],
    });
    const outer = decodeRevert(wrapped);
    expect(outer).toMatchObject({ name: 'CallFailed', args: ['0xf3965827'] });
    expect(decodeRevert(outer.args[0] as Hex).name).toBe('WithdrawDelayNotElapsed');
  });

  it('names every x402BatchSettlement error, and no two known errors share a selector', () => {
    for (const name of [
      'InvalidChannel',
      'ClaimExceedsBalance',
      'WithdrawalAlreadyPending',
      'WithdrawalNotPending',
      'NothingToWithdraw',
      'InvalidRefundNonce',
      'DepositCollectionFailed',
    ]) {
      const selector = toFunctionSelector(`${name}()`);
      expect(decodeRevert(selector).name).toBe(name);
    }
    const selectors = new Map<Hex, string>();
    for (const item of KNOWN_ERRORS) {
      if (item.type !== 'error') continue;
      const sig = `${item.name}(${item.inputs.map((i) => i.type).join(',')})`;
      const selector = toFunctionSelector(sig);
      expect(selectors.get(selector), `${sig} collides`).toBeUndefined();
      selectors.set(selector, sig);
    }
  });

  it('keeps an unknown selector raw, and an empty revert as 0x', () => {
    expect(decodeRevert('0xdeadbeef00')).toEqual({
      selector: '0xdeadbeef',
      name: null,
      args: [],
      data: '0xdeadbeef00',
    });
    expect(decodeRevert('0x')).toEqual({ selector: '0x', name: null, args: [], data: '0x' });
  });
});

describe('revertDataOf', () => {
  it('finds the data anywhere in a viem cause chain, or in a plain error cause', () => {
    const wrapped = new CallExecutionError(new RawContractError({ data: '0x756688fe' }), {});
    expect(revertDataOf(wrapped)).toBe('0x756688fe');
    const plain = new Error('outer', { cause: { data: { data: '0x8baa579f' } } });
    expect(revertDataOf(plain)).toBe('0x8baa579f');
    expect(revertDataOf(new Error('no data'))).toBeUndefined();
  });
});

describe('txs.json', () => {
  it('appends a mined success with gas, block and type, no revert', async () => {
    const c = client({ status: 'success' });
    await logTx({ run, client: c.client, hash: HASH, label: 'fund USDC → A' });
    await logTx({ run, client: c.client, hash: HASH, label: 'second' });
    const log = readTxLog(run);
    expect(log.map((r) => r.label)).toEqual(['fund USDC → A', 'second']);
    expect(log[0]).toMatchObject({
      hash: HASH,
      from: FROM,
      to: TO,
      status: 'success',
      block: '53746405',
      gasUsed: '51000',
      type: 'eip7702',
      revert: null,
      error: null,
    });
    expect(c.methods).toEqual([]);
  });

  it("decodes a mined revert from anvil's callTracer output", async () => {
    const c = client({ status: 'reverted', trace: '0x756688fe' });
    const r = await logTx({ run, client: c.client, hash: HASH, label: 'B execute replay' });
    expect(r.status).toBe('reverted');
    expect(readTxLog(run)[0]?.revert).toMatchObject({
      selector: '0x756688fe',
      name: 'InvalidNonce',
    });
    expect(c.methods).toEqual(['debug_traceTransaction']);
  });

  it('falls back to replaying the tx at the parent block when there is no tracer', async () => {
    const c = client({ status: 'reverted', trace: 'throws', replay: '0x8baa579f' });
    await logTx({ run, client: c.client, hash: HASH, label: 'B execute' });
    expect(readTxLog(run)[0]?.revert).toMatchObject({
      selector: '0x8baa579f',
      name: 'InvalidSignature',
    });
    expect(c.methods).toEqual(['debug_traceTransaction', 'eth_call']);
  });

  it('logs a send that failed before it had a hash as unsent, and sendLogged rethrows it', async () => {
    const failure = new CallExecutionError(new RawContractError({ data: '0x0819bdcd' }), {});
    const c = client({ status: 'success' });
    await expect(
      sendLogged(
        { run, client: c.client, label: 'B execute stale', from: FROM, to: TO },
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    logTxError({ run, label: 'rpc down', error: new Error('ECONNREFUSED') });
    const [unsent, down] = readTxLog(run);
    expect(unsent).toMatchObject({
      status: 'unsent',
      hash: null,
      from: FROM,
      to: TO,
      revert: { selector: '0x0819bdcd', name: 'SignatureExpired' },
    });
    expect(down).toMatchObject({ status: 'unsent', revert: null, error: 'ECONNREFUSED' });
    expect(TXS_FILE).toBe('txs.json');
  });
});
