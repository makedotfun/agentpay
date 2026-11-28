import {
  type Address,
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase58Encoder,
  getPublicKeyFromAddress,
  isAddress,
  type SignatureBytes,
  signBytes,
  verifySignature,
} from '@solana/kit';

/**
 * Solana keys in the forms a key file holds, and Ed25519 through kit's WebCrypto path.
 *
 * Nothing here returns or prints the seed in an error: every failure is a `SolanaKeyError` whose
 * message is fixed text, with no `cause` (kit's and `JSON.parse`'s errors quote their input).
 */

/** A parsed key. Call `zero(seed)` once it has been sealed or used. */
export interface SolanaKey {
  /** The 32-byte Ed25519 seed (the private half). */
  seed: Uint8Array;
  /** The 32-byte public key, derived from the seed. */
  publicKey: Uint8Array;
  address: Address;
  /** The form the key was read in. */
  format: SolanaKeyFormat;
}

/** The six forms `parseSolanaKey` reads. */
export type SolanaKeyFormat =
  | 'keygen-json'
  | 'seed-json'
  | 'base58-keypair'
  | 'base58-seed'
  | 'hex-keypair'
  | 'hex-seed';

export type SolanaKeyErrorReason = 'unreadable' | 'public_mismatch';

/** A key that could not be read, or whose public half is not its seed's. Never carries key bytes. */
export class SolanaKeyError extends Error {
  override readonly name: string = 'SolanaKeyError';
  readonly reason: SolanaKeyErrorReason;
  constructor(reason: SolanaKeyErrorReason) {
    super(
      reason === 'public_mismatch'
        ? "the key's public half is not the one its seed derives"
        : 'not a Solana key in a known form (keygen JSON, a 32-integer seed, base58 or hex of 64 or 32 bytes)',
    );
    this.reason = reason;
  }
}

const SEED_BYTES = 32;
const KEYPAIR_BYTES = 64;
const HEX = /^[0-9a-fA-F]+$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

/**
 * A Solana key from a key file's bytes or text: solana-keygen JSON (64 integers), a 32-integer
 * seed, base58 of 64 or 32 bytes, hex of 128 or 64 characters (an `0x` prefix allowed).
 * Surrounding whitespace is ignored. When the public half is present it must equal the one the seed
 * derives, else `SolanaKeyError('public_mismatch')`.
 */
export async function parseSolanaKey(input: Uint8Array | string): Promise<SolanaKey> {
  const decoded = readKeyBytes(textOf(input));
  const seed = decoded.bytes.slice(0, SEED_BYTES);
  try {
    const publicKey = await publicKeyOf(seed);
    if (
      decoded.bytes.length === KEYPAIR_BYTES &&
      !bytesEqual(decoded.bytes.subarray(SEED_BYTES), publicKey.bytes)
    ) {
      throw new SolanaKeyError('public_mismatch');
    }
    return { seed, publicKey: publicKey.bytes, address: publicKey.address, format: decoded.format };
  } catch (error) {
    zero(seed);
    throw error;
  } finally {
    zero(decoded.bytes);
  }
}

/**
 * Base58 (the Bitcoin alphabet, as Solana writes addresses, signatures and keys) of `bytes`: kit's
 * codec, the one base58 every agentpay package uses.
 */
export function base58Encode(bytes: Uint8Array): string {
  return getBase58Decoder().decode(bytes);
}

/**
 * The bytes base58 `text` stands for; text that is not base58 throws an error with fixed text that
 * never quotes it (the text may be a key).
 */
export function base58Decode(text: string): Uint8Array {
  if (text !== '' && !BASE58.test(text)) throw new RangeError('not base58 text');
  try {
    return new Uint8Array(getBase58Encoder().encode(text));
  } catch {
    throw new RangeError('not base58 text');
  }
}

/** Overwrites key bytes with zeros. */
export function zero(bytes: Uint8Array): void {
  bytes.fill(0);
}

/**
 * Signs `bytes` with the seed: kit's `createKeyPairFromPrivateKeyBytes` (non-extractable), then
 * `signBytes`. The caller zeroes the seed.
 */
export async function signWithSeed(seed: Uint8Array, bytes: Uint8Array): Promise<SignatureBytes> {
  if (seed.length !== SEED_BYTES) throw new SolanaKeyError('unreadable');
  const keyPair = await createKeyPairFromPrivateKeyBytes(seed, false).catch(() => {
    throw new SolanaKeyError('unreadable');
  });
  return signBytes(keyPair.privateKey, bytes);
}

