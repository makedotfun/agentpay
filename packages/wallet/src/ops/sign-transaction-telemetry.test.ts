import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  type SignTransactionAnswer,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire, fillSignature } from '@agentpay/solana/decode';
import {
  type EntryFeeFixture,
  entryFeeHousePaid,
  entryFeeQuote,
  entryFeeWrongLeg,
  entryFeeX402Door,
  MAKEFUN_CHAIN,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunWorld,
  makefunKeys,
  makefunReader,
  makefunTexts,
  makefunWorld,
  testRails,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader, PinnedRails, QuoteContext } from '@agentpay/solana/gate';
import { base58Encode } from '@agentpay/solana/keys';
import type { OpEnd, OpFields, Recorder, RpcTiming } from '@agentpay/telemetry/api';
import type { WalletOp } from '@agentpay/telemetry/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SignMessageInput, SignTransactionInput } from '../api.ts';
import { loadPolicy, policyPath } from '../policy.ts';
import { currentTrace, recordOp } from '../telemetry.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';
import { type SignMessageContext, signMessage } from './sign-message.ts';
import { type SignTransactionContext, signTransaction } from './sign-transaction.ts';

/**
 * What only the signing path knows, on the `wallet.op` in flight: over the Make.fun fixtures and a
 * fake reader, `sign-transaction` runs inside a trace (as the service's `signContext` hands it
 * `currentTrace()`), and the fake recorder keeps every call the trace took, compared as plain
 * objects.
 */

/** Every call one trace took. */
interface Captured {
  name: WalletOp;
  sets: Partial<OpFields>[];
  phases: { name: string; ms: number }[];
  rpc: RpcTiming[];
  ends: OpEnd[];
}

function fakeRecorder(): Recorder & { traces: Captured[] } {
  const traces: Captured[] = [];
  return {
    mode: 'log',
    invocation: randomUUID(),
    traces,
    op(name) {
      const trace: Captured = { name, sets: [], phases: [], rpc: [], ends: [] };
      traces.push(trace);
      return {
        set: (fields) => void trace.sets.push({ ...fields }),
        phase: (phase, ms) => void trace.phases.push({ name: phase, ms }),
        rpc: (call) => void trace.rpc.push({ ...call }),
        end: (result) => void trace.ends.push({ ...result }),
      };
    },
    verb: () => undefined,
    message: () => undefined,
    tier: () => undefined,
    closeSync: () => undefined,
    close: async () => undefined,
  };
}

/** The fields the trace was told, merged in the order they came (a later `set` wins). */
function fieldsOf(trace: Captured): Partial<OpFields> {
  return Object.assign({}, ...trace.sets) as Partial<OpFields>;
}

function phaseNames(trace: Captured): string[] {
  return [...new Set(trace.phases.map((phase) => phase.name))].sort();
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-sign-tel-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Home {
  home: string;
  vault: Vault;
  world: MakefunWorld;
  rails: PinnedRails[];
  spendFile: string;
}

let homes = 0;
/** A home on the file tier whose Solana wallet is the Make.fun world's, `policy` its policy file. */
async function makefunHome(
  policy?: (world: MakefunWorld) => Record<string, unknown>,
): Promise<Home> {
  const home = join(root, `home-${homes++}`);
  const userHome = join(root, 'user');
  mkdirSync(userHome, { recursive: true });
  const unlock = unlockSources({
    home,
    env: { AGENTPAY_UNLOCK: 'file' },
    keyring: async () => {
      throw new Error('the OS store is never asked in these tests');
    },
  });
  const vault = await Vault.load({ home, unlock, userHome });
  const envelope = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: new Uint8Array(randomBytes(32)),
  });
  vault.use('solana');
  const keys: MakefunKeys = {
    ...(await makefunKeys()),
    wallet: { address: envelope.address } as MakefunKeys['wallet'],
  };
  const world = await makefunWorld(keys);
  const rails = [(await testRails(keys)).pinned];
  if (policy !== undefined) {
    writeFileSync(policyPath(home), JSON.stringify({ v: 1, ...policy(world) }), { mode: 0o600 });
  }
  return { home, vault, world, rails, spendFile: join(home, 'wallets', 'mcp-spend.json') };
}

