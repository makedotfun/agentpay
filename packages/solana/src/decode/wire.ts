import { createHash } from 'node:crypto';
import {
  AccountRole,
  type Address,
  type CompiledTransactionMessage,
  type CompiledTransactionMessageWithLifetime,
  getAccountMetasFromCompiledTransactionMessage,
  getBase58Decoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getInstructionsFromCompiledTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  isAdvanceNonceAccountInstruction,
  type LoadedAddresses,
  type ResolvedInstruction,
  type SignatureBytes,
  type SignaturesMap,
  type Transaction,
  type TransactionMessageBytes,
  transactionConfigMaskHasComputeUnitLimit,
  transactionConfigMaskHasHeapSize,
  transactionConfigMaskHasLoadedAccountsDataSizeLimit,
  transactionConfigMaskHasPriorityFee,
  type V1CompiledTransactionMessage,
  type V1TransactionConfig,
} from '@solana/kit';
import type { WireEncoding } from '../contract.ts';
import { type PinnedProgram, readInstructions } from '../instructions/read.ts';
import type {
  AccountView,
  AddressTableLookup,
  DecodedTransaction,
  InstructionView,
  Lifetime,
  SignerSlot,
} from './types.ts';

/**
 * The wire and message decoder, over kit 8.5.0's codecs: legacy, version 0 and
 * version 1 (version byte 129, signatures after the message), from base64 or base58 text.
 *
 * - `messageBytes` are kept exactly as they came; nothing here re-serialises a message. A wire is
 *   rebuilt only by `fillSignature`, from those bytes and the slots as they came.
 * - Every byte must be read: kit's `.decode()` stops where its structure ends, so trailing bytes
 *   would pass unseen; this module reads with `.read()` and compares the end offset.
 * - A message the runtime would refuse to sanitise (no signer, a read-only fee payer, a duplicate
 *   account, a program index outside the static accounts, an unknown v1 config bit) is
 *   `undecodable` here, so the gate never judges what the chain would read differently.
 */

/** Why a wire was refused before any rule ran: exit 6 `undecodable`, or exit 4 `not_a_signer`. */
export type DecodeRule = 'undecodable' | 'not_a_signer';

/** The decoder's one error: the gate answers it with its `rule`. */
export class DecodeError extends Error {
  readonly rule: DecodeRule;

  constructor(rule: DecodeRule, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DecodeError';
    this.rule = rule;
  }
}

/**
 * A wire past Solana's transaction size limit, refused before any of it was decoded: past
 * `MAX_WIRE_BYTES` for any version, or, where `decodeWireToSign` read it, past
 * `MAX_LEGACY_WIRE_BYTES` for a legacy or version 0 transaction. It is `undecodable` to every
 * surface that signs; a verifier that answers a size reason of its own (the x402 exact scheme's
 * `transaction_size_exceeded`) tells it apart by its class. `bytes` is the wire's length, or null
 * when its text was refused before it became bytes and its length cannot be told from the text
 * alone; `limit` is the limit it is past.
 */
export class WireTooLargeError extends DecodeError {
  readonly bytes: number | null;
  readonly limit: number;

  constructor(message: string, bytes: number | null, limit: number = MAX_WIRE_BYTES) {
    super('undecodable', message);
    this.name = 'WireTooLargeError';
    this.bytes = bytes;
    this.limit = limit;
  }
}

/** A compiled message as kit decodes it, lifetime token included. */
export type CompiledMessage = CompiledTransactionMessage & CompiledTransactionMessageWithLifetime;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** The v1 config bits SIMD-0385 defines: priority fee (2 bits), CU limit, loaded data, heap. */
const V1_KNOWN_CONFIG_BITS = 0b11111;

/**
 * Solana's own limit on a serialised transaction, the larger of its two: 4096 bytes for version 1
 * (legacy and version 0 travel in one 1232-byte packet). The chain never lands a longer wire, so
 * the decoder refuses one before it reads a byte of its structure: the work of judging a wire a peer
 * chose stays bounded by this size, whatever the transport carried.
 */
export const MAX_WIRE_BYTES = 4096;

/**
 * The chain's limit on a legacy or version 0 transaction: one 1232-byte packet. A longer one of
 * those versions never lands, so a wallet that signed it would count a spend that cannot happen
 * until its blockhash lapses; `decodeWireToSign` refuses it before it is judged.
 */