/** True when `signature` is `address`'s Ed25519 signature of `bytes`; false for anything malformed. */
export async function verify(
  address: Address | string,
  signature: Uint8Array,
  bytes: Uint8Array,
): Promise<boolean> {
  if (!isAddress(address) || signature.length !== 64) return false;
  try {
    const publicKey = await getPublicKeyFromAddress(address);
    return await verifySignature(publicKey, signature as SignatureBytes, bytes);
  } catch {
    return false;
  }
}

/** The ten encodings a key can appear in, each named. */
export type KeyEncodingName =
  | 'hex-seed'
  | 'hex-keypair'
  | 'base58-seed'
  | 'base58-keypair'
  | 'base64-seed'
  | 'base64-keypair'
  | 'json-keypair'
  | 'json-keypair-spaced'
  | 'json-seed'
  | 'json-seed-spaced';

export interface KeyEncoding {
  name: KeyEncodingName;
  text: string;
}

/**
 * Every text a key can appear in: hex, base58 and base64 of the seed and of the 64-byte keypair,
 * and the 64- and 32-integer JSON arrays, compact (`[1,2]`, solana-keygen's) and with `, `. Used by
 * the fingerprints and by every leak check; the answer holds the key, so it is never printed.
 */
export function encodingsOf(seed: Uint8Array, publicKey: Uint8Array): KeyEncoding[] {
  if (seed.length !== SEED_BYTES || publicKey.length !== SEED_BYTES) {
    throw new SolanaKeyError('unreadable');
  }
  const keypair = new Uint8Array(KEYPAIR_BYTES);
  keypair.set(seed, 0);
  keypair.set(publicKey, SEED_BYTES);
  try {
    const list = (bytes: Uint8Array, separator: string): string =>
      `[${Array.from(bytes).join(separator)}]`;
    return [
      { name: 'hex-seed', text: Buffer.from(seed).toString('hex') },
      { name: 'hex-keypair', text: Buffer.from(keypair).toString('hex') },
      { name: 'base58-seed', text: base58Encode(seed) },
      { name: 'base58-keypair', text: base58Encode(keypair) },
      { name: 'base64-seed', text: Buffer.from(seed).toString('base64') },
      { name: 'base64-keypair', text: Buffer.from(keypair).toString('base64') },
      { name: 'json-keypair', text: list(keypair, ',') },
      { name: 'json-keypair-spaced', text: list(keypair, ', ') },
      { name: 'json-seed', text: list(seed, ',') },
      { name: 'json-seed-spaced', text: list(seed, ', ') },
    ];
  } finally {
    zero(keypair);
  }
}

// ---------------------------------------------------------------------------------------------

function textOf(input: Uint8Array | string): string {
  if (typeof input === 'string') return input.trim();
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(input).trim();
  } catch {
    throw new SolanaKeyError('unreadable');
  }
}

function readKeyBytes(text: string): { bytes: Uint8Array; format: SolanaKeyFormat } {
  if (text.startsWith('[')) {
    const bytes = readJsonArray(text);
    return { bytes, format: bytes.length === KEYPAIR_BYTES ? 'keygen-json' : 'seed-json' };
  }
  const hex = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : text;
  if ((hex.length === 128 || hex.length === 64) && HEX.test(hex)) {
    const bytes = new Uint8Array(Buffer.from(hex, 'hex'));
    return { bytes, format: bytes.length === KEYPAIR_BYTES ? 'hex-keypair' : 'hex-seed' };
  }
  if (BASE58.test(text)) {
    let bytes: Uint8Array;
    try {
      bytes = base58Decode(text);
    } catch {
      throw new SolanaKeyError('unreadable');
    }
    if (bytes.length === KEYPAIR_BYTES || bytes.length === SEED_BYTES) {
      return { bytes, format: bytes.length === KEYPAIR_BYTES ? 'base58-keypair' : 'base58-seed' };
    }
    zero(bytes);
  }
  throw new SolanaKeyError('unreadable');
}

function readJsonArray(text: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SolanaKeyError('unreadable');
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== KEYPAIR_BYTES && parsed.length !== SEED_BYTES) ||
    !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    if (Array.isArray(parsed)) parsed.fill(0);
    throw new SolanaKeyError('unreadable');
  }
  const bytes = Uint8Array.from(parsed as number[]);
  parsed.fill(0);
  return bytes;
}

async function publicKeyOf(seed: Uint8Array): Promise<{ bytes: Uint8Array; address: Address }> {
  try {
    const { publicKey } = await createKeyPairFromPrivateKeyBytes(seed, false);
    const bytes = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
    return { bytes, address: await getAddressFromPublicKey(publicKey) };
  } catch {
    throw new SolanaKeyError('unreadable');
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}
