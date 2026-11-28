import { FailureAnswerSchema, USDC_MINT_MAINNET } from '@agentpay/solana/contract';
import type { DecodedTransaction, InstructionView } from '@agentpay/solana/decode';
import { makefunKeys, randomAddress, tokenAccountOf } from '@agentpay/solana/fixtures-makefun';
import type {
  AccountOwnerInfo,
  ChainReader,
  SimulatedInnerTransfer,
  SimulationResult,
} from '@agentpay/solana/gate';
import { describe, expect, it } from 'vitest';
import type { VaultEnvelope } from '../envelope.ts';
import type { Successor } from '../vault.ts';
import {
  innerLegTransfers,
  legTo,
  ownLegs,
  retiredAddressNote,
  retiredRefusal,
  retiredSignedNote,
  sendsWalletSol,
  successorsOf,
  tokenText,
} from './retired.ts';

/**
 * A retired wallet's words and its own legs, with no vault and no chain: a
 * vault that answers only `successorOf`, a transaction stated by its classified instructions, and
 * a reader that answers only `accountOwners`.
 */

const AT = '2026-11-24T12:00:00.000Z';
const RETIRED = {
  name: 'solana',
  address: 'Old1111111111111111111111111111111111111111',
  retired: AT,
};

function envelope(e: { name: string; address: string; retired?: string }): VaultEnvelope {
  return e as unknown as VaultEnvelope;
}

/** A vault holding `chain`: each wallet's recorded successor. */
function vaultOf(chain: Record<string, Successor | undefined>) {
  return { successorOf: (name: string) => chain[name] };
}

const SECOND: Successor = {
  name: 'solana-2',
  address: 'Second111111111111111111111111111111111111',
  at: AT,
};
const THIRD: Successor = {
  name: 'solana-3',
  address: 'Third1111111111111111111111111111111111111',
  at: AT,
};

