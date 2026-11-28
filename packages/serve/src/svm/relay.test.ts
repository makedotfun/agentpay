import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAgentpayError } from '@agentpay/core';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import { decodeWire, fillSignature } from '@agentpay/solana/decode';
import {
  type FixtureKeys,
  fixtureKeys,
  tokenAccountOf as fixtureTokenAccountOf,
  freshAddress,
  freshBlockhash,
  x402Payment,
} from '@agentpay/solana/fixtures';
import { base58Encode } from '@agentpay/solana/keys';
import { createChainReader } from '@agentpay/solana/rpc';
import { createSponsoredRentLedger } from '@agentpay/solana/x402-facilitator';
import {
  type Address,
  type Blockhash,
  createSolanaRpc,
  devnet,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type KeyPairSigner,
  partiallySignTransaction,
  type SignatureBytes,
} from '@solana/kit';
import { type FacilitatorSvmSigner, SettlementCache, toFacilitatorSvmSigner } from '@x402/svm';
import { afterEach, describe, expect, it } from 'vitest';
import { Relayer } from '../relayer/relayer.ts';
import { EXECUTOR_KEY, fakeChain, RECEIVER } from '../relayer/test-chain.ts';
import { type Ledger, openLedger, type ReservedPayment } from '../store/ledger.ts';
import {
  SolanaRelay,
  type SolanaRelayOptions,
  solanaLandingChain,
  solanaReconciler,
  tokenAccountOf,
} from './relay.ts';

// The Solana send relay over a fake JSON-RPC endpoint (kit's own HTTP transport reaches it), and
// reconcile resolving a Solana reservation from that endpoint. Keys are made fresh per test.

const NETWORK = SOLANA_DEVNET;
const MINT = USDC_MINT_DEVNET as Address;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const FEE = { bps: 25, minAmount: 1_000n };
const RENT = 400_000n;

let servers: Server[] = [];
let dataDirs: string[] = [];
let ledgers: Ledger[] = [];

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  for (const ledger of ledgers) ledger.close();
  ledgers = [];
  for (const dir of dataDirs) rmSync(dir, { recursive: true, force: true });
  dataDirs = [];
});

interface FakeRpc {
  url: string;
  blockhash: string;
  lastValidBlockHeight: number;
  /** The finalized block height. */
  height: number;
  /** Accounts that exist, as `jsonParsed` answers them. */
  accounts: Map<string, unknown>;
  /** Signatures the chain holds, with their error (null: succeeded). */
  landed: Map<string, unknown>;
  /** Blockhashes isBlockhashValid answers true for. */
  validBlockhashes: Set<string>;
  /** Every method called, in order. */
  methods: string[];
  /** Each wire sendTransaction was given. */
  sent: string[];
  /** The Rent sysvar's lamports a byte: mainnet's 5 080 (2026-11-24) unless a test sets it. */
  lamportsPerByte: number;
  /** Runs as each wire reaches sendTransaction, before it lands (another transaction landing first). */
  onSend?: (wire: string) => void;
  /** Lamports the fee payer funded for token accounts its sends created on landing. */
  rentFunded: bigint;
  /** sendTransaction takes and lands the wire, then drops the connection unanswered. */
  dropSendAnswer: boolean;
  /** sendTransaction answers this JSON-RPC error, taking nothing. */
  refuseSend?: { code: number; message: string };
}

/** The fee payer's signature (slot 0) of a base64 wire, base58: what sendTransaction answers. */
function signatureOf(wire: string): string {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const first = Object.values(tx.signatures)[0];
  if (!first) throw new Error('an unsigned wire was sent');
  return base58Encode(first);
}

function systemAccount(): unknown {
  return {
    lamports: 1_000_000_000,
    owner: SYSTEM_PROGRAM,
    data: ['', 'base64'],
    executable: false,
    rentEpoch: 0,
    space: 0,
  };
}

function tokenAccount(owner: Address, amount = 0n): unknown {
  return {
    lamports: 1_488_440,
    owner: TOKEN_PROGRAM,
    executable: false,
    rentEpoch: 0,
    space: 165,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner,
          mint: MINT,
          isNative: false,
          state: 'initialized',
          tokenAmount: {
            amount: amount.toString(),
            decimals: 6,
            uiAmount: 0,
            uiAmountString: '0',
          },
        },
      },
    },
  };
}

function lamportsOf(account: unknown): number {
  return (account as { lamports: number }).lamports;
}

/**
 * A Solana JSON-RPC endpoint over an in-memory chain: accounts, a clean simulation, a send that
 * lands, its statuses and its confirmed token balances (each transfer's amount at its destination).
 */
