// The Solana actors' pure parts, offline: the payee's serve() config and its readiness check, the
// solana-keygen file the payee and the house read, and the house's transactions and checks. The
// house's door check is run against two independent makers of a door payment (the fixtures'
// `entryFeeX402Door` and agentpay's own `exact` builder) and against each way a payment can be
// wrong. The actors themselves run on the validator in the solana-pay surface.
import { readFileSync, rmSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseServeConfig } from '@agentpay/serve';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import { fakeReader } from '@agentpay/solana/fixtures';
import {
  ENTRY_FEE_MEMO_PREFIX,
  ENTRY_FEE_MEMO_PROGRAM,
  entryFeePlan,
  entryFeeX402Door,
  type MakefunWorld,
  makefunKeys,
  makefunWorld,
} from '@agentpay/solana/fixtures-makefun';
import { buildExactPayment } from '@agentpay/solana/x402';
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Transaction,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getTransferCheckedInstruction } from '@solana-program/token';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ata,
  checkDoorPayment,
  checkIssuedWire,
  type DoorRequirement,
  doorRequirement,
  entryFeeTransaction,
  fillSlot,
  HOUSE_MEMO_PROGRAM,
  worldFor,
} from './solana-house.ts';
import {
  payeeConfig,
  payeeReady,
  SOLANA_PAYEE_PATH,
  SOLANA_PAYEE_PRICE,
  type SolanaPayeeOptions,
  writeKeygenFile,
} from './solana-payee.ts';

const EXECUTOR = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const FEE_TO = '0x00000000000000000000000000000000000000f1';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'e2e-solana-actors-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The wire with `signer`'s slot filled by its signature over the message bytes. */
async function signedBy(transaction: Transaction, signer: KeyPairSigner): Promise<string> {
  const signature = await signBytes(signer.keyPair.privateKey, transaction.messageBytes);
  return getBase64EncodedWireTransaction(fillSlot(transaction, signer.address, signature));
}

describe('the payee', () => {
  const base = async (over: Partial<SolanaPayeeOptions> = {}): Promise<SolanaPayeeOptions> => ({
    name: 'solana-payee',
    rpcUrl: 'http://127.0.0.1:20000',
    network: SOLANA_DEVNET,
    payTo: (await generateKeyPairSigner()).address,
    feePayerKeyFile: join(dir, 'fee-payer.json'),
    feePayer: (await generateKeyPairSigner()).address,
    ...over,
  });

  it("is serve's config: exact on the validator as devnet, relay mode only when asked", async () => {
    const opts = await base({ ataCreationSponsored: true });
    const input = payeeConfig(opts, {
      rpcUrl: 'http://127.0.0.1:1',
      executorKey: EXECUTOR,
      dataDir: dir,
      feeTo: FEE_TO,
    });
    const config = parseServeConfig(input);
    expect(config.relayThirdParty).toBe(false);
    expect(config.fee).toBeUndefined();
    expect(config.routes[`GET ${SOLANA_PAYEE_PATH}`]?.price).toBe(SOLANA_PAYEE_PRICE);
    expect(config.routes[`GET ${SOLANA_PAYEE_PATH}`]?.schemes).toEqual(['exact']);
    expect(config.solana).toMatchObject({
      network: SOLANA_DEVNET,
      payTo: opts.payTo,
      // serve's default: the network's USDC, which is where the surface's genesis puts its mint
      mint: USDC_MINT_DEVNET,
      ataCreationSponsored: true,
    });

    const relay = parseServeConfig(
      payeeConfig(await base({ name: 'solana-relay', relay: { bps: 25, minAmount: 10_000n } }), {
        rpcUrl: 'http://127.0.0.1:1',
        executorKey: EXECUTOR,
        dataDir: dir,
        feeTo: FEE_TO,
      }),
    );
    expect(relay.relayThirdParty).toBe(true);
    expect(relay.fee).toMatchObject({ bps: 25, minAmount: 10_000n });
    expect(relay.solana?.relayRentUsdc).toBeUndefined();
    expect(relay.solana?.ataCreationSponsored).toBe(false);
  });

  it('is ready only when its well-known document names the payee, the fee payer and the mode', async () => {
    const opts = await base();
    const doc = {
      solana: {
        network: SOLANA_DEVNET,
        asset: USDC_MINT_DEVNET,
        payTo: opts.payTo,
        feePayer: opts.feePayer,
      },
    };
    expect(payeeReady(opts, doc)).toEqual(doc.solana);
    expect(payeeReady(opts, {})).toMatch(/no solana object/);
    expect(payeeReady(opts, { solana: { ...doc.solana, feePayer: opts.payTo } })).toMatch(
      /^feePayer /,
    );
    expect(payeeReady(opts, { solana: { ...doc.solana, relay: {} } })).toBe('relay mode is on');
    const relayOpts = { ...opts, relay: { bps: 25, minAmount: 10_000n } };
    expect(payeeReady(relayOpts, doc)).toBe('relay mode is off');
  });

  it('writes a solana-keygen file: 0600, the seed then the public key, the address it names', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const real = await createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(seed));
    const path = writeKeygenFile(join(dir, 'keys'), 'payer', seed, real.address);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'keys')).mode & 0o777).toBe(0o700);
    const bytes = JSON.parse(readFileSync(path, 'utf8')) as number[];
    expect(bytes).toHaveLength(64);
    expect(bytes.slice(0, 32)).toEqual([...seed]);
    const loaded = await createKeyPairSignerFromBytes(Uint8Array.from(bytes));
    expect(loaded.address).toBe(real.address);
    expect(() => writeKeygenFile(dir, 'short', new Uint8Array(31), real.address)).toThrow(/32/);
  });
});