describe("a retired wallet's words", () => {
  const vault = vaultOf({ solana: SECOND });
  const retired = envelope(RETIRED);

  it('say what it still signs, for any refusal, with no command to run', () => {
    for (const act of [
      { kind: 'text' },
      { kind: 'tokens_out' },
      { kind: 'own_leg', sends: '25 USDC', to: 'Fund', repays: false },
      { kind: 'held', rule: 'unlisted_program_instruction' },
      { kind: 'pay' },
      { kind: 'send' },
    ] as const) {
      const f = FailureAnswerSchema.parse(retiredRefusal(vault, retired, act));
      expect(f).toMatchObject({ exit: 3, rule: 'wallet_retired', successor: SECOND.address });
      expect(f.why).toContain(`wallet solana was retired at ${AT}`);
      expect(f.why).toContain(
        'It still signs its transfer to solana-2, and a transaction whose token transfers of its ' +
          'own, if any, go only to solana-2 or to a destination its owner listed, such as a claim ' +
          'or a deposit coming back',
      );
      expect(f.why).toContain('names solana-2 instead');
      expect(f.why).not.toMatch(/\brun\b/);
      expect(f.why).not.toContain('agentpay ');
    }
  });

  it('say what this transaction did that it does not do', () => {
    const why = (act: Parameters<typeof retiredRefusal>[2]) =>
      retiredRefusal(vault, retired, act).why;
    expect(why({ kind: 'tokens_out' })).toContain(
      'signs no token transfer of its own but to its successor or a destination its owner ' +
        'listed, and this one moves a token out of it',
    );
    expect(why({ kind: 'own_leg', sends: '25 USDC', to: 'Fund1', repays: false })).toContain(
      'and this one sends 25 USDC to Fund1:',
    );
    // A deduction for SOL fronted to it: said so, and that it claims with SOL of its own.
    const repays = why({ kind: 'own_leg', sends: '0.5 USDC', to: 'Prize1', repays: true });
    expect(repays).toContain(
      'and this one sends 0.5 USDC to Prize1 out of what it claims, paying back SOL fronted to ' +
        'it: it takes no such deduction, and claims with SOL of its own',
    );
    expect(why({ kind: 'held', rule: 'unlisted_program_instruction' })).toContain(
      'is never held for the owner, and this transaction was (unlisted_program_instruction)',
    );
    expect(why({ kind: 'text' })).toContain('and signs no text:');
    expect(why({ kind: 'pay' })).toContain('and pays nothing:');
    expect(why({ kind: 'send' })).toContain('and sends nothing:');
  });

  it('a wallet with no successor recorded signs nothing, exit 3 no_wallet', () => {
    const f = retiredRefusal(vaultOf({}), retired, { kind: 'tokens_out' });
    expect(f).toMatchObject({ exit: 3, rule: 'no_wallet' });
    expect(f).not.toHaveProperty('successor');
  });

  it("the address note says what it signs, in the refusal's terms", () => {
    expect(retiredAddressNote(vault, retired)).toContain(
      'it signs only its transfer to solana-2 and a transaction whose token transfers of its own, ' +
        'if any, go only to solana-2 or to a destination its owner listed',
    );
  });

  it('the signed note says what waits for the sweep, then what came in and each leg', () => {
    const plain = retiredSignedNote(vault, retired, { cameIn: ['25 USDC'], legs: [], stays: true });
    expect(plain).toBe(
      `wallet solana was retired at ${AT}: it signed this transaction because it holds no token ` +
        'transfer of its own and loses no token, net; the USDC it collects waits in it until the ' +
        `sweep moves it to its successor solana-2 (${SECOND.address}): agentpay wallet rotate ` +
        '--wallet solana --sweep; 25 USDC came in to it',
    );
    const forwarded = retiredSignedNote(vault, retired, {
      cameIn: ['25 USDC'],
      legs: [{ sends: '25 USDC', to: 'Payout1, a payout wallet its owner listed' }],
      stays: false,
    });
    expect(forwarded).toBe(
      `wallet solana was retired at ${AT}: it signed this transaction because every token ` +
        'transfer of its own in it goes to its successor or to a destination its owner listed, ' +
        'and it loses no more of a mint, net, than those transfers send; 25 USDC came in to it; ' +
        'it sent 25 USDC on to Payout1, a payout wallet its owner listed',
    );
    // A claim request: nothing came in, nothing waits.
    expect(retiredSignedNote(vault, retired, { cameIn: [], legs: [], stays: false })).toBe(
      `wallet solana was retired at ${AT}: it signed this transaction because it holds no token ` +
        'transfer of its own and loses no token, net; nothing came in to it',
    );
  });

  it('the signed note names the first five legs and counts the rest', () => {
    const legs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ sends: `${i + 1} USDC`, to: `Payout${i + 1}` }));
    const at = (n: number) =>
      retiredSignedNote(vault, retired, { cameIn: [], legs: legs(n), stays: false });
    const five = at(5);
    expect(five).toContain('; it sent 5 USDC on to Payout5');
    expect(five).not.toContain('more transfer');
    const six = at(6);
    expect(six).toContain(
      '; it sent 5 USDC on to Payout5; and 1 more transfer of its own, on the same terms',
    );
    expect(six).not.toContain('Payout6');
    expect(at(200)).toMatch(/; and 195 more transfers of its own, on the same terms$/);
  });

  it('amounts: the chain’s USDC in USDC, another mint in base units', () => {
    expect(tokenText(USDC_MINT_MAINNET, 25_000_000n, USDC_MINT_MAINNET)).toBe('25 USDC');
    expect(tokenText(USDC_MINT_MAINNET, 500_000n, USDC_MINT_MAINNET)).toBe('0.5 USDC');
    expect(tokenText(USDC_MINT_MAINNET, 1n, USDC_MINT_MAINNET)).toBe('0.000001 USDC');
    expect(tokenText('Mint1', 7n, USDC_MINT_MAINNET)).toBe('7 base units of Mint1');
    expect(tokenText(USDC_MINT_MAINNET, 7n, null)).toBe(`7 base units of ${USDC_MINT_MAINNET}`);
  });

  it('its successors: the recorded one, and the wallet in its place now', () => {
    expect(successorsOf(vault, retired)).toEqual([SECOND.address]);
    const twice = vaultOf({ solana: SECOND, 'solana-2': THIRD });
    expect(successorsOf(twice, retired)).toEqual([SECOND.address, THIRD.address]);
    expect(successorsOf(vaultOf({}), retired)).toEqual([]);
  });
});

