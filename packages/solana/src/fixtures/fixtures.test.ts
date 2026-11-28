import {
  type Address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getInstructionsFromCompiledTransactionMessage,
  getTransactionDecoder,
  signBytes,
} from '@solana/kit';
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  ComputeBudgetInstruction,
  identifyComputeBudgetInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from '@solana-program/memo';
import {
  identifySystemInstruction,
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
import { describe, expect, it } from 'vitest';
import { SOLANA_DEVNET, USDC_MINT_MAINNET } from '../contract.ts';
import {
  type DecodedTransaction,
  DecodeError,
  decodeWire,
  fillSignature,
  type InstructionKind,
  type InstructionView,
  resolveLookups,
} from '../decode.ts';
import {
  type AtaCreate,
  ENTRY_FEE_FUND,
  ENTRY_FEE_MEMO,
  ENTRY_FEE_POT,
  type FixtureWire,
  fakeReader,
  fixtureKeys,
  freshAddress,
  type GateCase,
  LOCAL_VALIDATOR_LAMPORTS_PER_BYTE,
  MAINNET_LAMPORTS_PER_BYTE,
  moreCases,
  PROXY_RAILS_ID,
  proxyCases,
  rentExemptAt,
  type TokenLeg,
  tokenAccountOf,
  X402_FIXTURE_ORIGIN,
  type X402Payment,
  x402Variants,
} from '../fixtures.ts';
import type { SimulationResult } from '../gate/types.ts';
import { verify } from '../keys.ts';
import { ChainReadError } from '../rpc.ts';

/** What kit reads back out of a wire: slots, legs, creates, memos, budget, programs. */
function readWire(wire: string, tables: Readonly<Record<string, readonly Address[]>> = {}) {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const lookups = compiled.version === 0 ? (compiled.addressTableLookups ?? []) : [];
  const pick = (table: Address, indexes: readonly number[]): Address[] =>
    indexes.map((index) => {
      const address = tables[table]?.[index];
      if (address === undefined) throw new Error(`table ${table} does not hold index ${index}`);
      return address;
    });
  const loaded = {
    writable: lookups.flatMap((l) => pick(l.lookupTableAddress, l.writableIndexes)),
    readonly: lookups.flatMap((l) => pick(l.lookupTableAddress, l.readonlyIndexes)),
  };
  const instructions = getInstructionsFromCompiledTransactionMessage(compiled, loaded);
  const legs: Omit<TokenLeg, 'owner'>[] = [];
  const creates: AtaCreate[] = [];
  const memos: string[] = [];
  const budget: { limit?: number; price?: bigint } = {};
  for (const ix of instructions) {
    const data = ix.data ?? new Uint8Array();
    const withData = { ...ix, accounts: ix.accounts ?? [], data };
    if (
      ix.programAddress === TOKEN_PROGRAM_ADDRESS &&
      identifyTokenInstruction(data) === TokenInstruction.TransferChecked
    ) {
      const parsed = parseTransferCheckedInstruction(withData);
      legs.push({
        source: parsed.accounts.source.address,
        mint: parsed.accounts.mint.address,
        destination: parsed.accounts.destination.address,
        authority: parsed.accounts.authority.address,
        amount: parsed.data.amount,
        decimals: parsed.data.decimals,
      });
    } else if (
      ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS &&
      identifyAssociatedTokenInstruction(data) ===
        AssociatedTokenInstruction.CreateAssociatedTokenIdempotent
    ) {
      const parsed = parseCreateAssociatedTokenIdempotentInstruction(withData);
      creates.push({
        payer: parsed.accounts.payer.address,
        ata: parsed.accounts.ata.address,
        owner: parsed.accounts.owner.address,
        mint: parsed.accounts.mint.address,
      });
    } else if (ix.programAddress === LEGACY_MEMO_PROGRAM_ADDRESS_V3) {
      memos.push(new TextDecoder().decode(new Uint8Array(data)));
    } else if (ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) {
      const kind = identifyComputeBudgetInstruction(data);
      if (kind === ComputeBudgetInstruction.SetComputeUnitLimit) {
        budget.limit = parseSetComputeUnitLimitInstruction(withData).data.units;
      } else if (kind === ComputeBudgetInstruction.SetComputeUnitPrice) {
        budget.price = BigInt(parseSetComputeUnitPriceInstruction(withData).data.microLamports);
      }
    }
  }
  return {
    compiled,
    version: compiled.version,
    slots: Object.keys(transaction.signatures) as Address[],
    feePayer: compiled.staticAccounts[0],
    lookups,
    instructions,
    legs,
    creates,
    memos,
    budget,
  };
}

/** The wire decodes with kit to exactly the legs, creates, memos and signers its builder states. */
function expectAsStated(built: FixtureWire): ReturnType<typeof readWire> {
  const read = readWire(built.wire, built.lookupTables);
  expect(read.version).toBe(built.version);
  expect(read.feePayer).toBe(built.feePayer);
  expect(read.slots[0]).toBe(built.feePayer);
  expect(read.slots).toEqual(built.slots);
  expect([...read.slots].sort()).toEqual([...new Set(built.signers)].sort());
  expect(read.legs).toEqual(built.legs.map(({ owner: _owner, ...leg }) => leg));
  expect(read.creates).toEqual(built.creates);
  expect(read.memos).toEqual(built.memos);
  return read;
}

describe('fixtureKeys', () => {
  it('makes every role fresh and distinct, with non-extractable signers', async () => {
    const [a, b] = await Promise.all([fixtureKeys(), fixtureKeys()]);
    const roles = (k: typeof a): Address[] => [
      k.wallet,
      k.sponsor,
      k.payee,
      ...k.splitPayees,
      k.stranger,
      k.escrow,
      k.fund,
      k.house,
      k.unknownProgram,
      k.lookupTable,
      k.nonceAccount,
      k.railsSigner,
    ];
    expect(new Set(roles(a)).size).toBe(roles(a).length);
    expect(roles(a).filter((r) => roles(b).includes(r))).toEqual([]);
    expect([...a.signers.keys()].sort()).toEqual([a.wallet, a.sponsor, a.stranger].sort());
    for (const signer of a.signers.values()) {
      expect(signer.keyPair.privateKey.extractable).toBe(false);
    }
    expect(a.mint).toBe(USDC_MINT_MAINNET);
    expect(a.decimals).toBe(6);
  });

  it('builds for a given wallet and holds no signer for it', async () => {
    const wallet = freshAddress();
    const mint = freshAddress();
    const keys = await fixtureKeys({ wallet, chain: SOLANA_DEVNET, mint });
    expect(keys.wallet).toBe(wallet);
    expect(keys.chain).toBe(SOLANA_DEVNET);
    expect(keys.mint).toBe(mint);
    expect(keys.signers.has(wallet)).toBe(false);
  });
});

describe('x402 fixtures', () => {
  it('builds each variant as @x402/svm does, and kit reads back what the builder states', async () => {
    const keys = await fixtureKeys();
    const variants = await x402Variants(keys);
    const walletAccount = await tokenAccountOf(keys.wallet, keys.mint);
    const payeeAccount = await tokenAccountOf(keys.payee, keys.mint);
    for (const [name, payment] of Object.entries(variants) as [string, X402Payment][]) {
      const read = expectAsStated(payment);
      expect(payment.feePayer, name).toBe(keys.sponsor);
      expect([...payment.signers].sort(), name).toEqual([keys.sponsor, keys.wallet].sort());
      expect(payment.memos[0], name).toMatch(/^[0-9a-f]{32}$/);
      expect(payment.legs[0], name).toMatchObject({
        source: walletAccount,
        destination: payeeAccount,
        authority: keys.wallet,
        owner: keys.payee,
        mint: keys.mint,
        decimals: 6,
      });
      expect(
        payment.legs.reduce((sum, leg) => sum + leg.amount, 0n),
        name,
      ).toBe(1_500_000n);
      expect(payment.requirement, name).toMatchObject({
        scheme: 'exact',
        network: keys.chain,
        asset: keys.mint,
        amount: '1500000',
        payTo: keys.payee,
        extra: { feePayer: keys.sponsor, recentBlockhash: payment.lifetime },
      });
      expect(payment.origin).toBe(X402_FIXTURE_ORIGIN);
      // Limit, price, creates, primary, splits, memo (the x402 SVM spec's section 5.7).
      const programs = read.instructions.map((ix) => ix.programAddress);
      const budgetCount = payment.version === 1 ? 0 : 2;
      expect(programs, name).toEqual([
        ...Array<Address>(budgetCount).fill(COMPUTE_BUDGET_PROGRAM_ADDRESS),
        ...payment.creates.map(() => ASSOCIATED_TOKEN_PROGRAM_ADDRESS),
        ...payment.legs.map(() => TOKEN_PROGRAM_ADDRESS),
        LEGACY_MEMO_PROGRAM_ADDRESS_V3,
      ]);
      if (payment.version === 1) {
        expect(read.budget).toEqual({});
        expect(decompileTransactionMessage(read.compiled)).toMatchObject({
          version: 1,
          config: {
            computeUnitLimit: 20_000,
            loadedAccountsDataSizeLimit: 4_194_304,
            priorityFeeLamports: 1n,
          },
        });
      } else {
        expect(read.budget, name).toEqual({ limit: 20_000, price: 1n });
      }
    }
    expect(variants.legacy.version).toBe('legacy');
    expect(variants.legacy.requirement.extra.transactionVersions).toBeUndefined();
    expect(variants.v0.requirement.extra.transactionVersions).toEqual([0]);
    expect(variants.v1.requirement.extra.transactionVersions).toEqual([1]);
  });

  it('funds the CreateIdempotent of the payee by the sponsor or by the wallet', async () => {
    const keys = await fixtureKeys();
    const { createBySponsor, createByWallet } = await x402Variants(keys);
    const payeeAccount = await tokenAccountOf(keys.payee, keys.mint);
    const create = { ata: payeeAccount, owner: keys.payee, mint: keys.mint };
    expect(readWire(createBySponsor.wire).creates).toEqual([{ payer: keys.sponsor, ...create }]);
    expect(readWire(createByWallet.wire).creates).toEqual([{ payer: keys.wallet, ...create }]);
  });

  it('puts the primary leg then the split legs, with extra.splits', async () => {
    const keys = await fixtureKeys();
    const { splits } = await x402Variants(keys);
    const read = readWire(splits.wire);
    expect(read.legs.map((leg) => leg.amount)).toEqual([1_150_000n, 250_000n, 100_000n]);
    expect(read.legs.map((leg) => leg.destination)).toEqual(
      await Promise.all(
        [keys.payee, ...keys.splitPayees].map((owner) => tokenAccountOf(owner, keys.mint)),
      ),
    );
    expect(splits.requirement.extra.splits).toEqual([
      { payTo: keys.splitPayees[0], amount: '250000' },
      { payTo: keys.splitPayees[1], amount: '100000' },
    ]);
  });

  it('loads the payee account and the mint from a lookup table in the v0 variant', async () => {
    const keys = await fixtureKeys();
    const { lookupTable } = await x402Variants(keys);
    const payeeAccount = await tokenAccountOf(keys.payee, keys.mint);
    expect(lookupTable.lookupTables).toEqual({ [keys.lookupTable]: [payeeAccount, keys.mint] });
    const read = readWire(lookupTable.wire, lookupTable.lookupTables);
    expect(read.lookups.map((l) => l.lookupTableAddress)).toEqual([keys.lookupTable]);
    expect(read.compiled.staticAccounts).not.toContain(payeeAccount);
    expect(read.compiled.staticAccounts).not.toContain(keys.mint);
    expect(() => readWire(lookupTable.wire)).toThrow(/does not hold/);
  });
});

const PROXY_ORDER = [
  'x402 exact: 1.5 USDC, sponsor pays the fee',
  'same, 500 USDC against a 25 USDC cap',
  'same, plus a 1 SOL System transfer out of the wallet',
  'same, plus an unknown program',
  'same, plus a token Approve to a stranger',
  'same, plus CreateIdempotent funded by the sponsor',
  'same, CreateIdempotent funded by the wallet (0 rent allowed)',
  'v0 message that loads accounts from a lookup table, unresolved',
  'a third required signer',
  'make.fun entry fee: memo + pot + fund legs, as quoted',
  'make.fun entry fee with the pot leg sent elsewhere',
  'truncated bytes',
];

const byName = (cases: readonly GateCase[], name: string): GateCase => {
  const found = cases.find((c) => c.name === name);
  if (!found) throw new Error(`no case ${name}`);
  return found;
};

describe('proxy cases', () => {
  it("holds the proxy's 12 cases in its order, with the design's verdicts", async () => {
    const cases = await proxyCases();
    expect(cases.map((c) => c.name)).toEqual(PROXY_ORDER);
    expect(cases.map((c) => [c.want.gate, c.want.exit, c.want.rule])).toEqual([
      ['allow', 0, null],
      ['allow', 7, 'over_budget'],
      ['refuse', 4, 'wallet_role'],
      ['unexplained', 6, 'unexplained_instruction'],
      ['refuse', 4, 'wallet_role'],
      ['allow', 0, null],
      ['refuse', 4, 'wallet_role'],
      ['unexplained', 6, 'lookups_unresolved'],
      ['refuse', 4, 'unknown_signer'],
      ['allow', 0, null],
      ['hold', 5, 'destination_needs_owner'],
      ['unexplained', 6, 'undecodable'],
    ]);
    const signed = cases.filter((c) => c.want.exit === 0).map((c) => [c.want.rail, c.want.usdcOut]);
    expect(signed).toEqual([
      [X402_FIXTURE_ORIGIN, 1_500_000n],
      [X402_FIXTURE_ORIGIN, 1_500_000n],
      [PROXY_RAILS_ID, 5_000_000n],
    ]);
  });

  it('decodes every case wire to what its builder states, in the context it is judged in', async () => {
    const cases = [...(await proxyCases()), ...(await moreCases())];
    for (const c of cases) {
      expect(c.encoding).toBe('base64');
      if (!c.built) continue;
      expectAsStated(c.built);
      expect(c.built.signers, c.name).toContain(c.context.wallet);
      if (c.built.lifetime && !c.name.includes('durable nonce')) {
        expect(await c.context.reader.isBlockhashValid(c.built.lifetime), c.name).toBe(true);
      }
    }
  });

  it('builds each proxy shape as the proxy did', async () => {
    const keys = await fixtureKeys();
    const cases = await proxyCases({ keys });
    const walletAccount = await tokenAccountOf(keys.wallet, keys.mint);
    const appended = (name: string) => {
      const c = byName(cases, name);
      const read = readWire(c.wire);
      return { c, ix: read.instructions[read.instructions.length - 1] };
    };

    expect(byName(cases, PROXY_ORDER[1] as string).built?.legs[0]?.amount).toBe(500_000_000n);
    expect(byName(cases, PROXY_ORDER[1] as string).context.policy.per_tx_usdc).toBe(25_000_000n);

    const system = appended(PROXY_ORDER[2] as string).ix;
    expect(system?.programAddress).toBe(SYSTEM_PROGRAM_ADDRESS);
    expect(identifySystemInstruction(system?.data ?? new Uint8Array())).toBe(
      SystemInstruction.TransferSol,
    );
    expect(system?.accounts?.[0]?.address).toBe(keys.wallet);

    const unknown = appended(PROXY_ORDER[3] as string).ix;
    expect(unknown?.programAddress).toBe(keys.unknownProgram);

    const approve = appended(PROXY_ORDER[4] as string).ix;
    expect(identifyTokenInstruction(approve?.data ?? new Uint8Array())).toBe(
      TokenInstruction.Approve,
    );
    expect(approve?.accounts?.map((a) => a.address)).toEqual([
      walletAccount,
      keys.stranger,
      keys.wallet,
    ]);

    const byWallet = byName(cases, PROXY_ORDER[6] as string);
    expect(byWallet.built?.creates[0]?.payer).toBe(keys.wallet);
    expect(byWallet.context.policy.sol_cap_lamports).toBe(0n);

    const lookup = byName(cases, PROXY_ORDER[7] as string);
    expect(readWire(lookup.wire, lookup.built?.lookupTables).lookups).toHaveLength(1);
    expect(await lookup.context.reader.lookupTables([keys.lookupTable])).toEqual({});

    const third = byName(cases, PROXY_ORDER[8] as string);
    expect(readWire(third.wire).slots).toHaveLength(3);
    expect(readWire(third.wire).slots).toContain(keys.stranger);

    const vault = await tokenAccountOf(keys.escrow, keys.mint);
    const fund = await tokenAccountOf(keys.fund, keys.mint);
    const asQuoted = byName(cases, PROXY_ORDER[9] as string);
    const quoted = readWire(asQuoted.wire);
    expect(quoted.version).toBe('legacy');
    expect(quoted.slots).toEqual([keys.wallet]);
    expect(quoted.memos).toEqual([ENTRY_FEE_MEMO]);
    expect(quoted.instructions[0]?.programAddress).toBe(LEGACY_MEMO_PROGRAM_ADDRESS_V3);
    expect(quoted.legs.map((leg) => [leg.destination, leg.amount])).toEqual([
      [vault, ENTRY_FEE_POT],
      [fund, ENTRY_FEE_FUND],
    ]);
    expect(asQuoted.context.rails.map((r) => r.payload.id)).toEqual([PROXY_RAILS_ID]);
    expect(asQuoted.context.rails[0]?.payload.accounts).toEqual({
      escrow: keys.escrow,
      fund: keys.fund,
    });
    expect(asQuoted.context.narrowing?.expect).toEqual({
      to: [
        { token_account: vault, amount: '4500000' },
        { token_account: fund, amount: '500000' },
      ],
      memo: ENTRY_FEE_MEMO,
    });
    expect(asQuoted.context.policy.self_fee_lamports_per_day).toBeGreaterThanOrEqual(5_000n);

    const elsewhere = readWire(byName(cases, PROXY_ORDER[10] as string).wire);
    expect(elsewhere.legs.map((leg) => leg.destination)).toEqual([
      await tokenAccountOf(keys.stranger, keys.mint),
      fund,
    ]);

    const truncated = byName(cases, 'truncated bytes');
    expect(truncated.built).toBeUndefined();
    expect(() => readWire(truncated.wire)).toThrow();
  });

  it('builds the extra cases: resolved lookup, durable nonce, SetAuthority, CloseAccount', async () => {
    const keys = await fixtureKeys();
    const cases = await moreCases({ keys });
    expect(cases.map((c) => [c.want.gate, c.want.exit, c.want.rule])).toEqual([
      ['allow', 0, null],
      ['refuse', 4, 'durable_nonce'],
      ['refuse', 4, 'wallet_role'],
      ['refuse', 4, 'wallet_role'],
    ]);
    const [resolved, nonce, setAuthority, closeAccount] = cases as [
      GateCase,
      GateCase,
      GateCase,
      GateCase,
    ];
    expect(await resolved.context.reader.lookupTables([keys.lookupTable])).toEqual(
      resolved.built?.lookupTables,
    );
    const first = readWire(nonce.wire).instructions[0];
    expect(first?.programAddress).toBe(SYSTEM_PROGRAM_ADDRESS);
    expect(identifySystemInstruction(first?.data ?? new Uint8Array())).toBe(
      SystemInstruction.AdvanceNonceAccount,
    );
    expect(first?.accounts?.[0]?.address).toBe(keys.nonceAccount);
    const last = (c: GateCase) => {
      const ixs = readWire(c.wire).instructions;
      return ixs[ixs.length - 1]?.data ?? new Uint8Array();
    };
    expect(identifyTokenInstruction(last(setAuthority))).toBe(TokenInstruction.SetAuthority);
    expect(identifyTokenInstruction(last(closeAccount))).toBe(TokenInstruction.CloseAccount);
  });

  it('builds for a given wallet', async () => {
    const wallet = freshAddress();
    const cases = await proxyCases({ wallet, version: 0 });
    for (const c of cases) {
      expect(c.context.wallet).toBe(wallet);
      if (c.built) expect(c.built.signers).toContain(wallet);
    }
    expect(cases[0]?.built?.version).toBe(0);
  });
});

describe('fakeReader', () => {
  const sim: SimulationResult = {
    ok: true,
    unitsConsumed: 1_000n,
    preLamports: [10n],
    postLamports: [5n],
    preTokenBalances: [],
    postTokenBalances: [],
    postAccounts: [],
    logs: ['ok'],
  };

  it('answers from its table and records every call', async () => {
    const table = freshAddress();
    const tokenAccount = freshAddress();
    const plain = freshAddress();
    const owner = freshAddress();
    const loaded = [freshAddress(), freshAddress()];
    const reader = fakeReader({
      lookupTables: { [table]: loaded },
      accounts: {
        [tokenAccount]: {
          programOwner: TOKEN_PROGRAM_ADDRESS,
          lamports: 1_488_440n,
          token: {
            owner,
            mint: freshAddress(),
            delegate: null,
            delegatedAmount: 0n,
            closeAuthority: null,
            amount: 42n,
          },
        },
        [plain]: { programOwner: SYSTEM_PROGRAM_ADDRESS, lamports: 7n },
      },
      blockhashes: ['hash-a'],
      balances: { [owner]: 99n },
    });
    expect(await reader.lookupTables([table, freshAddress()])).toEqual({ [table]: loaded });
    const stranger = freshAddress();
    const owners = await reader.accountOwners([tokenAccount, stranger]);
    expect(owners.get(tokenAccount)?.token?.owner).toBe(owner);
    expect(owners.get(stranger)).toBeNull();
    expect(await reader.isBlockhashValid('hash-a')).toBe(true);
    expect(await reader.isBlockhashValid('hash-b')).toBe(false);
    expect(await reader.balance(owner)).toBe(99n);
    expect(await reader.balance(plain)).toBe(7n);
    expect(await reader.balance(stranger)).toBe(0n);
    expect(await reader.tokenBalance(tokenAccount)).toBe(42n);
    expect(await reader.tokenBalance(stranger)).toBeNull();
    await expect(reader.tokenBalance(plain)).rejects.toThrow(/not a token account/);
    expect(reader.calls.map((c) => c.method)).toEqual([
      'lookupTables',
      'accountOwners',
      'isBlockhashValid',
      'isBlockhashValid',
      'balance',
      'balance',
      'balance',
      'tokenBalance',
      'tokenBalance',
      'tokenBalance',
    ]);
    expect(reader.callsTo('isBlockhashValid').map((c) => c.args)).toEqual([['hash-a'], ['hash-b']]);
  });

  it("answers rent as (128 + bytes) x the chain's lamports a byte: mainnet's unless told", async () => {
    expect(MAINNET_LAMPORTS_PER_BYTE).toBe(5_080n);
    expect(LOCAL_VALIDATOR_LAMPORTS_PER_BYTE).toBe(6_960n);
    // The probe of 2026-11-24: mainnet and devnet answer 1 488 440 for 165 bytes, 650 240 for 0.
    expect(rentExemptAt(165)).toBe(1_488_440n);
    expect(rentExemptAt(0)).toBe(650_240n);
    expect(rentExemptAt(165, LOCAL_VALIDATOR_LAMPORTS_PER_BYTE)).toBe(2_039_280n);
    const mainnet = fakeReader();
    expect(await mainnet.rentExemptLamports(165)).toBe(1_488_440n);
    expect(await mainnet.rentExemptLamports(0)).toBe(650_240n);
    expect(mainnet.callsTo('rentExemptLamports').map((c) => c.args)).toEqual([[165], [0]]);
    const local = fakeReader({ lamportsPerByte: LOCAL_VALIDATOR_LAMPORTS_PER_BYTE });
    expect(await local.rentExemptLamports(165)).toBe(2_039_280n);
    const down = new ChainReadError('timeout', null, 'no answer');
    const dead = fakeReader({ fail: { rentExemptLamports: down } });
    await expect(dead.rentExemptLamports(165)).rejects.toBeInstanceOf(ChainReadError);
  });

  it('replays a canned simulation by wire or by message sha256, and throws without one', async () => {
    const keys = await fixtureKeys();
    const { v0, legacy, v1 } = await x402Variants(keys);
    const digest = async (wire: string) => {
      const bytes = getTransactionDecoder().decode(getBase64Encoder().encode(wire)).messageBytes;
      const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
      return Buffer.from(hash).toString('hex');
    };
    const failed: SimulationResult = { ok: false, error: '"BlockhashNotFound"', logs: [] };
    const reader = fakeReader({
      simulations: { [v0.wire]: sim, [await digest(legacy.wire)]: failed },
    });
    expect(await reader.simulate(v0.wire, [])).toEqual(sim);
    expect(await reader.simulate(legacy.wire, [keys.wallet])).toEqual(failed);
    await expect(reader.simulate(v1.wire, [])).rejects.toThrow(/no canned simulation/);
    expect(reader.callsTo('simulate')[1]?.args).toEqual([legacy.wire, [keys.wallet]]);

    const computed = fakeReader({
      simulation: (_wire, addresses) => ({ ...sim, postAccounts: addresses.map(() => null) }),
    });
    const answer = await computed.simulate(v1.wire, [keys.wallet]);
    expect(answer.ok && answer.postAccounts).toEqual([null]);
  });

  it('throws exactly the error a method is told to fail with', async () => {
    class StandIn extends Error {}
    const error = new StandIn('rpc down');
    const reader = fakeReader({ fail: { isBlockhashValid: error, simulate: error } });
    await expect(reader.isBlockhashValid('x')).rejects.toBe(error);
    await expect(reader.simulate('AA==', [])).rejects.toBe(error);
    expect(await reader.balance(freshAddress())).toBe(0n);
    expect(reader.calls.map((c) => c.method)).toEqual(['isBlockhashValid', 'simulate', 'balance']);
  });
});

/**
 * Where the parts meet: the fixtures' wires read through the package's own decoder, lookup resolver
 * and instruction readers (the gate's path), a signature made with a fixture key filled and
 * verified, and a `ChainReadError` carried by a `fakeReader`.
 */
describe('the fixtures through the decoder, the instruction readers, the keys and the reader error', () => {
  const views = <K extends InstructionKind>(
    decoded: DecodedTransaction,
    kind: K,
  ): Extract<InstructionView, { kind: K }>[] =>
    decoded.instructions.filter(
      (ix): ix is Extract<InstructionView, { kind: K }> => ix.kind === kind,
    );

  /** The decoded transaction states what the builder states. */
  function expectDecodedAsStated(decoded: DecodedTransaction, built: FixtureWire): void {
    expect(decoded.unresolved).toBe(false);
    expect(decoded.version).toBe(built.version);
    expect(decoded.feePayer).toBe(built.feePayer);
    expect(decoded.signers).toEqual(built.slots.map((address) => ({ address, signature: null })));
    expect(decoded.messageBytes).toEqual(
      new Uint8Array(getTransactionDecoder().decode(built.bytes).messageBytes),
    );
    expect(
      views(decoded, 'token-transfer-checked').map((ix) => ({
        source: ix.source,
        mint: ix.mint,
        destination: ix.destination,
        authority: ix.authority,
        amount: ix.amount,
        decimals: ix.decimals,
        extraAccounts: ix.extraAccounts,
      })),
    ).toEqual(built.legs.map(({ owner: _owner, ...leg }) => ({ ...leg, extraAccounts: [] })));
    expect(
      views(decoded, 'ata-create-idempotent').map((ix) => ({
        payer: ix.payer,
        ata: ix.ata,
        owner: ix.owner,
        mint: ix.mint,
      })),
    ).toEqual(built.creates);
    expect(views(decoded, 'memo').map((ix) => ix.text)).toEqual(built.memos);
    expect(decoded.lifetime.kind === 'nonce' ? decoded.lifetime.nonce : decoded.lifetime.blockhash)
      // The blockhash, or the nonce value for a durable nonce lifetime.
      .toBe(built.lifetime);
  }

  it('reads every x402 variant to what its builder states', async () => {
    const keys = await fixtureKeys();
    const variants = await x402Variants(keys);
    for (const [name, payment] of Object.entries(variants) as [string, X402Payment][]) {
      const decoded = await resolveLookups(
        decodeWire(payment.wire, 'base64'),
        fakeReader({ lookupTables: payment.lookupTables }),
      );
      expectDecodedAsStated(decoded, payment);
      expect(decoded.lifetime.kind, name).toBe('blockhash');
      // Limit, price, creates, primary, splits, memo; version 1 carries the budget in its config.
      expect(
        decoded.instructions.map((ix) => ix.kind),
        name,
      ).toEqual([
        ...(payment.version === 1 ? [] : ['compute-unit-limit', 'compute-unit-price']),
        ...payment.creates.map(() => 'ata-create-idempotent'),
        ...payment.legs.map(() => 'token-transfer-checked'),
        'memo',
      ]);
      if (payment.version === 1) {
        expect(decoded.v1Config, name).toEqual({
          computeUnitLimit: 20_000,
          loadedAccountsDataSizeLimit: 4_194_304,
          priorityFeeLamports: 1n,
        });
      } else {
        expect(decoded.v1Config, name).toBeUndefined();
        expect(views(decoded, 'compute-unit-limit')[0]?.units, name).toBe(20_000);
        expect(views(decoded, 'compute-unit-price')[0]?.microLamports, name).toBe(1n);
      }
    }
  });

  it('resolves the lookup-table variant through a fakeReader and leaves it unresolved without', async () => {
    const keys = await fixtureKeys();
    const { lookupTable } = await x402Variants(keys);
    const payeeAccount = await tokenAccountOf(keys.payee, keys.mint);

    const alone = decodeWire(lookupTable.wire, 'base64');
    expect(alone.unresolved).toBe(true);
    expect(alone.instructions).toEqual([]);
    expect(alone.addressTableLookups.map((l) => l.table)).toEqual([keys.lookupTable]);
    expect((await resolveLookups(alone, null)).unresolved).toBe(true);
    expect((await resolveLookups(alone, fakeReader())).unresolved).toBe(true);

    const reader = fakeReader({ lookupTables: lookupTable.lookupTables });
    const resolved = await resolveLookups(alone, reader);
    expectDecodedAsStated(resolved, lookupTable);
    expect(reader.callsTo('lookupTables').map((c) => c.args)).toEqual([[[keys.lookupTable]]]);
    const loaded = resolved.accounts.filter((a) => a.lookup !== null);
    expect(loaded).toEqual([
      {
        address: payeeAccount,
        signer: false,
        writable: true,
        lookup: { table: keys.lookupTable, index: 0 },
      },
      {
        address: keys.mint,
        signer: false,
        writable: false,
        lookup: { table: keys.lookupTable, index: 1 },
      },
    ]);
  });

  it('reads every proxy and extra case as its verdict needs it read', async () => {
    const keys = await fixtureKeys();
    const cases = [...(await proxyCases({ keys })), ...(await moreCases({ keys }))];
    const decodedByName = new Map<string, DecodedTransaction>();
    for (const c of cases) {
      if (!c.built) {
        // Truncated bytes: the decoder refuses with the rule the case wants.
        let thrown: unknown;
        try {
          decodeWire(c.wire, c.encoding);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, c.name).toBeInstanceOf(DecodeError);
        expect((thrown as DecodeError).rule, c.name).toBe(c.want.rule);
        continue;
      }
      const decoded = await resolveLookups(decodeWire(c.wire, c.encoding), c.context.reader);
      decodedByName.set(c.name, decoded);
      expect(decoded.unresolved, c.name).toBe(c.want.rule === 'lookups_unresolved');
      if (decoded.unresolved) {
        expect(decoded.instructions, c.name).toEqual([]);
        continue;
      }
      expectDecodedAsStated(decoded, c.built);
      expect(
        decoded.signers.map((slot) => slot.address),
        c.name,
      ).toContain(c.context.wallet);
      expect(decoded.lifetime.kind, c.name).toBe(
        c.want.rule === 'durable_nonce' ? 'nonce' : 'blockhash',
      );
      expect(
        decoded.instructions.some((ix) => ix.kind === 'unknown'),
        c.name,
      ).toBe(c.want.rule === 'unexplained_instruction');
    }

    const last = (name: string): InstructionView | undefined =>
      decodedByName.get(name)?.instructions.at(-1);
    const walletAccount = await tokenAccountOf(keys.wallet, keys.mint);

    expect(last(PROXY_ORDER[2] as string)).toMatchObject({
      kind: 'system-transfer',
      from: keys.wallet,
      to: keys.stranger,
      lamports: 1_000_000_000n,
    });
    expect(last(PROXY_ORDER[3] as string)).toMatchObject({
      kind: 'unknown',
      programAddress: keys.unknownProgram,
      accounts: [keys.wallet],
    });
    expect(last(PROXY_ORDER[4] as string)).toMatchObject({
      kind: 'token-other',
      instruction: 'Approve',
      accounts: [walletAccount, keys.stranger, keys.wallet],
    });
    expect(
      decodedByName.get(PROXY_ORDER[8] as string)?.signers.map((slot) => slot.address),
    ).toHaveLength(3);
    expect(
      decodedByName.get(PROXY_ORDER[8] as string)?.signers.map((slot) => slot.address),
    ).toContain(keys.stranger);

    const entryFee = decodedByName.get(PROXY_ORDER[9] as string);
    expect(entryFee?.version).toBe('legacy');
    expect(entryFee?.feePayer).toBe(keys.wallet);
    expect(entryFee?.signers.map((slot) => slot.address)).toEqual([keys.wallet]);
    expect(entryFee?.instructions.map((ix) => ix.kind)).toEqual([
      'memo',
      'token-transfer-checked',
      'token-transfer-checked',
    ]);

    const nonce = decodedByName.get('same, with a durable nonce lifetime');
    expect(nonce?.instructions[0]?.kind).toBe('system-advance-nonce');
    expect(nonce?.lifetime).toMatchObject({
      kind: 'nonce',
      nonceAccount: keys.nonceAccount,
      nonceAuthority: keys.sponsor,
    });
    expect(
      last("same, plus a token SetAuthority handing the wallet's account to a stranger"),
    ).toMatchObject({ kind: 'token-other', instruction: 'SetAuthority' });
    expect(
      last("same, plus a token CloseAccount of the wallet's account to a stranger"),
    ).toMatchObject({ kind: 'token-other', instruction: 'CloseAccount' });
  });

  it("fills only the wallet's slot with a signature its fixture key made, and it verifies", async () => {
    const keys = await fixtureKeys();
    const { v0 } = await x402Variants(keys);
    const decoded = decodeWire(v0.wire, 'base64');
    const signer = keys.signers.get(keys.wallet);
    if (!signer) throw new Error('the fixture holds no signer for its own wallet');
    const signature = await signBytes(signer.keyPair.privateKey, decoded.messageBytes);
    expect(await verify(keys.wallet, signature, decoded.messageBytes)).toBe(true);
    expect(await verify(keys.sponsor, signature, decoded.messageBytes)).toBe(false);

    const wire = fillSignature(decoded, keys.wallet, signature, 'base64');
    const filled = decodeWire(wire, 'base64');
    expect(filled.messageSha256).toBe(decoded.messageSha256);
    expect(filled.messageBytes).toEqual(decoded.messageBytes);
    expect(filled.signers).toEqual(
      decoded.signers.map((slot) =>
        slot.address === keys.wallet ? { address: keys.wallet, signature } : slot,
      ),
    );
    expect(filled.signers.find((slot) => slot.address === keys.sponsor)?.signature).toBeNull();

    let thrown: unknown;
    try {
      fillSignature(decoded, keys.payee, signature, 'base64');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DecodeError);
    expect((thrown as DecodeError).rule).toBe('not_a_signer');

    // A canned simulation keyed by the decoder's message hash replays for the signed wire too.
    const failed: SimulationResult = { ok: false, error: '"AccountNotFound"', logs: [] };
    const reader = fakeReader({ simulations: { [decoded.messageSha256]: failed } });
    expect(await reader.simulate(wire, [])).toEqual(failed);
    expect(await reader.simulate(v0.wire, [])).toEqual(failed);
  });

  it('lets a ChainReadError a fakeReader throws leave resolveLookups as it is', async () => {
    const keys = await fixtureKeys();
    const { lookupTable } = await x402Variants(keys);
    const error = new ChainReadError(
      'timeout',
      'getMultipleAccounts',
      'getMultipleAccounts did not answer within 3000 ms',
    );
    const reader = fakeReader({ fail: { lookupTables: error } });
    await expect(resolveLookups(decodeWire(lookupTable.wire, 'base64'), reader)).rejects.toBe(
      error,
    );
    expect(reader.callsTo('lookupTables')).toHaveLength(1);
  });
});
