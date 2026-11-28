// The `solana-ready` surface: solana-test-validator 3.1.10 boots on free loopback ports from a
// genesis made for the run (a 6-decimal mint, the PAYER's funded token account, SOL for the
// sponsors), and answers through its front door (JSON-RPC on 127.0.0.1): its version; the System,
// Token, Associated Token, memo, compute budget and lookup-table programs executable; the mint's
// supply and decimals; the PAYER holding its USDC and 0 lamports. One sponsored transfer (SPONSOR
// pays the fee and the payee's token-account rent, PAYER signs only as the token owner) lands and
// is polled to `confirmed`; the sponsor paid fee and rent and nothing else, and solana-funds holds.
// The validator's own sockets are checked with lsof, since the net tripwire cannot see a native
// child. Skips with the reason when solana-test-validator 3.1.10 is not on PATH.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  type Address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  unwrapOption,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget';
import {
  LEGACY_MEMO_PROGRAM_ADDRESS_V1,
  LEGACY_MEMO_PROGRAM_ADDRESS_V3,
  MEMO_PROGRAM_ADDRESS,
} from '@solana-program/memo';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  getCreateAssociatedTokenIdempotentInstruction,
  getMintDecoder,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import {
  associatedTokenAddress,
  GENESIS_DECIMALS,
  MINT_SIZE,
  PAYER_USDC,
  TOKEN_ACCOUNT_RENT,
} from '../fixtures/solana-genesis.ts';
import { readSolanaKeys, SOLANA_KEYS_FILE } from '../fixtures/solana-keys.ts';
import {
  checkSolanaFunds,
  fundsReaderOf,
  type SolanaFundsReport,
} from '../invariants/solana-funds.ts';
import { readOrigin } from '../lib/origin.ts';
import { poll } from '../lib/poll.ts';
import { runDir } from '../lib/run-dir.ts';
import {
  SOLANA_VERSION,
  type SocketReport,
  type Validator,
  validatorOrSkip,
  validatorSockets,
} from '../lib/validator.ts';

const run = runDir();

/** The Address Lookup Table program (no client package in e2e's pins). */
const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111' as Address;

/** Every program a Solana surface relies on, present and executable at genesis on 3.1.10. */
const PROGRAMS: readonly { name: string; address: Address }[] = [
  { name: 'System', address: SYSTEM_PROGRAM_ADDRESS },
  { name: 'Token', address: TOKEN_PROGRAM_ADDRESS },
  { name: 'Associated Token', address: ASSOCIATED_TOKEN_PROGRAM_ADDRESS },
  { name: 'Memo v1', address: LEGACY_MEMO_PROGRAM_ADDRESS_V1 },
  { name: 'Memo v3', address: LEGACY_MEMO_PROGRAM_ADDRESS_V3 },
  { name: 'Compute Budget', address: COMPUTE_BUDGET_PROGRAM_ADDRESS },
  { name: 'Address Lookup Table', address: LOOKUP_TABLE_PROGRAM },
];

/** One USDC, in base units. */
const TRANSFER = 1_000_000n;

interface ReadyRecord {
  rpcUrl: string;
  wsUrl: string;
  ports: Validator['ports'];
  readyMs: number;
  version?: string;
  programs: Record<string, { address: Address; executable: boolean | null }>;
  mint: Address;
  supply?: string;
  decimals?: number;
  payer: Address;
  payerUsdc?: string;
  payerLamports?: string;
  transfer?: {
    signature: Signature;
    confirmationStatus: string | null;
    confirmMs: number;
    fee: string;
    sponsorSpent: string;
    payeeUsdc: string;
    payerUsdcAfter: string;
  };
  sockets?: SocketReport;
  funds?: Pick<SolanaFundsReport, 'ok' | 'violations' | 'payerSigned'>;
}

let validator: Validator | null = null;
let launchError: unknown = null;
try {
  validator = await validatorOrSkip({ run });
} catch (err) {
  launchError = err;
}