function contextOf(h: Home, reader: ChainReader): SignTransactionContext {
  return {
    vault: h.vault,
    rails: {
      pinnedRails: () => [...h.rails],
      ensureRails: async (origin) => {
        throw new Error(`no first use in these cases: --origin ${origin}`);
      },
    },
    policy: () => loadPolicy(h.home, {}),
    reader: () => reader,
    window: (caps) => new SpendWindow({ ...caps, file: h.spendFile }),
  };
}

/** `sign-transaction` as the service runs it inside a `wallet.op`: its context's trace in flight. */
async function signTraced(
  h: Home,
  reader: ChainReader,
  input: SignTransactionInput,
): Promise<{ answer: SignTransactionAnswer | FailureAnswer; trace: Captured }> {
  const recorder = fakeRecorder();
  const answer = await recordOp(recorder, 'sign_transaction', input, () => {
    const trace = currentTrace();
    return signTransaction(
      { ...contextOf(h, reader), ...(trace === undefined ? {} : { trace }) },
      input,
    );
  });
  expect(recorder.traces).toHaveLength(1);
  return { answer, trace: recorder.traces[0] as Captured };
}

function signedAnswer(answer: SignTransactionAnswer | FailureAnswer): SignTransactionAnswer {
  if (!answer.ok) throw new Error(`expected a signature, got ${answer.rule}: ${answer.why}`);
  return answer;
}

/** The serialised trace holds no address of the test's wallets, nor its message or wire. */
function expectNoAddress(h: Home, trace: Captured, fx: EntryFeeFixture, wire?: string): void {
  const text = JSON.stringify(trace);
  const addresses = [
    ...Object.values(h.world.keys).map((key) => key.address as string),
    h.world.tokenAccounts.wallet,
    h.world.vault,
    h.world.escrow,
  ];
  for (const address of addresses) expect(text).not.toContain(address);
  expect(text).not.toContain(fx.wire);
  if (wire !== undefined) expect(text).not.toContain(wire);
  expect(text).not.toContain('entry fee');
}

async function railsId(h: Home): Promise<string> {
  return (h.rails[0] as PinnedRails).payload.id;
}

