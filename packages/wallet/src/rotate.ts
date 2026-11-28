import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  PEER_DOCUMENT_MAX_BYTES,
  PEER_ERROR_MAX_BYTES,
  PEER_READ_TIMEOUT_MS,
  readCappedJson,
} from '@agentpay/sdk';
import {
  type ChainFamily,
  type FailureAnswer,
  failure,
  type ResolvedChain,
  type SignTransactionAnswer,
  type Tier,
} from '@agentpay/solana/contract';
import type { ChainReader } from '@agentpay/solana/gate';
import { base58Decode, encodingsOf, zero } from '@agentpay/solana/keys';
import { railsOriginOf } from '@agentpay/solana/rails';
import {
  ChainReadError,
  createChainReader,
  createLandingReader,
  rpcUrlFor,
  SOLANA_RPC_ENV,
  type SolanaChainReader,
  solanaRpcOverride,
} from '@agentpay/solana/rpc';
import { x402ExpectedLegs } from '@agentpay/solana/x402';
import { hexToBytes } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import {
  failureOf,
  type Outcome,
  type SendAnswer,
  type SignTransactionInput,
  WalletError,
} from './api.ts';
import { type VaultEnvelope, vaultPath, walletsDir } from './envelope.ts';
import { sweepLapsed } from './lapse.ts';
import { chainOf } from './ops/address.ts';
import {
  type SignTransactionContext,
  type SpendCaps,
  signTransaction,
  type TransactionWindow,
} from './ops/sign-transaction.ts';
import { type EnvOwner, type LoadedPolicy, loadPolicy } from './policy.ts';
import { RELAY_QUOTE_PATH, rpcSubmitter, type SendContext, send } from './send.ts';
import { checkCallerRpc, ownerLapse, SPEND_FILE, walletHomeOf } from './service.ts';
import { type Env, type KeyringModule, tierOf, unlockSources } from './unlock.ts';
import { addressOf, type Successor, Vault } from './vault.ts';
import { SpendWindow } from './window.ts';

/**
 * `wallet rotate`, for a key that sat in plaintext or reached a transcript.
 *
 * `rotate({ wallet, name?, sweep?, relay?, chain? })` seals a fresh key of the wallet's family as
 * its successor, retires the old wallet in favour of it (`Vault.retire`: kept sealed for late
 * claims, the successor recorded) and puts the successor in use, in that order: the leaked key
 * stops signing before anything else happens. The answer names both addresses and the next act,
 * which is Make.fun's own (`makefunNext`): makefun still names the retired wallet to agentpay
 * (the wallet its stored key was made with), so it is told the successor. First `makefun wallet
 * add --signer-cmd agentpay`, where makefun names no wallet and the wallet in use signs and is
 * added; then, only once that printed that the wallet was added, a sign-in again, so the key
 * makefun stores is the successor's:
 * `makefun register --signer-cmd agentpay` for an account of the agent's own, `makefun login
 * --signer-cmd agentpay` for a person's account.
 *
 * From then on the retired wallet signs two kinds of transaction: what the gate
 * allows outright in which every token transfer it authorises goes to its successor or to a
 * destination its owner listed, and which loses it no more of a mint, net, than those transfers
 * send (a claim, a deposit coming back, a claim forwarded to the owner's payout wallet), through
 * `sign-transaction` as any wallet;
 * and its transfer to its successor. It signs no text, pays nothing and sends nothing:
 * `sign-message`, `pay`, `send` and any other transaction, or one the gate would hold, answer exit
 * 3 `wallet_retired` carrying the successor's address (`retiredRefusal`). What it collects goes on to the successor by the late sweep below. Only
 * `signRetired` signs the transfer: a transaction bound to a `send` intent to the successor,
 * judged by the gate under a policy whose one destination is the successor (no rails, payout
 * wallets, x402 origins or texts; the pinned relays stay, so a relayed sweep's fee leg passes);
 * anything else there is exit 4 `retired_wallet`, which no approval lifts. What moves to the successor is the owner's own and is
 * not counted in the spend window; a relay's fee leg and a self-paid fee are.
 *
 * With `sweep` (Solana), the old wallet's USDC is sent to the successor as `send` builds it:
 * self-paid with SOL inside the self-fee allowance, or through `relay`, a relay the policy pins,
 * whose quoted fee is taken from what is swept. A sweep that fails leaves the rotation done and
 * says why; rotating the retired wallet again with `sweep` moves what it holds then (a late claim)
 * to the same successor, making no new key.
 */

