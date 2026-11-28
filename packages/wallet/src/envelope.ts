import { join } from 'node:path';
import type { ChainFamily } from '@agentpay/solana/contract';
import { z } from 'zod';
import { WalletError } from './api.ts';

/**
 * The vault file: one sealed key per wallet at `<AGENTPAY_HOME>/wallets/<name>.vault.json` (file
 * 0600, directory 0700). Binary fields are base64. Names are unique across families, so a name
 * alone finds a wallet. Everything here is readable without unlocking: the name, family, address,
 * the unlock source to ask and the key's fingerprints; only `ct` holds the key, sealed.
 *
 * Sealing (the vault step): scrypt(secret, salt, `KEY_BYTES`, `SCRYPT_OPTIONS`) is the AES-256-GCM
 * key; `ct` is the 32 secret key bytes (the Ed25519 seed, or the secp256k1 private key) sealed
 * under `iv`, `tag` its authentication tag. The secret comes from the `UnlockSource` the `unlock`
 * field names, and only that source is asked at open.
 */

export const VAULT_VERSION = 1;
/** Under `<AGENTPAY_HOME>`. */
export const WALLETS_DIR = 'wallets';
export const VAULT_SUFFIX = '.vault.json';

/** A wallet name: also its file name, so it cannot leave the wallets directory. */
export const WALLET_NAME: RegExp = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const KEY_TYPES = ['ed25519-seed', 'secp256k1'] as const;
export type KeyType = (typeof KEY_TYPES)[number];

/** The one key type each family's vault holds. */
export const KEY_TYPE_OF: Readonly<Record<ChainFamily, KeyType>> = {
  solana: 'ed25519-seed',
  evm: 'secp256k1',
};

/**
 * Which source holds the unlock secret: the OS store, `<AGENTPAY_HOME>/unlock`, or a passphrase
 * (`AGENTPAY_PASSPHRASE_FD` or `AGENTPAY_PASSPHRASE_FILE`).
 */
export const UNLOCK_KINDS = ['os-store', 'file', 'passphrase'] as const;
export type UnlockKind = (typeof UNLOCK_KINDS)[number];

/** The key derivation of a v1 vault; any other parameters are refused. */
export const KDF = { name: 'scrypt', N: 65_536, r: 8, p: 1 } as const;
/**
 * Node's `scrypt` options for `KDF`. Its default `maxmem` (32 MiB) refuses N 65536, r 8, which
 * needs 128 * N * r = 64 MiB.
 */
export const SCRYPT_OPTIONS: { N: number; r: number; p: number; maxmem: number } = {
  N: KDF.N,
  r: KDF.r,
  p: KDF.p,
  maxmem: 128 * 1024 * 1024,
};

/** The sealed key, and the AES-256 key scrypt derives. */
export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
/** AES-GCM's nonce and tag. */
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
/** The HMAC-SHA256 key the fingerprints are made under, and each fingerprint. */
export const FINGERPRINT_BYTES = 32;

export interface VaultEnvelope {
  v: 1;
  name: string;
  family: ChainFamily;
  /** Base58 for Solana, 0x-hex for EVM. */
  address: string;
  key_type: KeyType;
  kdf: { name: 'scrypt'; N: 65_536; r: 8; p: 1 };
  /** Base64, `SALT_BYTES`. */
  salt: string;
  cipher: 'aes-256-gcm';
  /** Base64, `IV_BYTES`. */
  iv: string;
  /** Base64, `KEY_BYTES`: the sealed key. */
  ct: string;
  /** Base64, `TAG_BYTES`. */
  tag: string;
  unlock: UnlockKind;
  /** Base64, `FINGERPRINT_BYTES`: random, made when the key enters the vault. */
  fingerprint_key: string;
  /** Base64 HMAC-SHA256s under `fingerprint_key` of the key's encodings, to find it without unlocking. */
  fingerprints: string[];
  /** ISO time the wallet was retired (rotated out); it is kept, never signs again. */
  retired?: string;
  /** ISO time it was sealed. */
  created_at: string;
}