export const MAX_LEGACY_WIRE_BYTES = 1232;

/**
 * The longest text a `MAX_WIRE_BYTES` wire has in each encoding: padded base64 of 4096 bytes is
 * 5464 characters, and base58 of 4096 bytes of 0xff (no shorter leading zeros) is 5594. A longer
 * text is refused before it is decoded: kit's base58 decode grows with the square of its length,
 * so a long text would cost seconds before any size could be read from its bytes.
 */
export const MAX_WIRE_TEXT: Readonly<Record<WireEncoding, number>> = {
  base64: 4 * Math.ceil(MAX_WIRE_BYTES / 3),
  base58: Math.ceil((MAX_WIRE_BYTES * 8) / Math.log2(58)),
};

/**
 * Decode a wire transaction given as text. Surrounding whitespace (a trailing newline on stdin)
 * is dropped; anything else that is not the encoding is `undecodable`.
 *
 * The answer's `instructions` are classified with no pinned programs, so a pinned program's
 * instruction reads `unknown` until `classifyInstructions` re-reads it with the rails' programs.
 * A version 0 message with lookup tables comes back `unresolved` with no instructions and only its
 * static accounts; `resolveLookups` fills both.
 */
export function decodeWire(text: string, encoding: WireEncoding): DecodedTransaction {
  return decodeWireBytes(wireBytesOf(text, encoding));
}

/**
 * `decodeWire` over raw wire bytes. A wire past `MAX_WIRE_BYTES` is `undecodable` before any of it
 * is read.
 */
export function decodeWireBytes(bytes: Uint8Array): DecodedTransaction {
  if (bytes.length > MAX_WIRE_BYTES) {
    throw new WireTooLargeError(
      `the wire is ${bytes.length} bytes, past Solana's ${MAX_WIRE_BYTES}-byte transaction size limit`,
      bytes.length,
    );
  }
  return decodeAnySize(bytes);
}

/**
 * `decodeWire` for a wire the caller would sign: past `MAX_WIRE_BYTES` it is refused first, as
 * `decodeWire` refuses it; then a legacy or version 0 wire past `MAX_LEGACY_WIRE_BYTES` is refused
 * with the same class, read from its leading bytes before any of its structure is decoded. A
 * verifier keeps `decodeWire`, which decodes such a wire, so it answers in its own order and words.
 */
export function decodeWireToSign(text: string, encoding: WireEncoding): DecodedTransaction {
  const bytes = wireBytesOf(text, encoding);
  if (bytes.length > MAX_WIRE_BYTES) return decodeWireBytes(bytes);
  const version = wireVersionOf(bytes);
  if ((version === 'legacy' || version === 0) && bytes.length > MAX_LEGACY_WIRE_BYTES) {
    const name = version === 'legacy' ? 'a legacy' : 'a version 0';
    throw new WireTooLargeError(
      `the wire is ${bytes.length} bytes, past Solana's ${MAX_LEGACY_WIRE_BYTES}-byte limit for ` +
        `${name} transaction (only version 1 goes up to ${MAX_WIRE_BYTES}): the chain never lands it`,
      bytes.length,
      MAX_LEGACY_WIRE_BYTES,
    );
  }
  return decodeAnySize(bytes);
}

/**
 * A wire's version from its leading bytes alone, or null when they do not tell. A version 1 wire
 * opens with its message's version byte (128 + 1); a legacy or version 0 wire opens with its
 * signature count, which is below 128 for any wire within `MAX_WIRE_BYTES` (128 signatures are
 * 8192 bytes), and its message, after the signatures, opens with 128 + its version, or below 128
 * for legacy. The decoder still reads the whole wire; this only picks the size limit.
 */
function wireVersionOf(bytes: Uint8Array): 'legacy' | number | null {
  const first = bytes[0];
  if (first === undefined) return null;
  if (first & 0x80) return first & 0x7f;
  const prefix = bytes[1 + 64 * first];
  if (prefix === undefined) return null;
  return prefix & 0x80 ? prefix & 0x7f : 'legacy';
}

function decodeAnySize(bytes: Uint8Array): DecodedTransaction {
  const { messageBytes, signatures } = readWire(bytes);
  const compiled = readMessage(messageBytes);
  const signers = signerSlots(compiled, signatures);
  return describe(messageBytes, compiled, signers, lookupsOf(compiled), null);
}

