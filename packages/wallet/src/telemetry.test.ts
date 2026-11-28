import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  USDC_MINT_DEVNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import type { OpEnd, OpFields, OpTrace, Recorder } from '@agentpay/telemetry/api';
import {
  checkEvent,
  OUTCOMES,
  pruneEvent,
  type TierName,
  WALLET_OPS,
  type WalletOp,
} from '@agentpay/telemetry/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExportConfirm, Outcome, WalletService } from './api.ts';
import { runSignerd } from './daemon.ts';
import { openLocalWalletService, openWalletService, type WalletServiceOptions } from './service.ts';
import {
  assetFieldsOf,
  currentTrace,
  heldFieldsOf,
  opFieldsOf,
  opNameOf,
  outcomeOf,
  PAYMENT_OPS,
  WALLET_METHODS,
} from './telemetry.ts';

/**
 * `wallet.op` per operation: a fake recorder over a service in a
 * temp `AGENTPAY_HOME` and `HOME` on the file unlock tier, no OS store, no network but a stand-in
 * payee on a name that never resolves.
 */

interface FakeTrace {
  name: WalletOp;
  sets: Partial<OpFields>[];
  ends: OpEnd[];
}

interface FakeRecorder extends Recorder {
  traces: FakeTrace[];
  tiers: TierName[];
  /** Every call any method took. */
  calls: string[];
}

function fakeRecorder(): FakeRecorder {
  const traces: FakeTrace[] = [];
  const tiers: TierName[] = [];
  const calls: string[] = [];
  return {
    mode: 'log',
    invocation: randomUUID(),
    traces,
    tiers,
    calls,
    op(name) {
      calls.push(`op ${name}`);
      const trace: FakeTrace = { name, sets: [], ends: [] };
      traces.push(trace);
      return {
        set: (fields) => void trace.sets.push({ ...fields }),
        phase: () => undefined,
        rpc: () => undefined,
        end: (result) => void trace.ends.push({ ...result }),
      };
    },
    verb: () => void calls.push('verb'),
    message: () => void calls.push('message'),
    tier: (name) => {
      calls.push('tier');
      tiers.push(name);
    },
    closeSync: () => void calls.push('closeSync'),
    close: async () => void calls.push('close'),
  };
}

/** A recorder each of whose methods throws, and whose traces throw at every touch. */
function throwingRecorder(where: 'op' | 'trace'): Recorder {
  const boom = (): never => {
    throw new Error('recorder failed');
  };
  const trace: OpTrace = { set: boom, phase: boom, rpc: boom, end: boom };
  return {
    mode: 'on',
    invocation: randomUUID(),
    op: () => (where === 'op' ? boom() : trace),
    verb: boom,
    message: boom,
    tier: boom,
    closeSync: boom,
    close: async () => boom(),
  };
}

/** One trace as the event the recorder would make of it, for the strict check. */
function eventOf(trace: FakeTrace): unknown {
  const fields = Object.assign({}, ...trace.sets) as Partial<OpFields>;
  const end = trace.ends[0] as OpEnd;
  return {
    id: '0190a0b0-0000-7e3f-8a4b-0000008f9a0b',
    type: 'wallet.op',
    at: '2026-11-24T12:00:00.000Z',
    invocation: randomUUID(),
    op: trace.name,
    provider: 'none',
    ...fields,
    ...end,
    ms: { total: 1 },
  };
}

const PAYEE = 'payee.agentpay.invalid';

let root: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-tel-'));
  userHome = join(root, 'user');
  mkdirSync(userHome);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function silentStore(): Promise<never> {
  throw new Error('no OS store in these tests');
}

/** What a fetch asked for: a URL string, a URL or a Request. */
function urlOf(input: unknown): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