/** `wallet rotate [--wallet W] [--name N] [--sweep] [--relay ORIGIN] [--chain C]`. */
export interface RotateInput {
  /** The wallet to rotate out, a name or its address; default the Solana wallet in use. */
  wallet?: string;
  /** The successor's name; default the old name's stem with the next free `-<n>` (`solana-2`). */
  name?: string;
  /** Send the old wallet's USDC to its successor (Solana only). */
  sweep?: boolean;
  /** A relay origin from the policy's `relays`, to pay the sweep's fee; only with `sweep`. */
  relay?: string;
  /** The sweep's chain: a Solana CAIP-2 id or bare `solana` (mainnet, the default). */
  chain?: string;
}

/** What a sweep did. */
export interface RotateSweep {
  /** CAIP-2. */
  chain: string;
  /** USDC units the retired wallet held when the sweep was built. */
  held: string;
  /** USDC units sent to the successor; "0" when nothing was sent. */
  amount: string;
  /** The send that moved it, or null. */
  send: SendAnswer | null;
  /** The send's refusal as the contract's failure line, or null. */
  refused: FailureAnswer | null;
  /** Why nothing was sent, or what a pending send waits on; null for a send that landed. */
  why: string | null;
  /** Lamports the retired wallet holds after the sweep, read from the chain; null when unread. */
  sol_left_lamports: string | null;
  /** When SOL is left behind: that only USDC is swept; null otherwise. */
  sol_left_why: string | null;
}

/** A sweep's USDC half, before the SOL left behind is read. */
type UsdcSweep = Omit<RotateSweep, 'sol_left_lamports' | 'sol_left_why'>;

/** The act that is Make.fun's, not agentpay's. */
export interface RotateNext {
  act: 'makefun wallet add';
  why: string;
}

export interface RotateAnswer {
  ok: true;
  /** False for a late sweep of a wallet already rotated out: no new key was made. */
  rotated: boolean;
  family: ChainFamily;
  retired: { wallet: string; address: string; retired_at: string };
  successor: { wallet: string; address: string; in_use: boolean; tier: Tier };
  /** With `sweep`; null without. */
  sweep: RotateSweep | null;
  /** Registering the successor with Make.fun (Solana); null for an EVM wallet. */
  next: RotateNext | null;
}

/** What the retired wallet's one signing path runs over. */
export interface RetiredSignContext {
  vault: Pick<Vault, 'get' | 'active' | 'open' | 'successorOf'>;
  /** The policy in force; its destinations are narrowed to the successor for each signature. */
  policy: () => LoadedPolicy;
  reader: (chain: string, policy: LoadedPolicy) => ChainReader;
  /** The one spend window. */
  window: (caps: SpendCaps) => TransactionWindow;
  /** The self-paid release reads, as `sign-transaction` takes them. */
  landing?: SignTransactionContext['landing'];
  /**
   * The sweep of lapsed sponsored spends, as `sign-transaction` takes it: a sweep transfer a relay
   * pays the fee of is counted with its lapse, and freed once it provably never landed.
   */
  lapse?: SignTransactionContext['lapse'];
}

/** The spend window as the sweep's `send` and its signature use it. */
export type RotateWindow = TransactionWindow & Pick<SpendWindow, 'lamportsLeft' | 'check'>;

export interface RotateContext extends RetiredSignContext {
  vault: Pick<
    Vault,
    | 'home'
    | 'get'
    | 'active'
    | 'list'
    | 'open'
    | 'seal'
    | 'use'
    | 'retire'
    | 'successorOf'
    | 'noteMade'
  >;
  reader: (chain: string, policy: LoadedPolicy) => SolanaChainReader;
  window: (caps: SpendCaps) => RotateWindow;
  /** A self-paid sweep's submitter on a chain. */
  submitter: SendContext['submitter'];
  /** The relay's fetch. */
  fetch: typeof globalThis.fetch;
  sleep?: SendContext['sleep'];
  pollForMs?: number;
  paymentId?: SendContext['paymentId'];
}

/** A relay call gives up after this long (as `send`'s). */
const RELAY_TIMEOUT_MS = 30_000;
const DECIMAL = /^(0|[1-9]\d*)$/;
/** A name with the form of a key or an address (as `wallet new` refuses it). */
const KEY_SHAPED_NAME = /^(?:[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,})$/;

