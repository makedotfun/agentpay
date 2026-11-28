import {
  type AccountMeta,
  type Address,
  type CompiledTransactionMessage,
  getInstructionsFromCompiledTransactionMessage,
  type LoadedAddresses,
  type ResolvedInstruction,
} from '@solana/kit';
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  ComputeBudgetInstruction,
  identifyComputeBudgetInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { SUPPORTED_MEMO_PROGRAM_ADDRESSES } from '@solana-program/memo';
import {
  identifySystemInstruction,
  parseAdvanceNonceAccountInstruction,
  parseTransferSolInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from '@solana-program/system';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  AssociatedTokenInstruction,
  identifyAssociatedTokenInstruction,
  identifyTokenInstruction,
  parseCreateAssociatedTokenIdempotentInstruction,
  parseTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
  TokenInstruction,
} from '@solana-program/token';
import type { InstructionBase, InstructionView } from '../decode/types.ts';
import type { PinnedRails } from '../gate/types.ts';

/**
 * The standard instruction readers: each outer instruction of a compiled message,
 * its account indexes resolved by kit, classified into the `InstructionView` union with the
 * program clients' `identify*` and `parse*`. An instruction a reader cannot parse (too few
 * accounts, short data) falls to its program's `other` kind, never to a guess.
 */

/** Lighthouse, the assertion program wallets append; its first data byte is the instruction tag. */
export const LIGHTHOUSE_PROGRAM_ADDRESS: Address =
  'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95' as Address;
/** Lighthouse's assertion tags run from 2 to 17; 0 and 1 write memory, the rest are not assertions. */
const LIGHTHOUSE_ASSERTION_TAGS = { min: 2, max: 17 } as const;

/** A program a pinned rails file names: its id and the name the rails file gives it. */
export interface PinnedProgram {
  id: string;
  name: string;
}

/**
 * Every program the pinned rails files name, in rails order. A program id named twice keeps its
 * first name.
 */
export function pinnedProgramsOf(rails: readonly PinnedRails[]): PinnedProgram[] {
  const seen = new Set<string>();
  const out: PinnedProgram[] = [];
  for (const { payload } of rails) {
    for (const [name, program] of Object.entries(payload.programs)) {
      if (seen.has(program.id)) continue;
      seen.add(program.id);
      out.push({ id: program.id, name });
    }
  }
  return out;
}

/**
 * Classify a compiled message's instructions, in message order.
 *
 * `loadedAddresses` are a version 0 message's accounts loaded from its lookup tables (writable,
 * then read-only), or null when it loads none. Throws kit's error when an index points past the
 * accounts (a lookup left unresolved, or a malformed message): the decoder answers that as
 * `undecodable`.
 *
 * A pinned program is read only when it is none of the standard programs, so a rails file cannot
 * rename the Token program into a judged-by-simulation one.
 */
export function readInstructions(
  compiledMessage: CompiledTransactionMessage,
  loadedAddresses: LoadedAddresses | null,
  pinnedPrograms: readonly PinnedProgram[],
): InstructionView[] {
  const pinned = new Map<string, string>();
  for (const program of pinnedPrograms) {
    if (!pinned.has(program.id)) pinned.set(program.id, program.name);
  }
  return getInstructionsFromCompiledTransactionMessage(compiledMessage, loadedAddresses).map(
    (instruction, index) => classify(instruction, index, pinned),
  );
}

function classify(
  instruction: ResolvedInstruction,
  index: number,
  pinned: ReadonlyMap<string, string>,
): InstructionView {
  const metas: readonly AccountMeta[] = instruction.accounts ?? [];
  const data = Uint8Array.from(instruction.data ?? []);
  const base: InstructionBase = {
    index,
    programAddress: instruction.programAddress,
    accounts: metas.map((meta) => meta.address),
    data,
  };
  const parseable = { programAddress: instruction.programAddress, accounts: metas, data };
  const program: string = instruction.programAddress;

  if (program === SYSTEM_PROGRAM_ADDRESS) return readSystem(base, parseable);
  if (program === TOKEN_PROGRAM_ADDRESS) return readToken(base, parseable);
  if (program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) return readAssociatedToken(base, parseable);
  if ((SUPPORTED_MEMO_PROGRAM_ADDRESSES as readonly string[]).includes(program)) {
    return readMemo(base);
  }
  if (program === COMPUTE_BUDGET_PROGRAM_ADDRESS) return readComputeBudget(base, parseable);
  if (program === LIGHTHOUSE_PROGRAM_ADDRESS) return readLighthouse(base);
  const name = pinned.get(program);
  if (name !== undefined) {
    return {
      ...base,
      kind: 'pinned',
      programName: name,
      discriminator: Buffer.from(data.subarray(0, 8)).toString('hex'),
    };
  }
  return { ...base, kind: 'unknown' };
}

