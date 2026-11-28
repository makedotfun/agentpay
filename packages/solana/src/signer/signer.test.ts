import { createHash } from 'node:crypto';
import {
  type Address,
  assertIsFullySignedTransaction,
  createKeyPairFromPrivateKeyBytes,
  createSignableMessage,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  isMessagePartialSigner,
  isTransactionPartialSigner,
  type KeyPairSigner,
  partiallySignTransactionWithSigners,
  type SignatureBytes,
  signTransactionWithSigners,
  type Transaction,
} from '@solana/kit';
import { describe, expect, it, type Mock, vi } from 'vitest';
import { FailureAnswerSchema, failure, type RuleId } from '../contract.ts';
import {
  compileWire,
  type FixtureKeys,
  fixtureKeys,
  memoInstruction,
  X402_FIXTURE_ORIGIN,
  x402Payment,
  x402Quote,
} from '../fixtures.ts';
import type { GateDecision, QuoteContext, TextDecision } from '../gate/types.ts';
import { verify } from '../keys.ts';
import {
  createSolanaSigner,
  type MessageJudgement,
  SignerRefusal,
  type SolanaSigner,
  type TransactionJudgement,
} from '../signer.ts';

/** A fresh wallet: its seed lives only in this test's memory, behind `unseal`. */
async function freshWallet(): Promise<{ address: Address; seed: Uint8Array }> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const { publicKey } = await createKeyPairFromPrivateKeyBytes(seed, false);
  return { address: await getAddressFromPublicKey(publicKey), seed };
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const bytesOf = (transaction: Transaction): Uint8Array => Uint8Array.from(transaction.messageBytes);

function allowFor(keys: FixtureKeys, transaction: Transaction): GateDecision {
  return {
    kind: 'allow',
    rail: X402_FIXTURE_ORIGIN,
    railKind: 'x402',
    effects: { token_out: [], lamports_out: 0n, fee_payer: keys.sponsor },
    usdcOut: 1_500_000n,
    selfFeeLamports: 0n,
    messageSha256: sha256Hex(bytesOf(transaction)),
  };
}

const TEXT_ALLOW: TextDecision = {
  kind: 'allow',
  rail: 'makefun',
  text: 'entry',
  effect: 'entry',
};

interface Harness {
  keys: FixtureKeys;
  wallet: Address;
  signer: SolanaSigner;
  /** Every seed `unseal` handed out, to check each was zeroed. */
  unsealed: Uint8Array[];
  unseal: Mock<() => Promise<Uint8Array>>;
  judgeTransaction: Mock<(request: TransactionJudgement) => Promise<GateDecision>>;
  judgeMessage: Mock<(request: MessageJudgement) => Promise<TextDecision>>;
  /** An unsigned x402 payment: the sponsor pays the fee, the wallet signs as token authority. */
  payment(): Promise<{ transaction: Transaction; quote: QuoteContext }>;
}

async function harness(
  decide?: (keys: FixtureKeys, transaction: Transaction) => GateDecision,
  options: { seed?: Uint8Array } = {},
): Promise<Harness> {
  const { address: wallet, seed } = await freshWallet();
  const keys = await fixtureKeys({ wallet });
  const unsealed: Uint8Array[] = [];
  const unseal = vi.fn(async (): Promise<Uint8Array> => {
    const copy = Uint8Array.from(options.seed ?? seed);
    unsealed.push(copy);
    return copy;
  });
  const decoder = getTransactionDecoder();
  const judgeTransaction = vi.fn(async (request: TransactionJudgement): Promise<GateDecision> => {
    const transaction = decoder.decode(Buffer.from(request.wire, 'base64'));
    return (decide ?? allowFor)(keys, transaction);
  });
  const judgeMessage = vi.fn(
    async (_request: MessageJudgement): Promise<TextDecision> => TEXT_ALLOW,
  );
  const signer = createSolanaSigner({
    address: wallet,
    judge: { transaction: judgeTransaction, message: judgeMessage },
    unseal,
  });
  return {
    keys,
    wallet,
    signer,
    unsealed,
    unseal,
    judgeTransaction,
    judgeMessage,
    payment: async () => {
      const payment = await x402Payment(keys);
      return { transaction: decoder.decode(payment.bytes), quote: x402Quote(payment) };
    },
  };
}