describe('sign-transaction: what the signature tells its wallet.op', () => {
  it('a self-paid entry fee: the rails id, the USDC mint, the amount, fee_payer self, its own signature as txid', async () => {
    const h = await makefunHome();
    const fx = entryFeeQuote(h.world);
    const { answer, trace } = await signTraced(h, makefunReader(fx), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
    });
    const signed = signedAnswer(answer);
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'self',
      txid: signed.signature,
      chain: MAKEFUN_CHAIN,
      outcome: 'signed',
    });
    expect(trace.ends).toEqual([{ exit: 0 }]);
    expect(phaseNames(trace)).toEqual(['gate', 'sign', 'unlock']);
    for (const phase of trace.phases) expect(phase.ms).toBeGreaterThanOrEqual(0);
    expectNoAddress(h, trace, fx, signed.wire);
  });

  it('a house-paid entry fee its fee payer has not signed: fee_payer house, no txid', async () => {
    const h = await makefunHome();
    const fx = entryFeeHousePaid(h.world);
    const { answer, trace } = await signTraced(h, makefunReader(fx), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
    });
    const signed = signedAnswer(answer);
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'house',
      chain: MAKEFUN_CHAIN,
      outcome: 'signed',
    });
    expectNoAddress(h, trace, fx, signed.wire);
  });

  it('a house-paid entry fee its fee payer signed first: that signature is the txid', async () => {
    const h = await makefunHome();
    const fx = entryFeeHousePaid(h.world);
    const house = h.world.keys.houseFeePayer;
    const houseSignature = new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519',
        house.keyPair.privateKey,
        fx.messageBytes as Uint8Array<ArrayBuffer>,
      ),
    );
    const wire = fillSignature(
      decodeWire(fx.wire, 'base64'),
      house.address,
      houseSignature as Parameters<typeof fillSignature>[2],
      'base64',
    );
    const { answer, trace } = await signTraced(h, makefunReader(fx), {
      transaction: wire,
      chain: SOLANA_MAINNET,
    });
    const signed = signedAnswer(answer);
    expect(signed.signature).not.toBe(base58Encode(houseSignature));
    expect(fieldsOf(trace)).toMatchObject({
      fee_payer: 'house',
      txid: base58Encode(houseSignature),
      outcome: 'signed',
    });
    expectNoAddress(h, trace, fx, signed.wire);
  });

  it('an x402 quote: rail x402, fee_payer facilitator, no txid', async () => {
    const h = await makefunHome((world) => ({
      x402: {
        origins: [
          {
            origin: MAKEFUN_ORIGIN,
            network: MAKEFUN_CHAIN,
            pay_to: world.escrow,
            fee_payer: world.keys.houseFeePayer.address,
          },
        ],
      },
    }));
    const fx = entryFeeX402Door(h.world);
    const quote: QuoteContext = {
      kind: 'x402',
      origin: MAKEFUN_ORIGIN,
      requirement: fx.requirement,
    };
    const { answer, trace } = await signTraced(h, makefunReader(fx), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
      quote,
    });
    const signed = signedAnswer(answer);
    expect(signed.rail).toBe(MAKEFUN_ORIGIN);
    expect(fieldsOf(trace)).toEqual({
      rail: 'x402',
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'facilitator',
      chain: MAKEFUN_CHAIN,
      origin: MAKEFUN_ORIGIN,
      outcome: 'signed',
    });
    expectNoAddress(h, trace, fx, signed.wire);
  });

  it('a hold: its rail, asset, amount and fee payer, outcome held, its rule, ms.gate alone', async () => {
    const h = await makefunHome();
    const fx = entryFeeWrongLeg(h.world, { feePayer: 'house' });
    const { answer, trace } = await signTraced(h, makefunReader(fx), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
    });
    expect(answer).toMatchObject({ ok: false, exit: 5, rule: 'destination_needs_owner' });
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'house',
      chain: MAKEFUN_CHAIN,
      outcome: 'held',
    });
    expect(trace.ends).toEqual([{ exit: 5, rule: 'destination_needs_owner' }]);
    expect(phaseNames(trace)).toEqual(['gate']);
    expectNoAddress(h, trace, fx);
  });

  it('with no trace, the same signature is made and nothing is told', async () => {
    const h = await makefunHome();
    const fx = entryFeeQuote(h.world);
    const recorder = fakeRecorder();
    const answer = signedAnswer(
      await signTransaction(contextOf(h, makefunReader(fx)), {
        transaction: fx.wire,
        chain: SOLANA_MAINNET,
      }),
    );
    expect(answer.effects.fee_payer).toBe(h.world.keys.wallet.address);
    expect(recorder.traces).toEqual([]);
  });

  it('a trace that throws at every touch changes no answer', async () => {
    const h = await makefunHome();
    const fx = entryFeeQuote(h.world);
    const boom = (): never => {
      throw new Error('trace failed');
    };
    const answer = signedAnswer(
      await signTransaction(
        {
          ...contextOf(h, makefunReader(fx)),
          trace: { set: boom, phase: boom, rpc: boom, end: boom },
        },
        { transaction: fx.wire, chain: SOLANA_MAINNET },
      ),
    );
    expect(answer.ok).toBe(true);
    expect(decodeWire(answer.wire, 'base64').messageSha256).toBe(
      decodeWire(fx.wire, 'base64').messageSha256,
    );
  });
});