/**
 * True when the bytes are a Solana transaction, as a whole wire or as bare message bytes (the
 * thing a signature over them would authorise). The text gate refuses to sign such bytes as text.
 * Read at any length (the text's own cap bounds it, and every step here is linear), so a text that
 * is a wire past the size limit is still never signed as text.
 */
export function looksLikeTransaction(bytes: Uint8Array): boolean {
  try {
    decodeAnySize(bytes);
    return true;
  } catch {
    // Not a wire; perhaps the message alone.
  }
  try {
    readMessage(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The same wire, in the same encoding, with only `address`'s slot filled with `signature`. Every
 * other slot keeps the bytes it came with, filled or empty, and the message bytes are the ones that
 * came. An address that is not a required signer is `not_a_signer`.
 *
 * The signature map is built as `{ ...slots, [address]: signature }` over the slots in slot order:
 * kit encodes the map's values in key order, so a map in any other order would swap signatures.
 * The result is decoded again and compared slot by slot before it is returned.
 */
export function fillSignature(
  decoded: DecodedTransaction,
  address: Address,
  signature: SignatureBytes,
  encoding: WireEncoding,
): string {
  if (!decoded.signers.some((slot) => slot.address === address)) {
    throw new DecodeError(
      'not_a_signer',
      `${address} is not a required signer of this transaction`,
    );
  }
  if (signature.length !== 64) {
    throw new RangeError(`a signature is 64 bytes, not ${signature.length}`);
  }
  const slots: SignaturesMap = Object.fromEntries(
    decoded.signers.map((slot) => [slot.address, slot.signature]),
  );
  const signatures: SignaturesMap = { ...slots, [address]: signature };
  const wire = new Uint8Array(
    getTransactionEncoder().encode({
      messageBytes: decoded.messageBytes as unknown as TransactionMessageBytes,
      signatures,
    }),
  );

  const check = readWire(wire);
  const sameSlots = decoded.signers.every((slot, i) => {
    const want = slot.address === address ? signature : slot.signature;
    const got = check.signatures[i];
    return got !== undefined && bytesEqual(got, want ?? new Uint8Array(64));
  });
  if (
    !bytesEqual(check.messageBytes, decoded.messageBytes) ||
    check.signatures.length !== decoded.signers.length ||
    !sameSlots
  ) {
    throw new Error('the filled wire does not keep the message and the other slots as they came');
  }
  return textOf(wire, encoding);
}

/**
 * Re-read a decoded transaction's instructions with the pinned rails' programs, from its message
 * bytes as they came (never a re-serialised message) and the accounts its lookups loaded. While
 * `unresolved` it is returned as it is, with no instructions.
 */
export function classifyInstructions(
  decoded: DecodedTransaction,
  pinnedPrograms: readonly PinnedProgram[],
): DecodedTransaction {
  if (decoded.unresolved) return decoded;
  const compiled = readMessage(decoded.messageBytes);
  const loaded = loadedOf(decoded.accounts);
  return { ...decoded, instructions: classify(compiled, loaded, pinnedPrograms) };
}

// ---------------------------------------------------------------------------------------------
// Shared with the lookup resolver

/** Decode message bytes strictly: every byte read, and a header the runtime would sanitise. */
export function readMessage(messageBytes: Uint8Array): CompiledMessage {
  let compiled: CompiledMessage;
  let end: number;
  try {
    [compiled, end] = getCompiledTransactionMessageDecoder().read(messageBytes, 0);
  } catch (cause) {
    throw new DecodeError('undecodable', `the message does not decode: ${reason(cause)}`, {
      cause,
    });
  }
  if (end !== messageBytes.length) {
    throw new DecodeError(
      'undecodable',
      `the message ends at byte ${end} of ${messageBytes.length}: trailing bytes`,
    );
  }
  // kit reads an array whose count byte is missing at the end as empty, and takes a non-canonical
  // length: the bytes must be exactly kit's encoding of what it read (a check only; the bytes
  // signed and sent are always the ones that came).
  if (
    !bytesEqual(
      new Uint8Array(getCompiledTransactionMessageEncoder().encode(compiled)),
      messageBytes,
    )
  ) {
    throw new DecodeError('undecodable', 'the message bytes are truncated or not canonical');
  }
  assertSane(compiled);
  return compiled;
}

/** A version 0 message's lookup tables (kit drops the field when there are none). */
export function lookupsOf(compiled: CompiledMessage): AddressTableLookup[] {
  if (compiled.version !== 0) return [];
  return (compiled.addressTableLookups ?? []).map((lookup) => ({
    table: lookup.lookupTableAddress,
    writableIndexes: [...lookup.writableIndexes],
    readonlyIndexes: [...lookup.readonlyIndexes],
  }));
}

/** One account loaded from a lookup table, in load order (writable, then read-only). */
export interface LoadedAccount {
  address: Address;
  table: Address;
  index: number;
}

/**
 * Build the decoded transaction. `loaded` is null while a version 0 message's lookups are not
 * resolved (no loaded accounts, no instructions); otherwise the accounts loaded, writable first.
 */
export function describe(
  messageBytes: Uint8Array,
  compiled: CompiledMessage,
  signers: readonly SignerSlot[],
  addressTableLookups: readonly AddressTableLookup[],
  loaded: { writable: readonly LoadedAccount[]; readonly: readonly LoadedAccount[] } | null,
): DecodedTransaction {
  const unresolved = addressTableLookups.length > 0 && loaded === null;
  const loadedAddresses: LoadedAddresses | null = loaded && {
    writable: loaded.writable.map((a) => a.address),
    readonly: loaded.readonly.map((a) => a.address),
  };
  const provenance = loaded ? [...loaded.writable, ...loaded.readonly] : [];
  const metas = getAccountMetasFromCompiledTransactionMessage(compiled, loadedAddresses);
  const accounts: AccountView[] = metas.map((meta, i) => {
    const from =
      i >= compiled.staticAccounts.length
        ? provenance[i - compiled.staticAccounts.length]
        : undefined;
    return {
      address: meta.address,
      signer:
        meta.role === AccountRole.READONLY_SIGNER || meta.role === AccountRole.WRITABLE_SIGNER,
      writable: meta.role === AccountRole.WRITABLE || meta.role === AccountRole.WRITABLE_SIGNER,
      lookup: from ? { table: from.table, index: from.index } : null,
    };
  });
  assertUnique(accounts.map((a) => a.address));

  const instructions = unresolved ? [] : classify(compiled, loadedAddresses, []);
  const [feePayer] = compiled.staticAccounts;
  if (feePayer === undefined) throw new DecodeError('undecodable', 'the message names no account');
  const decoded: DecodedTransaction = {
    version: compiled.version,
    messageBytes,
    messageSha256: createHash('sha256').update(messageBytes).digest('hex'),
    signers,
    feePayer,
    accounts,
    addressTableLookups,
    unresolved,
    lifetime: lifetimeOf(compiled, unresolved ? null : loadedAddresses),
    instructions,
  };
  if (compiled.version === 1) decoded.v1Config = v1ConfigOf(compiled);
  return decoded;
}

// ---------------------------------------------------------------------------------------------
// Internals

function wireBytesOf(text: string, encoding: WireEncoding): Uint8Array {
  const body = text.trim();
  if (body.length === 0) throw new DecodeError('undecodable', 'the wire is empty');
  const longest = MAX_WIRE_TEXT[encoding];
  if (body.length > longest) {
    throw new WireTooLargeError(
      `the wire's ${encoding} text is ${body.length} characters, longer than a transaction at ` +
        `Solana's ${MAX_WIRE_BYTES}-byte size limit (at most ${longest})`,
      encoding === 'base64' ? base64Length(body) : null,
    );
  }
  if (encoding === 'base64') {
    if (body.length % 4 !== 0 || !BASE64.test(body)) {
      throw new DecodeError('undecodable', 'the wire is not base64');
    }
    const bytes = new Uint8Array(Buffer.from(body, 'base64'));
    if (Buffer.from(bytes).toString('base64') !== body) {
      throw new DecodeError('undecodable', 'the wire is not canonical base64');
    }
    return bytes;
  }
  try {
    return new Uint8Array(getBase58Encoder().encode(body));
  } catch (cause) {
    throw new DecodeError('undecodable', 'the wire is not base58', { cause });
  }
}

/**
 * The bytes padded base64 text stands for, read from its length and its last two characters alone;
 * null when its length is no whole number of base64 groups.
 */
function base64Length(body: string): number | null {
  if (body.length % 4 !== 0) return null;
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return (body.length / 4) * 3 - padding;
}

function textOf(bytes: Uint8Array, encoding: WireEncoding): string {
  return encoding === 'base64'
    ? Buffer.from(bytes).toString('base64')
    : getBase58Decoder().decode(bytes);
}

/**
 * The wire's message bytes (a copy, exactly as they came) and its signature slots in slot order.
 * kit keys the slots by address, so a duplicate signer would collapse two slots into one:
 * `signerSlots` and `assertSane` refuse that.
 */
function readWire(bytes: Uint8Array): { messageBytes: Uint8Array; signatures: Uint8Array[] } {
  let transaction: Transaction;
  let end: number;
  try {
    [transaction, end] = getTransactionDecoder().read(bytes, 0);
  } catch (cause) {
    throw new DecodeError(
      'undecodable',
      `the bytes are not a Solana transaction: ${reason(cause)}`,
      {
        cause,
      },
    );
  }
  if (end !== bytes.length) {
    throw new DecodeError('undecodable', `the wire ends at byte ${end} of ${bytes.length}`);
  }
  let canonical: boolean;
  try {
    canonical = bytesEqual(new Uint8Array(getTransactionEncoder().encode(transaction)), bytes);
  } catch {
    canonical = false;
  }
  if (!canonical) {
    throw new DecodeError('undecodable', 'the wire is truncated or not canonical');
  }
  return {
    messageBytes: Uint8Array.from(transaction.messageBytes),
    signatures: Object.values(transaction.signatures).map((sig) =>
      sig ? Uint8Array.from(sig) : new Uint8Array(64),
    ),
  };
}

function signerSlots(compiled: CompiledMessage, signatures: readonly Uint8Array[]): SignerSlot[] {
  const count = compiled.header.numSignerAccounts;
  if (signatures.length !== count) {
    throw new DecodeError(
      'undecodable',
      `the wire carries ${signatures.length} signature slots for ${count} required signers`,
    );
  }
  return compiled.staticAccounts.slice(0, count).map((address, i) => {
    const sig = signatures[i] ?? new Uint8Array(64);
    return { address, signature: sig.every((b) => b === 0) ? null : (sig as SignatureBytes) };
  });
}

/** What the runtime's sanitiser checks before it reads a message, and kit's codecs do not. */
function assertSane(compiled: CompiledMessage): void {
  const { header, staticAccounts } = compiled;
  const refuse = (why: string): never => {
    throw new DecodeError('undecodable', why);
  };
  if (header.numSignerAccounts < 1) refuse('the message has no signer to pay its fee');
  if (header.numReadonlySignerAccounts >= header.numSignerAccounts) {
    refuse('the fee payer is not writable');
  }
  if (header.numSignerAccounts + header.numReadonlyNonSignerAccounts > staticAccounts.length) {
    refuse('the header counts more accounts than the message names');
  }
  assertUnique(staticAccounts);

  const lookups = lookupsOf(compiled);
  const total =
    staticAccounts.length +
    lookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0);
  if (total > 256) refuse('the message names more than 256 accounts');
  for (const lookup of lookups) {
    if (lookup.writableIndexes.length + lookup.readonlyIndexes.length === 0) {
      refuse(`lookup table ${lookup.table} loads no account`);
    }
  }

  for (const [i, ix] of compiledInstructions(compiled).entries()) {
    if (ix.programAddressIndex === 0 || ix.programAddressIndex >= staticAccounts.length) {
      refuse(`instruction ${i} names its program outside the static accounts`);
    }
    if (ix.accountIndices.some((index) => index >= total)) {
      refuse(`instruction ${i} names an account index past the message's accounts`);
    }
  }

  if (compiled.version === 1 && (compiled.configMask & ~V1_KNOWN_CONFIG_BITS) !== 0) {
    refuse(`the version 1 config mask sets bits no known config uses (${compiled.configMask})`);
  }
}

function compiledInstructions(
  compiled: CompiledMessage,
): { programAddressIndex: number; accountIndices: readonly number[] }[] {
  if (compiled.version === 1) {
    return compiled.instructionHeaders.map((header, i) => ({
      programAddressIndex: header.programAccountIndex,
      accountIndices: compiled.instructionPayloads[i]?.instructionAccountIndices ?? [],
    }));
  }
  return compiled.instructions.map((ix) => ({
    programAddressIndex: ix.programAddressIndex,
    accountIndices: ix.accountIndices ?? [],
  }));
}

function assertUnique(addresses: readonly Address[]): void {
  if (new Set(addresses).size !== addresses.length) {
    throw new DecodeError('undecodable', 'the message names an account twice');
  }
}

function classify(
  compiled: CompiledMessage,
  loaded: LoadedAddresses | null,
  pinnedPrograms: readonly PinnedProgram[],
): InstructionView[] {
  try {
    return readInstructions(compiled, loaded, pinnedPrograms);
  } catch (cause) {
    throw new DecodeError('undecodable', `an instruction does not resolve: ${reason(cause)}`, {
      cause,
    });
  }
}

/**
 * The lifetime. A durable nonce is kit's `isAdvanceNonceAccountInstruction` on instruction 0, or
 * any instruction 0 the System program client reads as `AdvanceNonceAccount` (the runtime takes
 * trailing data bytes and account roles that kit's check does not), so the gate refuses every
 * transaction that could outlive its blockhash. While lookups are unresolved, an instruction 0 that
 * loads an account from a table reads as a blockhash until `resolveLookups` reads it again.
 */
function lifetimeOf(compiled: CompiledMessage, loaded: LoadedAddresses | null): Lifetime {
  const token = compiled.lifetimeToken;
  const first = firstOnly(compiled);
  let resolved: ResolvedInstruction | undefined;
  let view: InstructionView | undefined;
  try {
    [resolved] = getInstructionsFromCompiledTransactionMessage(first, loaded);
    [view] = readInstructions(first, loaded, []);
  } catch {
    // Only while unresolved: instruction 0 loads an account from a table.
  }
  if (view?.kind === 'system-advance-nonce') {
    return {
      kind: 'nonce',
      nonce: token,
      nonceAccount: view.nonceAccount,
      nonceAuthority: view.nonceAuthority,
    };
  }
  if (resolved && isAdvanceNonceAccountInstruction(resolved)) {
    const [nonceAccount, , nonceAuthority] = resolved.accounts;
    return {
      kind: 'nonce',
      nonce: token,
      nonceAccount: nonceAccount.address,
      nonceAuthority: nonceAuthority.address,
    };
  }
  return { kind: 'blockhash', blockhash: token };
}

/** The compiled message cut to its first instruction, for reading instruction 0 alone. */
function firstOnly(compiled: CompiledMessage): CompiledMessage {
  if (compiled.version === 1) {
    return {
      ...compiled,
      instructionHeaders: compiled.instructionHeaders.slice(0, 1),
      instructionPayloads: compiled.instructionPayloads.slice(0, 1),
    };
  }
  if (compiled.version === 0)
    return { ...compiled, instructions: compiled.instructions.slice(0, 1) };
  return { ...compiled, instructions: compiled.instructions.slice(0, 1) };
}

function v1ConfigOf(compiled: V1CompiledTransactionMessage): V1TransactionConfig {
  const mask = compiled.configMask;
  const values = compiled.configValues;
  let next = 0;
  const take = <K extends 'u32' | 'u64'>(kind: K, name: string) => {
    const value = values[next++];
    if (value === undefined || value.kind !== kind) {
      throw new DecodeError('undecodable', `the version 1 config value for ${name} is missing`);
    }
    return value.value as K extends 'u32' ? number : bigint;
  };
  const config: V1TransactionConfig = {};
  // kit's decoder already refused a mask whose two priority-fee bits disagree.
  if (transactionConfigMaskHasPriorityFee(mask)) {
    config.priorityFeeLamports = take('u64', 'the priority fee');
  }
  if (transactionConfigMaskHasComputeUnitLimit(mask)) {
    config.computeUnitLimit = take('u32', 'the compute unit limit');
  }
  if (transactionConfigMaskHasLoadedAccountsDataSizeLimit(mask)) {
    config.loadedAccountsDataSizeLimit = take('u32', 'the loaded accounts data size limit');
  }
  if (transactionConfigMaskHasHeapSize(mask)) config.heapSize = take('u32', 'the heap size');
  if (next !== values.length) {
    throw new DecodeError(
      'undecodable',
      'the version 1 config carries values its mask does not name',
    );
  }
  return config;
}

/** The accounts a resolved message loaded, writable then read-only, from its account views. */
function loadedOf(accounts: readonly AccountView[]): LoadedAddresses {
  const loaded = accounts.filter((a) => a.lookup !== null);
  return {
    writable: loaded.filter((a) => a.writable).map((a) => a.address),
    readonly: loaded.filter((a) => !a.writable).map((a) => a.address),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