/** What the program clients' parsers take: an instruction with accounts and data. */
interface Parseable {
  programAddress: Address;
  accounts: readonly AccountMeta[];
  data: Uint8Array;
}

/** `identify*` throws on data it does not know; that is the program's `other`. */
function identify<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function readSystem(base: InstructionBase, ix: Parseable): InstructionView {
  const type = identify(() => identifySystemInstruction(ix.data));
  if (type === SystemInstruction.TransferSol) {
    const parsed = identify(() => parseTransferSolInstruction(ix));
    if (parsed && ix.data.length >= 12) {
      return {
        ...base,
        kind: 'system-transfer',
        from: parsed.accounts.source.address,
        to: parsed.accounts.destination.address,
        lamports: parsed.data.amount,
      };
    }
  }
  if (type === SystemInstruction.AdvanceNonceAccount) {
    const parsed = identify(() => parseAdvanceNonceAccountInstruction(ix));
    if (parsed) {
      return {
        ...base,
        kind: 'system-advance-nonce',
        nonceAccount: parsed.accounts.nonceAccount.address,
        nonceAuthority: parsed.accounts.nonceAuthority.address,
      };
    }
  }
  return { ...base, kind: 'system-other' };
}

function readToken(base: InstructionBase, ix: Parseable): InstructionView {
  const type = identify(() => identifyTokenInstruction(ix.data));
  if (type === TokenInstruction.TransferChecked && ix.data.length >= 10) {
    const parsed = identify(() => parseTransferCheckedInstruction(ix));
    if (parsed) {
      return {
        ...base,
        kind: 'token-transfer-checked',
        source: parsed.accounts.source.address,
        mint: parsed.accounts.mint.address,
        destination: parsed.accounts.destination.address,
        authority: parsed.accounts.authority.address,
        amount: parsed.data.amount,
        decimals: parsed.data.decimals,
        extraAccounts: base.accounts.slice(4),
      };
    }
  }
  return {
    ...base,
    kind: 'token-other',
    instruction: type === null ? null : TokenInstruction[type],
  };
}

function readAssociatedToken(base: InstructionBase, ix: Parseable): InstructionView {
  // An empty data field is the original `Create`, which `identify` does not take: that is `other`.
  const type = identify(() => identifyAssociatedTokenInstruction(ix.data));
  if (type === AssociatedTokenInstruction.CreateAssociatedTokenIdempotent) {
    const parsed = identify(() => parseCreateAssociatedTokenIdempotentInstruction(ix));
    if (parsed) {
      return {
        ...base,
        kind: 'ata-create-idempotent',
        payer: parsed.accounts.payer.address,
        ata: parsed.accounts.ata.address,
        owner: parsed.accounts.owner.address,
        mint: parsed.accounts.mint.address,
      };
    }
  }
  return { ...base, kind: 'ata-other' };
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A memo's data is its text. Bytes that are not UTF-8 fail on chain and cannot be shown as the text
 * they claim to be, so they read as `unknown` (exit 6) rather than as a memo with a guessed text.
 */
function readMemo(base: InstructionBase): InstructionView {
  let text: string;
  try {
    text = UTF8.decode(base.data);
  } catch {
    return { ...base, kind: 'unknown' };
  }
  return { ...base, kind: 'memo', program: base.programAddress, text };
}

function readComputeBudget(base: InstructionBase, ix: Parseable): InstructionView {
  const type = identify(() => identifyComputeBudgetInstruction(ix.data));
  if (type === ComputeBudgetInstruction.SetComputeUnitLimit && ix.data.length >= 5) {
    const parsed = identify(() => parseSetComputeUnitLimitInstruction(ix));
    if (parsed) return { ...base, kind: 'compute-unit-limit', units: parsed.data.units };
  }
  if (type === ComputeBudgetInstruction.SetComputeUnitPrice && ix.data.length >= 9) {
    const parsed = identify(() => parseSetComputeUnitPriceInstruction(ix));
    if (parsed) {
      return { ...base, kind: 'compute-unit-price', microLamports: parsed.data.microLamports };
    }
  }
  return { ...base, kind: 'compute-budget-other' };
}

function readLighthouse(base: InstructionBase): InstructionView {
  const tag = base.data[0];
  if (
    tag !== undefined &&
    tag >= LIGHTHOUSE_ASSERTION_TAGS.min &&
    tag <= LIGHTHOUSE_ASSERTION_TAGS.max
  ) {
    return { ...base, kind: 'lighthouse-assertion', tag };
  }
  return { ...base, kind: 'lighthouse-other' };
}
