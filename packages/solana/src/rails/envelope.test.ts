import { readFileSync } from 'node:fs';
import { generateKeyPairSigner, getBase58Decoder, getBase58Encoder, signBytes } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import {
  encodePayloadBase64,
  encodeRailsPayload,
  openRails,
  RailsError,
  type RailsErrorCode,
  sealRails,
  serializeRailsEnvelope,
} from './envelope.ts';
import type { RailsEnvelope } from './schema.ts';

/**
 * The fixture was signed once with a throwaway key generated non-extractable for it and then
 * dropped; only its public key is kept, here. To change the example: edit the payload file, sign
 * its exact bytes with `sealRails` and a fresh `generateKeyPairSigner()`, write
 * `serializeRailsEnvelope` of the result, and put the new public key here.
 */
const EXAMPLE_SIGNER = '9G4gktgfZeGEXGT9Czx3Hh939ZqEp4ogVMxXxtx1aswT';

const envelopeText = readFileSync(
  new URL('./fixtures/makefun.example.json', import.meta.url),
  'utf8',
);
const payloadBytes = new Uint8Array(
  readFileSync(new URL('./fixtures/makefun.example.payload.json', import.meta.url)),
);

function envelope(): RailsEnvelope {
  return JSON.parse(envelopeText) as RailsEnvelope;
}

function refusal(text: string): RailsErrorCode | 'opened' {
  try {
    openRails(text);
    return 'opened';
  } catch (e) {
    if (e instanceof RailsError) return e.code;
    throw e;
  }
}

describe('rails envelope', () => {
  it('opens the Make.fun example and gives its payload file byte for byte', () => {
    const opened = openRails(envelopeText);
    expect(opened.signers).toEqual([EXAMPLE_SIGNER]);
    expect(Buffer.from(opened.payloadBytes).equals(Buffer.from(payloadBytes))).toBe(true);
    expect(opened.payload).toEqual(JSON.parse(new TextDecoder().decode(payloadBytes)));
    expect(serializeRailsEnvelope(opened.envelope)).toBe(envelopeText);
  });

  it('refuses the same payload re-serialised with other whitespace', () => {
    const e = envelope();
    const compact = JSON.stringify(JSON.parse(new TextDecoder().decode(payloadBytes)));
    e.payload = encodePayloadBase64(new TextEncoder().encode(compact));
    expect(refusal(JSON.stringify(e))).toBe('bad_signature');
  });

  it('refuses a flipped byte in the payload', () => {
    const e = envelope();
    const flipped = Uint8Array.from(payloadBytes);
    flipped[100] = (flipped[100] ?? 0) ^ 0x01;
    e.payload = encodePayloadBase64(flipped);
    expect(refusal(JSON.stringify(e))).toBe('bad_signature');
  });

  it('refuses a flipped byte in the signature', () => {
    const e = envelope();
    const first = e.signatures[0];
    if (first === undefined) throw new Error('no signature');
    const sig = Uint8Array.from(getBase58Encoder().encode(first.sig));
    sig[0] = (sig[0] ?? 0) ^ 0x01;
    first.sig = getBase58Decoder().decode(sig) as typeof first.sig;
    expect(refusal(JSON.stringify(e))).toBe('bad_signature');
  });

  it('refuses a signature claimed for another key', async () => {
    const other = await generateKeyPairSigner();
    const e = envelope();
    const first = e.signatures[0];
    if (first === undefined) throw new Error('no signature');
    first.key = other.address;
    expect(refusal(JSON.stringify(e))).toBe('bad_signature');
  });

  it('refuses base64 that is not canonical, and an envelope out of shape', () => {
    const e = envelope();
    expect(refusal(JSON.stringify({ ...e, payload: 'QR==' }))).toBe('payload_base64');
    expect(refusal(JSON.stringify({ ...e, payload: e.payload.replace(/=+$/, '') }))).toMatch(
      /envelope_shape|payload_base64/,
    );
    expect(refusal(JSON.stringify({ ...e, extra: 1 }))).toBe('envelope_shape');
    expect(refusal(JSON.stringify({ ...e, signatures: [] }))).toBe('envelope_shape');
    expect(refusal(JSON.stringify({ ...e, signatures: [...e.signatures, ...e.signatures] }))).toBe(
      'envelope_shape',
    );
    expect(refusal('{')).toBe('envelope_json');
  });

  it('verifies before it parses: signed bytes that are not a payload are refused after the check', async () => {
    const signer = await generateKeyPairSigner();
    const bytes = new TextEncoder().encode('{"v":2}');
    const sig = await signBytes(signer.keyPair.privateKey, bytes);
    const e = {
      payload: encodePayloadBase64(bytes),
      signatures: [{ key: signer.address, sig: getBase58Decoder().decode(sig) }],
    };
    expect(refusal(JSON.stringify(e))).toBe('payload_shape');
    const notUtf8 = Uint8Array.from([0xff, 0xfe]);
    const sig2 = await signBytes(signer.keyPair.privateKey, notUtf8);
    const e2 = {
      payload: encodePayloadBase64(notUtf8),
      signatures: [{ key: signer.address, sig: getBase58Decoder().decode(sig2) }],
    };
    expect(refusal(JSON.stringify(e2))).toBe('payload_utf8');
  });

  it('seals payload bytes as given, with every signer, and opens them back', async () => {
    const a = await generateKeyPairSigner();
    const b = await generateKeyPairSigner();
    const sealed = await sealRails(payloadBytes, [a, b]);
    const opened = openRails(serializeRailsEnvelope(sealed));
    expect(opened.signers).toEqual([a.address, b.address]);
    expect(Buffer.from(opened.payloadBytes).equals(Buffer.from(payloadBytes))).toBe(true);

    const relaid = encodeRailsPayload(opened.payload);
    const resealed = openRails(serializeRailsEnvelope(await sealRails(relaid, [a])));
    expect(resealed.payload).toEqual(opened.payload);
  });

  it('will not seal without a signer, twice by one key, or over a payload out of shape', async () => {
    const a = await generateKeyPairSigner();
    await expect(sealRails(payloadBytes, [])).rejects.toMatchObject({ code: 'no_signers' });
    await expect(sealRails(payloadBytes, [a, a])).rejects.toMatchObject({ code: 'envelope_shape' });
    await expect(sealRails(new TextEncoder().encode('{}'), [a])).rejects.toMatchObject({
      code: 'payload_shape',
    });
  });
});
