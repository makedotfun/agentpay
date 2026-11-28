// The Solana counterpart of the custody invariant, checked after a validator surface: a sponsor
// (the facilitator's fee payer, the house, the relay) pays fees and rent and nothing more.
//   - no sponsor holds any of the mint (the sum over its token accounts for the mint is 0)
//   - every token account of the payer is still owned by the payer, and no sponsor is its
//     delegate or close authority
//   - the payer holds 0 lamports now, and held 0 before and after every transaction it signed
// The verdict is merged into `<run>/solana-funds.json`; EVM custody keeps `invariants.json`.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Address,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
  unwrapOption,
} from '@solana/kit';
import { getTokenDecoder, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { currentSurface } from '../lib/env.ts';

export const SOLANA_FUNDS_FILE = 'solana-funds.json';

export type SolanaFundsRule =
  | 'sponsor-holds-mint'
  | 'payer-account-owner'
  | 'sponsor-delegate'
  | 'sponsor-close-authority'
  | 'payer-lamports'
  | 'payer-signed-with-lamports';

export interface SolanaFundsViolation {
  surface: string;
  rule: SolanaFundsRule;
  detail: string;
}

export interface TokenAccountRead {
  address: Address;
  /** The token program's 165-byte account. */
  data: Uint8Array;
}

export interface SignedTxRead {
  /** Static account keys, signers first. */
  accountKeys: Address[];
  numRequiredSignatures: number;
  preBalances: bigint[];
  postBalances: bigint[];
}

/** The chain reads the check makes; `fundsReaderOf` serves them from a kit RPC. */
export interface FundsReader {
  balance(address: Address): Promise<bigint>;
  /** Token accounts `owner` owns under the legacy token program, for `mint` when given. */
  tokenAccounts(owner: Address, mint?: Address): Promise<TokenAccountRead[]>;
  /** A token account by address, or null when it does not exist. */
  tokenAccount(address: Address): Promise<TokenAccountRead | null>;
  /** Every signature that touched `address`, newest first. */
  signatures(address: Address): Promise<string[]>;
  transaction(signature: string): Promise<SignedTxRead | null>;
}

export interface CheckSolanaFundsOptions {
  reader: FundsReader;
  run: string;
  payer: Address;
  /** Each sponsor key by its role name: SPONSOR, HOUSE, RELAY. */
  sponsors: Record<string, Address>;
  mint: Address;
  /** Token accounts the payer is known to have had (its genesis ATA), checked even if moved. */
  payerTokenAccounts?: readonly Address[];
  /** Default the AGENTPAY_E2E_SURFACE marker, else `local`. */
  surface?: string;
}

export interface SolanaFundsReport {
  surface: string;
  ok: boolean;
  violations: SolanaFundsViolation[];
  /** Every transaction the payer signed, oldest first. */
  payerSigned: string[];
  /** Token accounts of the payer that were checked. */
  payerTokenAccounts: Address[];
  checkedAt: string;
}

export interface SolanaFundsCheck {
  surface: string;
  ok: boolean;
  violations: number;
  payerSigned: number;
  checkedAt: string;
}

/** `<run>/solana-funds.json`: every validator surface's check, merged. */
export interface SolanaFundsDoc {
  ok: boolean;
  violations: SolanaFundsViolation[];
  checks: SolanaFundsCheck[];
}

const tokenDecoder = getTokenDecoder();

/** Run every rule once and merge the verdict into `<run>/solana-funds.json`. */
export async function checkSolanaFunds(opts: CheckSolanaFundsOptions): Promise<SolanaFundsReport> {
  const surface = opts.surface ?? currentSurface() ?? 'local';
  const { reader, payer, mint } = opts;
  const violations: SolanaFundsViolation[] = [];
  const add = (rule: SolanaFundsRule, detail: string): void => {
    violations.push({ surface, rule, detail });
  };
  const sponsorOf = new Map<string, string>(
    Object.entries(opts.sponsors).map(([role, address]) => [address, role]),
  );

  for (const [role, address] of Object.entries(opts.sponsors)) {
    let held = 0n;
    for (const acc of await reader.tokenAccounts(address, mint)) {
      held += tokenDecoder.decode(acc.data).amount;
    }
    if (held !== 0n) add('sponsor-holds-mint', `${role} ${address} holds ${held} of ${mint}`);
  }

  const accounts = new Map<string, TokenAccountRead>();
  for (const acc of await reader.tokenAccounts(payer)) accounts.set(acc.address, acc);
  for (const known of opts.payerTokenAccounts ?? []) {
    if (accounts.has(known)) continue;
    const acc = await reader.tokenAccount(known);
    if (acc) accounts.set(known, acc);
  }
  for (const acc of accounts.values()) {
    const token = tokenDecoder.decode(acc.data);
    if (token.owner !== payer) {
      const by = sponsorOf.get(token.owner);
      add(
        'payer-account-owner',
        `${acc.address} is owned by ${by ? `${by} ` : ''}${token.owner}, not the payer ${payer}`,
      );
    }
    const delegate = unwrapOption(token.delegate);
    if (delegate && sponsorOf.has(delegate)) {
      add(
        'sponsor-delegate',
        `${sponsorOf.get(delegate)} ${delegate} is delegate of ${acc.address} for ${token.delegatedAmount}`,
      );
    }
    const closer = unwrapOption(token.closeAuthority);
    if (closer && sponsorOf.has(closer)) {
      add('sponsor-close-authority', `${sponsorOf.get(closer)} ${closer} may close ${acc.address}`);
    }
  }

  const now = await reader.balance(payer);
  if (now !== 0n) add('payer-lamports', `the payer ${payer} holds ${now} lamports`);

  const payerSigned: string[] = [];
  for (const sig of [...(await reader.signatures(payer))].reverse()) {
    const tx = await reader.transaction(sig);
    if (!tx) continue;
    const i = tx.accountKeys.indexOf(payer);
    if (i < 0 || i >= tx.numRequiredSignatures) continue;
    payerSigned.push(sig);
    const pre = tx.preBalances[i] ?? 0n;
    const post = tx.postBalances[i] ?? 0n;
    if (pre !== 0n || post !== 0n) {
      add('payer-signed-with-lamports', `${sig}: the payer held ${pre} before and ${post} after`);
    }
  }

  const report: SolanaFundsReport = {
    surface,
    ok: violations.length === 0,
    violations,
    payerSigned,
    payerTokenAccounts: [...accounts.keys()] as Address[],
    checkedAt: new Date().toISOString(),
  };
  recordSolanaFunds(opts.run, report);
  return report;
}

export function readSolanaFunds(run: string): SolanaFundsDoc | null {
  const file = join(run, SOLANA_FUNDS_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as SolanaFundsDoc;
}

/** Merge one report into `<run>/solana-funds.json`, written atomically. */
export function recordSolanaFunds(run: string, report: SolanaFundsReport): SolanaFundsDoc {
  const doc = readSolanaFunds(run) ?? { ok: true, violations: [], checks: [] };
  doc.violations.push(...report.violations);
  doc.checks.push({
    surface: report.surface,
    ok: report.ok,
    violations: report.violations.length,
    payerSigned: report.payerSigned.length,
    checkedAt: report.checkedAt,
  });
  doc.ok = doc.violations.length === 0;
  const file = join(run, SOLANA_FUNDS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, file);
  return doc;
}

interface RawTokenAccounts {
  value: readonly { pubkey: Address; account: { data: readonly [string, string] } }[];
}

interface RawTransaction {
  transaction: {
    message: { accountKeys: readonly Address[]; header: { numRequiredSignatures: number } };
  };
  meta: { preBalances: readonly (bigint | number)[]; postBalances: readonly (bigint | number)[] };
}

const COMMITMENT = { commitment: 'confirmed' } as const;
const base64 = (data: readonly [string, string]): Uint8Array =>
  new Uint8Array(Buffer.from(data[0], 'base64'));

/** A `FundsReader` over a kit RPC, every read at `confirmed`. */
export function fundsReaderOf(rpc: Rpc<SolanaRpcApi>): FundsReader {
  return {
    async balance(address) {
      return (await rpc.getBalance(address, COMMITMENT).send()).value;
    },
    async tokenAccounts(owner, mint) {
      const config = { ...COMMITMENT, encoding: 'base64' } as const;
      const request = mint
        ? rpc.getTokenAccountsByOwner(owner, { mint }, config)
        : rpc.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ADDRESS }, config);
      const res = (await request.send()) as unknown as RawTokenAccounts;
      return res.value.map((v) => ({ address: v.pubkey, data: base64(v.account.data) }));
    },
    async tokenAccount(address) {
      const res = await rpc.getAccountInfo(address, { ...COMMITMENT, encoding: 'base64' }).send();
      if (!res.value || res.value.owner !== TOKEN_PROGRAM_ADDRESS) return null;
      return { address, data: base64(res.value.data) };
    },
    async signatures(address) {
      const out: string[] = [];
      let before: Signature | undefined;
      for (;;) {
        const page = await rpc
          .getSignaturesForAddress(address, { ...COMMITMENT, limit: 1000, before })
          .send();
        out.push(...page.map((p) => p.signature));
        if (page.length < 1000) return out;
        before = page[page.length - 1]?.signature;
      }
    },
    async transaction(signature) {
      const res = (await rpc
        .getTransaction(signature as Signature, {
          ...COMMITMENT,
          encoding: 'json',
          maxSupportedTransactionVersion: 0,
        })
        .send()) as unknown as RawTransaction | null;
      if (!res) return null;
      return {
        accountKeys: [...res.transaction.message.accountKeys],
        numRequiredSignatures: res.transaction.message.header.numRequiredSignatures,
        preBalances: res.meta.preBalances.map((b) => BigInt(b)),
        postBalances: res.meta.postBalances.map((b) => BigInt(b)),
      };
    },
  };
}
