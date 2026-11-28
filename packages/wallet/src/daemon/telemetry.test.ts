import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpEnd, OpTrace, Recorder } from '@agentpay/telemetry/api';
import type { WalletOp } from '@agentpay/telemetry/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSignerd, type Signerd } from '../daemon.ts';
import { request } from '../socket.ts';

/**
 * The signer daemon's `wallet.op`: the recorder `runSignerd` is handed goes to the
 * service it opens (the real one here, over an empty signer home), so each operation it answers is
 * one trace; a `scan` chunk is the daemon's own and is none. `close()` awaits the recorder's close
 * once the socket is gone.
 */

interface Op {
  name: WalletOp;
  ends: OpEnd[];
}

interface FakeRecorder extends Recorder {
  readonly ops: Op[];
  readonly closes: { socketGone: boolean }[];
}

function fakeRecorder(socketPath: () => string, gone: (path: string) => boolean): FakeRecorder {
  const ops: Op[] = [];
  const closes: { socketGone: boolean }[] = [];
  return {
    mode: 'on',
    invocation: '00000000-0000-4000-8000-000000000000',
    ops,
    closes,
    op(name: WalletOp): OpTrace {
      const op: Op = { name, ends: [] };
      ops.push(op);
      return {
        set() {},
        phase() {},
        rpc() {},
        end(result) {
          op.ends.push(result);
        },
      };
    },
    verb() {},
    message() {},
    tier() {},
    closeSync() {},
    async close() {
      // A sink's close takes a turn of its own: `close()` must wait for it.
      await new Promise((done) => setTimeout(done, 20));
      closes.push({ socketGone: gone(socketPath()) });
    },
  };
}

let root: string;
const daemons: Signerd[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-signerd-tel-'));
  mkdirSync(join(root, 'signer'));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

async function start(telemetry: Recorder | undefined): Promise<Signerd> {
  const daemon = await runSignerd({
    home: join(root, 'signer'),
    socketPath: join(root, 's.sock'),
    env: { AGENTPAY_UNLOCK: 'file', HOME: root },
    userHome: root,
    stderr: () => {},
    ...(telemetry === undefined ? {} : { telemetry }),
  });
  daemons.push(daemon);
  return daemon;
}

const socketGone = (path: string): boolean => {
  try {
    return !lstatSync(path).isSocket();
  } catch {
    return true;
  }
};

describe('runSignerd with telemetry', () => {
  it('ends one wallet.op trace for a signTransaction over the socket', async () => {
    const recorder = fakeRecorder(() => join(root, 's.sock'), socketGone);
    const daemon = await start(recorder);
    const answer = (await request(daemon.socketPath, 'signTransaction', {
      transaction: 'AQID',
      chain: 'solana',
    })) as { ok: boolean; exit?: number; rule?: string };
    expect(answer.ok).toBe(false);
    expect(recorder.ops.map((op) => op.name)).toEqual(['sign_transaction']);
    const [op] = recorder.ops;
    expect(op?.ends).toHaveLength(1);
    expect(op?.ends[0]?.exit).toBe(answer.exit);
  });

  it('ends no trace for a scan chunk', async () => {
    const recorder = fakeRecorder(() => join(root, 's.sock'), socketGone);
    const daemon = await start(recorder);
    const answer = await request(daemon.socketPath, 'scan', {
      bytes: Buffer.from('nothing held here').toString('base64'),
      atStart: true,
      atEnd: true,
    });
    expect(answer).toMatchObject({ ok: true, hits: [] });
    expect(recorder.ops).toEqual([]);
  });

  it('answers a refused method with no trace, and the same line without a recorder', async () => {
    const recorder = fakeRecorder(() => join(root, 's.sock'), socketGone);
    const traced = await start(recorder);
    const withRecorder = await request(traced.socketPath, 'signTransaction', {
      transaction: 'AQID',
      chain: 'solana',
    });
    const refused = await request(traced.socketPath, 'walletImport', {});
    await traced.close();
    daemons.splice(0);
    const plain = await start(undefined);
    const without = await request(plain.socketPath, 'signTransaction', {
      transaction: 'AQID',
      chain: 'solana',
    });
    expect(withRecorder).toEqual(without);
    expect(refused).toMatchObject({ ok: false, rule: 'usage' });
    expect(recorder.ops.map((op) => op.name)).toEqual(['sign_transaction']);
  });

  it("close() awaits the recorder's close, after the socket is gone", async () => {
    const recorder = fakeRecorder(() => join(root, 's.sock'), socketGone);
    const daemon = await start(recorder);
    await daemon.close();
    daemons.splice(0);
    expect(recorder.closes).toEqual([{ socketGone: true }]);
  });

  it('closes when the recorder rejects its close', async () => {
    const recorder = fakeRecorder(() => join(root, 's.sock'), socketGone);
    const failing: Recorder = {
      ...recorder,
      close: () => Promise.reject(new Error('sink gone')),
    };
    const daemon = await start(failing);
    await expect(daemon.close()).resolves.toBeUndefined();
    daemons.splice(0);
  });
});