describe("a retired wallet's own legs", () => {
  /** A transaction stated by its instructions alone; only what `ownLegs` reads is filled. */
  function transaction(instructions: readonly Partial<InstructionView>[]): DecodedTransaction {
    return {
      accounts: [],
      instructions: instructions.map((ix, index) => ({ index, accounts: [], ...ix })),
    } as unknown as DecodedTransaction;
  }

  /** A reader answering `accountOwners` from `owners`, counting its calls. */
  function readerOf(owners: Record<string, AccountOwnerInfo>) {
    const asked: string[][] = [];
    const reader: Pick<ChainReader, 'accountOwners'> = {
      accountOwners: async (addresses) => {
        asked.push([...addresses]);
        return new Map(addresses.map((a) => [a, owners[a] ?? null]));
      },
    };
    return { reader, asked };
  }

  it('tells each leg by its destination’s owner: successor, payout wallet, send_to, or nobody', async () => {
    const k = await makefunKeys();
    const wallet = k.wallet.address;
    const mint = USDC_MINT_MAINNET;
    const source = await tokenAccountOf(wallet);
    const leg = async (owner: string, amount: bigint) => ({
      kind: 'token-transfer-checked' as const,
      source,
      mint,
      destination: await tokenAccountOf(owner as never),
      authority: wallet,
      amount,
    });
    // A token account no derivation names, owned by the fund on the chain.
    const pot = randomAddress();
    const { reader, asked } = readerOf({
      [pot]: {
        programOwner: 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw',
        lamports: 1n,
        token: {
          owner: k.fund.address,
          mint,
          delegate: null,
          delegatedAmount: 0n,
          closeAuthority: null,
          amount: 0n,
        },
      },
    } as unknown as Record<string, AccountOwnerInfo>);
    const decoded = transaction([
      await leg(k.other.address, 1n),
      await leg(k.payout.address, 2n),
      await leg(k.creator.address, 3n),
      { ...(await leg(k.stranger.address, 4n)) },
      {
        kind: 'token-transfer-checked',
        source,
        mint,
        destination: pot,
        authority: wallet,
        amount: 5n,
      },
      // Another key's transfer is not a leg of its own.
      { ...(await leg(k.payout.address, 6n)), authority: k.houseFeePayer.address },
      // A create names the owner of an account this transaction makes.
      {
        kind: 'ata-create-idempotent',
        payer: k.houseFeePayer.address,
        ata: await tokenAccountOf(k.stranger.address),
        owner: k.stranger.address,
        mint,
      },
    ] as never);

    const legs = await ownLegs({
      decoded,
      wallet,
      successors: [k.other.address],
      payoutWallets: [k.payout.address],
      sendTo: [k.creator.address],
      reader,
    });

    expect(legs.map((l) => [l.amount, l.owner, l.allowedBy])).toEqual([
      [1n, k.other.address, 'successor'],
      [2n, k.payout.address, 'payout'],
      [3n, k.creator.address, 'send_to'],
      [4n, k.stranger.address, null],
      [5n, k.fund.address, null],
    ]);
    // Only the account no derivation or create told was read.
    expect(asked).toEqual([[pot]]);

    const named = vaultOf({ solana: { name: 'solana-2', address: k.other.address, at: AT } });
    const retired = envelope(RETIRED);
    expect(legs.map((l) => legTo(named, retired, l))).toEqual([
      `its successor solana-2 (${k.other.address})`,
      `${k.payout.address}, a payout wallet its owner listed`,
      `${k.creator.address}, an address its owner listed in send_to`,
      k.stranger.address,
      k.fund.address,
    ]);
  });

  it('no leg of its own reads nothing; a System transfer to it is SOL fronted to it', async () => {
    const { reader, asked } = readerOf({});
    const decoded = transaction([
      { kind: 'system-transfer', from: 'Prize1', to: 'Wallet1', lamports: 5n },
    ] as never);
    expect(
      await ownLegs({
        decoded,
        wallet: 'Wallet1',
        successors: [],
        payoutWallets: [],
        sendTo: [],
        reader,
      }),
    ).toEqual([]);
    expect(asked).toEqual([]);
    expect(sendsWalletSol(decoded, 'Wallet1')).toBe(true);
    expect(sendsWalletSol(decoded, 'Prize1')).toBe(false);
  });
});