/** Rotates a wallet out; every refusal is the contract's failure line, and nothing throws. */
export async function rotate(
  ctx: RotateContext,
  input: RotateInput,
): Promise<Outcome<RotateAnswer>> {
  try {
    const old = input.wallet === undefined ? solanaInUse(ctx.vault) : ctx.vault.get(input.wallet);
    if (input.relay !== undefined && input.sweep !== true) {
      throw new WalletError('USAGE', "--relay pays the sweep's fee and is given only with --sweep");
    }
    if (input.sweep === true && old.family !== 'solana') {
      throw new WalletError(
        'USAGE',
        `--sweep moves USDC on Solana, and ${old.name} is an ${old.family} wallet: rotate it ` +
          'without --sweep',
      );
    }
    // Every argument is checked before anything changes.
    const chain = input.sweep === true ? sweepChain(input.chain) : null;
    if (input.relay !== undefined) {
      const loaded = ctx.policy();
      if (pinnedRelay(loaded, input.relay) === undefined) {
        // As `send` refuses it, but before a key is made or the wallet is retired.
        return failure(
          'fee_payer_not_pinned',
          "the --relay given is not one of the policy's relays: pin its origin, fee_payer and " +
            `fee_to under relays in ${loaded.path}; nothing was rotated`,
        );
      }
    }

    if (old.retired !== undefined) {
      return await lateSweep(ctx, old, chain, input);
    }

    if (input.name !== undefined && KEY_SHAPED_NAME.test(input.name)) {
      throw new WalletError(
        'USAGE',
        '--name takes a wallet name, and the value given has the form of a key or an address (64 ' +
          'hex characters, or 32 or more base58 characters): choose a name such as payer-2',
      );
    }
    const name = input.name ?? successorName(ctx.vault, old.name);
    // Refuses a name that is not a `WALLET_NAME` before a key is made.
    vaultPath(ctx.vault.home, name);

    const key = freshKey(old.family);
    let successor: VaultEnvelope;
    try {
      const encodings = encodingsFor(old.family, key, addressOf(old.family, key));
      successor = await ctx.vault.seal({ name, family: old.family, key, encodings });
    } finally {
      zero(key);
    }
    ctx.vault.noteMade(successor.name, 'new', null);

    let retired: VaultEnvelope;
    try {
      retired = ctx.vault.retire(old.name, successor.name);
    } catch (error) {
      if (!(error instanceof WalletError)) throw error;
      throw new WalletError(
        error.code,
        `wallet ${successor.name} (${successor.address}) was sealed as the successor of ` +
          `${old.name}, but ${old.name} could not be retired and still signs: ${error.message}`,
        { cause: error },
      );
    }
    ctx.vault.use(successor.name);

    const sweep =
      chain === null ? null : await sweepRetired(ctx, retired, successor, chain, input.relay);
    return answerOf(ctx, retired, successor, true, sweep);
  } catch (error) {
    return failureOf(error);
  }
}

/** A wallet already rotated out: with `sweep`, what it holds now goes to its recorded successor. */
async function lateSweep(
  ctx: RotateContext,
  old: VaultEnvelope,
  chain: ResolvedChain | null,
  input: RotateInput,
): Promise<Outcome<RotateAnswer>> {
  const recorded = ctx.vault.successorOf(old.name);
  if (recorded === undefined) {
    throw new WalletError(
      'USAGE',
      `wallet ${old.name} was retired at ${old.retired} and names no successor, so it signs ` +
        'nothing, a sweep included',
    );
  }
  if (chain === null) {
    throw new WalletError(
      'USAGE',
      `wallet ${old.name} was already rotated out at ${old.retired}, in favour of ` +
        `${recorded.name} (${recorded.address}): pass --sweep to move what it holds now to ` +
        `${recorded.name}`,
    );
  }
  if (input.name !== undefined) {
    throw new WalletError(
      'USAGE',
      `wallet ${old.name} already has its successor ${recorded.name}: a late sweep takes no --name`,
    );
  }
  const successor = successorEnvelope(ctx.vault, old, recorded);
  const sweep = await sweepRetired(ctx, old, successor, chain, input.relay);
  return answerOf(ctx, old, successor, false, sweep);
}

function answerOf(
  ctx: RotateContext,
  retired: VaultEnvelope,
  successor: VaultEnvelope,
  rotated: boolean,
  sweep: RotateSweep | null,
): RotateAnswer {
  const inUse = ctx.vault.active(successor.family)?.name === successor.name;
  return {
    ok: true,
    rotated,
    family: retired.family,
    retired: {
      wallet: retired.name,
      address: retired.address,
      retired_at: retired.retired ?? '',
    },
    successor: {
      wallet: successor.name,
      address: successor.address,
      in_use: inUse,
      tier: tierOf(successor.unlock),
    },
    sweep,
    next: retired.family === 'solana' ? makefunNext(retired, successor, inUse) : null,
  };
}