describe('the house', () => {
  let world: MakefunWorld;
  let wallet: KeyPairSigner;
  let house: KeyPairSigner;
  const mint = USDC_MINT_DEVNET as Address;
  const blockhash = 'EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k' as Blockhash;

  beforeAll(async () => {
    const keys = await makefunKeys();
    house = keys.houseFeePayer;
    wallet = keys.wallet;
    world = await makefunWorld(keys);
  });

  it('prices a quote for any mint and wallet with the fixtures: the vault and accounts derived for that mint', async () => {
    const mine = await worldFor(world, mint, wallet.address);
    expect(mine.vault).toBe(await ata(world.escrow, mint));
    expect(mine.tokenAccounts.fund).toBe(await ata(world.keys.fund.address, mint));
    const q = entryFeePlan(mine, { amount: 5_000_000n, fund: 750_000n, creator: 500_000n });
    expect(q.memo).toBe(`${ENTRY_FEE_MEMO_PREFIX}paid-bounty`);
    expect([q.pot, q.fund, q.creator]).toEqual([3_750_000n, 750_000n, 500_000n]);
    expect(q.payerTokenAccount).toBe(await ata(wallet.address, mint));
    expect(HOUSE_MEMO_PROGRAM).toBe(ENTRY_FEE_MEMO_PROGRAM);
  });

  it('issues the house-paid entry fee: legacy, the house first signer and the wallet second, memo then legs, the reference read-only on the pot leg', async () => {
    const q = entryFeePlan(await worldFor(world, mint, wallet.address), {
      amount: 5_000_000n,
      fund: 750_000n,
      creator: 500_000n,
    });
    const tx = entryFeeTransaction({
      quote: q,
      feePayer: house.address,
      blockhash,
      lastValidBlockHeight: 200n,
    });
    expect(Object.keys(tx.signatures)).toEqual([house.address, wallet.address]);
    expect(Object.values(tx.signatures)).toEqual([null, null]);
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (message.version !== 'legacy') throw new Error(`a ${message.version} message`);
    expect(message.lifetimeToken).toBe(blockhash);
    const keys = message.staticAccounts;
    const programs = message.instructions.map((ix) => keys[ix.programAddressIndex]);
    expect(programs[0]).toBe(HOUSE_MEMO_PROGRAM);
    expect(new TextDecoder().decode(Uint8Array.from(message.instructions[0]?.data ?? []))).toBe(
      q.memo,
    );
    const legs = message.instructions.slice(1);
    expect(legs).toHaveLength(3);
    const accountsOf = (i: number) => (legs[i]?.accountIndices ?? []).map((k) => keys[k]);
    expect(accountsOf(0)).toEqual([
      q.payerTokenAccount,
      mint,
      q.vault,
      wallet.address,
      q.reference,
    ]);
    expect(accountsOf(1)[2]).toBe(q.fundAccount);
    expect(accountsOf(2)[2]).toBe(q.creatorAccount);
    // the reference is no signer and not writable: after the writable non-signers
    const index = keys.indexOf(q.reference);
    expect(index).toBeGreaterThanOrEqual(keys.length - message.header.numReadonlyNonSignerAccounts);
  });

  it('takes back only the bytes it issued, its own slot empty, the wallet signature verified', async () => {
    const q = entryFeePlan(await worldFor(world, mint, wallet.address));
    const tx = entryFeeTransaction({
      quote: q,
      feePayer: house.address,
      blockhash,
      lastValidBlockHeight: 200n,
    });
    const issued = Uint8Array.from(tx.messageBytes);
    const wire = await signedBy(tx, wallet);
    const ok = await checkIssuedWire(wire, issued, house.address);
    expect(ok).toMatchObject({ ok: true, wallet: wallet.address });

    const other = entryFeeTransaction({
      quote: entryFeePlan(await worldFor(world, mint, wallet.address)),
      feePayer: house.address,
      blockhash,
      lastValidBlockHeight: 200n,
    });
    expect(
      await checkIssuedWire(await signedBy(other, wallet), issued, house.address),
    ).toMatchObject({ ok: false, error: 'not_issued' });
    expect(
      await checkIssuedWire(getBase64EncodedWireTransaction(tx), issued, house.address),
    ).toMatchObject({ ok: false, error: 'signature' });
    const stranger = await generateKeyPairSigner();
    const forged = getBase64EncodedWireTransaction(
      fillSlot(tx, wallet.address, await signBytes(stranger.keyPair.privateKey, tx.messageBytes)),
    );
    expect(await checkIssuedWire(forged, issued, house.address)).toMatchObject({
      ok: false,
      error: 'signature',
    });
    const bothSigned = await signedBy(
      fillSlot(tx, wallet.address, await signBytes(wallet.keyPair.privateKey, tx.messageBytes)),
      house,
    );
    expect(await checkIssuedWire(bothSigned, issued, house.address)).toMatchObject({
      ok: false,
      error: 'signers',
    });
  });

  it("asks the door's accept: the whole fee to the escrow, the fund's and the creator's splits, the house as fee payer", async () => {
    const q = entryFeePlan(await worldFor(world, mint, wallet.address), {
      amount: 5_000_000n,
      fund: 750_000n,
      creator: 500_000n,
    });
    const input = {
      network: SOLANA_DEVNET,
      mint,
      quote: q,
      escrow: world.escrow,
      feePayer: house.address,
      fundWallet: world.keys.fund.address,
      creatorWallet: world.keys.creator.address,
      blockhash,
      lastValidBlockHeight: 200n,
    };
    expect(doorRequirement({ ...input, splits: true })).toEqual({
      scheme: 'exact',
      network: SOLANA_DEVNET,
      asset: mint,
      amount: '5000000',
      payTo: world.escrow,
      maxTimeoutSeconds: 60,
      extra: {
        feePayer: house.address,
        memo: q.memo,
        recentBlockhash: blockhash,
        lastValidBlockHeight: 200,
        transactionVersions: [0],
        splits: [
          { payTo: world.keys.fund.address, amount: '750000' },
          { payTo: world.keys.creator.address, amount: '500000' },
        ],
      },
    });
    expect(doorRequirement({ ...input, splits: false }).extra.splits).toBeUndefined();
  });

  describe('the static check of a door payment', () => {
    /** A door payment built by hand, each part overridable, the wallet's slot signed. */
    async function door(
      requirement: DoorRequirement,
      change: {
        version?: 'legacy' | 0;
        amounts?: bigint[];
        memo?: string;
        blockhash?: string;
        extra?: Instruction;
        price?: bigint;
        feePayerInLeg?: boolean;
        sign?: boolean;
      } = {},
    ): Promise<string> {
      const splits = requirement.extra.splits ?? [];
      const remainder = splits.reduce(
        (left, s) => left - BigInt(s.amount),
        BigInt(requirement.amount),
      );
      const owners = [requirement.payTo, ...splits.map((s) => s.payTo)] as Address[];
      const amounts = change.amounts ?? [remainder, ...splits.map((s) => BigInt(s.amount))];
      const asset = requirement.asset as Address;
      const source = await ata(wallet.address, asset);
      const legs: Instruction[] = [];
      for (const [i, owner] of owners.entries()) {
        const ix = getTransferCheckedInstruction({
          source,
          mint: asset,
          destination: await ata(owner, asset),
          authority: createNoopSigner(wallet.address),
          amount: amounts[i] ?? 0n,
          decimals: 6,
        });
        legs.push(
          change.feePayerInLeg && i === 0
            ? {
                ...ix,
                accounts: [
                  ...(ix.accounts ?? []),
                  { address: house.address, role: AccountRole.READONLY },
                ],
              }
            : ix,
        );
      }
      const instructions = [
        getSetComputeUnitLimitInstruction({ units: 36_000 }),
        getSetComputeUnitPriceInstruction({ microLamports: change.price ?? 1n }),
        ...legs,
        getAddMemoInstruction(
          { memo: change.memo ?? requirement.extra.memo },
          { programAddress: HOUSE_MEMO_PROGRAM },
        ),
        ...(change.extra === undefined ? [] : [change.extra]),
      ];
      const tx = compileTransaction(
        pipe(
          createTransactionMessage({ version: change.version ?? 0 }),
          (m) => setTransactionMessageFeePayer(house.address, m),
          (m) =>
            setTransactionMessageLifetimeUsingBlockhash(
              {
                blockhash: (change.blockhash ?? requirement.extra.recentBlockhash) as Blockhash,
                lastValidBlockHeight: 200n,
              },
              m,
            ),
          (m) => appendTransactionMessageInstructions(instructions, m),
        ),
      );
      return change.sign === false ? getBase64EncodedWireTransaction(tx) : signedBy(tx, wallet);
    }

    let requirement: DoorRequirement;
    beforeAll(async () => {
      const q = entryFeePlan(await worldFor(world, mint, wallet.address), {
        amount: 5_000_000n,
        fund: 750_000n,
        creator: 500_000n,
      });
      requirement = doorRequirement({
        network: SOLANA_DEVNET,
        mint,
        quote: q,
        escrow: world.escrow,
        feePayer: house.address,
        fundWallet: world.keys.fund.address,
        creatorWallet: world.keys.creator.address,
        blockhash,
        lastValidBlockHeight: 200n,
        splits: true,
      });
    });

    it("accepts the fixtures' door payment (an independent statement of 7.4), the wallet's slot signed", async () => {
      const fixture = entryFeeX402Door(world, { creator: 500_000n });
      const unsigned = getTransactionDecoder().decode(
        getBase64Encoder().encode(fixture.wire),
      ) as Transaction;
      const signed = await signedBy(unsigned, wallet);
      const verdict = await checkDoorPayment(signed, fixture.requirement as DoorRequirement);
      expect(verdict).toMatchObject({ ok: true, client: wallet.address });
      if (verdict.ok)
        expect(verdict.legs.map((l) => l.amount)).toEqual([3_750_000n, 750_000n, 500_000n]);
    });

    it("accepts agentpay's own exact builder's payment for the accept", async () => {
      const payment = await buildExactPayment({
        requirements: requirement,
        payer: wallet.address,
        reader: fakeReader({}),
      });
      const verdict = await checkDoorPayment(
        await signedBy(payment.transaction, wallet),
        requirement,
      );
      expect(verdict).toMatchObject({ ok: true, client: wallet.address });
    });

    it('accepts a live priority fee above the floor, inside the cap the builder states by default', async () => {
      // agentpay's builder prices a payment live, capped at 10 000 micro-lamports unless the
      // challenge states another cap: the house takes anything up to its own, higher one.
      expect(
        await checkDoorPayment(await door(requirement, { price: 10_000n }), requirement),
      ).toMatchObject({ ok: true });
    });

    it('accepts the hand-built baseline', async () => {
      expect(await checkDoorPayment(await door(requirement), requirement)).toMatchObject({
        ok: true,
      });
    });

    it.each([
      ['a legacy message', { version: 'legacy' as const }, 'invalid_exact_svm_payload_transaction'],
      [
        'a leg overpaid',
        { amounts: [3_750_001n, 750_000n, 500_000n] },
        'invalid_exact_svm_payload_amount_mismatch',
      ],
      [
        'the legs swapped',
        { amounts: [750_000n, 3_750_000n, 500_000n] },
        'invalid_exact_svm_payload_amount_mismatch',
      ],
      [
        'another memo',
        { memo: 'make.fun entry fee other' },
        'invalid_exact_svm_payload_memo_mismatch',
      ],
      [
        'another blockhash',
        { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi' },
        'invalid_exact_svm_payload_transaction',
      ],
      [
        'a price over the cap',
        { price: 1_000_000n },
        'invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high',
      ],
      [
        'the fee payer named in a leg',
        { feePayerInLeg: true },
        'invalid_exact_svm_payload_transaction_fee_payer_transferring_funds',
      ],
      [
        'one instruction more',
        { extra: getAddMemoInstruction({ memo: 'x' }, { programAddress: HOUSE_MEMO_PROGRAM }) },
        'invalid_exact_svm_payload_transaction_instructions_length',
      ],
      ["the client's slot empty", { sign: false }, 'invalid_exact_svm_payload_signature_invalid'],
    ])('refuses %s', async (_name, change, error) => {
      expect(await checkDoorPayment(await door(requirement, change), requirement)).toMatchObject({
        ok: false,
        error,
      });
    });

    it('refuses a wire that is no transaction', async () => {
      expect(await checkDoorPayment('AQID', requirement)).toMatchObject({ ok: false });
    });
  });
});
