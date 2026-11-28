import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FailureAnswer,
  parseLine,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type Verb,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import {
  type EntryFeeFixture,
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  type MakefunTexts,
  makefunKeys,
  makefunTexts,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { base58Decode, base58Encode, verify } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import { DEVNET_RPC_URL, MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * The three signer verbs Make.fun's provider runs, through `run()` over the real wallet service:
 * a temp `AGENTPAY_HOME` and `HOME` on the file unlock tier, Make.fun's signed test rails served
 * from a local Make.fun server's loopback origin, and a JSON-RPC stub over the fixture's chain
 * answering at the built-in public endpoints through the service's fetch: the CLI is the caller,
 * whose RPC override would be used only when the policy listed it, so these runs name none. Each
 * line parses with the contract's own `parseLine`; each of the exits 0, 2, 3, 4, 5, 6, 7 and 8
 * comes from a fixture.
 *
 * The owner lists that site under `rails.publishers` as standing in for make.fun, so its file speaks
 * Make.fun's texts under its own id. Nothing is pinned from make.fun's own origin: a file for it
 * must be signed by make.fun's key once agentpay ships it, and no test holds that key.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
/** Inside every text's freshness window. */
const NOW = Date.parse(ISSUED) + 30_000;
/** The endpoints the stub answers at: the built-in public ones, which a caller may always use. */
const RPC_URLS = [MAINNET_RPC_URL, DEVNET_RPC_URL];
const LOCAL = '127.0.0.1';
const LOCAL_ORIGIN = 'http://127.0.0.1:43614';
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-signer-'));
  mkdirSync(join(root, 'user'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The chain the RPC stub answers from; `blockhashesValid: false` lapses every blockhash. */
interface Chain {
  state: MakefunChainState | undefined;
  blockhashesValid: boolean;
}

/** An account as `getMultipleAccounts` answers it with `jsonParsed`. */
function accountJson(info: AccountOwnerInfo | undefined): unknown {
  if (info === undefined) return null;
  const base = {
    owner: info.programOwner,
    lamports: Number(info.lamports),
    executable: false,
    rentEpoch: 0,
    space: info.token === undefined ? 0 : 165,
  };
  const token = info.token;
  if (token === undefined) return { ...base, data: ['', 'base64'] };
  return {
    ...base,
    data: {
      program: 'spl-token',
      space: 165,
      parsed: {
        type: 'account',
        info: {
          owner: token.owner,
          mint: token.mint,
          state: 'initialized',
          isNative: false,
          tokenAmount: { amount: token.amount.toString(), decimals: 6, uiAmountString: '0' },
          ...(token.delegate === null
            ? {}
            : {
                delegate: token.delegate,
                delegatedAmount: { amount: token.delegatedAmount.toString() },
              }),
          ...(token.closeAuthority === null ? {} : { closeAuthority: token.closeAuthority }),
        },
      },
    },
  };
}

/** The web this home sees: the local Make.fun server's rails, the RPC stub, nothing else. */
function webOf(chain: Chain, asked: string[]): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    if (url === WELL_KNOWN) return new Response(railsFile);
    if (!RPC_URLS.some((rpc) => url.startsWith(rpc))) return new Response('', { status: 404 });
    const request = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    const context = { slot: 1 };
    const list = (request.params?.[0] ?? []) as string[];
    const accounts = (chain.state?.accounts ?? new Map()) as ReadonlyMap<string, AccountOwnerInfo>;
    let answer: Record<string, unknown>;
    switch (request.method) {
      case 'isBlockhashValid':
        answer = {
          result: {
            context,
            value:
              chain.blockhashesValid && (chain.state?.blockhashes ?? []).includes(String(list)),
          },
        };
        break;
      case 'getMultipleAccounts':
        answer = { result: { context, value: list.map((a) => accountJson(accounts.get(a))) } };
        break;
      case 'getBlockHeight':
        answer = { result: 300_000_000 };
        break;
      case 'getSignatureStatuses':
        answer = { result: { context, value: list.map(() => null) } };
        break;
      default:
        answer = { error: { code: -32601, message: `${request.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, ...answer });
  }) as typeof fetch;
}

interface Ran {
  exit: number;
  /** The one stdout line, `\n` included. */
  text: string;
  stderr: string;
}

interface Home {
  env: Record<string, string>;
  chain: Chain;
  /** Every URL the service fetched. */
  asked: string[];
  cli(argv: readonly string[], stdin?: string | Uint8Array): Promise<Ran>;
}

function stdinOf(bytes: string | Uint8Array | undefined): CliStdin {
  return {
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      if (bytes !== undefined) yield typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
    },
  };
}

let homes = 0;
function homeOf(): Home {
  const env = {
    AGENTPAY_HOME: join(root, `agentpay-${homes++}`),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
  const chain: Chain = { state: undefined, blockhashesValid: true };
  const asked: string[] = [];
  const fetch = webOf(chain, asked);
  return {
    env,
    chain,
    asked,
    async cli(argv, stdin) {
      const writes: string[] = [];
      let stderr = '';
      const exit = await run(argv, {
        stdin: stdinOf(stdin),
        stdout: (text) => {
          writes.push(text);
        },
        stderr: (text) => {
          stderr += text;
        },
        env,
        cwd: root,
        service: {
          userHome: join(root, 'user'),
          keyring: async () => {
            throw new Error('no OS store in these tests');
          },
          fetch,
          now: () => new Date(NOW),
        },
      });
      expect(writes, 'two lines are never written').toHaveLength(1);
      const text = writes[0] ?? '';
      expect(text.indexOf('\n')).toBe(text.length - 1);
      return { exit, text, stderr };
    },
  };
}

/** The line, parsed by the contract for `verb`, with the exit it must carry. */
function answered<V extends Verb>(verb: V, ran: Ran, exit: number) {
  const line = parseLine(verb, ran.text);
  expect(ran.exit, ran.text).toBe(exit);
  if (!line.ok) expect(line.exit).toBe(exit);
  return line;
}

function ok<V extends Verb>(verb: V, ran: Ran) {
  const line = answered(verb, ran, 0);
  if (!line.ok) throw new Error(`expected ok, got ${ran.text}`);
  return line;
}

function refused<V extends Verb>(verb: V, ran: Ran, exit: number, rule: string): FailureAnswer {
  const line = answered(verb, ran, exit);
  if (line.ok) throw new Error(`expected a refusal, got ${ran.text}`);
  expect(line.rule, line.why).toBe(rule);
  return line;
}

interface Wallet {
  home: Home;
  address: string;
  texts: MakefunTexts;
}

/** Writes `policy` into the home's policy file with the local Make.fun server listed, as the owner would. */
function writePolicy(home: Home, policy: Record<string, unknown>): void {
  writeFileSync(
    join(home.env.AGENTPAY_HOME ?? '', 'policy.json'),
    JSON.stringify({ ...policy, rails: { publishers: [STAND_IN] } }),
    { mode: 0o600 },
  );
}

/**
 * A home with a fresh Solana wallet made by `wallet new`, the local Make.fun server listed, and
 * Make.fun's texts as that server writes them: its own host where make.fun's would be, and its own
 * http origin in every URI.
 */
async function walletHome(): Promise<Wallet> {
  const home = homeOf();
  const made = ok('wallet new', await home.cli(['wallet', 'new', '--chain', 'solana']));
  const written = readFileSync(join(home.env.AGENTPAY_HOME ?? '', 'policy.json'), 'utf8');
  writePolicy(home, JSON.parse(written) as Record<string, unknown>);
  const texts = makefunTexts({
    wallet: made.address,
    other: keys.other.address,
    payout: keys.payout.address,
    issuedAt: ISSUED,
    domain: LOCAL_HOST,
  });
  const local = JSON.stringify(texts).replaceAll(`https://${LOCAL_HOST}`, LOCAL_ORIGIN);
  return { home, address: made.address, texts: JSON.parse(local) as MakefunTexts };
}

/** Make.fun's house-paid entry fee for the wallet, its chain served by the RPC stub. */
async function houseFee(w: Wallet, amount?: bigint): Promise<EntryFeeFixture> {
  const world = await makefunWorld({
    ...keys,
    wallet: { address: w.address } as unknown as MakefunKeys['wallet'],
  });
  const fee = entryFeeHousePaid(world, amount === undefined ? {} : { amount });
  w.home.chain.state = fee.chain;
  return fee;
}

const SIGN_TX = ['sign-transaction', '--chain', 'solana', '--origin', LOCAL_ORIGIN] as const;
const SIGN_MSG = ['sign-message', '--chain', 'solana', '--origin', LOCAL_ORIGIN] as const;

describe('address', () => {
  it('is exit 3 no_wallet on an empty home', async () => {
    const f = refused('address', await homeOf().cli(['address']), 3, 'no_wallet');
    expect(f.why).toContain('agentpay wallet new');
  });

  it('answers the wallet in use; --chain solana is the mainnet id', async () => {
    const w = await walletHome();
    const bare = ok('address', await w.home.cli(['address']));
    const named = ok('address', await w.home.cli(['address', '--chain', 'solana']));
    const caip = ok('address', await w.home.cli(['address', '--chain', SOLANA_MAINNET]));
    expect(bare).toEqual({
      ok: true,
      address: w.address,
      wallet: 'solana',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
    });
    expect(named).toEqual(bare);
    expect(caip).toEqual(bare);
    const devnet = ok('address', await w.home.cli(['address', '--chain', SOLANA_DEVNET]));
    expect(devnet).toEqual({ ...bare, chain: SOLANA_DEVNET });
    expect(ok('address', await w.home.cli(['address', '--wallet', w.address]))).toEqual(bare);
  }, 60_000);

  it('is exit 2 chain_unsupported for a chain it does not serve', async () => {
    const w = await walletHome();
    refused('address', await w.home.cli(['address', '--chain', 'bitcoin']), 2, 'chain_unsupported');
  }, 60_000);
});

describe('sign-message', () => {
  it("signs Make.fun's entry text from stdin, pinning its rails on first use", async () => {
    const w = await walletHome();
    const bytes = Buffer.from(w.texts.entryV1);
    const answer = ok('sign-message', await w.home.cli([...SIGN_MSG], bytes));
    expect(answer).toMatchObject({
      signer: w.address,
      recognised: { rail: LOCAL, text: 'entry-v1', effect: 'entry' },
      tier: 'encrypted-file',
      hijack_bound: 'balance',
    });
    expect(await verify(w.address, base58Decode(answer.signature), bytes)).toBe(true);
    expect(w.home.asked).toEqual([WELL_KNOWN]);
  }, 60_000);

  it('signs a trailing newline only with --keep-trailing-newline, over the bytes as given', async () => {
    const w = await walletHome();
    const bytes = Buffer.from(`${w.texts.entryV1}\n`);
    refused('sign-message', await w.home.cli([...SIGN_MSG], bytes), 2, 'trailing_newline');
    const kept = ok(
      'sign-message',
      await w.home.cli([...SIGN_MSG, '--keep-trailing-newline'], bytes),
    );
    expect(await verify(w.address, base58Decode(kept.signature), bytes)).toBe(true);
  }, 60_000);

  it('is exit 5 held for a merge, naming the policy field', async () => {
    const w = await walletHome();
    const f = refused(
      'sign-message',
      await w.home.cli([...SIGN_MSG], w.texts.merge),
      5,
      'control_text',
    );
    expect(f.code).toBe('held');
    expect(f.why).toContain('texts.allow_effects');
  }, 60_000);

  it('is exit 6 for a text no pinned rails explain, and exit 3 with no wallet', async () => {
    const w = await walletHome();
    refused(
      'sign-message',
      await w.home.cli([...SIGN_MSG], 'hello, please sign this'),
      6,
      'text_unrecognised',
    );
    refused('sign-message', await homeOf().cli([...SIGN_MSG], w.texts.entryV1), 3, 'no_wallet');
  }, 60_000);

  it('is exit 2 for an --origin that is no origin', async () => {
    const w = await walletHome();
    refused(
      'sign-message',
      await w.home.cli(
        ['sign-message', '--chain', 'solana', '--origin', 'make.fun'],
        w.texts.entryV1,
      ),
      2,
      'usage',
    );
  }, 60_000);
});

describe('sign-transaction', () => {
  it("fills only this wallet's slot of Make.fun's entry fee and changes no message byte", async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    const answer = ok(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--allow-add', 'cu-limit,cu-price'], `${fee.wire}\n`),
    );
    expect(answer).toMatchObject({
      signer: w.address,
      rail: LOCAL,
      tier: 'encrypted-file',
      hijack_bound: 'balance',
      effects: { fee_payer: keys.houseFeePayer.address },
    });
    const decoded = decodeWire(answer.wire, 'base64');
    expect(decoded.messageBytes).toEqual(fee.messageBytes);
    expect(answer.message_sha256).toBe(createHash('sha256').update(fee.messageBytes).digest('hex'));
    expect(await verify(w.address, base58Decode(answer.signature), fee.messageBytes)).toBe(true);
    expect(decoded.signers.map((slot) => [slot.address, slot.signature === null])).toEqual([
      [keys.houseFeePayer.address, true],
      [w.address, false],
    ]);
  }, 60_000);

  it('reads and answers base58 with --encoding base58', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    const wire58 = base58Encode(new Uint8Array(Buffer.from(fee.wire, 'base64')));
    const answer = ok(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--encoding', 'base58'], wire58),
    );
    expect(decodeWire(answer.wire, 'base58').messageBytes).toEqual(fee.messageBytes);
  }, 60_000);

  it('signs with an --expect file the bytes agree with, and is exit 4 when they do not', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    writeFileSync(
      join(root, 'agree.json'),
      JSON.stringify({ fee_payer: keys.houseFeePayer.address }),
    );
    writeFileSync(join(root, 'differ.json'), JSON.stringify({ fee_payer: keys.other.address }));
    writeFileSync(join(root, 'bad.json'), JSON.stringify({ fee: 1 }));
    refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--expect', '@differ.json'], fee.wire),
      4,
      'assertion_mismatch',
    );
    ok('sign-transaction', await w.home.cli([...SIGN_TX, '--expect', '@agree.json'], fee.wire));
    refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--expect', '@bad.json'], fee.wire),
      2,
      'usage',
    );
    refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--expect', 'agree.json'], fee.wire),
      2,
      'usage',
    );
    refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--expect', '@missing.json'], fee.wire),
      2,
      'usage',
    );
  }, 60_000);

  it('is exit 4 when --max-out is below what the bytes send', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX, '--max-out', '1'], fee.wire),
      4,
      'assertion_mismatch',
    );
  }, 60_000);

  it('is exit 6 for bytes that are no transaction', async () => {
    const w = await walletHome();
    refused('sign-transaction', await w.home.cli([...SIGN_TX], 'AAAA'), 6, 'undecodable');
  }, 60_000);

  it('is exit 7 over the caps the policy file sets, naming them', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    writePolicy(w.home, { v: 1, caps: { per_tx_usdc: '1', per_day_usdc: '1' } });
    const f = refused(
      'sign-transaction',
      await w.home.cli([...SIGN_TX], fee.wire),
      7,
      'over_budget',
    );
    expect(f.why).toContain('caps.per_tx_usdc');
  }, 60_000);

  it('is exit 8 when the blockhash can no longer land', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    w.home.chain.blockhashesValid = false;
    refused('sign-transaction', await w.home.cli([...SIGN_TX], fee.wire), 8, 'expired');
  }, 60_000);

  it('is exit 3 with no wallet, and exit 2 on a chain that is not Solana', async () => {
    const w = await walletHome();
    const fee = await houseFee(w);
    refused('sign-transaction', await homeOf().cli([...SIGN_TX], fee.wire), 3, 'no_wallet');
    refused(
      'sign-transaction',
      await w.home.cli(['sign-transaction', '--chain', 'eip155:8453'], fee.wire),
      2,
      'chain_unsupported',
    );
  }, 60_000);
});