/**
 * Make.fun's next act after a Solana rotation, step by step, through this binary. makefun names the
 * wallet it wants to its signer: a command that signs through what `makefun login` or `register`
 * stored asks agentpay for the wallet stored with the key, the retired one, which answers exit 3
 * `wallet_retired`. `makefun wallet add --signer-cmd agentpay` names no wallet, so agentpay's
 * wallet in use (the successor, unless another was put in use since) signs and is added to the
 * account. Signing in again then stores a key that names the successor: `makefun register
 * --signer-cmd agentpay` for an account of the agent's own (it renews the key on the same account),
 * `makefun login --signer-cmd agentpay` for a person's account. A plain signing command then signs
 * new entries as the successor.
 *
 * The sign-in is right only once `wallet add` printed `Added wallet <W> to @<handle>: …` (or
 * `Wallet <W> is already on @<handle> …`), the lines Make.fun's CLI prints for it. `wallet add`
 * posts `POST /api/me/wallets`, which needs the `profile` scope of an agent connected to a person's
 * account, so such an agent whose person has not allowed profile changes is refused 403
 * `AGENT_SCOPE`, the person's to lift under Paired agents. Until the wallet is on the account,
 * `makefun register` signs the successor in on no account, and that first sign-in makes an account
 * of its own.
 *
 * What the steps do not do, as Make.fun stands on 2026-11-24: the account does not move. Who
 * confirms account changes depends on whose account it is: an account of the agent's own still
 * belongs to the retired wallet, which alone confirms them; on a person's account the agent's
 * wallet is an agent wallet, which never confirmed them, and the person still does, with a wallet
 * of their own. Either way only the retired wallet claims the prizes its entries won and takes back
 * the deposits it funded. It still signs those (no token of its own leaves it but to its successor
 * or a destination its owner listed), and the late sweep moves what they bring to the successor.
 * After a leak the account is open to whoever holds the old key.
 */
function makefunNext(retired: VaultEnvelope, successor: VaultEnvelope, inUse: boolean): RotateNext {
  const first = inUse
    ? `${successor.address} is the wallet in use`
    : `${successor.address} is not the wallet in use: run agentpay wallet use ${successor.name} first`;
  return {
    act: 'makefun wallet add',
    why:
      `Make.fun still knows ${retired.address}: the key makefun stored names it, and makefun asks ` +
      'agentpay for that wallet, which now refuses its texts, payments and sends (exit 3 ' +
      `wallet_retired). Tell Make.fun the successor in two steps, the second only once the first ` +
      'has added the wallet. First makefun wallet add --signer-cmd agentpay: it names no wallet, ' +
      `so the wallet in use signs and is added to the account (${first}). Go on only once it ` +
      `prints "Added wallet ${successor.address} to @<handle>: ..." or says it is already there ` +
      `("Wallet ${successor.address} is already on @<handle> ..."). A 403 AGENT_SCOPE there (the ` +
      "key of an agent connected to a person's account may not edit that profile) is the " +
      "person's to lift first, under Paired agents: until the wallet is added, makefun register " +
      '--signer-cmd agentpay signs the successor in on no account, and that first sign-in opens ' +
      'a new account of its own. Then sign in again, so the key makefun stores names ' +
      `${successor.address}: makefun register --signer-cmd agentpay for an account of the agent's ` +
      'own (it renews the key on the same account), or makefun login --signer-cmd agentpay for a ' +
      `person's account. After that a plain makefun command signs new entries as ` +
      `${successor.address} on the same account. As of 2026-11-24 the account does not move. An ` +
      `account of the agent's own still belongs to ${retired.address}, which alone confirms ` +
      "account changes; on a person's account the person confirms account changes, as before, and " +
      "the agent's wallet never did. Either way only " +
      `${retired.address} claims prizes its entries won and takes back deposits it funded. It ` +
      'still signs those claims and withdrawals (no token of its own leaves it in them but to its ' +
      `successor or a destination its owner listed), and agentpay wallet rotate --wallet ` +
      `${retired.name} --sweep moves what they bring to ${successor.address}. After a leak, treat ` +
      'the Make.fun account as open to whoever holds the old key, and tell the person you work for',
  };
}

/** The Solana wallet in use, or `NO_WALLET` naming how to pick one. */
function solanaInUse(vault: Pick<Vault, 'active'>): VaultEnvelope {
  const active = vault.active('solana');
  if (active === undefined) {
    throw new WalletError(
      'NO_WALLET',
      'no solana wallet is in use: pass --wallet <name> for the wallet to rotate',
    );
  }
  return active;
}