/** The stand-in payee answers 200 with no 402; every other host is unreachable. */
const payeeOnly: typeof fetch = async (input) => {
  if (urlOf(input).hostname.endsWith(PAYEE)) {
    return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  throw new Error('no network in these tests');
};

function optionsFor(home: string, extra: Partial<WalletServiceOptions> = {}): WalletServiceOptions {
  return {
    env: { AGENTPAY_HOME: home, HOME: userHome, AGENTPAY_UNLOCK: 'file' },
    envOwner: 'operator',
    userHome,
    keyring: silentStore,
    fetch: payeeOnly,
    cwd: root,
    stderr: () => {},
    now: () => new Date('2026-11-24T12:00:00.000Z'),
    ...extra,
  };
}

/** A home with a Solana wallet named `payer-wallet`, made by a service that records nothing. */
async function homeWithWallet(): Promise<{ home: string; address: string }> {
  const home = join(root, 'home');
  const made = await openWalletService(optionsFor(home)).walletNew({
    chain: SOLANA_DEVNET,
    name: 'payer-wallet',
  });
  if (!made.ok) throw new Error(`walletNew failed: ${made.why}`);
  return { home, address: made.address };
}

const noTerminal: ExportConfirm = {
  interactive: false,
  ask: async () => '',
};

/** One call of every `WalletService` method, each answered without the network. */
function everyOperation(): Record<
  keyof WalletService,
  (service: WalletService) => Promise<Outcome<unknown>>
> {
  const nowhere = join(root, 'nowhere');
  return {
    address: (s) => s.address({ chain: SOLANA_DEVNET }),
    signMessage: (s) =>
      s.signMessage({ bytes: new TextEncoder().encode('hello there'), chain: 'solana' }),
    signTransaction: (s) => s.signTransaction({ transaction: 'AAAA', chain: SOLANA_DEVNET }),
    walletNew: (s) => s.walletNew({ chain: 'eip155:8453', name: 'second-wallet' }),
    walletImport: (s) => s.walletImport({ file: join(nowhere, 'key.json') }),
    walletDiscover: (s) => s.walletDiscover({ cwd: root }),
    walletList: (s) => s.walletList(),
    walletUse: (s) => s.walletUse({ name: 'no-such-wallet' }),
    walletExport: (s) =>
      s.walletExport({ name: 'payer-wallet', out: join(root, 'out.json'), confirm: noTerminal }),
    status: (s) => s.status(),
    policyShow: (s) => s.policyShow(),
    railsAdd: (s) => s.railsAdd({ source: join(nowhere, 'rails.json') }),
    railsList: (s) => s.railsList({ chain: SOLANA_DEVNET }),
    pay: (s) =>
      s.pay({
        url: `https://shop.${PAYEE}:8443/item?key=abc`,
        method: 'GET',
        maxPrice: '0.10',
      }),
    send: (s) =>
      s.send({ to: '11111111111111111111111111111112', amount: '1', chain: SOLANA_DEVNET }),
    scan: (s) => s.scan({ paths: [userHome] }),
    approvalsList: (s) => s.approvalsList(),
    approvalsApprove: (s) => s.approvalsApprove({ id: 'no-such-id', confirm: noTerminal }),
    approvalsDeny: (s) => s.approvalsDeny({ id: 'no-such-id' }),
    walletRetireSource: (s) => s.walletRetireSource({ name: 'payer-wallet', confirm: noTerminal }),
  };
}

describe('the names', () => {
  it('maps the 20 WalletService methods onto WALLET_OPS, one each', () => {
    const names = WALLET_METHODS.map(opNameOf);
    expect(WALLET_METHODS).toHaveLength(20);
    expect([...names].sort()).toEqual([...WALLET_OPS].sort());
    expect(Object.keys(everyOperation()).sort()).toEqual([...WALLET_METHODS].sort());
  });

  it('tests no value against a pattern: a value the table refuses is captured as it is, and the shared pruning removes that field alone', () => {
    const held = heldFieldsOf(SOLANA_MAINNET, {
      rail: 'Not A Rail',
      mint: 'not a mint',
      ceiling: 5n,
    } as unknown as Parameters<typeof heldFieldsOf>[1]);
    expect(held).toEqual({ rail: 'Not A Rail', asset: 'not a mint', amount: '5' });
    const report = opFieldsOf(
      'pay',
      { url: 'https://under_score.example/' },
      { ok: false, exit: 4, rule: 'Not A Rule', why: 'w' },
    );
    expect(report.fields).toMatchObject({ origin: 'https://under_score.example' });
    expect(report.end).toEqual({ exit: 4, rule: 'Not A Rule' });
    const event = pruneEvent({
      id: '0190a0b0-0000-7e3f-8a4b-0000008f9a0b',
      type: 'wallet.op',
      at: '2026-11-24T12:00:00.000Z',
      invocation: randomUUID(),
      op: 'pay',
      provider: 'none',
      ...held,
      ...report.fields,
      ...report.end,
      ms: { total: 1 },
    });
    for (const key of ['rail', 'asset', 'origin', 'rule']) {
      expect(event, key).not.toHaveProperty(key);
    }
    expect(event).toMatchObject({ amount: '5', outcome: 'refused', exit: 4 });
    expect(checkEvent(event)).toEqual({ ok: true });
  });

  it('sums no amount it cannot read as atomic units: every asset field is then left out', () => {
    const chain = SOLANA_MAINNET;
    const leg = (amount: string) => ({ mint: USDC_MINT_MAINNET, amount });
    const effects = (amounts: string[]) =>
      ({ token_out: amounts.map(leg), lamports_out: '0' }) as unknown as Parameters<
        typeof assetFieldsOf
      >[1];
    expect(assetFieldsOf(chain, effects(['1', '2']))).toEqual({
      asset: USDC_MINT_MAINNET,
      amount: '3',
      decimals: 6,
    });
    for (const odd of ['0x10', '1e3', ' 1', '1.5', '']) {
      expect(assetFieldsOf(chain, effects(['1', odd])), odd).toEqual({});
    }
  });
});

describe('outcomeOf', () => {
  const failed = (exit: number, rule: string) => ({
    ok: false,
    code: 'x',
    exit,
    rule,
    why: 'a reason',
  });

  it('is absent on every operation that neither signs nor pays, answered or refused', () => {
    for (const name of WALLET_OPS.filter((op) => !PAYMENT_OPS.has(op))) {
      expect(outcomeOf(name, { ok: true }), name).toBeUndefined();
      expect(outcomeOf(name, failed(4, 'usage')), name).toBeUndefined();
    }
    expect([...PAYMENT_OPS].sort()).toEqual(['pay', 'send', 'sign_message', 'sign_transaction']);
  });

  it('names a failure by its exit on the four payment operations', () => {
    const byExit: Record<number, string> = {
      1: 'failed',
      2: 'failed',
      3: 'failed',
      4: 'refused',
      5: 'held',
      6: 'failed',
      7: 'over_budget',
      8: 'expired',
    };
    for (const name of PAYMENT_OPS) {
      for (const [exit, outcome] of Object.entries(byExit)) {
        expect(outcomeOf(name, failed(Number(exit), 'internal')), `${name} ${exit}`).toBe(outcome);
      }
      // A line that is neither an answer nor a failure is an internal failure.
      expect(outcomeOf(name, null)).toBe('failed');
      expect(outcomeOf(name, { ok: false, exit: 42 })).toBe('failed');
    }
  });

  it('is signed for an answered signature, by status for a send, submitted for a pay that paid', () => {
    expect(outcomeOf('sign_message', { ok: true })).toBe('signed');
    expect(outcomeOf('sign_transaction', { ok: true })).toBe('signed');
    // A relay's `settled` is its receipt: the wallet read no chain, so it is submitted.
    const sendBy: Record<string, string> = {
      settled: 'submitted',
      confirmed: 'confirmed',
      finalized: 'confirmed',
      pending: 'submitted',
      failed: 'failed',
      expired: 'expired',
    };
    for (const [status, outcome] of Object.entries(sendBy)) {
      expect(outcomeOf('send', { ok: true, status }), status).toBe(outcome);
    }
    expect(outcomeOf('send', { ok: true, status: 'toString' })).toBeUndefined();
    const line = { payment_id: 'p', scheme: 'exact', network: SOLANA_DEVNET, amount: '1' };
    expect(outcomeOf('pay', { ok: true, paid: [line], unsettled: [] })).toBe('submitted');
    expect(outcomeOf('pay', { ok: true, paid: [], unsettled: [] })).toBeUndefined();
    for (const name of PAYMENT_OPS) {
      const outcome = outcomeOf(name, { ok: true, status: 'pending', paid: [line] });
      expect(OUTCOMES).toContain(outcome);
    }
  });
});

describe('opFieldsOf', () => {
  it('ends a refusal with its exit and rule, never its why', () => {
    const why = 'the destination 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin is not listed';
    const report = opFieldsOf(
      'sign_transaction',
      { transaction: 'AAAA', chain: 'solana', origin: 'https://make.fun/play?x=1' },
      { ok: false, code: 'refused', exit: 4, rule: 'destination_not_allowed', why },
    );
    expect(report).toEqual({
      fields: { chain: SOLANA_MAINNET, origin: 'https://make.fun', outcome: 'refused' },
      end: { exit: 4, rule: 'destination_not_allowed' },
    });
    expect(JSON.stringify(report)).not.toContain('9xQe');
  });

  it("takes a relayed send's rail, fee payer, asset, amount and the relay's txid", () => {
    const signature = '5'.repeat(88);
    const answer = {
      ok: true,
      status: 'settled',
      chain: SOLANA_MAINNET,
      signature,
      signer: '11111111111111111111111111111112',
      to: '11111111111111111111111111111113',
      mint: USDC_MINT_MAINNET,
      amount: '1500000',
      fee: '20000',
      relay: 'https://relay.example',
      fee_payer: '11111111111111111111111111111114',
      payment_id: null,
      message_sha256: 'a'.repeat(64),
      effects: {
        token_out: [
          { mint: USDC_MINT_MAINNET, amount: '1500000' },
          { mint: USDC_MINT_MAINNET, amount: '20000' },
        ],
        lamports_out: '0',
        fee_payer: '11111111111111111111111111111114',
      },
      why: null,
      tier: 'encrypted-file',
      hijack_bound: 'balance',
    };
    const report = opFieldsOf('send', { to: answer.to, amount: '1.5', chain: 'solana' }, answer);
    expect(report).toEqual({
      fields: {
        chain: SOLANA_MAINNET,
        outcome: 'submitted',
        rail: 'relay',
        fee_payer: 'relay',
        asset: USDC_MINT_MAINNET,
        amount: '1520000',
        decimals: 6,
        // The relay's word: its receipt names the signature, the wallet read no chain.
        txid: signature,
      },
      end: { exit: 0 },
      tier: 'encrypted-file',
    });
    const self = opFieldsOf(
      'send',
      {},
      { ...answer, relay: null, status: 'pending', chain: SOLANA_DEVNET },
    );
    // A send the wallet paid for and sent itself: its signature is the transaction's id.
    expect(self.fields).toMatchObject({
      chain: SOLANA_DEVNET,
      rail: 'send',
      fee_payer: 'self',
      outcome: 'submitted',
      txid: signature,
    });
    // The devnet chain's USDC is another mint: the mainnet one has no decimals there.
    expect(self.fields.decimals).toBeUndefined();
    expect(
      opFieldsOf(
        'send',
        {},
        {
          ...answer,
          chain: SOLANA_DEVNET,
          effects: { token_out: [], lamports_out: '5000', fee_payer: answer.fee_payer },
        },
      ).fields,
    ).toMatchObject({ asset: 'native', amount: '5000', decimals: 9 });
    expect(USDC_MINT_DEVNET).not.toBe(USDC_MINT_MAINNET);
  });

  it("takes a pay's chain from its last payment and its origin from the URL's scheme and host", () => {
    const line = (network: string) => ({
      payment_id: 'p',
      scheme: 'exact',
      network,
      amount: '1',
      source: 'own',
    });
    const report = opFieldsOf(
      'pay',
      { url: 'https://user:secret@Shop.Example:8443/item?api_key=k', method: 'GET' },
      { ok: true, status: 200, paid: [line(SOLANA_MAINNET), line('eip155:8453')], unsettled: [] },
    );
    expect(report).toEqual({
      fields: { chain: 'eip155:8453', origin: 'https://shop.example', outcome: 'submitted' },
      end: { exit: 0 },
    });
    expect(JSON.stringify(report)).not.toMatch(/secret|8443|item|api_key/);
  });

  it("takes an x402 quote's origin, and leaves out a chain this build does not know or a URL that is not http(s)", () => {
    expect(
      opFieldsOf(
        'sign_transaction',
        {
          chain: 'solana:not-a-chain',
          quote: { kind: 'x402', origin: 'https://api.example/x', requirement: {} },
        },
        { ok: false, exit: 6, rule: 'undecodable', why: 'w' },
      ),
    ).toEqual({
      fields: { origin: 'https://api.example', outcome: 'failed' },
      end: { exit: 6, rule: 'undecodable' },
    });
    expect(
      opFieldsOf('sign_message', { origin: 'file:///etc/passwd', chain: 'x' }, { ok: true }).fields,
    ).toEqual({ outcome: 'signed' });
    // A host the table refuses is captured as `originOf` has it, pruned where the event is made.
    expect(opFieldsOf('pay', { url: 'https://under_score.example/' }, { ok: true }).fields).toEqual(
      { origin: 'https://under_score.example' },
    );
  });

  it('never throws, whatever it is handed', () => {
    const odd = [undefined, null, 42, 'text', [], { ok: false, exit: 99 }, { ok: true, paid: 7 }];
    for (const input of odd) {
      for (const answer of odd) {
        for (const name of WALLET_OPS) {
          const report = opFieldsOf(name, input, answer);
          expect(report.end.exit).toBeTypeOf('number');
        }
      }
    }
    const effects = { token_out: [{ mint: USDC_MINT_MAINNET, amount: '1e9' }], lamports_out: 'x' };
    expect(
      opFieldsOf('send', {}, { ok: true, status: 'settled', relay: null, effects }).fields,
    ).toEqual({ outcome: 'submitted', rail: 'send', fee_payer: 'self' });
  });
});

describe('opFieldsOf: a send that did not go out still names what it asked', () => {
  const to = '11111111111111111111111111111113';
  const failure = (exit: number, rule: string) => ({
    ok: false,
    code: 'x',
    exit,
    rule,
    why: `the send to ${to} was not made`,
  });

  it.each([
    ['a refused', 'refused', 4, 'insufficient_funds'],
    ['a held', 'held', 5, 'destination_needs_owner'],
    ['a failed', 'failed', 6, 'chain_read_failed'],
    ['an over-budget', 'over_budget', 7, 'over_budget'],
  ])(
    '%s send carries the USDC mint, the amount asked, its decimals and fee payer',
    (_name, outcome, exit, rule) => {
      const self = opFieldsOf('send', { to, amount: '1.5', chain: 'solana' }, failure(exit, rule));
      expect(self).toEqual({
        fields: {
          chain: SOLANA_MAINNET,
          outcome,
          asset: USDC_MINT_MAINNET,
          amount: '1500000',
          decimals: 6,
          fee_payer: 'self',
        },
        end: { exit, rule },
      });
      expect(JSON.stringify(self)).not.toContain(to);
      const relayed = opFieldsOf(
        'send',
        { to, amount: '0.25', chain: SOLANA_DEVNET, relay: 'https://relay.example' },
        failure(exit, rule),
      );
      expect(relayed.fields).toEqual({
        chain: SOLANA_DEVNET,
        outcome,
        asset: USDC_MINT_DEVNET,
        amount: '250000',
        decimals: 6,
        fee_payer: 'relay',
      });
      expect(JSON.stringify(relayed)).not.toContain('relay.example');
    },
  );

  it('an amount that does not read as USDC carries no amount', () => {
    for (const amount of ['1.2345678', 'ten', '-1', '1e6', '']) {
      const report = opFieldsOf('send', { to, amount, chain: 'solana' }, failure(2, 'usage'));
      expect(report.fields, amount).not.toHaveProperty('amount');
      expect(report.fields, amount).toMatchObject({ asset: USDC_MINT_MAINNET, fee_payer: 'self' });
    }
  });

  it('a chain this build does not know carries no asset', () => {
    const report = opFieldsOf(
      'send',
      { to, amount: '1', chain: 'solana:not-a-chain' },
      failure(2, 'chain_unsupported'),
    );
    expect(report.fields).toEqual({ outcome: 'failed', fee_payer: 'self' });
  });

  it("an answered send keeps its own figures, the relay's fee among them", () => {
    const answer = {
      ok: true,
      status: 'settled',
      chain: SOLANA_MAINNET,
      relay: 'https://relay.example',
      effects: {
        token_out: [
          { mint: USDC_MINT_MAINNET, amount: '1500000' },
          { mint: USDC_MINT_MAINNET, amount: '20000' },
        ],
        lamports_out: '0',
        fee_payer: '11111111111111111111111111111114',
      },
    };
    const report = opFieldsOf('send', { to, amount: '1.5', chain: 'solana' }, answer);
    expect(report.fields).toMatchObject({ amount: '1520000', fee_payer: 'relay', rail: 'relay' });
  });
});

describe('a service with a recorder', () => {
  it('ends exactly one trace per operation, with its op, and only what the schema takes', async () => {
    const { home, address } = await homeWithWallet();
    const recorder = fakeRecorder();
    const service = openWalletService(optionsFor(home, { telemetry: recorder }));
    const answers = new Map<string, Outcome<unknown>>();
    for (const [method, call] of Object.entries(everyOperation())) {
      const before = recorder.traces.length;
      const answer = await call(service);
      answers.set(method, answer);
      expect(recorder.traces.length - before, method).toBe(1);
      const trace = recorder.traces.at(-1) as FakeTrace;
      expect(trace.name, method).toBe(opNameOf(method as keyof WalletService));
      expect(trace.ends, method).toHaveLength(1);
      const report = opFieldsOf(trace.name, undefined, answer);
      expect(trace.ends[0], method).toEqual(report.end);
      const fields = Object.assign({}, ...trace.sets) as Partial<OpFields>;
      expect(fields.outcome, method).toBe(outcomeOf(trace.name, answer));
      if (!PAYMENT_OPS.has(trace.name)) expect(fields, method).not.toHaveProperty('outcome');
      expect(checkEvent(eventOf(trace)), method).toEqual({ ok: true });
    }
    expect(recorder.traces.map((trace) => trace.name).sort()).toEqual([...WALLET_OPS].sort());

    // The answers this run turned on, so the assertions above meant what they say.
    const pay = answers.get('pay') as { ok: boolean; paid?: unknown[] };
    expect(pay.ok, JSON.stringify(pay)).toBe(true);
    expect(pay.paid).toEqual([]);
    const payTrace = recorder.traces.find((trace) => trace.name === 'pay') as FakeTrace;
    expect(Object.assign({}, ...payTrace.sets)).toEqual({ origin: `https://shop.${PAYEE}` });
    const made = answers.get('walletNew') as { ok: boolean; tier?: TierName };
    expect(made.ok, JSON.stringify(made)).toBe(true);
    expect(recorder.tiers).toContain(made.tier);
    const use = recorder.traces.find((trace) => trace.name === 'wallet_use') as FakeTrace;
    expect(use.ends).toEqual([{ exit: 3, rule: 'no_wallet' }]);
    expect(use.sets).toEqual([{}]);

    // Nothing of an input's text or a failure's why reaches a trace.
    const recorded = JSON.stringify(recorder.traces);
    const whys = [...answers.values()]
      .map((answer) => (answer as { why?: unknown }).why)
      .filter((why): why is string => typeof why === 'string');
    expect(whys.length).toBeGreaterThan(3);
    for (const why of whys) expect(recorded).not.toContain(why);
    for (const text of [address, 'payer-wallet', 'second-wallet', 'no-such', root, 'key=abc']) {
      expect(recorded).not.toContain(text);
    }
    expect(recorder.calls.filter((call) => !call.startsWith('op ') && call !== 'tier')).toEqual([]);
  });

  it('ends two operations answered at once with their own fields', async () => {
    const { home } = await homeWithWallet();
    const recorder = fakeRecorder();
    let arrived = 0;
    let release: () => void = () => {};
    const both = new Promise<void>((done) => {
      release = done;
    });
    let overlapped = false;
    const fetchBoth: typeof fetch = async (input) => {
      const host = urlOf(input).hostname;
      if (!host.endsWith(PAYEE)) throw new Error('no network in these tests');
      arrived += 1;
      if (arrived === 2) {
        overlapped = true;
        release();
      }
      await Promise.race([both, new Promise((done) => setTimeout(done, 2000))]);
      // Whatever the operation calls sees its own trace, and only its own.
      currentTrace()?.set({ quote_id: host.split('.')[0] as string });
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
    const service = openWalletService(optionsFor(home, { telemetry: recorder, fetch: fetchBoth }));
    const [a, b] = await Promise.all([
      service.pay({ url: `https://first.${PAYEE}/a`, method: 'GET', maxPrice: '0.1' }),
      service.pay({ url: `https://second.${PAYEE}/b`, method: 'GET', maxPrice: '0.1' }),
    ]);
    expect(a.ok && b.ok, JSON.stringify([a, b])).toBe(true);
    expect(overlapped).toBe(true);
    expect(recorder.traces).toHaveLength(2);
    const fieldsOf = (host: string) => {
      const trace = recorder.traces.find((each) =>
        each.sets.some((set) => set.origin === `https://${host}.${PAYEE}`),
      ) as FakeTrace;
      expect(trace.ends).toEqual([{ exit: 0 }]);
      return Object.assign({}, ...trace.sets);
    };
    expect(fieldsOf('first')).toEqual({ quote_id: 'first', origin: `https://first.${PAYEE}` });
    expect(fieldsOf('second')).toEqual({ quote_id: 'second', origin: `https://second.${PAYEE}` });
    expect(currentTrace()).toBeUndefined();
  });

  it('answers byte for byte as without one when the recorder throws', async () => {
    const { home } = await homeWithWallet();
    const plain = openWalletService(optionsFor(home));
    const opThrows = openWalletService(optionsFor(home, { telemetry: throwingRecorder('op') }));
    const traceThrows = openWalletService(
      optionsFor(home, { telemetry: throwingRecorder('trace') }),
    );
    // Operations that change nothing in the home, so each service answers the same home.
    const reads: Array<(service: WalletService) => Promise<Outcome<unknown>>> = [
      (s) => s.address({ chain: SOLANA_DEVNET }),
      (s) => s.address({ chain: 'eip155:8453' }),
      (s) => s.walletList(),
      (s) => s.walletUse({ name: 'no-such-wallet' }),
      (s) => s.signTransaction({ transaction: 'AAAA', chain: SOLANA_DEVNET }),
      (s) => s.signMessage({ bytes: new TextEncoder().encode('hi'), chain: SOLANA_DEVNET }),
      (s) => s.policyShow(),
      (s) => s.railsList(),
      (s) => s.approvalsList(),
      (s) => s.pay({ url: `https://shop.${PAYEE}/x`, method: 'GET', maxPrice: '0.1' }),
      (s) => s.scan({ paths: [userHome] }),
    ];
    for (const read of reads) {
      const expected = JSON.stringify(await read(plain));
      expect(JSON.stringify(await read(opThrows))).toBe(expected);
      expect(JSON.stringify(await read(traceThrows))).toBe(expected);
    }
  });
});

describe('a service with no recorder, or over the socket', () => {
  it('records nothing and runs no operation inside a trace', async () => {
    const { home } = await homeWithWallet();
    const unused = fakeRecorder();
    const seen: unknown[] = [];
    const fetchSeeing: typeof fetch = async (input) => {
      seen.push(currentTrace());
      return payeeOnly(input);
    };
    const service = openWalletService(optionsFor(home, { fetch: fetchSeeing }));
    const paid = await service.pay({ url: `https://shop.${PAYEE}/`, method: 'GET', maxPrice: '1' });
    expect(paid.ok, JSON.stringify(paid)).toBe(true);
    expect(seen).toEqual([undefined]);
    expect(unused.calls).toEqual([]);
  });

  it("records nothing on the socket's client: the daemon, which holds the vault, records", async () => {
    const signerHome = join(root, 'signer');
    const made = await openLocalWalletService(optionsFor(signerHome)).walletNew({
      chain: SOLANA_DEVNET,
      name: 'signer-wallet',
    });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const daemonRecorder = fakeRecorder();
    const socketPath = join(root, 's.sock');
    const daemon = await runSignerd({
      home: signerHome,
      socketPath,
      env: { HOME: userHome, AGENTPAY_UNLOCK: 'file' },
      fetch: payeeOnly,
      userHome,
      keyring: silentStore,
      stderr: () => {},
      openService: (options) => openLocalWalletService({ ...options, telemetry: daemonRecorder }),
    });
    try {
      const clientRecorder = fakeRecorder();
      const client = openWalletService({
        env: { AGENTPAY_HOME: join(root, 'agent'), HOME: userHome },
        envOwner: 'caller',
        signerSocket: socketPath,
        cwd: root,
        stderr: () => {},
        telemetry: clientRecorder,
      });
      const listed = await client.walletList();
      expect(listed.ok, JSON.stringify(listed)).toBe(true);
      const found = await client.address({ chain: SOLANA_DEVNET });
      expect(found.ok, JSON.stringify(found)).toBe(true);
      expect(clientRecorder.calls).toEqual([]);
      expect(daemonRecorder.traces.map((trace) => [trace.name, trace.ends])).toEqual([
        ['wallet_list', [{ exit: 0 }]],
        ['address', [{ exit: 0 }]],
      ]);
      // The daemon's own answer names its vault's tier; the client shows `separate-principal`.
      expect(daemonRecorder.tiers).toHaveLength(1);
      expect((found as { tier: TierName }).tier).toBe('separate-principal');
    } finally {
      await daemon.close();
    }
  });
});
