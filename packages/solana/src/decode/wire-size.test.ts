import {
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getBase58Decoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { describe, expect, it, vi } from 'vitest';
import { failure, type WireEncoding } from '../contract.ts';
import { fakeReader } from '../fixtures/reader.ts';
import { makefunPolicy } from '../fixtures-makefun/rails.ts';
import { judgeTransaction } from '../gate.ts';
import {
  DecodeError,
  decodeWire,
  decodeWireBytes,
  decodeWireToSign,
  looksLikeTransaction,
  MAX_LEGACY_WIRE_BYTES,
  MAX_WIRE_BYTES,
  MAX_WIRE_TEXT,
  WireTooLargeError,
} from './wire.ts';

/**
 * A wire past Solana's own transaction size limit is refused before it is decoded: its text before
 * the text is turned into bytes (kit's base58 decode grows with the square of its length), its bytes
 * before their structure is read. The work is counted as the characters handed to kit's base58
 * decoder and the wires handed to kit's transaction decoder, both wrapped here; every key is made
 * here, fresh.
 */

const base58 = vi.hoisted(() => ({ calls: 0, characters: 0, wireReads: 0 }));

vi.mock('@solana/kit', async (importOriginal) => {
  const kit = await importOriginal<typeof import('@solana/kit')>();
  return {
    ...kit,
    getBase58Encoder: () => {
      const encoder = kit.getBase58Encoder();
      return {
        ...encoder,
        encode: (text: string) => {
          base58.calls++;
          base58.characters += text.length;
          return encoder.encode(text);
        },
      };
    },
    getTransactionDecoder: () => {
      const decoder = kit.getTransactionDecoder();
      return {
        ...decoder,
        read: (...args: Parameters<typeof decoder.read>) => {
          base58.wireReads++;
          return decoder.read(...args);
        },
      };
    },
  };
});

/** The characters handed to kit's base58 decoder while `work` runs, and its result or error. */
function counted<T>(work: () => T): {
  characters: number;
  calls: number;
  wireReads: number;
  ms: number;
  out: unknown;
} {
  base58.calls = 0;
  base58.characters = 0;
  base58.wireReads = 0;
  const began = performance.now();
  let out: unknown;
  try {
    out = work();
  } catch (error) {
    out = error;
  }
  return {
    characters: base58.characters,
    calls: base58.calls,
    wireReads: base58.wireReads,
    ms: performance.now() - began,
    out,
  };
}

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

const lifetime = { blockhash: randomAddress() as string as Blockhash, lastValidBlockHeight: 1n };

/** A real transaction of `version`, one memo long enough that its wire is exactly `bytes` long. */
function wireOf(
  version: 'legacy' | 0 | 1,
  bytes: number,
  feePayer: Address = randomAddress(),
): Uint8Array {
  const build = (memo: number) => {
    const instructions = [getAddMemoInstruction({ memo: 'm'.repeat(memo) })];
    const message =
      version === 1
        ? pipe(
            createTransactionMessage({ version: 1 }),
            (m) => setTransactionMessageConfig({ computeUnitLimit: 20_000 }, m),
            (m) => setTransactionMessageFeePayer(feePayer, m),
            (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
            (m) => appendTransactionMessageInstructions(instructions, m),
          )
        : pipe(
            createTransactionMessage({ version }),
            (m) => setTransactionMessageFeePayer(feePayer, m),
            (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
            (m) => appendTransactionMessageInstructions(instructions, m),
          );
    return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
  };
  let memo = bytes - 200;
  for (let tries = 0; tries < 8; tries++) {
    const wire = build(memo);
    if (wire.length === bytes) return wire;
    memo += bytes - wire.length;
  }
  throw new Error(`no ${version} wire of exactly ${bytes} bytes`);
}

function textOf(bytes: Uint8Array, encoding: WireEncoding): string {
  return encoding === 'base64'
    ? Buffer.from(bytes).toString('base64')
    : getBase58Decoder().decode(bytes);
}

function expectSizeRefusal(out: unknown): DecodeError {
  expect(out).toBeInstanceOf(DecodeError);
  const error = out as DecodeError;
  expect(error.rule).toBe('undecodable');
  expect(error.message).toContain(`Solana's ${MAX_WIRE_BYTES}-byte`);
  // The answer every surface gives a decode refusal: exit 6, cannot decode.
  expect(failure(error.rule, error.message)).toMatchObject({ exit: 6, rule: 'undecodable' });
  return error;
}

describe("a wire's size, before it is decoded", () => {
  it('the longest text of each encoding is that of a 4096-byte wire', () => {
    expect(MAX_WIRE_TEXT.base64).toBe(Buffer.from(new Uint8Array(4096)).toString('base64').length);
    expect(MAX_WIRE_TEXT.base58).toBe(
      getBase58Decoder().decode(new Uint8Array(4096).fill(255)).length,
    );
    expect(MAX_WIRE_TEXT).toEqual({ base64: 5464, base58: 5594 });
  });

  it('200 KB of base58 is refused with no character handed to the base58 decoder', () => {
    const text = '2'.repeat(200 * 1024);
    const run = counted(() => decodeWire(text, 'base58'));
    const error = expectSizeRefusal(run.out);
    expect(error.message).toContain(`${text.length} characters`);
    expect(error.message).toContain(`at most ${MAX_WIRE_TEXT.base58}`);
    expect(error.message).not.toContain('22222222');
    // Before the cap, kit's decoder read all 204,800 characters, in about 30 s.
    expect(run.calls).toBe(0);
    expect(run.characters).toBe(0);
    // A loose ceiling, many times what a length check takes on a loaded machine.
    expect(run.ms).toBeLessThan(50);
  });

  it('200 KB of base64 is refused before it is read', () => {
    const run = counted(() => decodeWire('A'.repeat(200 * 1024), 'base64'));
    expectSizeRefusal(run.out);
    expect(run.ms).toBeLessThan(50);
  });

  it('the gate answers an oversized wire exit 6 undecodable before it reads the chain', async () => {
    const reader = fakeReader();
    const decision = await judgeTransaction({
      wire: '2'.repeat(200 * 1024),
      encoding: 'base58',
      wallet: randomAddress(),
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      rails: [],
      policy: makefunPolicy(),
      reader,
    });
    expect(decision).toMatchObject({ kind: 'unexplained', rule: 'undecodable' });
    expect(reader.calls).toEqual([]);
  });

  for (const version of ['legacy', 1] as const) {
    it(`a real ${version} transaction of 4097 bytes is refused, as bytes and as text`, () => {
      const wire = wireOf(version, MAX_WIRE_BYTES + 1);
      // A transaction in every other way: the text gate still reads it as one.
      expect(looksLikeTransaction(wire)).toBe(true);
      const bytes = expectSizeRefusal(counted(() => decodeWireBytes(wire)).out);
      expect(bytes.message).toContain(`${MAX_WIRE_BYTES + 1} bytes`);
      for (const encoding of ['base64', 'base58'] as const) {
        const text = textOf(wire, encoding);
        const run = counted(() => decodeWire(text, encoding));
        expectSizeRefusal(run.out);
        expect(run.characters).toBeLessThanOrEqual(MAX_WIRE_TEXT.base58);
      }
    });
  }

  const fits: { version: 'legacy' | 1; bytes: number }[] = [
    { version: 'legacy', bytes: 1232 },
    { version: 1, bytes: 4096 },
    { version: 1, bytes: 4000 },
  ];
  for (const { version, bytes } of fits) {
    it(`a real ${version} transaction of ${bytes} bytes still decodes, in both encodings`, () => {
      const wire = wireOf(version, bytes);
      expect(decodeWireBytes(wire).messageBytes.length).toBeLessThan(bytes);
      for (const encoding of ['base64', 'base58'] as const) {
        const text = textOf(wire, encoding);
        expect(text.length).toBeLessThanOrEqual(MAX_WIRE_TEXT[encoding]);
        const run = counted(() => decodeWire(text, encoding));
        expect(run.out).toMatchObject({ version: version === 1 ? 1 : 'legacy' });
        expect(run.characters).toBe(encoding === 'base58' ? text.length : 0);
      }
    });
  }
});

describe("a legacy or version 0 wire, under its own version's limit", () => {
  const names = { legacy: 'a legacy', 0: 'a version 0' } as const;

  for (const version of ['legacy', 0] as const) {
    it(`a real ${version} transaction of 1233 bytes is refused to sign, named, before it is read`, () => {
      const wire = wireOf(version, MAX_LEGACY_WIRE_BYTES + 1);
      for (const encoding of ['base64', 'base58'] as const) {
        const text = textOf(wire, encoding);
        // Within the 4096-byte limit, so the verifier's decoder still reads it whole.
        expect(decodeWire(text, encoding).version).toBe(version);
        const run = counted(() => decodeWireToSign(text, encoding));
        expect(run.out).toBeInstanceOf(WireTooLargeError);
        const error = run.out as WireTooLargeError;
        expect(error.rule).toBe('undecodable');
        expect(error.bytes).toBe(1233);
        expect(error.limit).toBe(MAX_LEGACY_WIRE_BYTES);
        expect(error.message).toBe(
          `the wire is 1233 bytes, past Solana's 1232-byte limit for ${names[version]} ` +
            'transaction (only version 1 goes up to 4096): the chain never lands it',
        );
        expect(failure(error.rule, error.message)).toMatchObject({ exit: 6, rule: 'undecodable' });
        expect(run.wireReads).toBe(0);
      }
    });
  }

  it('past 4096 bytes the version-independent limit answers first', () => {
    for (const version of ['legacy', 0] as const) {
      const wire = wireOf(version, MAX_WIRE_BYTES + 1);
      const run = counted(() => decodeWireToSign(textOf(wire, 'base64'), 'base64'));
      const error = expectSizeRefusal(run.out) as WireTooLargeError;
      expect(error.limit).toBe(MAX_WIRE_BYTES);
      expect(error.message).not.toContain('1232');
      expect(run.wireReads).toBe(0);
    }
    const text = counted(() => decodeWireToSign('2'.repeat(200 * 1024), 'base58'));
    expectSizeRefusal(text.out);
    expect(text.characters).toBe(0);
  });

  /** The gate's answer on `wire` for the wallet that pays its fee, and the chain reads it made. */
  async function judged(wire: Uint8Array, wallet: Address) {
    const reader = fakeReader();
    const decision = await judgeTransaction({
      wire: textOf(wire, 'base64'),
      encoding: 'base64',
      wallet,
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      rails: [],
      policy: makefunPolicy(),
      reader,
    });
    return { decision, reads: reader.calls };
  }

  it('the gate answers a 1233-byte legacy or version 0 wire exit 6, named, before any chain read', async () => {
    for (const version of ['legacy', 0] as const) {
      const wallet = randomAddress();
      const { decision, reads } = await judged(wireOf(version, 1233, wallet), wallet);
      expect(decision).toEqual({
        kind: 'unexplained',
        rule: 'undecodable',
        why:
          `the wire is 1233 bytes, past Solana's 1232-byte limit for ${names[version]} ` +
          'transaction (only version 1 goes up to 4096): the chain never lands it',
      });
      expect(reads).toEqual([]);
    }
  });

  it('the gate judges a 1232-byte legacy or version 0 wire as it judges a short one', async () => {
    for (const version of ['legacy', 0] as const) {
      const wallet = randomAddress();
      const long = await judged(wireOf(version, 1232, wallet), wallet);
      const short = await judged(wireOf(version, 400, wallet), wallet);
      const verdict = (d: typeof long.decision) => [d.kind, 'rule' in d ? d.rule : null];
      expect(verdict(long.decision)).not.toEqual(['unexplained', 'undecodable']);
      expect(verdict(long.decision)).toEqual(verdict(short.decision));
      expect(long.reads).toEqual(short.reads);
    }
  });

  // The honest caller: a wire at its version's limit decodes as decodeWire decodes it.
  const fits: { version: 'legacy' | 0 | 1; bytes: number }[] = [
    { version: 'legacy', bytes: 1232 },
    { version: 0, bytes: 1232 },
    { version: 1, bytes: 1233 },
    { version: 1, bytes: 4096 },
  ];
  for (const { version, bytes } of fits) {
    it(`a real ${version} transaction of ${bytes} bytes decodes to sign as it decodes`, () => {
      const wire = wireOf(version, bytes);
      for (const encoding of ['base64', 'base58'] as const) {
        const text = textOf(wire, encoding);
        const run = counted(() => decodeWireToSign(text, encoding));
        expect(run.out).toMatchObject({ version });
        expect(run.out).toEqual(decodeWire(text, encoding));
      }
    });
  }
});