/** The sweep's chain: Solana's, with a known USDC. */
function sweepChain(chain: string | undefined): ResolvedChain {
  const resolved = chainOf(chain ?? 'solana');
  if (resolved.family !== 'solana') {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      `--sweep moves USDC on Solana, not on ${resolved.id}: pass --chain solana or a ` +
        'solana:<genesis> id',
    );
  }
  if (resolved.usdcMint === null) {
    throw new WalletError(
      'CHAIN_UNSUPPORTED',
      `--sweep moves USDC, and ${resolved.id} has no known USDC`,
    );
  }
  return resolved;
}

/**
 * The successor's default name: the old name without a trailing `-<n>`, then `-<n + 1>` (`-2` for a
 * name with none) and on, the first not in the vault, its stem cut to fit a wallet name.
 */
export function successorName(vault: Pick<Vault, 'list'>, old: string): string {
  const taken = new Set(vault.list().map((w) => w.name));
  const numbered = /-(\d{1,9})$/.exec(old);
  const stem = numbered === null ? old : old.slice(0, numbered.index);
  for (let n = numbered === null ? 2 : Number(numbered[1]) + 1; ; n++) {
    const suffix = `-${n}`;
    const name = `${stem.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(name)) return name;
  }
}

/** A fresh secret key of the family: an Ed25519 seed, or a secp256k1 private key from viem. */
function freshKey(family: ChainFamily): Uint8Array {
  if (family === 'solana') {
    const bytes = randomBytes(32);
    const key = new Uint8Array(bytes);
    bytes.fill(0);
    return key;
  }
  return hexToBytes(generatePrivateKey());
}

/** The key's text encodings, fingerprinted at seal so a scan finds the key without unlocking. */
function encodingsFor(family: ChainFamily, key: Uint8Array, address: string): string[] {
  if (family === 'solana') return encodingsOf(key, base58Decode(address)).map((e) => e.text);
  const hex = Buffer.from(key).toString('hex');
  const upper = hex.toUpperCase();
  return [`0x${hex}`, hex, `0x${upper}`, upper];
}

/** The recorded successor's envelope; one gone, or holding another address, is `VAULT_INVALID`. */
function successorEnvelope(
  vault: Pick<Vault, 'get'>,
  retired: VaultEnvelope,
  recorded: Successor,
): VaultEnvelope {
  let successor: VaultEnvelope;
  try {
    successor = vault.get(recorded.name);
  } catch (error) {
    if (!(error instanceof WalletError) || error.code !== 'NO_WALLET') throw error;
    throw new WalletError(
      'VAULT_INVALID',
      `wallet ${retired.name}'s successor ${recorded.name} is not in the vault: it signs nothing`,
    );
  }
  if (successor.address !== recorded.address || successor.family !== retired.family) {
    throw new WalletError(
      'VAULT_INVALID',
      `wallet ${recorded.name} no longer holds ${recorded.address}, the successor ` +
        `${retired.name} was retired in favour of: it signs nothing`,
    );
  }
  return successor;
}

// ---------------------------------------------------------------------------------------------
// The sweep

/**
 * Sends the retired wallet's USDC to its successor, then reads the SOL it still holds: only USDC is
 * swept, and SOL left behind is said. A refusal is answered, never thrown.
 */
async function sweepRetired(
  ctx: RotateContext,
  retired: VaultEnvelope,
  successor: VaultEnvelope,
  chain: ResolvedChain,
  relay: string | undefined,
): Promise<RotateSweep> {
  const usdc = await sweepUsdc(ctx, retired, successor, chain, relay);
  let lamports: bigint | null = null;
  try {
    const reader = ctx.reader(chain.id, ctx.policy());
    lamports = await reader.balance(retired.address as Parameters<typeof reader.balance>[0]);
  } catch {
    // An unread balance is said as null; the sweep's answer stands.
  }
  return {
    ...usdc,
    sol_left_lamports: lamports === null ? null : lamports.toString(),
    sol_left_why:
      lamports === null || lamports === 0n
        ? null
        : `only USDC is swept: ${retired.address} still holds ${lamports} lamports of SOL, ` +
          'which stay with the retired wallet',
  };
}

