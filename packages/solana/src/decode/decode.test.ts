import { createHash } from 'node:crypto';
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase58Decoder,
  getBase58Encoder,
  getTransactionEncoder,
  type Instruction,
  type Nonce,
  pipe,
  type SignatureBytes,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLifetimeUsingDurableNonce,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type TransactionMessageWithLifetime,
} from '@solana/kit';
import { getSetComputeUnitLimitInstruction } from '@solana-program/compute-budget';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getTransferSolInstruction } from '@solana-program/system';
import { getTransferCheckedInstruction } from '@solana-program/token';
import { describe, expect, it } from 'vitest';
import type { WireEncoding } from '../contract.ts';
import type { ChainReader } from '../gate/types.ts';
import { resolveLookups } from './lookups.ts';
import type { DecodedTransaction } from './types.ts';
import {
  classifyInstructions,
  DecodeError,
  decodeWire,
  decodeWireBytes,
  fillSignature,
  looksLikeTransaction,
} from './wire.ts';

type Version = 'legacy' | 0 | 1;
const VERSIONS: readonly Version[] = ['legacy', 0, 1];
const ENCODINGS: readonly WireEncoding[] = ['base64', 'base58'];

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

function randomSignature(): SignatureBytes {
  return crypto.getRandomValues(new Uint8Array(64)) as SignatureBytes;
}

const blockhash = randomAddress() as string as Blockhash;

type Message = TransactionMessage & TransactionMessageWithFeePayer & TransactionMessageWithLifetime;

const lifetime = { blockhash, lastValidBlockHeight: 1n };

function messageV0(feePayer: Address, instructions: readonly Instruction[]) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