async function fakeRpc(): Promise<FakeRpc> {
  const fake: FakeRpc = {
    url: '',
    blockhash: freshBlockhash(),
    lastValidBlockHeight: 1_150,
    height: 1_000,
    accounts: new Map(),
    landed: new Map(),
    validBlockhashes: new Set(),
    methods: [],
    sent: [],
    lamportsPerByte: 5_080,
    rentFunded: 0n,
    dropSendAnswer: false,
  };
  fake.validBlockhashes.add(fake.blockhash);
  const context = { slot: 100 };
  const accountAt = (address: string): unknown => fake.accounts.get(address) ?? null;
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'getLatestBlockhash':
        return {
          context,
          value: { blockhash: fake.blockhash, lastValidBlockHeight: fake.lastValidBlockHeight },
        };
      case 'getMultipleAccounts':
        return { context, value: (params[0] as string[]).map(accountAt) };
      case 'simulateTransaction': {
        const keys = (params[1] as { accounts: { addresses: string[] } }).accounts.addresses;
        const states = keys.map((k) => fake.accounts.get(k) ?? systemAccount());
        return {
          context,
          value: {
            err: null,
            logs: [],
            accounts: states,
            preBalances: states.map(lamportsOf),
            postBalances: states.map(lamportsOf),
            unitsConsumed: 6_000,
            returnData: null,
          },
        };
      }
      case 'getTokenAccountBalance': {
        const account = fake.accounts.get(params[0] as string);
        if (account === undefined) return undefined;
        return { context, value: { amount: '0', decimals: 6, uiAmount: 0, uiAmountString: '0' } };
      }
      case 'sendTransaction': {
        const wire = params[0] as string;
        fake.onSend?.(wire);
        fake.sent.push(wire);
        const signature = signatureOf(wire);
        fake.landed.set(signature, null);
        // A create of a missing account opens it with the fee payer's lamports as it lands.
        for (const ix of decodeWire(wire, 'base64').instructions) {
          if (ix.kind !== 'ata-create-idempotent' || fake.accounts.has(ix.ata)) continue;
          fake.rentFunded += BigInt((128 + 165) * fake.lamportsPerByte);
          fake.accounts.set(ix.ata, tokenAccount(ix.owner));
        }
        return signature;
      }
      case 'getSignatureStatuses':
        return {
          context,
          value: (params[0] as string[]).map((s) =>
            fake.landed.has(s)
              ? {
                  slot: 101,
                  confirmations: null,
                  err: fake.landed.get(s),
                  confirmationStatus: 'confirmed',
                  status: { Ok: null },
                }
              : null,
          ),
        };
      case 'getTransaction': {
        const wire = fake.sent.find((w) => signatureOf(w) === params[0]);
        if (wire === undefined) return null;
        const decoded = decodeWire(wire, 'base64');
        const keys = decoded.accounts.map((a) => a.address);
        const rows = decoded.instructions.flatMap((ix) =>
          ix.kind === 'token-transfer-checked'
            ? [
                {
                  accountIndex: keys.indexOf(ix.destination),
                  mint: ix.mint,
                  uiTokenAmount: {
                    amount: ix.amount.toString(),
                    decimals: 6,
                    uiAmount: null,
                    uiAmountString: '',
                  },
                },
              ]
            : [],
        );
        return {
          slot: 101,
          blockTime: null,
          meta: { err: null, preTokenBalances: [], postTokenBalances: rows },
          transaction: { message: { accountKeys: keys }, signatures: [params[0]] },
        };
      }
      case 'getBlockHeight':
        return fake.height;
      case 'isBlockhashValid':
        return { context, value: fake.validBlockhashes.has(params[0] as string) };
      case 'getMinimumBalanceForRentExemption':
        return (128 + Number(params[0])) * fake.lamportsPerByte;
      default:
        return undefined;
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const request = JSON.parse(body) as { id: unknown; method: string; params?: unknown[] };
      fake.methods.push(request.method);
      if (request.method === 'sendTransaction' && fake.refuseSend !== undefined) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: fake.refuseSend }));
        return;
      }
      const result = answer(request.method, request.params ?? []);
      if (request.method === 'sendTransaction' && fake.dropSendAnswer) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          result === undefined
            ? {
                jsonrpc: '2.0',
                id: request.id,
                error: { code: -32602, message: `${request.method}: could not find account` },
              }
            : { jsonrpc: '2.0', id: request.id, result },
        ),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

interface World {
  rpc: FakeRpc;
  keys: FixtureKeys;
  relayer: KeyPairSigner;
  signer: FacilitatorSvmSigner;
  feeTo: Address;
  ledger: Ledger;
  relay: SolanaRelay;
}

/**
 * A relay over a fake endpoint: the fixture's sponsor is the relayer (fee payer), its payee the
 * recipient, a fresh wallet the fee wallet. The recipient's and the fee wallet's token accounts
 * exist unless `recipientAccount` is false.
 */