/** The USDC half of the sweep. */
async function sweepUsdc(
  ctx: RotateContext,
  retired: VaultEnvelope,
  successor: VaultEnvelope,
  chain: ResolvedChain,
  relay: string | undefined,
): Promise<UsdcSweep> {
  const nothing = (held: bigint, why: string): UsdcSweep => ({
    chain: chain.id,
    held: held.toString(),
    amount: '0',
    send: null,
    refused: null,
    why,
  });
  const refused = (held: bigint, answer: FailureAnswer): UsdcSweep => ({
    chain: chain.id,
    held: held.toString(),
    amount: '0',
    send: null,
    refused: answer,
    why: `nothing was swept: ${answer.why}`,
  });
  let held = 0n;
  try {
    const mint = chain.usdcMint as string;
    const loaded = narrowedTo(ctx.policy(), successor.address);
    const reader = ctx.reader(chain.id, loaded);
    const account = await tokenAccountOf(retired.address, mint, chain.id);
    held = (await reader.tokenBalance(account as Parameters<typeof reader.tokenBalance>[0])) ?? 0n;
    if (held === 0n) {
      return nothing(0n, `${retired.address} holds no USDC on ${chain.id}: nothing to sweep`);
    }
    let amount = held;
    if (relay !== undefined) {
      const fee = await relayFee(ctx, loaded, relay, successor.address, held);
      if (fee !== null) {
        if (fee >= held) {
          return nothing(
            held,
            `the relay's fee of ${fee} USDC units is not below the ${held} ${retired.address} ` +
              'holds: nothing was swept',
          );
        }
        amount = held - fee;
      }
    }
    const view = retiredView(ctx.vault, retired.name);
    const { lapse } = ctx;
    const sending: SendContext = {
      vault: view,
      policy: () => loaded,
      signTransaction: (request) => signRetired(ctx, request),
      reader: ctx.reader,
      window: ctx.window,
      submitter: ctx.submitter,
      fetch: ctx.fetch,
      ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
      ...(ctx.pollForMs === undefined ? {} : { pollForMs: ctx.pollForMs }),
      ...(ctx.paymentId === undefined ? {} : { paymentId: ctx.paymentId }),
      ...(lapse === undefined ? {} : { sweep: () => sweepLapsed(lapse(loaded)) }),
    };
    const sent = await send(sending, {
      to: successor.address,
      amount: usdcText(amount),
      chain: chain.id,
      wallet: retired.name,
      ...(relay === undefined ? {} : { relay }),
    });
    if (!sent.ok) return refused(held, sent);
    return {
      chain: chain.id,
      held: held.toString(),
      amount: sent.amount,
      send: sent,
      refused: null,
      why: sent.why,
    };
  } catch (error) {
    return refused(
      held,
      error instanceof ChainReadError
        ? failure('chain_read_failed', error.message)
        : failureOf(error),
    );
  }
}

/** The policy's relay pin for the `relay` origin given, or undefined when it pins none. */
function pinnedRelay(
  loaded: LoadedPolicy,
  relay: string,
): LoadedPolicy['file']['relays'][number] | undefined {
  const origin = railsOriginOf(relay) ?? relay;
  return loaded.file.relays.find((each) => (railsOriginOf(each.origin) ?? each.origin) === origin);
}

/**
 * The relay's fee for sending `amount` to `to`, from its quote, so the sweep leaves room for it;
 * null for a relay the policy does not pin (`send` then answers `fee_payer_not_pinned`).
 */
async function relayFee(
  ctx: Pick<RotateContext, 'fetch'>,
  loaded: LoadedPolicy,
  relay: string,
  to: string,
  amount: bigint,
): Promise<bigint | null> {
  const pin = pinnedRelay(loaded, relay);
  if (pin === undefined) return null;
  const url = new URL(RELAY_QUOTE_PATH, pin.origin);
  url.searchParams.set('to', to);
  url.searchParams.set('amount', amount.toString());
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // Read capped and with a deadline; too large, too slow or not JSON is answered below as no quote.
  const body: unknown = await readCappedJson(response, {
    maxBytes: response.ok ? PEER_DOCUMENT_MAX_BYTES : PEER_ERROR_MAX_BYTES,
    timeoutMs: PEER_READ_TIMEOUT_MS,
  }).catch(() => null);
  const fee = (body as { fee?: unknown } | null)?.fee;
  if (!response.ok || typeof fee !== 'string' || !DECIMAL.test(fee)) {
    throw new WalletError(
      'RELAY_FAILED',
      `relay ${pin.origin} quoted no fee for the sweep (HTTP ${response.status})`,
    );
  }
  return BigInt(fee);
}

// ---------------------------------------------------------------------------------------------
// The retired wallet's one signing path