describe('sign-transaction: what an attempt that is not signed tells its wallet.op', () => {
  /** Every field a trace was told holds no txid, whatever the answer. */
  function expectNoTxid(trace: Captured): void {
    for (const set of trace.sets) expect(set).not.toHaveProperty('txid');
  }

  /** The same input signed with a trace that throws at every touch answers as it does untraced. */
  async function expectSameUnderThrowingTrace(
    h: Home,
    reader: () => ChainReader,
    input: SignTransactionInput,
  ): Promise<void> {
    const boom = (): never => {
      throw new Error('trace failed');
    };
    const plain = await signTransaction(contextOf(h, reader()), input);
    const thrown = await signTransaction(
      { ...contextOf(h, reader()), trace: { set: boom, phase: boom, rpc: boom, end: boom } },
      input,
    );
    expect(thrown).toEqual(plain);
  }

  it('a refusal inside its rail after the effects were read: rail, asset, amount, fee payer, exit 4', async () => {
    const h = await makefunHome();
    const fx = entryFeeQuote(h.world);
    const input = { transaction: fx.wire, chain: SOLANA_MAINNET, maxOut: '0.000001' };
    const { answer, trace } = await signTraced(h, makefunReader(fx), input);
    expect(answer).toMatchObject({ ok: false, exit: 4, rule: 'assertion_mismatch' });
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'self',
      chain: MAKEFUN_CHAIN,
      outcome: 'refused',
    });
    expect(trace.ends).toEqual([{ exit: 4, rule: 'assertion_mismatch' }]);
    expect(phaseNames(trace)).toEqual(['gate']);
    expectNoTxid(trace);
    expectNoAddress(h, trace, fx);
    await expectSameUnderThrowingTrace(h, () => makefunReader(fx), input);
  });

  it('a hold before any rail is named: the asset and amount its intent names, no rail', async () => {
    const h = await makefunHome(() => ({ x402: { origins: [], unlisted_per_day_usdc: '0' } }));
    // No rails file pinned: nothing but an x402 pin could name the house's fee payer.
    h.rails.length = 0;
    const fx = entryFeeX402Door(h.world);
    const quote: QuoteContext = {
      kind: 'x402',
      origin: MAKEFUN_ORIGIN,
      requirement: fx.requirement,
    };
    const input = { transaction: fx.wire, chain: SOLANA_MAINNET, quote };
    const { answer, trace } = await signTraced(h, makefunReader(fx), input);
    expect(answer).toMatchObject({ ok: false, exit: 5, rule: 'x402_origin_unlisted' });
    expect(fieldsOf(trace)).toEqual({
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      chain: MAKEFUN_CHAIN,
      origin: MAKEFUN_ORIGIN,
      outcome: 'held',
    });
    expectNoTxid(trace);
    expectNoAddress(h, trace, fx);
    await expectSameUnderThrowingTrace(h, () => makefunReader(fx), input);
  });

  it('over the spend window’s cap: rail, asset, amount and fee payer, exit 7, ms.gate and ms.unlock', async () => {
    const h = await makefunHome(() => ({ caps: { per_tx_usdc: '0.000001', per_day_usdc: '100' } }));
    const fx = entryFeeQuote(h.world);
    const input = { transaction: fx.wire, chain: SOLANA_MAINNET };
    const { answer, trace } = await signTraced(h, makefunReader(fx), input);
    expect(answer).toMatchObject({ ok: false, exit: 7, rule: 'over_budget' });
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      asset: USDC_MINT_MAINNET,
      amount: fx.quote.amount.toString(),
      decimals: 6,
      fee_payer: 'self',
      chain: MAKEFUN_CHAIN,
      outcome: 'over_budget',
    });
    expect(trace.ends).toEqual([{ exit: 7, rule: 'over_budget' }]);
    expect(phaseNames(trace)).toEqual(['gate', 'unlock']);
    expectNoTxid(trace);
    expectNoAddress(h, trace, fx);
    await expectSameUnderThrowingTrace(h, () => makefunReader(fx), input);
  });

  it('an expired blockhash: its rail, exit 8', async () => {
    const h = await makefunHome();
    const fx = entryFeeQuote(h.world);
    const input = { transaction: fx.wire, chain: SOLANA_MAINNET };
    const stale = () => makefunReader(fx, { blockhashes: [] });
    const { answer, trace } = await signTraced(h, stale(), input);
    expect(answer).toMatchObject({ ok: false, exit: 8, rule: 'expired' });
    expect(fieldsOf(trace)).toMatchObject({
      rail: await railsId(h),
      chain: MAKEFUN_CHAIN,
      outcome: 'expired',
    });
    expect(trace.ends).toEqual([{ exit: 8, rule: 'expired' }]);
    expectNoTxid(trace);
    expectNoAddress(h, trace, fx);
    await expectSameUnderThrowingTrace(h, stale, input);
  });

  it('a refusal the gate could not place: no rail, no asset, no amount', async () => {
    const h = await makefunHome();
    h.rails.length = 0;
    const fx = entryFeeQuote(h.world);
    const input = { transaction: fx.wire, chain: SOLANA_MAINNET };
    const { answer, trace } = await signTraced(h, makefunReader(fx), input);
    expect(answer).toMatchObject({ ok: false, exit: 4, rule: 'wallet_is_fee_payer' });
    expect(fieldsOf(trace)).toEqual({ chain: MAKEFUN_CHAIN, outcome: 'refused' });
    expectNoAddress(h, trace, fx);
    await expectSameUnderThrowingTrace(h, () => makefunReader(fx), input);
  });

  it('a hold under a trace that throws answers as it does untraced', async () => {
    const h = await makefunHome();
    const fx = entryFeeWrongLeg(h.world, { feePayer: 'house' });
    await expectSameUnderThrowingTrace(h, () => makefunReader(fx), {
      transaction: fx.wire,
      chain: SOLANA_MAINNET,
    });
  });
});

