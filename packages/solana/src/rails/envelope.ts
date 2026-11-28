import { createPublicKey, verify } from 'node:crypto';
import {
  type Address,
  createSignableMessage,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  type MessagePartialSigner,
  type Signature,
} from '@solana/kit';
import {
  type RailsEnvelope,
  RailsEnvelopeSchema,
  type RailsPayload,
  RailsPayloadSchema,
} from './schema.ts';

/** Why a rails envelope or payload was refused. */
export type RailsErrorCode =
  | 'envelope_json'
  | 'envelope_shape'
  | 'payload_base64'
  | 'bad_signature'
  | 'payload_utf8'
  | 'payload_json'
  | 'payload_shape'
  | 'no_signers';

export class RailsError extends Error {
  readonly code: RailsErrorCode;
  /**
   * How many problems the check that refused it found: the schema's issues for a shape that does
   * not match, else one. Counted as the file is read, so whoever says how many never reads it again.
   */
  readonly problems: number;

  constructor(code: RailsErrorCode, message: string, problems = 1) {
    super(message);
    this.name = 'RailsError';
    this.code = code;
    this.problems = Math.max(1, problems);
  }
}

/** A verified rails file: the payload, the exact bytes the signatures cover, and who signed. */
export interface OpenedRails {
  payload: RailsPayload;
  payloadBytes: Uint8Array;
  /** The signing keys, in the envelope's order; every one verified over `payloadBytes`. */
  signers: Address[];
  envelope: RailsEnvelope;
}

/** DER SubjectPublicKeyInfo header of a raw 32-byte Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function verifyEd25519(key: Address, sig: Signature, data: Uint8Array): boolean {
  const raw = getAddressEncoder().encode(key);
  const der = new Uint8Array(ED25519_SPKI_PREFIX.length + raw.length);
  der.set(ED25519_SPKI_PREFIX, 0);
  der.set(raw, ED25519_SPKI_PREFIX.length);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
  } catch {
    return false;
  }
  const signatureBytes = Uint8Array.from(getBase58Encoder().encode(sig));
  try {
    return verify(null, data, publicKey, signatureBytes);
  } catch {
    return false;
  }
}

/** Standard padded base64 of `bytes`, as an envelope's `payload` carries it. */
export function encodePayloadBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** The bytes of an envelope's `payload`, refusing any base64 that is not the canonical padded form. */
export function decodePayloadBase64(text: string): Uint8Array {
  const bytes = Buffer.from(text, 'base64');
  if (text.length === 0 || bytes.toString('base64') !== text) {
    throw new RailsError('payload_base64', 'the envelope payload is not canonical padded base64');
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Parse and check payload bytes as UTF-8 JSON against the schema. Signatures are not checked. */
export function parseRailsPayload(bytes: Uint8Array): RailsPayload {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RailsError('payload_utf8', 'the rails payload is not UTF-8');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new RailsError('payload_json', `the rails payload is not JSON: ${(e as Error).message}`);
  }
  const parsed = RailsPayloadSchema.safeParse(json);
  if (!parsed.success) {
    throw new RailsError(
      'payload_shape',
      `the rails payload does not match: ${describe(parsed.error)}`,
      parsed.error.issues.length,
    );
  }
  return parsed.data;
}

function describe(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.map(String).join('.')}: ${i.message}` : i.message))
    .join('; ');
}

/**
 * Open a rails envelope (the text served at the well-known path): check its shape, verify every
 * signature over the payload bytes exactly as they came (never a re-serialisation), and only then
 * parse the payload. Throws a {@link RailsError} on the first problem.
 */
export function openRails(envelopeText: string): OpenedRails {
  let json: unknown;
  try {
    json = JSON.parse(envelopeText);
  } catch (e) {
    throw new RailsError(
      'envelope_json',
      `the rails envelope is not JSON: ${(e as Error).message}`,
    );
  }
  const parsed = RailsEnvelopeSchema.safeParse(json);
  if (!parsed.success) {
    throw new RailsError(
      'envelope_shape',
      `the rails envelope does not match: ${describe(parsed.error)}`,
      parsed.error.issues.length,
    );
  }
  const envelope = parsed.data;
  const payloadBytes = decodePayloadBase64(envelope.payload);
  for (const { key, sig } of envelope.signatures) {
    if (!verifyEd25519(key, sig, payloadBytes)) {
      throw new RailsError(
        'bad_signature',
        `the signature by ${key} does not verify over the payload`,
      );
    }
  }
  const payload = parseRailsPayload(payloadBytes);
  return { payload, payloadBytes, signers: envelope.signatures.map((s) => s.key), envelope };
}

/**
 * Sign payload bytes into an envelope, one signature per signer, over the bytes exactly as given.
 * The payload must already match the schema. For tests and for an owner's signing script (with a
 * kit `KeyPairSigner` made from the owner's key, which never leaves that script).
 */
export async function sealRails(
  payloadBytes: Uint8Array,
  signers: readonly MessagePartialSigner[],
): Promise<RailsEnvelope> {
  if (signers.length === 0) throw new RailsError('no_signers', 'a rails envelope needs a signer');
  if (new Set(signers.map((s) => s.address)).size !== signers.length) {
    throw new RailsError('envelope_shape', 'the same key is named twice as a signer');
  }
  parseRailsPayload(payloadBytes);
  const bytes = Uint8Array.from(payloadBytes);
  const base58 = getBase58Decoder();
  const signatures: RailsEnvelope['signatures'] = [];
  for (const signer of signers) {
    const [dictionary] = await signer.signMessages([createSignableMessage(bytes)]);
    const sigBytes = dictionary?.[signer.address];
    if (sigBytes === undefined) {
      throw new RailsError('no_signers', `the signer ${signer.address} returned no signature`);
    }
    signatures.push({ key: signer.address, sig: base58.decode(sigBytes) as Signature });
  }
  return { payload: encodePayloadBase64(bytes), signatures };
}

/** The envelope as a file: two-space JSON with a final newline. */
export function serializeRailsEnvelope(envelope: RailsEnvelope): string {
  return `${JSON.stringify({ payload: envelope.payload, signatures: envelope.signatures }, null, 2)}\n`;
}

/** A payload laid out as a file (two-space JSON with a final newline), as UTF-8 bytes. */
export function encodeRailsPayload(payload: RailsPayload): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`);
}
