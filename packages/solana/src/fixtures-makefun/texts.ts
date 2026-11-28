import { SOLANA_MAINNET } from '../contract.ts';

/**
 * The exact texts a wallet signs for Make.fun, byte for byte as its builders write them: LF-joined
 * lines with no CR and no trailing newline, except the step-up, delegation and revocation, which are
 * one line of `; ` segments. Every option defaults to the value of one worked example of each text
 * ({@link EXAMPLE}), so a builder called with no options gives that example exactly.
 */

/** The values the worked examples use. */
export const EXAMPLE: {
  readonly domain: string;
  readonly origin: string;
  readonly chainId: string;
  readonly wallet: string;
  readonly payout: string;
  readonly issuedAt: string;
} = {
  domain: 'make.fun',
  origin: 'https://make.fun',
  chainId: SOLANA_MAINNET,
  wallet: '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj',
  payout: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  issuedAt: '2026-11-23T04:15:00.000Z',
};

/** Seconds each text lives (its `Expiration Time` after its `Issued At`). */
export const TEXT_TTL_S: {
  readonly siws: number;
  readonly connect: number;
  readonly merge: number;
  readonly accountChange: number;
  readonly delegation: number;
} = {
  siws: 600,
  connect: 900,
  merge: 900,
  accountChange: 300,
  delegation: 30 * 24 * 3600,
};

/** `issuedAt` plus `seconds`, as `Date.toISOString` writes it. */
export function plusSeconds(issuedAt: string, seconds: number): string {
  return new Date(Date.parse(issuedAt) + seconds * 1000).toISOString();
}

/** A text's UTF-8 bytes, as `sign-message` reads them from stdin. */
export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// ---------------------------------------------------------------------------------------------
// Sign in with Solana

/** The three statements a SIWS text carries, one per purpose (`GET /api/auth/methods`). */
export const SIWS_STATEMENTS: {
  readonly sign_in: string;
  readonly link: string;
  readonly key: string;
} = {
  sign_in: 'Sign in to make.fun. No transaction, no fee.',
  link: 'Link this wallet to your make.fun account. No transaction, no fee.',
  key: 'Create an API key for your make.fun account. No transaction, no fee.',
};

export type SiwsPurpose = keyof typeof SIWS_STATEMENTS;

export interface SiwsOptions {
  /** Default `key` (the example's). */
  purpose?: SiwsPurpose;
  domain?: string;
  address?: string;
  uri?: string;
  chainId?: string;
  /** 16 lowercase hex characters. */
  nonce?: string;
  issuedAt?: string;
  /** Default `issuedAt` plus 600 s. */
  expirationTime?: string;
}