const BASE58 = '1-9A-HJ-NP-Za-km-z';
const SOLANA_ADDRESS = new RegExp(`^[${BASE58}]{32,44}$`);
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Base64 of exactly `length` bytes. */
function bytes(length: number, what: string) {
  return z
    .base64(`${what}: expected base64`)
    .refine((text) => Buffer.from(text, 'base64').length === length, {
      message: `${what}: expected ${length} bytes`,
    });
}

const isoTime = z.iso.datetime({ offset: true });

export const VaultEnvelopeSchema: z.ZodType<VaultEnvelope> = z
  .strictObject({
    v: z.literal(VAULT_VERSION, { error: `v: expected ${VAULT_VERSION}` }),
    name: z.string().regex(WALLET_NAME, 'name: expected a wallet name'),
    family: z.enum(['solana', 'evm']),
    address: z.string(),
    key_type: z.enum(KEY_TYPES),
    kdf: z.strictObject({
      name: z.literal(KDF.name),
      N: z.literal(KDF.N),
      r: z.literal(KDF.r),
      p: z.literal(KDF.p),
    }),
    salt: z
      .base64('salt: expected base64')
      .refine((text) => Buffer.from(text, 'base64').length >= SALT_BYTES, {
        message: `salt: expected at least ${SALT_BYTES} bytes`,
      }),
    cipher: z.literal('aes-256-gcm'),
    iv: bytes(IV_BYTES, 'iv'),
    ct: bytes(KEY_BYTES, 'ct'),
    tag: bytes(TAG_BYTES, 'tag'),
    unlock: z.enum(UNLOCK_KINDS),
    fingerprint_key: bytes(FINGERPRINT_BYTES, 'fingerprint_key'),
    fingerprints: z.array(bytes(FINGERPRINT_BYTES, 'fingerprints')).max(64),
    retired: isoTime.optional(),
    created_at: isoTime,
  })
  .refine((e) => KEY_TYPE_OF[e.family] === e.key_type, {
    message: "key_type is not the family's",
    path: ['key_type'],
  })
  .refine((e) => (e.family === 'evm' ? EVM_ADDRESS : SOLANA_ADDRESS).test(e.address), {
    message: "address is not one of the family's",
    path: ['address'],
  });

/**
 * A vault file's text to its envelope. `where` (the file) names it in the refusal: anything but a
 * well-formed v1 envelope is `VAULT_INVALID`, never a guess.
 */
export function parseEnvelope(text: string, where: string): VaultEnvelope {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new WalletError('VAULT_INVALID', `${where} is not JSON: ${(error as Error).message}`);
  }
  const parsed = VaultEnvelopeSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'envelope'}: ${issue.message}`,
    );
    throw new WalletError('VAULT_INVALID', `${where} is not a v1 vault (${issues.join('; ')})`);
  }
  return parsed.data;
}

/** An envelope as its file's text: one JSON object and a newline. */
export function formatEnvelope(envelope: VaultEnvelope): string {
  return `${JSON.stringify(VaultEnvelopeSchema.parse(envelope))}\n`;
}

export function isWalletName(name: string): boolean {
  return WALLET_NAME.test(name);
}

/** `<home>/wallets`. */
export function walletsDir(home: string): string {
  return join(home, WALLETS_DIR);
}

/** `<home>/wallets/<name>.vault.json`; a name that is not a `WALLET_NAME` is refused. */
export function vaultPath(home: string, name: string): string {
  if (!isWalletName(name)) {
    throw new WalletError(
      'WALLET_NAME_INVALID',
      'a wallet name is 1 to 64 letters, digits, - or _, starting with a letter or digit, and ' +
        'the name given is not one',
    );
  }
  return join(walletsDir(home), `${name}${VAULT_SUFFIX}`);
}

/** The wallet name a vault file name holds, or undefined for any other file. */
export function walletNameOf(fileName: string): string | undefined {
  if (!fileName.endsWith(VAULT_SUFFIX)) return undefined;
  const name = fileName.slice(0, -VAULT_SUFFIX.length);
  return isWalletName(name) ? name : undefined;
}
