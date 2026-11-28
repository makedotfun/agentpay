import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RelayReceipt, Wire } from '@agentpay/core';
import type { Address } from 'viem';

// @x402/extensions 2.32.0 payment-identifier: 16..128 chars, which also makes it a safe file name.
const PAYMENT_ID = /^[a-zA-Z0-9_-]{16,128}$/;

/** One payment as the payer holds it between the first POST and the receipt. */
export interface StoredPayment {
  paymentId: string;
  /** The payee's absolute pay endpoint the body is POSTed to. */
  endpoint: string;
  /**
   * The exact JSON text of the SignedPayment: every retry re-sends these bytes (x402 issue
   * #4094).
   */
  body: string;
  status: 'pending' | 'settled';
  /** The RelayReceipt in its wire form, once settled. */
  receipt?: Wire<RelayReceipt>;
  /** Unix ms of the last write. */
  updatedAt: number;
}

/** Where the SDK keeps signed payments so a retry re-sends the same one, never a second signature. */
export interface PayerStore {
  get(paymentId: string): Promise<StoredPayment | undefined>;
  put(record: StoredPayment): Promise<void>;
  delete(paymentId: string): Promise<void>;
}

function assertPaymentId(paymentId: string): void {
  if (!PAYMENT_ID.test(paymentId)) {
    throw new TypeError(`paymentId ${JSON.stringify(paymentId)} is not 16..128 [a-zA-Z0-9_-]`);
  }
}

/** A process-local store; records are copied in and out, so callers never share a reference. */
export class MemoryStore implements PayerStore {
  private readonly records = new Map<string, StoredPayment>();

  async get(paymentId: string): Promise<StoredPayment | undefined> {
    const record = this.records.get(paymentId);
    return record && structuredClone(record);
  }

  async put(record: StoredPayment): Promise<void> {
    assertPaymentId(record.paymentId);
    this.records.set(record.paymentId, structuredClone(record));
  }

  async delete(paymentId: string): Promise<void> {
    this.records.delete(paymentId);
  }
}

/** `$AGENTPAY_HOME`, default `~/.agentpay`. */
export function agentpayHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.AGENTPAY_HOME;
  return home !== undefined && home !== '' ? home : join(homedir(), '.agentpay');
}

export interface FileStoreOptions {
  /** The payer; its records live under `<home>/<address>/`. */
  address: Address;
  /** Default `agentpayHome()`. */
  home?: string;
}

/**
 * One JSON file per payment at `<home>/<address>/payments/<paymentId>.json` (0600). A write goes
 * to a temp file in the same directory, is fsynced, then renamed over the record, so a crash
 * leaves either the old record or the new one, never a torn file.
 */
export class FileStore implements PayerStore {
  readonly dir: string;

  constructor(options: FileStoreOptions) {
    this.dir = join(options.home ?? agentpayHome(), options.address.toLowerCase(), 'payments');
  }

  async get(paymentId: string): Promise<StoredPayment | undefined> {
    assertPaymentId(paymentId);
    let text: string;
    try {
      text = await readFile(this.fileOf(paymentId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return JSON.parse(text) as StoredPayment;
  }

  async put(record: StoredPayment): Promise<void> {
    assertPaymentId(record.paymentId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.fileOf(record.paymentId);
    const temp = join(
      this.dir,
      `.${record.paymentId}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async delete(paymentId: string): Promise<void> {
    assertPaymentId(paymentId);
    await rm(this.fileOf(paymentId), { force: true });
  }

  private fileOf(paymentId: string): string {
    return join(this.dir, `${paymentId}.json`);
  }
}