if (launchError) {
  // `#` would come out TAP-escaped in the name the orchestrator quotes
  const message = (
    launchError instanceof Error ? launchError.message : String(launchError)
  ).replaceAll('#', '');
  test(`validator launch: ${message}`, () => {
    throw launchError;
  });
} else if (validator) {
  const v = validator;
  const { rpc, roles, genesis } = v;
  const payerAta = genesis.tokenAccounts[roles.PAYER.address] as Address;
  const record: ReadyRecord = {
    rpcUrl: v.rpcUrl,
    wsUrl: v.wsUrl,
    ports: v.ports,
    readyMs: v.readyMs,
    programs: {},
    mint: genesis.mint,
    payer: roles.PAYER.address,
  };
  after(async () => {
    writeFileSync(join(run, 'solana-ready.json'), `${JSON.stringify(record, null, 2)}\n`);
    await v.stop();
  });

  test('origin.json records the validator on 127.0.0.1 under solana, past slot 0', async () => {
    const origin = readOrigin(run);
    const entry = origin?.processes.solana;
    assert.equal(entry?.origin, v.rpcUrl);
    assert.equal(entry?.pid, v.pid);
    assert.equal(entry?.ws, v.wsUrl);
    assert.match(v.rpcUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(v.ports.ws, v.ports.rpc + 1);
    assert.ok((await rpc.getSlot().send()) > 0n, 'slot is past 0');
  });

  test(`getVersion answers solana-core ${SOLANA_VERSION}`, async () => {
    const version = await rpc.getVersion().send();
    record.version = version['solana-core'];
    assert.equal(version['solana-core'], SOLANA_VERSION);
  });

  for (const { name, address } of PROGRAMS) {
    test(`${name} program ${address} is executable`, async () => {
      const { value } = await rpc
        .getAccountInfo(address, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } })
        .send();
      record.programs[name] = { address, executable: value?.executable ?? null };
      assert.ok(value, `${name} ${address} is not in genesis`);
      assert.equal(value.executable, true);
    });
  }

  // @solana-program/memo 0.16's default program (p-memo) postdates Agave 3.1.10's genesis: a memo
  // built with its default address cannot land here, so validator surfaces put memos on v3 or v1.
  test(`memo default ${MEMO_PROGRAM_ADDRESS} is not in 3.1.10's genesis: memos use Memo v3 or v1`, async () => {
    const { value } = await rpc
      .getAccountInfo(MEMO_PROGRAM_ADDRESS, {
        encoding: 'base64',
        dataSlice: { offset: 0, length: 0 },
      })
      .send();
    record.programs['Memo (p-memo, @solana-program/memo default)'] = {
      address: MEMO_PROGRAM_ADDRESS,
      executable: value?.executable ?? null,
    };
    assert.equal(value, null);
  });

  test('the mint has the genesis supply, 6 decimals, and no mint or freeze authority', async () => {
    const supply = await rpc.getTokenSupply(genesis.mint).send();
    record.supply = supply.value.amount;
    record.decimals = supply.value.decimals;
    assert.equal(supply.value.amount, genesis.supply.toString());
    assert.equal(supply.value.decimals, GENESIS_DECIMALS);
    const { value } = await rpc.getAccountInfo(genesis.mint, { encoding: 'base64' }).send();
    assert.ok(value, 'the mint is not in genesis');
    assert.equal(value.owner, TOKEN_PROGRAM_ADDRESS);
    const mint = getMintDecoder().decode(Buffer.from(value.data[0], 'base64'));
    assert.equal(Buffer.from(value.data[0], 'base64').length, MINT_SIZE);
    assert.equal(unwrapOption(mint.mintAuthority), null);
    assert.equal(unwrapOption(mint.freezeAuthority), null);
  });

  test('the PAYER holds its USDC and 0 lamports; its keys are only in solana-keys.json', async () => {
    const usdc = await rpc.getTokenAccountBalance(payerAta).send();
    const lamports = (await rpc.getBalance(roles.PAYER.address).send()).value;
    record.payerUsdc = usdc.value.amount;
    record.payerLamports = lamports.toString();
    assert.equal(usdc.value.amount, PAYER_USDC.toString());
    assert.equal(lamports, 0n);
    const keys = readSolanaKeys(run);
    assert.equal(keys?.sets.at(-1)?.roles.PAYER.address, roles.PAYER.address, SOLANA_KEYS_FILE);
  });

  test('a sponsored transfer lands: SPONSOR pays fee and rent, PAYER signs as owner, polled to confirmed', async () => {
    const payeeAta = await associatedTokenAddress(roles.PAYEE.address, genesis.mint);
    const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(roles.SPONSOR, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      (m) =>
        appendTransactionMessageInstructions(
          [
            getCreateAssociatedTokenIdempotentInstruction({
              payer: roles.SPONSOR,
              ata: payeeAta,
              owner: roles.PAYEE.address,
              mint: genesis.mint,
            }),
            getTransferCheckedInstruction({
              source: payerAta,
              mint: genesis.mint,
              destination: payeeAta,
              authority: roles.PAYER,
              amount: TRANSFER,
              decimals: GENESIS_DECIMALS,
            }),
          ],
          m,
        ),
    );
    const signed = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(signed);
    const t0 = Date.now();
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(signed), {
        encoding: 'base64',
        preflightCommitment: 'confirmed',
      })
      .send();
    // a send can answer a signature for a transaction that never reaches the bank: poll its status
    const status = await poll(
      async () => (await rpc.getSignatureStatuses([signature]).send()).value[0] ?? null,
      (s) =>
        s !== null &&
        (s.err !== null ||
          s.confirmationStatus === 'confirmed' ||
          s.confirmationStatus === 'finalized'),
      { what: `transfer ${signature} to reach confirmed`, timeoutMs: 30_000, intervalMs: 100 },
    );
    const confirmMs = Date.now() - t0;
    assert.equal(status?.err, null, `transfer failed: ${JSON.stringify(status?.err)}`);

    const tx = await rpc
      .getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'json',
        maxSupportedTransactionVersion: 0,
      })
      .send();
    assert.ok(tx?.meta, 'getTransaction returned no meta');
    const keys = tx.transaction.message.accountKeys;
    const at = (who: Address): number => keys.indexOf(who);
    const sponsor = at(roles.SPONSOR.address);
    const payer = at(roles.PAYER.address);
    assert.equal(sponsor, 0, 'the SPONSOR is the fee payer');
    assert.ok(
      payer > 0 && payer < tx.transaction.message.header.numRequiredSignatures,
      'the PAYER signs',
    );
    const fee = BigInt(tx.meta.fee);
    const spent =
      BigInt(tx.meta.preBalances[sponsor] ?? 0) - BigInt(tx.meta.postBalances[sponsor] ?? 0);
    assert.equal(spent, fee + TOKEN_ACCOUNT_RENT, 'the sponsor paid the fee and one rent, no more');
    assert.equal(BigInt(tx.meta.preBalances[payer] ?? -1), 0n);
    assert.equal(BigInt(tx.meta.postBalances[payer] ?? -1), 0n);

    const payee = (await rpc.getTokenAccountBalance(payeeAta, { commitment: 'confirmed' }).send())
      .value.amount;
    const payerAfter = (
      await rpc.getTokenAccountBalance(payerAta, { commitment: 'confirmed' }).send()
    ).value.amount;
    record.transfer = {
      signature,
      confirmationStatus: status?.confirmationStatus ?? null,
      confirmMs,
      fee: fee.toString(),
      sponsorSpent: spent.toString(),
      payeeUsdc: payee,
      payerUsdcAfter: payerAfter,
    };
    assert.equal(payee, TRANSFER.toString());
    assert.equal(payerAfter, (PAYER_USDC - TRANSFER).toString());
  });

  test('the validator holds no socket off loopback (lsof, where installed)', (t) => {
    const sockets = validatorSockets(v.pid);
    record.sockets = sockets;
    if (!sockets.available) {
      t.diagnostic('lsof is not available here: the validator sockets were not listed');
      return;
    }
    assert.ok(sockets.sockets.length > 0, 'lsof listed no socket of the validator');
    assert.deepEqual(sockets.offLoopback, []);
  });

  test('solana-funds: no sponsor holds the mint or any authority over the payer, payer at 0 lamports', async () => {
    const report = await checkSolanaFunds({
      reader: fundsReaderOf(rpc),
      run,
      payer: roles.PAYER.address,
      sponsors: {
        SPONSOR: roles.SPONSOR.address,
        HOUSE: roles.HOUSE.address,
        RELAY: roles.RELAY.address,
      },
      mint: genesis.mint,
      payerTokenAccounts: [payerAta],
      surface: 'solana-ready',
    });
    record.funds = {
      ok: report.ok,
      violations: report.violations,
      payerSigned: report.payerSigned,
    };
    assert.deepEqual(report.violations, []);
    assert.ok(report.payerSigned.length >= 1, 'the transfer the payer signed was checked');
  });
}