/**
 * The one signature a retired wallet makes: a transaction bound to a `send` intent to its
 * recorded successor, judged by the gate under the policy in force narrowed to that one
 * destination (`narrowedTo`), with no rails pinned and no approvals, then counted and signed by
 * `sign-transaction`. Anything else, a transaction with no such intent or one paying anyone but the
 * successor, is refused (exit 4 `retired_wallet`, naming the successor's address, with no
 * `approval_id`: nothing lifts it), and nothing is unlocked. The USDC the
 * intent moves to the successor is not counted in the spend window; everything else it moves (a
 * relay's fee leg) and the fee it pays itself are.
 *
 * A wallet that is not retired is `USAGE` (it signs through `sign-transaction`); a retired one with
 * no recorded successor is exit 3 as it always was.
 */
export async function signRetired(
  ctx: RetiredSignContext,
  request: SignTransactionInput,
): Promise<Outcome<SignTransactionAnswer>> {
  try {
    if (request.wallet === undefined) {
      throw new WalletError('USAGE', 'a retired wallet signs only when named by --wallet');
    }
    const retired = ctx.vault.get(request.wallet);
    if (retired.retired === undefined) {
      throw new WalletError(
        'USAGE',
        `wallet ${retired.name} is not retired: it signs through sign-transaction`,
      );
    }
    const recorded = ctx.vault.successorOf(retired.name);
    if (recorded === undefined) {
      return failure(
        'no_wallet',
        `wallet ${retired.name} was retired at ${retired.retired} and names no successor: it ` +
          'signs nothing',
      );
    }
    const successor = successorEnvelope(ctx.vault, retired, recorded);
    const only =
      `wallet ${retired.name} was retired at ${retired.retired}: the only thing it still signs is ` +
      `a transfer of its USDC to its successor ${successor.name} (${successor.address})`;
    const quote = request.quote;
    if (quote?.kind !== 'send' || quote.to !== successor.address) {
      return failure('retired_wallet', `${only}, and this transaction is not bound to one`);
    }
    const loaded = narrowedTo(ctx.policy(), successor.address);
    const { origin: _origin, allowAdd: _allowAdd, ...rest } = request;
    const signed = await signTransaction(
      {
        vault: retiredView(ctx.vault, retired.name),
        rails: {
          pinnedRails: () => [],
          ensureRails: async () => {
            throw new WalletError('USAGE', 'a retired wallet pins no rails');
          },
        },
        policy: () => loaded,
        reader: ctx.reader,
        window: (caps) => sweepWindow(ctx.window(caps), quote.amount),
        ...(ctx.landing === undefined ? {} : { landing: ctx.landing }),
        ...(ctx.lapse === undefined ? {} : { lapse: ctx.lapse }),
      },
      { ...rest, wallet: retired.name },
    );
    if (!signed.ok && signed.exit === 5) {
      // Nothing lifts a hold for a retired wallet: it is refused, never held for an approval.
      const what =
        signed.rule === 'destination_needs_owner'
          ? 'this transaction pays someone else'
          : `this transaction is not one (${signed.rule})`;
      return failure('retired_wallet', `${only}, and ${what}`);
    }
    return signed;
  } catch (error) {
    return failureOf(error);
  }
}

/**
 * The policy in force with its destinations narrowed to `successor`: it is the one `send_to`
 * entry, and there are no payout wallets, x402 origins, unlisted x402 allowance, allowed text
 * effects or operator budget. Its relays, caps, mints and SOL settings stay.
 */
function narrowedTo(loaded: LoadedPolicy, successor: string): LoadedPolicy {
  return {
    ...loaded,
    file: {
      ...loaded.file,
      payout_wallets: [],
      send_to: [successor],
      x402: { origins: [], unlisted_per_day_usdc: '0' },
      texts: { allow_effects: [] },
    },
    operator: null,
    operatorNeeds: null,
  };
}

/** The vault as the retired wallet's own signature reads it: that one wallet's `retired` unset. */
function retiredView(
  vault: Pick<Vault, 'get' | 'active' | 'open' | 'successorOf'>,
  name: string,
): Pick<Vault, 'get' | 'active' | 'open' | 'successorOf'> {
  return {
    get: (nameOrAddress) => {
      const envelope = vault.get(nameOrAddress);
      if (envelope.name !== name) return envelope;
      const { retired: _retired, ...rest } = envelope;
      return rest;
    },
    active: (family) => vault.active(family),
    open: (nameOrAddress) => vault.open(nameOrAddress),
    successorOf: (nameOrAddress) => vault.successorOf(nameOrAddress),
  };
}