async function world(
  options: {
    rentUsdc?: bigint;
    recipientAccount?: boolean;
    /** The relay's compute unit limit and price caps. */
    caps?: { units?: number; price?: number };
  } = {},
): Promise<World> {
  const rpc = await fakeRpc();
  const keys = await fixtureKeys({ chain: NETWORK, mint: MINT });
  const relayer = keys.signers.get(keys.sponsor);
  if (relayer === undefined) throw new Error('no sponsor signer');
  const feeTo = freshAddress();
  rpc.accounts.set(await fixtureTokenAccountOf(feeTo, MINT), tokenAccount(feeTo));
  if (options.recipientAccount !== false) {
    rpc.accounts.set(await fixtureTokenAccountOf(keys.payee, MINT), tokenAccount(keys.payee));
  }
  rpc.accounts.set(
    await fixtureTokenAccountOf(keys.wallet, MINT),
    tokenAccount(keys.wallet, 50_000_000n),
  );
  const signer = toFacilitatorSvmSigner(relayer, {
    [NETWORK]: createSolanaRpc(devnet(rpc.url)),
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'agentpay-solana-relay-'));
  dataDirs.push(dataDir);
  const ledger = openLedger({ dataDir });
  ledgers.push(ledger);
  const relayOptions: SolanaRelayOptions = {
    config: {
      network: NETWORK,
      rpcUrl: rpc.url,
      payTo: freshAddress(),
      mint: MINT,
      transactionVersions: [0],
      relayFeeTo: feeTo,
      ...(options.rentUsdc === undefined ? {} : { relayRentUsdc: options.rentUsdc }),
      ...(options.caps?.units === undefined ? {} : { relayMaxComputeUnits: options.caps.units }),
      ...(options.caps?.price === undefined
        ? {}
        : { relayMaxPriorityFeeMicroLamports: options.caps.price }),
    },
    fee: FEE,
    facilitator: {
      feePayer: relayer.address,
      signer,
      settlementCache: new SettlementCache(),
      rentLedger: createSponsoredRentLedger(),
    },
    ledger,
    landing: { attempts: 1, delayMs: 0 },
  };
  return { rpc, keys, relayer, signer, feeTo, ledger, relay: new SolanaRelay(relayOptions) };
}

interface SendSpec {
  amount: bigint;
  fee: bigint;
  paymentId: string;
  /** The memo; the payment id unless given. */
  memo?: string;
  /** Create the recipient's token account, funded by the relayer. */
  create?: boolean;
  /** Build with these keys (a payer that is the relayer, say). */
  keys?: FixtureKeys;
  /** Leave the payer's slot unsigned. */
  unsigned?: boolean;
}

/** The payer's send, as its wallet builds and signs it: the relayer is the fee payer. */
async function sendWire(w: World, spec: SendSpec): Promise<string> {
  const keys = spec.keys ?? w.keys;
  const payment = await x402Payment(keys, {
    amount: spec.amount + spec.fee,
    splits: [{ payTo: w.feeTo, amount: spec.fee }],
    memo: spec.memo ?? spec.paymentId,
    ...(spec.create ? { create: 'sponsor' as const } : {}),
    blockhash: w.rpc.blockhash as Blockhash,
  });
  if (spec.unsigned) return payment.wire;
  const wallet = keys.signers.get(keys.wallet);
  if (wallet === undefined) throw new Error('no wallet signer');
  const signed = await partiallySignTransaction(
    [wallet.keyPair],
    getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
  );
  return getBase64EncodedWireTransaction(signed);
}

