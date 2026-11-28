import {
  type Address,
  type Blockhash,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase58Decoder,
  type KeyPairSigner,
} from '@solana/kit';
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { SOLANA_MAINNET, USDC_DECIMALS, USDC_MINT_MAINNET } from '../contract.ts';

/**
 * The keys a fixture is built from, made fresh on every call: no secret is stored anywhere and a
 * private key never leaves its non-extractable `CryptoKey`. The signer roles (the wallet when made
 * here, the sponsor, the stranger) are kit `KeyPairSigner`s, so a test can co-sign and verify; the
 * rest are random 32-byte addresses, which is all a program id, a table or an owner needs to be.
 */
export interface FixtureKeys {
  /** CAIP-2 id the fixtures are built for. */
  chain: string;
  /** The wallet whose slot the signer fills: the payer, the token authority. */
  wallet: Address;
  /** The fee payer of a sponsored payment (an x402 facilitator, a house key). */
  sponsor: Address;
  /** The x402 `payTo`: the owner of the primary leg's token account. */
  payee: Address;
  /** Owners of the two split legs (`extra.splits`). */
  splitPayees: readonly [Address, Address];
  /** Someone the policy knows nothing about: a delegate, a third signer, a wrong destination. */
  stranger: Address;
  /** Make.fun-shaped house accounts: the escrow whose token account is the pot's vault, the fund. */
  escrow: Address;
  fund: Address;
  /** A house fee payer a fixture rails file pins (never a signer in these fixtures). */
  house: Address;
  /** The token every leg moves (USDC on mainnet unless given). */
  mint: Address;
  decimals: number;
  /** A program nothing recognises. */
  unknownProgram: Address;
  /** The lookup table a v0 fixture loads accounts from. */
  lookupTable: Address;
  /** A durable nonce account. */
  nonceAccount: Address;
  /** The key a fixture rails envelope says it was signed by. */
  railsSigner: Address;
  /** A signer for every signer role made here (never for a wallet the caller gave). */
  signers: ReadonlyMap<Address, KeyPairSigner>;
}

export interface FixtureKeyOptions {
  /** Build for this wallet (a vault's address) instead of a fresh one. */
  wallet?: Address;
  chain?: string;
  mint?: Address;
  decimals?: number;
}

const randomBytes32 = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

/** A fresh random address (not necessarily on the curve; no key behind it). */
export function freshAddress(): Address {
  return getAddressDecoder().decode(randomBytes32());
}

/** A fresh random blockhash, base58 of 32 bytes. */
export function freshBlockhash(): Blockhash {
  return getBase58Decoder().decode(randomBytes32()) as Blockhash;
}

/** Fresh keys for one fixture: every role distinct, nothing reused across calls. */
export async function fixtureKeys(options: FixtureKeyOptions = {}): Promise<FixtureKeys> {
  const made = await Promise.all([
    options.wallet === undefined ? generateKeyPairSigner() : null,
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);
  const signers = new Map<Address, KeyPairSigner>();
  for (const signer of made) if (signer) signers.set(signer.address, signer);
  const [walletSigner, sponsor, stranger] = made;
  if (!sponsor || !stranger) throw new Error('fixture signers were not made');
  const wallet = options.wallet ?? walletSigner?.address;
  if (wallet === undefined) throw new Error('fixture wallet was not made');
  return {
    chain: options.chain ?? SOLANA_MAINNET,
    wallet,
    sponsor: sponsor.address,
    payee: freshAddress(),
    splitPayees: [freshAddress(), freshAddress()],
    stranger: stranger.address,
    escrow: freshAddress(),
    fund: freshAddress(),
    house: freshAddress(),
    mint: options.mint ?? (USDC_MINT_MAINNET as Address),
    decimals: options.decimals ?? USDC_DECIMALS,
    unknownProgram: freshAddress(),
    lookupTable: freshAddress(),
    nonceAccount: freshAddress(),
    railsSigner: freshAddress(),
    signers,
  };
}

/** The associated token account of `owner` for `mint` (Token program). */
export async function tokenAccountOf(owner: Address, mint: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}
