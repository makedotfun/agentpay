import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  AccountRole,
  type Address,
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getTransferCheckedInstruction } from '@solana-program/token';
import {
  encodeRailsPayload,
  openRails,
  sealRails,
  serializeRailsEnvelope,
} from '../rails/envelope.ts';
import { type RailsPayload, RailsPayloadSchema } from '../rails/schema.ts';
import { type EntryFeeFixture, entryFeePlan } from './entry-fee.ts';
import {
  compileFixture,
  ENTRY_FEE_MEMO_PROGRAM,
  type MakefunKeys,
  type MakefunTransaction,
  type MakefunWorld,
  makefunKeys,
  makefunWorld,
  meta,
  noop,
  PRIZE_ESCROW_PROGRAM,
  type TestRails,
  worldAccounts,
} from './rails.ts';

/**
 * Make.fun's REAL rails payload: the bytes its server builds for its rails file, for a fixed test
 * configuration, copied byte for byte into `./makefun-payload.real.json`. `./real-payload.test.ts`
 * pins its sha256 and says how to refresh it. Never edit the copy.
 *
 * Its house addresses are Make.fun's published test keys: each role's 32-byte Ed25519 private key
 * is `sha256("make.fun agentpay rails test key: <role>")`. No money is, or may ever be, held by
 * them; the seeds are computed here from that public text, never stored. With them a fixture's
 * transactions carry the fee payers and co-signers the real payload lists, which
 * {@link realMakefunKeys} supplies in the place of `makefunKeys`' fresh house keys.
 *
 * Test-only: no `src/*.ts` entry imports this module, so nothing published reads the file.
 */

/** The copy's file name, beside this module. */
export const REAL_PAYLOAD_FILE = 'makefun-payload.real.json';

/** What a Make.fun test key's seed is the sha256 of, before its role. */
export const MAKEFUN_TEST_KEY_SEED_PREFIX = 'make.fun agentpay rails test key: ';

/** The house roles Make.fun's test keys stand in for. */
export const MAKEFUN_TEST_KEY_ROLES = [
  'prize_wallet',
  'fund',
  'curator',
  'compliance',
  'market_operator',
] as const;

export type MakefunTestKeyRole = (typeof MAKEFUN_TEST_KEY_ROLES)[number];

/** The copy's exact bytes. */
export function realPayloadBytes(): Uint8Array {
  return Uint8Array.from(readFileSync(new URL(`./${REAL_PAYLOAD_FILE}`, import.meta.url)));
}

/**
 * The copy parsed through the rails schema (`RailsPayloadSchema`). Throws, naming every issue, when
 * the schema refuses it: agentpay and Make.fun would then disagree on the file's shape.
 */