function message(
  version: Version,
  feePayer: Address,
  instructions: readonly Instruction[],
): Message {
  if (version === 0) return messageV0(feePayer, instructions);
  if (version === 1) {
    return pipe(
      createTransactionMessage({ version: 1 }),
      (m) =>
        setTransactionMessageConfig({ computeUnitLimit: 20_000, priorityFeeLamports: 5_000n }, m),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
  }
  return pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

/** The same message with a durable-nonce lifetime (kit puts `AdvanceNonceAccount` first). */
function nonceMessage(
  version: Version,
  nonce: { nonce: Nonce; nonceAccountAddress: Address; nonceAuthorityAddress: Address },
  instructions: readonly Instruction[],
): Message {
  const feePayer = nonce.nonceAuthorityAddress;
  if (version === 0) {
    return pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingDurableNonce(nonce, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
  }
  if (version === 1) {
    return pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageConfig({ computeUnitLimit: 20_000 }, m),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingDurableNonce(nonce, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
  }
  return pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingDurableNonce(nonce, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

function encode(transaction: Transaction, encoding: WireEncoding): string {
  const bytes = new Uint8Array(getTransactionEncoder().encode(transaction));
  return textOf(bytes, encoding);
}

function textOf(bytes: Uint8Array, encoding: WireEncoding): string {
  return encoding === 'base64'
    ? Buffer.from(bytes).toString('base64')
    : getBase58Decoder().decode(bytes);
}

function bytesOf(text: string, encoding: WireEncoding): Uint8Array {
  return encoding === 'base64'
    ? new Uint8Array(Buffer.from(text, 'base64'))
    : new Uint8Array(getBase58Encoder().encode(text));
}

function expectUndecodable(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DecodeError);
    expect((error as DecodeError).rule).toBe('undecodable');
    return;
  }
  throw new Error('expected a DecodeError');
}

/** A payment the wallet authorises and a sponsor pays for: two required signers. */
function payment(version: Version) {
  const sponsor = randomAddress();
  const wallet = randomAddress();
  const mint = randomAddress();
  const source = randomAddress();
  const destination = randomAddress();
  const instructions: Instruction[] = [
    getSetComputeUnitLimitInstruction({ units: 20_000 }),
    getTransferCheckedInstruction({
      source,
      mint,
      destination,
      authority: createNoopSigner(wallet),
      amount: 1_500_000n,
      decimals: 6,
    }),
    getAddMemoInstruction({ memo: '0123456789abcdef0123456789abcdef' }),
  ];
  const transaction = compileTransaction(message(version, sponsor, instructions));
  return { sponsor, wallet, mint, source, destination, transaction };
}

describe('decodeWire', () => {
  for (const version of VERSIONS) {
    for (const encoding of ENCODINGS) {
      it(`version ${version}, ${encoding}: round-trips with the message bytes byte-identical`, () => {
        const { sponsor, wallet, mint, source, destination, transaction } = payment(version);
        const wire = encode(transaction, encoding);
        const decoded = decodeWire(`${wire}\n`, encoding);

        expect(decoded.version).toBe(version);
        expect(decoded.messageBytes).toEqual(new Uint8Array(transaction.messageBytes));
        expect(decoded.messageSha256).toBe(
          createHash('sha256').update(new Uint8Array(transaction.messageBytes)).digest('hex'),
        );
        expect(decoded.feePayer).toBe(sponsor);
        expect(decoded.signers).toEqual([
          { address: sponsor, signature: null },
          { address: wallet, signature: null },
        ]);
        expect(decoded.lifetime).toEqual({ kind: 'blockhash', blockhash });
        expect(decoded.unresolved).toBe(false);
        expect(decoded.addressTableLookups).toEqual([]);
        expect(decoded.accounts.slice(0, 2)).toEqual([
          { address: sponsor, signer: true, writable: true, lookup: null },
          { address: wallet, signer: true, writable: false, lookup: null },
        ]);
        expect(decoded.instructions.map((ix) => ix.kind)).toEqual([
          'compute-unit-limit',
          'token-transfer-checked',
          'memo',
        ]);
        expect(decoded.instructions[1]).toMatchObject({
          source,
          mint,
          destination,
          authority: wallet,
        });
        if (version === 1) {
          expect(decoded.v1Config).toEqual({
            computeUnitLimit: 20_000,
            priorityFeeLamports: 5_000n,
          });
        } else {
          expect(decoded.v1Config).toBeUndefined();
        }

        // Filling the wallet's slot gives the same wire kit would build, in the same encoding.
        const signature = randomSignature();
        const filled = fillSignature(decoded, wallet, signature, encoding);
        expect(filled).toBe(
          encode(
            { ...transaction, signatures: { ...transaction.signatures, [wallet]: signature } },
            encoding,
          ),
        );
        const again = decodeWire(filled, encoding);
        expect(again.messageBytes).toEqual(decoded.messageBytes);
        expect(again.signers).toEqual([
          { address: sponsor, signature: null },
          { address: wallet, signature },
        ]);
      });
    }
  }

  for (const version of VERSIONS) {
    it(`version ${version}: a two-signer wire keeps the other slot as it came, filled or empty`, () => {
      const { sponsor, wallet, transaction } = payment(version);
      for (const other of [null, randomSignature()]) {
        const incoming = {
          ...transaction,
          signatures: { ...transaction.signatures, [sponsor]: other },
        };
        const before = new Uint8Array(getTransactionEncoder().encode(incoming));
        const decoded = decodeWireBytes(before);
        expect(decoded.signers[0]).toEqual({ address: sponsor, signature: other });

        const signature = randomSignature();
        const after = bytesOf(fillSignature(decoded, wallet, signature, 'base64'), 'base64');
        expect(after.length).toBe(before.length);

        // Exactly the wallet's 64 bytes changed: the message and the sponsor's slot are untouched.
        const slotStart = version === 1 ? transaction.messageBytes.length + 64 : 1 + 64; // [count][sponsor][wallet]
        const changed = [...after.keys()].filter((i) => after[i] !== before[i]);
        expect(changed.every((i) => i >= slotStart && i < slotStart + 64)).toBe(true);
        expect(after.subarray(slotStart, slotStart + 64)).toEqual(signature);
        expect(decodeWireBytes(after).signers).toEqual([
          { address: sponsor, signature: other },
          { address: wallet, signature },
        ]);
      }
    });
  }

  it('flags a durable nonce (AdvanceNonceAccount first)', () => {
    const payer = createNoopSigner(randomAddress());
    const nonceAccount = randomAddress();
    const nonce = randomAddress() as string as Nonce;
    for (const version of VERSIONS) {
      const built = nonceMessage(
        version,
        { nonce, nonceAccountAddress: nonceAccount, nonceAuthorityAddress: payer.address },
        [getTransferSolInstruction({ source: payer, destination: randomAddress(), amount: 1n })],
      );
      const decoded = decodeWire(encode(compileTransaction(built), 'base64'), 'base64');
      expect(decoded.lifetime).toEqual({
        kind: 'nonce',
        nonce,
        nonceAccount,
        nonceAuthority: payer.address,
      });
      expect(decoded.instructions[0]?.kind).toBe('system-advance-nonce');
    }
  });

  describe('fails as undecodable', () => {
    for (const version of VERSIONS) {
      it(`version ${version}: truncated bytes`, () => {
        const wire = new Uint8Array(getTransactionEncoder().encode(payment(version).transaction));
        for (const cut of [1, 10, 64, wire.length - 5]) {
          expectUndecodable(() => decodeWireBytes(wire.subarray(0, wire.length - cut)));
        }
        expectUndecodable(() => decodeWireBytes(new Uint8Array()));
      });

      it(`version ${version}: trailing bytes`, () => {
        const wire = new Uint8Array(getTransactionEncoder().encode(payment(version).transaction));
        expectUndecodable(() => decodeWireBytes(Uint8Array.of(...wire, 0)));
      });
    }

    it('a wrong signature count', () => {
      for (const version of ['legacy', 0] as const) {
        const wire = new Uint8Array(getTransactionEncoder().encode(payment(version).transaction));
        expect(wire[0]).toBe(2);
        // One slot too few: the second signature's bytes are read as the message.
        expectUndecodable(() => decodeWireBytes(Uint8Array.of(1, ...wire.subarray(1))));
        // One slot too many, with its 64 bytes there.
        expectUndecodable(() =>
          decodeWireBytes(Uint8Array.of(3, ...new Uint8Array(64), ...wire.subarray(1))),
        );
      }
      // Version 1 reads the count from the message header: a wire missing a slot is refused.
      const v1 = new Uint8Array(getTransactionEncoder().encode(payment(1).transaction));
      expectUndecodable(() => decodeWireBytes(v1.subarray(0, v1.length - 64)));
    });

    it('an unknown version', () => {
      const { transaction } = payment(0);
      const wire = new Uint8Array(getTransactionEncoder().encode(transaction));
      const messageStart = 1 + 2 * 64;
      expect(wire[messageStart]).toBe(0x80);
      for (const versionByte of [0x82, 0xff]) {
        const v = Uint8Array.from(wire);
        v[messageStart] = versionByte;
        expectUndecodable(() => decodeWireBytes(v));
      }
      // Message first (the v1 envelope) with version 2.
      const v1 = new Uint8Array(getTransactionEncoder().encode(payment(1).transaction));
      expect(v1[0]).toBe(129);
      v1[0] = 0x82;
      expectUndecodable(() => decodeWireBytes(v1));
    });

    it('a duplicate signer, whose slots kit would collapse', () => {
      const { sponsor, transaction } = payment('legacy');
      const wire = new Uint8Array(getTransactionEncoder().encode(transaction));
      // [count][2 slots][header 3][account count][sponsor][wallet]…: write the sponsor over the wallet.
      const accountsStart = 1 + 2 * 64 + 3 + 1;
      wire.set(getBase58Encoder().encode(sponsor), accountsStart + 32);
      expectUndecodable(() => decodeWireBytes(wire));
    });

    it('text that is not the encoding', () => {
      const wire = encode(payment('legacy').transaction, 'base64');
      expectUndecodable(() => decodeWire('', 'base64'));
      expectUndecodable(() => decodeWire(`${wire.slice(0, -4)}!!!!`, 'base64'));
      expectUndecodable(() => decodeWire(wire.slice(0, -1), 'base64'));
      expectUndecodable(() => decodeWire('0OIl', 'base58'));
      expectUndecodable(() => decodeWire(wire, 'base58'));
    });
  });

  it('refuses to fill a signer that is not in the message', () => {
    const { mint, transaction } = payment(0);
    const decoded = decodeWire(encode(transaction, 'base64'), 'base64');
    for (const address of [randomAddress(), mint]) {
      try {
        fillSignature(decoded, address, randomSignature(), 'base64');
        throw new Error('expected a refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(DecodeError);
        expect((error as DecodeError).rule).toBe('not_a_signer');
      }
    }
  });
});

describe('resolveLookups', () => {
  function lookupWire() {
    const payer = createNoopSigner(randomAddress());
    const mint = randomAddress();
    const source = randomAddress();
    const destination = randomAddress();
    const reference = randomAddress();
    const table = randomAddress();
    const tableAddresses = [randomAddress(), destination, reference, randomAddress()];
    const transfer = getTransferCheckedInstruction({
      source,
      mint,
      destination,
      authority: payer,
      amount: 9n,
      decimals: 6,
    });
    const compressed = compressTransactionMessageUsingAddressLookupTables(
      messageV0(payer.address, [
        {
          ...transfer,
          accounts: [...transfer.accounts, { address: reference, role: AccountRole.READONLY }],
        },
      ]),
      { [table]: tableAddresses },
    );
    const wire = encode(compileTransaction(compressed), 'base64');
    return { payer, mint, source, destination, reference, table, tableAddresses, wire };
  }

  function reader(tables: Record<Address, Address[]>, calls: Address[][] = []): ChainReader {
    const unused = () => Promise.reject(new Error('not used here'));
    return {
      lookupTables: (asked) => {
        calls.push([...asked]);
        return Promise.resolve(tables);
      },
      accountOwners: unused,
      simulate: unused,
      isBlockhashValid: unused,
      balance: unused,
      tokenBalance: unused,
      rentExemptLamports: unused,
    };
  }

  it('a v0 wire with a lookup resolves through a reader', async () => {
    const { payer, mint, source, destination, reference, table, tableAddresses, wire } =
      lookupWire();
    const decoded = decodeWire(wire, 'base64');
    expect(decoded.unresolved).toBe(true);
    expect(decoded.instructions).toEqual([]);
    expect(decoded.addressTableLookups).toEqual([
      { table, writableIndexes: [1], readonlyIndexes: [2] },
    ]);
    expect(decoded.accounts.map((a) => a.address)).not.toContain(destination);

    const calls: Address[][] = [];
    const resolved = await resolveLookups(decoded, reader({ [table]: tableAddresses }, calls));
    expect(calls).toEqual([[table]]);
    expect(resolved.unresolved).toBe(false);
    expect(resolved.messageBytes).toEqual(decoded.messageBytes);
    expect(resolved.messageSha256).toBe(decoded.messageSha256);
    expect(resolved.signers).toEqual(decoded.signers);
    expect(resolved.accounts.slice(-2)).toEqual([
      { address: destination, signer: false, writable: true, lookup: { table, index: 1 } },
      { address: reference, signer: false, writable: false, lookup: { table, index: 2 } },
    ]);
    const [transfer] = resolved.instructions;
    expect(transfer).toMatchObject({
      kind: 'token-transfer-checked',
      source,
      mint,
      destination,
      authority: payer.address,
      extraAccounts: [reference],
    });

    // The same bytes and accounts, read again with a pinned program list.
    const reread = classifyInstructions(resolved, [{ id: randomAddress(), name: 'unused' }]);
    expect(reread.instructions).toEqual(resolved.instructions);
  });

  it('is unresolved without a reader, or when the reader lacks the table', async () => {
    const { table, tableAddresses, wire } = lookupWire();
    const decoded = decodeWire(wire, 'base64');
    for (const outcome of [
      await resolveLookups(decoded),
      await resolveLookups(decoded, null),
      await resolveLookups(decoded, reader({})),
      await resolveLookups(decoded, reader({ [table]: tableAddresses.slice(0, 2) })),
    ]) {
      expect(outcome.unresolved).toBe(true);
      expect(outcome.instructions).toEqual([]);
    }
  });

  it("lets a reader's error through, never as unresolved", async () => {
    const { wire } = lookupWire();
    const decoded = decodeWire(wire, 'base64');
    const failing = reader({});
    failing.lookupTables = () => Promise.reject(new Error('rpc down'));
    await expect(resolveLookups(decoded, failing)).rejects.toThrow('rpc down');
  });

  it('refuses a loaded account that repeats a static one', async () => {
    const { payer, table, tableAddresses, wire } = lookupWire();
    const decoded = decodeWire(wire, 'base64');
    const repeated = [...tableAddresses];
    repeated[1] = payer.address;
    await expect(resolveLookups(decoded, reader({ [table]: repeated }))).rejects.toBeInstanceOf(
      DecodeError,
    );
  });

  it('leaves a message without lookups as it is', async () => {
    const decoded: DecodedTransaction = decodeWire(
      encode(payment(0).transaction, 'base64'),
      'base64',
    );
    expect(await resolveLookups(decoded, reader({}))).toBe(decoded);
  });
});

describe('classifyInstructions', () => {
  it('re-reads a pinned program from the message bytes', () => {
    const payer = randomAddress();
    const program = randomAddress();
    const data = Uint8Array.of(178, 144, 26, 216, 241, 187, 206, 130, 1);
    const transaction = compileTransaction(
      message('legacy', payer, [
        {
          programAddress: program,
          accounts: [{ address: payer, role: AccountRole.WRITABLE_SIGNER }],
          data,
        },
      ]),
    );
    const decoded = decodeWire(encode(transaction, 'base58'), 'base58');
    expect(decoded.instructions[0]?.kind).toBe('unknown');
    const pinned = classifyInstructions(decoded, [{ id: program, name: 'side_market' }]);
    expect(pinned.instructions[0]).toMatchObject({
      kind: 'pinned',
      programName: 'side_market',
      discriminator: 'b2901ad8f1bbce82',
    });
    expect(pinned.messageBytes).toBe(decoded.messageBytes);
  });
});

describe('looksLikeTransaction', () => {
  it('catches a whole wire and bare message bytes, and passes text', () => {
    for (const version of VERSIONS) {
      const { transaction } = payment(version);
      expect(
        looksLikeTransaction(new Uint8Array(getTransactionEncoder().encode(transaction))),
      ).toBe(true);
      expect(looksLikeTransaction(new Uint8Array(transaction.messageBytes))).toBe(true);
    }
    const text = new TextEncoder().encode(
      'make.fun wants you to sign in with your Solana account:\nWallet: x\nIssued At: 2026-11-23T00:00:00Z',
    );
    expect(looksLikeTransaction(text)).toBe(false);
    expect(looksLikeTransaction(new Uint8Array())).toBe(false);
  });
});