describe("a retired wallet's own legs inside a program's call", () => {
  type Simulated = Extract<SimulationResult, { ok: true }>;
  type Addressed = SimulatedInnerTransfer['source'];
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw' as Addressed;
  const mint = USDC_MINT_MAINNET as Addressed;

  /** A simulation of a transaction over `accounts` whose token rows are `rows`. */
  function simulated(
    accounts: readonly string[],
    rows: Simulated['preTokenBalances'],
    innerTransfers?: readonly SimulatedInnerTransfer[],
  ) {
    const simulation: Simulated = {
      ok: true,
      unitsConsumed: null,
      preLamports: [],
      postLamports: [],
      preTokenBalances: rows,
      postTokenBalances: [],
      postAccounts: [],
      logs: [],
      ...(innerTransfers === undefined ? {} : { innerTransfers }),
    };
    const decoded = {
      accounts: accounts.map((address) => ({ address })),
      instructions: [],
    } as unknown as DecodedTransaction;
    return { simulation, decoded };
  }

  function inner(t: Partial<SimulatedInnerTransfer>): SimulatedInnerTransfer {
    return {
      index: 0,
      program: TOKEN,
      source: randomAddress(),
      destination: randomAddress(),
      authority: randomAddress(),
      mint: null,
      amount: 1n,
      ...t,
    };
  }

  it("takes the transfers the wallet authorises, a plain Transfer's mint from the token rows", async () => {
    const k = await makefunKeys();
    const wallet = k.wallet.address;
    const own = await tokenAccountOf(wallet);
    const toSuccessor = await tokenAccountOf(k.other.address);
    const toFund = await tokenAccountOf(k.fund.address);
    const { simulation, decoded } = simulated(
      [wallet, own, toFund],
      [{ accountIndex: 1, mint, owner: wallet, amount: 25n }],
      [
        // The program's own payout into the wallet: not its leg.
        inner({ destination: own, authority: randomAddress(), mint, amount: 25n }),
        inner({ source: own, destination: toFund, authority: wallet, amount: 20n }),
        inner({ source: own, destination: toSuccessor, authority: wallet, mint, amount: 5n }),
      ],
    );

    const read = innerLegTransfers(simulation, decoded, wallet);
    expect(read).toEqual({
      ok: true,
      transfers: [
        { mint, amount: 20n, source: own, destination: toFund },
        { mint, amount: 5n, source: own, destination: toSuccessor },
      ],
    });
    if (!read.ok) return;

    const legs = await ownLegs({
      decoded: { accounts: [], instructions: [] } as unknown as DecodedTransaction,
      wallet,
      successors: [k.other.address],
      payoutWallets: [],
      sendTo: [],
      reader: {
        accountOwners: async (addresses) =>
          new Map(
            addresses.map((a) => [
              a,
              a === toFund
                ? ({
                    programOwner: TOKEN,
                    lamports: 1n,
                    token: {
                      owner: k.fund.address,
                      mint,
                      delegate: null,
                      delegatedAmount: 0n,
                      closeAuthority: null,
                      amount: 0n,
                    },
                  } as unknown as AccountOwnerInfo)
                : null,
            ]),
          ),
      },
      inner: read.transfers,
    });
    expect(legs.map((l) => [l.amount, l.owner, l.allowedBy])).toEqual([
      [20n, k.fund.address, null],
      [5n, k.other.address, 'successor'],
    ]);
  });

  it('cannot be judged without the inner instructions, or with a mint the rows do not tell', () => {
    const wallet = randomAddress();
    const unanswered = simulated([wallet], []);
    const none = innerLegTransfers(unanswered.simulation, unanswered.decoded, wallet);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.why).toContain('the node did not answer the inner instructions');
    }

    const unknown = simulated([wallet], [], [inner({ authority: wallet })]);
    const mintless = innerLegTransfers(unknown.simulation, unknown.decoded, wallet);
    expect(mintless.ok).toBe(false);
    if (!mintless.ok) expect(mintless.why).toContain('does not say which mint');

    // A program's own transfer needs no mint: it is not the wallet's.
    const theirs = simulated([wallet], [], [inner({})]);
    expect(innerLegTransfers(theirs.simulation, theirs.decoded, wallet)).toEqual({
      ok: true,
      transfers: [],
    });
  });
});
