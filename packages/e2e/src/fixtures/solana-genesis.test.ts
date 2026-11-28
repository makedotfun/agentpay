import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, getBase58Decoder, unwrapOption } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  AccountState,
  findAssociatedTokenPda,
  getMintDecoder,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accountDump,
  buildGenesis,
  defaultGenesisSpec,
  MINT_RENT,
  MINT_SIZE,
  mintAccountData,
  PAYER_USDC,
  rentExemptLamports,
  SPONSOR_LAMPORTS,
  TOKEN_ACCOUNT_RENT,
  TOKEN_ACCOUNT_SIZE,
  tokenAccountData,
  writeGenesis,
} from './solana-genesis.ts';
import {
  freshSolanaRoles,
  readSolanaKeys,
  rolesFromSet,
  SOLANA_KEYS_FILE,
  SOLANA_ROLE_NAMES,
} from './solana-keys.ts';

let run: string;
beforeEach(() => {
  run = mkdtempSync(join(tmpdir(), 'e2e-solana-genesis-'));
});
afterEach(() => {
  rmSync(run, { recursive: true, force: true });
});

const u64At = (data: Uint8Array, offset: number): bigint =>
  Buffer.from(data).readBigUInt64LE(offset);
const keyAt = (data: Uint8Array, offset: number): string =>
  getBase58Decoder().decode(data.subarray(offset, offset + 32));

describe('rent', () => {
  it('is (128 + size) x 3480 x 2 lamports: 1 461 600 for a mint, 2 039 280 for a token account', () => {
    expect(rentExemptLamports(MINT_SIZE)).toBe(1_461_600n);
    expect(rentExemptLamports(TOKEN_ACCOUNT_SIZE)).toBe(2_039_280n);
    expect(MINT_RENT).toBe(1_461_600n);
    expect(TOKEN_ACCOUNT_RENT).toBe(2_039_280n);
  });
});

describe('account layouts', () => {
  it('writes an 82-byte initialized mint with no mint or freeze authority', () => {
    const data = mintAccountData(1_234_567n, 6);
    expect(data.length).toBe(82);
    expect(Buffer.from(data).readUInt32LE(0)).toBe(0); // mint_authority: None
    expect(u64At(data, 36)).toBe(1_234_567n);
    expect(data[44]).toBe(6);
    expect(data[45]).toBe(1);
    expect(Buffer.from(data).readUInt32LE(46)).toBe(0); // freeze_authority: None
    const mint = getMintDecoder().decode(data);
    expect(unwrapOption(mint.mintAuthority)).toBeNull();
    expect(mint.supply).toBe(1_234_567n);
  });

  it('writes a 165-byte initialized token account with no delegate or close authority', async () => {
    const roles = await freshSolanaRoles({ run, surface: null });
    const mint = roles.OWNER.address;
    const data = tokenAccountData(mint, roles.PAYER.address, 42n);
    expect(data.length).toBe(165);
    expect(keyAt(data, 0)).toBe(mint);
    expect(keyAt(data, 32)).toBe(roles.PAYER.address);
    expect(u64At(data, 64)).toBe(42n);
    expect(Buffer.from(data).readUInt32LE(72)).toBe(0); // delegate: None
    expect(data[108]).toBe(1); // Initialized
    expect(Buffer.from(data).readUInt32LE(109)).toBe(0); // is_native: None
    expect(u64At(data, 121)).toBe(0n);
    expect(Buffer.from(data).readUInt32LE(129)).toBe(0); // close_authority: None
    const token = getTokenDecoder().decode(data);
    expect(token.state).toBe(AccountState.Initialized);
  });
});

