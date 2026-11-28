import { type Address, BaseError, type Client, NonceTooHighError, NonceTooLowError } from 'viem';
import { getTransactionCount } from 'viem/actions';

// The executor key's nonce manager. Every payment the payee relays is a tx from the one executor
// key, so concurrent payments must never be handed the same nonce (the concurrency row: 3 payers
// x 3 parallel pays, "the relayer nonce never collides").

const NONCE_MESSAGE = /nonce too (low|high)|invalid nonce|already known|replacement transaction/i;

/** True when the node refused the tx over its nonce: the account moved under the cached count. */
export function isNonceError(error: unknown): boolean {
  if (error instanceof BaseError) {
    const hit = error.walk((e) => e instanceof NonceTooLowError || e instanceof NonceTooHighError);
    if (hit !== null) return true;
  }
  return error instanceof Error && NONCE_MESSAGE.test(error.message);
}

export interface NonceManagerOptions {
  client: Client;
  /** The executor address whose nonces are handed out. */
  address: Address;
}

/**
 * A serialized nonce manager: one assignment is in flight at a time, from reading the next nonce
 * to the node accepting the tx. The next nonce is cached after the first chain read; a nonce
 * error re-syncs from the pending count and retries once, and any other failure drops the cache
 * so the next assignment re-reads the chain.
 */
export class NonceManager {
  private readonly client: Client;
  private readonly address: Address;
  private next: number | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: NonceManagerOptions) {
    this.client = options.client;
    this.address = options.address;
  }

  /** Runs `send` with the next nonce once every earlier assignment has settled. */
  withNonce<T>(send: (nonce: number) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => this.assign(send));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Drops the cached nonce: the next assignment reads the chain. */
  reset(): void {
    this.next = undefined;
  }

  private async assign<T>(send: (nonce: number) => Promise<T>): Promise<T> {
    const nonce = this.next ?? (await this.sync());
    try {
      return await this.sendAt(nonce, send);
    } catch (error) {
      if (!isNonceError(error)) throw error;
    }
    return this.sendAt(await this.sync(), send);
  }

  private async sendAt<T>(nonce: number, send: (nonce: number) => Promise<T>): Promise<T> {
    try {
      const sent = await send(nonce);
      this.next = nonce + 1;
      return sent;
    } catch (error) {
      this.next = undefined;
      throw error;
    }
  }

  private sync(): Promise<number> {
    return getTransactionCount(this.client, { address: this.address, blockTag: 'pending' });
  }
}