/** The AgentpayError `run` throws, as `{ code, detail }`. */
async function refusalOf(run: Promise<unknown>): Promise<{ code: string; detail: string }> {
  try {
    await run;
  } catch (error) {
    if (isAgentpayError(error)) return { code: error.code, detail: error.detail };
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('SolanaRelay.quote', () => {
  it('answers the scheduled fee, the fee payer, the fee wallet and a blockhash', async () => {
    const w = await world();
    const quote = await w.relay.quote(w.keys.payee, '2000000');
    expect(quote).toEqual({
      network: NETWORK,
      asset: MINT,
      to: w.keys.payee,
      toTokenAccount: await fixtureTokenAccountOf(w.keys.payee, MINT),
      amount: 2_000_000n,
      // max(minAmount 1000, ceil(2 000 000 × 25 / 10 000) = 5000)
      fee: 5_000n,
      rent: 0n,
      createAccount: false,
      feeTo: w.feeTo,
      feeToTokenAccount: await fixtureTokenAccountOf(w.feeTo, MINT),
      feePayer: w.relayer.address,
      blockhash: w.rpc.blockhash,
      lastValidBlockHeight: 1_150n,
      // The compute budget the relayer pays for: the defaults.
      maxComputeUnits: 120_000,
      maxPriorityFeeMicroLamports: 10_000,
    });
    // The fee wallet is never the fee payer.
    expect(quote.feeTo).not.toBe(quote.feePayer);
    // A small send pays the schedule's floor.
    expect((await w.relay.quote(w.keys.payee, '1000')).fee).toBe(1_000n);
  });

  it('adds relayRentUsdc when the recipient has no token account, and creates it', async () => {
    const w = await world({ rentUsdc: RENT, recipientAccount: false });
    const quote = await w.relay.quote(w.keys.payee, '2000000');
    expect(quote).toMatchObject({ fee: 5_000n + RENT, rent: RENT, createAccount: true });
  });

  it('refuses a recipient with no token account when relayRentUsdc is unset: rent is never a gift', async () => {
    const w = await world({ recipientAccount: false });
    const refused = await refusalOf(w.relay.quote(w.keys.payee, '2000000'));
    expect(refused.code).toBe('INVALID_PAYMENT');
    expect(refused.detail).toMatch(/rent is never a gift/);
  });

  it('refuses the fee payer or the fee wallet as the recipient, and a malformed amount', async () => {
    const w = await world();
    expect((await refusalOf(w.relay.quote(w.relayer.address, '1000'))).detail).toMatch(
      /the relay's fee payer/,
    );
    expect((await refusalOf(w.relay.quote(w.feeTo, '1000'))).detail).toMatch(/fee wallet/);
    expect((await refusalOf(w.relay.quote(w.keys.payee, '0'))).code).toBe('INVALID_PAYMENT');
    expect((await refusalOf(w.relay.quote('0xabc', '10'))).code).toBe('INVALID_PAYMENT');
  });

  it('derives the associated token account as the fixtures do', async () => {
    const owner = freshAddress();
    expect(await tokenAccountOf(owner, MINT)).toBe(await fixtureTokenAccountOf(owner, MINT));
  });
});

describe('SolanaRelay.pay', () => {
  it('lands a relayed send: the relayer co-signs as fee payer only, and the ledger keeps it', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000001';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    const receipt = await w.relay.pay({ transaction, paymentId });

    expect(w.rpc.sent).toHaveLength(1);
    const [wire] = w.rpc.sent as [string];
    expect(receipt).toEqual({
      paymentId,
      status: 'settled',
      network: NETWORK,
      signature: signatureOf(wire),
      payer: w.keys.wallet,
      to: w.keys.payee,
      amount: '2000000',
      fee: '5000',
      feeTo: w.feeTo,
    });
    expect(w.rpc.methods).toContain('simulateTransaction');
    // The wire sent is the payer's, with the relayer's slot filled.
    const sent = decodeWire(wire, 'base64');
    expect(sent.messageSha256).toBe(decodeWire(transaction, 'base64').messageSha256);
    expect(sent.signers.map((s) => s.address)).toEqual([w.relayer.address, w.keys.wallet]);
    expect(sent.signers.every((s) => s.signature !== null)).toBe(true);
    // The relayer is no token authority: both transfers are the payer's.
    const transfers = sent.instructions.filter((ix) => ix.kind === 'token-transfer-checked');
    expect(transfers.map((t) => t.authority)).toEqual([w.keys.wallet, w.keys.wallet]);

    const row = w.ledger.getPayment(paymentId);
    expect(row).toMatchObject({ status: 'settled', scheme: 'exact', receipt });
    // Reserved before the send with its signature, and its blockhash's bound as the relay read it
    // (in `accepted`, never the client-written payload), for reconcile.
    expect(row?.payment?.payload).toEqual({
      transaction,
      signature: receipt.signature,
      relay: { payer: w.keys.wallet, to: w.keys.payee, fee: '5000', feeTo: w.feeTo },
    });
    expect(row?.payment?.accepted).toMatchObject({
      extra: { recentBlockhash: w.rpc.blockhash, lastValidBlockHeight: '1150' },
    });
  });

  it('answers a replay once, from the ledger: nothing is checked or sent again', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000002';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    const first = await w.relay.pay({ transaction, paymentId });
    const methodsBefore = w.rpc.methods.length;

    const again = await w.relay.pay({ transaction, paymentId });
    expect(again).toEqual(first);
    expect(w.rpc.sent).toHaveLength(1);
    expect(w.rpc.methods.slice(methodsBefore)).toEqual([]);

    // Another send under the same id is a conflict, not a second charge.
    const other = await sendWire(w, { amount: 3_000_000n, fee: 7_500n, paymentId });
    expect((await refusalOf(w.relay.pay({ transaction: other, paymentId }))).code).toBe(
      'PAYMENT_ID_CONFLICT',
    );
    expect(w.rpc.sent).toHaveLength(1);
  });

  it('refuses a fee below the schedule, before anything is reserved or sent', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000003';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 4_999n, paymentId });
    const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
    expect(refused.code).toBe('FEE_MISMATCH');
    expect(refused.detail).toMatch(/the fee leg is 4999; sending 2000000 costs 5000/);
    expect(w.rpc.sent).toEqual([]);
    expect(w.ledger.getPayment(paymentId)).toBeUndefined();
  });

  it('refuses a transfer whose authority is the relayer', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000004';
    // The relayer's own tokens as the "payer": it would be a token authority in its own send.
    const keys = { ...w.keys, wallet: w.relayer.address };
    w.rpc.accounts.set(
      await fixtureTokenAccountOf(w.relayer.address, MINT),
      tokenAccount(w.relayer.address, 50_000_000n),
    );
    const transaction = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n,
      paymentId,
      keys,
      unsigned: true,
    });
    const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
    expect(refused.code).toBe('INVALID_PAYMENT');
    expect(refused.detail).toMatch(/the relayer is never a token authority/);
    expect(w.rpc.sent).toEqual([]);
    expect(w.ledger.getPayment(paymentId)).toBeUndefined();
  });

  it('refuses a memo that is not the payment id, and a fee payer that is not the relayer', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000005';
    const wrongMemo = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n,
      paymentId,
      memo: 'send_relay_99999999',
    });
    expect((await refusalOf(w.relay.pay({ transaction: wrongMemo, paymentId }))).detail).toMatch(
      /one memo, the payment id/,
    );
    const stranger = { ...w.keys, sponsor: w.keys.stranger };
    const elsewhere = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n,
      paymentId,
      keys: stranger,
    });
    expect((await refusalOf(w.relay.pay({ transaction: elsewhere, paymentId }))).detail).toMatch(
      /not this relay's/,
    );
    expect(w.rpc.sent).toEqual([]);
  });

  it("creates a missing recipient account at the relayer's cost, repaid by the fee", async () => {
    const w = await world({ rentUsdc: RENT, recipientAccount: false });
    const paymentId = 'send_relay_00000006';
    // The schedule's fee alone leaves the rent unpaid.
    const short = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId, create: true });
    expect((await refusalOf(w.relay.pay({ transaction: short, paymentId }))).code).toBe(
      'FEE_MISMATCH',
    );
    const transaction = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n + RENT,
      paymentId,
      create: true,
    });
    const receipt = await w.relay.pay({ transaction, paymentId });
    expect(receipt).toMatchObject({ to: w.keys.payee, fee: (5_000n + RENT).toString() });
    expect(w.rpc.sent).toHaveLength(1);
    // The rent the relayer may lose is the cluster's, read from it, not a constant.
    expect(w.rpc.methods).toContain('getMinimumBalanceForRentExemption');
  });

  it('refuses a send that creates the recipient account when relayRentUsdc is unset', async () => {
    const w = await world({ recipientAccount: false });
    const paymentId = 'send_relay_00000007';
    const transaction = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n,
      paymentId,
      create: true,
    });
    expect((await refusalOf(w.relay.pay({ transaction, paymentId }))).detail).toMatch(
      /rent is never a gift/,
    );
    const bare = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    expect((await refusalOf(w.relay.pay({ transaction: bare, paymentId }))).detail).toMatch(
      /does not exist: the send must create it/,
    );
    expect(w.rpc.sent).toEqual([]);
  });

  it('counts a send whose call threw after the node took it as sent, and settles it once landed', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000042';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    // The node takes and lands the transaction; its answer never comes back.
    w.rpc.dropSendAnswer = true;
    const receipt = await w.relay.pay({ transaction, paymentId });
    expect(w.rpc.sent).toHaveLength(1);
    expect(receipt).toMatchObject({
      status: 'settled',
      signature: signatureOf(w.rpc.sent[0] as string),
    });
    expect(w.ledger.getPayment(paymentId)).toMatchObject({ status: 'settled', attempt: 1 });
  });

  it('releases a send at once when the node refused it before taking it', async () => {
    const w = await world();
    const paymentId = 'send_relay_00000043';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    w.rpc.refuseSend = { code: -32003, message: 'Transaction signature verification failure' };
    const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
    expect(refused).toMatchObject({ code: 'SETTLEMENT_FAILED' });
    expect(refused.detail).toMatch(/did not land/);
    expect(w.ledger.getPayment(paymentId)?.status).toBe('failed');
  });

  it('refuses a send that creates a recipient account which exists, whatever its fee', async () => {
    const w = await world({ rentUsdc: RENT });
    const paymentId = 'send_relay_00000040';
    for (const fee of [5_000n, 5_000n + RENT]) {
      const transaction = await sendWire(w, { amount: 2_000_000n, fee, paymentId, create: true });
      const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
      expect(refused.code).toBe('INVALID_PAYMENT');
      expect(refused.detail).toMatch(/exists already: a send creates only a missing account/);
    }
    expect(w.rpc.methods).not.toContain('simulateTransaction');
    expect(w.rpc.sent).toEqual([]);
    expect(w.ledger.getPayment(paymentId)).toBeUndefined();
  });

  it('never funds the rent of an account its recipient closes and has the send create again', async () => {
    const w = await world({ rentUsdc: RENT });
    const ata = await fixtureTokenAccountOf(w.keys.payee, MINT);
    // The account exists at the quote: no rent, no create.
    expect(await w.relay.quote(w.keys.payee, '2000000')).toMatchObject({
      rent: 0n,
      createAccount: false,
    });
    // The recipient's close lands just ahead of the send, which carries a create anyway.
    w.rpc.onSend = () => w.rpc.accounts.delete(ata);
    const paymentId = 'send_relay_00000041';
    const transaction = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n,
      paymentId,
      create: true,
    });
    const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
    expect(refused.code).toBe('INVALID_PAYMENT');
    expect(w.rpc.sent).toEqual([]);
    expect(w.rpc.rentFunded).toBe(0n);

    // Closed for good, the send that creates it pays the rent it costs.
    w.rpc.onSend = undefined;
    w.rpc.accounts.delete(ata);
    const paying = await sendWire(w, {
      amount: 2_000_000n,
      fee: 5_000n + RENT,
      paymentId,
      create: true,
    });
    expect(await w.relay.pay({ transaction: paying, paymentId })).toMatchObject({
      fee: (5_000n + RENT).toString(),
    });
    expect(w.rpc.rentFunded).toBe(1_488_440n);
  });

  // The fixture's send sets 20 000 compute units at 1 micro-lamport a unit.
  it.each([
    [
      'a compute unit limit',
      { units: 19_999 },
      /compute unit limit of 20000 is above this relay's 19999/,
    ],
    [
      'a compute unit price',
      { price: 0 },
      /compute unit price of 1 micro-lamports is above this relay's 0/,
    ],
  ])(
    'refuses %s above its cap before anything is verified, reserved or sent',
    async (_name, caps, why) => {
      const w = await world({ caps });
      const paymentId = 'send_relay_00000030';
      const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
      const refused = await refusalOf(w.relay.pay({ transaction, paymentId }));
      expect(refused.code).toBe('BUDGET_EXCEEDED');
      expect(refused.detail).toMatch(why);
      expect(w.rpc.methods).not.toContain('simulateTransaction');
      expect(w.rpc.sent).toEqual([]);
      expect(w.ledger.getPayment(paymentId)).toBeUndefined();
    },
  );

  it('lands a send whose compute budget is exactly at the caps, and quotes them', async () => {
    const w = await world({ caps: { units: 20_000, price: 1 } });
    expect(await w.relay.quote(w.keys.payee, '2000000')).toMatchObject({
      maxComputeUnits: 20_000,
      maxPriorityFeeMicroLamports: 1,
    });
    const paymentId = 'send_relay_00000031';
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    expect(await w.relay.pay({ transaction, paymentId })).toMatchObject({ status: 'settled' });
    expect(w.rpc.sent).toHaveLength(1);
  });

  it('refuses a malformed body', async () => {
    const w = await world();
    for (const body of [
      {},
      { transaction: 'AQID', paymentId: 'short' },
      { transaction: '***', paymentId: 'send_relay_00000008' },
      { transaction: 'AQID', paymentId: 'send_relay_00000008', extra: 1 },
    ]) {
      expect((await refusalOf(w.relay.pay(body))).code).toBe('INVALID_PAYMENT');
    }
  });
});

