// One contender in ledger.test.ts's concurrency test: a worker thread with its own sqlite
// connection that waits at a shared barrier, then reserves the same payment id as every other.
import { parentPort, workerData } from 'node:worker_threads';
import type { Hex } from 'viem';
import { Ledger } from './ledger.ts';

const { dataDir, paymentId, intentHash, barrier, contenders } = workerData as {
  dataDir: string;
  paymentId: string;
  intentHash: Hex;
  barrier: SharedArrayBuffer;
  contenders: number;
};

const ledger = new Ledger({ dataDir, busyTimeoutMs: 30_000 });
const arrived = new Int32Array(barrier);
if (Atomics.add(arrived, 0, 1) + 1 === contenders) Atomics.notify(arrived, 0);
while (Atomics.load(arrived, 0) < contenders)
  Atomics.wait(arrived, 0, Atomics.load(arrived, 0), 1_000);

try {
  parentPort?.postMessage({ result: ledger.reserve(paymentId, intentHash) });
} catch (error) {
  parentPort?.postMessage({ error: String(error) });
} finally {
  ledger.close();
}
