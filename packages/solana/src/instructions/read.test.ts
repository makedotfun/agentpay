import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  type CompiledTransactionMessage,
  compileTransactionMessage,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getAccountMetasFromCompiledTransactionMessage,
  getAddressDecoder,
  type Instruction,
  type LoadedAddresses,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import {
  getRequestHeapFrameInstruction,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import {
  getAddMemoInstruction,
  LEGACY_MEMO_PROGRAM_ADDRESS_V1,
  LEGACY_MEMO_PROGRAM_ADDRESS_V3,
  MEMO_PROGRAM_ADDRESS,
} from '@solana-program/memo';
import {
  getAdvanceNonceAccountInstruction,
  getAssignInstruction,
  getTransferSolInstruction,
} from '@solana-program/system';
import {
  getApproveInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getCreateAssociatedTokenInstruction,
  getTransferCheckedInstruction,
} from '@solana-program/token';
import { describe, expect, it } from 'vitest';
import type { InstructionView } from '../decode/types.ts';
import type { PinnedRails } from '../gate/types.ts';
import { LIGHTHOUSE_PROGRAM_ADDRESS, pinnedProgramsOf, readInstructions } from './read.ts';

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as Address;

function randomAddress(): Address {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

const blockhash = randomAddress() as string as Blockhash;

const lifetime = { blockhash, lastValidBlockHeight: 1n };

function compile(
  version: 'legacy' | 0 | 1,
  feePayer: Address,
  instructions: readonly Instruction[],
): CompiledTransactionMessage {
  if (version === 1) {
    return compileTransactionMessage(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageConfig({ computeUnitLimit: 50_000 }, m),
        (m) => setTransactionMessageFeePayer(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ),
    );
  }
  if (version === 0) {
    return compileTransactionMessage(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ),
    );
  }
  return compileTransactionMessage(
    pipe(
      createTransactionMessage({ version: 'legacy' }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    ),
  );
}

function readOne(instruction: Instruction, pinned: readonly { id: string; name: string }[] = []) {
  const payer = randomAddress();
  const views = readInstructions(compile('legacy', payer, [instruction]), null, pinned);
  expect(views).toHaveLength(1);
  const [view] = views;
  if (!view) throw new Error('no instruction read');
  return view;
}

function expectKind<K extends InstructionView['kind']>(
  view: InstructionView,
  kind: K,
): Extract<InstructionView, { kind: K }> {
  expect(view.kind).toBe(kind);
  return view as Extract<InstructionView, { kind: K }>;
}

describe('readInstructions: one of each kind', () => {
  const wallet = createNoopSigner(randomAddress());
  const other = randomAddress();
  const mint = randomAddress();

  it('System transfer', () => {
    const view = expectKind(
      readOne(getTransferSolInstruction({ source: wallet, destination: other, amount: 1_000n })),
      'system-transfer',
    );
    expect(view).toMatchObject({ from: wallet.address, to: other, lamports: 1_000n, index: 0 });
    expect(view.programAddress).toBe('11111111111111111111111111111111');
    expect(view.accounts).toEqual([wallet.address, other]);
  });

  it('System AdvanceNonceAccount', () => {
    const nonceAccount = randomAddress();
    const view = expectKind(
      readOne(getAdvanceNonceAccountInstruction({ nonceAccount, nonceAuthority: wallet })),
      'system-advance-nonce',
    );
    expect(view).toMatchObject({ nonceAccount, nonceAuthority: wallet.address });
  });

  it('System other', () => {
    const view = readOne(getAssignInstruction({ account: wallet, programAddress: other }));
    expectKind(view, 'system-other');
  });

  it('Token TransferChecked, with the accounts after the fourth kept as extras', () => {
    const source = randomAddress();
    const destination = randomAddress();
    const reference = randomAddress();
    const transfer = getTransferCheckedInstruction({
      source,
      mint,
      destination,
      authority: wallet,
      amount: 1_500_000n,
      decimals: 6,
    });
    const withReference = {
      ...transfer,
      accounts: [...transfer.accounts, { address: reference, role: AccountRole.READONLY }],
    };
    const view = expectKind(readOne(withReference), 'token-transfer-checked');
    expect(view).toMatchObject({
      source,
      mint,
      destination,
      authority: wallet.address,
      amount: 1_500_000n,
      decimals: 6,
    });
    expect(view.extraAccounts).toEqual([reference]);

    const plain = expectKind(readOne(transfer), 'token-transfer-checked');
    expect(plain.extraAccounts).toEqual([]);
  });

  it('Token other carries the client name', () => {
    const view = expectKind(
      readOne(
        getApproveInstruction({
          source: randomAddress(),
          delegate: other,
          owner: wallet,
          amount: 5n,
        }),
      ),
      'token-other',
    );
    expect(view.instruction).toBe('Approve');
  });

  it('Token with data no client reads is other with no name', () => {
    const view = expectKind(
      readOne({
        programAddress: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as Address,
        accounts: [{ address: other, role: AccountRole.WRITABLE }],
        data: Uint8Array.of(250),
      }),
      'token-other',
    );
    expect(view.instruction).toBeNull();
  });

  it('a TransferChecked with too few accounts is Token other, not a guessed transfer', () => {
    const transfer = getTransferCheckedInstruction({
      source: randomAddress(),
      mint,
      destination: randomAddress(),
      authority: wallet,
      amount: 1n,
      decimals: 6,
    });
    const view = expectKind(
      readOne({ ...transfer, accounts: transfer.accounts.slice(0, 3) }),
      'token-other',
    );
    expect(view.instruction).toBe('TransferChecked');
  });

  it('Associated Token CreateIdempotent', () => {
    const ata = randomAddress();
    const view = expectKind(
      readOne(
        getCreateAssociatedTokenIdempotentInstruction({ payer: wallet, ata, owner: other, mint }),
      ),
      'ata-create-idempotent',
    );
    expect(view).toMatchObject({ payer: wallet.address, ata, owner: other, mint });
  });

  it('Associated Token Create is other', () => {
    const view = readOne(
      getCreateAssociatedTokenInstruction({
        payer: wallet,
        ata: randomAddress(),
        owner: other,
        mint,
      }),
    );
    expectKind(view, 'ata-other');
    const legacyCreate = getCreateAssociatedTokenInstruction({
      payer: wallet,
      ata: randomAddress(),
      owner: other,
      mint,
    });
    expectKind(readOne({ ...legacyCreate, data: new Uint8Array() }), 'ata-other');
  });

  it('Memo on each of the three memo programs, text as UTF-8', () => {
    for (const program of [
      MEMO_PROGRAM_ADDRESS,
      LEGACY_MEMO_PROGRAM_ADDRESS_V3,
      LEGACY_MEMO_PROGRAM_ADDRESS_V1,
    ]) {
      const view = expectKind(
        readOne(
          getAddMemoInstruction({ memo: 'make.fun entry fee café' }, { programAddress: program }),
        ),
        'memo',
      );
      expect(view.program).toBe(program);
      expect(view.text).toBe('make.fun entry fee café');
    }
  });

  it('a memo that is not UTF-8 is unknown', () => {
    const view = readOne({
      programAddress: MEMO_PROGRAM_ADDRESS,
      data: Uint8Array.of(0xff, 0xfe, 0x41),
    });
    expectKind(view, 'unknown');
  });

  it('Compute budget limit, price and other', () => {
    const limit = expectKind(
      readOne(getSetComputeUnitLimitInstruction({ units: 20_000 })),
      'compute-unit-limit',
    );
    expect(limit.units).toBe(20_000);
    const price = expectKind(
      readOne(getSetComputeUnitPriceInstruction({ microLamports: 1n })),
      'compute-unit-price',
    );
    expect(price.microLamports).toBe(1n);
    expectKind(
      readOne(getRequestHeapFrameInstruction({ bytes: 64 * 1024 })),
      'compute-budget-other',
    );
  });

  it('Lighthouse: tags 2 to 17 are assertions, the rest other', () => {
    const lighthouse = (tag: number): Instruction => ({
      programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
      accounts: [{ address: other, role: AccountRole.READONLY }],
      data: Uint8Array.of(tag, 1, 2, 3),
    });
    for (const tag of [2, 9, 17]) {
      const view = expectKind(readOne(lighthouse(tag)), 'lighthouse-assertion');
      expect(view.tag).toBe(tag);
    }
    for (const tag of [0, 1, 18, 255]) expectKind(readOne(lighthouse(tag)), 'lighthouse-other');
    expectKind(readOne({ programAddress: LIGHTHOUSE_PROGRAM_ADDRESS }), 'lighthouse-other');
  });

  it('a pinned program: its name and the first 8 data bytes as hex', () => {
    const program = randomAddress();
    const data = Uint8Array.of(62, 198, 214, 193, 213, 159, 108, 210, 7, 7, 7);
    const view = expectKind(
      readOne(
        {
          programAddress: program,
          accounts: [{ address: other, role: AccountRole.WRITABLE }],
          data,
        },
        [{ id: program, name: 'prize_escrow' }],
      ),
      'pinned',
    );
    expect(view.programName).toBe('prize_escrow');
    expect(view.discriminator).toBe('3ec6d6c1d59f6cd2');
    expect(view.data).toEqual(data);
    expect(view.accounts).toEqual([other]);
  });

  it('a pinned id cannot take over a standard program', () => {
    const view = readOne(getSetComputeUnitLimitInstruction({ units: 1 }), [
      { id: 'ComputeBudget111111111111111111111111111111', name: 'evil' },
    ]);
    expectKind(view, 'compute-unit-limit');
  });

  it('anything else is unknown, Token-2022 included', () => {
    expectKind(
      readOne({ programAddress: randomAddress(), data: Uint8Array.of(1, 2, 3) }),
      'unknown',
    );
    const transfer2022 = getTransferCheckedInstruction(
      {
        source: randomAddress(),
        mint,
        destination: randomAddress(),
        authority: wallet,
        amount: 1n,
        decimals: 6,
      },
      { programAddress: TOKEN_2022 },
    );
    const view = expectKind(readOne(transfer2022), 'unknown');
    expect(view.programAddress).toBe(TOKEN_2022);
  });
});

describe('readInstructions: account indexes', () => {
  const payer = createNoopSigner(randomAddress());
  const cosigner = createNoopSigner(randomAddress());
  const mint = randomAddress();

  /** Two instructions whose accounts span every role. */
  function instructions(source: Address, destination: Address, reference: Address): Instruction[] {
    const transfer = getTransferCheckedInstruction({
      source,
      mint,
      destination,
      authority: cosigner,
      amount: 7n,
      decimals: 6,
    });
    return [
      getSetComputeUnitLimitInstruction({ units: 30_000 }),
      {
        ...transfer,
        accounts: [...transfer.accounts, { address: reference, role: AccountRole.READONLY }],
      },
    ];
  }

  /** The role kit's account list gives each address an instruction names. */
  function rolesOf(
    compiled: CompiledTransactionMessage,
    loaded: LoadedAddresses | null,
    addresses: readonly Address[],
  ): AccountRole[] {
    const metas = getAccountMetasFromCompiledTransactionMessage(compiled, loaded);
    return addresses.map((address) => {
      const meta = metas.find((m) => m.address === address);
      if (!meta) throw new Error(`${address} is not in the message`);
      return meta.role;
    });
  }

  function check(
    compiled: CompiledTransactionMessage,
    loaded: LoadedAddresses | null,
    accounts: Address[],
  ) {
    const views = readInstructions(compiled, loaded, []);
    expect(views.map((v) => v.kind)).toEqual(['compute-unit-limit', 'token-transfer-checked']);
    const [, transfer] = views;
    if (transfer?.kind !== 'token-transfer-checked') throw new Error('not a transfer');
    expect(transfer.index).toBe(1);
    expect(transfer.accounts).toEqual(accounts);
    expect(transfer.extraAccounts).toEqual(accounts.slice(4));
    expect(rolesOf(compiled, loaded, transfer.accounts)).toEqual([
      AccountRole.WRITABLE,
      AccountRole.READONLY,
      AccountRole.WRITABLE,
      AccountRole.READONLY_SIGNER,
      AccountRole.READONLY,
    ]);
  }

  it('legacy', () => {
    const [source, destination, reference] = [randomAddress(), randomAddress(), randomAddress()];
    const compiled = compile('legacy', payer.address, instructions(source, destination, reference));
    check(compiled, null, [source, mint, destination, cosigner.address, reference]);
  });

  it('version 1', () => {
    const [source, destination, reference] = [randomAddress(), randomAddress(), randomAddress()];
    const compiled = compile(1, payer.address, instructions(source, destination, reference));
    expect(compiled.version).toBe(1);
    check(compiled, null, [source, mint, destination, cosigner.address, reference]);
  });

  it('version 0 with accounts loaded from a lookup table', () => {
    const [source, destination, reference] = [randomAddress(), randomAddress(), randomAddress()];
    const table = randomAddress();
    const tableAddresses = [randomAddress(), destination, randomAddress(), reference, source];
    const message = compressTransactionMessageUsingAddressLookupTables(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(payer.address, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 1n }, m),
        (m) =>
          appendTransactionMessageInstructions(instructions(source, destination, reference), m),
      ),
      { [table]: tableAddresses },
    );
    const compiled = compileTransactionMessage(message);
    if (compiled.version !== 0) throw new Error('not v0');
    const [lookup] = compiled.addressTableLookups ?? [];
    if (!lookup) throw new Error('no lookup compiled');
    expect(compiled.staticAccounts).not.toContain(destination);
    const at = (i: number): Address => {
      const address = tableAddresses[i];
      if (!address) throw new Error(`no table index ${i}`);
      return address;
    };
    const loaded: LoadedAddresses = {
      writable: lookup.writableIndexes.map(at),
      readonly: lookup.readonlyIndexes.map(at),
    };
    expect(new Set(loaded.writable)).toEqual(new Set([source, destination]));
    expect(loaded.readonly).toEqual([reference]);
    check(compiled, loaded, [source, mint, destination, cosigner.address, reference]);

    // Without the loaded accounts the indexes point past the static list: kit refuses.
    expect(() => readInstructions(compiled, null, [])).toThrow();
  });
});

describe('pinnedProgramsOf', () => {
  it('lists each rails program once, first name kept', () => {
    const rails = (programs: Record<string, Address>): PinnedRails => ({
      signers: [],
      payload: {
        v: 1,
        id: 'r',
        version: 1,
        issued_at: '2026-11-23T00:00:00Z',
        cluster: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        origins: [],
        fee_payers: [],
        cosigners: [],
        programs: Object.fromEntries(
          Object.entries(programs).map(([name, id]) => [name, { id, instructions: [] }]),
        ),
        accounts: {},
        mints: [],
        memo_prefixes: [],
        texts: [],
      },
    });
    expect(
      pinnedProgramsOf([
        rails({ prize_escrow: 'P1' as Address, side_market: 'P2' as Address }),
        rails({ again: 'P1' as Address, x: 'P3' as Address }),
      ]),
    ).toEqual([
      { id: 'P1', name: 'prize_escrow' },
      { id: 'P2', name: 'side_market' },
      { id: 'P3', name: 'x' },
    ]);
  });
});