describe('reconcile of a Solana reservation', () => {
  /** A relayer over the world's ledger whose clock is past every receipt timeout. */
  function reconcilerOf(w: World): Relayer {
    return new Relayer({
      client: fakeChain().client,
      executorKey: EXECUTOR_KEY,
      receiver: RECEIVER,
      ledger: w.ledger,
      clock: () => Date.now() + 10 * 60_000,
      solana: solanaReconciler({
        network: NETWORK,
        feePayer: w.relayer.address,
        signer: w.signer,
        reader: createChainReader({ rpcUrl: w.rpc.url }),
        chain: solanaLandingChain(w.rpc.url),
      }),
    });
  }

  /** The id a wire lands under: the relayer's signature of its message. */
  async function landingSignature(w: World, wire: string): Promise<string> {
    return signatureOf(await w.signer.signTransaction(wire, w.relayer.address, NETWORK));
  }

  /** A relayed send a crash left reserved: its row as pay wrote it, nothing settled. */
  async function strandedSend(w: World, paymentId: string): Promise<string> {
    const transaction = await sendWire(w, { amount: 2_000_000n, fee: 5_000n, paymentId });
    const signature = await landingSignature(w, transaction);
    w.ledger.reserve(paymentId, `0x${'ab'.repeat(32)}`, 'exact', {
      accepted: {
        scheme: 'exact',
        network: NETWORK,
        amount: '2000000',
        asset: MINT,
        payTo: w.keys.payee,
        extra: { recentBlockhash: w.rpc.blockhash, lastValidBlockHeight: '1150' },
      } as ReservedPayment['accepted'],
      payload: {
        transaction,
        signature,
        relay: { payer: w.keys.wallet, to: w.keys.payee, fee: '5000', feeTo: w.feeTo },
      },
    });
    return signature;
  }

  it('settles a stranded relayed send found on chain, with its relay receipt', async () => {
    const w = await world();
    const signature = await strandedSend(w, 'send_relay_00000010');
    w.rpc.landed.set(signature, null);
    expect(await reconcilerOf(w).reconcile()).toEqual({
      settled: ['send_relay_00000010'],
      failed: [],
      pending: [],
    });
    const row = w.ledger.getPayment('send_relay_00000010');
    expect(row?.status).toBe('settled');
    expect(row?.receipt).toEqual({
      paymentId: 'send_relay_00000010',
      status: 'settled',
      network: NETWORK,
      signature,
      payer: w.keys.wallet,
      to: w.keys.payee,
      amount: '2000000',
      fee: '5000',
      feeTo: w.feeTo,
    });
    // The payer's send again is answered from that receipt, sending nothing.
    expect(w.rpc.sent).toEqual([]);
  });

  it('records on the row the signature it reconciled a landed send by', async () => {
    const w = await world();
    const signature = await strandedSend(w, 'send_relay_00000013');
    w.rpc.landed.set(signature, null);
    expect((await reconcilerOf(w).reconcile()).settled).toEqual(['send_relay_00000013']);
    expect(w.ledger.getPayment('send_relay_00000013')).toMatchObject({
      status: 'settled',
      txHash: signature,
    });
  });

  it('keeps a stranded send pending while its blockhash may land, and releases it after', async () => {
    const w = await world();
    await strandedSend(w, 'send_relay_00000011');
    w.rpc.height = 1_150;
    expect(await reconcilerOf(w).reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['send_relay_00000011'],
    });
    expect(w.ledger.getPayment('send_relay_00000011')?.status).toBe('reserved');

    w.rpc.height = 1_151;
    expect(await reconcilerOf(w).reconcile()).toEqual({
      settled: [],
      failed: ['send_relay_00000011'],
      pending: [],
    });
    expect(w.ledger.getPayment('send_relay_00000011')?.status).toBe('failed');
  });

  it('fails a send that landed and failed on chain', async () => {
    const w = await world();
    const signature = await strandedSend(w, 'send_relay_00000012');
    w.rpc.landed.set(signature, { InstructionError: [3, { Custom: 1 }] });
    expect((await reconcilerOf(w).reconcile()).failed).toEqual(['send_relay_00000012']);
  });

  it("resolves an x402 payment's reservation from the payer's wire and its 402", async () => {
    const w = await world();
    // As the paid-route flow reserves it: the 402's requirements and the payer-signed wire, the
    // fee payer's slot still empty.
    const payment = await x402Payment(w.keys, {
      amount: 1_000n,
      blockhash: w.rpc.blockhash as Blockhash,
    });
    const wallet = w.keys.signers.get(w.keys.wallet);
    if (wallet === undefined) throw new Error('no wallet signer');
    const transaction = getBase64EncodedWireTransaction(
      await partiallySignTransaction(
        [wallet.keyPair],
        getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
      ),
    );
    const reserve = (paymentId: string, extra: Record<string, unknown>) => {
      const accepted = {
        scheme: 'exact',
        network: NETWORK,
        amount: '1000',
        asset: MINT,
        payTo: w.keys.payee,
        maxTimeoutSeconds: 60,
        extra,
      };
      return w.ledger.reserve(paymentId, `0x${'cd'.repeat(32)}`, 'exact', {
        accepted,
        payload: { transaction },
      });
    };
    reserve('pay_solana_00000020', {
      feePayer: w.relayer.address,
      recentBlockhash: w.rpc.blockhash,
      lastValidBlockHeight: '1150',
    });
    const signature = await landingSignature(w, transaction);
    w.rpc.landed.set(signature, null);
    expect((await reconcilerOf(w).reconcile()).settled).toEqual(['pay_solana_00000020']);
    expect(w.ledger.getPayment('pay_solana_00000020')?.receipt).toEqual({
      success: true,
      transaction: signature,
      network: NETWORK,
      payer: w.keys.wallet,
      amount: '1000',
    });

    // Not landed, and the 402 named no height: the blockhash's validity decides.
    w.rpc.landed.clear();
    reserve('pay_solana_00000021', { feePayer: w.relayer.address });
    expect((await reconcilerOf(w).reconcile()).pending).toEqual(['pay_solana_00000021']);
    w.rpc.validBlockhashes.clear();
    expect((await reconcilerOf(w).reconcile()).failed).toEqual(['pay_solana_00000021']);
  });

  it("looks up the relayer's own signature, never a slot 0 or a signature the client sent", async () => {
    const w = await world();
    const payment = await x402Payment(w.keys, {
      amount: 1_000n,
      blockhash: w.rpc.blockhash as Blockhash,
    });
    const wallet = w.keys.signers.get(w.keys.wallet);
    if (wallet === undefined) throw new Error('no wallet signer');
    const signed = getBase64EncodedWireTransaction(
      await partiallySignTransaction(
        [wallet.keyPair],
        getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
      ),
    );
    // The client fills the fee payer's slot with the signature of a transaction that landed.
    const forged = crypto.getRandomValues(new Uint8Array(64)) as SignatureBytes;
    const transaction = fillSignature(
      decodeWire(signed, 'base64'),
      w.relayer.address,
      forged,
      'base64',
    );
    w.rpc.landed.set(base58Encode(forged), null);
    const accepted = {
      scheme: 'exact',
      network: NETWORK,
      amount: '1000',
      asset: MINT,
      payTo: w.keys.payee,
      maxTimeoutSeconds: 60,
      extra: {
        feePayer: w.relayer.address,
        recentBlockhash: w.rpc.blockhash,
        lastValidBlockHeight: '1150',
      },
    };
    w.ledger.reserve('pay_solana_00000022', `0x${'ce'.repeat(32)}`, 'exact', {
      accepted,
      payload: { transaction },
    });
    // The paid route stores the payload as the client sent it: a signature in it is the client's.
    w.ledger.reserve('pay_solana_00000023', `0x${'cf'.repeat(32)}`, 'exact', {
      accepted,
      payload: { transaction: signed, signature: base58Encode(forged) },
    });
    expect(await reconcilerOf(w).reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_solana_00000022', 'pay_solana_00000023'],
    });

    // The relayer's own signature of the message lands: both settle under it.
    const own = await landingSignature(w, signed);
    expect(own).not.toBe(base58Encode(forged));
    w.rpc.landed.set(own, null);
    expect((await reconcilerOf(w).reconcile()).settled).toEqual([
      'pay_solana_00000022',
      'pay_solana_00000023',
    ]);
    for (const id of ['pay_solana_00000022', 'pay_solana_00000023']) {
      // The row records the relayer's own signature too, never the client's.
      expect(w.ledger.getPayment(id)).toMatchObject({
        txHash: own,
        receipt: { transaction: own },
      });
    }
  });

  it("lapses on the server's own bound, never a height the client wrote in the payload", async () => {
    const w = await world();
    const payment = await x402Payment(w.keys, {
      amount: 1_000n,
      blockhash: w.rpc.blockhash as Blockhash,
    });
    const wallet = w.keys.signers.get(w.keys.wallet);
    if (wallet === undefined) throw new Error('no wallet signer');
    const transaction = getBase64EncodedWireTransaction(
      await partiallySignTransaction(
        [wallet.keyPair],
        getTransactionDecoder().decode(getBase64Encoder().encode(payment.wire)),
      ),
    );
    const accepted = (extra: Record<string, unknown>) => ({
      scheme: 'exact',
      network: NETWORK,
      amount: '1000',
      asset: MINT,
      payTo: w.keys.payee,
      maxTimeoutSeconds: 60,
      extra: { feePayer: w.relayer.address, ...extra },
    });
    // The server read 1150 for this blockhash; the client wrote 1 into its payload.
    w.ledger.reserve('pay_solana_00000024', `0x${'d1'.repeat(32)}`, 'exact', {
      accepted: accepted({ recentBlockhash: w.rpc.blockhash, lastValidBlockHeight: '1150' }),
      payload: { transaction, lastValidBlockHeight: '1' },
    });
    // The server read another blockhash than the payer's: the node answers for the payer's.
    w.ledger.reserve('pay_solana_00000025', `0x${'d2'.repeat(32)}`, 'exact', {
      accepted: accepted({ recentBlockhash: freshBlockhash(), lastValidBlockHeight: '1150' }),
      payload: { transaction, lastValidBlockHeight: '1' },
    });
    expect(await reconcilerOf(w).reconcile()).toEqual({
      settled: [],
      failed: [],
      pending: ['pay_solana_00000024', 'pay_solana_00000025'],
    });
    // It lands: both settle, neither was released on the client's word.
    w.rpc.landed.set(await landingSignature(w, transaction), null);
    expect((await reconcilerOf(w).reconcile()).settled).toEqual([
      'pay_solana_00000024',
      'pay_solana_00000025',
    ]);
  });
});
