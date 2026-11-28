import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, none, type Option, some } from '@solana/kit';
import { AccountState, getTokenEncoder } from '@solana-program/token';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { associatedTokenAddress } from '../fixtures/solana-genesis.ts';
import { freshSolanaRoles, type SolanaRoles } from '../fixtures/solana-keys.ts';
import {
  checkSolanaFunds,
  type FundsReader,
  readSolanaFunds,
  type SignedTxRead,
  type TokenAccountRead,
} from './solana-funds.ts';

let run: string;
let roles: SolanaRoles;
let mint: Address;
let payerAta: Address;

beforeEach(async () => {
  run = mkdtempSync(join(tmpdir(), 'e2e-solana-funds-'));
  roles = await freshSolanaRoles({ run, surface: null });
  mint = roles.OWNER.address; // any address serves as the mint in a synthetic chain
  payerAta = await associatedTokenAddress(roles.PAYER.address, mint);
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

interface TokenState {
  address: Address;
  owner: Address;
  amount: bigint;
  mint?: Address;
  delegate?: Option<Address>;
  closeAuthority?: Option<Address>;
}

const encode = (t: TokenState): TokenAccountRead => ({
  address: t.address,
  data: new Uint8Array(
    getTokenEncoder().encode({
      mint: t.mint ?? mint,
      owner: t.owner,
      amount: t.amount,
      delegate: t.delegate ?? none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: t.delegate && t.delegate.__option === 'Some' ? 10n : 0n,
      closeAuthority: t.closeAuthority ?? none(),
    }),
  ),
});

/** A synthetic chain: token accounts, lamport balances and the payer's signed transactions. */
function chain(state: {
  tokens: TokenState[];
  lamports?: Record<string, bigint>;
  txs?: Record<string, SignedTxRead>;
}): FundsReader {
  return {
    balance: async (a) => state.lamports?.[a] ?? 0n,
    tokenAccounts: async (owner, m) =>
      state.tokens.filter((t) => t.owner === owner && (!m || (t.mint ?? mint) === m)).map(encode),
    tokenAccount: async (a) => {
      const t = state.tokens.find((x) => x.address === a);
      return t ? encode(t) : null;
    },
    // newest first, as getSignaturesForAddress answers
    signatures: async () => Object.keys(state.txs ?? {}).reverse(),
    transaction: async (sig) => state.txs?.[sig] ?? null,
  };
}

const sponsors = (): Record<string, Address> => ({
  SPONSOR: roles.SPONSOR.address,
  HOUSE: roles.HOUSE.address,
  RELAY: roles.RELAY.address,
});

const signedBy = (signers: Address[], others: Address[], pre: bigint[], post: bigint[]) =>
  ({
    accountKeys: [...signers, ...others],
    numRequiredSignatures: signers.length,
    preBalances: pre,
    postBalances: post,
  }) satisfies SignedTxRead;

const check = (reader: FundsReader) =>
  checkSolanaFunds({
    reader,
    run,
    payer: roles.PAYER.address,
    sponsors: sponsors(),
    mint,
    payerTokenAccounts: [payerAta],
    surface: 'solana-ready',
  });

describe('checkSolanaFunds', () => {
  it('holds when sponsors only paid fees: lists every tx the payer signed, oldest first', async () => {
    const report = await check(
      chain({
        tokens: [
          { address: payerAta, owner: roles.PAYER.address, amount: 999n },
          // a sponsor may own an empty token account of the mint, and any of another mint
          { address: roles.PAYEE.address, owner: roles.SPONSOR.address, amount: 0n },
          {
            address: roles.OWNER.address,
            owner: roles.HOUSE.address,
            amount: 5n,
            mint: roles.PAYEE.address,
          },
        ],
        lamports: { [roles.SPONSOR.address]: 10n ** 11n },
        txs: {
          first: signedBy(
            [roles.SPONSOR.address, roles.PAYER.address],
            [payerAta],
            [100n, 0n, 0n],
            [90n, 0n, 0n],
          ),
          // the payer as a read-only account of someone else's transaction is not its signature
          second: signedBy([roles.SPONSOR.address], [roles.PAYER.address], [90n, 7n], [80n, 7n]),
        },
      }),
    );
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.payerSigned).toEqual(['first']);
    expect(report.payerTokenAccounts).toEqual([payerAta]);
    expect(readSolanaFunds(run)).toMatchObject({
      ok: true,
      violations: [],
      checks: [{ surface: 'solana-ready', ok: true, violations: 0, payerSigned: 1 }],
    });
  });

  it('flags a sponsor that holds any of the mint', async () => {
    const report = await check(
      chain({
        tokens: [
          { address: payerAta, owner: roles.PAYER.address, amount: 1n },
          { address: roles.PAYEE.address, owner: roles.RELAY.address, amount: 3n },
        ],
      }),
    );
    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      {
        surface: 'solana-ready',
        rule: 'sponsor-holds-mint',
        detail: `RELAY ${roles.RELAY.address} holds 3 of ${mint}`,
      },
    ]);
  });

  it('flags a sponsor as delegate or close authority of a payer token account', async () => {
    const report = await check(
      chain({
        tokens: [
          {
            address: payerAta,
            owner: roles.PAYER.address,
            amount: 1n,
            delegate: some(roles.SPONSOR.address),
            closeAuthority: some(roles.HOUSE.address),
          },
        ],
      }),
    );
    expect(report.violations.map((v) => v.rule)).toEqual([
      'sponsor-delegate',
      'sponsor-close-authority',
    ]);
    expect(report.violations[0]?.detail).toContain(`SPONSOR ${roles.SPONSOR.address}`);
    expect(report.violations[1]?.detail).toContain(`HOUSE ${roles.HOUSE.address}`);
  });

  it('allows a delegate that is no sponsor (an allowance the owner granted)', async () => {
    const report = await check(
      chain({
        tokens: [
          {
            address: payerAta,
            owner: roles.PAYER.address,
            amount: 1n,
            delegate: some(roles.PAYEE.address),
          },
        ],
      }),
    );
    expect(report.violations).toEqual([]);
  });

  it("flags the payer's known token account once a sponsor owns it", async () => {
    const report = await check(
      chain({ tokens: [{ address: payerAta, owner: roles.HOUSE.address, amount: 0n }] }),
    );
    expect(report.violations).toEqual([
      {
        surface: 'solana-ready',
        rule: 'payer-account-owner',
        detail: `${payerAta} is owned by HOUSE ${roles.HOUSE.address}, not the payer ${roles.PAYER.address}`,
      },
    ]);
  });

  it('flags lamports on the payer now, and at any transaction it signed', async () => {
    const report = await check(
      chain({
        tokens: [{ address: payerAta, owner: roles.PAYER.address, amount: 1n }],
        lamports: { [roles.PAYER.address]: 5_000n },
        txs: {
          funded: signedBy([roles.PAYER.address], [], [5_000n], [0n]),
          clean: signedBy([roles.SPONSOR.address, roles.PAYER.address], [], [9n, 0n], [8n, 0n]),
        },
      }),
    );
    expect(report.violations.map((v) => [v.rule, v.detail])).toEqual([
      ['payer-lamports', `the payer ${roles.PAYER.address} holds 5000 lamports`],
      ['payer-signed-with-lamports', 'funded: the payer held 5000 before and 0 after'],
    ]);
    expect(report.payerSigned).toEqual(['funded', 'clean']);
  });

  it('merges every check into solana-funds.json; one violation turns it false for the run', async () => {
    await check(chain({ tokens: [{ address: payerAta, owner: roles.PAYER.address, amount: 1n }] }));
    await check(
      chain({
        tokens: [{ address: payerAta, owner: roles.PAYER.address, amount: 1n }],
        lamports: { [roles.PAYER.address]: 1n },
      }),
    );
    const doc = readSolanaFunds(run);
    expect(doc?.ok).toBe(false);
    expect(doc?.checks.map((c) => [c.ok, c.violations])).toEqual([
      [true, 0],
      [false, 1],
    ]);
    expect(doc?.violations.map((v) => v.rule)).toEqual(['payer-lamports']);
  });
});
