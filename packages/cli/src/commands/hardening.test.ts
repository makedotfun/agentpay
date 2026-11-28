import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema, SOLANA_MAINNET } from '@agentpay/solana/contract';
import {
  type MakefunKeys,
  type MakefunTexts,
  makefunKeys,
  makefunTexts,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import { base58Encode } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, run, scrubbed, usage } from '../cli.ts';
import type { CliStdin } from '../frame.ts';
import { durationMs } from './approvals.ts';
import { widens } from './policy.ts';

/**
 * The owner's verbs through `run()` over the real wallet service and the real home: `approvals
 * list | approve | deny`, `policy set`, `policy payout add | remove`, `wallet rotate` and `rails
 * remove`, with `signerd` and `signer install` registered. Each verb that widens what the wallet
 * signs is refused with no terminal and changes nothing, refuses a wrong
 * confirmation and changes nothing, and goes through at a terminal with the right words; each
 * owner's verb is refused when a signer's socket is in use. Every home is a temp `AGENTPAY_HOME`
 * and `HOME` on the file unlock tier; keys are made here and never printed; the only web is a
 * local Make.fun server's loopback origin serving its signed test rails (while `served`), and
 * everything else answers 404.
 *
 * The owner lists that site under `rails.publishers` as standing in for make.fun, so its file speaks
 * Make.fun's texts under its own id. Nothing is pinned from make.fun's own origin: a file for it
 * must be signed by make.fun's key once agentpay ships it, and no test holds that key.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
const LOCAL = '127.0.0.1';
const LOCAL_ORIGIN = 'http://127.0.0.1:43611';
const LOCAL_HOST = new URL(LOCAL_ORIGIN).host;
const STAND_IN = { id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' };
const WELL_KNOWN = `${LOCAL_ORIGIN}${RAILS_WELL_KNOWN_PATH}`;

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
});

let root: string;
let env: Record<string, string>;
/** Whether the local Make.fun server serves its rails file. */
let served: boolean;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-hardening-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
  served = true;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** stdin holding `text`, a terminal or not. */
function stdinOf(text: string, isTTY = false): CliStdin {
  return {
    isTTY,
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield text;
    },
  };
}

/** A terminal where the owner types `line`. */
function typed(line: string): CliStdin {
  return stdinOf(`${line}\n`, true);
}

interface Ran {
  exit: number;
  text: string;
  stderr: string;
  line: Record<string, unknown>;
}