/** The spend window with the `toSuccessor` USDC units a sweep moves left out of what it counts. */
function sweepWindow(window: TransactionWindow, toSuccessor: bigint): TransactionWindow {
  return {
    perCall: window.perCall,
    left: () => window.left(),
    unlistedLeft: () => window.unlistedLeft(),
    solLeft: () => window.solLeft(),
    mintLeft: (mint) => window.mintLeft(mint),
    reserveTransaction: (id, spend) =>
      window.reserveTransaction(id, {
        ...spend,
        amount: spend.amount > toSuccessor ? spend.amount - toSuccessor : 0n,
      }),
    selfPaid: (id, landing) => window.selfPaid(id, landing),
    lapsed: (chain, height) => window.lapsed(chain, height),
    finalizedHeightSeen: (chain, height) => window.finalizedHeightSeen(chain, height),
    release: (id) => window.release(id),
  };
}

/** `owner`'s associated token account of `mint`, as the gate and `send` derive it. */
async function tokenAccountOf(owner: string, mint: string, network: string): Promise<string> {
  const [leg] =
    (await x402ExpectedLegs({ network, asset: mint, amount: '1', payTo: owner, extra: {} })) ?? [];
  if (leg === undefined) throw new Error(`no token account of ${mint} derives for ${owner}`);
  return leg.destination;
}

/** USDC units as `parseUsdcAmount` reads them back. */
function usdcText(units: bigint): string {
  const whole = units / 1_000_000n;
  const fraction = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

// ---------------------------------------------------------------------------------------------
// On the local home

export interface RotateHomeOptions {
  /** The process environment (`AGENTPAY_HOME`, the unlock, budget and RPC variables). */
  env: Env;
  /**
   * Whose environment `env` is: the CLI's `wallet rotate` is the `caller`, so its
   * budget variables only narrow and its RPC override must be one the policy lists.
   */
  envOwner: EnvOwner;
  /** For the RPC and the relay; default global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** The clock for the vault's stamps and the spend window. */
  now?: () => Date;
  /** The user's home directory (the vault's `~/.git` rule); default `HOME`, else `os.homedir()`. */
  userHome?: string;
  /** An OS store held in this process, for tests (never the real store). */
  keyring?: () => Promise<KeyringModule>;
  /** The module the keychain child imports; default `@napi-rs/keyring`. */
  keyringModule?: string;
}

/**
 * `rotate` on the local `AGENTPAY_HOME`, wired as the wallet service wires `send`: the vault under
 * the unlock order, the policy in force, the one spend window, the Solana RPC (`rpcUrlFor`) and
 * its submitter. The CLI's owner-only `wallet rotate` calls it; it is never an MCP tool.
 */
export async function rotateWallet(
  options: RotateHomeOptions,
  input: RotateInput,
): Promise<Outcome<RotateAnswer>> {
  try {
    const env = options.env;
    const home = walletHomeOf(env);
    const envHome = env.HOME?.trim();
    const userHome =
      options.userHome ?? (envHome === undefined || envHome === '' ? homedir() : envHome);
    const now = options.now ?? (() => new Date());
    const fetchFn = options.fetch ?? fetch;
    const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
    const unlock = unlockSources({
      home,
      env,
      ...(options.keyring === undefined ? {} : { keyring: options.keyring }),
      ...(options.keyringModule === undefined ? {} : { keyringModule: options.keyringModule }),
    });
    const vault = await Vault.load({ home, unlock, now, userHome });
    const spendFile = join(walletsDir(home), SPEND_FILE);
    const owner = options.envOwner;
    const rpcUrl = (chain: string, loaded: LoadedPolicy) => {
      if (owner === 'caller') checkCallerRpc(SOLANA_RPC_ENV, solanaRpcOverride(env), loaded, chain);
      return rpcUrlFor(chain, loaded.file, env);
    };
    return await rotate(
      {
        vault,
        policy: () => loadPolicy(home, env, owner),
        reader: (chain, loaded) =>
          createChainReader({ rpcUrl: rpcUrl(chain, loaded), ...fetchOption }),
        window: (caps) => new SpendWindow({ ...caps, file: spendFile, now: () => now().getTime() }),
        landing: (chain, loaded) =>
          createLandingReader({ rpcUrl: rpcUrl(chain, loaded), ...fetchOption }),
        lapse: ownerLapse({ spendFile, env, envOwner: owner, now, ...fetchOption }),
        submitter: (chain, loaded) => rpcSubmitter(rpcUrl(chain, loaded), fetchFn),
        fetch: fetchFn,
      },
      input,
    );
  } catch (error) {
    return failureOf(error);
  }
}