export function loadRealPayload(bytes: Uint8Array = realPayloadBytes()): RailsPayload {
  const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const parsed = RailsPayloadSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.map(String).join('.') || '(payload)'}: ${i.message}`)
      .join('; ');
    throw new Error(`${REAL_PAYLOAD_FILE} does not match the rails schema: ${issues}`);
  }
  return parsed.data;
}

/** A role's test seed: sha256 of the prefix and the role, UTF-8. Public on purpose. */
function testKeySeed(role: MakefunTestKeyRole): Uint8Array {
  return Uint8Array.from(
    createHash('sha256').update(`${MAKEFUN_TEST_KEY_SEED_PREFIX}${role}`, 'utf8').digest(),
  );
}

/** A role's Make.fun test key as a non-extractable signer. */
export function makefunTestKeySigner(role: MakefunTestKeyRole): Promise<KeyPairSigner> {
  return createKeyPairSignerFromPrivateKeyBytes(testKeySeed(role));
}

/**
 * `makefunKeys()` with every house role the real payload names made from Make.fun's test seeds:
 * the prize wallet (also the house fee payer, as Make.fun's server picks it, so
 * `houseFeePayer` and `prizeWallet` are one key), the fund, the curator, the compliance key and the
 * market operator. The wallet, its other wallets, the stranger, the creator, the sponsor and the
 * rails signer stay fresh.
 */
export async function realMakefunKeys(): Promise<MakefunKeys> {
  const fresh = await makefunKeys();
  const [prizeWallet, fund, curator, compliance, operator] = await Promise.all(
    MAKEFUN_TEST_KEY_ROLES.map((role) => makefunTestKeySigner(role)),
  );
  if (!prizeWallet || !fund || !curator || !compliance || !operator) {
    throw new RangeError('a Make.fun test key is missing');
  }
  return {
    ...fresh,
    houseFeePayer: prizeWallet,
    prizeWallet,
    fund,
    curator,
    compliance,
    operator,
  };
}

/** A fresh world on {@link realMakefunKeys}. */
export async function realMakefunWorld(): Promise<MakefunWorld> {
  return makefunWorld(await realMakefunKeys());
}

/**
 * The real payload sealed by `signer` (a fresh key by default) over the copy's exact bytes, then
 * opened as a wallet opens a served file: `pinned` is what the gate receives. `change` derives a
 * variant from the real payload (a fee payer dropped), re-encoded: its bytes are then no longer the
 * copy's, which only such a variant may be.
 */
export async function realRails(
  signer?: KeyPairSigner,
  change?: (payload: RailsPayload) => RailsPayload,
): Promise<TestRails> {
  const key = signer ?? (await generateKeyPairSigner());
  const payloadBytes =
    change === undefined ? realPayloadBytes() : encodeRailsPayload(change(loadRealPayload()));
  const envelope = await sealRails(payloadBytes, [key]);
  const file = serializeRailsEnvelope(envelope);
  const opened = openRails(file);
  return {
    payload: opened.payload,
    payloadBytes: opened.payloadBytes,
    envelope,
    file,
    pinned: { payload: opened.payload, signers: opened.signers },
  };
}

/**
 * The wallet-paid quote's entry fee (legacy, the wallet the fee payer and one signer, memo then the
 * pot and fund legs, the reference on the first) with `memo` in place of
 * `make.fun entry fee <slug>`: `entry-fee:<payment id>` is the memo Make.fun's winnings-paid fee
 * carries (a house send from the prize wallet). A wallet is not asked to sign that send, so neither
 * rails file lists `entry-fee:` as a memo prefix; this shape only shows what each makes of such a
 * memo.
 */
export function entryFeeWithMemo(world: MakefunWorld, memo: string): EntryFeeFixture {
  const q = { ...entryFeePlan(world), memo };
  const wallet = world.keys.wallet.address;
  const fundAccount = q.fundAccount;
  if (fundAccount === null) throw new RangeError('the default quote has a fund share');
  const transfer = (destination: Address, amount: bigint): Instruction =>
    getTransferCheckedInstruction({
      source: q.payerTokenAccount,
      mint: q.mint,
      destination,
      authority: noop(wallet),
      amount,
      decimals: q.decimals,
    });
  const pot = transfer(q.vault, q.pot);
  const fixture = compileFixture({
    name: `entry fee, memo ${memo}`,
    version: 'legacy',
    feePayer: wallet,
    instructions: [
      getAddMemoInstruction({ memo }, { programAddress: ENTRY_FEE_MEMO_PROGRAM }),
      {
        ...pot,
        accounts: [...(pot.accounts ?? []), { address: q.reference, role: AccountRole.READONLY }],
      },
      transfer(fundAccount, q.fund),
    ],
    before: worldAccounts(world),
    unitsConsumed: 18_000n,
    effect: (ledger) => {
      ledger.tokens(q.payerTokenAccount, q.vault, q.pot);
      ledger.tokens(q.payerTokenAccount, fundAccount, q.fund);
    },
  });
  return { ...fixture, quote: q };
}

/**
 * One prize-escrow instruction by its name in the real payload, signed and paid by the wallet: its
 * discriminator (read from the copy, never retyped) and eight zero bytes, the wallet a writable
 * signer and the escrow writable. A synthetic call, not Make.fun's account layout for it: it stands
 * for the instructions the real payload lists beyond what `testRails` lists (`challenge_commit`,
 * `challenge_reveal`, `attest`), so each rails file's answer to the discriminator shows. Its
 * simulation moves nothing but the wallet's own fee.
 */
export function prizeEscrowCall(world: MakefunWorld, name: string): MakefunTransaction {
  const listed = loadRealPayload().programs.prize_escrow?.instructions.find((i) => i.name === name);
  if (listed === undefined) throw new RangeError(`the real payload lists no prize_escrow ${name}`);
  const data = new Uint8Array(16);
  data.set(Buffer.from(listed.discriminator, 'hex'), 0);
  const wallet = world.keys.wallet.address;
  return compileFixture({
    name: `prize_escrow ${name}`,
    version: 'legacy',
    feePayer: wallet,
    instructions: [
      {
        programAddress: PRIZE_ESCROW_PROGRAM,
        accounts: [
          meta(wallet, AccountRole.WRITABLE_SIGNER),
          meta(world.escrow, AccountRole.WRITABLE),
        ],
        data,
      },
    ],
    before: worldAccounts(world),
    unitsConsumed: 12_000n,
    effect: () => {},
  });
}