async function cli(
  argv: readonly string[],
  stdin: CliStdin = stdinOf(''),
  extraEnv: Record<string, string> = {},
): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(argv, {
    stdin,
    stdout: (text) => {
      writes.push(text);
    },
    stderr: (text) => {
      stderr += text;
    },
    env: { ...env, ...extraEnv },
    cwd: root,
    service: {
      userHome: join(root, 'user'),
      now: () => new Date(NOW),
      keyring: async () => {
        throw new Error('no OS store in these tests');
      },
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (served && url === WELL_KNOWN) return new Response(railsFile);
        return new Response('', { status: 404 });
      },
    },
  });
  expect(writes, 'exactly one stdout line').toHaveLength(1);
  const text = writes[0] ?? '';
  expect(text.indexOf('\n')).toBe(text.length - 1);
  return { exit, text, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

function ok(ran: Ran): Record<string, unknown> {
  expect(ran.exit, ran.text).toBe(0);
  expect(ran.line.ok).toBe(true);
  return ran.line;
}

function refused(ran: Ran, exit: number, rule: string) {
  const failure = FailureAnswerSchema.parse(ran.line);
  expect(failure.rule, failure.why).toBe(rule);
  expect(failure.exit).toBe(exit);
  expect(ran.exit).toBe(exit);
  return failure;
}

/** A socket path nothing listens on: with it named, the service is the signer's socket client. */
function socketEnv(): Record<string, string> {
  return { AGENTPAY_SIGNER_SOCKET: join(root, 'signer.sock') };
}

function policyFile(): string {
  return join(env.AGENTPAY_HOME ?? '', 'policy.json');
}

/** The policy file's text, or null with none. */
function policyText(): string | null {
  try {
    return readFileSync(policyFile(), 'utf8');
  } catch {
    return null;
  }
}

function writePolicy(json: unknown): void {
  mkdirSync(env.AGENTPAY_HOME ?? '', { recursive: true, mode: 0o700 });
  writeFileSync(policyFile(), `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
}

/** Lists the local Make.fun server as make.fun's stand-in in the policy, as the owner would. */
function listStandIn(): void {
  const policy = JSON.parse(policyText() ?? '{"v":1}') as Record<string, unknown>;
  writePolicy({ ...policy, rails: { publishers: [STAND_IN] } });
}

/**
 * A fresh wallet, the local Make.fun server listed, and Make.fun's texts as that server writes them:
 * its own host where make.fun's would be, and its own http origin in every URI.
 */
async function newWallet(): Promise<{ address: string; texts: MakefunTexts }> {
  const made = ok(await cli(['wallet', 'new', '--chain', 'solana']));
  listStandIn();
  const address = String(made.address);
  const texts = makefunTexts({
    wallet: address,
    other: keys.other.address,
    payout: keys.payout.address,
    issuedAt: ISSUED,
    domain: LOCAL_HOST,
  });
  const local = JSON.stringify(texts).replaceAll(`https://${LOCAL_HOST}`, LOCAL_ORIGIN);
  return { address, texts: JSON.parse(local) as MakefunTexts };
}

const SIGN = ['sign-message', '--chain', 'solana', '--origin', LOCAL_ORIGIN];

describe('the verbs are registered at the end of the table', () => {
  it('after scan, in order, with usage naming their arguments and the socket refusal', () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names.slice(names.indexOf('scan') + 1)).toEqual([
      'telemetry status',
      'telemetry flush',
      'approvals list',
      'approvals approve',
      'approvals deny',
      'policy set',
      'policy payout add',
      'policy payout remove',
      'wallet rotate',
      'rails remove',
      'signerd',
      'signer install',
    ]);
    const text = usage();
    expect(text).toContain(
      'agentpay approvals approve <id> [--ceiling <value>] [--ttl <value>] [--uses <value>]',
    );
    expect(text).toContain('agentpay policy set <field> <value>');
    expect(text).toContain('agentpay policy payout add <address>');
    expect(text).toContain('agentpay rails remove <id>');
    expect(text).toContain(
      'agentpay wallet rotate [--wallet <value>] [--name <value>] [--sweep] [--relay <value>] [--chain <value>]',
    );
    expect(text).toContain('agentpay signer install --client-user <value>');
    expect(text.replace(/\s+/g, ' ')).toContain(
      "over a signer's socket (AGENTPAY_SIGNER_SOCKET, or the installed one) they are refused here",
    );
  });

  it("signer install's notes reach the run's standard error", async () => {
    // Its note is the sidecar recipe, given anywhere but Linux. The verb reads the platform off
    // this process, so on every host this run shows it one that is not Linux.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      const ran = await cli(['signer', 'install', '--client-user', 'agent']);
      expect(refused(ran, 2, 'usage').why).toContain('sidecar');
      expect(ran.stderr).toContain('which only Linux has');
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe('approvals', () => {
  it('a held text is listed, approved only at a terminal with its id typed back, then used', async () => {
    const { texts } = await newWallet();
    const merge = stdinOf(texts.merge);

    const held = refused(await cli(SIGN, merge), 5, 'control_text');
    const id = held.approval_id ?? '';
    expect(id).toMatch(/^ap_[0-9a-f]{16}$/);
    const states = async () =>
      (ok(await cli(['approvals', 'list'])).approvals as Record<string, unknown>[]).map((a) => [
        a.id,
        a.state,
      ]);
    expect(await states()).toEqual([[id, 'held']]);

    // No terminal: refused, nothing approved.
    const piped = refused(await cli(['approvals', 'approve', id]), 2, 'usage');
    expect(piped.why).toContain("the wallet owner's step");
    expect(piped.why).toContain('interactive terminal');
    expect(piped.why).not.toContain('agentpay approvals approve');
    expect(await states()).toEqual([[id, 'held']]);

    // A terminal, the wrong words: refused, nothing approved.
    refused(await cli(['approvals', 'approve', id], typed('ap_0000000000000000')), 2, 'usage');
    expect(await states()).toEqual([[id, 'held']]);

    // A text asks no amount: no ceiling. A ttl with no unit is no ttl.
    expect(
      refused(await cli(['approvals', 'approve', id, '--ceiling', '1'], typed(id)), 2, 'usage').why,
    ).toContain('asks no amount');
    expect(
      refused(await cli(['approvals', 'approve', id, '--ttl', '15'], typed(id)), 2, 'usage').why,
    ).toContain('--ttl takes');
    refused(await cli(['approvals', 'approve', id, '--uses', '0'], typed(id)), 2, 'usage');
    expect(await states()).toEqual([[id, 'held']]);

    // The owner at a terminal: approved for two signatures, two hours.
    const ran = await cli(['approvals', 'approve', id, '--ttl', '2h', '--uses', '2'], typed(id));
    const approval = ok(ran).approval as Record<string, unknown>;
    expect(approval).toMatchObject({ id, state: 'approved', uses_left: 2 });
    const grant = approval.approval as { approved_at: string; expires_at: string };
    expect(Date.parse(grant.expires_at) - Date.parse(grant.approved_at)).toBe(2 * 3_600_000);
    expect(ran.stderr).toContain('Type the approval id to approve it');

    // Used: twice, then the next hold is a new id.
    ok(await cli(SIGN, stdinOf(texts.merge)));
    ok(await cli(SIGN, stdinOf(texts.merge)));
    const again = refused(await cli(SIGN, stdinOf(texts.merge)), 5, 'control_text');
    const next = again.approval_id ?? '';
    expect(next).not.toBe(id);
    expect(await states()).toEqual(
      expect.arrayContaining([
        [id, 'spent'],
        [next, 'held'],
      ]),
    );

    // Deny narrows: no terminal; the same intent held again answers the same id.
    expect(ok(await cli(['approvals', 'deny', next])).approval).toMatchObject({
      id: next,
      state: 'denied',
    });
    expect(refused(await cli(SIGN, stdinOf(texts.merge)), 5, 'control_text').approval_id).toBe(
      next,
    );
  }, 60_000);

  it('approve and deny are refused when a signer socket is in use, before the socket is asked', async () => {
    for (const argv of [
      ['approvals', 'approve', 'ap_0000000000000000'],
      ['approvals', 'deny', 'ap_0000000000000000'],
    ]) {
      const f = refused(await cli(argv, typed('ap_0000000000000000'), socketEnv()), 2, 'usage');
      expect(f.why).toContain(
        `agentpay ${argv.slice(0, 2).join(' ')} is not served on the signer's socket`,
      );
    }
  });

  it('reads a ttl as a whole number and a unit', () => {
    expect(durationMs('15m')).toBe(900_000);
    expect(durationMs('30s')).toBe(30_000);
    expect(durationMs('1d')).toBe(86_400_000);
    expect(durationMs('250ms')).toBe(250);
    for (const bad of ['15', '0m', '1.5h', '-1m', 'm', '15 m', '9999999999d']) {
      expect(durationMs(bad), bad).toBeUndefined();
    }
  });
});

describe('policy set', () => {
  it('narrows a cap with no terminal; a raise needs the terminal and the field typed back', async () => {
    // The defaults write no limit, so writing one narrows.
    const lowered = ok(await cli(['policy', 'set', 'caps.per_tx_usdc', '10']));
    expect(lowered).toEqual({
      ok: true,
      path: policyFile(),
      key: 'caps.per_tx_usdc',
      old: null,
      new: '10',
      widened: false,
      changed: true,
    });
    expect(JSON.parse(policyText() ?? '{}')).toEqual({ v: 1, caps: { per_tx_usdc: '10' } });
    expect((ok(await cli(['policy', 'show'])).policy as { caps: unknown }).caps).toEqual({
      per_tx_usdc: '10',
    });

    const before = policyText();
    const piped = refused(await cli(['policy', 'set', 'caps.per_tx_usdc', '50']), 2, 'usage');
    expect(piped.why).toContain("the wallet owner's step");
    expect(piped.why).toContain('(caps.per_tx_usdc)');
    expect(piped.why).not.toContain('agentpay policy set');
    expect(policyText()).toBe(before);

    refused(await cli(['policy', 'set', 'caps.per_tx_usdc', '50'], typed('caps')), 2, 'usage');
    expect(policyText()).toBe(before);

    const raised = await cli(
      ['policy', 'set', 'caps.per_tx_usdc', '50'],
      typed('caps.per_tx_usdc'),
    );
    expect(ok(raised)).toMatchObject({ old: '10', new: '50', widened: true, changed: true });
    expect(raised.stderr).toContain('caps.per_tx_usdc: "10" -> "50"');
    expect(JSON.parse(policyText() ?? '{}')).toEqual({ v: 1, caps: { per_tx_usdc: '50' } });

    // The same value again changes nothing and asks nothing.
    expect(ok(await cli(['policy', 'set', 'caps.per_tx_usdc', '50']))).toMatchObject({
      widened: false,
      changed: false,
    });

    // Taking a limit away is no limit, so it widens: `caps` set to none with no
    // terminal is refused, and changes nothing.
    const written = policyText();
    const cleared = refused(await cli(['policy', 'set', 'caps', '{}']), 2, 'usage');
    expect(cleared.why).toContain('(caps)');
    expect(policyText()).toBe(written);
  }, 60_000);

  it('the self-fee allowance: writing one narrows; taking it away widens', async () => {
    expect(
      ok(await cli(['policy', 'set', 'solana.self_fee_lamports_per_day', '100000'])),
    ).toMatchObject({ old: null, new: 100_000, widened: false, changed: true });
    const written = policyText();
    // Replacing `solana` with an object that leaves it out drops the allowance: no limit, a widening.
    refused(await cli(['policy', 'set', 'solana', '{"unlisted_leg_bps":2500}']), 2, 'usage');
    expect(policyText()).toBe(written);
    expect(
      ok(await cli(['policy', 'set', 'solana', '{"unlisted_leg_bps":2500}'], typed('solana'))),
    ).toMatchObject({ widened: true, changed: true });
    expect(JSON.parse(policyText() ?? '{}').solana).toEqual({ unlisted_leg_bps: 2500 });
  }, 60_000);

  it('is generic over the schema: numbers, lists and records, and refuses what does not fit', async () => {
    // A number, narrowed.
    expect(ok(await cli(['policy', 'set', 'solana.unlisted_leg_bps', '100']))).toMatchObject({
      old: 2500,
      new: 100,
      widened: false,
    });
    // A list that adds an effect widens.
    const before = policyText();
    refused(await cli(['policy', 'set', 'texts.allow_effects', '["merge"]']), 2, 'usage');
    expect(policyText()).toBe(before);
    expect(
      ok(
        await cli(
          ['policy', 'set', 'texts.allow_effects', '["merge"]'],
          typed('texts.allow_effects'),
        ),
      ),
    ).toMatchObject({ old: [], new: ['merge'], widened: true });
    // Back to none narrows.
    expect(ok(await cli(['policy', 'set', 'texts.allow_effects', '[]']))).toMatchObject({
      widened: false,
      changed: true,
    });
    // A record entry: a chain's RPC is new, so it widens.
    const rpc = `solana.rpc.${SOLANA_MAINNET}`;
    refused(await cli(['policy', 'set', rpc, 'https://rpc.example.test']), 2, 'usage');
    expect(
      ok(await cli(['policy', 'set', rpc, 'https://rpc.example.test'], typed(rpc))),
    ).toMatchObject({ old: null, new: 'https://rpc.example.test', widened: true });

    // A daily limit written (a narrowing: there was none), then a per-payment one above it.
    ok(await cli(['policy', 'set', 'caps.per_day_usdc', '100']));
    const now = policyText();
    expect(
      refused(await cli(['policy', 'set', 'caps.per_tx_usdc', '500']), 2, 'usage').why,
    ).toContain('per_tx_usdc is above per_day_usdc');
    expect(refused(await cli(['policy', 'set', 'caps.nope', '1']), 2, 'usage').why).toContain(
      'has no such field as the one given',
    );
    expect(refused(await cli(['policy', 'set', 'caps', '1']), 2, 'usage').why).toContain('caps');
    refused(await cli(['policy', 'set', 'caps.per_tx_usdc']), 2, 'usage');
    refused(await cli(['policy', 'set', '__proto__.x', '1']), 2, 'usage');
    expect(policyText()).toBe(now);
  }, 60_000);

  it('knows the fields the schema gained without a list of its own: rpc and sol_per_day_lamports', async () => {
    // The top-level rpc list, the overrides a caller may name: adding a URL widens.
    const rpc = `rpc.${SOLANA_MAINNET}`;
    const urls = '["https://rpc.example.test"]';
    const none = policyText();
    const piped = refused(await cli(['policy', 'set', rpc, urls]), 2, 'usage');
    expect(piped.why).toContain(`(${rpc})`);
    expect(policyText()).toBe(none);
    refused(await cli(['policy', 'set', rpc, urls], typed('rpc')), 2, 'usage');
    expect(policyText()).toBe(none);
    expect(ok(await cli(['policy', 'set', rpc, urls], typed(rpc)))).toMatchObject({
      old: null,
      new: ['https://rpc.example.test'],
      widened: true,
      changed: true,
    });
    expect(JSON.parse(policyText() ?? '{}').rpc).toEqual({
      [SOLANA_MAINNET]: ['https://rpc.example.test'],
    });

    // SOL paid beyond fees: raising widens, lowering does not.
    const before = policyText();
    refused(await cli(['policy', 'set', 'solana.sol_per_day_lamports', '60000000']), 2, 'usage');
    expect(policyText()).toBe(before);
    expect(
      ok(await cli(['policy', 'set', 'solana.sol_per_day_lamports', '1000000'])),
    ).toMatchObject({ old: 50_000_000, new: 1_000_000, widened: false, changed: true });
    expect(
      ok(
        await cli(
          ['policy', 'set', 'solana.sol_per_day_lamports', '2000000'],
          typed('solana.sol_per_day_lamports'),
        ),
      ),
    ).toMatchObject({ old: 1_000_000, new: 2_000_000, widened: true });
  }, 60_000);

  it('the last guard keeps a policy field of chain ids, and still replaces a key inside one', () => {
    const field = `rpc.${SOLANA_MAINNET}`;
    const given = [{ value: field, label: 'the argument given' }];
    expect(scrubbed(`types ${field} back`, given, root)).toBe(`types ${field} back`);
    const key = base58Encode(new Uint8Array(randomBytes(64)));
    const hidden = [{ value: `caps.${key}`, label: 'the argument given' }];
    expect(scrubbed(`no caps.${key}`, hidden, root)).toBe('no the argument given');
  });

  it('a first caps that lifts what the file budget set widens', async () => {
    writePolicy({ v: 1, budget: { per_tx_usdc: '5', per_day_usdc: '20' } });
    const before = policyText();
    refused(await cli(['policy', 'set', 'caps.per_tx_usdc', '10']), 2, 'usage');
    expect(policyText()).toBe(before);
  });

  it('is refused when a signer socket is in use, changing nothing', async () => {
    const f = refused(
      await cli(['policy', 'set', 'caps.per_tx_usdc', '5'], typed('caps.per_tx_usdc'), socketEnv()),
      2,
      'usage',
    );
    expect(f.why).toContain("agentpay policy set is not served on the signer's socket");
    expect(policyText()).toBeNull();
    for (const verb of ['add', 'remove']) {
      const address = base58Encode(new Uint8Array(randomBytes(32)));
      refused(
        await cli(['policy', 'payout', verb, address], typed('payout_wallets'), socketEnv()),
        2,
        'usage',
      );
    }
    expect(policyText()).toBeNull();
  });

  it('clears a lock its dead holder left, and leaves no lock behind', async () => {
    mkdirSync(env.AGENTPAY_HOME ?? '', { recursive: true, mode: 0o700 });
    const lock = join(env.AGENTPAY_HOME ?? '', 'policy.lock');
    writeFileSync(lock, '999999999\n', { mode: 0o600 });
    ok(await cli(['policy', 'set', 'caps.per_day_usdc', '50']));
    expect(readdirSync(env.AGENTPAY_HOME ?? '')).not.toContain('policy.lock');
  });

  it('judges a change field by field over the whole policy', () => {
    expect(widens('25', '10')).toBe(false);
    expect(widens('10', '10.000001')).toBe(true);
    expect(widens('1500000', '999999')).toBe(false);
    expect(widens(['a', 'b'], ['b'])).toBe(false);
    expect(widens(['a'], ['a', 'b'])).toBe(true);
    expect(widens([{ id: 'x' }], [{ id: 'x', keys: ['k'] }])).toBe(true);
    expect(widens({ a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(widens({ a: 1, b: 2 }, { a: 1 })).toBe(false);
    expect(widens('https://a.example', 'https://b.example')).toBe(true);
  });
});

describe('policy payout add and remove', () => {
  it('adds a payee only at a terminal with payout_wallets typed back; removes one with none', async () => {
    const address = base58Encode(new Uint8Array(randomBytes(32)));
    const piped = refused(await cli(['policy', 'payout', 'add', address]), 2, 'usage');
    expect(piped.why).toContain('(payout_wallets)');
    expect(policyText()).toBeNull();
    refused(await cli(['policy', 'payout', 'add', address], typed('payout')), 2, 'usage');
    expect(policyText()).toBeNull();

    const added = await cli(['policy', 'payout', 'add', address], typed('payout_wallets'));
    expect(ok(added)).toEqual({
      ok: true,
      path: policyFile(),
      added: true,
      payout_wallets: [address],
    });
    // Listed already: nothing to widen, nothing asked.
    expect(ok(await cli(['policy', 'payout', 'add', address])).added).toBe(false);

    expect(ok(await cli(['policy', 'payout', 'remove', address]))).toEqual({
      ok: true,
      path: policyFile(),
      removed: true,
      payout_wallets: [],
    });
    expect(ok(await cli(['policy', 'payout', 'remove', address])).removed).toBe(false);
    expect(JSON.parse(policyText() ?? '{}')).toEqual({ v: 1, payout_wallets: [] });
  });
});

describe('wallet rotate', () => {
  it('answers both addresses and the next act, and the successor is the wallet in use', async () => {
    const { address } = await newWallet();
    const line = ok(await cli(['wallet', 'rotate']));
    const successor = line.successor as Record<string, unknown>;
    expect(line).toMatchObject({
      rotated: true,
      family: 'solana',
      retired: { wallet: 'solana', address },
      successor: { wallet: 'solana-2', in_use: true, tier: 'encrypted-file' },
      sweep: null,
      next: { act: 'makefun wallet add' },
    });
    expect(successor.address).not.toBe(address);
    expect(ok(await cli(['address'])).address).toBe(successor.address);

    // The retired wallet, named by its name or its address, answers a text exit 3 `wallet_retired`
    // with the successor's address as a member of its own, and the CLI prints that line
    // whole. `address` still answers for it.
    for (const wallet of ['solana', address]) {
      const text = refused(
        await cli(
          ['sign-message', '--chain', 'solana', '--wallet', wallet],
          stdinOf('make.fun entry v1'),
        ),
        3,
        'wallet_retired',
      );
      expect(text.successor).toBe(successor.address);
      expect(text.why).toContain('retired');
      // A transaction is judged by the gate as for any wallet (it may be a claim: a retired wallet
      // still collects what it is owed): these bytes do not decode.
      const transaction = refused(
        await cli(['sign-transaction', '--chain', 'solana', '--wallet', wallet], stdinOf('AAAA')),
        6,
        'undecodable',
      );
      expect(transaction.successor).toBeUndefined();
    }
    expect(ok(await cli(['address', '--wallet', 'solana'])).address).toBe(address);

    // A late sweep of the retired wallet prints the sweep as the rotation answers it.
    const late = ok(await cli(['wallet', 'rotate', '--wallet', 'solana', '--sweep']));
    expect(late).toMatchObject({ rotated: false, successor: { address: successor.address } });
    const sweep = late.sweep as Record<string, unknown>;
    expect(Object.keys(sweep)).toEqual(
      expect.arrayContaining(['held', 'amount', 'refused', 'why', 'sol_left_lamports']),
    );

    refused(await cli(['wallet', 'rotate', '--chain', 'solana']), 2, 'usage');
    const f = refused(await cli(['wallet', 'rotate'], stdinOf(''), socketEnv()), 2, 'usage');
    expect(f.why).toContain("agentpay wallet rotate is not served on the signer's socket");
    expect(ok(await cli(['address'])).address).toBe(successor.address);
  }, 60_000);
});

describe('rails remove', () => {
  it('drops a pin only at a terminal with its id typed back; the next signature finds nothing pinned', async () => {
    const { texts } = await newWallet();
    ok(await cli(['rails', 'add', LOCAL_ORIGIN]));
    const pinned = (ok(await cli(['rails', 'list'])).rails as Record<string, unknown>[]).map(
      (r) => r.path as string,
    );
    expect(pinned).toHaveLength(1);
    const pending = (pinned[0] ?? '').replace(/\.json$/, '.pending.json');
    writeFileSync(pending, '{}', { mode: 0o600 });

    const piped = refused(await cli(['rails', 'remove', LOCAL]), 2, 'usage');
    expect(piped.why).toContain("the wallet owner's step");
    refused(await cli(['rails', 'remove', LOCAL], typed('127.0.0')), 2, 'usage');
    refused(await cli(['rails', 'remove', LOCAL], typed(LOCAL), socketEnv()), 2, 'usage');
    expect(ok(await cli(['rails', 'list'])).rails).toHaveLength(1);
    expect(
      refused(await cli(['rails', 'remove', 'other.example'], typed('other.example')), 2, 'usage')
        .why,
    ).toContain('no rails are pinned under the id given');

    const ran = await cli(['rails', 'remove', LOCAL], typed(LOCAL));
    expect(ok(ran)).toEqual({ ok: true, id: LOCAL, removed: [pinned[0], pending] });
    expect(ran.stderr).toContain(`Type the rails id (${LOCAL}) to remove it`);
    expect(ok(await cli(['rails', 'list'])).rails).toEqual([]);

    // Nothing pinned: the next signature for the site's origin pins again only from the site.
    served = false;
    const f = refused(await cli(SIGN, stdinOf(texts.entryV1)), 6, 'no_rails');
    expect(f.why).toContain(`no rails are pinned for ${LOCAL_ORIGIN}`);
  }, 60_000);
});

describe("the refusals point at the owner's step", () => {
  it("name the act as the wallet owner's, and print no shell line, assignment or JSON", async () => {
    const { texts } = await newWallet();
    const held = refused(await cli(SIGN, stdinOf(texts.merge)), 5, 'control_text');
    const id = held.approval_id ?? '';
    const address = base58Encode(new Uint8Array(randomBytes(32)));
    ok(await cli(['rails', 'add', LOCAL_ORIGIN]));
    // The owner's caps (the defaults set none), so raising the per-payment one widens.
    writePolicy({
      v: 1,
      caps: { per_tx_usdc: '25', per_day_usdc: '100' },
      rails: { publishers: [STAND_IN] },
    });
    const runs: [string[], CliStdin?, Record<string, string>?][] = [
      [['approvals', 'approve', id]],
      [['approvals', 'approve', id], typed('ap_0000000000000000')],
      [['approvals', 'approve', id, '--ttl', '15'], typed(id)],
      [['approvals', 'approve', id], typed(id), socketEnv()],
      [['approvals', 'deny', id], stdinOf(''), socketEnv()],
      [['policy', 'set', 'caps.per_tx_usdc', '50']],
      [['policy', 'set', 'caps.per_tx_usdc', '50'], typed('caps')],
      [['policy', 'set', 'caps.per_tx_usdc', '500']],
      [['policy', 'set', 'caps.nope', '1']],
      [['policy', 'set', 'caps.per_tx_usdc', '5'], stdinOf(''), socketEnv()],
      [['policy', 'payout', 'add', address]],
      [['policy', 'payout', 'add', 'nope']],
      [['wallet', 'rotate', '--chain', 'solana']],
      [['wallet', 'rotate'], stdinOf(''), socketEnv()],
      [['rails', 'remove', LOCAL]],
      [['rails', 'remove', LOCAL], typed('127.0.0')],
      [['rails', 'remove', 'other.example'], typed('other.example')],
    ];
    for (const [argv, stdin, extra] of runs) {
      const ran = await cli(argv, stdin, extra);
      expect(ran.exit, argv.join(' ')).toBe(2);
      const why = FailureAnswerSchema.parse(ran.line).why;
      expect(why, argv.join(' ')).not.toMatch(/[{}]/);
      expect(why, argv.join(' ')).not.toMatch(/[A-Z_]{3,}=/);
      expect(why, argv.join(' ')).not.toMatch(/\brun\b|`/);
      expect(why, argv.join(' ')).not.toContain(`agentpay ${argv.slice(0, 2).join(' ')} ${id}`);
    }
  }, 60_000);
});

describe('policy set solana.priority_fee', () => {
  it('fixed narrows with no terminal; auto widens, and needs the terminal and the field typed back', async () => {
    const key = 'solana.priority_fee';
    expect(ok(await cli(['policy', 'set', key, 'fixed']))).toMatchObject({
      old: 'auto',
      new: 'fixed',
      widened: false,
      changed: true,
    });
    expect(JSON.parse(policyText() ?? '{}')).toEqual({ v: 1, solana: { priority_fee: 'fixed' } });

    const before = policyText();
    const piped = refused(await cli(['policy', 'set', key, 'auto']), 2, 'usage');
    expect(piped.why).toContain("the wallet owner's step");
    expect(piped.why).toContain(`(${key})`);
    expect(policyText()).toBe(before);

    expect(ok(await cli(['policy', 'set', key, 'auto'], typed(key)))).toMatchObject({
      old: 'fixed',
      new: 'auto',
      widened: true,
      changed: true,
    });
    expect(JSON.parse(policyText() ?? '{}')).toEqual({ v: 1, solana: { priority_fee: 'auto' } });
    refused(await cli(['policy', 'set', key, 'live'], typed(key)), 2, 'usage');
  }, 60_000);
});
