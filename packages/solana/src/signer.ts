import { createHash } from 'node:crypto';
import {
  type Address,
  getBase64EncodedWireTransaction,
  type MessagePartialSigner,
  type MessagePartialSignerConfig,
  type SignableMessage,
  type SignatureBytes,
  type SignatureDictionary,
  type Transaction,
  type TransactionPartialSigner,
  type TransactionPartialSignerConfig,
} from '@solana/kit';
import { type FailureAnswer, failure } from './contract.ts';
import type { GateDecision, QuoteContext, TextDecision } from './gate/types.ts';
import { signWithSeed, verify, zero } from './keys.ts';

/**
 * `@agentpay/solana/signer`: the wallet as a kit signer. Any kit client (an x402 scheme, a
 * transaction builder) can sign through it, and every signature still passes the gate first: each
 * transaction is judged on its wire, and only when every one in the call is allowed is the key
 * unsealed, once, to sign each `messageBytes` exactly as they came. The answer holds this wallet's
 * slot and no other, so kit's merge leaves every other slot as it was.
 */

/** What the judge is asked about one transaction. */
export interface TransactionJudgement {
  /** The whole wire transaction, base64, every slot as it came. */
  wire: string;
  encoding: 'base64';
  /** The x402 quote or send intent the signer was bound to (`bound`), absent when unbound. */
  quote?: QuoteContext;
}

/** What the judge is asked about one message. */
export interface MessageJudgement {
  /** The exact bytes that would be signed. */
  bytes: Uint8Array;
}

/**
 * Decides each signature before the key is touched: the wallet closes `judgeTransaction` and
 * `judgeText` over its policy, rails and reader here. A throw propagates as it is.
 */
export interface SolanaSignerJudge {
  transaction(request: TransactionJudgement): Promise<GateDecision>;
  message(request: MessageJudgement): Promise<TextDecision>;
}

export interface SolanaSignerOptions {
  /** The wallet's address: the one slot this signer fills. */
  address: Address;
  judge: SolanaSignerJudge;
  /**
   * The wallet's 32-byte Ed25519 seed, called only after every item of a call is allowed, at most
   * once a call. The signer zeroes what it returns.
   */
  unseal(): Promise<Uint8Array>;
}

/**
 * The wallet as a kit `TransactionPartialSigner` and `MessagePartialSigner`. `signTransactions`
 * takes any kit `Transaction` (a decoded wire carries neither the size brand nor a lifetime, and the
 * signer needs neither), so it is still a kit signer.
 */
export interface SolanaSigner extends TransactionPartialSigner, MessagePartialSigner {
  readonly signTransactions: (
    transactions: readonly Transaction[],
    config?: TransactionPartialSignerConfig,
  ) => Promise<readonly SignatureDictionary[]>;
  /** A signer whose judge sees `quote` with every transaction (it replaces any earlier binding). */
  readonly bound: (quote: QuoteContext) => SolanaSigner;
}

/** A decision that is not an allow. */
export type RefusedDecision =
  | Exclude<GateDecision, { kind: 'allow' }>
  | Exclude<TextDecision, { kind: 'allow' }>;

/**
 * A signature the signer did not make. `failure` is the contract's failure object (its `exit` the
 * verb's exit code); `decision` is the judge's answer, or null when the signer itself stopped (the
 * wallet holds no slot, the allow was for other bytes, the unsealed key is not this wallet's).
 */
export class SignerRefusal extends Error {
  override readonly name: string = 'SignerRefusal';
  readonly failure: FailureAnswer;
  readonly decision: RefusedDecision | null;
  constructor(answer: FailureAnswer, decision: RefusedDecision | null = null) {
    super(answer.why);
    this.failure = answer;
    this.decision = decision;
  }
}

/** The contract's failure object for a decision that is not an allow (no `approval_id` yet). */
export function failureOf(decision: RefusedDecision): FailureAnswer {
  return failure(decision.rule, decision.why);
}

/**
 * The wallet as a kit signer: `{ [address]: signature }` for each transaction or message the judge
 * allows; any refusal in a call throws `SignerRefusal` and nothing in that call is signed or
 * unsealed.
 */
export function createSolanaSigner(options: SolanaSignerOptions): SolanaSigner {
  return makeSigner(options, undefined);
}

function makeSigner(options: SolanaSignerOptions, quote: QuoteContext | undefined): SolanaSigner {
  const { address, judge } = options;

  const signTransactions = async (
    transactions: readonly Transaction[],
    config?: TransactionPartialSignerConfig,
  ): Promise<readonly SignatureDictionary[]> => {
    config?.abortSignal?.throwIfAborted();
    for (const transaction of transactions) {
      if (!Object.hasOwn(transaction.signatures, address)) {
        throw new SignerRefusal(
          failure('not_a_signer', 'the wallet is not a required signer of this transaction'),
        );
      }
    }
    // Taken before the judge runs: the copy is what is hashed and signed, whatever happens to the
    // caller's buffers meanwhile (kit types them read-only, `keys.ts` takes a plain Uint8Array).
    const messages = transactions.map((transaction) => Uint8Array.from(transaction.messageBytes));
    const requests = transactions.map(
      (transaction): TransactionJudgement => ({
        wire: getBase64EncodedWireTransaction(transaction),
        encoding: 'base64',
        ...(quote === undefined ? {} : { quote }),
      }),
    );
    const decisions = await Promise.all(requests.map((request) => judge.transaction(request)));
    decisions.forEach((decision, i) => {
      if (decision.kind !== 'allow') throw new SignerRefusal(failureOf(decision), decision);
      if (decision.messageSha256 !== sha256Hex(messages[i] as Uint8Array)) {
        throw new SignerRefusal(
          failure('internal', 'the judge allowed other message bytes than these'),
        );
      }
    });
    config?.abortSignal?.throwIfAborted();
    return signAll(options, messages);
  };

  const signMessages = async (
    messages: readonly SignableMessage[],
    config?: MessagePartialSignerConfig,
  ): Promise<readonly SignatureDictionary[]> => {
    config?.abortSignal?.throwIfAborted();
    // The bytes judged are the bytes signed: one copy, taken before the judge runs.
    const contents = messages.map((message) => Uint8Array.from(message.content));
    const decisions = await Promise.all(contents.map((bytes) => judge.message({ bytes })));
    for (const decision of decisions) {
      if (decision.kind !== 'allow') throw new SignerRefusal(failureOf(decision), decision);
    }
    config?.abortSignal?.throwIfAborted();
    return signAll(options, contents);
  };

  return Object.freeze({
    address,
    signTransactions,
    signMessages,
    bound: (next: QuoteContext): SolanaSigner => makeSigner(options, next),
  });
}

/** Unseal once, sign each byte string, check each signature is this wallet's, zero the seed. */
async function signAll(
  options: SolanaSignerOptions,
  items: readonly Uint8Array[],
): Promise<readonly SignatureDictionary[]> {
  if (items.length === 0) return [];
  const seed = await options.unseal();
  try {
    const signatures: SignatureBytes[] = [];
    for (const bytes of items) signatures.push(await signWithSeed(seed, bytes));
    for (const [i, signature] of signatures.entries()) {
      if (!(await verify(options.address, signature, items[i] as Uint8Array))) {
        throw new SignerRefusal(failure('internal', "the unsealed key is not this wallet's"));
      }
    }
    return signatures.map(
      (signature): SignatureDictionary => Object.freeze({ [options.address]: signature }),
    );
  } finally {
    zero(seed);
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