const allZero = (bytes: Uint8Array): boolean => bytes.every((b) => b === 0);

describe('createSolanaSigner', () => {
  it('is a kit TransactionPartialSigner and MessagePartialSigner for the wallet', async () => {
    const h = await harness();
    expect(h.signer.address).toBe(h.wallet);
    expect(isTransactionPartialSigner(h.signer)).toBe(true);
    expect(isMessagePartialSigner(h.signer)).toBe(true);
    expect(Object.isFrozen(h.signer)).toBe(true);
  });

  it("fills this wallet's slot and no other through partiallySignTransactionWithSigners", async () => {
    const h = await harness();
    const { transaction } = await h.payment();
    const before = Object.keys(transaction.signatures);
    expect(before).toContain(h.wallet);
    expect(before).toContain(h.keys.sponsor);

    const signed = await partiallySignTransactionWithSigners([h.signer], transaction);

    expect(Object.keys(signed.signatures)).toEqual(before);
    expect(signed.signatures[h.keys.sponsor]).toBeNull();
    const signature = signed.signatures[h.wallet];
    expect(signature).toBeInstanceOf(Uint8Array);
    expect(await verify(h.wallet, signature as SignatureBytes, bytesOf(transaction))).toBe(true);
    expect(bytesOf(signed)).toEqual(bytesOf(transaction));

    expect(h.judgeTransaction).toHaveBeenCalledTimes(1);
    expect(h.judgeTransaction.mock.calls[0]?.[0]).toEqual({
      wire: getBase64EncodedWireTransaction(transaction),
      encoding: 'base64',
    });
    expect(h.unseal).toHaveBeenCalledTimes(1);
    expect(h.unsealed.every(allZero)).toBe(true);
  });

  it("co-signs with the sponsor's kit signer into a fully signed transaction", async () => {
    const h = await harness();
    const { transaction } = await h.payment();
    const sponsor = h.keys.signers.get(h.keys.sponsor) as KeyPairSigner;

    const signed = await signTransactionWithSigners([h.signer, sponsor], transaction);

    assertIsFullySignedTransaction(signed);
    for (const [address, signature] of Object.entries(signed.signatures)) {
      expect(await verify(address, signature as SignatureBytes, bytesOf(transaction))).toBe(true);
    }
  });

  const refusals: readonly { name: string; decision: GateDecision; exit: number }[] = [
    {
      name: 'a refusal',
      decision: { kind: 'refuse', rule: 'wallet_is_fee_payer', why: 'the wallet pays the fee' },
      exit: 4,
    },
    {
      name: 'a hold',
      decision: {
        kind: 'hold',
        rule: 'x402_origin_unlisted',
        why: 'add the origin to x402.origins in policy.json',
        intent: { counterparty: X402_FIXTURE_ORIGIN },
      },
      exit: 5,
    },
    {
      name: 'an unexplained instruction',
      decision: {
        kind: 'unexplained',
        rule: 'unexplained_instruction',
        why: 'instruction 4 is not one the rails explain',
      },
      exit: 6,
    },
    {
      name: 'an expiry',
      decision: { kind: 'expired', rule: 'expired', why: 'the blockhash is no longer valid' },
      exit: 8,
    },
  ];

  for (const { name, decision, exit } of refusals) {
    it(`throws SignerRefusal on ${name} and never calls unseal`, async () => {
      const h = await harness(() => decision);
      const { transaction } = await h.payment();

      const error = await partiallySignTransactionWithSigners([h.signer], transaction).catch(
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(SignerRefusal);
      const refusal = error as SignerRefusal;
      if (decision.kind === 'allow') throw new Error('a refusal case holds an allow');
      expect(refusal.failure).toEqual(failure(decision.rule, decision.why));
      expect(refusal.failure.exit).toBe(exit);
      expect(FailureAnswerSchema.parse(refusal.failure)).toEqual(refusal.failure);
      expect(refusal.decision).toBe(decision);
      expect(refusal.message).toBe(decision.why);
      expect(h.judgeTransaction).toHaveBeenCalledTimes(1);
      expect(h.unseal).not.toHaveBeenCalled();
    });
  }

  it('signs nothing in a call where any transaction is refused', async () => {
    const h = await harness();
    const first = await h.payment();
    const second = await h.payment();
    const refusedSha = sha256Hex(bytesOf(second.transaction));
    h.judgeTransaction.mockImplementation(async (request) => {
      const transaction = getTransactionDecoder().decode(Buffer.from(request.wire, 'base64'));
      return sha256Hex(bytesOf(transaction)) === refusedSha
        ? { kind: 'refuse', rule: 'destination_not_allowed', why: 'not a pinned destination' }
        : allowFor(h.keys, transaction);
    });

    await expect(
      h.signer.signTransactions([first.transaction, second.transaction]),
    ).rejects.toBeInstanceOf(SignerRefusal);
    expect(h.judgeTransaction).toHaveBeenCalledTimes(2);
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it('unseals once for a call of several allowed transactions', async () => {
    const h = await harness();
    const first = await h.payment();
    const second = await h.payment();

    const answers = await h.signer.signTransactions([first.transaction, second.transaction]);

    expect(answers).toHaveLength(2);
    expect(h.unseal).toHaveBeenCalledTimes(1);
    for (const [i, transaction] of [first.transaction, second.transaction].entries()) {
      const answer = answers[i] ?? {};
      expect(Object.keys(answer)).toEqual([h.wallet]);
      expect(await verify(h.wallet, answer[h.wallet] as SignatureBytes, bytesOf(transaction))).toBe(
        true,
      );
    }
    expect(h.unsealed.every(allZero)).toBe(true);
  });

  it('refuses a transaction that holds no slot for the wallet before asking the judge', async () => {
    const h = await harness();
    const compiled = compileWire({
      version: 0,
      feePayer: h.keys.sponsor,
      instructions: [memoInstruction('not yours')],
    });
    const transaction = getTransactionDecoder().decode(compiled.bytes);

    const error = await h.signer.signTransactions([transaction]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SignerRefusal);
    expect((error as SignerRefusal).failure.rule).toBe('not_a_signer' satisfies RuleId);
    expect((error as SignerRefusal).decision).toBeNull();
    expect(h.judgeTransaction).not.toHaveBeenCalled();
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it('refuses an allow made for other message bytes', async () => {
    const h = await harness((keys, transaction) => ({
      ...(allowFor(keys, transaction) as Extract<GateDecision, { kind: 'allow' }>),
      messageSha256: '0'.repeat(64),
    }));
    const { transaction } = await h.payment();

    const error = await h.signer.signTransactions([transaction]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SignerRefusal);
    expect((error as SignerRefusal).failure).toMatchObject({ rule: 'internal', exit: 1 });
    expect(h.unseal).not.toHaveBeenCalled();
  });

  it("answers no signature when the unsealed key is not this wallet's, and zeroes it", async () => {
    const other = await freshWallet();
    const h = await harness(undefined, { seed: other.seed });
    const { transaction } = await h.payment();

    const error = await h.signer.signTransactions([transaction]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SignerRefusal);
    expect((error as SignerRefusal).failure).toMatchObject({ rule: 'internal', exit: 1 });
    expect(h.unseal).toHaveBeenCalledTimes(1);
    expect(h.unsealed.every(allZero)).toBe(true);
  });

  it('propagates an unseal failure and signs nothing', async () => {
    const h = await harness();
    h.unseal.mockRejectedValueOnce(new Error('locked'));
    const { transaction } = await h.payment();

    await expect(h.signer.signTransactions([transaction])).rejects.toThrow('locked');
  });

  it('stops before the judge when the call is already aborted', async () => {
    const h = await harness();
    const { transaction } = await h.payment();
    const abort = new AbortController();
    abort.abort(new Error('caller gave up'));

    await expect(
      h.signer.signTransactions([transaction], { abortSignal: abort.signal }),
    ).rejects.toThrow('caller gave up');
    expect(h.judgeTransaction).not.toHaveBeenCalled();
    expect(h.unseal).not.toHaveBeenCalled();
  });
});

describe('signer.bound', () => {
  it('hands the bound x402 quote to the judge with every transaction', async () => {
    const h = await harness();
    const { transaction, quote } = await h.payment();
    const bound = h.signer.bound(quote);
    expect(bound.address).toBe(h.wallet);
    expect(isTransactionPartialSigner(bound)).toBe(true);

    const signed = await partiallySignTransactionWithSigners([bound], transaction);

    expect(h.judgeTransaction).toHaveBeenCalledTimes(1);
    expect(h.judgeTransaction.mock.calls[0]?.[0]).toEqual({
      wire: getBase64EncodedWireTransaction(transaction),
      encoding: 'base64',
      quote,
    });
    expect(signed.signatures[h.wallet]).toBeInstanceOf(Uint8Array);
  });

  it('leaves the unbound signer unbound, and a rebinding replaces the quote', async () => {
    const h = await harness();
    const { transaction, quote } = await h.payment();
    const send: QuoteContext = {
      kind: 'send',
      to: h.keys.payee,
      mint: h.keys.mint,
      amount: 1_000_000n,
    };

    await h.signer.signTransactions([transaction]);
    await h.signer.bound(quote).bound(send).signTransactions([transaction]);

    const requests = h.judgeTransaction.mock.calls.map(([request]) => request);
    expect(requests[0]).not.toHaveProperty('quote');
    expect(requests[1]?.quote).toEqual(send);
  });

  it('refuses a payment the judge finds unlike the bound quote, before any unseal', async () => {
    const h = await harness();
    const { transaction, quote } = await h.payment();
    h.judgeTransaction.mockImplementation(async (request) =>
      request.quote?.kind === 'x402' && request.quote.requirement.amount === '1500000'
        ? { kind: 'refuse', rule: 'assertion_mismatch', why: 'the legs differ from the quote' }
        : allowFor(h.keys, transaction),
    );

    await expect(
      partiallySignTransactionWithSigners([h.signer.bound(quote)], transaction),
    ).rejects.toMatchObject({ failure: { rule: 'assertion_mismatch', exit: 4 } });
    expect(h.unseal).not.toHaveBeenCalled();
  });
});

describe('signMessages', () => {
  it("signs the exact bytes the judge allowed, in this wallet's slot only", async () => {
    const h = await harness();
    const text = 'make.fun entry v1\nWallet: self';
    const message = createSignableMessage(text);

    const [answer] = await h.signer.signMessages([message]);

    expect(Object.keys(answer ?? {})).toEqual([h.wallet]);
    const signature = answer?.[h.wallet] as SignatureBytes;
    expect(await verify(h.wallet, signature, new TextEncoder().encode(text))).toBe(true);
    expect(h.judgeMessage).toHaveBeenCalledTimes(1);
    expect(h.judgeMessage.mock.calls[0]?.[0].bytes).toEqual(message.content);
    expect(h.unsealed.every(allZero)).toBe(true);
  });

  const textRefusals: readonly TextDecision[] = [
    { kind: 'usage', rule: 'trailing_newline', why: 'the text ends in a newline' },
    { kind: 'refuse', rule: 'text_field', why: 'a field is not the pinned one' },
    {
      kind: 'hold',
      rule: 'control_text',
      why: 'add the address to payout_wallets in policy.json',
      intent: { counterparty: 'self' },
    },
    { kind: 'unexplained', rule: 'text_unrecognised', why: 'no pinned text matches' },
  ];

  for (const decision of textRefusals) {
    it(`throws SignerRefusal on a text ${decision.kind} and never calls unseal`, async () => {
      const h = await harness();
      h.judgeMessage.mockResolvedValue(decision);

      const error = await h.signer
        .signMessages([createSignableMessage('anything\n')])
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SignerRefusal);
      if (decision.kind === 'allow') throw new Error('a refusal case holds an allow');
      expect((error as SignerRefusal).failure).toEqual(failure(decision.rule, decision.why));
      expect((error as SignerRefusal).decision).toBe(decision);
      expect(h.unseal).not.toHaveBeenCalled();
    });
  }
});