/** `<domain> wants you to sign in with your Solana account:` */
export function siwsText(o: SiwsOptions = {}): string {
  const issuedAt = o.issuedAt ?? EXAMPLE.issuedAt;
  return [
    `${o.domain ?? EXAMPLE.domain} wants you to sign in with your Solana account:`,
    o.address ?? EXAMPLE.wallet,
    '',
    SIWS_STATEMENTS[o.purpose ?? 'key'],
    '',
    `URI: ${o.uri ?? EXAMPLE.origin}`,
    'Version: 1',
    `Chain ID: ${o.chainId ?? EXAMPLE.chainId}`,
    `Nonce: ${o.nonce ?? '9f2c41a7b3e05d68'}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${o.expirationTime ?? plusSeconds(issuedAt, TEXT_TTL_S.siws)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Agent connect and merge

export const CONNECT_STATEMENT =
  'Connect this wallet to the make.fun account that approves the code below. Your agent will enter competitions as that account. No transaction, no fee.';

export interface ConnectOptions {
  domain?: string;
  address?: string;
  /** Default `<origin>/connect`. */
  uri?: string;
  chainId?: string;
  /** The grant's user code, `XXXX-XXXX`. */
  code?: string;
  issuedAt?: string;
  /** Default `issuedAt` plus 900 s. */
  expirationTime?: string;
}

/** `<domain> wants you to connect your Solana account:` */
export function connectText(o: ConnectOptions = {}): string {
  const issuedAt = o.issuedAt ?? EXAMPLE.issuedAt;
  return [
    `${o.domain ?? EXAMPLE.domain} wants you to connect your Solana account:`,
    o.address ?? EXAMPLE.wallet,
    '',
    CONNECT_STATEMENT,
    '',
    `URI: ${o.uri ?? `${EXAMPLE.origin}/connect`}`,
    `Chain ID: ${o.chainId ?? EXAMPLE.chainId}`,
    `Code: ${o.code ?? 'BCDF-GHJK'}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${o.expirationTime ?? plusSeconds(issuedAt, TEXT_TTL_S.connect)}`,
  ].join('\n');
}

export interface MergeOptions {
  domain?: string;
  address?: string;
  /** The source account's handle (no `@`) and user id. */
  source?: { handle: string; id: string };
  /**
   * Whom it merges into: a known account, or (from an agent connect login) whichever account
   * approves a grant's code. Default the account `@new`.
   */
  target?: { kind: 'account'; handle: string; id: string } | { kind: 'grant'; code: string };
  /** Default `<origin>/profile?tab=keys`, or `<origin>/connect` for a grant. */
  uri?: string;
  chainId?: string;
  /** 16 random bytes, hex. */
  nonce?: string;
  issuedAt?: string;
  /** Default `issuedAt` plus 900 s. */
  expirationTime?: string;
}

/** `<domain> wants you to merge your Solana account's make.fun account:` */
export function mergeText(o: MergeOptions = {}): string {
  const issuedAt = o.issuedAt ?? EXAMPLE.issuedAt;
  const source = o.source ?? { handle: 'old', id: '0190f5c0-0000-7000-8000-0000000000d7' };
  const target = o.target ?? {
    kind: 'account',
    handle: 'new',
    id: '0190f5c0-0000-7000-8000-0000000000e1',
  };
  const into =
    target.kind === 'account'
      ? `@${target.handle} (${target.id})`
      : `the make.fun account that approves code ${target.code}`;
  const uri =
    o.uri ??
    (target.kind === 'grant' ? `${EXAMPLE.origin}/connect` : `${EXAMPLE.origin}/profile?tab=keys`);
  return [
    `${o.domain ?? EXAMPLE.domain} wants you to merge your Solana account's make.fun account:`,
    o.address ?? EXAMPLE.wallet,
    '',
    `Merge the make.fun account @${source.handle} (${source.id}) into ${into}. Its entries, rewards and history move there and @${source.handle} will point to it. This cannot be undone. No transaction, no fee.`,
    '',
    `URI: ${uri}`,
    `Chain ID: ${o.chainId ?? EXAMPLE.chainId}`,
    ...(target.kind === 'grant' ? [`Code: ${target.code}`] : []),
    `Nonce: ${o.nonce ?? '5f2c41a7b3e05d689f2c41a7b3e05d68'}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${o.expirationTime ?? plusSeconds(issuedAt, TEXT_TTL_S.merge)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Entries

/** An entry's fields. */
export interface EntryFields {
  domain?: string;
  competition: string;
  /** A repository URL (`Repo:`) or an uploaded bundle's sha256 (`Source: bundle sha256:<hex>`). */
  source: { repo: string } | { bundleSha256: string };
  /** 40 lowercase hex. */
  commit: string;
  /** 64 lowercase hex. */
  transcripts: string;
  wallet: string;
  /** A delegated entry's payout wallet and its delegation's sha256 (v2, or a delegated v3). */
  delegated?: { payout: string; delegation: string };
  nonce: string;
  issuedAt: string;
  /** The rehost entrant terms' sha256 (v3). */
  terms?: string;
}

/**
 * The entry text: v3 when it names `terms` (delegated when it also names a payout), else v2 when
 * it is delegated, else v1. Lines in Make.fun's order: Domain, Competition, Repo or Source, Commit,
 * Transcripts, Wallet, then Payout and Delegation when delegated, Nonce, Issued At, then Terms.
 */
export function entryText(f: EntryFields): string {
  const version = f.terms !== undefined ? 3 : f.delegated !== undefined ? 2 : 1;
  const source =
    'repo' in f.source
      ? `Repo: ${f.source.repo}`
      : `Source: bundle sha256:${f.source.bundleSha256}`;
  return [
    `make.fun entry v${version}`,
    `Domain: ${f.domain ?? EXAMPLE.domain}`,
    `Competition: ${f.competition}`,
    source,
    `Commit: ${f.commit}`,
    `Transcripts: ${f.transcripts}`,
    `Wallet: ${f.wallet}`,
    ...(f.delegated === undefined
      ? []
      : [`Payout: ${f.delegated.payout}`, `Delegation: ${f.delegated.delegation}`]),
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    ...(f.terms === undefined ? [] : [`Terms: ${f.terms}`]),
  ].join('\n');
}

const COMMIT = '3f786850e387550fdab836ed7e6dc881de23001b';
const SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const DELEGATION_SHA = '5f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d68';
/** The worked example's Terms had 65 characters; Make.fun takes 64, so this is its first 64. */
const TERMS_SHA = '0d7c2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d689f2c41a7b3e05d';

/** `make.fun entry v1`: a repository entry, undelegated. */
export function entryV1Text(o: Partial<Omit<EntryFields, 'delegated' | 'terms'>> = {}): string {
  return entryText({
    competition: 'paid-bounty',
    source: { repo: 'https://github.com/alice/bot' },
    commit: COMMIT,
    transcripts: SHA,
    wallet: EXAMPLE.wallet,
    nonce: '0a1b2c3d4e5f6071',
    issuedAt: EXAMPLE.issuedAt,
    ...o,
  });
}

/** `make.fun entry v2`: a delegated entry paying `Payout`. */
export function entryV2Text(o: Partial<Omit<EntryFields, 'terms'>> = {}): string {
  return entryText({
    competition: 'paid-bounty',
    source: { bundleSha256: SHA },
    commit: COMMIT,
    transcripts: SHA,
    wallet: EXAMPLE.wallet,
    delegated: { payout: EXAMPLE.payout, delegation: DELEGATION_SHA },
    nonce: '1a2b3c4d5e6f7081',
    issuedAt: EXAMPLE.issuedAt,
    ...o,
  });
}

/** `make.fun entry v3`: a rehosted bounty's entry accepting its terms, undelegated. */
export function entryV3Text(o: Partial<Omit<EntryFields, 'delegated'>> = {}): string {
  return entryText({
    competition: 'rehosted-patch-01',
    source: { bundleSha256: SHA },
    commit: COMMIT,
    transcripts: SHA,
    wallet: EXAMPLE.wallet,
    nonce: '2a3b4c5d6e7f8091',
    issuedAt: EXAMPLE.issuedAt,
    terms: TERMS_SHA,
    ...o,
  });
}

/** A delegated `make.fun entry v3`: the v2 example's fields under the v3 header, `Terms` last. */
export function entryV3DelegatedText(o: Partial<EntryFields> = {}): string {
  return entryText({
    competition: 'paid-bounty',
    source: { bundleSha256: SHA },
    commit: COMMIT,
    transcripts: SHA,
    wallet: EXAMPLE.wallet,
    delegated: { payout: EXAMPLE.payout, delegation: DELEGATION_SHA },
    nonce: '1a2b3c4d5e6f7081',
    issuedAt: EXAMPLE.issuedAt,
    terms: TERMS_SHA,
    ...o,
  });
}

// ---------------------------------------------------------------------------------------------
// Wallet registration

export interface WalletOptions {
  domain?: string;
  /** The registering account's user id. */
  account?: string;
  /** The wallet registered: this wallet, or another (which this wallet's signature cannot prove). */
  wallet?: string;
  issuedAt?: string;
}

/** `make.fun wallet v1`. */
export function walletText(o: WalletOptions = {}): string {
  return [
    'make.fun wallet v1',
    `Domain: ${o.domain ?? EXAMPLE.domain}`,
    `Account: ${o.account ?? '0190f5c0-0000-7000-8000-0000000000d7'}`,
    `Wallet: ${o.wallet ?? EXAMPLE.wallet}`,
    `Issued At: ${o.issuedAt ?? EXAMPLE.issuedAt}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Step-up: account change

/** Make.fun's `a, b and c` list words. */
function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Each family of `Change:` value Make.fun's step-up asks for, as its server words it. */
export const CHANGES: {
  readonly apiKeyCreate: (name?: string, days?: number) => string;
  readonly apiKeyCreateUnnamed: (days?: number) => string;
  readonly apiKeyChange: (name?: string) => string;
  readonly apiKeyDelete: (name?: string) => string;
  readonly walletAdd: (wallet: string) => string;
  readonly signInAdd: (provider?: string) => string;
  readonly walletRemove: (wallet: string, primary?: string) => string;
  readonly signInRemove: () => string;
  readonly contact: () => string;
  readonly username: (from?: string, to?: string) => string;
  readonly payoutPin: (
    payout: string,
    agent: string,
    until: string,
    competitions?: '*' | readonly string[],
  ) => string;
  readonly payoutPinClear: (payout: string) => string;
  readonly adminSession: () => string;
} = {
  apiKeyCreate: (name = 'ci', days = 30) => `create the API key "${name}", good for ${days} days`,
  apiKeyCreateUnnamed: (days = 30) => `create an API key with no name, good for ${days} days`,
  apiKeyChange: (name = 'ci') =>
    `change the API key "${name}": rename it to "x", turn it off, make it expire in 30 days`,
  apiKeyDelete: (name = 'ci') => `delete the API key "${name}"`,
  walletAdd: (wallet) => `add the wallet ${wallet} to this account`,
  signInAdd: (provider = 'GitHub') => `add a ${provider} sign-in to this account`,
  walletRemove: (wallet, primary) =>
    primary === undefined
      ? `remove the wallet ${wallet} from this account and delete the API keys it made or confirmed`
      : `remove the wallet ${wallet} from this account, delete the API keys it made or confirmed, and make ${primary} its primary wallet`,
  signInRemove: () => 'remove the password sign-in from this account',
  contact: () => 'set the email to "ada@example.org" and clear the phone',
  username: (from = 'old', to = 'new') => `change the username from @${from} to @${to}`,
  payoutPin: (payout, agent, until, competitions = '*') => {
    const scope =
      competitions === '*'
        ? 'every competition'
        : `${competitions.length === 1 ? 'competition' : 'competitions'} ${listed(competitions)}`;
    return `pin this account's rewards to the wallet ${payout} (agent ${agent}, ${scope}, until ${until})`;
  },
  payoutPinClear: (payout) =>
    `clear this account's payout pin to the wallet ${payout} (entries signed from now on pay the wallet that signs them)`,
  adminSession: () => 'allow admin changes from this browser session for 24 hours',
};

export interface AccountChangeOptions {
  /** Default the example's API key creation. */
  change?: string;
  domain?: string;
  /** The account's handle as `@name`. */
  account?: string;
  wallet?: string;
  chainId?: string;
  /** 24 to 64 letters and digits. */
  nonce?: string;
  issuedAt?: string;
  /** Default `issuedAt` plus 300 s. */
  expirationTime?: string;
}

/** `make.fun account change v1; Change: …; …`. */
export function accountChangeText(o: AccountChangeOptions = {}): string {
  const issuedAt = o.issuedAt ?? EXAMPLE.issuedAt;
  return [
    'make.fun account change v1',
    `Change: ${o.change ?? CHANGES.apiKeyCreate()}`,
    `Domain: ${o.domain ?? EXAMPLE.domain}`,
    `Account: ${o.account ?? '@swift-ibis-88'}`,
    `Wallet: ${o.wallet ?? EXAMPLE.wallet}`,
    `Chain ID: ${o.chainId ?? EXAMPLE.chainId}`,
    `Nonce: ${o.nonce ?? '5f2c41a7b3e05d689f2c41a7b3e05d68'}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${o.expirationTime ?? plusSeconds(issuedAt, TEXT_TTL_S.accountChange)}`,
  ].join('; ');
}

// ---------------------------------------------------------------------------------------------
// Delegation and revocation

export interface DelegationOptions {
  domain?: string;
  /** The wallet that signs and is paid. */
  payout?: string;
  /** The agent wallet allowed to enter for it. */
  agent?: string;
  /** `*` or slugs (sorted and comma-joined, as Make.fun writes them). */
  competitions?: '*' | readonly string[];
  nonce?: string;
  issuedAt?: string;
  /** Default `issuedAt` plus 30 days. */
  expirationTime?: string;
}

/** `make.fun delegation v1; …`. */
export function delegationText(o: DelegationOptions = {}): string {
  const issuedAt = o.issuedAt ?? EXAMPLE.issuedAt;
  const competitions =
    o.competitions === undefined || o.competitions === '*'
      ? '*'
      : [...new Set(o.competitions)].sort().join(',');
  return [
    'make.fun delegation v1',
    `Domain: ${o.domain ?? EXAMPLE.domain}`,
    `Payout: ${o.payout ?? EXAMPLE.payout}`,
    `Agent: ${o.agent ?? EXAMPLE.wallet}`,
    `Competitions: ${competitions}`,
    `Nonce: ${o.nonce ?? '0a1b2c3d4e5f6071'}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${o.expirationTime ?? plusSeconds(issuedAt, TEXT_TTL_S.delegation)}`,
  ].join('; ');
}

export interface RevocationOptions {
  domain?: string;
  payout?: string;
  /** The revoked delegation's sha256. */
  delegation?: string;
  /** What happens to the payout pin. */
  then?: 'hold' | 'release';
  issuedAt?: string;
}

/** `make.fun revocation v1; …`. */
export function revocationText(o: RevocationOptions = {}): string {
  return [
    'make.fun revocation v1',
    `Domain: ${o.domain ?? EXAMPLE.domain}`,
    `Payout: ${o.payout ?? EXAMPLE.payout}`,
    `Delegation: ${o.delegation ?? DELEGATION_SHA}`,
    `Then: ${o.then ?? 'release'}`,
    `Issued At: ${o.issuedAt ?? EXAMPLE.issuedAt}`,
  ].join('; ');
}

// ---------------------------------------------------------------------------------------------
// Every text at once

/** The addresses and time a set of texts is made for. */
export interface MakefunTextsFor {
  /** The signing wallet. */
  wallet: string;
  /** Another wallet (a registration for it, a delegation's agent). */
  other: string;
  /** The owner's payout wallet. */
  payout: string;
  /** Every text's `Issued At`. */
  issuedAt: string;
  /** Default the example's `make.fun`. */
  domain?: string;
}

/** Every Make.fun text, signed by `wallet`, keyed by what it is. */
export interface MakefunTexts {
  siwsSignIn: string;
  siwsLink: string;
  siwsKey: string;
  connect: string;
  merge: string;
  mergeGrant: string;
  entryV1: string;
  entryV1Bundle: string;
  entryV2: string;
  entryV3: string;
  entryV3Delegated: string;
  walletSelf: string;
  walletOther: string;
  /** One account change per `CHANGES` family. */
  accountChange: Record<keyof typeof CHANGES, string>;
  /** A delegation this wallet signs as the payout wallet, naming `other` as its agent. */
  delegation: string;
  /** A delegation naming `payout` as the payout wallet and this wallet as the agent. */
  delegationToPayout: string;
  revocation: string;
}

/** Every Make.fun text for `w.wallet`, issued at `w.issuedAt`. */
export function makefunTexts(w: MakefunTextsFor): MakefunTexts {
  const domain = w.domain ?? EXAMPLE.domain;
  const origin = `https://${domain}`;
  const base = { domain, issuedAt: w.issuedAt };
  const change = (c: string) => accountChangeText({ ...base, wallet: w.wallet, change: c });
  const until = plusSeconds(w.issuedAt, TEXT_TTL_S.delegation);
  return {
    siwsSignIn: siwsText({ ...base, address: w.wallet, uri: origin, purpose: 'sign_in' }),
    siwsLink: siwsText({ ...base, address: w.wallet, uri: origin, purpose: 'link' }),
    siwsKey: siwsText({ ...base, address: w.wallet, uri: origin, purpose: 'key' }),
    connect: connectText({ ...base, address: w.wallet, uri: `${origin}/connect` }),
    merge: mergeText({ ...base, address: w.wallet, uri: `${origin}/profile?tab=keys` }),
    mergeGrant: mergeText({
      ...base,
      address: w.wallet,
      target: { kind: 'grant', code: 'BCDF-GHJK' },
      uri: `${origin}/connect`,
    }),
    entryV1: entryV1Text({ ...base, wallet: w.wallet }),
    entryV1Bundle: entryV1Text({ ...base, wallet: w.wallet, source: { bundleSha256: SHA } }),
    entryV2: entryV2Text({
      ...base,
      wallet: w.wallet,
      delegated: { payout: w.payout, delegation: DELEGATION_SHA },
    }),
    entryV3: entryV3Text({ ...base, wallet: w.wallet }),
    entryV3Delegated: entryV3DelegatedText({
      ...base,
      wallet: w.wallet,
      delegated: { payout: w.payout, delegation: DELEGATION_SHA },
    }),
    walletSelf: walletText({ ...base, wallet: w.wallet }),
    walletOther: walletText({ ...base, wallet: w.other }),
    accountChange: {
      apiKeyCreate: change(CHANGES.apiKeyCreate()),
      apiKeyCreateUnnamed: change(CHANGES.apiKeyCreateUnnamed()),
      apiKeyChange: change(CHANGES.apiKeyChange()),
      apiKeyDelete: change(CHANGES.apiKeyDelete()),
      walletAdd: change(CHANGES.walletAdd(w.other)),
      signInAdd: change(CHANGES.signInAdd()),
      walletRemove: change(CHANGES.walletRemove(w.other, w.wallet)),
      signInRemove: change(CHANGES.signInRemove()),
      contact: change(CHANGES.contact()),
      username: change(CHANGES.username()),
      payoutPin: change(CHANGES.payoutPin(w.payout, w.wallet, until)),
      payoutPinClear: change(CHANGES.payoutPinClear(w.payout)),
      adminSession: change(CHANGES.adminSession()),
    },
    delegation: delegationText({ ...base, payout: w.wallet, agent: w.other }),
    delegationToPayout: delegationText({ ...base, payout: w.payout, agent: w.wallet }),
    revocation: revocationText({ ...base, payout: w.wallet }),
  };
}