describe('sign-message: what the signature tells its wallet.op', () => {
  const ISSUED = '2026-11-23T04:15:00.000Z';
  const NOW = new Date(Date.parse(ISSUED) + 30_000);

  async function signTextTraced(h: Home, text: string) {
    const input: SignMessageInput = { bytes: textBytes(text), chain: 'solana' };
    const recorder = fakeRecorder();
    const answer = await recordOp(recorder, 'sign_message', input, () => {
      const trace = currentTrace();
      return signMessage(
        {
          vault: h.vault,
          rails: {
            // The gate reads a pin's payload and signers only; the store's own path is not read.
            pinnedRails: () =>
              [...h.rails] as unknown as ReturnType<SignMessageContext['rails']['pinnedRails']>,
            ensureRails: async (origin) => {
              throw new Error(`no first use in these cases: --origin ${origin}`);
            },
          },
          policy: () => loadPolicy(h.home, {}),
          now: () => NOW,
          ...(trace === undefined ? {} : { trace }),
        },
        input,
      );
    });
    expect(recorder.traces).toHaveLength(1);
    return { answer, trace: recorder.traces[0] as Captured };
  }

  function textsOf(h: Home) {
    return makefunTexts({
      wallet: h.world.keys.wallet.address,
      other: h.world.keys.other.address,
      payout: h.world.keys.payout.address,
      issuedAt: ISSUED,
    });
  }

  it('a recognised text: its rails id as rail, and the gate, unlock and sign phases', async () => {
    const h = await makefunHome();
    const { answer, trace } = await signTextTraced(h, textsOf(h).entryV1);
    expect(answer).toMatchObject({ ok: true, recognised: { rail: await railsId(h) } });
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      chain: MAKEFUN_CHAIN,
      outcome: 'signed',
    });
    expect(phaseNames(trace)).toEqual(['gate', 'sign', 'unlock']);
    const text = JSON.stringify(trace);
    for (const key of Object.values(h.world.keys)) expect(text).not.toContain(key.address);
  });

  it('a held text: its rails id as rail, outcome held, its rule, ms.gate alone', async () => {
    const h = await makefunHome();
    const { answer, trace } = await signTextTraced(h, textsOf(h).merge);
    expect(answer).toMatchObject({ ok: false, exit: 5, rule: 'control_text' });
    expect(fieldsOf(trace)).toEqual({
      rail: await railsId(h),
      chain: MAKEFUN_CHAIN,
      outcome: 'held',
    });
    expect(trace.ends).toEqual([{ exit: 5, rule: 'control_text' }]);
    expect(phaseNames(trace)).toEqual(['gate']);
  });

  it('a text refused by a field of its rails: that rail, exit 4; an unrecognised one: no rail', async () => {
    const h = await makefunHome();
    const refused = await signTextTraced(h, textsOf(h).walletOther);
    expect(refused.answer).toMatchObject({ ok: false, exit: 4, rule: 'text_field' });
    expect(fieldsOf(refused.trace)).toEqual({
      rail: await railsId(h),
      chain: MAKEFUN_CHAIN,
      outcome: 'refused',
    });
    const text = JSON.stringify(refused.trace);
    for (const key of Object.values(h.world.keys)) expect(text).not.toContain(key.address);

    const unrecognised = await signTextTraced(h, 'hello there');
    expect(unrecognised.answer).toMatchObject({ ok: false, exit: 6, rule: 'text_unrecognised' });
    expect(fieldsOf(unrecognised.trace)).toEqual({ chain: MAKEFUN_CHAIN, outcome: 'failed' });
  });
});