describe('buildGenesis', () => {
  it('funds the PAYER with USDC and no lamports, and each sponsor with 100 SOL', async () => {
    const roles = await freshSolanaRoles({ run, surface: null });
    const g = await buildGenesis(defaultGenesisSpec(roles));
    expect(g.decimals).toBe(6);
    expect(g.supply).toBe(PAYER_USDC);
    const [ata] = await findAssociatedTokenPda({
      owner: roles.PAYER.address,
      mint: g.mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    expect(g.tokenAccounts).toEqual({ [roles.PAYER.address]: ata });
    expect(g.balances).toEqual({ [roles.PAYER.address]: PAYER_USDC });

    const [mint, payerAta, ...sol] = g.accounts;
    expect(mint).toMatchObject({ label: 'mint', address: g.mint, owner: TOKEN_PROGRAM_ADDRESS });
    expect(mint?.lamports).toBe(MINT_RENT);
    expect(getMintDecoder().decode(mint?.data ?? new Uint8Array()).supply).toBe(PAYER_USDC);
    expect(payerAta).toMatchObject({ address: ata, owner: TOKEN_PROGRAM_ADDRESS });
    expect(payerAta?.lamports).toBe(TOKEN_ACCOUNT_RENT);
    const token = getTokenDecoder().decode(payerAta?.data ?? new Uint8Array());
    expect(token.owner).toBe(roles.PAYER.address);
    expect(token.amount).toBe(PAYER_USDC);
    expect(sol.map((a) => [a.address, a.owner, a.lamports])).toEqual(
      [roles.SPONSOR, roles.HOUSE, roles.RELAY].map((r) => [
        r.address,
        SYSTEM_PROGRAM_ADDRESS,
        SPONSOR_LAMPORTS,
      ]),
    );
    const addresses = g.accounts.map((a) => a.address);
    expect(addresses).not.toContain(roles.PAYER.address);
    expect(addresses).not.toContain(roles.PAYEE.address);
  });

  it('sums every holder into the fixed supply, and refuses an address named twice', async () => {
    const roles = await freshSolanaRoles({ run, surface: null });
    const g = await buildGenesis({
      tokens: [
        { owner: roles.PAYER.address, amount: 5n },
        { owner: roles.OWNER.address, amount: 7n },
      ],
      lamports: [],
      decimals: 2,
    });
    expect(g.supply).toBe(12n);
    expect(g.decimals).toBe(2);
    await expect(
      buildGenesis({
        tokens: [
          { owner: roles.PAYER.address, amount: 1n },
          { owner: roles.PAYER.address, amount: 1n },
        ],
        lamports: [],
      }),
    ).rejects.toThrow(/token holder .* twice/);
    await expect(
      buildGenesis({
        tokens: [],
        lamports: [
          { address: roles.HOUSE.address, lamports: 1n },
          { address: roles.HOUSE.address, lamports: 1n },
        ],
      }),
    ).rejects.toThrow(/twice/);
    await expect(
      buildGenesis({ tokens: [], lamports: [{ address: roles.HOUSE.address, lamports: 0n }] }),
    ).rejects.toThrow(/must be positive/);
  });
});

describe('writeGenesis', () => {
  it('writes one --account dump per account and returns the flags in genesis order', async () => {
    const roles = await freshSolanaRoles({ run, surface: null });
    const g = await buildGenesis(defaultGenesisSpec(roles));
    const dir = join(run, 'solana-genesis');
    const args = writeGenesis(dir, g);
    expect(args.length).toBe(g.accounts.length * 3);
    g.accounts.forEach((account, i) => {
      expect(args[i * 3]).toBe('--account');
      expect(args[i * 3 + 1]).toBe(account.address);
      const file = args[i * 3 + 2] as string;
      expect(file).toBe(join(dir, `${account.label}.json`));
      const dump = JSON.parse(readFileSync(file, 'utf8'));
      expect(dump).toEqual(accountDump(account));
      expect(dump.pubkey).toBe(account.address);
      expect(dump.account.space).toBe(account.data.length);
      expect(Buffer.from(dump.account.data[0], 'base64')).toEqual(Buffer.from(account.data));
      expect(dump.account.data[1]).toBe('base64');
      expect(dump.account.executable).toBe(false);
    });
    const mintDump = JSON.parse(readFileSync(join(dir, 'mint.json'), 'utf8'));
    expect(mintDump.account).toMatchObject({ lamports: 1_461_600, space: 82 });
  });

  it('no dump carries a byte of any role seed', async () => {
    const roles = await freshSolanaRoles({ run, surface: null });
    writeGenesis(join(run, 'solana-genesis'), await buildGenesis(defaultGenesisSpec(roles)));
    const seeds = Object.values(readSolanaKeys(run)?.sets[0]?.roles ?? {}).map((r) => r.seed);
    expect(seeds.length).toBe(6);
    const dumps = readdirSync(join(run, 'solana-genesis')).map((f) =>
      readFileSync(join(run, 'solana-genesis', f), 'utf8'),
    );
    for (const seed of seeds) {
      const b64 = Buffer.from(seed, 'hex').toString('base64');
      const b58 = getBase58Decoder().decode(Buffer.from(seed, 'hex'));
      for (const text of dumps) {
        expect(text).not.toContain(seed);
        expect(text).not.toContain(b64);
        expect(text).not.toContain(b58);
      }
    }
  });
});

describe('freshSolanaRoles', () => {
  it('makes six distinct keys and keeps them in solana-keys.json, mode 0600', async () => {
    const roles = await freshSolanaRoles({ run, surface: 'solana-ready' });
    const file = join(run, SOLANA_KEYS_FILE);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(join(run, 'keys.json'))).toBe(false);
    const doc = readSolanaKeys(run);
    expect(doc?.cluster).toBe('solana-test-validator');
    expect(doc?.version).toBe('3.1.10');
    expect(doc?.sets).toHaveLength(1);
    const set = doc?.sets[0];
    expect(set?.surface).toBe('solana-ready');
    expect(Object.keys(set?.roles ?? {})).toEqual([...SOLANA_ROLE_NAMES]);
    expect(new Set(SOLANA_ROLE_NAMES.map((r) => roles[r].address)).size).toBe(6);
    for (const r of SOLANA_ROLE_NAMES) {
      expect(set?.roles[r].address).toBe(roles[r].address);
      expect(set?.roles[r].seed).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('appends a second set, and reads each set back to the same signers', async () => {
    const first = await freshSolanaRoles({ run, surface: 'a' });
    const second = await freshSolanaRoles({ run, surface: 'b' });
    const doc = readSolanaKeys(run);
    expect(doc?.sets.map((s) => s.surface)).toEqual(['a', 'b']);
    const back = await rolesFromSet(doc?.sets[0] as NonNullable<typeof doc>['sets'][number]);
    for (const r of SOLANA_ROLE_NAMES) {
      expect(back[r].address).toBe(first[r].address);
      expect(back[r].address).not.toBe(second[r].address);
    }
  });

  it('refuses two roles with one address, before writing anything', async () => {
    const same = new Uint8Array(32).fill(7);
    await expect(
      freshSolanaRoles({ run, surface: null, generate: () => new Uint8Array(same) }),
    ).rejects.toThrow(/share the address/);
    expect(readSolanaKeys(run)).toBeNull();
  });

  it('refuses a stored seed that no longer derives its address', async () => {
    await freshSolanaRoles({ run, surface: null });
    const set = readSolanaKeys(run)?.sets[0] as NonNullable<
      ReturnType<typeof readSolanaKeys>
    >['sets'][number];
    const tampered = {
      ...set,
      roles: {
        ...set.roles,
        PAYER: { ...set.roles.PAYER, address: set.roles.HOUSE.address as Address },
      },
    };
    await expect(rolesFromSet(tampered)).rejects.toThrow(/role PAYER/);
  });
});
